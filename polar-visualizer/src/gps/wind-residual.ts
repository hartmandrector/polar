/**
 * wind-residual.ts — Mode-aware polar residual for wind estimation (docs/WIND-ESTIMATOR.md §6.1, phase W2).
 *
 * For a candidate wind w ("from" convention, air = ground + w, +wD = rising air):
 *   air velocity + measured acceleration → kl, kd (calculateWingsuitParameters)
 *   → sustained speeds scaled to RHO_REF (vxs·√(ρ/ρ_ref))
 *   → distance [m/s] to the nearest point of the mode's clean polar family,
 *     looked up in a precomputed distance table (bilinear).
 * Cost = weighted mean of min(d², cap²), so outliers don't dominate.
 *
 * Only translational data is used (velocity, acceleration, polar). Roll never
 * enters, so the residual works before the wind is known. Dirty flying is not
 * modelled: the wind fit comes first and may absorb a little of it (decided
 * 2026-12-09); the dirty/control fit then runs on wind-corrected data.
 */

import { calculateWingsuitParameters, calculateSustainedSpeeds } from './wse.ts'
import { FlightMode } from './flight-computer.ts'
import type { GPSPipelinePoint } from './types.ts'
import { a5segmentsContinuous, ibexulContinuous } from '../polar/polar-data.ts'
import { defaultControls } from '../polar/aero-segment.ts'
import type { ContinuousPolar, SegmentControls } from '../polar/continuous-polar.ts'
import { sweepSegments } from '../ui/chart-data.ts'

export const RHO_REF = 1.0
/** Residual cap [m/s] */
export const RESIDUAL_CAP = 6

export type WindVec = [number, number, number]

// ─── Polar distance tables ──────────────────────────────────────────────────

export interface PolarTable {
  name: string
  x0: number; y0: number; res: number; nx: number; ny: number
  /** Distance [m/s] from each grid cell (vxs, vys) to the nearest polar curve */
  d: Float32Array
  /** The polar family in sustained speeds at RHO_REF */
  curves: { x: number; y: number }[][]
}

/** Sustained-speed curves (at RHO_REF) of a polar for each control variant, α swept over [aMin, aMax]° */
export function polarCurves(polar: ContinuousPolar, variants: Partial<SegmentControls>[], aMin: number, aMax: number): { x: number; y: number }[][] {
  const segs = polar.aeroSegments ?? []
  const mRef = polar.referenceLength ?? 1.875
  return variants.map(v => sweepSegments(segs, polar, mRef, { ...defaultControls(), ...v }, {
    minAlpha: aMin, maxAlpha: aMax, step: 0.5, rho: RHO_REF, airspeed: 40,
  }).map(p => ({ x: p.vxs, y: p.vys })))
}

function segDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay
  const l2 = dx * dx + dy * dy
  let t = l2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0
  t = Math.max(0, Math.min(1, t))
  const qx = ax + t * dx - px, qy = ay + t * dy - py
  return Math.sqrt(qx * qx + qy * qy)
}

/** Distance table over vxs ∈ [x0, x1], vys ∈ [y0, y1] at `res` m/s */
export function buildPolarTable(name: string, curves: { x: number; y: number }[][], x0: number, x1: number, y0: number, y1: number, res: number): PolarTable {
  const nx = Math.round((x1 - x0) / res) + 1, ny = Math.round((y1 - y0) / res) + 1
  const d = new Float32Array(nx * ny)
  for (let j = 0; j < ny; j++) {
    const py = y0 + j * res
    for (let i = 0; i < nx; i++) {
      const px = x0 + i * res
      let best = Infinity
      for (const c of curves) for (let k = 0; k + 1 < c.length; k++) {
        const s = segDist(px, py, c[k].x, c[k].y, c[k + 1].x, c[k + 1].y)
        if (s < best) best = s
      }
      d[j * nx + i] = best
    }
  }
  return { name, x0, y0, res, nx, ny, d, curves }
}

/** Distance [m/s] from (vxs, vys) to the table's polar; outside the table, plus the distance to its edge */
export function tableDistance(f: PolarTable, x: number, y: number): number {
  const fx = (x - f.x0) / f.res, fy = (y - f.y0) / f.res
  const cx = Math.max(0, Math.min(f.nx - 1.001, fx)), cy = Math.max(0, Math.min(f.ny - 1.001, fy))
  const i = Math.floor(cx), j = Math.floor(cy), u = cx - i, v = cy - j
  const k = j * f.nx + i
  const d = (1 - u) * (1 - v) * f.d[k] + u * (1 - v) * f.d[k + 1] + (1 - u) * v * f.d[k + f.nx] + u * v * f.d[k + f.nx + 1]
  const ex = (fx - cx) * f.res, ey = (fy - cy) * f.res
  return d + Math.sqrt(ex * ex + ey * ey)
}

export interface WindPolarTables { wingsuit: PolarTable; canopy: PolarTable }

let cachedTables: WindPolarTables | null = null

/**
 * Clean polar families per mode (built once, ~1 s):
 *  - wingsuit: Aura 5 7-segment, pitch throttle −1…+1, α 1–40°
 *  - canopy: Ibex UL, symmetric brakes 0–1 and front risers 0.5/1, α 0–25°
 */
export function windPolarTables(): WindPolarTables {
  if (cachedTables) return cachedTables
  const ws = polarCurves(a5segmentsContinuous, [-1, -0.5, 0, 0.5, 1].map(p => ({ pitchThrottle: p })), 1, 40)
  const cpVariants: Partial<SegmentControls>[] = []
  for (const b of [0, 0.25, 0.5, 0.75, 1]) cpVariants.push({ brakeLeft: b, brakeRight: b })
  for (const r of [0.5, 1]) cpVariants.push({ frontRiserLeft: r, frontRiserRight: r })
  // asymmetric (turning) inputs; one side suffices, the sustained speeds are mirror-symmetric
  for (const b of [0.25, 0.5, 0.75, 1]) cpVariants.push({ brakeLeft: b, brakeRight: 0 })
  for (const r of [0.5, 1]) cpVariants.push({ frontRiserLeft: r, frontRiserRight: 0 })
  const cp = polarCurves(ibexulContinuous, cpVariants, 0, 25)
  cachedTables = {
    wingsuit: buildPolarTable('wingsuit', ws, 0, 80, -20, 60, 0.2),
    canopy: buildPolarTable('canopy', cp, 0, 30, -10, 30, 0.05),
  }
  return cachedTables
}

// ─── Samples ────────────────────────────────────────────────────────────────

export type WindMode = 'wingsuit' | 'canopy' | 'freefall'

export interface WindSample {
  t: number
  /** Ground velocity and inertial acceleration, NED */
  vN: number; vE: number; vD: number
  aN: number; aE: number; aD: number
  /** √(ρ/ρ_ref): scales sustained speeds to the table density */
  rhoScale: number
  mode: WindMode
  /** Residual weight (0 = excluded) */
  weight: number
}

export interface WindSampleOptions {
  /** Line stretch [s]; samples in [lineStretch − deployLead, lineStretch + canopySettle] are excluded */
  lineStretchTime?: number | null
  /** Wingsuit samples end this long before line stretch [s] (PC toss, bridle, bag) */
  deployLead?: number
  /** Canopy samples start this long after line stretch [s] (inflation, swing) */
  canopySettle?: number
  /** Minimum ground speed for wingsuit samples [m/s] */
  minWingsuitSpeed?: number
  /** Minimum ground speed for freefall samples [m/s] */
  minFreefallSpeed?: number
  /** Freefall/exit weight (scored on the wingsuit polar) */
  freefallWeight?: number
}

const SAMPLE_DEFAULTS: Required<Omit<WindSampleOptions, 'lineStretchTime'>> = {
  deployLead: 3, canopySettle: 6, minWingsuitSpeed: 20, minFreefallSpeed: 10, freefallWeight: 0.2,
}

/**
 * Mode-tagged residual samples from pipeline points (§6.1 table).
 * Ground, plane, landing and the deployment window are excluded.
 * Uses ground velocity (vel*), never air*, so the result doesn't depend on the configured wind.
 */
export function windSamples(points: GPSPipelinePoint[], opts: WindSampleOptions = {}): WindSample[] {
  const o = { ...SAMPLE_DEFAULTS, ...opts }
  const ls = opts.lineStretchTime ?? Infinity
  const out: WindSample[] = []
  for (const p of points) {
    const q = p.processed
    const mode = p.flightMode?.mode
    const speed = Math.hypot(q.velN, q.velE, q.velD)
    let m: WindMode | null = null, weight = 0
    if (mode === FlightMode.WINGSUIT && q.t < ls - o.deployLead && speed > o.minWingsuitSpeed) { m = 'wingsuit'; weight = 1 }
    else if (mode === FlightMode.FREEFALL && q.t < ls - o.deployLead && speed > o.minFreefallSpeed) { m = 'freefall'; weight = o.freefallWeight }
    else if (mode === FlightMode.CANOPY && q.t > ls + o.canopySettle) { m = 'canopy'; weight = 1 }
    if (!m || !(q.rho > 0)) continue
    out.push({
      t: q.t, vN: q.velN, vE: q.velE, vD: q.velD, aN: q.accelN, aE: q.accelE, aD: q.accelD,
      rhoScale: Math.sqrt(q.rho / RHO_REF), mode: m, weight,
    })
  }
  return out
}

// ─── Residual & cost ────────────────────────────────────────────────────────

/** The sample's sustained speeds (at RHO_REF) under wind w */
export function sampleSustained(s: WindSample, wN: number, wE: number, wD: number): { x: number; y: number } {
  const [kl, kd] = calculateWingsuitParameters(s.vN + wN, s.vE + wE, s.vD + wD, s.aN, s.aE, s.aD, 0, 0, 0)
  const ss = calculateSustainedSpeeds(kl, kd)
  return { x: ss.vxs * s.rhoScale, y: ss.vys * s.rhoScale }
}

export function tableFor(tables: WindPolarTables, mode: WindMode): PolarTable {
  return mode === 'canopy' ? tables.canopy : tables.wingsuit
}

/**
 * 'sustained': distance to the polar in sustained-speed space [m/s].
 * 'acceleration': the same miss expressed as the acceleration error it causes,
 *   g·v²·|Δk| ≈ (g/|vs|)·(v/|vs|)²·d, rescaled by a typical sustained speed so steady
 *   flight keeps weight ≈ 1. Slow samples (exit) count less, fast/high-g ones more,
 *   matching GNSS acceleration noise. With the solved roll, the 3-axis acceleration
 *   error lies entirely in the lift/drag plane, so this is the full acceleration check.
 */
export type ResidualMetric = 'sustained' | 'acceleration'

/** Typical sustained speed [m/s] per table, the acceleration metric's unit scale */
const ACCEL_REF_SPEED = { wingsuit: 40, canopy: 11 }
const ACCEL_WEIGHT_MAX = 4

/** Residual [m/s] of a sample from its mode's polar under wind w */
export function sampleResidual(
  tables: WindPolarTables, s: WindSample, wN: number, wE: number, wD: number,
  metric: ResidualMetric = 'acceleration',
): number {
  const p = sampleSustained(s, wN, wE, wD)
  const d = tableDistance(tableFor(tables, s.mode), p.x, p.y)
  if (metric === 'sustained') return d
  const vs = Math.hypot(p.x, p.y)
  if (!(vs > 1e-3)) return d
  // v/|vs| at the sample's density (table vs are scaled by rhoScale)
  const ratio = Math.hypot(s.vN + wN, s.vE + wE, s.vD + wD) * s.rhoScale / vs
  const ref = s.mode === 'canopy' ? ACCEL_REF_SPEED.canopy : ACCEL_REF_SPEED.wingsuit
  return d * Math.min(ratio * ratio * ref / vs, ACCEL_WEIGHT_MAX)
}

/** Weighted mean of capped squared residuals [m²/s²] for a wind (constant, or per sample via a function) */
export function windCost(
  tables: WindPolarTables, samples: WindSample[],
  wind: WindVec | ((s: WindSample, i: number) => WindVec), cap = RESIDUAL_CAP,
  metric: ResidualMetric = 'acceleration',
): number {
  let sum = 0, wsum = 0
  const at = typeof wind === 'function' ? wind : () => wind
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]
    if (!(s.weight > 0)) continue
    const [wN, wE, wD] = at(s, i)
    const d = sampleResidual(tables, s, wN, wE, wD, metric)
    sum += s.weight * Math.min(d * d, cap * cap)
    wsum += s.weight
  }
  return wsum > 0 ? sum / wsum : NaN
}

// ─── Constant-wind fit ──────────────────────────────────────────────────────

export interface ConstantWindFit {
  wN: number; wE: number; wD: number
  /** Cost at the fit and at zero wind [m²/s²] */
  cost: number; cost0: number
}

export interface ConstantWindFitOptions {
  /** Fix the vertical wind instead of fitting it (0 = horizontal-only solution) */
  wD?: number
  /** Horizontal search range ±[m/s] */
  range?: number
  /** Vertical search range [m/s] (+ = rising air) */
  vMin?: number; vMax?: number
  metric?: ResidualMetric
}

/**
 * Best constant wind for a set of samples: coarse grid (1 m/s), then a 0.25 m/s
 * refinement around the coarse minimum. Vertical wind is fitted unless `wD` pins it.
 */
export function fitConstantWind(tables: WindPolarTables, samples: WindSample[], opts: ConstantWindFitOptions = {}): ConstantWindFit {
  const range = opts.range ?? 15
  const fixedD = opts.wD
  const vLevels: number[] = []
  if (fixedD != null) vLevels.push(fixedD)
  else for (let v = opts.vMin ?? -4; v <= (opts.vMax ?? 12) + 1e-9; v += 1) vLevels.push(v)

  let best = { wN: 0, wE: 0, wD: vLevels[0], c: Infinity }
  for (const v of vLevels) for (let i = -range; i <= range; i++) for (let k = -range; k <= range; k++) {
    const c = windCost(tables, samples, [i, k, v], RESIDUAL_CAP, opts.metric)
    if (c < best.c) best = { wN: i, wE: k, wD: v, c }
  }
  const b0 = best
  const dvs = fixedD != null ? [0] : [-0.75, -0.5, -0.25, 0, 0.25, 0.5, 0.75]
  for (const dv of dvs) for (let i = -4; i <= 4; i++) for (let k = -4; k <= 4; k++) {
    const wN = b0.wN + i * 0.25, wE = b0.wE + k * 0.25, wD = b0.wD + dv
    const c = windCost(tables, samples, [wN, wE, wD], RESIDUAL_CAP, opts.metric)
    if (c < best.c) best = { wN, wE, wD, c }
  }
  return { wN: best.wN, wE: best.wE, wD: best.wD, cost: best.c, cost0: windCost(tables, samples, [0, 0, 0], RESIDUAL_CAP, opts.metric) }
}
