/**
 * Lever-arm profile — single source of truth for the head-sensor → CG chain.
 *
 * Head/body axes: [forward, right, down] in metres, head upright.
 * Helmet sensor axes: x = right, y = up(ish), z = back, physically tilted
 * nose-down by MOUNT_TILT_DEG about the right axis (see head-renderer.ts).
 *
 * Consumers:
 *   - head-motion correction (step 4): neckToSensorArm() in sensor axes
 *   - pendulum (step 5): riserToCg() / riserToCgDistance()
 *
 * See docs/SENSOR-COMPENSATION-PLAN.md §3.
 */

export type Vec3 = [number, number, number]

export type Posture = 'standing' | 'canopy'

export interface LeverSegment {
  /** [forward, right, down] in head/body axes, metres */
  arm: Vec3
  source: 'measured' | 'estimated' | 'fitted'
  note: string
}

/** Sensor (back of helmet) → neck pivot. Ruler-measured; cross-checked by
 *  ground head-turning fits (pormenaz, 2026-11-03, molaire). */
export const SENSOR_TO_NECK: LeverSegment = {
  arm: [0.08, 0, 0.155],
  source: 'measured',
  note: 'ruler, head upright',
}

const NECK_TO_RISER_STANDING: LeverSegment = {
  arm: [0.08, 0, 0.21],
  source: 'measured',
  note: 'ruler, unloaded harness',
}

/** Loaded harness: body settles ~5 cm, risers ride higher relative to the neck. */
const NECK_TO_RISER_CANOPY: LeverSegment = {
  arm: [0.08, 0, 0.16],
  source: 'estimated',
  note: 'loaded harness, risers ~5 cm higher (measured range 0.16–0.20)',
}

const RISER_TO_CG_STANDING: LeverSegment = {
  arm: [-0.08, 0, 0.37],
  source: 'measured',
  note: 'standing: chest-mounted risers give feet-forward tilt',
}

/** Seated under canopy the knees bend and the CG hangs under the riser attachment. */
const RISER_TO_CG_CANOPY: LeverSegment = {
  arm: [0, 0, 0.37],
  source: 'estimated',
  note: 'seated, no swing: CG directly below risers',
}

export function neckToRiser(posture: Posture = 'canopy'): LeverSegment {
  return posture === 'standing' ? NECK_TO_RISER_STANDING : NECK_TO_RISER_CANOPY
}

export function riserToCg(posture: Posture = 'canopy'): LeverSegment {
  return posture === 'standing' ? RISER_TO_CG_STANDING : RISER_TO_CG_CANOPY
}

/** Riser attachment → CG distance (pendulum hang point to CG), metres. */
export function riserToCgDistance(posture: Posture = 'canopy'): number {
  return norm(riserToCg(posture).arm)
}

/**
 * Helmet mount tilt about the right axis. From the standing gravity reading in
 * sensor axes ≈ [−0.05, 0.84, 0.56] with eyes on the horizon: atan2(0.56, 0.84).
 * Roll component (−0.05) is ignored.
 */
export const MOUNT_TILT_DEG = Math.atan2(0.56, 0.84) * 180 / Math.PI

/** Rotate a head-axes vector [F, R, D] into helmet sensor axes. */
export function headToSensor(v: Vec3, tiltDeg = MOUNT_TILT_DEG): Vec3 {
  const t = tiltDeg * Math.PI / 180
  const s = Math.sin(t), c = Math.cos(t)
  const [F, R, D] = v
  return [R, s * F - c * D, -c * F - s * D]
}

/**
 * Neck pivot → sensor arm in sensor axes — the `r` in
 * v_neck = v_sensor − R(ω × r). ≈ [0, 0.085, 0.152] m.
 */
export function neckToSensorArm(): Vec3 {
  const [x, y, z] = headToSensor(SENSOR_TO_NECK.arm)
  return [-x, -y, -z]
}

function norm(v: Vec3): number {
  return Math.hypot(v[0], v[1], v[2])
}
