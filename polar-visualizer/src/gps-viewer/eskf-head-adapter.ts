/**
 * Adapter: in-app ESKF result → HeadSensorPoint[] for the existing head renderer.
 *
 * Mirrors the sensor_fusion_viewer fused-CSV export (fusedDataExport.ts @ dfd950e)
 * so head rendering, overlays and auto-alignment behave as with a loaded CSV:
 *   t           sensor time − first IMU time (CSV parser normalizes t to start at 0)
 *   gpsTimeMs   UTC ms (sensor time·1000 + median $TIME offset)
 *   qw..qz      q_viewer (acts on A = [s_z, s_x, s_y])
 *   roll/pitch/yaw  ZYX Euler of q_viewer, °
 *   accel_body  raw accel, g;  accel_earth = R(q_eskf)·raw, NWU g (gravity included)
 *   earth_accel R·(f − b_a) + g, NWU g (gravity removed)
 *   gravity_body Rᵀ·Up, g;  linear_accel = Rᵀ·earth_accel, g
 *   gyro        raw gyro, °/s;  mag NaN (no magnetometer in this stage)
 * Frames before initialization are omitted (they only repeat the initial attitude).
 */

import type { HeadSensorPoint } from './head-sensor'
import type { PolarEskfResult } from './eskf-pipeline'
import { ESKF_STATUS_NOT_INITIALIZED } from './eskf-pipeline'
import { STANDARD_GRAVITY } from '../eskf/propagation'
import { quatToMatrix } from '../eskf/quaternion'

const RAD_TO_DEG = 180 / Math.PI

export interface EskfHeadPoints {
  points: HeadSensorPoint[]
  /** Index of the first point with GPS time (always 0: every ESKF sample has UTC). */
  gpsStartIndex: number
}

/**
 * @param maxRateHz - decimate to at most this rate (the renderer slerps between points);
 *   Infinity keeps every IMU sample.
 */
export function eskfToHeadSensorPoints(r: PolarEskfResult, maxRateHz = 50): EskfHeadPoints {
  const points: HeadSensorPoint[] = []
  if (r.n === 0 || r.firstInitIndex < 0) return { points, gpsStartIndex: -1 }
  const t0 = r.tSensor[0]
  const minDt = Number.isFinite(maxRateHz) && maxRateHz > 0 ? 1 / maxRateHz : 0
  let next = -Infinity
  for (let i = r.firstInitIndex; i < r.n; i++) {
    if (r.status[i] === ESKF_STATUS_NOT_INITIALIZED) continue
    const ts = r.tSensor[i]
    if (ts < next - 1e-9) continue
    next = ts + minDt

    const qe = r.qEskf, o4 = 4 * i, o3 = 3 * i
    const [R0, R1, R2, R3, R4, R5, R6, R7, R8] = quatToMatrix([qe[o4], qe[o4 + 1], qe[o4 + 2], qe[o4 + 3]])

    const ax = r.rawAccelG[o3], ay = r.rawAccelG[o3 + 1], az = r.rawAccelG[o3 + 2]
    const ex = r.earthAccelNwu[o3] / STANDARD_GRAVITY
    const ey = r.earthAccelNwu[o3 + 1] / STANDARD_GRAVITY
    const ez = r.earthAccelNwu[o3 + 2] / STANDARD_GRAVITY

    const qv = r.qViewer
    const vw = qv[o4], vx = qv[o4 + 1], vy = qv[o4 + 2], vz = qv[o4 + 3]

    points.push({
      t: ts - t0,
      gpsTimeMs: r.utcMs[i],
      roll: Math.atan2(2 * (vw * vx + vy * vz), 1 - 2 * (vx * vx + vy * vy)) * RAD_TO_DEG,
      pitch: Math.asin(Math.max(-1, Math.min(1, 2 * (vw * vy - vz * vx)))) * RAD_TO_DEG,
      yaw: Math.atan2(2 * (vw * vz + vx * vy), 1 - 2 * (vy * vy + vz * vz)) * RAD_TO_DEG,
      qw: vw, qx: vx, qy: vy, qz: vz,
      accelBodyX: ax, accelBodyY: ay, accelBodyZ: az,
      accelEarthX: R0 * ax + R1 * ay + R2 * az,
      accelEarthY: R3 * ax + R4 * ay + R5 * az,
      accelEarthZ: R6 * ax + R7 * ay + R8 * az,
      earthAccelX: ex, earthAccelY: ey, earthAccelZ: ez,
      gyroX: r.rawGyroDps[o3], gyroY: r.rawGyroDps[o3 + 1], gyroZ: r.rawGyroDps[o3 + 2],
      // Rᵀ·[0, 0, 1]
      gravBodyX: R6, gravBodyY: R7, gravBodyZ: R8,
      linearAccelX: R0 * ex + R3 * ey + R6 * ez,
      linearAccelY: R1 * ex + R4 * ey + R7 * ez,
      linearAccelZ: R2 * ex + R5 * ey + R8 * ez,
      magX: NaN, magY: NaN, magZ: NaN,
      gpsLat: NaN, gpsLon: NaN, gpsHMSL: NaN,
    })
  }
  return { points, gpsStartIndex: points.length > 0 ? 0 : -1 }
}

/**
 * Head-renderer time offset (sensor t = pipeline t + offset), using the same
 * gps_time rule as the fused-CSV loader.
 */
export function headSensorAutoOffset(points: HeadSensorPoint[], gpsStartIndex: number, startEpochMs: number): number | null {
  if (gpsStartIndex < 0) return null
  const p = points[gpsStartIndex]
  if (!Number.isFinite(p.gpsTimeMs) || !Number.isFinite(startEpochMs)) return null
  return p.t - (p.gpsTimeMs - startEpochMs) / 1000
}
