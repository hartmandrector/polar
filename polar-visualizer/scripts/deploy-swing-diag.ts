/**
 * deploy-swing-diag.ts — Step 5 diagnostics and calibration
 * (docs/SENSOR-COMPENSATION-PLAN.md): the pilot's deployment swing from the
 * GPS deceleration (deploy-pose.ts) against the head IMU.
 *
 * Per jump, from line stretch −4 s to +12 s:
 *   - along-track and vertical deceleration from the GPS pipeline
 *   - tilt of the specific force f = a − g in the canopy heading plane
 *     (+ = f leans back, pilot hangs forward of the risers)
 *   - the viewer's pendulum (deploy-pose.ts): pilot lean from vertical
 *   - ESKF head lean from vertical in the same plane, head gyro pitch rate, and
 *     the Molaire belly gyro. The IMU is a check / calibration source only.
 * Then a grid search over pendulum length and deploy damping, scored on the
 * timing of the head's first swing peak and backswing and the backswing size.
 * The head peak angle is not scored: the head over-rotates the body (looking up
 * at the canopy).
 *
 * Usage (from polar-visualizer/):
 *   npx tsx scripts/deploy-swing-diag.ts [jumpId ...]
 * Output: terminal summary + scripts/results/deploy-swing.html
 */

import * as fs from 'fs'
import * as path from 'path'
import { parseSensorCSV, type SensorRecording } from '../src/gps/sensor-csv.ts'
import { parseTrackCSV } from '../src/gps/track-parser.ts'
import { processGPSFile } from '../src/gps/gps-pipeline.ts'
import { computeSensorTimeSync } from '../src/gps/time-sync.ts'
import type { GPSPipelinePoint } from '../src/gps/types.ts'
import { detectDeployment } from '../src/gps-viewer/deploy-detector.ts'
import { resolveWholeSecondSync, runPolarEskf, DEFAULT_POLAR_ESKF_SETTINGS, type PolarEskfResult } from '../src/gps-viewer/eskf-pipeline.ts'
import { headToSensor } from '../src/gps-viewer/lever-arms.ts'
import { quatToMatrix } from '../src/eskf/quaternion.ts'
import { imuMagnitudes, refineDeployWithImu } from '../src/gps-viewer/imu-event-detector.ts'
import { estimateCanopyBatch, type CanopyState } from '../src/gps-viewer/canopy-estimator.ts'
import { buildDeployReplayTimeline, type DeployAnchors } from '../src/gps-viewer/deploy-replay.ts'
import { buildDeployPoseSeries, specificForceLine, DEPLOY_POSE_PARAMS, type DeployPoseParams } from '../src/gps-viewer/deploy-pose.ts'

const PUBLIC = path.resolve(import.meta.dirname, '../public')
const OUT = path.resolve(import.meta.dirname, 'results/deploy-swing.html')

/** noFit: kept in the report but not in the calibration cost */
interface Jump { id: string; dir: string; belly?: string; noFit?: string }
const JUMPS: Jump[] = [
  { id: 'dome-2026-11-21', dir: '2026-11-22', noFit: '360° opening spin breaks the heading-plane decomposition' },
  { id: '2026-11-22', dir: '2026-11-23' },
  { id: '2026-11-03', dir: '2026-11-03/18-27-49' },
  { id: 'molaire', dir: 'molaire/head', belly: 'molaire/belly' },
  { id: 'pormenaz', dir: 'pormenaz' },
  { id: '04-28-25', dir: '04-28-25' },
  { id: '05-04-2025-1', dir: '05-04-2025-1' },
]

const R2D = 180 / Math.PI
const WIN_BEFORE = 4, WIN_AFTER = 12, STEP = 0.05
const GRID_L = [0.25, 0.4, 0.5, 0.75, 1, 1.5, 2, 3]
const GRID_ZETA = [0.05, 0.1, 0.2, 0.3, 0.4, 0.6]

function quiet<T>(fn: () => T): T {
  const l = console.log, w = console.warn
  console.log = () => {}; console.warn = () => {}
  try { return fn() } finally { console.log = l; console.warn = w }
}

/** Sensor → pipeline seconds, same sync as the in-app ESKF. */
function syncSensor(sensor: SensorRecording, trackText: string, startEpochMs: number): Float64Array {
  const gnss = parseTrackCSV(trackText).gnssData
  const med = computeSensorTimeSync(sensor.timeEntries)
  let offsetMs = med.offsetMs
  try {
    const res = quiet(() => resolveWholeSecondSync(sensor, gnss, med, DEFAULT_POLAR_ESKF_SETTINGS))
    if (res) offsetMs = res.chosen.offsetMs
  } catch { /* median sync */ }
  const tp = new Float64Array(sensor.imuCount)
  for (let i = 0; i < sensor.imuCount; i++) tp[i] = (sensor.time[i] * 1000 + offsetMs - startEpochMs) / 1000
  return tp
}

function lowerBound(a: ArrayLike<number>, x: number): number {
  let lo = 0, hi = a.length
  while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < x) lo = m + 1; else hi = m }
  return lo
}

/** Mean of a sensor channel over [t0, t1) */
function binMean(tp: Float64Array, data: Float64Array, ch: number, t0: number, t1: number, sign = 1): number {
  let s = 0, n = 0
  for (let i = lowerBound(tp, t0); i < tp.length && tp[i] < t1; i++) { s += data[3 * i + ch]; n++ }
  return n ? sign * s / n : NaN
}

const tCache = new WeakMap<GPSPipelinePoint[], number[]>()
function interp(points: GPSPipelinePoint[], t: number, get: (p: GPSPipelinePoint) => number): number {
  let ts = tCache.get(points)
  if (!ts) { ts = points.map(p => p.processed.t); tCache.set(points, ts) }
  const i = lowerBound(ts, t)
  if (i <= 0) return get(points[0])
  if (i >= points.length) return get(points[points.length - 1])
  const a = points[i - 1], b = points[i]
  const u = (t - a.processed.t) / (b.processed.t - a.processed.t)
  return get(a) * (1 - u) + get(b) * u
}

interface Features { peak: number; tPeak: number; trough: number; tTrough: number }

/** First swing: max over [0, 4] s, then the backswing minimum within 3 s after it. */
function features(t: number[], v: number[]): Features | null {
  let peak = -Infinity, tPeak = NaN
  for (let i = 0; i < t.length; i++) if (t[i] >= 0 && t[i] <= 4 && v[i] > peak) { peak = v[i]; tPeak = t[i] }
  if (!Number.isFinite(peak)) return null
  let trough = Infinity, tTrough = NaN
  for (let i = 0; i < t.length; i++) if (t[i] > tPeak && t[i] <= tPeak + 3 && v[i] < trough) { trough = v[i]; tTrough = t[i] }
  return Number.isFinite(trough) ? { peak, tPeak, trough, tTrough } : null
}

function mean(t: number[], v: number[], from: number, to: number): number {
  let s = 0, n = 0
  for (let i = 0; i < t.length; i++) if (t[i] >= from && t[i] <= to && Number.isFinite(v[i])) { s += v[i]; n++ }
  return n ? s / n : NaN
}

interface JumpData {
  id: string; noFit?: string; imuHz: number; ls: number; lsSource: string
  pts: GPSPipelinePoint[]; canopyStates: CanopyState[]; anchors: DeployAnchors
  t: number[]; vH: number[]; vD: number[]; aH: number[]; aD: number[]; fMag: number[]; fTilt: number[]
  head: number[]; headQ: number[]; belly: number[]
}

function analyse(j: Jump): JumpData | null {
  const dir = path.join(PUBLIC, j.dir)
  const trackPath = path.join(dir, 'TRACK.CSV')
  if (!fs.existsSync(trackPath)) { console.log(`${j.id}: no TRACK.CSV`); return null }
  const trackText = fs.readFileSync(trackPath, 'utf8')
  const pipe = quiet(() => processGPSFile(trackText))
  const pts = pipe.points
  let dep = quiet(() => detectDeployment(pts))
  if (!dep) { console.log(`${j.id}: no deployment detected`); return null }

  const sensorPath = path.join(dir, 'SENSOR.CSV')
  let head: { sensor: SensorRecording; eskf: PolarEskfResult } | null = null
  if (fs.existsSync(sensorPath)) {
    const sensor = quiet(() => parseSensorCSV(fs.readFileSync(sensorPath, 'utf8')))
    try {
      const eskf = quiet(() => runPolarEskf(sensor, parseTrackCSV(trackText).gnssData, pipe.startEpochMs))
      head = { sensor, eskf }
      dep = quiet(() => refineDeployWithImu(pts, dep!, imuMagnitudes(eskf.tPipeline, sensor.accelG)))
    } catch (e) { console.log(`${j.id}: ESKF failed (${e instanceof Error ? e.message : e})`) }
  }
  let belly: { sensor: SensorRecording; tp: Float64Array } | null = null
  if (j.belly) {
    const bdir = path.join(PUBLIC, j.belly)
    const sensor = quiet(() => parseSensorCSV(fs.readFileSync(path.join(bdir, 'SENSOR.CSV'), 'utf8')))
    belly = { sensor, tp: syncSensor(sensor, fs.readFileSync(path.join(bdir, 'TRACK.CSV'), 'utf8'), pipe.startEpochMs) }
  }

  const ls = dep.lineStretchTime
  const canopyStates = quiet(() => estimateCanopyBatch(pts, {
    trimOffset_deg: 10, rollMethod: 'blended',
    deployEndIndex: dep!.fullInflationIndex ?? null, deployEndTime: dep!.fullInflationTime ?? null,
  }))
  const { anchors } = quiet(() => buildDeployReplayTimeline(pts, canopyStates, dep, {}))

  // Swing plane: canopy heading after line stretch, ground track before.
  const tArr = pts.map(p => p.processed.t)
  let lastPsi = NaN
  const psiAt = (t: number): number => {
    const i = Math.min(pts.length - 1, lowerBound(tArr, t))
    const c = canopyStates[i]
    if (t >= ls && c?.valid) return (lastPsi = c.psi)
    if (t >= ls && Number.isFinite(lastPsi)) return lastPsi
    return Math.atan2(pts[i].processed.velE, pts[i].processed.velN)
  }

  // ESKF head lean: head up-axis away from the swing-plane direction (+ = pilot swung forward)
  const upS = headToSensor([0, 0, -1])
  const headLean = (t: number, psi: number): number => {
    const e = head?.eskf
    if (!e) return NaN
    const k = Math.max(0, lowerBound(e.tPipeline, t) - 1)
    if (e.status[k] !== 1 && e.status[k] !== 2) return NaN
    const R = quatToMatrix([e.qEskf[4 * k], e.qEskf[4 * k + 1], e.qEskf[4 * k + 2], e.qEskf[4 * k + 3]])
    const up = [0, 1, 2].map(r => R[3 * r] * upS[0] + R[3 * r + 1] * upS[1] + R[3 * r + 2] * upS[2])
    const along = up[0] * Math.cos(psi) - up[1] * Math.sin(psi) // NWU: west = −east
    return Math.atan2(-along, up[2]) * R2D
  }

  const d: JumpData = {
    id: j.id, noFit: j.noFit, imuHz: head?.sensor.imuRate ?? 0, ls, lsSource: dep.lineStretchSource ?? 'gps',
    pts, canopyStates, anchors,
    t: [], vH: [], vD: [], aH: [], aD: [], fMag: [], fTilt: [], head: [], headQ: [], belly: [],
  }
  let bp = 0
  for (let t = ls - WIN_BEFORE; t <= ls + WIN_AFTER + 1e-9; t += STEP) {
    const psi = psiAt(t)
    const [ux, uy] = [Math.cos(psi), Math.sin(psi)]
    const p = { processed: {
      accelN: interp(pts, t, q => q.processed.accelN),
      accelE: interp(pts, t, q => q.processed.accelE),
      accelD: interp(pts, t, q => q.processed.accelD),
    } } as GPSPipelinePoint
    const { gEff, tilt } = specificForceLine(p, psi)
    d.t.push(+(t - ls).toFixed(2))
    d.vH.push(interp(pts, t, q => q.processed.velN) * ux + interp(pts, t, q => q.processed.velE) * uy)
    d.vD.push(interp(pts, t, q => q.processed.velD))
    d.aH.push(p.processed.accelN * ux + p.processed.accelE * uy)
    d.aD.push(p.processed.accelD)
    d.fMag.push(gEff / 9.80665)
    d.fTilt.push(tilt * R2D)
    d.head.push(headLean(t, psi))
    d.headQ.push(head ? binMean(head.eskf.tPipeline, head.sensor.gyroDps, 0, t, t + STEP) : NaN)
    const bq = belly ? binMean(belly.tp, belly.sensor.gyroDps, 0, t, t + STEP, -1) : NaN
    if (Number.isFinite(bq) && t >= ls - 1) bp += bq * STEP
    d.belly.push(belly && t >= ls - 1 ? bp : NaN)
  }
  return d
}

/** Pilot lean from the viewer's pendulum, sampled on the diagnostic grid [deg] */
function modelLean(d: JumpData, overrides: Partial<DeployPoseParams> = {}): number[] {
  const pose = buildDeployPoseSeries(d.pts, d.canopyStates, { anchors: d.anchors }, overrides)
  const tArr = d.pts.map(p => p.processed.t)
  return d.t.map(rel => {
    const i = Math.min(d.pts.length - 1, lowerBound(tArr, d.ls + rel))
    return pose.valid[i] && rel >= 0 ? pose.swing[i] * R2D : NaN
  })
}

/** Timing / backswing mismatch of the model against the head's first swing */
function cost(m: Features | null, h: Features | null): number {
  if (!h) return 0
  if (!m) return 100
  return ((m.tPeak - h.tPeak) / 0.2) ** 2 + ((m.tTrough - h.tTrough) / 0.3) ** 2 + ((m.trough - h.trough) / 15) ** 2
}

// ── Run ──
const ids = process.argv.slice(2).filter(a => !a.startsWith('--'))
const data = JUMPS.filter(j => !ids.length || ids.includes(j.id)).map(j => {
  console.error(`${j.id}…`)
  return analyse(j)
}).filter((r): r is JumpData => !!r)

const headF = new Map(data.map(d => [d.id, features(d.t, d.head)]))

let best = { L: DEPLOY_POSE_PARAMS.PENDULUM_LENGTH_M, zeta: DEPLOY_POSE_PARAMS.ZETA_DEPLOY, cost: Infinity }
const grid: string[] = []
for (const L of GRID_L) {
  const row: string[] = []
  for (const zeta of GRID_ZETA) {
    const c = data.filter(d => !d.noFit).reduce((s, d) => s + cost(features(d.t, modelLean(d, { PENDULUM_LENGTH_M: L, ZETA_DEPLOY: zeta })), headF.get(d.id)!), 0)
    row.push(c.toFixed(0).padStart(6))
    if (c < best.cost) best = { L, zeta, cost: c }
  }
  grid.push(`L ${L.toFixed(2).padStart(4)} m |${row.join('')}`)
}
console.log(`\nCalibration cost (sum over jumps), columns ζ_deploy = ${GRID_ZETA.join(', ')}`)
console.log(grid.join('\n'))
console.log(`Best: L = ${best.L} m, ζ_deploy = ${best.zeta} (cost ${best.cost.toFixed(1)}); current L = ${DEPLOY_POSE_PARAMS.PENDULUM_LENGTH_M}, ζ = ${DEPLOY_POSE_PARAMS.ZETA_DEPLOY}`)

const fmtF = (f: Features | null) => f ? `${f.peak.toFixed(0).padStart(4)}°@${f.tPeak.toFixed(2)} ${f.trough.toFixed(0).padStart(4)}°@${f.tTrough.toFixed(2)}` : '            -             '
console.log('\njump              imu  LS (src)        ΔvH   ΔvD  aH↓  aD↓ | f tilt pk | model (current) pk / backswing | model (best) pk / backswing | head pk / backswing        | belly excursion | settled cur/best/head')
const html: string[] = []
for (const d of data) {
  const cur = modelLean(d)
  const bestLean = modelLean(d, { PENDULUM_LENGTH_M: best.L, ZETA_DEPLOY: best.zeta })
  const at = (arr: number[], rel: number) => arr[Math.round((rel + WIN_BEFORE) / STEP)]
  const win = (arr: number[]) => arr.filter((_, i) => d.t[i] >= -1 && d.t[i] <= 4)
  const tiltPk = Math.max(...win(d.fTilt))
  const tTiltPk = d.t[d.fTilt.findIndex((v, i) => v === tiltPk && d.t[i] >= -1)]
  const bellyExc = d.belly.some(Number.isFinite)
    ? (Math.max(...d.belly.filter((v, i) => Number.isFinite(v) && d.t[i] >= 0 && d.t[i] <= 4)) - mean(d.t, d.belly, 8, 12)).toFixed(0) + '°'
    : '-'
  const f0 = (v: number) => Number.isFinite(v) ? v.toFixed(0) : '-'
  console.log(`${d.id.padEnd(16)} ${String(d.imuHz).padStart(4)}  ${d.ls.toFixed(2)} (${d.lsSource.padEnd(3)}) ${(at(d.vH, -1) - at(d.vH, 3)).toFixed(1).padStart(5)} ${(at(d.vD, -1) - at(d.vD, 3)).toFixed(1).padStart(5)} ${(-Math.min(...win(d.aH))).toFixed(1).padStart(4)} ${(-Math.min(...win(d.aD))).toFixed(1).padStart(4)} | ${tiltPk.toFixed(0).padStart(3)}°@${tTiltPk.toFixed(2)} | ${fmtF(features(d.t, cur))}      | ${fmtF(features(d.t, bestLean))}   | ${fmtF(headF.get(d.id)!)} | ${bellyExc.padStart(15)} | ${f0(mean(d.t, cur, 8, 12))}/${f0(mean(d.t, bestLean, 8, 12))}/${f0(mean(d.t, d.head, 8, 12))}`)

  const ds = (label: string, v: number[], color: string, axis = 'y', dash = false) =>
    ({ label, data: v.map(x => Number.isFinite(x) ? +x.toFixed(2) : null), borderColor: color, borderDash: dash ? [5, 4] : [], pointRadius: 0, borderWidth: 1.5, yAxisID: axis })
  const k = html.length
  const speed = { labels: d.t, datasets: [ds('vH along heading [m/s]', d.vH, '#4af'), ds('vD [m/s]', d.vD, '#fa4'), ds('aH [m/s²]', d.aH, '#4af', 'y', true), ds('aD [m/s²]', d.aD, '#fa4', 'y', true), ds('|f| [g]', d.fMag, '#ccc', 'y1')] }
  const angle = { labels: d.t, datasets: [ds('f tilt [°]', d.fTilt, '#888', 'y', true), ds(`model current (L ${DEPLOY_POSE_PARAMS.PENDULUM_LENGTH_M}, ζ ${DEPLOY_POSE_PARAMS.ZETA_DEPLOY}) [°]`, cur, '#f55'), ds(`model best (L ${best.L}, ζ ${best.zeta}) [°]`, bestLean, '#5f5'), ds('head lean (ESKF) [°]', d.head, '#4cf'), ds('belly Δpitch (gyro, from LS−1 s) [°]', d.belly, '#f4f'), ds('head q [°/s]', d.headQ, '#4cf', 'y1', true)] }
  html.push(`<h2>${d.id} — LS ${d.ls.toFixed(2)} s (${d.lsSource})</h2>
<div class="row"><canvas id="s${k}"></canvas><canvas id="a${k}"></canvas></div>
<script>mk('s${k}', ${JSON.stringify(speed)}, 'm/s, m/s²', 'g'); mk('a${k}', ${JSON.stringify(angle)}, 'deg', '°/s')</script>`)
}
for (const d of data) if (d.noFit) console.log(`(${d.id} not in calibration cost: ${d.noFit})`)

// Post-swing ringing: std of the lean over LS+5..12 s (head is an upper bound — it includes head motion)
const std = (t: number[], v: number[]) => {
  const m = mean(t, v, 5, 12)
  return Math.sqrt(mean(t, v.map(x => (x - m) ** 2), 5, 12))
}
const ZF = [0.15, 0.3, 0.5, 0.7]
console.log(`\nPost-swing std LS+5..12 s [°]: head | ZETA_FLIGHT ${ZF.join(' / ')}`)
for (const d of data) {
  console.log(`${d.id.padEnd(16)} ${std(d.t, d.head).toFixed(1).padStart(5)} | ${ZF.map(z => std(d.t, modelLean(d, { ZETA_FLIGHT: z })).toFixed(1).padStart(5)).join(' ')}`)
}
console.log('Times are s after line stretch. Δv over LS−1 → LS+3 s; decel peaks over LS−1 → LS+4 [m/s²]. Angles: lean from vertical in the canopy heading plane (+ = swung forward). Belly excursion = peak − settled (LS+8..12 s).')

const page = `<!doctype html><html><head><meta charset="utf-8"><title>Deployment swing diagnostics</title>
<script src="https://cdn.jsdelivr.net/npm/chart.js@4"></script>
<style>body{background:#111;color:#ddd;font:13px sans-serif;margin:16px}.row{display:flex;gap:12px}.row canvas{flex:1;max-width:50%;background:#1a1a1a}h2{font-size:15px;margin:18px 0 6px}pre{color:#aaa}</style>
<script>function mk(id, data, y, y1){new Chart(document.getElementById(id),{type:'line',data,options:{animation:false,scales:{x:{type:'linear',title:{display:true,text:'t − line stretch [s]'},ticks:{color:'#aaa'}},y:{title:{display:true,text:y},ticks:{color:'#aaa'}},y1:{position:'right',title:{display:true,text:y1},ticks:{color:'#aaa'},grid:{display:false}}},plugins:{legend:{labels:{color:'#ddd'}}}}})}</script>
</head><body><h1>Deployment swing diagnostics</h1>
<p>Step 5 of docs/SENSOR-COMPENSATION-PLAN.md. Angles are the lean from vertical in the canopy heading plane (+ = swung forward, 0 = hanging upright).
Calibration best: L = ${best.L} m, ζ_deploy = ${best.zeta}.</p>
<pre>${grid.join('\n')}</pre>
${html.join('\n')}</body></html>`
fs.mkdirSync(path.dirname(OUT), { recursive: true })
fs.writeFileSync(OUT, page)
console.log(`\nReport: ${OUT}`)
