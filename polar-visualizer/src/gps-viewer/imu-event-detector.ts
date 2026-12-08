/**
 * imu-event-detector.ts — Refine exit / deployment event times from the raw
 * head IMU (specific-force and rotation-rate magnitudes; no attitude needed).
 *
 * The GPS detectors (exit-detector.ts, deploy-detector.ts) see these events
 * through 5–20 Hz smoothed velocity, so they land 0.3–1 s off. The IMU sees
 * them directly:
 *
 *   Push-off     the leg drive (1.3–6 g) ends abruptly in ballistic float
 *                (< 0.6 g). Push-off = last leg-drive sample before the float.
 *
 *   Line stretch the deployment sequence is: (flare: sustained 1.5–2.8 g, low
 *                rotation) → ballistic float (< 0.6 g) → PC toss (rotation
 *                spike, < 2 g) → line-stretch jolt (> 2 g, fast rotation) →
 *                opening load + feet-to-earth swing. The opening load is the
 *                largest sustained load after the float; line stretch is the
 *                first jolt leading into it. The GPS opening peak anchors the
 *                float search so earlier low-g dips cannot select the flare.
 *
 * Uses time windows, supporting ~13 Hz, 101 Hz and 203 Hz logs.
 * See docs/SENSOR-COMPENSATION-PLAN.md (step 2).
 */

import type { GPSPipelinePoint } from '../gps/types.ts'
import type { DeployEstimate } from './deploy-detector.ts'
import type { ExitEstimate } from './exit-detector.ts'
import { EXIT_PARAMS } from './exit-pose.ts'

export interface ImuMagnitudes {
  /** Sample times on the GPS pipeline clock [s], ascending */
  t: Float64Array
  /** |specific force| [g] */
  f: Float64Array
}

export const IMU_EVENT_PARAMS = {
  /** Push-off search half-window around the GPS push-off [s] */
  PUSH_WINDOW_S: 1.5,
  /** Leg-drive sample threshold [g] */
  PUSH_DRIVE_G: 1.3,
  /** Float after push-off: all samples below this for FLOAT_HOLD_S [g] */
  PUSH_FLOAT_G: 0.9,
  PUSH_FLOAT_HOLD_S: 0.4,
  /** Max gap between the last leg-drive sample and the float onset [s] */
  PUSH_DRIVE_GAP_S: 0.3,

  /** Ballistic float before deployment: smoothed |f| below this [g] */
  DEPLOY_FLOAT_G: 0.7,
  /** Float search window around the GPS deploy-mode transition [s] */
  DEPLOY_FLOAT_BEFORE_S: 4,
  DEPLOY_FLOAT_AFTER_S: 3,
  /** Look back from the GPS opening peak when available, excluding earlier flare dips [s] */
  OPENING_FLOAT_BEFORE_S: 6,
  /** Smoothing for float / load detection [s] */
  SMOOTH_S: 0.3,
  LOAD_SMOOTH_S: 0.5,
  /** Opening load search window after float onset [s], and its minimum [g] */
  LOAD_WINDOW_S: 6,
  LOAD_MIN_G: 1.5,
  /** Line-stretch jolt threshold [g] and max lead before the load peak [s] */
  JOLT_G: 1.8,
  JOLT_MAX_LEAD_S: 2.0,
  /**
   * The IMU only refines the GPS (speed-based) line stretch; a larger shift
   * means it latched onto a flare, a turn or another load, so GPS is kept [s]
   */
  MAX_LINE_STRETCH_SHIFT_S: 1.5,
} as const

/** Build the magnitude series from interleaved [x, y, z] accel samples. */
export function imuMagnitudes(tPipeline: ArrayLike<number>, accelG: ArrayLike<number>): ImuMagnitudes {
  const n = tPipeline.length
  const t = new Float64Array(n), f = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    t[i] = tPipeline[i]
    f[i] = Math.hypot(accelG[3 * i], accelG[3 * i + 1], accelG[3 * i + 2])
  }
  return { t, f }
}

/** First index with t >= time (binary search). */
function lowerBound(t: Float64Array, time: number): number {
  let lo = 0, hi = t.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (t[mid] < time) lo = mid + 1
    else hi = mid
  }
  return lo
}

/** Centred moving average of f over a time window, for indices [i0, i1). */
function smoothed(s: ImuMagnitudes, i0: number, i1: number, window_s: number): Float64Array {
  const out = new Float64Array(Math.max(0, i1 - i0))
  const half = window_s / 2
  let a = lowerBound(s.t, s.t[i0] - half), b = a, sum = 0
  for (let i = i0; i < i1; i++) {
    while (b < s.t.length && s.t[b] <= s.t[i] + half) sum += s.f[b++]
    while (a < b && s.t[a] < s.t[i] - half) sum -= s.f[a++]
    out[i - i0] = b > a ? sum / (b - a) : s.f[i]
  }
  return out
}

/**
 * IMU push-off (end of leg drive) near the GPS estimate, or null when the
 * leg-drive → float signature is not found.
 */
export function detectImuPushOff(s: ImuMagnitudes, gpsPushOffTime: number): number | null {
  const P = IMU_EVENT_PARAMS
  const i0 = lowerBound(s.t, gpsPushOffTime - P.PUSH_WINDOW_S)
  const i1 = lowerBound(s.t, gpsPushOffTime + P.PUSH_WINDOW_S)
  for (let i = i0; i < i1; i++) {
    if (s.f[i] >= P.PUSH_FLOAT_G) continue
    // Float onset: |f| stays below PUSH_FLOAT_G for PUSH_FLOAT_HOLD_S…
    let j = i + 1
    while (j < s.t.length && s.f[j] < P.PUSH_FLOAT_G && s.t[j] < s.t[i] + P.PUSH_FLOAT_HOLD_S) j++
    if (j >= s.t.length || s.t[j] < s.t[i] + P.PUSH_FLOAT_HOLD_S) { i = j; continue }
    // …right after the leg drive (a short 0.9–1.3 g transition is allowed).
    for (let k = i - 1; k >= 0 && s.t[k] >= s.t[i] - P.PUSH_DRIVE_GAP_S; k--) {
      if (s.f[k] >= P.PUSH_DRIVE_G) return s.t[k]
    }
  }
  return null
}

export interface ImuLineStretch {
  /** Line-stretch jolt [s] */
  lineStretchTime: number
  /** Start of the pre-deployment ballistic float [s] (null when none found) */
  floatStartTime: number | null
  /** Peak of the smoothed opening load [s] and its value [g] */
  loadPeakTime: number
  loadPeakG: number
}

/**
 * IMU line stretch before the GPS opening peak, or near the deploy-mode
 * transition when no peak is supplied. Returns null when no load is found.
 */
export function detectImuLineStretch(
  s: ImuMagnitudes,
  deployTransitionTime: number,
  openingPeakTime?: number,
): ImuLineStretch | null {
  const P = IMU_EVENT_PARAMS
  const w0 = lowerBound(s.t, openingPeakTime != null
    ? openingPeakTime - P.OPENING_FLOAT_BEFORE_S
    : deployTransitionTime - P.DEPLOY_FLOAT_BEFORE_S)
  const w1 = lowerBound(s.t, openingPeakTime ?? deployTransitionTime + P.DEPLOY_FLOAT_AFTER_S)
  if (w1 - w0 < 3) return null

  const fs = smoothed(s, w0, w1, P.SMOOTH_S)
  let floatStart: number | null = null
  for (let i = 0; i < fs.length; i++) {
    if (fs[i] < P.DEPLOY_FLOAT_G && (i === 0 || fs[i - 1] >= P.DEPLOY_FLOAT_G)) {
      // The last float before the opening excludes earlier low-g dips and flare loads.
      floatStart = s.t[w0 + i]
      if (openingPeakTime == null) break
    }
  }
  const searchFrom = floatStart ?? (openingPeakTime ?? deployTransitionTime) - 1

  const l0 = lowerBound(s.t, searchFrom)
  const l1 = lowerBound(s.t, searchFrom + P.LOAD_WINDOW_S)
  if (l1 - l0 < 3) return null
  const load = smoothed(s, l0, l1, P.LOAD_SMOOTH_S)
  let pk = 0
  for (let i = 1; i < load.length; i++) if (load[i] > load[pk]) pk = i
  if (load[pk] < P.LOAD_MIN_G) return null
  const loadPeakTime = s.t[l0 + pk]

  let ls = loadPeakTime
  for (let i = lowerBound(s.t, Math.max(searchFrom, loadPeakTime - P.JOLT_MAX_LEAD_S)); i <= l0 + pk; i++) {
    if (s.f[i] > P.JOLT_G) { ls = s.t[i]; break }
  }
  return { lineStretchTime: ls, floatStartTime: floatStart, loadPeakTime, loadPeakG: load[pk] }
}

// ─── Refining the GPS estimates ─────────────────────────────────────────────

/** Nearest pipeline index to a time (binary search on processed.t). */
function pointIndexAtTime(points: GPSPipelinePoint[], time: number): number {
  let lo = 0, hi = points.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (points[mid].processed.t < time) lo = mid + 1
    else hi = mid
  }
  if (lo > 0 && time - points[lo - 1].processed.t < points[lo].processed.t - time) lo--
  return lo
}

/** GPS deploy estimate with the line stretch moved to the IMU jolt (unchanged when not found). */
export function refineDeployWithImu(points: GPSPipelinePoint[], est: DeployEstimate, s: ImuMagnitudes): DeployEstimate {
  const imu = detectImuLineStretch(s, points[est.transitionIndex].processed.t, points[est.peakDecelIndex].processed.t)
  if (!imu) return est
  const gpsT = points[est.lineStretchIndex].processed.t
  if (Math.abs(imu.lineStretchTime - gpsT) > IMU_EVENT_PARAMS.MAX_LINE_STRETCH_SHIFT_S) {
    console.warn(`IMU line stretch ${imu.lineStretchTime.toFixed(2)} s is too far from GPS ${gpsT.toFixed(2)} s; keeping GPS`)
    return est
  }
  const idx = pointIndexAtTime(points, imu.lineStretchTime)
  const t = points[idx].processed.t
  return {
    ...est,
    lineStretchIndex: idx,
    lineStretchTime: t,
    inflationDuration: est.fullInflationTime != null ? est.fullInflationTime - t : null,
    confidence: Math.max(est.confidence, 0.8),
    lineStretchSource: 'imu',
  }
}

/** GPS exit estimate with push-off moved to the IMU end of leg drive (unchanged when not found). */
export function refineExitWithImu(points: GPSPipelinePoint[], est: ExitEstimate, s: ImuMagnitudes): ExitEstimate {
  const t = detectImuPushOff(s, est.pushOffTime)
  if (t == null) return est
  const pushIdx = pointIndexAtTime(points, t)
  const leanT = points[pushIdx].processed.t - EXIT_PARAMS.LEAN_LEAD_S
  let leanIdx = pushIdx
  while (leanIdx > 0 && points[leanIdx - 1].processed.t >= leanT) leanIdx--
  const flyingIdx = Math.max(est.flyingIndex, pushIdx)
  return {
    leanStartIndex: leanIdx,
    pushOffIndex: pushIdx,
    flyingIndex: flyingIdx,
    settledIndex: Math.max(est.settledIndex, flyingIdx),
    pushOffTime: points[pushIdx].processed.t,
    flyingTime: points[flyingIdx].processed.t,
    pushOffSource: 'imu',
  }
}
