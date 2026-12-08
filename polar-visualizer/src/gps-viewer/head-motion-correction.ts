import type { GNSSData } from '../gps/types'
import { quatRotate } from '../eskf/quaternion'
import { neckToSensorArm, type Vec3 } from './lever-arms'

export interface HeadMotionEskfData {
  tPipeline: Float64Array
  status: Uint8Array
  qEskf: Float64Array
  bodyRate: Float32Array
  firstInitIndex: number
}

export interface HeadMotionCorrectionResult {
  gnssData: GNSSData[]
  correctedCount: number
}

/**
 * Move GPS velocity from the helmet sensor to the neck pivot before smoothing.
 * ESKF body axes are the sensor axes; its navigation frame is NWU.
 */
export function correctGnssForHeadMotion(
  gnssData: GNSSData[],
  eskf: HeadMotionEskfData,
  startEpochMs: number,
  arm: Vec3 = neckToSensorArm(),
): HeadMotionCorrectionResult {
  const n = eskf.tPipeline.length
  if (eskf.status.length !== n || eskf.qEskf.length !== 4 * n || eskf.bodyRate.length !== 3 * n) {
    throw new Error('ESKF arrays have inconsistent lengths; cannot apply head-motion correction.')
  }
  if (!Number.isInteger(eskf.firstInitIndex) || eskf.firstInitIndex < 0 || eskf.firstInitIndex >= n) {
    throw new Error('ESKF has no initialized sample; cannot apply head-motion correction.')
  }

  const armLength = Math.hypot(...arm)
  if (!Number.isFinite(armLength)) throw new Error('Head-motion arm must contain finite values.')
  if (armLength === 0) return { gnssData: gnssData.map(g => ({ ...g })), correctedCount: 0 }

  const corrected = gnssData.map(g => ({ ...g }))
  let correctedCount = 0
  for (let i = 0; i < corrected.length; i++) {
    const t = (corrected[i].timestamp - startEpochMs) / 1000
    const bracket = findBracket(eskf.tPipeline, t)
    if (!bracket) continue
    const { lo, hi, fraction } = bracket
    if (lo < eskf.firstInitIndex || hi < eskf.firstInitIndex) continue
    // ESKF_STATUS is [not-initialized, aided, coasting, unhealthy].
    if ((eskf.status[lo] !== 1 && eskf.status[lo] !== 2)
      || (eskf.status[hi] !== 1 && eskf.status[hi] !== 2)) continue

    const q = interpolateQuaternion(eskf.qEskf, lo, hi, fraction)
    const omega: Vec3 = [
      lerp(eskf.bodyRate[3 * lo], eskf.bodyRate[3 * hi], fraction),
      lerp(eskf.bodyRate[3 * lo + 1], eskf.bodyRate[3 * hi + 1], fraction),
      lerp(eskf.bodyRate[3 * lo + 2], eskf.bodyRate[3 * hi + 2], fraction),
    ]
    if (!omega.every(Number.isFinite)) throw new Error('ESKF contains a non-finite body rate after initialization.')
    const omegaCrossArm: Vec3 = [
      omega[1] * arm[2] - omega[2] * arm[1],
      omega[2] * arm[0] - omega[0] * arm[2],
      omega[0] * arm[1] - omega[1] * arm[0],
    ]
    const velocityOffsetNwu = quatRotate(q, omegaCrossArm)

    corrected[i].velN -= velocityOffsetNwu[0]
    corrected[i].velE += velocityOffsetNwu[1]
    corrected[i].velD += velocityOffsetNwu[2]
    correctedCount++
  }

  return { gnssData: corrected, correctedCount }
}

function findBracket(times: Float64Array, t: number): { lo: number; hi: number; fraction: number } | null {
  if (times.length === 0 || t < times[0] || t > times[times.length - 1]) return null
  let lo = 0
  let hi = times.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (times[mid] < t) lo = mid + 1
    else hi = mid
  }
  if (times[lo] === t || lo === 0) return { lo, hi: lo, fraction: 0 }
  const upper = lo
  const lower = upper - 1
  const span = times[upper] - times[lower]
  if (!(span > 0)) throw new Error('ESKF pipeline times must be strictly increasing.')
  return { lo: lower, hi: upper, fraction: (t - times[lower]) / span }
}

function interpolateQuaternion(qs: Float64Array, lo: number, hi: number, t: number): [number, number, number, number] {
  const a = Array.from(qs.slice(4 * lo, 4 * lo + 4)) as [number, number, number, number]
  if (lo === hi || t === 0) return normalizeQuaternion(a)
  const b = Array.from(qs.slice(4 * hi, 4 * hi + 4)) as [number, number, number, number]
  let dot = a.reduce((sum, value, i) => sum + value * b[i], 0)
  if (dot < 0) {
    for (let i = 0; i < 4; i++) b[i] = -b[i]
    dot = -dot
  }
  if (dot > 0.9995) {
    return normalizeQuaternion(a.map((value, i) => lerp(value, b[i], t)) as [number, number, number, number])
  }
  const angle = Math.acos(Math.min(1, dot))
  const sinAngle = Math.sin(angle)
  const wa = Math.sin((1 - t) * angle) / sinAngle
  const wb = Math.sin(t * angle) / sinAngle
  return normalizeQuaternion(a.map((value, i) => wa * value + wb * b[i]) as [number, number, number, number])
}

function normalizeQuaternion(q: [number, number, number, number]): [number, number, number, number] {
  const norm = Math.hypot(...q)
  if (!Number.isFinite(norm) || norm < 1e-12) throw new Error('ESKF contains an invalid attitude quaternion.')
  return q.map(value => value / norm) as [number, number, number, number]
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t
}
