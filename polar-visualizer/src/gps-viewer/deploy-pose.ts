/**
 * deploy-pose.ts — Single source of truth for pilot / canopy orientation from
 * PC toss through canopy flight. Used by fix-orientations.ts and both replay
 * scenes, which only read the precomputed series (scrub-safe, no live sim).
 *
 * Timeline (anchors from deploy-replay.ts):
 *   pcToss → lineStretch   Wingsuit pose frozen at PC toss (aero angles are
 *                          contaminated by PC/bridle drag from here on).
 *   lineStretch →          Pilot hangs under the canopy as a damped pendulum
 *                          with pitch as the only DOF. Roll / yaw follow the
 *                          canopy; the leftover wingsuit→canopy rotation
 *                          decays over RESIDUAL_BLEND_S.
 *
 * Pendulum in the canopy's symmetry plane (Θ = absolute in-plane pilot angle,
 * Φ = canopy in-plane attitude from its integrated body pitch rate, ρ = Θ − Φ =
 * pilot pitch relative to the canopy; π/2 − θcanopy = hanging along the canopy z axis):
 *     Θ'' = −ω² sin(ρ − ρline) − 2ζω ρ'
 *   ρline = pitch of the GPS specific force f = a − g in canopy body axes.
 *           Horizontal deceleration tips f back and swings the pilot forward;
 *           vertical deceleration only stiffens the pendulum. Inertial, so
 *           independent of wind. Body axes keep it well defined at any bank;
 *           a heading-plane / Euler-pitch form flipped the pilot in steep turns.
 *   ω²    = |f| / L — stiffens in the opening shock, 1 g in steady flight.
 *           L is an effective length calibrated against head-IMU swings
 *           (scripts/deploy-swing-diag.ts).
 *   ζ     = ZETA_DEPLOY through full flight, then eases to ZETA_FLIGHT. Damping
 *           acts on the rate relative to the canopy, so steady turns don't load it.
 * Guards: canopy pitch rates above MAX_CANOPY_RATE (estimator jumps) carry the
 * pilot rigidly, and the swing from the line is limited to MAX_SWING_DEG.
 * Canopy attitude is the estimator's attitude unchanged; the pilot hangs from
 * it at a pitch ρ relative to the canopy frame.
 *
 * All angles in radians.
 */

import * as THREE from 'three'
import { bodyToInertialQuat } from '../viewer/frames'
import type { GPSPipelinePoint } from '../gps/types'
import type { CanopyState } from './canopy-estimator'
import type { DeployReplayTimeline } from './deploy-replay'
import { angleLerp, sourceAngles } from './exit-pose'

export const DEPLOY_POSE_PARAMS = {
  /** Nominal pilot pitch-up relative to the canopy frame when there is no deploy timeline [deg] */
  HANG_PITCH_DEG: 80,
  /** Effective pendulum length [m]. Fit to head-IMU swings (scripts/deploy-swing-diag.ts): first
   *  peak ≈ 1.0–1.2 s after line stretch while the force tilt peaks at 0.2–0.4 s */
  PENDULUM_LENGTH_M: 0.5,
  /** Clamp for the effective gravity [m/s²] */
  MIN_G_EFF: 3,
  MAX_G_EFF: 40,
  /** Damping ratio during deployment / in steady flight, and the ease between.
   *  ζ 0.1–0.2 fit equally well; 0.2 is the more robust choice */
  ZETA_DEPLOY: 0.2,
  ZETA_FLIGHT: 0.3,
  ZETA_RELAX_S: 3.0,
  /** Canopy pitch rate felt by the pendulum [rad/s]; faster canopy attitude
   *  changes (estimator jumps) carry the pilot rigidly instead of kicking the swing */
  MAX_CANOPY_RATE: 3,
  /** Hard limit on the swing away from the hang line [deg] — never loop */
  MAX_SWING_DEG: 100,
  /** Wingsuit→canopy roll/yaw residual decay after line stretch [s] */
  RESIDUAL_BLEND_S: 0.4,
  /** Body-frame view: pilot frame → canopy frame blend after line stretch [s] */
  FRAME_BLEND_S: 0.5,
  /** Fixed-angle series: wingsuit → canopy blend after line stretch [s] */
  FIXED_BLEND_S: 0.5,
  /** Deploy window length after line stretch when full flight was not found [s] */
  NO_FULL_FLIGHT_WINDOW_S: 5,
  /** Integration substep [s] */
  MAX_SUBSTEP_S: 0.01,
}

export type DeployPoseParams = { [K in keyof typeof DEPLOY_POSE_PARAMS]: number }

export interface DeployEulerPose {
  roll: number
  theta: number
  psi: number
}

export interface DeployPoseSeries {
  /** True where `pilot` / `canopy` / `frame` are defined (from PC toss on) */
  valid: boolean[]
  /** Pilot orientation in the inertial frame */
  pilot: THREE.Quaternion[]
  /** Canopy orientation in the inertial frame (identity before line stretch) */
  canopy: THREE.Quaternion[]
  /** Reference frame of the body-frame view: pilot pre-LS → canopy post-LS */
  frame: THREE.Quaternion[]
  /** Pilot lean from vertical in the canopy pitch plane [rad]; + = swung forward (belly up) */
  swing: number[]
  /** Phase-corrected Euler angles for the fixed-orientation series (null outside the window) */
  fixed: (DeployEulerPose | null)[]
}

const AXIS_X = new THREE.Vector3(1, 0, 0)

function smoothstep(x: number): number {
  const t = Math.max(0, Math.min(1, x))
  return t * t * (3 - 2 * t)
}

/** Rotation about model X of −pitch: pitch-up of the pilot relative to the canopy */
function pitchUp(pitch: number): THREE.Quaternion {
  return new THREE.Quaternion().setFromAxisAngle(AXIS_X, -pitch)
}

/**
 * Hang direction from the GPS specific force f = a − g (NED): its magnitude and
 * its tilt from vertical in the vertical plane of heading ψ. + tilt = f leans
 * back (deceleration), so the pilot hangs forward of the risers.
 */
export function specificForceLine(p: GPSPipelinePoint, psi: number): { gEff: number; tilt: number } {
  const { accelN, accelE, accelD } = p.processed
  const fD = accelD - 9.80665
  const along = accelN * Math.cos(psi) + accelE * Math.sin(psi)
  return { gEff: Math.hypot(accelN, accelE, fD), tilt: Math.atan2(-along, -fD) }
}

/**
 * Hang line in the canopy's symmetry plane: the pitch-up of f = a − g from the
 * canopy body x axis (π/2 − θ for a level, unbanked canopy in 1 g). Well defined
 * at any bank or heading rate, unlike a heading-plane decomposition.
 */
export function canopyFrameLine(p: GPSPipelinePoint, phi: number, theta: number, psi: number): number {
  const { accelN, accelE, accelD } = p.processed
  const fD = accelD - 9.80665
  const [sf, cf, st, ct, sp, cp] = [Math.sin(phi), Math.cos(phi), Math.sin(theta), Math.cos(theta), Math.sin(psi), Math.cos(psi)]
  const fx = accelN * ct * cp + accelE * ct * sp - fD * st
  const fz = accelN * (cf * st * cp + sf * sp) + accelE * (cf * st * sp - sf * cp) + fD * cf * ct
  return Math.atan2(-fz, fx)
}

/** Pitch increment about the body pitch axis from orientation a to b [rad] */
function pitchIncrement(a: THREE.Quaternion, b: THREE.Quaternion): number {
  const d = a.clone().invert().multiply(b)
  const s = d.w < 0 ? -1 : 1
  return -2 * Math.atan2(s * d.x, s * d.w)
}

function wrapPi(a: number): number {
  return a - 2 * Math.PI * Math.round(a / (2 * Math.PI))
}

function emptySeries(n: number): DeployPoseSeries {
  return {
    valid: new Array(n).fill(false),
    pilot: new Array(n),
    canopy: new Array(n),
    frame: new Array(n),
    swing: new Array(n).fill(0),
    fixed: new Array(n).fill(null),
  }
}

/**
 * Build the pose series for the whole track. Returns an all-invalid series when
 * the timeline has no line stretch anchor.
 */
export function buildDeployPoseSeries(
  points: GPSPipelinePoint[],
  canopyStates: CanopyState[],
  timeline: Pick<DeployReplayTimeline, 'anchors'>,
  overrides: Partial<DeployPoseParams> = {},
): DeployPoseSeries {
  const P: DeployPoseParams = { ...DEPLOY_POSE_PARAMS, ...overrides }
  const n = points.length
  const series = emptySeries(n)
  const { pcToss, lineStretch, fullFlight } = timeline.anchors
  if (!pcToss || !lineStretch) return series

  const tossIdx = pcToss.index
  const lsIdx = lineStretch.index
  const lsTime = lineStretch.time

  // ── Pre-line-stretch: wingsuit pose frozen at PC toss ──
  const frozenSrc = sourceAngles(points[tossIdx])
  const frozenQuat = bodyToInertialQuat(frozenSrc.roll, frozenSrc.theta, frozenSrc.psi)
  const frozenEuler: DeployEulerPose = { roll: frozenSrc.roll, theta: frozenSrc.theta, psi: frozenSrc.psi }
  const fixedEndTime = fullFlight?.time ?? lsTime + P.NO_FULL_FLIGHT_WINDOW_S

  for (let i = tossIdx; i < Math.min(lsIdx, n); i++) {
    series.valid[i] = true
    series.pilot[i] = frozenQuat.clone()
    series.canopy[i] = new THREE.Quaternion()
    series.frame[i] = frozenQuat.clone()
    series.fixed[i] = { ...frozenEuler }
  }

  // ── Canopy angles from line stretch on: last valid state, back-filled ──
  const cs: (CanopyState | null)[] = new Array(n).fill(null)
  let firstValid = -1
  for (let i = lsIdx; i < n; i++) {
    if (canopyStates[i]?.valid) { firstValid = i; break }
  }
  if (firstValid < 0) return series
  let held: CanopyState = canopyStates[firstValid]
  for (let i = lsIdx; i < n; i++) {
    if (canopyStates[i]?.valid) held = canopyStates[i]
    cs[i] = held
  }

  const upright = Math.PI / 2

  // Continuity at line stretch: split the wingsuit→canopy rotation into a
  // pitch about the canopy X axis (seeds the pendulum) and a residual that decays.
  const canopy0 = bodyToInertialQuat(cs[lsIdx]!.phi, cs[lsIdx]!.theta, cs[lsIdx]!.psi)
  const rel0 = canopy0.clone().invert().multiply(frozenQuat)
  const a0 = 2 * Math.atan2(rel0.x, rel0.w)
  const rho0 = -a0
  const residual0 = pitchUp(rho0).invert().multiply(rel0)

  // Pendulum in the canopy symmetry plane. Θ = absolute in-plane pilot angle,
  // Φ = canopy in-plane attitude (integrated body pitch rate), ρ = Θ − Φ is the
  // pilot pitch relative to the canopy. Φ starts at the canopy's Euler pitch so
  // Θ is the absolute pitch for an unbanked canopy.
  let canopyPitch = cs[lsIdx]!.theta
  let thetaP = canopyPitch + rho0
  let omega = 0
  let prevCanopyQuat: THREE.Quaternion | null = null

  const identity = new THREE.Quaternion()

  for (let i = lsIdx; i < n; i++) {
    const c = cs[i]!
    const t = points[i].processed.t
    const elapsed = t - lsTime

    const canopyQuat = bodyToInertialQuat(c.phi, c.theta, c.psi)
    if (prevCanopyQuat) canopyPitch += pitchIncrement(prevCanopyQuat, canopyQuat)
    prevCanopyQuat = canopyQuat
    const rho = thetaP - canopyPitch
    const res = residual0.clone().slerp(identity, smoothstep(elapsed / P.RESIDUAL_BLEND_S))
    const pilotQuat = canopyQuat.clone().multiply(pitchUp(rho)).multiply(res)

    series.valid[i] = true
    series.pilot[i] = pilotQuat
    series.canopy[i] = canopyQuat
    series.frame[i] = pilotQuat.clone().slerp(canopyQuat, smoothstep(elapsed / P.FRAME_BLEND_S))
    series.swing[i] = rho + c.theta - upright

    if (t <= fixedEndTime) {
      const s = smoothstep(elapsed / P.FIXED_BLEND_S)
      series.fixed[i] = {
        roll: angleLerp(frozenEuler.roll, c.phi, s),
        theta: angleLerp(frozenEuler.theta, c.theta, s),
        psi: angleLerp(frozenEuler.psi, c.psi, s),
      }
    }

    // Advance the pendulum to the next sample
    if (i === n - 1) break
    const dt = points[i + 1].processed.t - t
    if (!(dt > 0)) continue
    const { gEff } = specificForceLine(points[i], c.psi)
    const w = Math.sqrt(Math.max(P.MIN_G_EFF, Math.min(P.MAX_G_EFF, gEff)) / P.PENDULUM_LENGTH_M)
    const relax = smoothstep((t - fixedEndTime) / P.ZETA_RELAX_S)
    const zeta = P.ZETA_DEPLOY + (P.ZETA_FLIGHT - P.ZETA_DEPLOY) * relax
    const rhoLine = canopyFrameLine(points[i], c.phi, c.theta, c.psi)
    // Canopy pitch rate over this step, so the pilot lags canopy pitching inertially
    const next = cs[i + 1]!
    const inc = pitchIncrement(canopyQuat, bodyToInertialQuat(next.phi, next.theta, next.psi))
    const canopyRate = Math.max(-P.MAX_CANOPY_RATE, Math.min(P.MAX_CANOPY_RATE, inc / dt))
    thetaP += inc - canopyRate * dt
    const maxSwing = P.MAX_SWING_DEG * Math.PI / 180
    const steps = Math.max(1, Math.ceil(dt / P.MAX_SUBSTEP_S))
    const h = dt / steps
    let phiC = canopyPitch
    for (let s = 0; s < steps; s++) {
      // Damping acts on the pilot's rate relative to the canopy: a steady turn
      // rotates the whole system without loading the swing.
      omega += (-w * w * Math.sin(thetaP - phiC - rhoLine) - 2 * zeta * w * (omega - canopyRate)) * h
      thetaP += omega * h
      phiC += canopyRate * h
      const off = wrapPi(thetaP - phiC - rhoLine)
      if (Math.abs(off) > maxSwing) {
        thetaP += Math.sign(off) * maxSwing - off
        omega = canopyRate
      }
    }
  }

  return series
}
