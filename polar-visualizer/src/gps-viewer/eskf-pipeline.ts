/**
 * In-app GPS-velocity-aided ESKF for the GPS viewer.
 *
 * Builds the replay inputs, seed and options exactly as sensor_fusion_viewer
 * `fusion_viewer/scripts/eskf-reference.mjs` (commit dfd950e) — device-quaternion
 * seed, gyro scale 1.14 when device quaternions exist, zero IMU biases,
 * identity axis remap, default tuning, NIS gate 1e4, automatic re-init, GPS
 * shift 0, start at recording start — then runs the unmodified `src/eskf`
 * replay and packs the per-IMU-sample frames into typed arrays.
 *
 * Pure (no DOM): used by the Web Worker and by the parity test.
 *
 * Frames:
 *   q_eskf    body→NWU, Hamilton scalar-first, body = sensor axes (identity remap)
 *   q_viewer  q_eskf ⊗ conj(Q_ALGO_FROM_BODY), acts on A = [s_z, s_x, s_y];
 *             the convention head-renderer.ts consumes (fused CSV qw..qz)
 *   NWU → NED: [x, −y, −z]
 */

import type { GNSSData } from '../gps/types'
import type { SensorRecording } from '../gps/sensor-csv'
import { assertSensorGnssOverlap, computeSensorTimeSync, wholeSecondCandidates, type SensorTimeSync, type WholeSecondCandidate } from '../gps/time-sync'
import { DEFAULT_REPLAY_OPTIONS, runEskfReplay } from '../eskf/replay'
import type { AttitudeSeed, ReplayEvent, ReplayImuSample, ReplayGnssFix, ReplayResult, ReplaySummary } from '../eskf/replay'
import { DEFAULT_FILTER_CONFIG } from '../eskf/filter'
import type { FilterStatus } from '../eskf/filter'
import { DEFAULT_GNSS_VELOCITY_NOISE } from '../eskf/update'
import { defaultTuning, tuningToConfig } from '../eskf/tuning'
import { calibrateImu, deviceToEskfQuaternion, eskfToViewerQuaternion, IDENTITY_REMAP, remapMatrix } from '../eskf/calibration'
import type { ImuCalibration } from '../eskf/calibration'
import { quatToMatrix } from '../eskf/quaternion'
import { STANDARD_GRAVITY } from '../eskf/propagation'
import type { Vec3 } from '../eskf/types'

/** Gyro scale applied automatically when the recording has firmware device quaternions. */
export const DEVICE_QUAT_GYRO_SCALE = 1.14
/** NIS gate used by the reference workflow (effectively no gating). */
export const POLAR_ESKF_NIS_GATE = 1e4

export interface PolarEskfSettings {
  /** 'auto' → 1.14 when device quaternions exist, else 1. */
  gyroScale: number | 'auto'
  /** 'auto' → device quaternion when present, else level + heading. */
  seed: 'auto' | 'device' | 'level'
  /** Heading of body +Y for the level seed, ° clockwise from North. */
  levelHeadingDeg: number
  /** Added to GPS epochs, s (positive moves GPS later). Applied on top of the resolved $TIME sync. */
  gpsTimeShiftSeconds: number
  /** Earliest initialization epoch, sensor s; null = recording start. */
  startTime: number | null
  /**
   * 'auto' → when $TIME entries split into whole-second groups, score each
   * candidate offset with a short ESKF run over a high-motion window and use the
   * best; 'median' → always the plain median (sensor_fusion_viewer behaviour).
   */
  wholeSecondSync: 'auto' | 'median'
}

export const DEFAULT_POLAR_ESKF_SETTINGS: PolarEskfSettings = {
  gyroScale: 'auto',
  seed: 'auto',
  levelHeadingDeg: 0,
  gpsTimeShiftSeconds: 0,
  startTime: null,
  wholeSecondSync: 'auto',
}

export const ESKF_STATUS: readonly FilterStatus[] = ['not-initialized', 'aided', 'coasting', 'unhealthy']
export const ESKF_STATUS_NOT_INITIALIZED = 0

export interface PolarEskfInputsInfo {
  firmware: string
  imuSamples: number
  imuRateHz: number
  gnssFixes: number
  timeEntries: number
  hasDeviceQuaternion: boolean
  gyroScale: number
  seed: 'device' | 'level'
  startTime: number
  gpsTimeShiftSeconds: number
}

/** Struct-of-arrays ESKF result, one entry per IMU sample (N). Vectors are interleaved xyz, quaternions wxyz. */
export interface PolarEskfResult {
  n: number
  /** Sensor time, s. */
  tSensor: Float64Array
  /** GPS pipeline time, s (0 = first TRACK.CSV fix = PipelineResult.startEpochMs). */
  tPipeline: Float64Array
  /** UTC, ms since Unix epoch. */
  utcMs: Float64Array
  /** Index into ESKF_STATUS. Frames with status 0 precede initialization and repeat its attitude. */
  status: Uint8Array
  /** body→NWU, ESKF convention (4N). */
  qEskf: Float64Array
  /** Viewer/fused-CSV convention for head-renderer.ts (4N). */
  qViewer: Float64Array
  /** Filter velocity, NWU m/s (3N); NaN before initialization. */
  velNwu: Float32Array
  /** R·(f − b_a) + g: earth acceleration with gravity removed, NWU m/s² (3N). */
  earthAccelNwu: Float32Array
  /** Same as earthAccelNwu in NED, m/s² (3N). */
  earthAccelNed: Float32Array
  /** gyroScale·(raw − calBias) − b_g, body axes rad/s (3N); b_g taken as 0 before initialization. */
  bodyRate: Float32Array
  /** Estimated gyro bias, rad/s (3N); NaN before initialization. */
  gyroBias: Float32Array
  /** Estimated accel bias, m/s² (3N); NaN before initialization. */
  accelBias: Float32Array
  /** One-sigma attitude uncertainty about Up / RMS about North & West, rad; NaN before initialization. */
  headingSigma: Float32Array
  tiltSigma: Float32Array
  /** Raw IMU (sensor axes) for overlays that mirror the fused-CSV export: °/s and g (3N). */
  rawGyroDps: Float64Array
  rawAccelG: Float64Array
  /** First initialized sample index. */
  firstInitIndex: number
  startEpochMs: number
  /** Sync actually used (offsetMs may be a whole-second candidate rather than the median). */
  sync: SensorTimeSync
  /** Plain median offset, ms. */
  medianOffsetMs: number
  /** Whole-second disambiguation, or null when the median was unambiguous / not requested. */
  syncResolution: SyncResolution | null
  inputs: PolarEskfInputsInfo
  summary: ReplaySummary
  events: ReplayEvent[]
  warnings: string[]
  runtimeMs: number
}

/** All typed-array buffers of a result, for postMessage transfer lists. */
export function eskfResultTransferables(r: PolarEskfResult): ArrayBuffer[] {
  return [
    r.tSensor, r.tPipeline, r.utcMs, r.status, r.qEskf, r.qViewer, r.velNwu, r.earthAccelNwu, r.earthAccelNed,
    r.bodyRate, r.gyroBias, r.accelBias, r.headingSigma, r.tiltSigma, r.rawGyroDps, r.rawAccelG,
  ].map(a => a.buffer as ArrayBuffer)
}

/** Index of the IMU sample nearest to t (times ascending). */
function nearestIndex(times: Float64Array, t: number): number {
  let lo = 0, hi = times.length - 1
  while (lo < hi) {
    const m = (lo + hi) >> 1
    if (times[m] < t) lo = m + 1
    else hi = m
  }
  if (lo > 0 && Math.abs(times[lo - 1] - t) < Math.abs(times[lo] - t)) return lo - 1
  return lo
}

const PROGRESS_STRIDE = 4096

export type EskfRunPhase = 'sync' | 'replay'

interface ReplayRun {
  replay: ReplayResult
  imu: ReplayImuSample[]
  calibration: ImuCalibration
  gyroScale: number
  seedKind: 'device' | 'level'
  startTime: number
}

/** Seed, calibration and options exactly as eskf-reference.mjs; GNSS mapped to sensor time with offsetMs. */
function replayWithOffset(
  sensor: SensorRecording,
  gnssData: GNSSData[],
  offsetMs: number,
  settings: PolarEskfSettings,
  onProgress?: (fraction: number) => void,
): ReplayRun {
  const n = sensor.imuCount
  const { time, gyroDps, accelG, deviceQuat } = sensor
  const hasDevice = deviceQuat !== null
  const seedKind = settings.seed === 'auto' ? (hasDevice ? 'device' : 'level') : settings.seed
  if (seedKind === 'device' && !hasDevice) throw new Error('Device-quaternion seed requested but SENSOR.CSV has no device quaternions.')
  const gyroScale = settings.gyroScale === 'auto' ? (hasDevice ? DEVICE_QUAT_GYRO_SCALE : 1) : settings.gyroScale

  // IMU samples are read once per replay step via `.time`; every PROGRESS_STRIDE-th
  // sample reports progress from a getter so the copied replay code stays untouched.
  const imu: ReplayImuSample[] = new Array(n)
  for (let i = 0; i < n; i++) {
    const t = time[i]
    const g: Vec3 = [gyroDps[3 * i], gyroDps[3 * i + 1], gyroDps[3 * i + 2]]
    const a: Vec3 = [accelG[3 * i], accelG[3 * i + 1], accelG[3 * i + 2]]
    if (onProgress && i % PROGRESS_STRIDE === 0) {
      const fraction = i / n
      imu[i] = { get time() { onProgress(fraction); return t }, gyroDps: g, accelG: a }
    } else {
      imu[i] = { time: t, gyroDps: g, accelG: a }
    }
  }

  const calibration: ImuCalibration = {
    gyroBiasDps: [0, 0, 0], gyroScale,
    accelBiasG: [0, 0, 0], accelScaleMatrix: null, axisRemap: IDENTITY_REMAP,
  }
  const gnss: ReplayGnssFix[] = gnssData.map(g => ({
    time: (g.timestamp - offsetMs) / 1000,
    velN: g.velN, velE: g.velE, velD: g.velD, sAcc: g.sAcc, numSV: g.numSV,
  }))

  const seed: AttitudeSeed = seedKind === 'device'
    ? {
      kind: 'attitude', label: 'device quaternion',
      attitudeAt: (t: number) => {
        for (let k = nearestIndex(time, t); k < n && time[k] - t <= 0.1; k++) {
          const o = 4 * k
          if (!Number.isNaN(deviceQuat![o])) {
            return deviceToEskfQuaternion([deviceQuat![o], deviceQuat![o + 1], deviceQuat![o + 2], deviceQuat![o + 3]], IDENTITY_REMAP)
          }
        }
        return null
      },
    }
    : { kind: 'level', headingDeg: settings.levelHeadingDeg }

  const startTime = settings.startTime ?? sensor.startTime
  const tuning = tuningToConfig(defaultTuning())
  const replay = runEskfReplay(imu, gnss, calibration, {
    ...DEFAULT_REPLAY_OPTIONS,
    gpsTimeShiftSeconds: settings.gpsTimeShiftSeconds,
    startTime,
    seed,
    gyroBiasSigmaDps: tuning.gyroBiasSigmaDps,
    accelBiasSigmaMg: tuning.accelBiasSigmaMg,
    gnssNoise: { ...DEFAULT_GNSS_VELOCITY_NOISE, ...tuning.gnss, sAccScale: 1 },
    filter: { noise: tuning.noise, update: { ...DEFAULT_FILTER_CONFIG.update, nisGate: POLAR_ESKF_NIS_GATE } },
  })
  onProgress?.(1)
  return { replay, imu, calibration, gyroScale, seedKind, startTime }
}

/** Length of the high-motion window used to score whole-second sync candidates, s. */
export const SYNC_SCORING_WINDOW_S = 60
/** Accepted updates in the first seconds of the scoring window are ignored (initial transient). */
const SYNC_SCORING_SETTLE_S = 5
/** Another candidate replaces the median group only if its mean NIS is at least this many times lower. */
const SYNC_SWITCH_RATIO = 2

export interface SyncCandidateScore extends WholeSecondCandidate {
  /** Mean NIS of accepted GPS updates in the scoring window (Infinity if the run failed). */
  meanNis: number
  accepted: number
  reinitializations: number
}

export interface SyncResolution {
  candidates: SyncCandidateScore[]
  chosen: SyncCandidateScore
  /** Scoring window, sensor s. */
  window: [number, number]
}

/** Sensor-time window [start, end] with the most GNSS acceleration (sum of 1-s |Δv|/Δt), inside the IMU span. */
export function selectScoringWindow(sensor: SensorRecording, gnssData: GNSSData[], offsetMs: number, length = SYNC_SCORING_WINDOW_S): [number, number] | null {
  const lo = sensor.startTime + 3, hi = sensor.endTime - 1
  if (hi - lo < 10) return null
  const fixes = gnssData
    .map(g => ({ t: (g.timestamp - offsetMs) / 1000, n: g.velN, e: g.velE, d: g.velD, sv: g.numSV }))
    .filter(f => f.t >= lo && f.t <= hi && f.sv >= 6 && Number.isFinite(f.n + f.e + f.d))
  const acc: { t: number; a: number }[] = []
  for (let i = 0, j = 0; i < fixes.length; i++) {
    if (j <= i) j = i + 1
    while (j < fixes.length && fixes[j].t < fixes[i].t + 1) j++
    if (j >= fixes.length) break
    const dt = fixes[j].t - fixes[i].t
    if (dt > 2) continue
    acc.push({ t: fixes[i].t, a: Math.hypot(fixes[j].n - fixes[i].n, fixes[j].e - fixes[i].e, fixes[j].d - fixes[i].d) / dt })
  }
  if (acc.length === 0) return null
  if (hi - lo <= length) return [lo, hi]
  let best = -1, bestStart = lo, sum = 0
  for (let p = 0, q = 0; p < acc.length; p++) {
    const start = Math.min(acc[p].t, hi - length)
    while (q < acc.length && acc[q].t <= start + length) sum += acc[q++].a
    if (sum > best) { best = sum; bestStart = start }
    sum -= acc[p].a
  }
  return [bestStart, bestStart + length]
}

/** Recording restricted to IMU samples in [t0, t1] (views, no copies). */
function sliceRecording(r: SensorRecording, t0: number, t1: number): SensorRecording {
  let i0 = 0
  while (i0 < r.imuCount && r.time[i0] < t0) i0++
  let i1 = i0
  while (i1 < r.imuCount && r.time[i1] <= t1) i1++
  const time = r.time.subarray(i0, i1)
  return {
    ...r,
    imuCount: i1 - i0,
    time,
    gyroDps: r.gyroDps.subarray(3 * i0, 3 * i1),
    accelG: r.accelG.subarray(3 * i0, 3 * i1),
    deviceQuat: r.deviceQuat ? r.deviceQuat.subarray(4 * i0, 4 * i1) : null,
    startTime: time[0],
    endTime: time[time.length - 1],
    duration: time[time.length - 1] - time[0],
  }
}

/**
 * Pick the whole second of the $TIME sync by GNSS consistency. Returns null when
 * the median is unambiguous (single whole-second group), so the reference path is unchanged.
 */
export function resolveWholeSecondSync(
  sensor: SensorRecording,
  gnssData: GNSSData[],
  sync: SensorTimeSync,
  settings: PolarEskfSettings,
  onProgress?: (fraction: number) => void,
): SyncResolution | null {
  const cands = wholeSecondCandidates(sensor.timeEntries, sync)
  if (cands.length < 2) return null
  const window = selectScoringWindow(sensor, gnssData, sync.offsetMs)
  if (!window) return null
  const slice = sliceRecording(sensor, window[0] - 1, window[1])
  if (slice.imuCount < 2) return null
  const scoreFrom = window[0] + SYNC_SCORING_SETTLE_S
  const scored: SyncCandidateScore[] = cands.map((c, idx) => {
    try {
      const { replay } = replayWithOffset(slice, gnssData, c.offsetMs, { ...settings, startTime: window[0] },
        f => onProgress?.((idx + f) / cands.length))
      const ups = replay.events.filter((e): e is Extract<ReplayEvent, { kind: 'update' }> => e.kind === 'update' && e.accepted && e.time >= scoreFrom)
      const meanNis = ups.length ? ups.reduce((s, e) => s + e.nis, 0) / ups.length : Infinity
      return { ...c, meanNis, accepted: ups.length, reinitializations: replay.summary.reinitializations }
    } catch {
      return { ...c, meanNis: Infinity, accepted: 0, reinitializations: 0 }
    }
  })
  const base = scored.find(s => s.k === 0) ?? scored[0]
  const best = scored.reduce((a, b) => (b.meanNis < a.meanNis ? b : a))
  const chosen = best !== base && best.meanNis * SYNC_SWITCH_RATIO <= base.meanNis ? best : base
  return { candidates: scored.sort((a, b) => a.k - b.k), chosen, window }
}

/**
 * Run the ESKF over a full recording.
 * @param startEpochMs - GPS pipeline time base (PipelineResult.startEpochMs)
 * @param onProgress - fraction 0..1 of the current phase ('sync' scoring runs, then the full 'replay')
 */
export function runPolarEskf(
  sensor: SensorRecording,
  gnssData: GNSSData[],
  startEpochMs: number,
  settings: PolarEskfSettings = DEFAULT_POLAR_ESKF_SETTINGS,
  onProgress?: (fraction: number, phase: EskfRunPhase) => void,
): PolarEskfResult {
  const n = sensor.imuCount
  if (n < 2) throw new Error('SENSOR.CSV has fewer than two IMU samples.')
  const median = computeSensorTimeSync(sensor.timeEntries)
  assertSensorGnssOverlap(median, sensor.startTime, sensor.endTime, gnssData.map(g => g.timestamp))

  const t0 = performance.now()
  const syncResolution = settings.wholeSecondSync === 'auto'
    ? resolveWholeSecondSync(sensor, gnssData, median, settings, f => onProgress?.(f, 'sync'))
    : null
  const sync: SensorTimeSync = { ...median, offsetMs: syncResolution?.chosen.offsetMs ?? median.offsetMs }
  const { replay, imu, calibration, gyroScale, seedKind, startTime } = replayWithOffset(
    sensor, gnssData, sync.offsetMs, settings, onProgress && (f => onProgress(f, 'replay')))
  const { gyroDps, accelG } = sensor
  const hasDevice = sensor.deviceQuat !== null
  const gnssCount = gnssData.length

  const tSensor = new Float64Array(n)
  const tPipeline = new Float64Array(n)
  const utcMs = new Float64Array(n)
  const status = new Uint8Array(n)
  const qEskf = new Float64Array(4 * n)
  const qViewer = new Float64Array(4 * n)
  const velNwu = new Float32Array(3 * n)
  const earthAccelNwu = new Float32Array(3 * n)
  const earthAccelNed = new Float32Array(3 * n)
  const bodyRate = new Float32Array(3 * n)
  const gyroBias = new Float32Array(3 * n)
  const accelBias = new Float32Array(3 * n)
  const headingSigma = new Float32Array(n)
  const tiltSigma = new Float32Array(n)
  const remap = remapMatrix(calibration.axisRemap)
  let firstInitIndex = -1

  for (let i = 0; i < n; i++) {
    const f = replay.frames[i]
    const s = ESKF_STATUS.indexOf(f.status)
    status[i] = s
    if (firstInitIndex < 0 && s !== ESKF_STATUS_NOT_INITIALIZED) firstInitIndex = i
    tSensor[i] = f.time
    const utc = f.time * 1000 + sync.offsetMs
    utcMs[i] = utc
    tPipeline[i] = (utc - startEpochMs) / 1000
    qEskf.set(f.q, 4 * i)
    qViewer.set(eskfToViewerQuaternion(f.q), 4 * i)
    velNwu.set(f.v, 3 * i)
    gyroBias.set(f.gyroBias, 3 * i)
    accelBias.set(f.accelBias, 3 * i)
    headingSigma[i] = f.headingSigma
    tiltSigma[i] = f.tiltSigma

    const R = quatToMatrix(f.q)
    const a = f.force
    const ax = R[0] * a[0] + R[1] * a[1] + R[2] * a[2]
    const ay = R[3] * a[0] + R[4] * a[1] + R[5] * a[2]
    const az = R[6] * a[0] + R[7] * a[1] + R[8] * a[2] - STANDARD_GRAVITY
    earthAccelNwu[3 * i] = ax; earthAccelNwu[3 * i + 1] = ay; earthAccelNwu[3 * i + 2] = az
    earthAccelNed[3 * i] = ax; earthAccelNed[3 * i + 1] = -ay; earthAccelNed[3 * i + 2] = -az

    const w = calibrateImu(imu[i].gyroDps, imu[i].accelG, calibration, remap).gyro
    const bg = s === ESKF_STATUS_NOT_INITIALIZED ? [0, 0, 0] : f.gyroBias
    bodyRate[3 * i] = w[0] - bg[0]; bodyRate[3 * i + 1] = w[1] - bg[1]; bodyRate[3 * i + 2] = w[2] - bg[2]
  }
  const runtimeMs = performance.now() - t0

  return {
    n, tSensor, tPipeline, utcMs, status, qEskf, qViewer, velNwu, earthAccelNwu, earthAccelNed,
    bodyRate, gyroBias, accelBias, headingSigma, tiltSigma,
    rawGyroDps: gyroDps.slice(), rawAccelG: accelG.slice(),
    firstInitIndex, startEpochMs, sync, medianOffsetMs: median.offsetMs, syncResolution,
    inputs: {
      firmware: sensor.firmwareVersion, imuSamples: n, imuRateHz: sensor.imuRate, gnssFixes: gnssCount,
      timeEntries: sensor.timeEntries.length, hasDeviceQuaternion: hasDevice, gyroScale, seed: seedKind,
      startTime, gpsTimeShiftSeconds: settings.gpsTimeShiftSeconds,
    },
    summary: replay.summary,
    events: replay.events,
    warnings: replay.warnings,
    runtimeMs,
  }
}

/** One-line run summary for status displays. */
export function formatEskfSummary(r: PolarEskfResult): string {
  const s = r.summary
  const unhealthy = s.secondsByStatus.unhealthy
  return `${s.acceptedUpdates} GPS updates accepted, ${s.rejectedUpdates} gated, ${s.gnssRejected} pre-rejected · `
    + `mean NIS ${Number.isFinite(s.meanNis) ? s.meanNis.toFixed(2) : '—'} · unhealthy ${unhealthy.toFixed(1)} s · `
    + `${s.reinitializations} re-init${s.reinitializations === 1 ? '' : 's'} · ${(r.runtimeMs / 1000).toFixed(1)} s`
}

/** Sync description, e.g. "median" or "auto +1 s (window NIS 1.2 vs 55 at median)". */
export function formatEskfSync(r: PolarEskfResult): string {
  const res = r.syncResolution
  const shift = r.inputs.gpsTimeShiftSeconds ? ` · manual GPS shift ${r.inputs.gpsTimeShiftSeconds > 0 ? '+' : ''}${r.inputs.gpsTimeShiftSeconds} s` : ''
  if (!res) return `$TIME median${shift}`
  const nis = (v: number) => (Number.isFinite(v) ? v.toFixed(1) : '∞')
  const others = res.candidates.filter(c => c !== res.chosen).map(c => `${c.k > 0 ? '+' : ''}${c.k} s: ${nis(c.meanNis)}`).join(', ')
  return `$TIME auto ${res.chosen.k > 0 ? '+' : ''}${res.chosen.k} s vs median (window NIS ${nis(res.chosen.meanNis)}; ${others})${shift}`
}
