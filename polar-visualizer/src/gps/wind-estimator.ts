/**
 * wind-estimator.ts — Stage A continuous wind estimate (docs/WIND-ESTIMATOR.md §6.2, phase W3).
 *
 *  1. Mode-tagged samples (wind-residual.ts) are split into sections: flight
 *     (exit + wingsuit) and canopy, broken at mode changes and data gaps.
 *  2. Each section gets a robust constant fit (grid search) as anchor.
 *  3. Sliding windows: Nelder–Mead from the anchor minimises the window's polar
 *     cost plus a small magnitude prior. The cost curvature (finite-difference
 *     Hessian) gives each window estimate a covariance: windows without turning
 *     are poorly determined in some horizontal direction and get a large variance.
 *  4. A random-walk Kalman filter + RTS smoother (per axis, forward-backward)
 *     merges the window estimates, so weak windows lean on their neighbours.
 *  5. Robustness: a section whose estimate doesn't clearly beat zero wind, or
 *     whose wind is implausible, falls back (constant fit, else zero) with a warning.
 *
 * Only translational data is used; roll never enters. Vertical wind is free
 * unless `horizontalOnly`.
 */

import {
  fitConstantWind, windCost, windPolarTables,
  type WindPolarTables, type WindSample, type WindVec,
} from './wind-residual.ts'
import type { WindContinuous } from './wind-model.ts'

export interface WindEstimatorOptions {
  /** Window length [s] */
  window: number
  /** Window step [s] */
  step: number
  /** Magnitude prior λ in cost + λ|w|² [m²/s² per (m/s)²] (windSpeedWeight) */
  windSpeedWeight: number
  /** Random-walk process noise [(m/s)²/s]: larger follows faster changes (smoothness) */
  processNoise: number
  /** Pin wD = 0 */
  horizontalOnly: boolean
  /** Section cost must be below this fraction of zero-wind cost to be kept */
  minImprovement: number
  /** Implausible: |horizontal| > maxSpeed or |wD| > maxVertical for longer than implausibleFor [s] */
  maxSpeed: number
  maxVertical: number
  implausibleFor: number
}

export const DEFAULT_WIND_ESTIMATOR_OPTIONS: WindEstimatorOptions = {
  window: 4, step: 0.5, windSpeedWeight: 0.002, processNoise: 0.1, horizontalOnly: false,
  minImprovement: 0.8, maxSpeed: 25, maxVertical: 6, implausibleFor: 2,
}

export interface WindSectionReport {
  family: 'flight' | 'canopy'
  t0: number; t1: number; n: number
  /** rms residual [m/s] with the estimate, the constant fit, and zero wind */
  rms: number; rmsConstant: number; rmsZero: number
  constant: WindVec
  /** Which wind the section ended up with */
  used: 'continuous' | 'constant' | 'zero'
  warning?: string
}

export interface WindEstimate {
  field: WindContinuous
  sections: WindSectionReport[]
  warnings: string[]
}

// ─── Sections ───────────────────────────────────────────────────────────────

const familyOf = (s: WindSample): 'flight' | 'canopy' => s.mode === 'canopy' ? 'canopy' : 'flight'

function splitSections(samples: WindSample[], maxGap = 2): WindSample[][] {
  const out: WindSample[][] = []
  let cur: WindSample[] = []
  for (const s of samples) {
    const prev = cur[cur.length - 1]
    if (prev && (familyOf(prev) !== familyOf(s) || s.t - prev.t > maxGap)) { out.push(cur); cur = [] }
    cur.push(s)
  }
  if (cur.length) out.push(cur)
  return out
}

// ─── Window fit ─────────────────────────────────────────────────────────────

/** Nelder–Mead over the free axes (2 or 3), from x0 with initial simplex size `size` */
function nelderMead(f: (x: number[]) => number, x0: number[], size: number, iters: number): { x: number[]; fx: number } {
  const n = x0.length
  let simplex = [x0, ...x0.map((_, i) => x0.map((v, k) => v + (k === i ? size : 0)))]
  let fs = simplex.map(f)
  for (let it = 0; it < iters; it++) {
    const order = fs.map((v, i) => i).sort((a, b) => fs[a] - fs[b])
    simplex = order.map(i => simplex[i]); fs = order.map(i => fs[i])
    if (fs[n] - fs[0] < 1e-6 && Math.abs(simplex[n][0] - simplex[0][0]) < 1e-3) break
    const c = x0.map((_, k) => simplex.slice(0, n).reduce((a, p) => a + p[k], 0) / n)
    const lerp = (t: number) => c.map((v, k) => v + t * (simplex[n][k] - v))
    const xr = lerp(-1), fr = f(xr)
    if (fr < fs[0]) {
      const xe = lerp(-2), fe = f(xe)
      if (fe < fr) { simplex[n] = xe; fs[n] = fe } else { simplex[n] = xr; fs[n] = fr }
    } else if (fr < fs[n - 1]) {
      simplex[n] = xr; fs[n] = fr
    } else {
      const xc = fr < fs[n] ? lerp(-0.5) : lerp(0.5), fc = f(xc)
      if (fc < Math.min(fr, fs[n])) { simplex[n] = xc; fs[n] = fc }
      else for (let i = 1; i <= n; i++) {
        simplex[i] = simplex[i].map((v, k) => simplex[0][k] + 0.5 * (v - simplex[0][k]))
        fs[i] = f(simplex[i])
      }
    }
  }
  const b = fs.indexOf(Math.min(...fs))
  return { x: simplex[b], fx: fs[b] }
}

/** Symmetric 3×3 inverse (row-major); null if singular */
function inv3(m: number[]): number[] | null {
  const [a, b, c, d, e, f, g, h, i] = m
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g
  const det = a * A + b * B + c * C
  if (!(Math.abs(det) > 1e-12)) return null
  return [A, -(b * i - c * h), b * f - c * e, B, a * i - c * g, -(a * f - c * d), C, -(a * h - b * g), a * e - b * d].map(v => v / det)
}

interface WindowEstimate { t: number; w: WindVec; var: WindVec; conf: number }

/** Independent samples per second: smoothed GNSS velocity/acceleration is strongly autocorrelated */
const EFFECTIVE_HZ = 2
/** The section's constant (anchor) fit uses at most this many samples */
const ANCHOR_MAX_SAMPLES = 300

/**
 * Window estimate and per-axis variance. Variance ≈ 2·cost/(n·H) from the Gauss–Newton
 * view of the mean-square cost, with a floor so near-perfect fits don't claim zero variance.
 */
function fitWindow(tables: WindPolarTables, win: WindSample[], anchor: WindVec, o: WindEstimatorOptions, t: number): WindowEstimate {
  const J = (w: WindVec) => windCost(tables, win, w) + o.windSpeedWeight * (w[0] * w[0] + w[1] * w[1] + w[2] * w[2])
  const toW = (x: number[]): WindVec => o.horizontalOnly ? [x[0], x[1], 0] : [x[0], x[1], x[2]]
  const x0 = o.horizontalOnly ? [anchor[0], anchor[1]] : [...anchor]
  const nm = nelderMead(x => J(toW(x)), x0, 1, 120)
  const w = toW(nm.x)
  // central-difference Hessian (h = 0.5 m/s)
  const h = 0.5, H = new Array(9).fill(0)
  const f0 = nm.fx
  const at = (dx: number[]) => J([w[0] + dx[0], w[1] + dx[1], w[2] + dx[2]])
  for (let i = 0; i < 3; i++) {
    const e = [0, 0, 0]; e[i] = h
    const ep = at(e), em = at(e.map(v => -v))
    H[i * 4] = (ep - 2 * f0 + em) / (h * h)
    for (let k = i + 1; k < 3; k++) {
      const a = [0, 0, 0], b = [0, 0, 0]
      a[i] = h; a[k] = h; b[i] = h; b[k] = -h
      const hik = (at(a) - at(b) - at(b.map(v => -v)) + at(a.map(v => -v))) / (4 * h * h)
      H[i * 3 + k] = H[k * 3 + i] = hik
    }
  }
  for (let i = 0; i < 3; i++) H[i * 4] = Math.max(H[i * 4], 1e-3)
  const nEff = Math.max(1, Math.min(win.reduce((a, s) => a + s.weight, 0), EFFECTIVE_HZ * (win[win.length - 1].t - win[0].t)))
  const scale = 2 * Math.max(f0, 0.05) / nEff
  const Hi = inv3(H)
  const big = 100
  const v: WindVec = Hi
    ? [Math.min(big, Math.max(1e-3, scale * Hi[0])), Math.min(big, Math.max(1e-3, scale * Hi[4])), Math.min(big, Math.max(1e-3, scale * Hi[8]))]
    : [big, big, big]
  if (o.horizontalOnly) v[2] = 1e-6
  // confidence: horizontal 1σ of 0 m/s → 1, ≥ 3 m/s → 0
  const conf = Math.max(0, Math.min(1, 1 - Math.sqrt(Math.max(v[0], v[1])) / 3))
  return { t, w, var: v, conf }
}

// ─── Smoother ───────────────────────────────────────────────────────────────

/** Random-walk Kalman filter + RTS smoother on one axis */
function rtsSmooth(ts: number[], z: number[], r: number[], x0: number, p0: number, q: number): number[] {
  const n = ts.length
  const xf = new Array<number>(n), pf = new Array<number>(n), pp = new Array<number>(n)
  let x = x0, p = p0
  for (let i = 0; i < n; i++) {
    const dt = i > 0 ? ts[i] - ts[i - 1] : 0
    p += q * dt
    pp[i] = p
    const k = p / (p + r[i])
    x += k * (z[i] - x)
    p *= 1 - k
    xf[i] = x; pf[i] = p
  }
  const xs = xf.slice()
  for (let i = n - 2; i >= 0; i--) {
    const c = pf[i] / pp[i + 1]
    xs[i] = xf[i] + c * (xs[i + 1] - xf[i])
  }
  return xs
}

// ─── Main ───────────────────────────────────────────────────────────────────

/**
 * Continuous wind estimate from mode-tagged samples. The field is in pipeline
 * seconds (linear between estimates, held at the ends); `epochMs` anchors it.
 */
export function estimateWind(samples: WindSample[], opts: Partial<WindEstimatorOptions> = {}, epochMs?: number, tables = windPolarTables()): WindEstimate {
  const o = { ...DEFAULT_WIND_ESTIMATOR_OPTIONS, ...opts }
  const T: number[] = [], N: number[] = [], E: number[] = [], D: number[] = [], C: number[] = []
  const sections: WindSectionReport[] = []
  const warnings: string[] = []

  for (const sec of splitSections(samples.filter(s => s.weight > 0))) {
    const family = familyOf(sec[0])
    const t0 = sec[0].t, t1 = sec[sec.length - 1].t
    if (sec.length < 10 || t1 - t0 < 1) continue
    const stride = Math.ceil(sec.length / ANCHOR_MAX_SAMPLES)
    const cfFit = fitConstantWind(tables, sec.filter((_, i) => i % stride === 0), o.horizontalOnly ? { wD: 0 } : {})
    const anchor: WindVec = [cfFit.wN, cfFit.wE, cfFit.wD]
    const cf = { ...cfFit, cost: windCost(tables, sec, anchor), cost0: windCost(tables, sec, [0, 0, 0]) }

    // window estimates
    const ests: WindowEstimate[] = []
    const half = o.window / 2
    let lo = 0, hi = 0
    for (let tc = t0; tc <= t1 + 1e-9; tc += o.step) {
      while (lo < sec.length && sec[lo].t < tc - half) lo++
      while (hi < sec.length && sec[hi].t <= tc + half) hi++
      const win = sec.slice(lo, hi)
      if (win.length < 5) continue
      ests.push(fitWindow(tables, win, anchor, o, tc))
    }
    if (!ests.length) continue

    // smooth (anchored on the constant fit with a loose prior)
    const ts = ests.map(e => e.t)
    const sm = [0, 1, 2].map(ax => rtsSmooth(ts, ests.map(e => e.w[ax]), ests.map(e => e.var[ax]), anchor[ax], 25, ax === 2 && o.horizontalOnly ? 0 : o.processNoise))
    const at = (t: number): WindVec => {
      if (t <= ts[0]) return [sm[0][0], sm[1][0], sm[2][0]]
      const n = ts.length
      if (t >= ts[n - 1]) return [sm[0][n - 1], sm[1][n - 1], sm[2][n - 1]]
      let k = Math.min(n - 1, Math.max(1, Math.ceil((t - ts[0]) / o.step)))
      while (k < n - 1 && ts[k] < t) k++
      while (k > 1 && ts[k - 1] > t) k--
      const u = (t - ts[k - 1]) / (ts[k] - ts[k - 1])
      return [0, 1, 2].map(ax => sm[ax][k - 1] + u * (sm[ax][k] - sm[ax][k - 1])) as WindVec
    }

    const cost = windCost(tables, sec, s => at(s.t))
    const rep: WindSectionReport = {
      family, t0, t1, n: sec.length,
      rms: Math.sqrt(cost), rmsConstant: Math.sqrt(cf.cost), rmsZero: Math.sqrt(cf.cost0),
      constant: anchor, used: 'continuous',
    }

    // robustness: implausible sustained wind, or no clear gain over zero wind
    let bad = 0, worst = 0
    for (let i = 0; i < ts.length; i++) {
      const hs = Math.hypot(sm[0][i], sm[1][i]), vs = Math.abs(sm[2][i])
      if (hs > o.maxSpeed || vs > o.maxVertical) { bad += o.step; worst = Math.max(worst, bad) } else bad = 0
    }
    const plausibleConst = Math.hypot(anchor[0], anchor[1]) <= o.maxSpeed && Math.abs(anchor[2]) <= o.maxVertical
    if (worst > o.implausibleFor) {
      rep.used = plausibleConst && cf.cost < o.minImprovement * cf.cost0 ? 'constant' : 'zero'
      rep.warning = `implausible wind for ${worst.toFixed(1)} s → ${rep.used}`
    } else if (!(cost < o.minImprovement * cf.cost0)) {
      rep.used = 'zero'
      rep.warning = `no clear gain over zero wind (rms ${rep.rms.toFixed(2)} vs ${rep.rmsZero.toFixed(2)} m/s) → zero`
    } else if (cf.cost < cost * 0.9) {
      rep.used = 'constant'
      rep.warning = `constant fit beats the continuous estimate (rms ${rep.rmsConstant.toFixed(2)} vs ${rep.rms.toFixed(2)} m/s) → constant`
    }
    if (rep.warning) warnings.push(`${family} ${t0.toFixed(0)}–${t1.toFixed(0)} s: ${rep.warning}`)
    sections.push(rep)

    for (let i = 0; i < ts.length; i++) {
      T.push(ts[i])
      const w: WindVec = rep.used === 'continuous' ? [sm[0][i], sm[1][i], sm[2][i]] : rep.used === 'constant' ? anchor : [0, 0, 0]
      N.push(w[0]); E.push(w[1]); D.push(w[2])
      C.push(rep.used === 'continuous' ? ests[i].conf : 0)
    }
  }

  const field: WindContinuous = {
    kind: 'continuous',
    t: Float64Array.from(T), wN: Float64Array.from(N), wE: Float64Array.from(E), wD: Float64Array.from(D),
    conf: Float64Array.from(C),
    ...(epochMs != null ? { epochMs } : {}),
  }
  return { field, sections, warnings }
}
