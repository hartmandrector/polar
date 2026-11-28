/**
 * Belly Sensor Data — parser + diagnostic CSV export for AOA correlation work.
 *
 * Same fused CSV format as the head sensor (see head-sensor.ts), plus `aoa` and
 * `beta` columns (deg) from the sensor-fusion viewer. The sensor is mounted on
 * the belly, so its quaternion is NOT a head orientation and must not be fed to
 * the head renderers. Only time, quaternion, aoa and beta are kept.
 *
 * aoa/beta are sparse (NaN outside valid segments), so interpolation never
 * bridges a NaN neighbour.
 */

import type { PipelineResult } from '../gps/gps-pipeline'

export interface BellySensorPoint {
  t: number          // seconds from start of sensor data
  gpsTimeMs: number  // absolute UTC ms (gps_time column), NaN if unavailable
  qw: number         // quaternion body-to-earth NWU, scalar-first
  qx: number
  qy: number
  qz: number
  aoa: number        // deg, NaN if unavailable
  beta: number       // deg, NaN if unavailable
}

/** Parse a fused belly-sensor CSV. Skips comment lines and the units row. */
export function parseBellySensorCSV(text: string): { points: BellySensorPoint[]; gpsStartIndex: number } {
  const points: BellySensorPoint[] = []
  let idx: Record<string, number> | null = null
  let unitRowSkipped = false
  let gpsStartIndex = -1

  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const cols = line.split(',')

    if (!idx) {
      idx = {}
      cols.forEach((c, i) => { idx![c.trim()] = i })
      continue
    }
    if (!unitRowSkipped) { unitRowSkipped = true; continue }

    const get = (name: string): number => {
      const i = idx![name]
      return i === undefined || i >= cols.length ? NaN : parseFloat(cols[i])
    }
    const gpsTimeRaw = idx['gps_time'] !== undefined ? (cols[idx['gps_time']] ?? '').trim() : ''
    const gpsTimeMs = gpsTimeRaw ? new Date(gpsTimeRaw).getTime() : NaN
    if (gpsStartIndex < 0 && !isNaN(gpsTimeMs)) gpsStartIndex = points.length

    points.push({
      t: get('timestamp'),
      gpsTimeMs,
      qw: get('qw'), qx: get('qx'), qy: get('qy'), qz: get('qz'),
      aoa: get('aoa'),
      beta: get('beta'),
    })
  }

  if (points.length > 0) {
    const t0 = points[0].t
    if (t0 !== 0) for (const p of points) p.t -= t0
  }
  return { points, gpsStartIndex }
}

/** Index of the last point with t <= target, or -1 if before the first point. */
function floorIndex(points: BellySensorPoint[], t: number): number {
  if (points.length === 0 || t < points[0].t) return -1
  let lo = 0, hi = points.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (points[mid].t <= t) lo = mid
    else hi = mid - 1
  }
  return lo
}

/** Interpolate angles in degrees across the ±180° wrap; NaN if either end is NaN. */
function lerpAngleDeg(a: number, b: number, f: number): number {
  if (isNaN(a) || isNaN(b)) return NaN
  let d = b - a
  d -= 360 * Math.round(d / 360)
  const r = a + d * f
  return r > 180 ? r - 360 : r < -180 ? r + 360 : r
}

export interface BellySample {
  qw: number; qx: number; qy: number; qz: number
  aoa: number
  beta: number
}

/** Interpolated belly sample at sensor time t, or null outside the data range. */
export function sampleBellySensor(points: BellySensorPoint[], t: number): BellySample | null {
  const i = floorIndex(points, t)
  if (i < 0) return null
  const a = points[i]
  const b = points[Math.min(i + 1, points.length - 1)]
  if (i >= points.length - 1 && t > a.t + 1) return null
  const dt = b.t - a.t
  const f = dt > 0 ? Math.min(1, (t - a.t) / dt) : 0

  // Hemisphere-corrected nlerp
  const dot = a.qw * b.qw + a.qx * b.qx + a.qy * b.qy + a.qz * b.qz
  const s = dot < 0 ? -1 : 1
  let qw = a.qw + (s * b.qw - a.qw) * f
  let qx = a.qx + (s * b.qx - a.qx) * f
  let qy = a.qy + (s * b.qy - a.qy) * f
  let qz = a.qz + (s * b.qz - a.qz) * f
  const n = Math.hypot(qw, qx, qy, qz)
  if (n > 0) { qw /= n; qx /= n; qy /= n; qz /= n }

  const beta = (isNaN(a.beta) || isNaN(b.beta)) ? NaN : a.beta + (b.beta - a.beta) * f
  return { qw, qx, qy, qz, aoa: lerpAngleDeg(a.aoa, b.aoa, f), beta }
}

const RAD = 180 / Math.PI

const DIAGNOSTIC_COLUMNS = [
  't_s', 'utc_time', 'sensor_t_s', 'flight_mode',
  'airspeed_ms', 'ground_speed_ms', 'vel_n_ms', 'vel_e_ms', 'vel_d_ms', 'hmsl_m', 'rho', 'qbar_pa',
  'sustained_x_ms', 'sustained_y_ms', 'sustained_mag', 'kl', 'kd',
  'cl', 'cd', 'cl_over_cd',
  'aero_aoa_deg', 'aoa_residual', 'solved_alpha_deg', 'solved_converged',
  'gamma_deg', 'theta_deg', 'roll_deg', 'psi_deg',
  'belly_aoa_deg', 'belly_beta_deg', 'belly_qw', 'belly_qx', 'belly_qy', 'belly_qz',
]

/** Number → CSV cell; blank for non-finite so Excel skips it in scatter plots. */
function cell(v: number | undefined, digits = 5): string {
  return v === undefined || !isFinite(v) ? '' : String(+v.toFixed(digits))
}

/**
 * Build a diagnostic CSV of GPS-derived aerodynamics joined with belly sensor
 * aoa/beta/quaternion. One row per GPS pipeline point; belly values are
 * interpolated at sensorT = gpsT + offset (same convention as the head sensor
 * time offset) and left blank when outside the sensor data or when aoa/beta are NaN.
 */
export function buildBellyDiagnosticCSV(
  result: PipelineResult,
  belly: BellySensorPoint[],
  offset: number,
): string {
  const lines = [DIAGNOSTIC_COLUMNS.join(',')]
  for (const pt of result.points) {
    const p = pt.processed
    const a = pt.aero
    const sensorT = p.t + offset
    const s = sampleBellySensor(belly, sensorT)
    const sc = pt.solvedControls
    const utc = result.startEpochMs ? new Date(result.startEpochMs + p.t * 1000).toISOString() : ''

    lines.push([
      cell(p.t, 3), utc, cell(sensorT, 3), pt.flightMode?.modeString ?? '',
      cell(p.airspeed, 3), cell(p.groundSpeed, 3), cell(p.velN, 3), cell(p.velE, 3), cell(p.velD, 3),
      cell(p.hMSL, 2), cell(p.rho, 5), cell(p.qbar, 2),
      cell(a.sustainedX, 4), cell(a.sustainedY, 4), cell(a.sustainedMag, 4), cell(a.kl, 6), cell(a.kd, 6),
      cell(a.cl, 5), cell(a.cd, 5), a.cd ? cell(a.cl / a.cd, 4) : '',
      cell(a.aoa * RAD, 3), cell(a.aoaResidual, 5),
      sc?.alpha !== undefined ? cell(sc.alpha * RAD, 3) : '', sc ? (sc.converged ? '1' : '0') : '',
      cell(a.gamma * RAD, 3), cell(a.theta * RAD, 3), cell(a.roll * RAD, 3), cell(a.psi * RAD, 3),
      s ? cell(s.aoa, 3) : '', s ? cell(s.beta, 3) : '',
      s ? cell(s.qw, 6) : '', s ? cell(s.qx, 6) : '', s ? cell(s.qy, 6) : '', s ? cell(s.qz, 6) : '',
    ].join(','))
  }
  return lines.join('\n') + '\n'
}
