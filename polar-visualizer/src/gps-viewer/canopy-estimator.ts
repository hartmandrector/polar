/**
 * canopy-estimator.ts — Estimate canopy position and orientation from GPS pipeline data.
 *
 * Uses the acceleration-decomposition method from BASEline XR / CloudBASE:
 *   1. Project measured acceleration onto velocity → drag acceleration
 *   2. Rejection from velocity → lift acceleration
 *   3. Subtract pilot body drag → residual = canopy normal force direction
 *   4. Normalize × line length → canopy position relative to pilot (NED)
 *   5. AOA from CN-velocity geometry + trim offset
 *   6. Roll from aero extraction bank angle
 *   7. Compose orientation: airspeed heading + AOA pitch + roll
 *
 * Reference: docs/reference/canopyblxr.kt (Kotlin original)
 */

import type { GPSPipelinePoint } from '../gps/types.ts'

// ─── Config ─────────────────────────────────────────────────────────────────

export type RollMethod = 'aero' | 'coordinated' | 'full' | 'blended'

export interface CanopyEstimatorConfig {
  lineLength: number       // meters, pilot CG to canopy AC (default 3.0)
  pilotCd: number          // pilot drag coefficient (default 0.35)
  pilotS: number           // pilot reference area m² (default 0.5 for slick, ~2.0 wingsuit)
  pilotMass: number        // kg (default 77.5)
  canopyMass: number       // kg (default 5.0)
  trimOffset_deg: number   // canopy trim AOA offset (default 6.0)
  minAirspeed: number      // m/s below which estimation is unreliable (default 5.0)
  rollMethod: RollMethod   // roll estimation method (default 'blended')
  minTurnRate_degS: number // deg/s below which coordinated turn roll is unreliable (default 3.0)
  deployEndIndex: number | null // index where deployment ends (full inflation); blended uses full roll before this
  deployEndTime: number | null  // timestamp of deployEndIndex; used for smooth blend transition
}

export const DEFAULT_CANOPY_CONFIG: CanopyEstimatorConfig = {
  lineLength: 3.0,
  pilotCd: 0.35,
  pilotS: 0.5,             // slick suit under canopy
  pilotMass: 77.5,
  canopyMass: 5.0,
  trimOffset_deg: 10.0,
  minAirspeed: 5.0,
  rollMethod: 'blended',
  minTurnRate_degS: 3.0,
  deployEndIndex: null,
  deployEndTime: null,
}

// ─── Output ─────────────────────────────────────────────────────────────────

export interface CanopyState {
  /** Canopy position relative to pilot, NED [m] */
  cpN: number
  cpE: number
  cpD: number

  /** Canopy airspeed components, NED [m/s] (= pilot airspeed for now) */
  vcpN: number
  vcpE: number
  vcpD: number

  /** Canopy angle of attack [rad] */
  aoa: number

  /** Canopy roll angle [rad] — from aero extraction bank */
  roll: number

  /** Canopy orientation as Euler angles [rad] */
  phi: number     // roll
  theta: number   // pitch
  psi: number     // heading

  /** CN force magnitude [m/s²] — quality metric (should be ~g for steady flight) */
  cnMag: number

  /** Which roll method was used */
  rollMethod: RollMethod

  /** Brake-force differential ΔF_b [N] implied by the transversal model when the
   *  observed (aero) roll is used as γ in eq (7). Positive ⇒ more force on the
   *  inboard side (i.e. brake/riser pulled on the inside of the turn). NaN when
   *  not solved (e.g. coordinated/aero modes or invalid frame). */
  deltaFb_N: number

  /** Valid estimate flag */
  valid: boolean
}

const GRAVITY = 9.80665
const D2R = Math.PI / 180
const R2D = 180 / Math.PI

// ─── Roll Estimation Methods ────────────────────────────────────────────────
// Reference: docs/PARAGLIDER-ROLL.md, A. Nagy & J. Roha (831paraglider roll.pdf)

/**
 * Coordinated turn roll angle from GPS heading rate and airspeed.
 * γ = atan(v² / (g·R)) = atan(v·ω / g)
 *
 * Sign: positive ω (turning right) → positive γ (right bank)
 */
export function coordinatedTurnRoll(airspeed_ms: number, headingRate_radS: number): number {
  // R = v / ω  →  v²/R = v·ω
  return Math.atan2(airspeed_ms * headingRate_radS, GRAVITY)
}

/**
 * Full transversal model roll (equation 7 from Nagy & Roha).
 * Accounts for canopy and pilot CG being at different distances from system CG.
 *
 * Solves: (G_p·k₃ − G_k·k₂)·sin(γ) = (G_p·k₃ − G_k·k₂)/g · (v²/R)·cos(γ)
 *         + ΔF_b·k₁  (brake asymmetry, set to 0 when unknown)
 *
 * With ΔF_b = 0 the geometry correction is small (~1-2°) vs coordinated turn,
 * but the framework supports adding brake estimation later.
 */
export function fullTransversalRoll(
  airspeed_ms: number,
  headingRate_radS: number,
  pilotMass_kg: number,
  canopyMass_kg: number,
  lineLength_m: number,
  deltaFb_N: number = 0,   // asymmetric brake force (0 = unknown)
): number {
  const totalMass = pilotMass_kg + canopyMass_kg
  if (totalMass <= 0) return 0

  // System CG position along the line (from pilot end)
  // k₃ = distance from pilot CG to system CG
  // k₂ = distance from canopy CG to system CG
  const k3 = canopyMass_kg / totalMass * lineLength_m   // pilot side
  const k2 = pilotMass_kg / totalMass * lineLength_m    // canopy side
  const k1 = lineLength_m                                // lift force arm ≈ full line length

  const Gp = pilotMass_kg * GRAVITY
  const Gk = canopyMass_kg * GRAVITY

  // v²/R = v·ω
  const centripetal = airspeed_ms * headingRate_radS

  // Moment coefficients: A·sin(γ) = B·cos(γ) + C
  // From eq 7: −ΔF_b·k₁ − (Gp/g)·(v²/R)·k₃·cos(γ) + (Gk/g)·(v²/R)·k₂·cos(γ)
  //            + Gp·sin(γ)·k₃ − Gk·sin(γ)·k₂ = 0
  const A = Gp * k3 - Gk * k2                              // gravity restoring
  const B = (Gp * k3 - Gk * k2) / GRAVITY * centripetal    // centrifugal (note sign flip)
  const C = -deltaFb_N * k1                                 // brake input

  // A·sin(γ) − B·cos(γ) = C
  // → γ = atan2(B, A) + asin(C / sqrt(A² + B²))
  const mag = Math.sqrt(A * A + B * B)
  if (mag < 1e-10) return 0

  const clampedC = Math.max(-mag, Math.min(mag, C))
  return Math.atan2(B, A) + Math.asin(clampedC / mag)
}

/**
 * Asymmetric riser/brake force differential ΔF_b implied by an observed bank
 * angle that deviates from the coordinated-turn bank.
 *
 * Eq (7) as written in Nagy & Roha is degenerate when k₂, k₃ are the mass-split
 * arms (k₂=mp/M·L, k₃=mc/M·L): both A = Gp·k₃ − Gk·k₂ and B = A/g·v²/R are
 * identically zero (gravity & centrifugal produce no net moment about the
 * system CG by definition). So we instead take moments about the canopy AC
 * (top of the risers), where the pilot mass dangles ~L below:
 *
 *   gravity arm  = L · sin(γ)            (pilot weight, outboard when banked)
 *   centrifugal  = L · cos(γ) · v²/R     (pilot inertia, outboard in turn)
 *   ΔF_b · k₁    = closing moment (riser asymmetry)
 *
 * In a coordinated turn, tan(γ_coord) = v²/(gR) and the two cancel — ΔF_b = 0.
 * Any deviation of γ_obs from γ_coord drives a nonzero ΔF_b. With k₁ ≈ L the
 * line length cancels and the result reduces to the residual lateral specific
 * force on the pilot:
 *
 *   ΔF_b ≈ m_p · ( g·sin(γ_obs) − (v²/R)·cos(γ_obs) )
 *
 * Sign: positive when γ_obs is *more* banked than coordinated, i.e. the pilot
 * has loaded the inboard riser/brake to roll harder into the turn.
 */
export function solveDeltaFb(
  observedRoll_rad: number,
  airspeed_ms: number,
  headingRate_radS: number,
  pilotMass_kg: number,
  _canopyMass_kg: number,
  _lineLength_m: number,
): number {
  if (pilotMass_kg <= 0) return 0
  const v2overR = airspeed_ms * headingRate_radS
  const sinG = Math.sin(observedRoll_rad)
  const cosG = Math.cos(observedRoll_rad)
  return pilotMass_kg * (GRAVITY * sinG - v2overR * cosG)
}

// ─── Core Estimation ────────────────────────────────────────────────────────

/**
 * Estimate canopy state for a single GPS pipeline point.
 */
export function estimateCanopyState(
  pt: GPSPipelinePoint,
  config: CanopyEstimatorConfig = DEFAULT_CANOPY_CONFIG,
  pointIndex?: number,
): CanopyState {
  const p = pt.processed

  const invalid: CanopyState = {
    cpN: 0, cpE: 0, cpD: -config.lineLength,
    vcpN: 0, vcpE: 0, vcpD: 0,
    aoa: 0, roll: 0, phi: 0, theta: 0, psi: 0,
    cnMag: 0, rollMethod: 'aero', deltaFb_N: NaN, valid: false,
  }

  if (p.airspeed < config.minAirspeed) return invalid

  // Air-relative velocity for the lift/drag split; acceleration stays inertial
  const vN = p.airN
  const vE = p.airE
  const vD = p.airD
  const vel = p.airspeed

  // Measured acceleration (NED) — from LS estimator
  const aN = p.accelN
  const aE = p.accelE
  const aD = p.accelD

  // Subtract gravity (NED: gravity is +D)
  const aD_noG = aD - GRAVITY

  // ── Step 1: Drag acceleration (projection of accel onto velocity) ──
  const proj = (aN * vN + aE * vE + aD_noG * vD) / vel
  const dragN = proj * vN / vel
  const dragE = proj * vE / vel
  const dragD = proj * vD / vel

  // ── Step 2: Lift acceleration (rejection from velocity) ──
  const liftN = aN - dragN
  const liftE = aE - dragE
  const liftD = aD_noG - dragD

  // ── Step 3: Subtract pilot body drag → canopy normal force ──
  const qPilot = 0.5 * p.rho * vel * vel
  const pilotDragAccel = config.pilotCd * qPilot * config.pilotS / config.pilotMass

  // Pilot drag acts opposite to velocity
  const pdN = vel > 0 ? -vN / vel * pilotDragAccel : 0
  const pdE = vel > 0 ? -vE / vel * pilotDragAccel : 0
  const pdD = vel > 0 ? -vD / vel * pilotDragAccel : 0

  // Canopy normal = total aero force minus pilot drag
  // (lift + drag = total aero force from acceleration)
  const cnN = liftN + dragN - pdN
  const cnE = liftE + dragE - pdE
  const cnD = liftD + dragD - pdD

  const cnMag = Math.sqrt(cnN * cnN + cnE * cnE + cnD * cnD)
  if (cnMag < 0.1) return invalid

  // ── Step 4: Canopy position = normalized CN × line length ──
  const cpN = config.lineLength * cnN / cnMag
  const cpE = config.lineLength * cnE / cnMag
  const cpD = config.lineLength * cnD / cnMag

  // ── Step 5: AOA from CN-velocity geometry ──
  // Angle between canopy position vector and velocity
  const dot = cpN * vN + cpE * vE + cpD * vD
  const cpMagV = Math.sqrt(cpN * cpN + cpE * cpE + cpD * cpD)
  const vMag = Math.sqrt(vN * vN + vE * vE + vD * vD)

  let aoa = 0
  if (cpMagV > 0 && vMag > 0) {
    const cosAngle = Math.max(-1, Math.min(1, dot / (cpMagV * vMag)))
    const angleBetween = Math.PI - Math.acos(cosAngle)
    const trimAngle = Math.PI / 2 + config.trimOffset_deg * D2R
    aoa = Math.PI - trimAngle - angleBetween
  }

  // ── Step 6: Roll estimation (method-dependent) ──
  // See docs/PARAGLIDER-ROLL.md for derivation
  const aeroRoll = pt.aero.roll
  const psiDot_radS = pt.bodyRates?.psiDot != null
    ? pt.bodyRates.psiDot * D2R  // bodyRates.psiDot is deg/s
    : 0

  let roll: number
  let usedMethod: RollMethod

  // ΔF_b is a *diagnostic*: it always uses the observed (aero-derived) roll
  // as γ, independent of which method is chosen to drive the displayed roll.
  // Computing it from a smoothed/coordinated roll would tautologically give 0
  // (those roll values are the zero-ΔF_b solutions of eq 7).
  const deltaFb_N = solveDeltaFb(
    aeroRoll, vel, psiDot_radS,
    config.pilotMass, config.canopyMass, config.lineLength,
  )

  if (config.rollMethod === 'aero') {
    roll = aeroRoll
    usedMethod = 'aero'
  } else if (config.rollMethod === 'coordinated') {
    roll = coordinatedTurnRoll(vel, psiDot_radS)
    usedMethod = 'coordinated'
  } else if (config.rollMethod === 'full') {
    // Anchor to the observed roll (the diagnostic ΔF_b above already captures
    // the riser asymmetry implied by that bank).
    roll = aeroRoll
    usedMethod = 'full'
  } else {
    // 'blended': during deployment (before deployEndIndex) use full transversal model
    // (ΔF_b = 0 with brakes stowed → very accurate). After deployment use coordinated turn.
    // 2-second smooth transition at the boundary.
    const deployEnd = config.deployEndIndex
    const inDeployment = deployEnd != null && pointIndex != null && pointIndex < deployEnd

    if (inDeployment) {
      // Deployment phase — brakes stowed, ΔF_b = 0, full model is accurate
      roll = fullTransversalRoll(vel, psiDot_radS, config.pilotMass, config.canopyMass, config.lineLength)
      usedMethod = 'full'
    } else if (deployEnd != null && config.deployEndTime != null) {
      // Post-deployment — blend from full → coordinated over 2 seconds
      const BLEND_DURATION = 2.0 // seconds
      const elapsed = p.t - config.deployEndTime
      const fullRoll = fullTransversalRoll(vel, psiDot_radS, config.pilotMass, config.canopyMass, config.lineLength)
      const coordRoll = coordinatedTurnRoll(vel, psiDot_radS)

      if (elapsed < BLEND_DURATION) {
        const t = elapsed / BLEND_DURATION
        // Smooth ease: cubic hermite (smooth start and end)
        const s = t * t * (3 - 2 * t)
        roll = fullRoll * (1 - s) + coordRoll * s
        usedMethod = 'blended'
      } else {
        roll = coordRoll
        usedMethod = 'coordinated'
      }
    } else {
      // No deploy info — fall back to coordinated
      roll = coordinatedTurnRoll(vel, psiDot_radS)
      usedMethod = 'coordinated'
    }
  }

  // ── Step 7: Compose canopy orientation from airspeed + AOA ──
  // The canopy is a weather vane — it faces into the relative wind.
  // Heading = airspeed heading, pitch = flight path pitch + AOA offset,
  // roll = aerodynamic bank angle (same as wingsuit extraction).

  // Heading from airspeed direction
  const psi = Math.atan2(vE, vN) + aoa * Math.sin(roll)

  // Flight path angle (positive = climbing, negative = descending)
  const gamma = -Math.atan2(vD, Math.sqrt(vN * vN + vE * vE))

  // Canopy pitch = flight path + AOA (AOA pitches nose up relative to flight path)
  const theta = gamma + aoa * Math.cos(roll)

  const phi = roll

  return {
    cpN, cpE, cpD,
    vcpN: vN, vcpE: vE, vcpD: vD,
    aoa, roll,
    phi, theta, psi,
    cnMag,
    rollMethod: usedMethod,
    deltaFb_N,
    valid: true,
  }
}

// ─── Batch Processing ───────────────────────────────────────────────────────

/**
 * Run canopy estimation over all pipeline points.
 * Returns array aligned 1:1 with input points.
 */
export function estimateCanopyBatch(
  points: GPSPipelinePoint[],
  config: Partial<CanopyEstimatorConfig> = {},
): CanopyState[] {
  const cfg = { ...DEFAULT_CANOPY_CONFIG, ...config }
  return points.map((pt, i) => estimateCanopyState(pt, cfg, i))
}
