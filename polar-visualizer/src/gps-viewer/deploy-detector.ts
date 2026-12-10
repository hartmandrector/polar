/**
 * deploy-detector.ts — Detect deployment events from GPS pipeline data.
 *
 * Phase 1: Line stretch detection from acceleration signature.
 * Works on the full GPSPipelinePoint[] array (post-hoc, not streaming).
 *
 * Strategy:
 *   1. Find the deployment region (flight mode transitions to DEPLOY or CANOPY),
 *      starting at the pre-deployment float so a hard flare is excluded
 *   2. Scan drag deceleration (along the air velocity) for the opening shock
 *   3. Walk backward from peak to find onset (line stretch moment)
 *   4. Walk forward to find full inflation (airspeed stabilization)
 *
 * Reference: docs/DEPLOYMENT-ESTIMATION.md
 */

import type { GPSPipelinePoint, GPSProcessedPoint } from '../gps/types.ts'

// ─── Config ─────────────────────────────────────────────────────────────────

export interface DeployDetectorConfig {
  /** Minimum deceleration magnitude to qualify as opening shock [m/s²] */
  minShockAccel: number
  /** Window [s] around flight mode deploy transition to search */
  searchWindow: number
  /** Pre-deployment float: |a − g| below this [m/s²] */
  floatAccel: number
  /** How far from the deploy transition to look for the float [s] */
  floatSearch: number
  /** Airspeed stabilization threshold [m/s per second] — below this = stable */
  airspeedStableRate: number
  /** Minimum samples of stable airspeed to confirm full inflation */
  stableSampleCount: number
}

export const DEFAULT_DEPLOY_DETECTOR_CONFIG: DeployDetectorConfig = {
  minShockAccel: 8,          // ~0.8g decel above gravity (GPS limited to 2g)
  searchWindow: 10,          // ±10s around deploy transition
  floatAccel: 5,             // ~0.5g: de-armed, near-ballistic
  floatSearch: 3,
  airspeedStableRate: 1.0,   // <1 m/s² airspeed change rate = stable
  stableSampleCount: 10,     // ~0.5s at 20Hz
}

// ─── Output ─────────────────────────────────────────────────────────────────

export interface DeployEstimate {
  /** Index into pipeline array where line stretch occurs */
  lineStretchIndex: number
  /** Time of line stretch [s] (from pipeline point timestamp) */
  lineStretchTime: number
  /** Peak deceleration magnitude at opening shock [m/s²] */
  peakDecel: number
  /** Index of peak deceleration */
  peakDecelIndex: number
  /** Index where full inflation is estimated */
  fullInflationIndex: number | null
  /** Time of full inflation [s] */
  fullInflationTime: number | null
  /** Inflation duration [s] (line stretch → full inflation) */
  inflationDuration: number | null
  /** Confidence [0–1] */
  confidence: number
  /** Index of the flight-mode deploy transition the search was anchored on */
  transitionIndex: number
  /** 'gps' = this detector; 'imu' = refined by imu-event-detector.ts */
  lineStretchSource: 'gps' | 'imu'
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Total acceleration magnitude (gravity-subtracted, NED) */
function decelMagnitude(p: GPSProcessedPoint): number {
  // Acceleration from LS estimator, gravity already in the measurement frame
  // We want the magnitude of non-gravitational acceleration
  // In NED: gravity is (0, 0, +g). Subtract it to get aero acceleration.
  const ax = p.accelN
  const ay = p.accelE
  const az = p.accelD - 9.81  // subtract gravity (NED: +D = down)
  return Math.sqrt(ax * ax + ay * ay + az * az)
}

/**
 * Drag deceleration [m/s²]: the aero acceleration component opposing the air
 * velocity. An opening shock is almost pure drag; a flare is mostly lift
 * (similar |a − g| but turned perpendicular to the velocity), so this keeps a
 * hard flare from out-pulling a soft opening.
 */
function dragDecel(p: GPSProcessedPoint): number {
  const v = Math.hypot(p.airN, p.airE, p.airD)
  if (v < 1) return decelMagnitude(p)
  return -(p.accelN * p.airN + p.accelE * p.airE + (p.accelD - 9.81) * p.airD) / v
}

/** Rate of airspeed change [m/s²] via finite difference */
function airspeedRate(pts: GPSPipelinePoint[], i: number): number {
  if (i <= 0 || i >= pts.length - 1) return 0
  const dt = pts[i + 1].processed.t - pts[i - 1].processed.t
  if (dt < 0.01) return 0
  return (pts[i + 1].processed.airspeed - pts[i - 1].processed.airspeed) / dt
}

/** Flight-computer mode, ignoring any deployment hold */
function rawMode(p: GPSPipelinePoint): number {
  return p.flightMode?.rawMode ?? p.flightMode?.mode ?? 0
}

const MODE_NAMES: Record<number, string> = { 3: 'Wingsuit', 4: 'Freefall', 5: 'Deploy', 6: 'Canopy' }

/**
 * Hold the pre-deployment mode (wingsuit/freefall) until line stretch.
 *
 * Wind at deployment lowers the ground speed, so the flight computer can
 * switch to DEPLOY/CANOPY seconds early (during the flare / PC toss). Points
 * from the mode transition up to line stretch are relabelled with the mode
 * before the transition; their original mode is kept in `rawMode`.
 * Idempotent: earlier holds are undone first. Returns the number of held points.
 */
export function holdModeUntilLineStretch(points: GPSPipelinePoint[], deploy: DeployEstimate | null): number {
  for (const p of points) {
    const fm = p.flightMode
    if (fm?.rawMode !== undefined) {
      fm.mode = fm.rawMode
      fm.modeString = MODE_NAMES[fm.rawMode] ?? fm.modeString
      delete fm.rawMode
    }
  }
  if (!deploy) return 0
  const from = deploy.transitionIndex
  const held = from > 0 ? rawMode(points[from - 1]) : 0
  if (held !== 3 && held !== 4) return 0
  let n = 0
  for (let i = from; i < deploy.lineStretchIndex && i < points.length; i++) {
    const fm = points[i].flightMode
    if (!fm || (fm.mode !== 5 && fm.mode !== 6)) continue
    fm.rawMode = fm.mode
    fm.mode = held
    fm.modeString = MODE_NAMES[held]
    n++
  }
  return n
}

// ─── Detector ───────────────────────────────────────────────────────────────

/**
 * Detect deployment events from a full GPS pipeline run.
 *
 * Returns null if no deployment detected.
 */
export function detectDeployment(
  points: GPSPipelinePoint[],
  config: DeployDetectorConfig = DEFAULT_DEPLOY_DETECTOR_CONFIG,
): DeployEstimate | null {
  if (points.length < 20) return null

  // ── Step 1: Find deployment search region ──────────────────────────
  // Look for flight mode transition: WINGSUIT(3) or FREEFALL(4) → DEPLOY(5) or CANOPY(6)
  let deployTransitionIdx = -1
  for (let i = 1; i < points.length; i++) {
    const prev = rawMode(points[i - 1])
    const curr = rawMode(points[i])
    if ((prev === 3 || prev === 4) && (curr === 5 || curr === 6)) {
      deployTransitionIdx = i
      break
    }
  }

  // Also check deployConfidence ramp as a fallback
  if (deployTransitionIdx < 0) {
    for (let i = 1; i < points.length; i++) {
      const conf = points[i].flightMode?.deployConfidence ?? 0
      if (conf > 0.5) {
        deployTransitionIdx = i
        break
      }
    }
  }

  if (deployTransitionIdx < 0) return null

  // Search window around the transition. Sample rate from the median spacing
  // near the transition (the first samples of a track can be irregular).
  const dts: number[] = []
  for (let i = Math.max(1, deployTransitionIdx - 50); i < Math.min(points.length, deployTransitionIdx + 50); i++) {
    dts.push(points[i].processed.t - points[i - 1].processed.t)
  }
  dts.sort((a, b) => a - b)
  const medDt = dts[dts.length >> 1]
  const sampleRate = medDt > 0 ? 1 / medDt : 20
  const windowSamples = Math.round(config.searchWindow * sampleRate)
  const searchEnd = Math.min(points.length - 1, deployTransitionIdx + windowSamples)

  // Start the search at the pre-deployment float (pilot de-arms and goes
  // near-ballistic; this is what trips the mode transition). A hard flare
  // before the deployment always precedes the float and can out-pull a
  // soft opening, so it must not be in the window. No float → ±window.
  let searchStart = Math.max(0, deployTransitionIdx - windowSamples)
  const tTrans = points[deployTransitionIdx].processed.t
  let floatIdx = -1, floatDist = Infinity
  for (let i = 0; i < points.length; i++) {
    const d = Math.abs(points[i].processed.t - tTrans)
    if (d <= config.floatSearch && d < floatDist && decelMagnitude(points[i].processed) < config.floatAccel) {
      floatIdx = i
      floatDist = d
    }
  }
  if (floatIdx >= 0) {
    while (floatIdx > searchStart && decelMagnitude(points[floatIdx - 1].processed) < config.floatAccel) floatIdx--
    searchStart = floatIdx
  }

  // ── Step 2: Find peak drag deceleration (opening shock) ────────────
  let peakDecel = 0
  let peakIdx = deployTransitionIdx
  for (let i = searchStart; i <= searchEnd; i++) {
    const d = dragDecel(points[i].processed)
    if (d > peakDecel) {
      peakDecel = d
      peakIdx = i
    }
  }

  if (peakDecel < config.minShockAccel) {
    // Accel clipped or soft opening — try airspeed rate instead.
    // Find the point of maximum airspeed deceleration (most negative rate).
    let peakAirspeedRate = 0
    let peakAsIdx = deployTransitionIdx
    for (let i = searchStart; i <= searchEnd; i++) {
      const rate = airspeedRate(points, i)  // negative = decelerating
      if (rate < peakAirspeedRate) {
        peakAirspeedRate = rate
        peakAsIdx = i
      }
    }
    // If we found significant airspeed deceleration (>5 m/s²), use it
    if (Math.abs(peakAirspeedRate) > 5) {
      // Walk backward from peak airspeed decel to find onset
      let lsIdx = peakAsIdx
      for (let j = peakAsIdx - 1; j >= searchStart; j--) {
        if (airspeedRate(points, j) > -2) {  // baseline: mild decel
          lsIdx = j + 1
          break
        }
      }
      return {
        lineStretchIndex: lsIdx,
        lineStretchTime: points[lsIdx].processed.t,
        peakDecel: Math.abs(peakAirspeedRate),
        peakDecelIndex: peakAsIdx,
        fullInflationIndex: null,
        fullInflationTime: null,
        inflationDuration: null,
        confidence: 0.4,
        transitionIndex: deployTransitionIdx,
        lineStretchSource: 'gps',
      }
    }

    // No clear signal at all
    return {
      lineStretchIndex: deployTransitionIdx,
      lineStretchTime: points[deployTransitionIdx].processed.t,
      peakDecel,
      peakDecelIndex: peakIdx,
      fullInflationIndex: null,
      fullInflationTime: null,
      inflationDuration: null,
      confidence: 0.15,
      transitionIndex: deployTransitionIdx,
      lineStretchSource: 'gps',
    }
  }

  // ── Step 3: Walk backward from peak to find line stretch ────────────
  // The peak deceleration is typically max inflation rate, ~1s AFTER line stretch.
  // Pre-line-stretch has very low acceleration (freefall/wingsuit).
  // Walk backward from ~1s before peak, looking for where accel drops
  // below a low threshold (~2 m/s²). Limit walk to 1.5s max.
  const approxLsIdx = Math.max(searchStart, peakIdx - Math.round(sampleRate * 1.0))
  const maxWalkBack = Math.round(sampleRate * 1.5)  // don't walk back more than 1.5s
  const walkLimit = Math.max(searchStart, approxLsIdx - maxWalkBack)
  
  const LOW_ACCEL_THRESHOLD = 2.0  // m/s² — pre-line-stretch is near zero accel

  let lineStretchIdx = approxLsIdx
  for (let i = approxLsIdx; i >= walkLimit; i--) {
    if (decelMagnitude(points[i].processed) < LOW_ACCEL_THRESHOLD) {
      lineStretchIdx = i + 1
      break
    }
  }

  // ── Step 4: Walk forward from peak to find full inflation ──────────
  // Full inflation = airspeed rate stabilizes (stops decelerating rapidly)
  let fullInflationIdx: number | null = null
  let stableCount = 0
  for (let i = peakIdx + 1; i <= searchEnd; i++) {
    const rate = Math.abs(airspeedRate(points, i))
    if (rate < config.airspeedStableRate) {
      stableCount++
      if (stableCount >= config.stableSampleCount) {
        fullInflationIdx = i - config.stableSampleCount + 1
        break
      }
    } else {
      stableCount = 0
    }
  }

  const lineStretchTime = points[lineStretchIdx].processed.t
  const fullInflationTime = fullInflationIdx != null ? points[fullInflationIdx].processed.t : null
  const inflationDuration = fullInflationTime != null ? fullInflationTime - lineStretchTime : null

  // Confidence based on peak magnitude and detection quality
  const conf = Math.min(1, peakDecel / 30) * (fullInflationIdx != null ? 1.0 : 0.6)

  return {
    lineStretchIndex: lineStretchIdx,
    lineStretchTime,
    peakDecel,
    peakDecelIndex: peakIdx,
    fullInflationIndex: fullInflationIdx,
    fullInflationTime,
    inflationDuration,
    confidence: conf,
    transitionIndex: deployTransitionIdx,
    lineStretchSource: 'gps',
  }
}
