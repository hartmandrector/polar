/**
 * GPS Flight Viewer — Main Entry Point
 *
 * Drag-and-drop a FlySight TRACK.CSV → pipeline → charts + replay.
 */

import { processGPSFile, processGNSSData, type PipelineConfig, type PipelineResult } from '../gps/gps-pipeline'
import { parseTrackCSV } from '../gps/track-parser'
import { parseWindField, parseWindFieldJSON, zeroWind, windAt, windFieldKind, windToPolar, parseWindSeriesCSV, type WindField } from '../gps/wind-model'
import { buildSystemPolarTable, buildPolarEvaluatorFactory } from './gps-polar-table'
import { GPSCharts } from './gps-charts'
import { GPSReplay } from './gps-replay'
import { GPSScene } from './gps-scene'
import { BodyFrameScene } from './body-frame-scene'
import { MomentInset } from './moment-inset'
import { InertialLegend, BodyFrameLegend, StartMetricsLegend } from './scene-legend'
import { StartMetrics } from './start-metrics'
import { CaptureHandler } from './capture-handler'
import { parseHeadSensorCSV, type HeadSensorPoint } from './head-sensor'
import { EskfRunner, EskfCancelledError, fileCacheKey, textCacheKey } from './eskf-client'
import { WindEstimatorRunner } from './wind-estimator-client'
import { WindFlag } from './wind-flag'
import type { WindEstimate, WindEstimatorOptions } from '../gps/wind-estimator'
import { DEFAULT_POLAR_ESKF_SETTINGS, formatEskfSummary, formatEskfSync, type PolarEskfResult, type PolarEskfSettings } from './eskf-pipeline'
import { eskfToHeadSensorPoints, headSensorAutoOffset } from './eskf-head-adapter'
import { parseBellySensorCSV, buildBellyDiagnosticCSV, type BellySensorPoint } from './belly-sensor'
import { parseCameraSensorCSV, parseSyncResult, type CameraMountOffset, type CameraSyncResult, type CameraSensorPoint, DEFAULT_MOUNT_OFFSET } from './camera-sensor'
import { a5segmentsContinuous, ibexulContinuous } from '../polar/polar-data'
import { computeCenterOfMass, computeInertia } from '../polar/inertia'
import { solveControlInputs, solveCanopyControls, type ControlInversionConfig } from './control-solver'
import * as THREE from 'three'
import { runOrientationEKF, type EKFRunnerResult } from '../kalman/index'
import { estimateCanopyBatch, type RollMethod } from './canopy-estimator'
import { detectDeployment, holdModeUntilLineStretch } from './deploy-detector'
import { buildDeployReplayTimeline, type DeployReplayTimeline, type DeployTimelineOptions } from './deploy-replay'
import { detectExit, type ExitEstimate } from './exit-detector'
import { imuMagnitudes, refineDeployWithImu, refineExitWithImu, type ImuMagnitudes } from './imu-event-detector'
import { fixOrientations } from './fix-orientations'
import { correctGnssForHeadMotion } from './head-motion-correction'
import { defaultControls } from '../polar/aero-segment'
import type { GPSPipelinePoint } from '../gps/types'

/** Write fixed orientation rates back into bodyRates (preserving raw in rawBodyRates) */
function writebackFixedRates(points: GPSPipelinePoint[]) {
  for (const pt of points) {
    if (!pt.fixed || !pt.bodyRates) continue
    // Preserve original
    pt.rawBodyRates = { ...pt.bodyRates }
    // Write fixed rates into bodyRates so all downstream consumers use them
    pt.bodyRates.p = pt.fixed.p
    pt.bodyRates.q = pt.fixed.q
    pt.bodyRates.r = pt.fixed.r
    if (pt.fixed.pDot !== undefined) pt.bodyRates.pDot = pt.fixed.pDot
    if (pt.fixed.qDot !== undefined) pt.bodyRates.qDot = pt.fixed.qDot
    if (pt.fixed.rDot !== undefined) pt.bodyRates.rDot = pt.fixed.rDot
    // Write phase-corrected angles back to aero
    pt.aero.roll = pt.fixed.roll
    pt.aero.theta = pt.fixed.theta
    pt.aero.psi = pt.fixed.psi
  }
}
import { KeyframeEditor } from './keyframe-editor'
import type { CaptureSessionState, OverlayMode } from './capture-session'
import { VideoSync } from './video-sync'

// ─── DOM Elements ───────────────────────────────────────────────────────────

const dropZone = document.getElementById('drop-zone')!
const fileInput = document.getElementById('file-input') as HTMLInputElement
const viewerLayout = document.getElementById('viewer-layout')!
const flightInfo = document.getElementById('flight-info')!
const btnPlay = document.getElementById('btn-play')!
const scrubber = document.getElementById('scrubber') as HTMLInputElement
const timeDisplay = document.getElementById('time-display')!
const speedSelect = document.getElementById('speed-select') as HTMLSelectElement
const btnLoadNew = document.getElementById('btn-load-new')!
const followSlider = document.getElementById('follow-slider') as HTMLInputElement | null

// ─── State ──────────────────────────────────────────────────────────────────

let charts: GPSCharts | null = null
let replay: GPSReplay | null = null
let scene: GPSScene | null = null
let bodyScene: BodyFrameScene | null = null
let momentInset: MomentInset | null = null
let inertialLegend: InertialLegend | null = null
let bodyLegend: BodyFrameLegend | null = null
let inertialStartLegend: StartMetricsLegend | null = null
let bodyStartLegend: StartMetricsLegend | null = null
let startMetrics: StartMetrics | null = null
let legendIndex = 0
let legendFraction = 0
let captureHandler: CaptureHandler | null = null
let result: PipelineResult | null = null
let activePipelineConfig: PipelineConfig | null = null
let loadedFlightDateStr = ''
let ekfResult: EKFRunnerResult | null = null
let currentDeployTimeline: DeployReplayTimeline | null = null
let cachedDeployDetection: ReturnType<typeof detectDeployment> = null
let cachedExitEstimate: ExitEstimate | null = null
let loadedTrackPath: string | null = null
let loadedSensorPath: string | null = null
/** Raw text of the loaded track (the in-app ESKF re-parses its GNSS velocities). */
let loadedTrackText: string | null = null

// ─── Canopy Estimator UI Controls ───────────────────────────────────────────

const trimSlider = document.getElementById('trim-offset-slider') as HTMLInputElement
const trimValue = document.getElementById('trim-offset-value')!
const rollSelect = document.getElementById('roll-method-select') as HTMLSelectElement
const deployLsOffsetInput = document.getElementById('deploy-ls-offset') as HTMLInputElement
const deployPcLeadInput = document.getElementById('deploy-pc-lead') as HTMLInputElement

/** Manual deploy timing overrides from the UI (0 = auto) */
function deployTimelineOptions(): DeployTimelineOptions {
  const lead = parseFloat(deployPcLeadInput.value)
  return {
    lineStretchOffset_s: parseFloat(deployLsOffsetInput.value) || 0,
    pcTossLead_s: lead > 0 ? lead : null,
  }
}

let imuMagCache: { src: PolarEskfResult; mags: ImuMagnitudes } | null = null

/**
 * Exit / line-stretch detection: GPS detectors, refined from the head IMU when
 * the in-app ESKF has run (raw specific force on the pipeline clock).
 */
function detectFlightEvents(): void {
  if (!result) return
  let deploy = detectDeployment(result.points)
  let exit = detectExit(result.points)
  if (eskfResult && eskfResultEpochMs === result.startEpochMs) {
    if (imuMagCache?.src !== eskfResult) {
      imuMagCache = { src: eskfResult, mags: imuMagnitudes(eskfResult.tPipeline, eskfResult.rawAccelG) }
    }
    const mags = imuMagCache.mags
    if (deploy) deploy = refineDeployWithImu(result.points, deploy, mags)
    if (exit) exit = refineExitWithImu(result.points, exit, mags)
  }
  cachedDeployDetection = deploy
  cachedExitEstimate = exit
  startMetrics = exit ? new StartMetrics(result.points, exit) : null
  const held = holdModeUntilLineStretch(result.points, deploy)
  if (deploy) {
    console.log(`Deploy detected (${deploy.lineStretchSource}): lineStretch t=${deploy.lineStretchTime.toFixed(2)}s peak=${deploy.peakDecel.toFixed(1)}m/s² conf=${deploy.confidence.toFixed(2)}${held ? ` · held ${held} early deploy/canopy points in pre-deploy mode` : ''}`)
  }
  if (exit) {
    console.log(`Exit detected (${exit.pushOffSource}): pushOff t=${exit.pushOffTime.toFixed(2)}s, flying t=${exit.flyingTime.toFixed(2)}s (${(exit.flyingTime - exit.pushOffTime).toFixed(2)}s transition)`)
  }
}

function recalcCanopy() {
  if (!result || !scene || !bodyScene) return
  const trimOffset = parseFloat(trimSlider.value)
  const rollMethod = rollSelect.value as RollMethod

  console.log(`Recalc canopy: trim=${trimOffset}° roll=${rollMethod}`)
  const canopyStates = estimateCanopyBatch(result.points, {
    trimOffset_deg: trimOffset,
    rollMethod,
    deployEndIndex: cachedDeployDetection?.fullInflationIndex ?? null,
    deployEndTime: cachedDeployDetection?.fullInflationTime ?? null,
  })
  const validCount = canopyStates.filter(s => s.valid).length
  console.log(`  ${validCount}/${canopyStates.length} valid states`)

  scene.setCanopyStates(canopyStates)
  bodyScene.setCanopyStates(canopyStates)

  const deployTimeline = buildDeployReplayTimeline(result.points, canopyStates, cachedDeployDetection, deployTimelineOptions())
  scene.setDeployTimeline(deployTimeline)
  bodyScene.setDeployTimeline(deployTimeline)
  currentDeployTimeline = deployTimeline

  // Re-fix orientations with updated canopy states
  const exitEstimate = cachedExitEstimate
  scene.setExitEstimate(exitEstimate)
  bodyScene.setExitEstimate(exitEstimate)
  fixOrientations(result.points, {
    exitEstimate,
    deployTimeline,
    canopyStates,
    accelWindowSize: 21,
  })
  writebackFixedRates(result.points)
  updateLegends(legendIndex, legendFraction)
}

trimSlider.addEventListener('input', () => {
  trimValue.textContent = parseFloat(trimSlider.value).toFixed(1)
})
trimSlider.addEventListener('change', recalcCanopy)
rollSelect.addEventListener('change', recalcCanopy)
deployLsOffsetInput.addEventListener('change', recalcCanopy)
deployPcLeadInput.addEventListener('change', recalcCanopy)

// ─── Wind Source ────────────────────────────────────────────────────────────

type WindSource = 'none' | 'url' | 'cloudbase' | 'filter' | 'polarfit' | 'auto'
const WIND_SOURCES: WindSource[] = ['none', 'url', 'cloudbase', 'filter', 'polarfit', 'auto']
const isWindSource = (v: string | null | undefined): v is WindSource => WIND_SOURCES.includes(v as WindSource)
const windSourceSelect = document.getElementById('wind-source-select') as HTMLSelectElement
const windSourceRefresh = document.getElementById('wind-source-refresh') as HTMLButtonElement
const cbTrackInput = document.getElementById('cloudbase-track-id') as HTMLInputElement
const windSourceStatus = document.getElementById('wind-source-status')!
/** Text for the 'url' source (?wind= or a capture session's windParam) */
let windParamText: string | null = new URLSearchParams(window.location.search).get('wind')
/** Wind field the next pipeline run uses */
let activeWind: WindField | null = null
/** Where activeWind came from (status line), or why the selected source failed */
let windNote = ''
let windError: string | null = null
/** Pulled / estimated winds this session, keyed by source|track|cloudbase id */
const windMemo = new Map<string, { field: WindField; note: string }>()
/** Next resolve skips caches: re-pull CloudBASE, re-run estimates (↻) */
let windForce = false
windSourceSelect.value = windParamText ? 'url' : 'none'
cbTrackInput.value = new URLSearchParams(window.location.search).get('cbTrack') ?? ''

const CB_ID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
const cbTrackId = (): string | null => cbTrackInput.value.match(CB_ID_RE)?.[0] ?? null
const ESTIMATE_FILES = { filter: 'kf-wind.csv', polarfit: 'polarfit-wind.json' } as const
const windEstimator = new WindEstimatorRunner()
/** ?windResidual=sustained|acceleration — A/B the Auto estimator's residual metric */
const windResidualParam = new URLSearchParams(window.location.search).get('windResidual')
const windEstimatorOptions: Partial<WindEstimatorOptions> =
  windResidualParam === 'sustained' || windResidualParam === 'acceleration' ? { residual: windResidualParam } : {}
const windFlag = new WindFlag(document.getElementById('wind-flag') as HTMLCanvasElement, document.getElementById('wind-flag-label'))

/** Status note for a polar-estimator run: per-section fit and any fallbacks */
function describeEstimate(est: WindEstimate): string {
  const secs = est.sections.map(s => {
    const used = s.used === 'continuous' ? '' : ` → ${s.used}`
    return `${s.family} rms ${s.rms.toFixed(2)} (zero ${s.rmsZero.toFixed(2)})${used}`
  })
  const conf = est.field.conf?.length ? ` · conf ${(est.field.conf.reduce((a, c) => a + c, 0) / est.field.conf.length).toFixed(2)}` : ''
  const warn = est.warnings.length ? ` · ⚠ ${est.warnings.join('; ')}` : ''
  return `polar estimator: ${secs.join(', ') || 'no usable samples'}${conf}${warn}`
}

/** A file served from public/ (no browser cache: estimates rewrite these), or null */
async function readServedText(path: string): Promise<string | null> {
  try {
    const resp = await fetch(`/${path}`, { cache: 'no-store' })
    if (!resp.ok || (resp.headers.get('content-type') || '').includes('html')) return null
    return await resp.text()
  } catch {
    return null
  }
}

async function apiError(resp: Response): Promise<string> {
  try { return (await resp.json()).error ?? `HTTP ${resp.status}` } catch { return `HTTP ${resp.status}` }
}

/**
 * Resolve a pulled or estimated source for the served track `track` (<folder>/<file>).
 * CloudBASE is pulled live (falls back to the cached cloudbase-wind.json);
 * estimates use the cached file beside the track unless forced, else run on the dev server.
 */
async function resolveRemoteWind(source: 'cloudbase' | 'filter' | 'polarfit', track: string, force: boolean): Promise<{ field: WindField | null; note: string }> {
  const folder = track.substring(0, track.lastIndexOf('/'))
  if (source === 'cloudbase') {
    const cachedText = await readServedText(`${folder}/cloudbase-wind.json`)
    let id = cbTrackId()
    if (!id && cachedText) {
      try { id = JSON.parse(cachedText).trackwind_id ?? null } catch { /* unreadable cache */ }
      if (id) cbTrackInput.value = id
    }
    let pullError = id ? '' : 'enter the CloudBASE track ID'
    if (id) {
      windSourceStatus.textContent = 'Pulling wind from CloudBASE…'
      try {
        const resp = await fetch(`/api/cloudbase-wind?folder=${encodeURIComponent(folder)}&id=${id}`, { cache: 'no-store' })
        if (resp.ok) {
          const field = parseWindFieldJSON(await resp.text())
          if (field) return { field, note: `pulled from CloudBASE ${id.slice(0, 8)}…` }
          pullError = 'CloudBASE wind has no usable points'
        } else {
          pullError = await apiError(resp)
        }
      } catch (e) {
        pullError = `pull failed: ${e instanceof Error ? e.message : String(e)}`
      }
    }
    const cached = cachedText ? parseWindFieldJSON(cachedText) : null
    if (cached) return { field: cached, note: `cached cloudbase-wind.json (${pullError})` }
    return { field: null, note: `CloudBASE: ${pullError}` }
  }

  const file = ESTIMATE_FILES[source]
  const parse = (text: string) => source === 'filter' ? parseWindSeriesCSV(text) : parseWindFieldJSON(text)
  if (!force) {
    const cachedText = await readServedText(`${folder}/${file}`)
    const cached = cachedText ? parse(cachedText) : null
    if (cached) return { field: cached, note: `cached ${file}` }
  }
  windSourceStatus.textContent = `Estimating wind (${source === 'filter' ? 'Kalman filter' : 'polar fit'}) on the dev server… ~10 s (longer while the ESKF runs)`
  try {
    const resp = await fetch('/api/estimate-wind', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ track, method: source }),
    })
    if (!resp.ok) return { field: null, note: await apiError(resp) }
    const field = parse(await resp.text())
    return field ? { field, note: `estimated ${new Date().toLocaleTimeString()} → ${file}` } : { field: null, note: `${file}: unreadable estimate` }
  } catch (e) {
    return { field: null, note: `estimate failed: ${e instanceof Error ? e.message : String(e)}` }
  }
}

/**
 * Mean wind for the status line, over [t0, t1] pipeline seconds clipped to the
 * span the source defines (a jump is a short part of a long recording).
 */
function describeWind(field: WindField, t0: number, t1: number, startEpochMs: number): string {
  if ('kind' in field) {
    const ts = field.kind === 'continuous' ? field.t : field.keyframes.map(k => k.t)
    if (ts.length > 0) {
      const shift = field.epochMs != null ? (field.epochMs - startEpochMs) / 1000 : 0
      t0 = Math.max(t0, ts[0] + shift)
      t1 = Math.min(t1, ts[ts.length - 1] + shift)
    }
  }
  if (!(t1 >= t0)) return 'no overlap with this track'
  let n = 0, wN = 0, wE = 0, wD = 0
  for (let t = t0; t <= t1; t += 0.5, n++) {
    const w = windAt(field, t, startEpochMs)
    wN += w.wN; wE += w.wE; wD += w.wD
  }
  const p = windToPolar({ wN: wN / n, wE: wE / n, wD: wD / n })
  const kind = windFieldKind(field)
  const size = kind === 'keyframes' && 'keyframes' in field ? `${field.keyframes.length} keyframes`
    : kind === 'continuous' && 'kind' in field && field.kind === 'continuous' ? `${field.t.length} samples` : 'constant'
  return `${size} over ${(t1 - t0).toFixed(0)} s · mean ${Math.hypot(wN / n, wE / n).toFixed(1)} m/s from ${p.dir_deg.toFixed(0)}°, vertical ${(wD / n >= 0 ? '+' : '')}${(wD / n).toFixed(1)} m/s (+ = lift)`
}

/**
 * Resolve the selected wind source into activeWind before a pipeline run.
 * CloudBASE is pulled and the estimates are computed when needed (memoised per
 * track for re-runs). A failed source falls back to zero wind and says why.
 */
async function prepareWind(track: string | null, text: string): Promise<void> {
  const served = !!track && track.includes('/')
  const urlWind = windParamText ? parseWindField(windParamText) : null
  if (windParamText && !urlWind) console.warn(`Ignoring malformed wind param: ${windParamText}`)
  for (const opt of Array.from(windSourceSelect.options)) {
    opt.disabled = opt.value === 'url' ? !urlWind : (opt.value !== 'none' && opt.value !== 'auto' && !served)
  }
  const wanted = windSourceSelect.value as WindSource
  cbTrackInput.style.display = wanted === 'cloudbase' ? '' : 'none'
  const force = windForce
  windForce = false
  windError = null
  windNote = ''
  activeWind = null
  if (wanted === 'none') activeWind = zeroWind()
  else if (wanted === 'url') {
    activeWind = urlWind
    windNote = '?wind='
    if (!urlWind) windError = 'URL: no valid ?wind= value'
  } else if (wanted === 'auto') {
    const key = `auto|${textCacheKey(text)}`
    let hit = force ? undefined : windMemo.get(key)
    if (!hit) {
      windSourceSelect.disabled = windSourceRefresh.disabled = true
      windSourceStatus.textContent = 'Estimating wind from the polars… ~3–5 s'
      try {
        const est = await windEstimator.run(text, windEstimatorOptions)
        hit = { field: est.field, note: describeEstimate(est) }
        windMemo.set(key, hit)
      } catch (e) {
        windError = `estimator: ${e instanceof Error ? e.message : String(e)}`
      } finally {
        windSourceSelect.disabled = windSourceRefresh.disabled = false
      }
    }
    if (hit) { activeWind = hit.field; windNote = hit.note }
  } else if (!served) {
    windError = `${wanted}: needs a track served from public/ (not drag-and-drop)`
  } else {
    const key = `${wanted}|${track}|${wanted === 'cloudbase' ? cbTrackId() ?? '' : ''}`
    let hit = force ? undefined : windMemo.get(key)
    if (!hit) {
      windSourceSelect.disabled = windSourceRefresh.disabled = cbTrackInput.disabled = true
      try {
        const r = await resolveRemoteWind(wanted, track!, force)
        if (r.field) {
          hit = { field: r.field, note: r.note }
          // memoise under the id that was actually used (the input may have been filled from the cache)
          windMemo.set(`${wanted}|${track}|${wanted === 'cloudbase' ? cbTrackId() ?? '' : ''}`, hit)
        } else {
          windError = r.note
        }
      } finally {
        windSourceSelect.disabled = windSourceRefresh.disabled = cbTrackInput.disabled = false
      }
    }
    if (hit) { activeWind = hit.field; windNote = hit.note }
  }
  if (!activeWind) activeWind = zeroWind()
  windSourceStatus.textContent = windError ? `${windError} — zero wind` : ''
}

/** Status line once the pipeline has run (needs the pipeline time base) */
function updateWindStatus(): void {
  if (!result || !activeWind || windError || windSourceSelect.value === 'none') return
  windSourceStatus.textContent = `${windNote} · ${describeWind(activeWind, 0, result.duration, result.startEpochMs)}`
}

/** Re-run the whole track with the selected wind, keeping the playhead */
async function reloadWithWind(): Promise<void> {
  if (!loadedTrackText) return
  const idx = parseInt(scrubber.value) || 0
  const name = loadedTrackPath?.split('/').pop() || 'TRACK.CSV'
  await loadFile(new File([loadedTrackText], name, { type: 'text/csv' }))
  if (!result) return
  scrubber.value = String(Math.min(idx, result.points.length - 1))
  scrubber.dispatchEvent(new Event('input'))
}

windSourceSelect.addEventListener('change', () => {
  // Selecting CloudBASE pulls fresh (the wind may have been edited there); estimates reuse their cache
  if (windSourceSelect.value === 'cloudbase') for (const k of windMemo.keys()) if (k.startsWith('cloudbase|')) windMemo.delete(k)
  void reloadWithWind()
})
windSourceRefresh.addEventListener('click', () => {
  if (windSourceSelect.value === 'none' || windSourceSelect.value === 'url') return
  windForce = true
  void reloadWithWind()
})
cbTrackInput.addEventListener('change', () => { if (windSourceSelect.value === 'cloudbase') void reloadWithWind() })

// ─── Drop Zone ──────────────────────────────────────────────────────────────

dropZone.addEventListener('dragover', (e) => {
  e.preventDefault()
  dropZone.classList.add('drag-over')
})

dropZone.addEventListener('dragleave', () => {
  dropZone.classList.remove('drag-over')
})

dropZone.addEventListener('drop', (e) => {
  e.preventDefault()
  dropZone.classList.remove('drag-over')
  const file = e.dataTransfer?.files[0]
  if (file) loadFile(file)
})

fileInput.addEventListener('change', () => {
  const file = fileInput.files?.[0]
  if (file) loadFile(file)
})

dropZone.addEventListener('click', () => {
  fileInput.click()
})

btnLoadNew.addEventListener('click', () => {
  viewerLayout.classList.add('hidden')
  dropZone.classList.remove('hidden')
  if (replay) replay.stop()
})

// ─── File Loading ───────────────────────────────────────────────────────────

async function loadFile(file: File) {
  flightInfo.textContent = `Loading ${file.name}...`
  if (!loadedTrackPath) loadedTrackPath = file.name  // best guess from drag-and-drop
  dropZone.classList.add('hidden')
  viewerLayout.classList.remove('hidden')

  const text = await file.text()

  // Extract flight date from CSV (first ISO timestamp in data)
  let flightDateStr = ''
  const isoMatch = text.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})/m)
  if (isoMatch) {
    flightDateStr = isoMatch[1].replace(/[:.]/g, '-')
  } else {
    // Fallback: the track's public/ folder name (capture output folders are keyed on this,
    // and every FlySight file is called TRACK.CSV), else the file name
    const slash = loadedTrackPath?.lastIndexOf('/') ?? -1
    const folder = slash > 0 ? loadedTrackPath!.substring(0, slash).split('/').pop()! : ''
    flightDateStr = (folder || file.name.replace(/\.[^.]+$/, '')).replace(/[^a-zA-Z0-9-]/g, '_')
  }

  // Build polar evaluator factory for per-point binary search AOA matching
  const polarEvaluatorFactory = buildPolarEvaluatorFactory()

  // Wind from the wind-source selector (?wind=, CloudBASE pull, or an estimate)
  await prepareWind(loadedTrackPath, text)

  // Run pipeline
  const t0 = performance.now()
  activePipelineConfig = {
    smoothingWindows: [21, 11, 7],
    accelWindowSize: 21,
    temperatureOffset: 0,
    polarEvaluatorFactory,
    pilotMass: 77.5,
    sRef: 2.0,
    wind: activeWind ?? zeroWind(),
  }
  result = processGPSFile(text, activePipelineConfig)
  // Deployment + exit detection first: it holds the pre-deploy mode until line
  // stretch, which the control solver, charts and scenes all read.
  detectFlightEvents()
  updateWindStatus()
  loadedTrackText = text
  loadedFlightDateStr = flightDateStr
  const elapsed = ((performance.now() - t0) / 1000).toFixed(2)

  const dur = result.duration
  const minutes = Math.floor(dur / 60)
  const seconds = (dur % 60).toFixed(1)

  flightInfo.innerHTML = [
    `<strong>${file.name}</strong>`,
    `Format: ${result.format}`,
    `Points: ${result.pointCount}`,
    `Duration: ${minutes}:${seconds.padStart(4, '0')}`,
    `Processed in ${elapsed}s`,
  ].join(' &nbsp;│&nbsp; ')

  // Initialize charts
  if (!charts) {
    charts = new GPSCharts()
  }
  charts.setData(result.points)

  // Set vehicle polar for swept curve on charts
  const polarForCharts = a5segmentsContinuous
  charts.setPolar(polarForCharts.aeroSegments ?? [], polarForCharts, 1.875)

  // Initialize 3D scene
  if (!scene) {
    const inertialCanvas = document.getElementById('inertial-canvas') as HTMLCanvasElement
    scene = new GPSScene(inertialCanvas)
  }
  if (!bodyScene) {
    const bodyCanvas = document.getElementById('body-canvas') as HTMLCanvasElement
    bodyScene = new BodyFrameScene(bodyCanvas)
  }
  // Dev hook: expose scenes for browser-dev tooling (camera control, scene inspection).
  ;(window as unknown as { __polarGps?: unknown }).__polarGps = {
    inertialScene: scene,
    bodyScene,
  }
  scene.setData(result.points)
  bodyScene.setData(result.points)

  // Apply control solver state from checkbox (handles default-checked on first load)
  scene.setControlSolverEnabled(controlSolverToggle.checked)
  bodyScene.setControlSolverEnabled(controlSolverToggle.checked)
  applyDisplayOptions()

  // Moment inset in sidebar
  if (!momentInset) {
    const momentContainer = document.getElementById('moment-container')!
    momentInset = new MomentInset(momentContainer, true)
  }

  // Scene legends
  if (!inertialLegend) {
    inertialLegend = new InertialLegend(document.getElementById('inertial-box')!)
  }
  if (!bodyLegend) {
    bodyLegend = new BodyFrameLegend(document.getElementById('body-box')!)
  }
  if (!inertialStartLegend) {
    inertialStartLegend = new StartMetricsLegend(document.getElementById('inertial-box')!)
    bodyStartLegend = new StartMetricsLegend(document.getElementById('body-box')!)
  }
  applyOverlayMode()

  // Set aero overlay config from A5 segments model
  const polar = a5segmentsContinuous
  const gpsmassRef = 1.875  // pilot height (for CG/inertia)
  const aeroRef = polar.referenceLength ?? gpsmassRef  // aero reference length (1.93 for A5)
  const cgMeters = computeCenterOfMass(polar.massSegments ?? [], gpsmassRef, polar.m)
  const inertia = computeInertia(polar.massSegments ?? [], gpsmassRef, polar.m)
  scene.setAeroConfig({
    segments: polar.aeroSegments ?? [],
    cgMeters,
    height: aeroRef,
    mass: polar.m,
    inertia,
    sRef: polar.s,
    inertiaMassSegments: polar.inertiaMassSegments ?? polar.massSegments,
    massSegments: polar.massSegments,
    cgOffsetFraction: polar.cgOffsetFraction,
  })
  bodyScene.setAeroConfig({
    segments: polar.aeroSegments ?? [],
    cgMeters,
    height: aeroRef,
    mass: polar.m,
    inertia,
    sRef: polar.s,
    inertiaMassSegments: polar.inertiaMassSegments ?? polar.massSegments,
    massSegments: polar.massSegments,
    cgOffsetFraction: polar.cgOffsetFraction,
  })

  // Canopy aero config (ibexul)
  const canopyPolar = ibexulContinuous
  const canopyMassRef = canopyPolar.referenceLength ?? 1.875
  const canopyCg = canopyPolar.massSegments?.length
    ? computeCenterOfMass(canopyPolar.massSegments, canopyMassRef, canopyPolar.m)
    : { x: 0, y: 0, z: 0 }
  const canopyInertia = canopyPolar.massSegments
    ? computeInertia(canopyPolar.inertiaMassSegments ?? canopyPolar.massSegments, canopyMassRef, canopyPolar.m)
    : { Ixx: 1, Iyy: 1, Izz: 1, Ixz: 0, Ixy: 0, Iyz: 0 }
  scene.setCanopyAeroConfig({
    segments: canopyPolar.aeroSegments ?? [],
    cgMeters: canopyCg,
    height: canopyMassRef,
    mass: canopyPolar.m,
    inertia: canopyInertia,
  })
  bodyScene.setCanopyAeroConfig({
    segments: canopyPolar.aeroSegments ?? [],
    cgMeters: canopyCg,
    height: canopyMassRef,
    mass: canopyPolar.m,
    inertia: canopyInertia,
  })

  // Set canopy polar for chart swept curve
  charts.setCanopyPolar(canopyPolar.aeroSegments ?? [], canopyPolar, canopyMassRef)

  // Batch-solve control inputs for all points (Pass 2)
  const solverCfg: ControlInversionConfig = {
    segments: polar.aeroSegments ?? [],
    cgMeters,
    height: aeroRef,
    mass: polar.m,
    inertia,
    sRef: polar.s,
  }
  let convergeCount = 0
  let wingsuitCount = 0
  let wingsuitConverged = 0
  let prevU: [number, number, number] | undefined
  let sampleLogged = false
  let pointIdx = 0
  const totalPoints = result.points.length
  for (const pt of result.points) {
    if (pt.bodyRates?.pDot !== undefined) {
      const sol = solveControlInputs(pt, solverCfg, prevU)
      // Only warm-start from converged solutions; reset to neutral otherwise
      prevU = sol.converged ? [sol.pitchThrottle, sol.rollThrottle, sol.yawThrottle] : undefined
      pt.solvedControls = {
        pitchThrottle: sol.pitchThrottle,
        rollThrottle: sol.rollThrottle,
        yawThrottle: sol.yawThrottle,
        dirty: sol.dirty,
        alpha: sol.alpha,
        converged: sol.converged,
        mode: 'wingsuit',
      }
      if (sol.converged) convergeCount++

      // Track wingsuit-mode stats and log one stable wingsuit sample
      const isWingsuit = pt.flightMode?.mode === 3  // FlightMode.WINGSUIT
      if (isWingsuit) {
        wingsuitCount++
        if (sol.converged) wingsuitConverged++
      }
      if (!sampleLogged && isWingsuit && pt.processed.airspeed > 10 && sol.converged) {
        sampleLogged = true
        const br = pt.bodyRates!
        console.log(`Control solver [CONVERGED] pt ${pointIdx}/${totalPoints}:`, {
          converged: sol.converged,
          iterations: sol.iterations,
          residual_Nm: sol.residual.toFixed(2),
          controls: [sol.pitchThrottle.toFixed(3), sol.rollThrottle.toFixed(3), sol.yawThrottle.toFixed(3)],
          airspeed_ms: pt.processed.airspeed.toFixed(1),
          qbar_Pa: pt.processed.qbar.toFixed(0),
          flightMode: pt.flightMode?.modeString,
          bodyRates_dps: { p: br.p.toFixed(1), q: br.q.toFixed(1), r: br.r.toFixed(1) },
          angAccel_dps2: { pDot: br.pDot?.toFixed(1), qDot: br.qDot?.toFixed(1), rDot: br.rDot?.toFixed(1) },
          Mreq: `L=${(inertia.Ixx * (br.pDot ?? 0) * Math.PI / 180).toFixed(1)} M=${(inertia.Iyy * (br.qDot ?? 0) * Math.PI / 180).toFixed(1)} N=${(inertia.Izz * (br.rDot ?? 0) * Math.PI / 180).toFixed(1)}`,
          Maero_neutral: sol.moments,
        })
      }
    }
    pointIdx++
  }
  console.log(`Control inversion: ${convergeCount}/${totalPoints} total, ${wingsuitConverged}/${wingsuitCount} wingsuit converged`)

  // Run orientation EKF over pipeline output
  const ekfT0 = performance.now()
  ekfResult = runOrientationEKF(result.points, {
    aero: {
      segments: polar.aeroSegments ?? [],
      cgMeters,
      height: gpsmassRef,
      inertia,
    },
  })
  const ekfElapsed = ((performance.now() - ekfT0) / 1000).toFixed(3)
  console.log(`Orientation EKF: ${ekfResult.estimates.length} points in ${ekfElapsed}s`)

  // Wire EKF into 3D scenes for physics-interpolated orientation
  scene.setEKF(ekfResult.ekf)
  bodyScene.setEKF(ekfResult.ekf)

  // ── Deployment + exit detection ran right after the pipeline ──
  const deployDetection = cachedDeployDetection

  // ── Canopy estimation (use current UI control values) ──
  const canopyStates = estimateCanopyBatch(result.points, {
    trimOffset_deg: parseFloat(trimSlider.value),
    rollMethod: rollSelect.value as RollMethod,
    deployEndIndex: deployDetection?.fullInflationIndex ?? null,
    deployEndTime: deployDetection?.fullInflationTime ?? null,
  })
  const validCount = canopyStates.filter(s => s.valid).length
  console.log(`Canopy estimator: ${validCount}/${canopyStates.length} valid states`)
  scene.setCanopyStates(canopyStates)
  bodyScene.setCanopyStates(canopyStates)

  // ── Deployment replay timeline ──
  const deployTimeline = buildDeployReplayTimeline(result.points, canopyStates, deployDetection, deployTimelineOptions())
  if (deployDetection) {
    if (deployTimeline.timingSeconds.fullFlightTime != null) {
      console.log(`  Full flight at t=${deployTimeline.timingSeconds.fullFlightTime.toFixed(2)}s, inflation=${deployTimeline.timingSeconds.inflationDuration?.toFixed(2)}s`)
    }
  }
  scene.setDeployTimeline(deployTimeline)
  bodyScene.setDeployTimeline(deployTimeline)
  currentDeployTimeline = deployTimeline

  // ── Exit (ground → flight transition), detected above ──
  const exitEstimate = cachedExitEstimate
  scene.setExitEstimate(exitEstimate)
  bodyScene.setExitEstimate(exitEstimate)

  // ── Fix orientations (phase-corrected angles → re-derived rates & accelerations) ──
  fixOrientations(result.points, {
    exitEstimate,
    deployTimeline,
    canopyStates,
    accelWindowSize: 21,  // matches pipeline DEFAULT_CONFIG.accelWindowSize
  })
  writebackFixedRates(result.points)
  console.log(`Fixed orientations: ${result.points.filter(p => p.fixed).length}/${result.points.length} points`)

  // Batch-solve canopy control inputs (after fixOrientations so rates are corrected)
  const canopySolverCfg: ControlInversionConfig = {
    segments: canopyPolar.aeroSegments ?? [],
    cgMeters: canopyCg,
    height: canopyMassRef,
    mass: canopyPolar.m,
    inertia: canopyInertia,
    canopyControlGain: 3.0,
    riserLength: 6.0,
  }
  let canopyConvergeCount = 0
  let canopyTotal = 0
  for (let i = 0; i < result.points.length; i++) {
    const pt = result.points[i]
    const fm = pt.flightMode?.mode ?? 0
    const isCanopyPhase = fm === 5 || fm === 6 || fm === 7
    if (!isCanopyPhase || pt.bodyRates?.pDot === undefined) continue
    canopyTotal++
    const cs = canopyStates[i]
    if (cs?.valid) {
      canopySolverCfg.phi = cs.phi
      canopySolverCfg.theta = cs.theta
    }
    const sol = solveCanopyControls(pt, canopySolverCfg)
    pt.solvedControls = {
      pitchThrottle: 0,
      rollThrottle: 0,
      yawThrottle: 0,
      converged: sol.converged,
      brakeLeft: sol.brakeLeft,
      brakeRight: sol.brakeRight,
      frontRiserLeft: sol.frontRiserLeft,
      frontRiserRight: sol.frontRiserRight,
      mode: 'canopy',
    }
    if (sol.converged) canopyConvergeCount++
  }
  console.log(`Canopy solver: ${canopyConvergeCount}/${canopyTotal} converged`)

  // Initialize replay
  if (!replay) {
    replay = new GPSReplay(result.points, (index, t, fraction) => {
      scene?.setIndex(index, fraction)
      bodyScene?.setIndex(index, fraction)
      charts?.setCursor(index)
      updateReadout(index)
      updateMomentInset()
      updateChartPolar()
      updateLegends(index, fraction)
      updateTransport(t, dur)
      applyKeyframeCameras(t)
      // Video sync: only does work when a video file is loaded.
      // Capture pipeline (CaptureHandler) drives scenes via a separate path
      // and never invokes this callback, so capture stays video-free.
      videoSync.update(t, replay?.playing ?? false, replay?.speed ?? 1)
    })
  } else {
    replay.setData(result.points)
  }

  // Scrubber
  scrubber.max = String(result.points.length - 1)
  scrubber.value = '0'

  // Go to first frame
  charts.setCursor(0)
  scene.setIndex(0)
  bodyScene.setIndex(0)
  updateReadout(0)
  updateLegends(0)
  updateTransport(0, dur)

  // ── Capture Handler ──
  if (!captureHandler) {
    captureHandler = new CaptureHandler({
      renderFrame: (index, fraction) => {
        scene?.setIndex(index, fraction)
        bodyScene?.setIndex(index, fraction)
        scrubber.value = String(index)          // sync scrubber so updateChartPolar reads correct index
        charts?.setCursor(index)                // move chart cursors to current frame
        updateReadout(index)
        updateMomentInset()
        updateChartPolar()
        updateLegends(index, fraction)
        // Apply keyframe cameras for capture
        if (result) {
          const t = result.points[Math.min(index, result.points.length - 1)].processed.t
          applyKeyframeCameras(t)
        }
      },
      getFlightBounds: () => {
        if (!result) return { startTime: 0, endTime: 0 }
        const pts = result.points

        // Start: use exit detector push-off (a few seconds before for context)
        let startTime = pts[0]?.processed.t ?? 0
        if (exitEstimate) {
          // 2 seconds before push-off for pre-exit context
          const preRoll = 2.0
          startTime = Math.max(pts[0].processed.t, pts[exitEstimate.pushOffIndex].processed.t - preRoll)
        } else {
          // Fallback: first wingsuit/freefall frame
          for (const p of pts) {
            if (p.flightMode && p.flightMode.mode >= 3) {
              startTime = p.processed.t
              break
            }
          }
        }

        // End: last frame before returning to ground mode (mode 1)
        let endTime = pts[pts.length - 1]?.processed.t ?? 0
        for (let i = pts.length - 1; i >= 0; i--) {
          const mode = pts[i].flightMode?.mode ?? 0
          if (mode > 1) {
            // Include a couple seconds of ground mode after landing
            const postRoll = 2.0
            endTime = Math.min(pts[pts.length - 1].processed.t, pts[i].processed.t + postRoll)
            break
          }
        }

        // Override with keyframe capture range if set
        if (kfEditor.captureStart != null) startTime = kfEditor.captureStart
        if (kfEditor.captureEnd != null) endTime = kfEditor.captureEnd

        return { startTime, endTime }
      },
    })
    captureHandler.bindUI(
      document.getElementById('capture-status')!,
      document.getElementById('capture-frame')!,
    )
    document.getElementById('capture-btn')!.addEventListener('click', () => {
      captureHandler?.startCapture()
    })
  }
  captureHandler.setData(result.points, flightDateStr)

  onTrackLoadedForEskf()
}

// ─── Transport Controls ─────────────────────────────────────────────────────

btnPlay.addEventListener('click', () => {
  if (!replay) return
  if (replay.playing) {
    replay.pause()
    btnPlay.textContent = '▶'
    // Pin video to the current playhead frame so it lands deterministically.
    videoSync.update(replay.time, false, 1)
  } else {
    replay.play()
    btnPlay.textContent = '⏸'
  }
})

scrubber.addEventListener('input', () => {
  if (!replay || !result) return
  const idx = parseInt(scrubber.value)
  replay.seekIndex(idx)
  scene?.setIndex(idx)
  bodyScene?.setIndex(idx)
  charts?.setCursor(idx)
  updateReadout(idx)
  updateMomentInset()
  updateChartPolar()
  updateLegends(idx)
  const t = result.points[idx]?.processed.t ?? 0
  updateTransport(t, result.duration)
  applyKeyframeCameras(t)
  videoSync.update(t, replay.playing, replay.speed)
})

speedSelect.addEventListener('change', () => {
  if (replay) replay.speed = parseFloat(speedSelect.value)
})

if (followSlider) {
  followSlider.addEventListener('input', () => {
    // Legacy — follow cam removed in vehicle-at-origin refactor
  })
}

function updateTransport(t: number, duration: number) {
  const fmt = (s: number) => {
    const m = Math.floor(s / 60)
    const sec = (s % 60).toFixed(1)
    return `${m}:${sec.padStart(4, '0')}`
  }
  timeDisplay.textContent = `${fmt(t)} / ${fmt(duration)}`
  if (result) {
    // Update scrubber position without triggering input event
    const idx = findTimeIndex(t)
    scrubber.value = String(idx)
  }
}

function findTimeIndex(t: number): number {
  if (!result) return 0
  const pts = result.points
  // Binary search for nearest time
  let lo = 0, hi = pts.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (pts[mid].processed.t < t) lo = mid + 1
    else hi = mid
  }
  return lo
}

// ─── Readout ────────────────────────────────────────────────────────────────

// ─── Moment Inset Update ────────────────────────────────────────────────────

function updateMomentInset() {
  if (!momentInset || !scene || !controlSolverToggle.checked) {
    if (momentInset) momentInset.visible = false
    return
  }
  momentInset.visible = true
  const s = scene.lastOverlayState

  // Auto-detect mode from current point's flight phase
  const idx = parseInt(scrubber.value) || 0
  const pt = result?.points[idx]
  const fm = pt?.flightMode?.mode ?? 0
  const isCanopyPhase = fm === 5 || fm === 6 || fm === 7  // DEPLOY, CANOPY, LANDING

  if (isCanopyPhase) {
    momentInset.setMode('canopy')
    momentInset.setControlMap(s.canopyControlMap ?? null)
    // Use batch-solved convergence when available (more reliable than per-frame overlay)
    const batchConverged = pt?.solvedControls?.mode === 'canopy' ? pt.solvedControls.converged : s.canopyConverged
    momentInset.update(s.canopyMoments, s.canopyCanopyControls, batchConverged)
  } else {
    momentInset.setMode('wingsuit')
    momentInset.setControlMap(null)
    const batchConverged = pt?.solvedControls?.mode === 'wingsuit' ? pt.solvedControls.converged : s.converged
    momentInset.update(s.moments, s.controls, batchConverged)
  }
}

/** Push solved controls to chart swept polar (updates every frame) */
function updateChartPolar() {
  if (!charts) return
  const idx = parseInt(scrubber.value) || 0
  if (scene && controlSolverToggle.checked) {
    const s = scene.lastOverlayState
    // Pick controls matching current flight phase
    const pt = result?.points[idx]
    const fm = pt?.flightMode?.mode ?? 0
    const isCanopyPhase = fm === 5 || fm === 6 || fm === 7
    const controls = isCanopyPhase
      ? s.canopySolvedSegmentControls
      : s.solvedSegmentControls
    if (controls) {
      charts.setSolvedControls(controls, idx)
      return
    }
  }
  // Solver off or no controls — still need to sweep with correct polar for flight phase
  charts.setSolvedControls(defaultControls(), idx)
}

function updateLegends(index: number, fraction = 0) {
  if (!result) return
  const pt = result.points[index]
  if (!pt) return
  legendIndex = index
  legendFraction = fraction

  const metrics = startMetrics?.at(index, fraction) ?? null
  inertialStartLegend?.update(metrics)
  bodyStartLegend?.update(metrics)

  inertialLegend?.update(pt)

  if (bodyLegend && scene) {
    const s = scene.lastOverlayState
    const fm = pt.flightMode?.mode ?? 0
    const isCanopyPhase = fm === 5 || fm === 6 || fm === 7
    if (isCanopyPhase) {
      const batchConverged = pt.solvedControls?.mode === 'canopy' ? pt.solvedControls.converged : s.canopyConverged
      bodyLegend.update({
        pt,
        converged: batchConverged,
        controlPitch: 0,
        controlRoll: 0,
        controlYaw: 0,
        mode: 'canopy',
        brakeLeft: s.canopyCanopyControls?.brakeLeft ?? pt.solvedControls?.brakeLeft ?? 0,
        brakeRight: s.canopyCanopyControls?.brakeRight ?? pt.solvedControls?.brakeRight ?? 0,
        frontRiserLeft: s.canopyCanopyControls?.frontRiserLeft ?? pt.solvedControls?.frontRiserLeft ?? 0,
        frontRiserRight: s.canopyCanopyControls?.frontRiserRight ?? pt.solvedControls?.frontRiserRight ?? 0,
      })
    } else {
      bodyLegend.update({
        pt,
        converged: s.converged,
        controlPitch: s.controls.pitch,
        controlRoll: s.controls.roll,
        controlYaw: s.controls.yaw,
        mode: 'wingsuit',
      })
    }
  }
}

// ─── Readout ────────────────────────────────────────────────────────────────

const readoutEl = document.getElementById('readout')!

// ─── Overlay toggle ─────────────────────────────────────────────────────────
const overlaySelect = document.getElementById('overlay-mode') as HTMLSelectElement
function readOverlayMode(): OverlayMode {
  return overlaySelect.value === 'start' ? 'start' : overlaySelect.value === 'none' ? 'none' : 'data'
}
function applyOverlayMode() {
  const mode = readOverlayMode()
  document.querySelectorAll<HTMLElement>('.data-legend').forEach(el => {
    el.style.display = mode === 'data' ? '' : 'none'
  })
  document.querySelectorAll<HTMLElement>('.start-metrics-legend').forEach(el => {
    el.style.display = mode === 'start' ? '' : 'none'
  })
  readoutEl.style.display = mode === 'data' ? '' : 'none'
  updateLegends(legendIndex, legendFraction)
}
overlaySelect.addEventListener('change', applyOverlayMode)

// ─── Scene display toggles ──────────────────────────────────────────────────
const displayToggles = {
  forcesVisible: document.getElementById('forces-toggle') as HTMLInputElement,
  rotationRatesVisible: document.getElementById('rotation-rates-toggle') as HTMLInputElement,
  rotationAccelsVisible: document.getElementById('rotation-accels-toggle') as HTMLInputElement,
  accelBallVisible: document.getElementById('accel-ball-toggle') as HTMLInputElement,
  positionTrailsVisible: document.getElementById('position-trails-toggle') as HTMLInputElement,
  windVectorVisible: document.getElementById('wind-vector-toggle') as HTMLInputElement,
}

function readDisplayOptions(): import('./capture-session').GPSDisplayOptions {
  return {
    forcesVisible: displayToggles.forcesVisible.checked,
    rotationRatesVisible: displayToggles.rotationRatesVisible.checked,
    rotationAccelsVisible: displayToggles.rotationAccelsVisible.checked,
    accelBallVisible: displayToggles.accelBallVisible.checked,
    positionTrailsVisible: displayToggles.positionTrailsVisible.checked,
    windVectorVisible: displayToggles.windVectorVisible.checked,
  }
}

function applyDisplayOptions() {
  const options = readDisplayOptions()
  scene?.setDisplayOptions(options)
  bodyScene?.setDisplayOptions(options)
}

for (const toggle of Object.values(displayToggles)) {
  toggle.addEventListener('change', applyDisplayOptions)
}

// ─── Control Solver toggle ──────────────────────────────────────────────────
const controlSolverToggle = document.getElementById('control-solver-toggle') as HTMLInputElement
controlSolverToggle.addEventListener('change', () => {
  const enabled = controlSolverToggle.checked
  scene?.setControlSolverEnabled(enabled)
  bodyScene?.setControlSolverEnabled(enabled)
})

// ─── Hide GLB toggle ────────────────────────────────────────────────────────
const hideGlbToggle = document.getElementById('hide-glb') as HTMLInputElement
hideGlbToggle.addEventListener('change', () => {
  const hidden = hideGlbToggle.checked
  scene?.setGlbHidden(hidden)
  bodyScene?.setGlbHidden(hidden)
})

// ─── Heading Lock toggle ─────────────────────────────────────────────────────
const headingLockToggle = document.getElementById('heading-lock') as HTMLInputElement
const headingLockReverseToggle = document.getElementById('heading-lock-reverse') as HTMLInputElement
const headingLockReverseLabel = document.getElementById('heading-lock-reverse-label') as HTMLElement

// Reverse is a sub-option of Heading Lock: only enabled while lock is on.
function syncHeadingLockReverseUi() {
  headingLockReverseToggle.disabled = !headingLockToggle.checked
  headingLockReverseLabel.style.opacity = headingLockToggle.checked ? '1' : '0.5'
}
headingLockToggle.addEventListener('change', syncHeadingLockReverseUi)
syncHeadingLockReverseUi()

// ─── Axis helper mode ───────────────────────────────────────────────────────
const axisHelperSelect = document.getElementById('axis-helper-mode') as HTMLSelectElement
axisHelperSelect.addEventListener('change', () => {
  const mode = axisHelperSelect.value as 'none' | 'frame' | 'all'
  if (scene) scene.setAxisMode(mode)
  if (bodyScene) bodyScene.setAxisMode(mode)
})

function updateReadout(index: number) {
  if (!result || index >= result.points.length) return
  windFlag.update(result.points[index])
  const p = result.points[index]
  const g = p.processed
  const a = p.aero
  const fm = p.flightMode
  const br = p.bodyRates

  const ms2mph = 2.237
  const ms2kmh = 3.6
  const r2d = 180 / Math.PI

  const ld = a.cd > 0.001 ? a.cl / a.cd : 0
  const psiDeg = ((a.psi * r2d) % 360 + 360) % 360

  // Deploy replay state for this point
  const drp = currentDeployTimeline?.points[index]
  const isCanopyPhase = fm?.mode === 6 || fm?.mode === 5 || fm?.mode === 7 // CANOPY, DEPLOY, or LANDING
  const displayAoaDeg = isCanopyPhase && drp?.canopyState?.valid
    ? drp.canopyAoaDeg
    : a.aoa * r2d
  const aoaLabel = isCanopyPhase && drp?.canopyState?.valid ? 'α (Canopy)' : 'α (AOA)'

  // Implied riser-force differential ΔF_b from transversal model (eq 7).
  // Only valid in canopy phase with full/blended roll mode.
  const cs = drp?.canopyState
  const deltaFb_N = (isCanopyPhase && cs?.valid && Number.isFinite(cs.deltaFb_N))
    ? cs.deltaFb_N : NaN

  // Deploy section HTML
  let deployHtml = ''
  if (drp && drp.subPhase !== 'pre_deploy') {
    const subPhaseLabel: Record<string, string> = {
      pc_toss: '🪂 PC Toss',
      bridle_stretch: '📏 Bridle Stretch',
      line_stretch: '⚡ Line Stretch',
      max_aoa: '📐 Max AoA',
      snivel: '🌀 Snivel',
      surge: '🏄 Surge',
      full_flight: '✈️ Full Flight',
      pre_deploy: '—',
    }
    const tls = drp.timeSinceLineStretch
    const tlsStr = tls != null ? `${tls >= 0 ? '+' : ''}${tls.toFixed(2)}s` : '—'
    deployHtml = `
    <div class="section">Deployment Replay</div>
    <div class="row"><span class="label">Sub-Phase</span><span class="value">${subPhaseLabel[drp.subPhase] ?? drp.subPhase}</span></div>
    <div class="row"><span class="label">t from LS</span><span class="value">${tlsStr}</span></div>
    <div class="row"><span class="label">Deploy</span><span class="value">${(drp.deployFraction * 100).toFixed(0)}%</span></div>
    <div class="row"><span class="label">Canopy α</span><span class="value">${isNaN(drp.canopyAoaDeg) ? '—' : drp.canopyAoaDeg.toFixed(1) + '°'}</span></div>
    <div class="row"><span class="label">Trust</span><span class="value" style="color:${drp.canopyTrust ? '#44ff66' : '#ff8844'}">${drp.canopyTrust ? 'Yes' : 'Low'}</span></div>`
  }

  // Override flight mode label during deployment sub-phases
  const deployModeLabel = (drp && drp.subPhase !== 'pre_deploy' && drp.subPhase !== 'full_flight')
    ? 'Deploy' : (fm?.modeString ?? 'N/A')

  readoutEl.innerHTML = `
    <div class="section">Flight Mode</div>
    <div class="row"><span class="label">Mode</span><span class="value">${deployModeLabel}</span></div>
    ${deployHtml}
    <div class="section">Position</div>
    <div class="row"><span class="label">Altitude</span><span class="value">${g.hMSL.toFixed(0)} m (${(g.hMSL * 3.281).toFixed(0)} ft)</span></div>
    <div class="row"><span class="label">N / E</span><span class="value">${g.posN.toFixed(0)} / ${g.posE.toFixed(0)} m</span></div>
    <div class="section">Velocity</div>
    <div class="row"><span class="label">Airspeed</span><span class="value">${g.airspeed.toFixed(1)} m/s (${(g.airspeed * ms2mph).toFixed(0)} mph)</span></div>
    <div class="row"><span class="label">Ground</span><span class="value">${g.groundSpeed.toFixed(1)} m/s (${(g.groundSpeed * ms2mph).toFixed(0)} mph)</span></div>
    <div class="row"><span class="label">Vert</span><span class="value">${(-g.velD).toFixed(1)} m/s (${(-g.velD * ms2mph).toFixed(0)} mph)</span></div>
    <div class="section">Orientation (Euler)</div>
    <div class="row"><span class="label">φ (Bank)</span><span class="value">${(a.roll * r2d).toFixed(1)}°</span></div>
    <div class="row"><span class="label">θ (Pitch)</span><span class="value">${(a.theta * r2d).toFixed(1)}°</span></div>
    <div class="row"><span class="label">ψ (Heading)</span><span class="value">${psiDeg.toFixed(1)}°</span></div>
    <div class="row"><span class="label">γ (FPA)</span><span class="value">${(a.gamma * r2d).toFixed(1)}°</span></div>
    <div class="section">Body Rates</div>
    <div class="row"><span class="label">p (roll)</span><span class="value">${(br?.p ?? 0).toFixed(1)} °/s</span></div>
    <div class="row"><span class="label">q (pitch)</span><span class="value">${(br?.q ?? 0).toFixed(1)} °/s</span></div>
    <div class="row"><span class="label">r (yaw)</span><span class="value">${(br?.r ?? 0).toFixed(1)} °/s</span></div>
    <div class="section">Aerodynamics</div>
    <div class="row"><span class="label">${aoaLabel}</span><span class="value">${displayAoaDeg.toFixed(1)}°</span></div>
    ${Number.isFinite(deltaFb_N) ? `<div class="row"><span class="label">ΔF_b (riser)</span><span class="value">${deltaFb_N!.toFixed(1)} N</span></div>` : ''}
    <div class="row"><span class="label">CL</span><span class="value">${a.cl.toFixed(3)}</span></div>
    <div class="row"><span class="label">CD</span><span class="value">${a.cd.toFixed(3)}</span></div>
    <div class="row"><span class="label">L/D</span><span class="value">${ld.toFixed(2)}</span></div>
    <div class="row"><span class="label">kL / kD</span><span class="value">${a.kl.toFixed(3)} / ${a.kd.toFixed(3)}</span></div>
    <div class="row"><span class="label">q̄</span><span class="value">${g.qbar.toFixed(0)} Pa</span></div>
    <div class="row"><span class="label">ρ</span><span class="value">${g.rho.toFixed(4)} kg/m³</span></div>
    <div class="row"><span class="label">AOA residual</span><span class="value">${a.aoaResidual.toFixed(4)}</span></div>
    ${controlSolverToggle.checked ? `
    <div class="section">Control Solver</div>
    <div class="row"><span class="label">Converged</span><span class="value" style="color:${p.solvedControls?.converged ? '#44ff66' : '#ff4444'}">${p.solvedControls?.converged ? 'Yes' : 'No'}</span></div>
    ${p.solvedControls?.mode === 'canopy' ? `
    <div class="row"><span class="label">Brake L</span><span class="value">${((p.solvedControls?.brakeLeft ?? 0) * 100).toFixed(0)}%</span></div>
    <div class="row"><span class="label">Brake R</span><span class="value">${((p.solvedControls?.brakeRight ?? 0) * 100).toFixed(0)}%</span></div>
    <div class="row"><span class="label">F.Riser L</span><span class="value">${((p.solvedControls?.frontRiserLeft ?? 0) * 100).toFixed(0)}%</span></div>
    <div class="row"><span class="label">F.Riser R</span><span class="value">${((p.solvedControls?.frontRiserRight ?? 0) * 100).toFixed(0)}%</span></div>
    ` : `
    <div class="row"><span class="label">Pitch</span><span class="value">${(p.solvedControls?.pitchThrottle ?? 0).toFixed(3)}</span></div>
    <div class="row"><span class="label">Roll</span><span class="value">${(p.solvedControls?.rollThrottle ?? 0).toFixed(3)}</span></div>
    <div class="row"><span class="label">Yaw</span><span class="value">${(p.solvedControls?.yawThrottle ?? 0).toFixed(3)}</span></div>
    `}
    ` : ''}
  `
}

// ─── Video Sync (optional LRV/MP4 background) ──────────────────────────────

const bgVideoEl = document.getElementById('bg-video') as HTMLVideoElement
const videoSync = new VideoSync(bgVideoEl)
const videoLoadBtn = document.getElementById('video-load-btn')!
const videoFileInput = document.getElementById('video-file-input') as HTMLInputElement
const videoStatus = document.getElementById('video-status')!
const videoControlsBody = document.getElementById('video-controls-body')!
const videoVisible = document.getElementById('video-visible') as HTMLInputElement
const videoFlipH = document.getElementById('video-flip-h') as HTMLInputElement
const videoRotation = document.getElementById('video-rotation') as HTMLSelectElement
const videoOffset = document.getElementById('video-offset') as HTMLInputElement
const videoOffsetNum = document.getElementById('video-offset-num') as HTMLInputElement
const videoOpacity = document.getElementById('video-opacity') as HTMLInputElement
const videoUnload = document.getElementById('video-unload')!

videoLoadBtn.addEventListener('click', () => videoFileInput.click())
videoFileInput.addEventListener('change', () => {
  const file = videoFileInput.files?.[0]
  if (!file) return
  videoSync.loadFile(file)
  videoStatus.textContent = file.name
  videoControlsBody.style.display = 'block'
  // Reset transient state to current UI values
  videoSync.setOffset(parseFloat(videoOffset.value) || 0)
  videoSync.setVisible(videoVisible.checked)
  videoSync.setRotation(parseInt(videoRotation.value, 10) || 0)
  videoSync.setFlipH(videoFlipH.checked)
  videoSync.setOpacity(parseFloat(videoOpacity.value) || 1)
  // Once metadata is parsed, snap the video to the current playhead frame
  // instead of frame 0. One-shot listener; replaces any prior one.
  const onMeta = () => {
    bgVideoEl.removeEventListener('loadedmetadata', onMeta)
    if (replay) videoSync.update(replay.time, replay.playing, replay.speed)
  }
  bgVideoEl.addEventListener('loadedmetadata', onMeta)
})
videoUnload.addEventListener('click', () => {
  videoSync.unload()
  videoFileInput.value = ''
  videoStatus.textContent = 'No video'
  videoControlsBody.style.display = 'none'
})
videoVisible.addEventListener('change', () => videoSync.setVisible(videoVisible.checked))
videoFlipH.addEventListener('change', () => videoSync.setFlipH(videoFlipH.checked))
videoRotation.addEventListener('change', () => videoSync.setRotation(parseInt(videoRotation.value, 10) || 0))
videoOpacity.addEventListener('input', () => videoSync.setOpacity(parseFloat(videoOpacity.value) || 0))

function setVideoOffsetFromUI(s: number) {
  const clamped = Math.max(-1500, Math.min(1500, s))
  videoSync.setOffset(clamped)
  videoOffset.value = String(clamped)
  videoOffsetNum.value = clamped.toFixed(2)
  // While paused, re-seek the video so the user sees the new offset frame
  // immediately. While playing, the next replay tick will drift-correct.
  if (replay && !replay.playing) videoSync.update(replay.time, false, 1)
}
videoOffset.addEventListener('input', () => setVideoOffsetFromUI(parseFloat(videoOffset.value) || 0))
videoOffsetNum.addEventListener('change', () => setVideoOffsetFromUI(parseFloat(videoOffsetNum.value) || 0))
;(document.getElementById('video-nudge-mframe')!).addEventListener('click', () => setVideoOffsetFromUI(videoSync.offset - videoSync.frameDt))
;(document.getElementById('video-nudge-mtenth')!).addEventListener('click', () => setVideoOffsetFromUI(videoSync.offset - 0.1))
;(document.getElementById('video-nudge-zero')!).addEventListener('click', () => setVideoOffsetFromUI(0))
;(document.getElementById('video-nudge-ptenth')!).addEventListener('click', () => setVideoOffsetFromUI(videoSync.offset + 0.1))
;(document.getElementById('video-nudge-pframe')!).addEventListener('click', () => setVideoOffsetFromUI(videoSync.offset + videoSync.frameDt))

// ─── Head Sensor Loading ────────────────────────────────────────────────────

const headSensorBtn = document.getElementById('head-sensor-btn')!
const headSensorInput = document.getElementById('head-sensor-input') as HTMLInputElement
const headSensorStatus = document.getElementById('head-sensor-status')!
const headTimeOffset = document.getElementById('head-time-offset') as HTMLInputElement
const headSourceSelect = document.getElementById('head-source-select') as HTMLSelectElement

// ─── Head model source (Fused CSV / Camera / in-app ESKF) ──────────────────
type HeadSource = 'fused' | 'camera' | 'eskf'
let fusedHead: { points: HeadSensorPoint[]; offset: number } | null = null
let cameraHeadPoints: CameraSensorPoint[] | null = null
let eskfHead: { points: HeadSensorPoint[]; offset: number } | null = null

/**
 * Push the selected source to both scenes. Camera orientation is overlaid on
 * the fused-CSV sensor vectors (the renderer's previous camera-priority
 * behaviour); the ESKF source supplies both orientation and vectors.
 */
function applyHeadSource() {
  const src = headSourceSelect.value as HeadSource
  const sensor = src === 'eskf' ? eskfHead : fusedHead
  const camera = src === 'camera' ? cameraHeadPoints ?? [] : []
  for (const s of [scene, bodyScene]) {
    s?.setHeadSensorData(sensor?.points ?? [], sensor?.offset ?? 0)
    s?.setCameraData(camera)
  }
}

function selectHeadSource(src: HeadSource) {
  headSourceSelect.value = src
  applyHeadSource()
}

/**
 * Loading fused data keeps camera selected if camera data exists (camera used to
 * take priority). Automated loads (`keepEskf`) also keep an available ESKF head.
 */
function onFusedHeadLoaded(points: HeadSensorPoint[], offset: number, keepEskf = false) {
  fusedHead = { points, offset }
  const cur = headSourceSelect.value
  if ((cur === 'camera' && cameraHeadPoints?.length) || (keepEskf && cur === 'eskf' && eskfHead)) applyHeadSource()
  else selectHeadSource('fused')
}

function isHeadSource(v: string | null | undefined): v is HeadSource {
  return v === 'fused' || v === 'camera' || v === 'eskf'
}

/** Select a requested source (URL / capture session) if its data loaded; returns whether it did. */
function selectHeadSourceIfAvailable(src: HeadSource): boolean {
  const ok = src === 'eskf' ? !!eskfHead : src === 'camera' ? !!cameraHeadPoints?.length : !!fusedHead
  if (ok) selectHeadSource(src)
  else console.warn(`Head source '${src}' requested but its data is not loaded; keeping '${headSourceSelect.value}'`)
  return ok
}

headSourceSelect.addEventListener('change', applyHeadSource)

headSensorBtn.addEventListener('click', () => headSensorInput.click())

headSensorInput.addEventListener('change', async () => {
  const file = headSensorInput.files?.[0]
  if (!file) return
  headSensorStatus.textContent = `Loading ${file.name}...`

  const text = await file.text()
  const { points, gpsStartIndex } = parseHeadSensorCSV(text)

  if (points.length === 0) {
    headSensorStatus.textContent = 'No valid data found'
    return
  }

  // Auto-compute time offset using gps_time column (absolute UTC)
  // sensorGpsTimeMs = absolute UTC at first sensor GPS point
  // GPS pipeline t=0 = GNSSData[0].timestamp (ms since epoch)
  // offset = gps_pipeline_t_at_sensor_gps_start - sensor_t_at_gps_start
  let offset = parseFloat(headTimeOffset.value) || 0
  const userSetOffset = headTimeOffset.value !== '' && headTimeOffset.value !== '0'
  if (gpsStartIndex >= 0 && !userSetOffset && result) {
    const sensorGpsTimeMs = points[gpsStartIndex].gpsTimeMs
    const pipelineEpochMs = result?.startEpochMs ?? NaN
    if (!isNaN(sensorGpsTimeMs) && !isNaN(pipelineEpochMs)) {
      // GPS pipeline t corresponding to sensor's first GPS moment
      const pipelineT = (sensorGpsTimeMs - pipelineEpochMs) / 1000
      // Sensor normalized t at that same moment
      const sensorT = points[gpsStartIndex].t
      // sensorTime = gpsTime + offset → offset = sensorT - pipelineT
      offset = sensorT - pipelineT
      headTimeOffset.value = offset.toFixed(2)
      console.log(`Head sensor auto-align via gps_time: sensorT=${sensorT.toFixed(2)}s → pipelineT=${pipelineT.toFixed(2)}s → offset=${offset.toFixed(2)}s`)
    } else if (gpsStartIndex >= 0) {
      // Fallback: no gps_time column, assume GPS starts at pipeline t=0
      offset = points[gpsStartIndex].t
      headTimeOffset.value = offset.toFixed(2)
      console.log(`Head sensor auto-align (fallback): GPS at sensorT=${points[gpsStartIndex].t.toFixed(2)}s → offset=${offset.toFixed(2)}s`)
    }
  }

  onFusedHeadLoaded(points, offset)
  headSensorStatus.textContent = `${points.length} pts (${points[0].t.toFixed(1)}s → ${points[points.length - 1].t.toFixed(1)}s) offset=${offset.toFixed(1)}s`

  // File pickers don't expose a server path; assume the CSV sits beside the track
  // in public/ so capture URLs can reload it.
  loadedSensorPath = await resolveServedSensorPath(file.name)
  if (!loadedSensorPath) {
    headSensorStatus.textContent += ' — not found beside track in public/, PNG capture won\'t include it'
  }
})

/** Return `<trackFolder>/<fileName>` if the dev server actually serves it, else null. */
async function resolveServedSensorPath(fileName: string): Promise<string | null> {
  if (!loadedTrackPath) return null
  const slash = loadedTrackPath.lastIndexOf('/')
  const candidate = slash >= 0 ? `${loadedTrackPath.substring(0, slash)}/${fileName}` : fileName
  try {
    const resp = await fetch(`/${candidate}`, { method: 'HEAD' })
    const ct = resp.headers.get('content-type') || ''
    if (resp.ok && !ct.includes('html')) return candidate
  } catch { /* fall through */ }
  console.warn(`Head sensor: /${candidate} not served — capture URL will omit sensor`)
  return null
}

headTimeOffset.addEventListener('change', () => {
  // The offset field belongs to the fused CSV; the ESKF source is synced from $TIME.
  const offset = parseFloat(headTimeOffset.value) || 0
  if (fusedHead) fusedHead.offset = offset
  if (headSourceSelect.value !== 'eskf') {
    scene?.setHeadTimeOffset(offset)
    bodyScene?.setHeadTimeOffset(offset)
  }
})

// ─── In-app ESKF (raw SENSOR.CSV + TRACK.CSV) ───────────────────────────────

const eskfSensorBtn = document.getElementById('eskf-sensor-btn')!
const eskfSensorInput = document.getElementById('eskf-sensor-input') as HTMLInputElement
const eskfSensorStatus = document.getElementById('eskf-sensor-status')!
const eskfProgressRow = document.getElementById('eskf-progress-row')!
const eskfProgress = document.getElementById('eskf-progress') as HTMLProgressElement
const eskfCancelBtn = document.getElementById('eskf-cancel-btn')!
const eskfSummary = document.getElementById('eskf-summary')!
const eskfSyncInfo = document.getElementById('eskf-sync')!
const eskfGpsShiftInput = document.getElementById('eskf-gps-shift') as HTMLInputElement
const eskfRunner = new EskfRunner()

/** Manual GPS shift (s) for the next track load from URL `gpsShift=` / capture session; else the per-track saved value. */
let eskfGpsShiftOverride: number | null = null
const gpsShiftStorageKey = () => `polar.eskfGpsShift:${loadedTrackPath ?? ''}`

function readEskfGpsShift(): number {
  const v = parseFloat(eskfGpsShiftInput.value)
  return Number.isFinite(v) ? Math.max(-5, Math.min(5, v)) : 0
}

function eskfRunSettings(): PolarEskfSettings {
  return { ...DEFAULT_POLAR_ESKF_SETTINGS, gpsTimeShiftSeconds: readEskfGpsShift() }
}

eskfGpsShiftInput.addEventListener('change', () => {
  const v = readEskfGpsShift()
  eskfGpsShiftInput.value = String(v)
  try {
    if (v === 0) localStorage.removeItem(gpsShiftStorageKey())
    else localStorage.setItem(gpsShiftStorageKey(), String(v))
  } catch { /* storage unavailable */ }
  eskfPending = runEskfIfReady()
})

interface EskfSensorSource {
  blob: Blob
  name: string
  /** Cache identity (file name/size/mtime or served path/size/Last-Modified). */
  key: string
  /** Path under public/ when the dev server serves it (captures reload it from there). */
  servedPath: string | null
  /** 'auto' = found beside the track; dropped when another track loads. */
  origin: 'auto' | 'manual'
}
let eskfSensor: EskfSensorSource | null = null
let eskfResult: PolarEskfResult | null = null
/** Track (pipeline startEpochMs) the ESKF result belongs to. */
let eskfResultEpochMs: number | null = null
let eskfRunToken = 0
/** Resolves once the ESKF triggered by the latest track/sensor load has finished (true = ESKF head ready). */
let eskfPending: Promise<boolean> = Promise.resolve(false)
/** Explicit SENSOR.CSV path for the next track load (URL `eskfSensor=` / capture session). */
let eskfSensorOverridePath: string | null = null

eskfSensorBtn.addEventListener('click', () => eskfSensorInput.click())
eskfSensorInput.addEventListener('change', async () => {
  const file = eskfSensorInput.files?.[0]
  eskfSensorInput.value = ''
  if (!file) return
  eskfSensorStatus.textContent = `${file.name} (${(file.size / 1e6).toFixed(0)} MB)`
  const servedPath = await resolveServedSensorPath(file.name)
  eskfSensor = { blob: file, name: file.name, key: fileCacheKey(file), servedPath, origin: 'manual' }
  eskfPending = runEskfIfReady()
  if (!servedPath) eskfSensorStatus.textContent += ' — not found beside track in public/, PNG capture won\'t include it'
})
eskfCancelBtn.addEventListener('click', () => eskfRunner.cancel())

/** True if the first 64 KB of a SENSOR.CSV declares (or carries) firmware device quaternions. */
async function sniffDeviceQuaternions(blob: Blob): Promise<boolean> {
  const head = await blob.slice(0, 65536).text()
  const col = head.match(/^\$COL,IMU,.*$/m)
  if (col) return /(^|,)q_w(,|\s*$)/.test(col[0])
  const imu = head.match(/^\$IMU,.*$/m)
  return !!imu && imu[0].trim().split(',').length > 9
}

/** Fetch a data file served from public/; null when absent or Vite's SPA HTML fallback. */
async function fetchServedBlob(path: string): Promise<{ blob: Blob; key: string } | null> {
  try {
    const resp = await fetch(`/${path}`)
    if (!resp.ok || (resp.headers.get('content-type') || '').includes('html')) return null
    const blob = await resp.blob()
    return { blob, key: `url:${path}:${blob.size}:${resp.headers.get('last-modified') ?? ''}` }
  } catch {
    return null
  }
}

/**
 * SENSOR.CSV beside the loaded track (or the explicit override path). Auto-detected
 * files without device quaternions are skipped — old firmware would get a level
 * seed with unreliable heading, so the fused CSV stays preferred there.
 */
async function findEskfSensorBesideTrack(): Promise<EskfSensorSource | null> {
  const explicit = eskfSensorOverridePath
  const folder = getTrackFolder()
  const path = explicit ?? (folder ? `${folder}/SENSOR.CSV` : null)
  if (!path) return null
  const served = await fetchServedBlob(path)
  if (!served) {
    if (explicit) eskfSummary.textContent = `ESKF: /${explicit} not found`
    return null
  }
  if (!explicit && !(await sniffDeviceQuaternions(served.blob))) {
    eskfSensorStatus.textContent = `/${path} has no device quaternions (old firmware) — not auto-run; load it manually for a level-seed ESKF`
    return null
  }
  eskfSensorStatus.textContent = `/${path} (${(served.blob.size / 1e6).toFixed(0)} MB, auto-loaded)`
  return { blob: served.blob, name: path.split('/').pop() || 'SENSOR.CSV', key: served.key, servedPath: path, origin: 'auto' }
}

/** A new track invalidates the previous ESKF head; auto-load SENSOR.CSV beside it or re-run a manual one. */
function onTrackLoadedForEskf() {
  if (eskfHead) {
    eskfHead = null
    eskfResult = null
    if (headSourceSelect.value === 'eskf') applyHeadSource()
  }
  let stored: string | null = null
  try { stored = localStorage.getItem(gpsShiftStorageKey()) } catch { /* storage unavailable */ }
  eskfGpsShiftInput.value = String(eskfGpsShiftOverride ?? (stored != null ? parseFloat(stored) || 0 : 0))
  eskfSyncInfo.textContent = ''
  eskfPending = (async () => {
    const found = await findEskfSensorBesideTrack()
    if (found) eskfSensor = found
    else if (eskfSensor?.origin === 'auto') {
      eskfSensor = null
      eskfSummary.textContent = ''
    }
    return runEskfIfReady()
  })()
}

async function runEskfIfReady(): Promise<boolean> {
  const src = eskfSensor
  if (!src) return false
  if (!result || !loadedTrackText) {
    eskfSummary.textContent = 'Waiting for TRACK.CSV…'
    return false
  }
  if (result.format !== 'flysight') {
    eskfSummary.textContent = 'The ESKF needs a FlySight TRACK.CSV (velN/E/D, sAcc, numSV).'
    return false
  }
  const token = ++eskfRunToken
  const startEpochMs = result.startEpochMs
  eskfProgress.value = 0
  eskfProgressRow.style.display = 'flex'
  eskfSummary.textContent = 'Reading SENSOR.CSV…'
  try {
    const r = await eskfRunner.run(`${src.key}|${textCacheKey(loadedTrackText)}`, {
      sensor: src.blob, track: loadedTrackText, startEpochMs, settings: eskfRunSettings(),
    }, {
      onProgress: (phase, fraction) => {
        if (token !== eskfRunToken) return
        eskfProgress.value = phase === 'replay' || phase === 'sync' ? fraction : 0
        eskfSummary.textContent = phase === 'replay' ? `Running ESKF… ${(fraction * 100).toFixed(0)}%`
          : phase === 'sync' ? 'Resolving $TIME whole second…'
          : phase === 'parsing' ? 'Parsing SENSOR.CSV…' : 'Reading SENSOR.CSV…'
      },
      onSensorInfo: info => {
        if (token !== eskfRunToken) return
        const dur = `${Math.floor(info.duration / 60)}:${(info.duration % 60).toFixed(0).padStart(2, '0')}`
        eskfSensorStatus.textContent = `${src.servedPath ? '/' + src.servedPath : src.name}: ${info.imuRate} Hz IMU, ${dur}, ${info.timeEntries} $TIME`
          + ` · sync t₀=${new Date(info.syncOffsetMs).toISOString().slice(11, 23)}Z (${info.syncOutliers} outlier${info.syncOutliers === 1 ? '' : 's'} ignored)`
          + ` · device quat ${info.hasDeviceQuaternion ? 'yes' : 'NO — level seed, heading unreliable'}`
      },
    })
    if (token !== eskfRunToken) return false
    eskfResult = r
    eskfResultEpochMs = startEpochMs
    ;(window as unknown as { __polarEskf?: PolarEskfResult }).__polarEskf = r
    const { points, gpsStartIndex } = eskfToHeadSensorPoints(r)
    const offset = headSensorAutoOffset(points, gpsStartIndex, startEpochMs) ?? 0
    eskfHead = { points, offset }
    eskfSummary.textContent = formatEskfSummary(r) + (r.warnings.length ? ` · ⚠ ${r.warnings.join('; ')}` : '')
    eskfSyncInfo.textContent = `Sync: ${formatEskfSync(r)}`
    selectHeadSource('eskf')
    // Refine exit / line-stretch timing from the raw IMU now that it is on the pipeline clock.
    if (result?.startEpochMs === startEpochMs) {
      try {
        applyHeadMotionCorrection(r)
      } catch (e) {
        eskfSummary.textContent += ` · head-motion correction failed: ${e instanceof Error ? e.message : String(e)}`
        console.error('Head-motion correction failed:', e)
      }
      detectFlightEvents()
      recalcCanopy()
    }
    return true
  } catch (e) {
    if (token !== eskfRunToken) return false
    eskfSummary.textContent = e instanceof EskfCancelledError ? 'Cancelled' : `ESKF failed: ${e instanceof Error ? e.message : String(e)}`
    if (!(e instanceof EskfCancelledError)) console.error('ESKF run failed:', e)
    return false
  } finally {
    if (token === eskfRunToken) eskfProgressRow.style.display = 'none'
  }
}

/** Head-motion (lever-arm) GPS correction is off by default: the head/neck model is not
 *  good enough yet and it added more artifacts than it removed. `?headMotion=1` opts in. */
const HEAD_MOTION_CORRECTION = new URLSearchParams(window.location.search).get('headMotion') === '1'

function applyHeadMotionCorrection(eskf: PolarEskfResult): void {
  if (!result || !loadedTrackText || !activePipelineConfig || result.format !== 'flysight') return
  if (!HEAD_MOTION_CORRECTION) return
  if (!eskf.inputs.hasDeviceQuaternion) {
    eskfSummary.textContent += ' · head-motion correction skipped: ESKF heading is not device-seeded'
    return
  }

  const gnssData = parseTrackCSV(loadedTrackText).gnssData
  const correction = correctGnssForHeadMotion(gnssData, eskf, result.startEpochMs)
  if (correction.correctedCount === 0) {
    eskfSummary.textContent += ' · head-motion correction: no overlapping initialized GPS samples'
    return
  }

  const points = processGNSSData(correction.gnssData, activePipelineConfig)
  result = { ...result, points, pointCount: points.length }
  charts?.setData(points)
  scene?.setData(points)
  bodyScene?.setData(points)
  replay?.setData(points)
  captureHandler?.setData(points, loadedFlightDateStr)
  eskfSummary.textContent += ` · head-motion correction applied to ${correction.correctedCount}/${gnssData.length} GPS fixes`
}

// ─── Belly Sensor (AOA correlation) ─────────────────────────────────────────

const bellySensorBtn = document.getElementById('belly-sensor-btn')!
const bellySensorInput = document.getElementById('belly-sensor-input') as HTMLInputElement
const bellySensorStatus = document.getElementById('belly-sensor-status')!
const bellyTimeOffset = document.getElementById('belly-time-offset') as HTMLInputElement
const bellyDiagExportBtn = document.getElementById('belly-diag-export-btn')!
let bellyPoints: BellySensorPoint[] = []
let bellyFileName = ''
let bellyGpsStartIndex = -1

bellySensorBtn.addEventListener('click', () => bellySensorInput.click())

bellySensorInput.addEventListener('change', async () => {
  const file = bellySensorInput.files?.[0]
  if (!file) return
  bellySensorStatus.textContent = `Loading ${file.name}...`
  const { points, gpsStartIndex } = parseBellySensorCSV(await file.text())
  if (points.length === 0) {
    bellySensorStatus.textContent = 'No valid data found'
    return
  }
  bellyPoints = points
  bellyFileName = file.name
  bellyGpsStartIndex = gpsStartIndex
  bellyTimeOffset.value = '0'
  alignBellyOffset()
  const nAoa = points.filter(p => !isNaN(p.aoa)).length
  bellySensorStatus.textContent = `${points.length} pts (${points[0].t.toFixed(1)}s → ${points[points.length - 1].t.toFixed(1)}s), ${nAoa} with aoa/beta, offset=${bellyTimeOffset.value}s`
})

/** Same gps_time alignment as the head sensor: sensorT = pipelineT + offset. */
function alignBellyOffset(): boolean {
  if (!result || bellyGpsStartIndex < 0) return false
  const p = bellyPoints[bellyGpsStartIndex]
  if (isNaN(p.gpsTimeMs)) return false
  bellyTimeOffset.value = (p.t - (p.gpsTimeMs - result.startEpochMs) / 1000).toFixed(2)
  return true
}

bellyDiagExportBtn.addEventListener('click', () => {
  if (!result) { bellySensorStatus.textContent = 'Load a GPS track first'; return }
  // Belly file may have been imported before the track; align now if still untouched
  if (bellyPoints.length && (bellyTimeOffset.value === '' || bellyTimeOffset.value === '0')) alignBellyOffset()
  const offset = parseFloat(bellyTimeOffset.value) || 0
  const csv = buildBellyDiagnosticCSV(result, bellyPoints, offset)
  const base = (bellyFileName || 'belly').replace(/\.csv$/i, '')
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }))
  const a = document.createElement('a')
  a.href = url
  a.download = `${base}_aoa_diagnostic.csv`
  a.click()
  URL.revokeObjectURL(url)
  bellySensorStatus.textContent = `Exported ${result.points.length} rows${bellyPoints.length ? '' : ' (no belly data loaded — aero columns only)'}`
})

// ─── Camera Head Position Loading ───────────────────────────────────────────

const cameraHeadBtn = document.getElementById('camera-head-btn')!
const cameraHeadInput = document.getElementById('camera-head-input') as HTMLInputElement
const cameraHeadStatus = document.getElementById('camera-head-status')!
const cameraMountControls = document.getElementById('camera-mount-controls')!
const camOffsetHeading = document.getElementById('cam-offset-heading') as HTMLInputElement
const camOffsetPitch = document.getElementById('cam-offset-pitch') as HTMLInputElement
const camOffsetRoll = document.getElementById('cam-offset-roll') as HTMLInputElement
const camSyncOffset = document.getElementById('cam-sync-offset') as HTMLInputElement
const camGyroflowPath = document.getElementById('cam-gyroflow-path') as HTMLInputElement
const cameraConfigSave = document.getElementById('camera-config-save')!
const cameraConfigLoad = document.getElementById('camera-config-load')!

/** Stored raw CSV text for re-parse on sync offset change */
let cameraCSVText: string | null = null
/** Current camera sync offset in ms */
let cameraSyncOffsetMs = 0

/** Convert absolute filesystem path to Vite /@fs/ URL */
function fsPathToURL(absolutePath: string): string {
  const normalized = absolutePath.replace(/\\/g, '/')
  return '/@fs/' + encodeURI(normalized)
}

/** Get track folder from loadedTrackPath or URL params */
function getTrackFolder(): string | null {
  const track = loadedTrackPath || new URLSearchParams(window.location.search).get('track')
  if (!track) return null
  const lastSlash = track.lastIndexOf('/')
  return lastSlash >= 0 ? track.substring(0, lastSlash) : null
}

/** Read current mount offset from UI inputs */
function readMountOffset(): CameraMountOffset {
  return {
    headingDeg: parseFloat(camOffsetHeading.value) || 0,
    pitchDeg: parseFloat(camOffsetPitch.value) || 0,
    rollDeg: parseFloat(camOffsetRoll.value) || 0,
  }
}

/** Apply mount offset to both scenes */
function applyMountOffset() {
  const offset = readMountOffset()
  scene?.setCameraMountOffset(offset)
  bodyScene?.setCameraMountOffset(offset)
}

/** Fetch sync-result.json from a track folder in public/ */
async function fetchSyncResult(trackFolder: string): Promise<CameraSyncResult | null> {
  try {
    const resp = await fetch(`/${trackFolder}/sync-result.json`)
    if (!resp.ok) return null
    const ct = resp.headers.get('content-type') || ''
    if (ct.includes('html')) return null  // SPA fallback, not real JSON
    return parseSyncResult(await resp.text())
  } catch {
    return null
  }
}

/** Save sync-result.json to public/<trackFolder>/ via dev server API */
async function saveSyncConfig(trackFolder: string, config: Record<string, unknown>): Promise<boolean> {
  try {
    const resp = await fetch('/api/sync-config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trackFolder, config }),
    })
    return resp.ok
  } catch {
    return false
  }
}

/** Fetch gyroflow CSV from absolute path via Vite /@fs/ */
async function fetchGyroflowCSV(absolutePath: string): Promise<string | null> {
  const url = fsPathToURL(absolutePath)
  try {
    const resp = await fetch(url)
    if (!resp.ok) {
      console.error(`Failed to fetch gyroflow CSV from ${url}: ${resp.status}`)
      return null
    }
    return await resp.text()
  } catch (e) {
    console.error('Failed to fetch gyroflow CSV:', e)
    return null
  }
}

/** Load camera CSV data with a given sync offset */
function loadCameraCSVData(text: string, syncOffsetMs: number) {
  cameraCSVText = text
  cameraSyncOffsetMs = syncOffsetMs
  camSyncOffset.value = String(syncOffsetMs)
  const points = parseCameraSensorCSV(text, syncOffsetMs)
  if (points.length === 0) {
    cameraHeadStatus.textContent = 'No valid camera data found'
    return
  }
  cameraHeadPoints = points
  selectHeadSource('camera')
  applyMountOffset()
  cameraMountControls.style.display = ''
  const tStart = points[0].pipelineTimeS.toFixed(1)
  const tEnd = points[points.length - 1].pipelineTimeS.toFixed(1)
  cameraHeadStatus.textContent = `${points.length} pts (${tStart}s → ${tEnd}s) sync=${syncOffsetMs}ms`
}

/** Load camera data from sync-result.json (for URL auto-load or Load Config) */
async function loadCameraFromSyncResult(trackFolder: string): Promise<boolean> {
  const syncResult = await fetchSyncResult(trackFolder)
  if (!syncResult || !syncResult.gyroflow) return false

  camGyroflowPath.value = syncResult.gyroflow

  cameraHeadStatus.textContent = `Loading gyroflow CSV...`
  const text = await fetchGyroflowCSV(syncResult.gyroflow)
  if (!text) {
    cameraHeadStatus.textContent = `Failed to load: ${syncResult.gyroflow}`
    return false
  }

  // Apply mount offset from sync result if present
  if (syncResult.mountOffset) {
    camOffsetHeading.value = String(syncResult.mountOffset.headingDeg ?? 0)
    camOffsetPitch.value = String(syncResult.mountOffset.pitchDeg ?? -20)
    camOffsetRoll.value = String(syncResult.mountOffset.rollDeg ?? 0)
  }

  loadCameraCSVData(text, syncResult.offsetMs)
  console.log(`Camera loaded from sync-result.json: ${syncResult.gyroflow} (${syncResult.confidence})`)
  return true
}

// Button click → standard file picker for gyroflow CSV
cameraHeadBtn.addEventListener('click', () => cameraHeadInput.click())

cameraHeadInput.addEventListener('change', async () => {
  const file = cameraHeadInput.files?.[0]
  if (!file) return
  cameraHeadStatus.textContent = `Loading ${file.name}...`

  const text = await file.text()

  // Auto-detect sync offset from sync-result.json in track folder
  const trackFolder = getTrackFolder()
  let syncMs = 0
  if (trackFolder) {
    const existing = await fetchSyncResult(trackFolder)
    if (existing) {
      syncMs = existing.offsetMs
      console.log(`Auto-detected sync offset: ${syncMs}ms from sync-result.json`)
      // Also restore gyroflow path if present
      if (existing.gyroflow) camGyroflowPath.value = existing.gyroflow
    }
  }

  loadCameraCSVData(text, syncMs)
})

// Mount offset live updates
for (const input of [camOffsetHeading, camOffsetPitch, camOffsetRoll]) {
  input.addEventListener('change', applyMountOffset)
  input.addEventListener('input', applyMountOffset)
}

// Sync offset change → re-parse camera data with new offset
camSyncOffset.addEventListener('change', () => {
  const newOffsetMs = parseFloat(camSyncOffset.value) || 0
  if (cameraCSVText) {
    loadCameraCSVData(cameraCSVText, newOffsetMs)
  }
  cameraSyncOffsetMs = newOffsetMs
})

// Save config → write sync-result.json to public/<trackFolder>/
// Prompts for gyroflow path if not already known (needed for auto-load)
cameraConfigSave.addEventListener('click', async () => {
  const trackFolder = getTrackFolder()
  if (!trackFolder) {
    cameraHeadStatus.textContent = 'No track loaded — cannot save'
    return
  }

  // Get gyroflow path — needed so auto-load can fetch the CSV via /@fs/
  let gyroflowPath = camGyroflowPath.value.trim()
  if (!gyroflowPath) {
    const prompted = window.prompt(
      'Absolute path to Gyroflow CSV (for future auto-load):\n' +
      'e.g. C:\\Users\\...\\gyroflowcameradatafull.csv',
    )
    if (!prompted) return
    gyroflowPath = prompted
    camGyroflowPath.value = gyroflowPath
  }

  // Merge with existing sync-result.json (preserves fields we don't manage)
  const existing = await fetchSyncResult(trackFolder)
  const config = {
    ...(existing || {}),
    flysight: loadedTrackPath || existing?.flysight || '',
    gyroflow: gyroflowPath,
    offsetMs: cameraSyncOffsetMs,
    mountOffset: readMountOffset(),
  }

  const ok = await saveSyncConfig(trackFolder, config)
  if (ok) {
    cameraHeadStatus.textContent += ' (saved to sync-result.json)'
    console.log('Sync config saved to', `public/${trackFolder}/sync-result.json`)
  } else {
    cameraHeadStatus.textContent += ' (save failed — is dev server running?)'
  }
})

// Load config → read sync-result.json and auto-load gyroflow CSV via /@fs/
cameraConfigLoad.addEventListener('click', async () => {
  const trackFolder = getTrackFolder()
  if (!trackFolder) {
    cameraHeadStatus.textContent = 'No track loaded — cannot load'
    return
  }
  const loaded = await loadCameraFromSyncResult(trackFolder)
  if (!loaded) {
    cameraHeadStatus.textContent = 'No sync-result.json found (or no gyroflow field)'
  }
})

// ─── Keyframe Editor ────────────────────────────────────────────────────────

const kfEditor = new KeyframeEditor()

const kfEnabled = document.getElementById('kf-enabled') as HTMLInputElement
const kfAddInertial = document.getElementById('kf-add-inertial')!
const kfAddBody = document.getElementById('kf-add-body')!
const kfDelete = document.getElementById('kf-delete')!
const kfClear = document.getElementById('kf-clear')!
const kfSave = document.getElementById('kf-save')!
const kfLoadBtn = document.getElementById('kf-load-btn')!
const kfLoadInput = document.getElementById('kf-load-input') as HTMLInputElement
const kfStatus = document.getElementById('kf-status')!
const kfTimeline = document.getElementById('kf-timeline')!

/** Get current GPS pipeline time from the scrubber/replay */
function getCurrentGPSTime(): number {
  if (!result || result.points.length === 0) return 0
  const idx = parseInt(scrubber.value) || 0
  return result.points[Math.min(idx, result.points.length - 1)].processed.t
}

kfEnabled.addEventListener('change', () => {
  kfEditor.setEnabled(kfEnabled.checked)
  kfTimeline.style.display = kfEnabled.checked ? 'block' : 'none'
  updateKfStatus()
})

kfAddInertial.addEventListener('click', () => {
  if (!scene) return
  const t = getCurrentGPSTime()
  kfEditor.addInertialKeyframe(t, scene.getCameraPosition(), scene.getCameraZoom())
  console.log(`Added inertial keyframe at t=${t.toFixed(2)}s`)
})

kfAddBody.addEventListener('click', () => {
  if (!bodyScene) return
  const t = getCurrentGPSTime()
  kfEditor.addBodyKeyframe(t, bodyScene.getCameraPosition(), bodyScene.getCameraZoom())
  console.log(`Added body keyframe at t=${t.toFixed(2)}s`)
})

kfDelete.addEventListener('click', () => {
  const t = getCurrentGPSTime()
  // Delete nearest keyframe within 2 seconds
  const ni = kfEditor.findNearest(kfEditor.inertialKeyframes, t)
  const nb = kfEditor.findNearest(kfEditor.bodyKeyframes, t)
  if (ni && ni.distance < 2) {
    kfEditor.deleteInertialKeyframe(ni.index)
    console.log(`Deleted inertial keyframe at index ${ni.index}`)
  }
  if (nb && nb.distance < 2) {
    kfEditor.deleteBodyKeyframe(nb.index)
    console.log(`Deleted body keyframe at index ${nb.index}`)
  }
})

kfClear.addEventListener('click', () => {
  if (confirm('Clear all keyframes?')) {
    kfEditor.clear()
  }
})

kfSave.addEventListener('click', () => {
  // Stamp the current video offset into the keyframes before saving so
  // reloading restores the same alignment without manual re-tuning.
  kfEditor.setVideoOffset(videoSync.offset)
  kfEditor.save()
})
kfLoadBtn.addEventListener('click', () => kfLoadInput.click())
kfLoadInput.addEventListener('change', async () => {
  const file = kfLoadInput.files?.[0]
  if (!file) return
  const text = await file.text()
  if (kfEditor.fromJSON(text)) {
    if (kfEditor.videoOffset != null) setVideoOffsetFromUI(kfEditor.videoOffset)
    console.log('Keyframes loaded from', file.name)
  }
})

function updateKfStatus() {
  const ni = kfEditor.inertialKeyframes.length
  const nb = kfEditor.bodyKeyframes.length
  const parts: string[] = []
  if (ni > 0 || nb > 0) parts.push(`Inertial: ${ni}, Body: ${nb}`)
  if (kfEditor.captureStart != null) parts.push(`Start: ${kfEditor.captureStart.toFixed(1)}s`)
  if (kfEditor.captureEnd != null) parts.push(`End: ${kfEditor.captureEnd.toFixed(1)}s`)
  kfStatus.textContent = parts.length > 0 ? parts.join(' | ') : (kfEditor.isEnabled ? 'Enabled — no keyframes' : 'No keyframes')
}

function renderKfTimeline() {
  if (!result || result.points.length === 0) return
  const dur = result.duration

  // Clear old markers
  const markers = kfTimeline.querySelectorAll('.kf-marker')
  markers.forEach(m => m.remove())

  const addMarkers = (keyframes: readonly { t: number }[], color: string, type: 'inertial' | 'body') => {
    keyframes.forEach((kf, idx) => {
      const pct = dur > 0 ? (kf.t / dur) * 100 : 0
      const marker = document.createElement('div')
      marker.className = 'kf-marker'
      marker.style.cssText = `position:absolute;left:${pct}%;top:50%;width:12px;height:12px;background:${color};transform:translate(-6px,-50%) rotate(45deg);cursor:pointer;z-index:1;box-shadow:0 0 0 2px #000,0 0 4px rgba(0,0,0,0.6);`
      marker.title = `${type} t=${kf.t.toFixed(2)}s — click to edit`
      marker.addEventListener('click', (e) => {
        e.stopPropagation()
        openKfEditPopup(type, idx, marker)
      })
      kfTimeline.appendChild(marker)
    })
  }

  addMarkers(kfEditor.inertialKeyframes, '#4488ff', 'inertial')
  addMarkers(kfEditor.bodyKeyframes, '#ff8844', 'body')

  // Capture range markers (vertical bars)
  const addRangeMarker = (t: number | null, color: string, label: string) => {
    if (t == null || dur <= 0) return
    const pct = (t / dur) * 100
    const marker = document.createElement('div')
    marker.className = 'kf-marker'
    marker.style.cssText = `position:absolute;left:${pct}%;top:0;bottom:0;width:4px;background:${color};transform:translateX(-2px);cursor:default;z-index:2;box-shadow:1px 0 0 1px rgba(0,0,0,0.7),-1px 0 0 1px rgba(0,0,0,0.7);`
    marker.title = `${label}: ${t.toFixed(1)}s`
    kfTimeline.appendChild(marker)
  }
  addRangeMarker(kfEditor.captureStart, '#44ffaa', 'Capture start')
  addRangeMarker(kfEditor.captureEnd, '#ff4466', 'Capture end')
}

// ─── Keyframe Edit Popup ────────────────────────────────────────────────────

interface KfEditState {
  type: 'inertial' | 'body'
  index: number
  originalPosition: [number, number, number]
  originalZoom: number
  unsubscribe: () => void
}
let kfEditState: KfEditState | null = null

const kfEditPopup = document.getElementById('kf-edit-popup') as HTMLDivElement
const kfEditTitle = document.getElementById('kf-edit-title')!
const kfEditTime = document.getElementById('kf-edit-time')!
const kfEditPos = document.getElementById('kf-edit-pos')!
const kfEditZoom = document.getElementById('kf-edit-zoom')!
const kfEditSave = document.getElementById('kf-edit-save')!
const kfEditCancel = document.getElementById('kf-edit-cancel')!

/** Convert GPS time (seconds) to nearest scrubber index */
function tToIndex(t: number): number {
  if (!result) return 0
  let best = 0
  let bestDelta = Infinity
  result.points.forEach((pt, i) => {
    const d = Math.abs(pt.processed.t - t)
    if (d < bestDelta) { bestDelta = d; best = i }
  })
  return best
}

function updatePopupReadout() {
  if (!kfEditState) return
  const activeScene = kfEditState.type === 'inertial' ? scene : bodyScene
  if (!activeScene) return
  const pos = activeScene.getCameraPosition()
  const zoom = activeScene.getCameraZoom()
  kfEditPos.textContent = `${pos.x.toFixed(2)}, ${pos.y.toFixed(2)}, ${pos.z.toFixed(2)}`
  kfEditZoom.textContent = zoom.toFixed(2)
}

function openKfEditPopup(type: 'inertial' | 'body', index: number, markerEl: HTMLElement) {
  // Close any existing popup first (cancel without saving)
  closeKfEditPopup(false)

  const keyframes = type === 'inertial' ? kfEditor.inertialKeyframes : kfEditor.bodyKeyframes
  const kf = keyframes[index]
  if (!kf) return

  const activeScene = type === 'inertial' ? scene : bodyScene
  if (!activeScene) return

  // Seek to keyframe time
  const idx = tToIndex(kf.t)
  scrubber.value = String(idx)
  replay?.seekIndex(idx)
  scene?.setIndex(idx)
  bodyScene?.setIndex(idx)
  charts?.setCursor(idx)
  updateReadout(idx)
  updateTransport(kf.t, result?.duration ?? 0)
  updateLegends(idx)

  // Subscribe to live camera changes
  const unsubscribe = activeScene.onCameraChange(updatePopupReadout)

  kfEditState = {
    type,
    index,
    originalPosition: [...kf.position] as [number, number, number],
    originalZoom: kf.zoom,
    unsubscribe,
  }

  // Populate popup
  const color = type === 'inertial' ? '#4488ff' : '#ff8844'
  kfEditTitle.textContent = `${type === 'inertial' ? 'Inertial' : 'Body'} Keyframe`
  kfEditTitle.style.color = color
  kfEditTime.textContent = `${kf.t.toFixed(2)}s`
  updatePopupReadout()

  // Position popup near the marker element — anchor to #scene-panel
  const scenePanel = document.getElementById('scene-panel')!
  const panelRect = scenePanel.getBoundingClientRect()
  const markerRect = markerEl.getBoundingClientRect()
  const popupW = 230
  const popupH = 110 // approximate
  let left = markerRect.left - panelRect.left - popupW / 2
  let top = markerRect.top - panelRect.top - popupH - 8
  // Clamp to panel bounds
  left = Math.max(4, Math.min(left, panelRect.width - popupW - 4))
  top = Math.max(4, Math.min(top, panelRect.height - popupH - 4))
  kfEditPopup.style.left = `${left}px`
  kfEditPopup.style.top = `${top}px`
  kfEditPopup.style.display = 'block'
}

function closeKfEditPopup(save: boolean) {
  if (!kfEditState) return
  const { type, index, originalPosition, originalZoom, unsubscribe } = kfEditState

  unsubscribe()

  if (save) {
    const activeScene = type === 'inertial' ? scene : bodyScene
    if (activeScene) {
      const pos = activeScene.getCameraPosition()
      const zoom = activeScene.getCameraZoom()
      if (type === 'inertial') {
        kfEditor.updateInertialKeyframe(index, pos, zoom)
      } else {
        kfEditor.updateBodyKeyframe(index, pos, zoom)
      }
    }
  } else {
    // Restore original camera position (cancel)
    const activeScene = type === 'inertial' ? scene : bodyScene
    activeScene?.setCameraState(
      new THREE.Vector3(...originalPosition),
      originalZoom,
    )
  }

  kfEditState = null
  kfEditPopup.style.display = 'none'
}

kfEditSave.addEventListener('click', () => closeKfEditPopup(true))
kfEditCancel.addEventListener('click', () => closeKfEditPopup(false))

kfEditor.onChange(() => {
  updateKfStatus()
  renderKfTimeline()
})

/**
 * Apply keyframe camera states at current time.
 * Called from the replay frame callback.
 */
function applyKeyframeCameras(t: number) {
  if (!kfEditor.isEnabled) {
    scene?.releaseKeyframeOverride()
    bodyScene?.releaseKeyframeOverride()
    return
  }

  const inertialState = kfEditor.getInertialCamera(t)
  if (inertialState && scene) {
    if (headingLockToggle.checked && result) {
      // Override inertial camera azimuth with GPS velocity heading.
      // Preserves keyframe pitch (phi) and distance (radius) — only theta changes.
      // Average velocity over a ±15-sample window before atan2 for extra heading smoothness.
      const idx = findTimeIndex(t)
      const lo = Math.max(0, idx - 15)
      const hi = Math.min(result.points.length - 1, idx + 15)
      let sumN = 0, sumE = 0
      for (let i = lo; i <= hi; i++) {
        sumN += result.points[i].processed.velN
        sumE += result.points[i].processed.velE
      }
      const count = hi - lo + 1
      const velN = sumN / count
      const velE = sumE / count
      const speed = Math.sqrt(velN * velN + velE * velE)
      if (speed > 0.5) {
        // NED→Three.js: North(+x)→+z, East(+y)→-x, so vehicle velocity = (-velE, 0, velN).
        // Camera behind pilot = opposite direction = (velE, 0, -velN).
        // Spherical theta = atan2(x, z) = atan2(velE, -velN).
        const sph = new THREE.Spherical().setFromVector3(inertialState.position)
        sph.theta = Math.atan2(velE, -velN) + (headingLockReverseToggle.checked ? Math.PI : 0)
        scene.setCameraState(new THREE.Vector3().setFromSpherical(sph), inertialState.zoom)
      } else {
        scene.setCameraState(inertialState.position, inertialState.zoom)
      }
    } else {
      scene.setCameraState(inertialState.position, inertialState.zoom)
    }
  } else {
    scene?.releaseKeyframeOverride()
  }

  const bodyState = kfEditor.getBodyCamera(t)
  if (bodyState && bodyScene) {
    bodyScene.setCameraState(bodyState.position, bodyState.zoom)
  } else {
    bodyScene?.releaseKeyframeOverride()
  }
}

// (keyframe cameras applied in replay callback and scrubber handler above)

// ─── Capture Range Buttons ──────────────────────────────────────────────────

const kfSetStart = document.getElementById('kf-set-start')!
const kfSetEnd = document.getElementById('kf-set-end')!
const kfClearRange = document.getElementById('kf-clear-range')!

kfSetStart.addEventListener('click', () => {
  const t = getCurrentGPSTime()
  kfEditor.setCaptureStart(t)
  console.log(`Capture start set to t=${t.toFixed(2)}s`)
})

kfSetEnd.addEventListener('click', () => {
  const t = getCurrentGPSTime()
  kfEditor.setCaptureEnd(t)
  console.log(`Capture end set to t=${t.toFixed(2)}s`)
})

kfClearRange.addEventListener('click', () => {
  kfEditor.setCaptureStart(null)
  kfEditor.setCaptureEnd(null)
  console.log('Capture range cleared')
})

// ─── Insta360 Sync Import ───────────────────────────────────────────────────

interface Insta360Keyframe {
  id: string
  pipeline_time_s: number
  pan: number
  tilt: number
  roll: number
  fov: number
  distance: number
}

interface Insta360SyncData {
  scheme?: string
  pipeline_start_s?: number
  pipeline_end_s?: number
  keyframes?: Insta360Keyframe[]
}

let cachedInsta360Sync: Insta360SyncData | null = null

const kfImportFolder = document.getElementById('kf-import-folder') as HTMLInputElement
const kfImportGenerate = document.getElementById('kf-import-generate')!
const kfImportLoad = document.getElementById('kf-import-load')!
const kfImportInput = document.getElementById('kf-import-input') as HTMLInputElement
const kfImportRange = document.getElementById('kf-import-range') as HTMLButtonElement
const kfImportKfs = document.getElementById('kf-import-kfs') as HTMLButtonElement
const kfImportStatus = document.getElementById('kf-import-status')!

/** Apply parsed Insta360 sync data to cached state and update UI */
function applyInsta360Sync(data: Insta360SyncData) {
  if (!data.pipeline_start_s && !data.keyframes?.length) {
    kfImportStatus.textContent = 'No Insta360 data in result'
    return
  }
  cachedInsta360Sync = data
  const parts: string[] = []
  if (data.scheme) parts.push(data.scheme)
  if (data.pipeline_start_s != null && data.pipeline_end_s != null) {
    parts.push(`range: ${data.pipeline_start_s.toFixed(1)}–${data.pipeline_end_s.toFixed(1)}s`)
  }
  if (data.keyframes?.length) parts.push(`${data.keyframes.length} keyframes`)
  kfImportStatus.textContent = `Loaded: ${parts.join(', ')}`
  kfImportRange.disabled = (data.pipeline_start_s == null || data.pipeline_end_s == null)
  kfImportKfs.disabled = !data.keyframes?.length
  kfImportRange.style.color = kfImportRange.disabled ? '#68a' : '#8cf'
  kfImportKfs.style.color = kfImportKfs.disabled ? '#68a' : '#8cf'
  console.log('Insta360 sync loaded:', data.scheme, data.keyframes?.length, 'keyframes')
}

// Generate Sync — runs calc-timing.js on the server via /api/calc-timing
kfImportGenerate.addEventListener('click', async () => {
  const folder = kfImportFolder.value.trim().replace(/^["']+|["']+$/g, '')
  kfImportFolder.value = folder  // reflect cleaned path back to input
  if (!folder) {
    kfImportStatus.textContent = 'Enter an edit folder path'
    return
  }
  kfImportStatus.textContent = 'Generating...'
  kfImportGenerate.setAttribute('disabled', '')
  try {
    const resp = await fetch('/api/calc-timing', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ editFolder: folder }),
    })
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({ error: resp.statusText }))
      kfImportStatus.textContent = `Error: ${err.error || resp.statusText}`
      console.error('calc-timing error:', err)
      return
    }
    const data: Insta360SyncData = await resp.json()
    applyInsta360Sync(data)
  } catch (e) {
    kfImportStatus.textContent = `Failed: ${e instanceof Error ? e.message : String(e)}`
    console.error('calc-timing fetch error:', e)
  } finally {
    kfImportGenerate.removeAttribute('disabled')
  }
})

// Load JSON — file picker fallback
kfImportLoad.addEventListener('click', () => kfImportInput.click())

kfImportInput.addEventListener('change', async () => {
  const file = kfImportInput.files?.[0]
  if (!file) return
  try {
    const text = await file.text()
    const data: Insta360SyncData = JSON.parse(text)
    applyInsta360Sync(data)
  } catch (e) {
    kfImportStatus.textContent = 'Failed to parse JSON'
    console.error('Insta360 sync parse error:', e)
  }
})

kfImportRange.addEventListener('click', () => {
  if (!cachedInsta360Sync?.pipeline_start_s || !cachedInsta360Sync?.pipeline_end_s) return
  kfEditor.setCaptureStart(cachedInsta360Sync.pipeline_start_s)
  kfEditor.setCaptureEnd(cachedInsta360Sync.pipeline_end_s)
  // Enable keyframe mode so timeline is visible
  if (!kfEnabled.checked) {
    kfEnabled.checked = true
    kfEditor.setEnabled(true)
    kfTimeline.style.display = 'block'
  }
  kfImportStatus.textContent = `Range set: ${cachedInsta360Sync.pipeline_start_s.toFixed(1)}–${cachedInsta360Sync.pipeline_end_s.toFixed(1)}s`
  console.log(`Insta360 capture range: ${cachedInsta360Sync.pipeline_start_s.toFixed(2)}–${cachedInsta360Sync.pipeline_end_s.toFixed(2)}s`)
})

kfImportKfs.addEventListener('click', () => {
  const kfs = cachedInsta360Sync?.keyframes
  if (!kfs?.length) return
  if (!scene) { kfImportStatus.textContent = 'Scene not ready'; return }
  // Phase 1: import timing only — use current inertial camera position.
  // Phase 2 (future): map Insta360 pan/tilt/fov/distance to Three.js orbit:
  //   pan → spherical theta (with reference-frame offset)
  //   tilt → spherical phi (elevation)
  //   fov → PerspectiveCamera.zoom (inverse relationship)
  //   distance → orbit radius
  // See docs/INSTA360-DATA-SYNC.md "Coordinate System Mapping" for details.
  const pos = scene.getCameraPosition()
  const zoom = scene.getCameraZoom()
  let count = 0
  for (const kf of kfs) {
    if (typeof kf.pipeline_time_s === 'number') {
      kfEditor.addInertialKeyframe(kf.pipeline_time_s, pos, zoom)
      count++
    }
  }
  // Enable keyframe mode so timeline is visible
  if (!kfEnabled.checked) {
    kfEnabled.checked = true
    kfEditor.setEnabled(true)
    kfTimeline.style.display = 'block'
  }
  kfImportStatus.textContent = `Imported ${count} inertial keyframes (timing only)`
  console.log(`Imported ${count} Insta360 keyframes as inertial (timing only)`)
})

// ─── Session State for Playwright Capture ───────────────────────────────────

const axisHelperMode = document.getElementById('axis-helper-mode') as HTMLSelectElement

/** Build complete session state for Playwright automation */
function buildCaptureSession(): CaptureSessionState | null {
  if (!result) return null
  const bounds = captureHandler
    ? (() => { 
        // Trigger getFlightBounds through capture handler's logic
        const pts = result!.points
        let startTime = pts[0]?.processed.t ?? 0
        let endTime = pts[pts.length - 1]?.processed.t ?? 0
        if (kfEditor.captureStart != null) startTime = kfEditor.captureStart
        if (kfEditor.captureEnd != null) endTime = kfEditor.captureEnd
        return { startTime, endTime }
      })()
    : { startTime: 0, endTime: result.duration }

  const frameRate = 60
  const totalFrames = Math.ceil((bounds.endTime - bounds.startTime) * frameRate)

  const headSource = headSourceSelect.value as HeadSource
  return {
    version: 1,
    trackPath: loadedTrackPath ?? '',
    // The ESKF head replaces the fused CSV, so captures don't reload the fused file.
    sensorPath: headSource === 'eskf' && eskfHead ? null : loadedSensorPath,
    headTimeOffset: parseFloat(headTimeOffset.value) || 0,
    headSource,
    eskfSensorPath: eskfHead ? eskfSensor?.servedPath ?? null : null,
    eskfGpsShift: readEskfGpsShift(),
    trimOffset: parseFloat(trimSlider.value) || 10,
    rollMethod: rollSelect.value,
    displayOverlays: readOverlayMode() === 'data',
    overlayMode: readOverlayMode(),
    ...readDisplayOptions(),
    controlSolver: controlSolverToggle.checked,
    axisHelpers: axisHelperMode.value,
    glbHidden: hideGlbToggle.checked,
    headingLock: headingLockToggle.checked,
    headingLockReverse: headingLockReverseToggle.checked,
    deployLsOffset: parseFloat(deployLsOffsetInput.value) || 0,
    deployPcLead: parseFloat(deployPcLeadInput.value) || 0,
    windSource: windSourceSelect.value,
    windParam: windParamText,
    cbTrackId: cbTrackId(),
    keyframeEnabled: kfEnabled.checked,
    keyframes: (() => {
      // Stamp current video offset so share URLs / captures carry it.
      kfEditor.setVideoOffset(videoSync.offset)
      return JSON.parse(kfEditor.toJSON())
    })(),
    capture: {
      frameRate,
      startTime: bounds.startTime,
      endTime: bounds.endTime,
      totalFrames,
      flightDate: '',
    },
  }
}

// Expose session state on window for Playwright to read
;(window as any).__getCaptureSession = buildCaptureSession

// ─── URL-based Auto-Load (for Playwright automation) ────────────────────────

async function loadFromURL(trackPath: string) {
  const resp = await fetch(`/${trackPath}`)
  if (!resp.ok) { console.error(`Failed to fetch ${trackPath}: ${resp.status}`); return }
  const text = await resp.text()
  const file = new File([text], trackPath.split('/').pop() || 'TRACK.CSV', { type: 'text/csv' })
  loadedTrackPath = trackPath
  await loadFile(file)
}

async function loadSensorFromURL(sensorPath: string, offsetOverride?: number) {
  console.log(`loadSensorFromURL: fetching /${sensorPath}`)
  const resp = await fetch(`/${sensorPath}`)
  if (!resp.ok) { console.error(`Failed to fetch ${sensorPath}: ${resp.status}`); return }
  const text = await resp.text()
  console.log(`loadSensorFromURL: got ${text.length} bytes, parsing...`)
  const { points, gpsStartIndex } = parseHeadSensorCSV(text)
  console.log(`loadSensorFromURL: ${points.length} points, gpsStartIndex=${gpsStartIndex}, scene=${!!scene}, result=${!!result}`)
  if (points.length === 0) { headSensorStatus.textContent = 'Loaded but 0 points parsed'; return }

  loadedSensorPath = sensorPath
  let offset = 0
  if (gpsStartIndex >= 0 && result) {
    const sensorGpsTimeMs = points[gpsStartIndex].gpsTimeMs
    const pipelineEpochMs = result.startEpochMs ?? NaN
    if (!isNaN(sensorGpsTimeMs) && !isNaN(pipelineEpochMs)) {
      offset = points[gpsStartIndex].t - (sensorGpsTimeMs - pipelineEpochMs) / 1000
    } else {
      offset = points[gpsStartIndex].t
    }
  }
  if (offsetOverride != null && isFinite(offsetOverride)) offset = offsetOverride
  headTimeOffset.value = offset.toFixed(2)
  onFusedHeadLoaded(points, offset, true)
  headSensorStatus.textContent = `${points.length} pts (${points[0].t.toFixed(1)}s → ${points[points.length - 1].t.toFixed(1)}s) offset=${offset.toFixed(1)}s`
  console.log(`Sensor loaded from URL: ${sensorPath}, ${points.length} pts, offset=${offset.toFixed(2)}s`)
}

/** Apply a capture session state (from Playwright CAPTURE_INIT or URL param) */
async function applyCaptureSession(state: CaptureSessionState) {
  // Wind is applied in the pipeline, so it must be selected before the track loads
  if (state.windParam !== undefined) windParamText = state.windParam
  if (state.cbTrackId !== undefined) cbTrackInput.value = state.cbTrackId ?? ''
  windSourceSelect.value = isWindSource(state.windSource) ? state.windSource : (windParamText ? 'url' : 'none')

  // Load track (awaits full pipeline); the ESKF starts from the SENSOR.CSV beside it
  if (state.trackPath) {
    eskfSensorOverridePath = state.eskfSensorPath ?? null
    eskfGpsShiftOverride = state.eskfGpsShift ?? null
    await loadFromURL(state.trackPath)
    eskfSensorOverridePath = null
    eskfGpsShiftOverride = null
  }
  const eskfReady = await eskfPending

  // Apply UI settings
  trimSlider.value = String(state.trimOffset)
  trimSlider.dispatchEvent(new Event('input'))
  rollSelect.value = state.rollMethod
  rollSelect.dispatchEvent(new Event('change'))
  overlaySelect.value = state.overlayMode ?? (state.displayOverlays ? 'data' : 'none')
  applyOverlayMode()
  for (const key of Object.keys(displayToggles) as (keyof typeof displayToggles)[]) {
    displayToggles[key].checked = state[key] ?? true
  }
  applyDisplayOptions()
  controlSolverToggle.checked = state.controlSolver ?? false
  controlSolverToggle.dispatchEvent(new Event('change'))
  axisHelperMode.value = state.axisHelpers
  axisHelperMode.dispatchEvent(new Event('change'))

  // Apply GLB hidden state
  if (state.glbHidden != null) {
    hideGlbToggle.checked = state.glbHidden
    hideGlbToggle.dispatchEvent(new Event('change'))
  }
  // Apply heading lock state
  if (state.headingLock != null) {
    headingLockToggle.checked = state.headingLock
  }
  if (state.headingLockReverse != null) {
    headingLockReverseToggle.checked = state.headingLockReverse
  }
  syncHeadingLockReverseUi()

  // Deploy timing overrides
  if (state.deployLsOffset != null) {
    deployLsOffsetInput.value = String(state.deployLsOffset)
    deployLsOffsetInput.dispatchEvent(new Event('change'))
  }
  if (state.deployPcLead != null) {
    deployPcLeadInput.value = String(state.deployPcLead)
    deployPcLeadInput.dispatchEvent(new Event('change'))
  }

  // Load keyframes
  if (kfEditor.fromJSON(JSON.stringify(state.keyframes)) && kfEditor.videoOffset != null) {
    setVideoOffsetFromUI(kfEditor.videoOffset)
  }
  kfEnabled.checked = state.keyframeEnabled
  kfEnabled.dispatchEvent(new Event('change'))

  // Load fused sensor data unless the ESKF head replaces it
  if (state.sensorPath && !(state.headSource === 'eskf' && eskfReady)) {
    await loadSensorFromURL(state.sensorPath, state.headTimeOffset)
  }
  if (isHeadSource(state.headSource)) selectHeadSourceIfAvailable(state.headSource)

  console.log('Capture session applied', state)
  ;(window as any).__sessionReady = true
}

// Expose for Playwright
;(window as any).__applyCaptureSession = applyCaptureSession

// ─── URL Param Auto-Configuration ───────────────────────────────────────────
// Example: /gps?track=07-29-25/TRACK.CSV&sensor=07-29-25/fused.csv&trim=10&roll=blended&overlays=0&axis=none&kf=1&wind=2,-1,0
// windSource=none|url|cloudbase|filter|polarfit|auto picks the wind (default: url if wind= is given, else none); cbTrack=<CloudBASE track id>
// Or full session: /gps?session=<base64 JSON>

;(async () => {
  const urlParams = new URLSearchParams(window.location.search)
  const autoSession = urlParams.get('session')

  if (autoSession) {
    try {
      const state = JSON.parse(atob(autoSession)) as CaptureSessionState
      await applyCaptureSession(state)
    } catch (e) {
      console.error('Failed to parse session param:', e)
    }
    return
  }

  // Individual URL params
  const overlays = urlParams.get('overlays')
  if (overlays != null) {
    overlaySelect.value = overlays === 'start' ? 'start' : overlays === '0' || overlays === 'false' || overlays === 'none' ? 'none' : 'data'
    applyOverlayMode()
  }
  const displayParams = {
    forcesVisible: 'forces',
    rotationRatesVisible: 'rotationRates',
    rotationAccelsVisible: 'rotationAccels',
    accelBallVisible: 'accelBall',
    positionTrailsVisible: 'trails',
    windVectorVisible: 'windVector',
  }
  for (const key of Object.keys(displayToggles) as (keyof typeof displayToggles)[]) {
    const value = urlParams.get(displayParams[key])
    if (value != null) displayToggles[key].checked = value !== '0' && value !== 'false'
  }
  applyDisplayOptions()

  const autoTrack = urlParams.get('track')
  if (!autoTrack) return

  // 1. Load track (awaits pipeline completion), then wait for the in-app ESKF
  //    (SENSOR.CSV beside the track, or eskfSensor=<path>) so captures include its head.
  eskfSensorOverridePath = urlParams.get('eskfSensor')
  const gpsShiftParam = urlParams.get('gpsShift')
  eskfGpsShiftOverride = gpsShiftParam != null && Number.isFinite(parseFloat(gpsShiftParam)) ? parseFloat(gpsShiftParam) : null
  const windSourceParam = urlParams.get('windSource')
  if (isWindSource(windSourceParam)) windSourceSelect.value = windSourceParam
  await loadFromURL(autoTrack)
  eskfSensorOverridePath = null
  eskfGpsShiftOverride = null
  const eskfReady = await eskfPending

  // 2. Apply UI settings from URL params
  const trim = urlParams.get('trim')
  if (trim != null) {
    trimSlider.value = trim
    trimSlider.dispatchEvent(new Event('input'))
  }

  const roll = urlParams.get('roll')
  if (roll) {
    rollSelect.value = roll
    rollSelect.dispatchEvent(new Event('change'))
  }

  const solver = urlParams.get('solver')
  if (solver != null) {
    controlSolverToggle.checked = solver !== '0' && solver !== 'false'
    controlSolverToggle.dispatchEvent(new Event('change'))
  }

  const axis = urlParams.get('axis')
  if (axis) {
    axisHelperMode.value = axis
    axisHelperMode.dispatchEvent(new Event('change'))
  }

  const kfMode = urlParams.get('kf')
  if (kfMode != null) {
    kfEnabled.checked = kfMode !== '0' && kfMode !== 'false'
    kfEnabled.dispatchEvent(new Event('change'))
  }

  const lsOffsetParam = urlParams.get('lsOffset')
  if (lsOffsetParam != null) {
    deployLsOffsetInput.value = lsOffsetParam
    deployLsOffsetInput.dispatchEvent(new Event('change'))
  }
  const pcLeadParam = urlParams.get('pcLead')
  if (pcLeadParam != null) {
    deployPcLeadInput.value = pcLeadParam
    deployPcLeadInput.dispatchEvent(new Event('change'))
  }

  const glbParam = urlParams.get('glb')
  if (glbParam != null) {
    // glb=1 → show model, glb=0 → hide model
    hideGlbToggle.checked = glbParam === '0'
    hideGlbToggle.dispatchEvent(new Event('change'))
  }

  const headingLockParam = urlParams.get('headingLock')
  if (headingLockParam != null) {
    headingLockToggle.checked = headingLockParam !== '0' && headingLockParam !== 'false'
  }
  const headingLockReverseParam = urlParams.get('headingLockReverse')
  if (headingLockReverseParam != null) {
    headingLockReverseToggle.checked = headingLockReverseParam !== '0' && headingLockReverseParam !== 'false'
  }
  syncHeadingLockReverseUi()

  // 3. Load fused CSV sensor — explicit sensor= param, else auto-detect beside the
  //    track unless the ESKF head is available (it is preferred over fused CSVs)
  const sensorParam = urlParams.get('sensor')
  const headOffsetParam = urlParams.get('headOffset')
  const headOffsetOverride = headOffsetParam != null ? parseFloat(headOffsetParam) : undefined
  if (sensorParam) {
    await loadSensorFromURL(sensorParam, headOffsetOverride)
  } else if (eskfReady) {
    console.log('Auto-detect sensor: ESKF head available — skipping fused CSV auto-detect')
  } else {
    // Auto-detect: look for fused CSV in same folder as track
    const trackFolder = autoTrack.substring(0, autoTrack.lastIndexOf('/'))
    if (trackFolder) {
      const candidates = ['SENSOR_fused_fusion.csv', 'SENSOR_fused_eskf.csv', 'fused.csv', 'sensor_fused.csv']
      let found = false
      for (const name of candidates) {
        try {
          console.log(`Auto-detect sensor: trying /${trackFolder}/${name}`)
          const testResp = await fetch(`/${trackFolder}/${name}`, { method: 'HEAD' })
          console.log(`Auto-detect sensor: ${name} → ${testResp.status} (content-type: ${testResp.headers.get('content-type')})`)
          if (testResp.ok) {
            // Verify it's not a fallback HTML page
            const ct = testResp.headers.get('content-type') || ''
            if (ct.includes('html')) {
              console.log(`Auto-detect sensor: ${name} returned HTML (SPA fallback), skipping`)
              continue
            }
            console.log(`Auto-detected ${name} in ${trackFolder}/`)
            await loadSensorFromURL(`${trackFolder}/${name}`, headOffsetOverride)
            found = true
            break
          }
        } catch (e) { console.log(`Auto-detect sensor: ${name} failed`, e) }
      }
      if (!found) console.log('Auto-detect sensor: no fused CSV found in', trackFolder)
    }
  }

  // 4. Auto-detect camera head data from sync-result.json
  {
    const trackFolder = autoTrack.substring(0, autoTrack.lastIndexOf('/'))
    if (trackFolder) {
      const loaded = await loadCameraFromSyncResult(trackFolder)
      if (loaded) console.log('Camera head data auto-loaded from sync-result.json')
      else console.log('No camera head data in sync-result.json (or no sync-result.json)')
    }
  }

  // 4b. Explicit head model source (capture URLs carry the viewer's selection)
  const headParam = urlParams.get('head')
  if (isHeadSource(headParam)) selectHeadSourceIfAvailable(headParam)

  // 5. Load keyframes from URL param (base64 JSON) or file
  const kfData = urlParams.get('keyframes')
  if (kfData) {
    try {
      if (kfEditor.fromJSON(atob(kfData)) && kfEditor.videoOffset != null) {
        setVideoOffsetFromUI(kfEditor.videoOffset)
      }
    } catch (e) {
      console.error('Failed to parse keyframes param:', e)
    }
  }

  // Apply keyframes at initial position (t=0)
  if (kfEditor.isEnabled && kfEditor.inertialKeyframes.length > 0) {
    // Use first keyframe time as initial application point
    applyKeyframeCameras(kfEditor.inertialKeyframes[0].t)
  }

  ;(window as any).__sessionReady = true
  console.log('URL auto-configuration complete')
})()
