/**
 * wind-estimator.ts — Stage A continuous wind estimate (docs/WIND-ESTIMATOR.md §6.2, phase W3).
 *
 *  1. Mode-tagged samples (wind-residual.ts) are split into sections: flight
 *     (exit + wingsuit) and canopy, broken at mode changes and data gaps.
 *  2. Each section gets a robust constant fit (grid search) as anchor.
 *  3. Split time scales. In straight flight, lift and along-track wind shift the
 *     sustained speeds almost the same way, so a short window can't separate
 *     them. Horizontal wind is therefore fitted over long windows (turns resolve
 *     it) and smoothed heavily, while vertical wind (wall/ridge lift) is fitted
 *     per short slice and may change quickly. The two fits alternate a few times,
 *     each holding the other fixed.
 *  4. Each window/slice estimate gets a variance from the cost curvature, and a
 *     random-walk Kalman filter + RTS smoother (per axis) merges them, so weak
 *     estimates lean on their neighbours.
 *  5. Robustness: a section whose estimate doesn't clearly beat zero wind, or
 *     whose wind is implausible, falls back (constant fit, else zero) with a warning.
 *
 * Only translational data is used: the aerodynamic roll comes out of each
 * coefficient solve, so no attitude source is needed. The residual is the polar
 * miss, by default weighted into the acceleration error it causes
 * (`residual: 'acceleration'`, see wind-residual.ts). Vertical wind is free
 * unless `horizontalOnly`.
 */

import {
  fitConstantWind, windCost, windPolarTables, RESIDUAL_CAP,
  type ResidualMetric, type WindPolarTables, type WindSample, type WindVec,
} from './wind-residual.ts'
import type { WindContinuous } from './wind-model.ts'

export interface WindEstimatorOptions {
  /** Output grid step [s]; also the canopy window step */
  step: number
  /** Canopy: 3-D window length [s] */
  window: number
  /** Canopy: random-walk process noise [(m/s)²/s] of the window smoother */
  processNoise: number
  /** Flight: horizontal-wind window length [s] (sections shorter than this get one window) */
  horizontalWindow: number
  /** Flight: horizontal-wind window step [s] */
  horizontalStep: number
  /** Flight: horizontal random-walk process noise [(m/s)²/s] */
  horizontalProcessNoise: number
  /** Flight: vertical-wind slice length [s] */
  verticalSlice: number
  /** Flight: vertical random-walk process noise [(m/s)²/s] */
  verticalProcessNoise: number
  /** Flight: alternating horizontal/vertical passes */
  iterations: number
  /** Magnitude prior λ in cost + λ|w|² [m²/s² per (m/s)²] (windSpeedWeight) */
  windSpeedWeight: number
  /** Pin wD = 0 */
  horizontalOnly: boolean
  /** Section cost must be below this fraction of zero-wind cost to be kept */
  minImprovement: number
  /** Implausible: |horizontal| > maxSpeed or |wD| > maxVertical for longer than implausibleFor [s] */
  maxSpeed: number
  maxVertical: number
  implausibleFor: number
  /** Residual metric (wind-residual.ts): acceleration error, or plain sustained-speed distance */
  residual: ResidualMetric
}

export const DEFAULT_WIND_ESTIMATOR_OPTIONS: WindEstimatorOptions = {
  step: 0.5, window: 4, processNoise: 0.1,
  horizontalWindow: 10, horizontalStep: 5, horizontalProcessNoise: 0.1,
  verticalSlice: 1, verticalProcessNoise: 2, iterations: 3,
  windSpeedWeight: 0.002, horizontalOnly: false,
  minImprovement: 0.8, maxSpeed: 25, maxVertical: 12, implausibleFor: 2,
  residual: 'acceleration',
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

// ─── Optimisers ─────────────────────────────────────────────────────────────

/** Nelder–Mead from x0 with initial simplex size `size` */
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

/** 1-D minimum: coarse scan over [lo, hi], then golden section around the best cell */
function minimize1D(f: (x: number) => number, lo: number, hi: number, step: number): { x: number; fx: number } {
  let bx = lo, bf = Infinity
  for (let x = lo; x <= hi + 1e-9; x += step) { const v = f(x); if (v < bf) { bf = v; bx = x } }
  let a = bx - step, b = bx + step
  const g = (Math.sqrt(5) - 1) / 2
  let c = b - g * (b - a), d = a + g * (b - a), fc = f(c), fd = f(d)
  for (let i = 0; i < 20; i++) {
    if (fc < fd) { b = d; d = c; fd = fc; c = b - g * (b - a); fc = f(c) }
    else { a = c; c = d; fc = fd; d = a + g * (b - a); fd = f(d) }
  }
  const x = (a + b) / 2, fx = f(x)
  return fx < bf ? { x, fx } : { x: bx, fx: bf }
}

// ─── Estimates and variances ────────────────────────────────────────────────

/** Independent samples per second: smoothed GNSS velocity/acceleration is strongly autocorrelated */
const EFFECTIVE_HZ = 2
/** The section's constant (anchor) fit uses at most this many samples */
const ANCHOR_MAX_SAMPLES = 300
/** A horizontal window uses at most this many samples (strided) */
const WINDOW_MAX_SAMPLES = 150
/** Variance bounds [(m/s)²] */
const VAR_MIN = 1e-3, VAR_MAX = 100

function effectiveN(win: WindSample[]): number {
  return Math.max(1, Math.min(win.reduce((a, s) => a + s.weight, 0), EFFECTIVE_HZ * (win[win.length - 1].t - win[0].t)))
}

/** Variance ≈ 2·cost/(n·H) from the Gauss–Newton view of the mean-square cost, floored so near-perfect fits don't claim zero variance */
const varianceOf = (cost: number, nEff: number, curvature: number): number =>
  Math.min(VAR_MAX, Math.max(VAR_MIN, 2 * Math.max(cost, 0.05) / nEff / Math.max(curvature, 1e-3)))

interface Estimate { t: number; x: number[]; var: number[] }

/** Horizontal wind for a window, with the vertical wind per sample held at `wD` */
function fitHorizontal(tables: WindPolarTables, win: WindSample[], wD: (s: WindSample) => number, x0: number[], o: WindEstimatorOptions, t: number): Estimate {
  const stride = Math.ceil(win.length / WINDOW_MAX_SAMPLES)
  const sub = stride > 1 ? win.filter((_, i) => i % stride === 0) : win
  const J = (x: number[]) => windCost(tables, sub, s => [x[0], x[1], wD(s)], RESIDUAL_CAP, o.residual) + o.windSpeedWeight * (x[0] * x[0] + x[1] * x[1])
  const nm = nelderMead(J, x0, 1, 150)
  const [n, e] = nm.x, f0 = nm.fx, h = 0.5
  const Hnn = (J([n + h, e]) - 2 * f0 + J([n - h, e])) / (h * h)
  const Hee = (J([n, e + h]) - 2 * f0 + J([n, e - h])) / (h * h)
  const Hne = (J([n + h, e + h]) - J([n + h, e - h]) - J([n - h, e + h]) + J([n - h, e - h])) / (4 * h * h)
  const a = Math.max(Hnn, 1e-3), d = Math.max(Hee, 1e-3)
  const det = a * d - Hne * Hne
  const nEff = effectiveN(win)
  // marginal variances from the 2×2 inverse: weak directions (straight flight) stay uncertain
  const v = det > 1e-9 ? [varianceOf(f0, nEff, det / d), varianceOf(f0, nEff, det / a)] : [VAR_MAX, VAR_MAX]
  return { t, x: nm.x, var: v }
}

/** Vertical wind for a slice, with the horizontal wind per sample held at `hw` */
function fitVertical(tables: WindPolarTables, win: WindSample[], hw: (s: WindSample) => [number, number], o: WindEstimatorOptions, t: number): Estimate {
  const hws = win.map(hw)
  const J = (wD: number) => windCost(tables, win, (_, i) => [hws[i][0], hws[i][1], wD], RESIDUAL_CAP, o.residual) + o.windSpeedWeight * wD * wD
  const lo = -o.maxVertical / 2, hi = o.maxVertical + 2
  const m = minimize1D(J, lo, hi, 0.5)
  const h = 0.5
  const H = (J(m.x + h) - 2 * m.fx + J(m.x - h)) / (h * h)
  return { t, x: [m.x], var: [varianceOf(m.fx, effectiveN(win), H)] }
}

/** Canopy: 3-D window fit from the anchor; per-axis variances from the 3×3 cost Hessian */
function fitWindow3D(tables: WindPolarTables, win: WindSample[], anchor: WindVec, o: WindEstimatorOptions, t: number): Estimate {
  const J = (w: WindVec) => windCost(tables, win, w, RESIDUAL_CAP, o.residual) + o.windSpeedWeight * (w[0] * w[0] + w[1] * w[1] + w[2] * w[2])
  const toW = (x: number[]): WindVec => o.horizontalOnly ? [x[0], x[1], 0] : [x[0], x[1], x[2]]
  const x0 = o.horizontalOnly ? [anchor[0], anchor[1]] : [...anchor]
  const nm = nelderMead(x => J(toW(x)), x0, 1, 120)
  const w = toW(nm.x)
  const h = 0.5, H = new Array(9).fill(0)
  const f0 = nm.fx
  const at = (dx: number[]) => J([w[0] + dx[0], w[1] + dx[1], w[2] + dx[2]])
  for (let i = 0; i < 3; i++) {
    const e = [0, 0, 0]; e[i] = h
    H[i * 4] = (at(e) - 2 * f0 + at(e.map(v => -v))) / (h * h)
    for (let k = i + 1; k < 3; k++) {
      const a = [0, 0, 0], b = [0, 0, 0]
      a[i] = h; a[k] = h; b[i] = h; b[k] = -h
      H[i * 3 + k] = H[k * 3 + i] = (at(a) - at(b) - at(b.map(v => -v)) + at(a.map(v => -v))) / (4 * h * h)
    }
  }
  for (let i = 0; i < 3; i++) H[i * 4] = Math.max(H[i * 4], 1e-3)
  const nEff = effectiveN(win)
  const Hi = inv3(H)
  const v = Hi ? [0, 4, 8].map(k => varianceOf(f0, nEff, 1 / Math.max(Hi[k], 1e-9))) : [VAR_MAX, VAR_MAX, VAR_MAX]
  if (o.horizontalOnly) v[2] = 1e-6
  return { t, x: w, var: v }
}

/** Symmetric 3×3 inverse (row-major); null if singular */
function inv3(m: number[]): number[] | null {
  const [a, b, c, d, e, f, g, h, i] = m
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g
  const det = a * A + b * B + c * C
  if (!(Math.abs(det) > 1e-12)) return null
  return [A, -(b * i - c * h), b * f - c * e, B, a * i - c * g, -(a * f - c * d), C, -(a * h - b * g), a * e - b * d].map(v => v / det)
}

// ─── Smoother ───────────────────────────────────────────────────────────────

/** Random-walk Kalman filter + RTS smoother on one axis; returns smoothed values and variances */
function rtsSmooth(ts: number[], z: number[], r: number[], x0: number, p0: number, q: number): { x: number[]; p: number[] } {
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
  const xs = xf.slice(), ps = pf.slice()
  for (let i = n - 2; i >= 0; i--) {
    const c = pf[i] / pp[i + 1]
    xs[i] = xf[i] + c * (xs[i + 1] - xf[i])
    ps[i] = pf[i] + c * c * (ps[i + 1] - pp[i + 1])
  }
  return { x: xs, p: ps }
}

/** Piecewise-linear interpolation over sorted `ts`, held at the ends */
function interp(ts: number[], ys: number[], t: number): number {
  const n = ts.length
  if (n === 0) return 0
  if (t <= ts[0]) return ys[0]
  if (t >= ts[n - 1]) return ys[n - 1]
  let lo = 0, hi = n - 1
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (ts[m] <= t) lo = m; else hi = m }
  const u = (t - ts[lo]) / (ts[hi] - ts[lo])
  return ys[lo] + u * (ys[hi] - ys[lo])
}

/** Samples within [tc − half, tc + half] of a time-sorted section */
function windowAt(sec: WindSample[], tc: number, half: number): WindSample[] {
  let lo = 0, hi = sec.length
  while (lo < hi) { const m = (lo + hi) >> 1; if (sec[m].t < tc - half) lo = m + 1; else hi = m }
  let end = lo
  while (end < sec.length && sec[end].t <= tc + half) end++
  return sec.slice(lo, end)
}

// ─── Section fit ────────────────────────────────────────────────────────────

interface SectionField { ts: number[]; w: WindVec[]; conf: number[] }

/** Canopy: sliding 3-D windows merged by the smoother. Turns resolve the horizontal wind within seconds and it follows altitude shear. */
function fitSectionWindows(tables: WindPolarTables, sec: WindSample[], anchor: WindVec, o: WindEstimatorOptions): SectionField {
  const t0 = sec[0].t, t1 = sec[sec.length - 1].t
  const ests: Estimate[] = []
  for (let tc = t0; tc <= t1 + 1e-9; tc += o.step) {
    const win = windowAt(sec, tc, o.window / 2)
    if (win.length >= 5) ests.push(fitWindow3D(tables, win, anchor, o, tc))
  }
  if (!ests.length) return { ts: [], w: [], conf: [] }
  const ts = ests.map(e => e.t)
  const sm = [0, 1, 2].map(ax => rtsSmooth(ts, ests.map(e => e.x[ax]), ests.map(e => e.var[ax]), anchor[ax], 25, ax === 2 && o.horizontalOnly ? 0 : o.processNoise).x)
  return {
    ts,
    w: ts.map((_, i) => [sm[0][i], sm[1][i], sm[2][i]] as WindVec),
    // confidence: horizontal 1σ of 0 m/s → 1, ≥ 3 m/s → 0
    conf: ests.map(e => Math.max(0, Math.min(1, 1 - Math.sqrt(Math.max(e.var[0], e.var[1])) / 3))),
  }
}

/** Flight: slow horizontal wind (long windows) + fast vertical wind (short slices), fitted alternately */
function fitSectionSplit(tables: WindPolarTables, sec: WindSample[], anchor: WindVec, o: WindEstimatorOptions): SectionField {
  const t0 = sec[0].t, t1 = sec[sec.length - 1].t, dur = t1 - t0

  // vertical-slice and horizontal-window centres
  const vTs: number[] = []
  for (let tc = t0 + o.verticalSlice / 2; tc < t1 + 1e-9; tc += o.verticalSlice) vTs.push(tc)
  if (!vTs.length) vTs.push((t0 + t1) / 2)
  const hHalf = Math.max(o.horizontalWindow, 0) / 2
  const hTs: number[] = []
  if (dur <= o.horizontalWindow) hTs.push((t0 + t1) / 2)
  else for (let tc = t0 + hHalf; tc < t1 - hHalf + o.horizontalStep - 1e-9; tc += o.horizontalStep) {
    const c = Math.min(tc, t1 - hHalf)
    if (!hTs.length || c > hTs[hTs.length - 1] + 1e-6) hTs.push(c)
  }

  let hN = hTs.map(() => anchor[0]), hE = hTs.map(() => anchor[1])
  let hVar: number[][] = [hTs.map(() => VAR_MAX), hTs.map(() => VAR_MAX)]
  let vD = vTs.map(() => o.horizontalOnly ? 0 : anchor[2])
  let vVar: number[] = vTs.map(() => o.horizontalOnly ? VAR_MIN : VAR_MAX)
  const hAt = (s: WindSample): [number, number] => [interp(hTs, hN, s.t), interp(hTs, hE, s.t)]
  const vAt = (s: WindSample) => interp(vTs, vD, s.t)
  const vWins = vTs.map(tc => windowAt(sec, tc, o.verticalSlice / 2))
  const hWins = hTs.map(tc => hTs.length === 1 ? sec : windowAt(sec, tc, hHalf))

  for (let it = 0; it < Math.max(1, o.iterations); it++) {
    if (!o.horizontalOnly) {
      const ests = vTs.map((tc, i) => vWins[i].length >= 3
        ? fitVertical(tables, vWins[i], hAt, o, tc)
        : { t: tc, x: [vD[i]], var: [VAR_MAX] })
      const sm = rtsSmooth(vTs, ests.map(e => e.x[0]), ests.map(e => e.var[0]), anchor[2], 25, o.verticalProcessNoise)
      vD = sm.x; vVar = sm.p
    }
    const ests = hTs.map((tc, i) => fitHorizontal(tables, hWins[i], vAt, [hN[i], hE[i]], o, tc))
    const smN = rtsSmooth(hTs, ests.map(e => e.x[0]), ests.map(e => e.var[0]), anchor[0], 25, o.horizontalProcessNoise)
    const smE = rtsSmooth(hTs, ests.map(e => e.x[1]), ests.map(e => e.var[1]), anchor[1], 25, o.horizontalProcessNoise)
    hN = smN.x; hE = smE.x; hVar = [smN.p, smE.p]
  }

  const ts: number[] = [], w: WindVec[] = [], conf: number[] = []
  for (let t = t0; t <= t1 + 1e-9; t += o.step) {
    ts.push(t)
    w.push([interp(hTs, hN, t), interp(hTs, hE, t), o.horizontalOnly ? 0 : interp(vTs, vD, t)])
    // confidence: worst 1σ of 0 m/s → 1, ≥ 3 m/s → 0
    const sd = Math.sqrt(Math.max(interp(hTs, hVar[0], t), interp(hTs, hVar[1], t), o.horizontalOnly ? 0 : interp(vTs, vVar, t)))
    conf.push(Math.max(0, Math.min(1, 1 - sd / 3)))
  }
  return { ts, w, conf }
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
    const cfFit = fitConstantWind(tables, sec.filter((_, i) => i % stride === 0), { ...(o.horizontalOnly ? { wD: 0 } : {}), metric: o.residual })
    const anchor: WindVec = [cfFit.wN, cfFit.wE, cfFit.wD]
    const cf = { ...cfFit, cost: windCost(tables, sec, anchor, RESIDUAL_CAP, o.residual), cost0: windCost(tables, sec, [0, 0, 0], RESIDUAL_CAP, o.residual) }

    const { ts, w: ws, conf } = (family === 'canopy' ? fitSectionWindows : fitSectionSplit)(tables, sec, anchor, o)
    if (!ts.length) continue
    const axes = [0, 1, 2].map(ax => ws.map(w => w[ax]))
    const at = (t: number): WindVec => [interp(ts, axes[0], t), interp(ts, axes[1], t), interp(ts, axes[2], t)]
    const cost = windCost(tables, sec, s => at(s.t), RESIDUAL_CAP, o.residual)
    const rep: WindSectionReport = {
      family, t0, t1, n: sec.length,
      rms: Math.sqrt(cost), rmsConstant: Math.sqrt(cf.cost), rmsZero: Math.sqrt(cf.cost0),
      constant: anchor, used: 'continuous',
    }

    // robustness: implausible sustained wind, or no clear gain over zero wind
    let bad = 0, worst = 0
    for (const w of ws) {
      if (Math.hypot(w[0], w[1]) > o.maxSpeed || Math.abs(w[2]) > o.maxVertical) { bad += o.step; worst = Math.max(worst, bad) } else bad = 0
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
      const w: WindVec = rep.used === 'continuous' ? ws[i] : rep.used === 'constant' ? anchor : [0, 0, 0]
      N.push(w[0]); E.push(w[1]); D.push(w[2])
      C.push(rep.used === 'continuous' ? conf[i] : 0)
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
