/**
 * wind-diag.ts — Wind estimator phase W0 diagnostics (docs/WIND-ESTIMATOR.md).
 *
 * For each fixture jump and each flight segment (wingsuit, canopy), sweep a
 * constant wind over a grid and score how well the wind-corrected sustained
 * speeds sit on the mode's polar family. Shows whether the residual has a clear
 * minimum (observability), where it is, and how windowed canopy wind varies.
 *
 * Residual per sample, for a candidate wind w ("from" convention, air = ground + w):
 *   kl, kd from air velocity and acceleration (calculateWingsuitParameters)
 *   → sustained speeds, scaled to RHO_REF (vxs·√(ρ/ρ_ref))
 *   → distance [m/s] to the nearest point of the polar family, looked up in a
 *     precomputed distance-field table (bilinear).
 * Cost = mean of min(d², CAP²) (capped so outliers don't dominate).
 *
 * Usage (from polar-visualizer/):
 *   npx tsx scripts/wind-diag.ts [jumpId ...]
 * Output: terminal summary + scripts/results/wind-diag.html
 *
 * Estimate mode (used by the GPS viewer's "Polar fit" wind source via /api/estimate-wind):
 *   npx tsx scripts/wind-diag.ts --export <folder>/<TRACK.CSV>
 * writes public/<folder>/polarfit-wind.json: the constant per-segment fit as
 * hold-at-ends keyframes (wingsuit start/end, canopy start/end), epoch-anchored.
 */

import * as fs from 'fs'
import * as path from 'path'
import { processGPSFile } from '../src/gps/gps-pipeline.ts'
import { calculateWingsuitParameters, calculateSustainedSpeeds } from '../src/gps/wse.ts'
import { FlightMode } from '../src/gps/flight-computer.ts'
import type { GPSPipelinePoint } from '../src/gps/types.ts'
import { detectDeployment } from '../src/gps-viewer/deploy-detector.ts'
import { a5segmentsContinuous, ibexulContinuous } from '../src/polar/polar-data.ts'
import { defaultControls } from '../src/polar/aero-segment.ts'
import type { ContinuousPolar, SegmentControls } from '../src/polar/continuous-polar.ts'
import { sweepSegments } from '../src/ui/chart-data.ts'

const PUBLIC = path.resolve(import.meta.dirname, '../public')
const OUT = path.resolve(import.meta.dirname, 'results/wind-diag.html')

interface Jump { id: string; dir: string; track?: string }
const JUMPS: Jump[] = [
  { id: 'dome-2026-11-21', dir: '2026-11-22' },
  { id: '2026-11-22', dir: '2026-11-23' },
  { id: '2026-11-03', dir: '2026-11-03/18-27-49' },
  { id: 'molaire', dir: 'molaire/head' },
  { id: 'pormenaz', dir: 'pormenaz' },
  { id: '04-28-25', dir: '04-28-25' },
  { id: '05-04-2025-1', dir: '05-04-2025-1' },
]

const RHO_REF = 1.0
const CAP = 6            // m/s residual cap
const GRID = 15, GSTEP = 1          // coarse horizontal grid ±15 m/s
const FINE = 2, FSTEP = 0.25        // refine ±2 m/s around coarse best
const VMIN = -4, VMAX = 8, VSTEP = 0.25   // vertical (+ = rising air)
const WIN = 10, WIN_STEP = 3        // canopy windows [s]
const CANOPY_SETTLE = 6             // canopy samples start at line stretch + this [s] (BASE canopy flights are 15–35 s)
const CB_WIN = 3                    // window for the CloudBASE comparison [s]
const R2D = 180 / Math.PI

function quiet<T>(fn: () => T): T {
  const l = console.log, w = console.warn
  console.log = () => {}; console.warn = () => {}
  try { return fn() } finally { console.log = l; console.warn = w }
}

// ─── Polar distance field ───────────────────────────────────────────────────

interface DistField {
  name: string
  x0: number; y0: number; res: number; nx: number; ny: number
  d: Float32Array
  curves: { x: number; y: number }[][]
}

function polarFamily(polar: ContinuousPolar, variants: Partial<SegmentControls>[], aMin: number, aMax: number) {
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

function buildField(name: string, curves: { x: number; y: number }[][], x0: number, x1: number, y0: number, y1: number, res: number): DistField {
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

function lookup(f: DistField, x: number, y: number): number {
  const fx = (x - f.x0) / f.res, fy = (y - f.y0) / f.res
  const cx = Math.max(0, Math.min(f.nx - 1.001, fx)), cy = Math.max(0, Math.min(f.ny - 1.001, fy))
  const i = Math.floor(cx), j = Math.floor(cy), u = cx - i, v = cy - j
  const k = j * f.nx + i
  const d = (1 - u) * (1 - v) * f.d[k] + u * (1 - v) * f.d[k + 1] + (1 - u) * v * f.d[k + f.nx] + u * v * f.d[k + f.nx + 1]
  // outside the table: add the distance to the table edge
  const ex = (fx - cx) * f.res, ey = (fy - cy) * f.res
  return d + Math.sqrt(ex * ex + ey * ey)
}

// ─── Samples & cost ─────────────────────────────────────────────────────────

interface Sample { t: number; vN: number; vE: number; vD: number; aN: number; aE: number; aD: number; rhoScale: number }

function toSample(p: GPSPipelinePoint): Sample {
  const q = p.processed
  return { t: q.t, vN: q.velN, vE: q.velE, vD: q.velD, aN: q.accelN, aE: q.accelE, aD: q.accelD, rhoScale: Math.sqrt(q.rho / RHO_REF) }
}

function sampleSS(s: Sample, wN: number, wE: number, wD: number): { x: number; y: number } {
  const [kl, kd] = calculateWingsuitParameters(s.vN + wN, s.vE + wE, s.vD + wD, s.aN, s.aE, s.aD, 0, 0, 0)
  const ss = calculateSustainedSpeeds(kl, kd)
  return { x: ss.vxs * s.rhoScale, y: ss.vys * s.rhoScale }
}

function cost(f: DistField, samples: Sample[], wN: number, wE: number, wD: number): number {
  let sum = 0
  for (const s of samples) {
    const p = sampleSS(s, wN, wE, wD)
    const d = lookup(f, p.x, p.y)
    sum += Math.min(d * d, CAP * CAP)
  }
  return samples.length ? sum / samples.length : NaN
}

interface Fit {
  wN: number; wE: number; wD: number; cost: number; cost0: number
  map: number[][]              // coarse horizontal cost map at wD = 0, [iN][iE]
  spreadN: number; spreadE: number  // half-width of the cost ≤ 1.25·min region along N / E (fine grid)
}

function fitConstant(f: DistField, samples: Sample[], withMap = true): Fit {
  const n = Math.round(GRID / GSTEP)
  // joint coarse search: horizontal grid × vertical levels
  let map: number[][] = []
  let best = { wN: 0, wE: 0, wD: 0, c: Infinity }
  for (let v = VMIN; v <= VMAX + 1e-9; v += 1) {
    const layer: number[][] = []
    let lb = { wN: 0, wE: 0, c: Infinity }
    for (let i = -n; i <= n; i++) {
      const row: number[] = []
      for (let k = -n; k <= n; k++) {
        const c = cost(f, samples, i * GSTEP, k * GSTEP, v)
        row.push(c)
        if (c < lb.c) lb = { wN: i * GSTEP, wE: k * GSTEP, c }
      }
      layer.push(row)
    }
    if (lb.c < best.c) { best = { ...lb, wD: v }; if (withMap) map = layer }
  }
  // fine joint refinement around the coarse best
  const m = Math.round(FINE / FSTEP)
  let fb = { wN: best.wN, wE: best.wE, wD: best.wD, c: Infinity }
  for (let dv = -0.75; dv <= 0.75 + 1e-9; dv += VSTEP) for (let i = -m; i <= m; i++) for (let k = -m; k <= m; k++) {
    const wN = best.wN + i * FSTEP, wE = best.wE + k * FSTEP, wD = best.wD + dv
    const c = cost(f, samples, wN, wE, wD)
    if (c < fb.c) fb = { wN, wE, wD, c }
  }
  // spread: extent of the ≤1.25·min region in the coarse map (at the best vertical level)
  let spreadN = 0, spreadE = 0
  const cmin = Math.min(...map.flat())
  map.forEach((row, i) => row.forEach((c, k) => {
    if (c <= 1.25 * cmin) {
      spreadN = Math.max(spreadN, Math.abs((i - n) * GSTEP - best.wN))
      spreadE = Math.max(spreadE, Math.abs((k - n) * GSTEP - best.wE))
    }
  }))
  return { wN: fb.wN, wE: fb.wE, wD: fb.wD, cost: fb.c, cost0: cost(f, samples, 0, 0, 0), map, spreadN, spreadE }
}

/** Fast windowed fit: coarse 1 m/s grid then 0.25 refine, wD fixed. */
function fitWindow(f: DistField, samples: Sample[], wD: number) {
  let best = { wN: 0, wE: 0, c: Infinity }
  for (let i = -GRID; i <= GRID; i += 1) for (let k = -GRID; k <= GRID; k += 1) {
    const c = cost(f, samples, i, k, wD)
    if (c < best.c) best = { wN: i, wE: k, c }
  }
  const b0 = best
  for (let i = -4; i <= 4; i++) for (let k = -4; k <= 4; k++) {
    const wN = b0.wN + i * 0.25, wE = b0.wE + k * 0.25
    const c = cost(f, samples, wN, wE, wD)
    if (c < best.c) best = { wN, wE, c }
  }
  return best
}

/** Total heading change of the ground track in a window [deg] — turn observability. */
function headingChange(samples: Sample[]): number {
  let tot = 0
  for (let i = 1; i < samples.length; i++) {
    let d = Math.atan2(samples[i].vE, samples[i].vN) - Math.atan2(samples[i - 1].vE, samples[i - 1].vN)
    while (d > Math.PI) d -= 2 * Math.PI
    while (d < -Math.PI) d += 2 * Math.PI
    tot += Math.abs(d)
  }
  return tot * R2D
}

const fromDir = (wN: number, wE: number) => ((Math.atan2(wE, wN) * R2D) + 360) % 360

// ─── CloudBASE wind (public/<dir>/cloudbase-wind.json) ──────────────────────

interface CbPoint { millis: number; speed: number; direction: number; inclination: number }

/** CloudBASE computeTrackWind: linear speed/inclination, shortest-arc direction; zero outside. */
function cloudbaseWind(cb: CbPoint[], epochMs: number): [number, number, number] {
  if (!cb.length || epochMs < cb[0].millis || epochMs > cb[cb.length - 1].millis) return [0, 0, 0]
  let k = cb.findIndex(w => w.millis > epochMs)
  if (k < 0) k = cb.length - 1
  if (k === 0) k = 1
  const a = cb[k - 1], b = cb[k]
  const u = (epochMs - a.millis) / (b.millis - a.millis)
  let dd = b.direction - a.direction
  while (dd > 180) dd -= 360
  while (dd < -180) dd += 360
  const speed = a.speed + u * (b.speed - a.speed)
  const dir = (a.direction + u * dd) / R2D
  const inc = (a.inclination + u * (b.inclination - a.inclination)) / R2D
  return [speed * Math.cos(dir) * Math.cos(inc), speed * Math.sin(dir) * Math.cos(inc), -speed * Math.sin(inc)]
}

type WindFn = (epochMs: number) => [number, number, number]

/** wingsuit-kalman-filter export (public/<dir>/kf-wind.csv: epoch_ms,wN,wE,wD); held at the ends. */
function kfWindFn(csv: string): WindFn {
  const rows = csv.trim().split(/\r?\n/).slice(1).map(l => l.split(',').map(Number))
  return (ms) => {
    if (ms <= rows[0][0]) return [rows[0][1], rows[0][2], rows[0][3]]
    const last = rows[rows.length - 1]
    if (ms >= last[0]) return [last[1], last[2], last[3]]
    let lo = 0, hi = rows.length - 1
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (rows[m][0] <= ms) lo = m; else hi = m }
    const a = rows[lo], b = rows[hi], u = (ms - a[0]) / (b[0] - a[0])
    return [1, 2, 3].map(c => a[c] + u * (b[c] - a[c])) as [number, number, number]
  }
}

function costPerSample(f: DistField, samples: Sample[], winds: [number, number, number][]): number {
  let sum = 0
  samples.forEach((s, i) => {
    const p = sampleSS(s, ...winds[i])
    const d = lookup(f, p.x, p.y)
    sum += Math.min(d * d, CAP * CAP)
  })
  return samples.length ? sum / samples.length : NaN
}

// ─── Main ───────────────────────────────────────────────────────────────────

interface SegResult {
  mode: string; n: number; t0: number; t1: number; fit: Fit; field: DistField; ssBest: { x: number; y: number }[]; ss0: { x: number; y: number }[]
  ext: { name: string; cost: number; mean: [number, number, number]; ss: { x: number; y: number }[] }[]
}
interface JumpResult {
  id: string; segs: SegResult[]; startEpochMs: number
  windows: { t: number; wN: number; wE: number; c: number; c0: number; turn: number }[]
  cbCompare: { mode: string; t: number; fit: number[]; cFit: number; ext: { name: string; w: number[]; c: number }[]; c0: number }[]
}

console.log('Building polar distance fields…')
const t0 = Date.now()
const wsCurves = polarFamily(a5segmentsContinuous, [-1, -0.5, 0, 0.5, 1].map(p => ({ pitchThrottle: p })), 1, 40)
const cpVariants: Partial<SegmentControls>[] = []
for (const b of [0, 0.25, 0.5, 0.75, 1]) cpVariants.push({ brakeLeft: b, brakeRight: b })
for (const r of [0.5, 1]) cpVariants.push({ frontRiserLeft: r, frontRiserRight: r })
const cpCurves = polarFamily(ibexulContinuous, cpVariants, 0, 25)
const WS_FIELD = buildField('wingsuit', wsCurves, 0, 80, -20, 60, 0.2)
const CP_FIELD = buildField('canopy', cpCurves, 0, 30, -10, 30, 0.05)
console.log(`  fields built in ${((Date.now() - t0) / 1000).toFixed(1)} s`)

function analyse(j: Jump): JumpResult | null {
  const trackPath = path.join(PUBLIC, j.dir, j.track ?? 'TRACK.CSV')
  if (!fs.existsSync(trackPath)) { console.log(`${j.id}: no TRACK.CSV`); return null }
  const pipe = quiet(() => processGPSFile(fs.readFileSync(trackPath, 'utf8')))
  const pts = pipe.points
  const dep = quiet(() => detectDeployment(pts))
  const ls = dep?.lineStretchTime ?? Infinity
  const ws = pts.filter(p => p.flightMode?.mode === FlightMode.WINGSUIT && p.processed.t < ls - 3 && p.processed.airspeed > 20).map(toSample)
  const cp = pts.filter(p => p.flightMode?.mode === FlightMode.CANOPY && p.processed.t > ls + CANOPY_SETTLE).map(toSample)

  const cbPath = path.join(PUBLIC, j.dir, 'cloudbase-wind.json')
  const cbPoints: CbPoint[] | null = fs.existsSync(cbPath) ? JSON.parse(fs.readFileSync(cbPath, 'utf8')).winddata : null
  const kfPath = path.join(PUBLIC, j.dir, 'kf-wind.csv')
  const sources: { name: string; at: WindFn }[] = []
  if (cbPoints) sources.push({ name: 'CloudBASE', at: ms => cloudbaseWind(cbPoints, ms) })
  if (fs.existsSync(kfPath)) sources.push({ name: 'filter', at: kfWindFn(fs.readFileSync(kfPath, 'utf8')) })
  const windsOf = (src: { at: WindFn }, ss: Sample[]) => ss.map(s => src.at(pipe.startEpochMs + s.t * 1000))
  const meanOf = (winds: [number, number, number][]) => [0, 1, 2].map(c => winds.reduce((a, w) => a + w[c], 0) / winds.length) as [number, number, number]

  const segs: SegResult[] = []
  for (const [mode, samples, field] of [['wingsuit', ws, WS_FIELD], ['canopy', cp, CP_FIELD]] as const) {
    if (samples.length < 20) continue
    const fit = fitConstant(field, samples)
    const ext = sources.map(src => {
      const winds = windsOf(src, samples)
      return { name: src.name, cost: costPerSample(field, samples, winds), mean: meanOf(winds), ss: samples.map((s, i) => sampleSS(s, ...winds[i])) }
    })
    segs.push({
      mode, n: samples.length, t0: samples[0].t, t1: samples[samples.length - 1].t, fit, field, ext,
      ssBest: samples.map(s => sampleSS(s, fit.wN, fit.wE, fit.wD)),
      ss0: samples.map(s => sampleSS(s, 0, 0, 0)),
    })
  }

  const windows: JumpResult['windows'] = []
  const cpSeg = segs.find(s => s.mode === 'canopy')
  if (cpSeg) {
    for (let a = cp[0].t; a + WIN <= cp[cp.length - 1].t + 1e-6; a += WIN_STEP) {
      const w = cp.filter(s => s.t >= a && s.t < a + WIN)
      if (w.length < 10) continue
      const b = fitWindow(CP_FIELD, w, cpSeg.fit.wD)
      windows.push({ t: a + WIN / 2, wN: b.wN, wE: b.wE, c: b.c, c0: cost(CP_FIELD, w, 0, 0, cpSeg.fit.wD), turn: headingChange(w) })
    }
  }
  const cbCompare: JumpResult['cbCompare'] = []
  if (sources.length) {
    for (const [mode, samples, field] of [['wingsuit', ws, WS_FIELD], ['canopy', cp, CP_FIELD]] as const) {
      if (samples.length < 20) continue
      for (let a = samples[0].t; a + CB_WIN <= samples[samples.length - 1].t + 1e-6; a += CB_WIN) {
        const w = samples.filter(s => s.t >= a && s.t < a + CB_WIN)
        if (w.length < 10) continue
        const f = fitConstant(field, w, false)
        const ext = sources.map(src => { const winds = windsOf(src, w); return { name: src.name, w: meanOf(winds), c: costPerSample(field, w, winds) } })
        cbCompare.push({ mode, t: a + CB_WIN / 2, fit: [f.wN, f.wE, f.wD], cFit: f.cost, ext, c0: f.cost0 })
      }
    }
  }
  return { id: j.id, segs, windows, cbCompare, startEpochMs: pipe.startEpochMs }
}

const exportIdx = process.argv.indexOf('--export')
if (exportIdx >= 0) {
  const rel = (process.argv[exportIdx + 1] ?? '').replace(/\\/g, '/')
  const slash = rel.lastIndexOf('/')
  if (slash < 0) throw new Error('--export needs <folder>/<track file> relative to public/')
  const dir = rel.slice(0, slash)
  const r = analyse({ id: dir, dir, track: rel.slice(slash + 1) })
  if (!r || !r.segs.length) throw new Error(`${rel}: no wingsuit or canopy segment long enough to fit`)
  const keyframes = r.segs.flatMap(s => [s.t0, s.t1].map(t => ({ t, wN: s.fit.wN, wE: s.fit.wE, wD: s.fit.wD, source: 'auto' })))
  const out = {
    kind: 'keyframes', interp: 'ned', outside: 'hold', epochMs: r.startEpochMs, keyframes,
    meta: { method: 'wind-diag W0 constant fit per segment', segments: r.segs.map(s => ({ mode: s.mode, t0: s.t0, t1: s.t1, rms: Math.sqrt(s.fit.cost), rmsZero: Math.sqrt(s.fit.cost0) })) },
  }
  const outPath = path.join(PUBLIC, dir, 'polarfit-wind.json')
  fs.writeFileSync(outPath, JSON.stringify(out, null, 1))
  console.log(`Wrote ${outPath}`)
  process.exit(0)
}

const only = process.argv.slice(2)
const results: JumpResult[] = []
for (const j of JUMPS.filter(j => !only.length || only.includes(j.id))) {
  const t1 = Date.now()
  const r = analyse(j)
  if (!r) continue
  results.push(r)
  console.log(`\n${j.id}  (${((Date.now() - t1) / 1000).toFixed(1)} s)`)
  for (const s of r.segs) {
    const f = s.fit
    const spd = Math.hypot(f.wN, f.wE)
    console.log(`  ${s.mode.padEnd(8)} n=${String(s.n).padStart(4)}  t ${s.t0.toFixed(0)}–${s.t1.toFixed(0)} s  wind N ${f.wN.toFixed(2)} E ${f.wE.toFixed(2)} D ${f.wD.toFixed(1)}`
      + `  = ${spd.toFixed(1)} m/s from ${fromDir(f.wN, f.wE).toFixed(0)}°  rms ${Math.sqrt(f.cost).toFixed(2)} (zero wind ${Math.sqrt(f.cost0).toFixed(2)}) m/s`
      + `  spread ±N ${f.spreadN} ±E ${f.spreadE}`)
    for (const e of s.ext) {
      const [cN, cE, cD] = e.mean
      console.log(`  ${''.padEnd(8)} ${e.name.padEnd(9)} mean N ${cN.toFixed(2)} E ${cE.toFixed(2)} D ${cD.toFixed(1)}  = ${Math.hypot(cN, cE).toFixed(1)} m/s from ${fromDir(cN, cE).toFixed(0)}°  rms ${Math.sqrt(e.cost).toFixed(2)} m/s`)
    }
  }
  for (const w of r.windows) {
    console.log(`    win ${w.t.toFixed(0).padStart(5)} s  turn ${w.turn.toFixed(0).padStart(4)}°  ${Math.hypot(w.wN, w.wE).toFixed(1).padStart(4)} m/s from ${fromDir(w.wN, w.wE).toFixed(0).padStart(3)}°  rms ${Math.sqrt(w.c).toFixed(2)} (0: ${Math.sqrt(w.c0).toFixed(2)})`)
  }
  for (const c of r.cbCompare) {
    const fmt = (w: number[]) => `${Math.hypot(w[0], w[1]).toFixed(1).padStart(4)} from ${fromDir(w[0], w[1]).toFixed(0).padStart(3)}° D ${w[2].toFixed(1).padStart(4)}`
    console.log(`    ${c.mode.padEnd(8)} ${c.t.toFixed(0).padStart(5)} s  fit ${fmt(c.fit)} rms ${Math.sqrt(c.cFit).toFixed(2)}  |  ${c.ext.map(e => `${e.name} ${fmt(e.w)} rms ${Math.sqrt(e.c).toFixed(2)}`).join('  |  ')}  | zero rms ${Math.sqrt(c.c0).toFixed(2)}`)
  }
}

// ─── HTML report ────────────────────────────────────────────────────────────

function heatmap(f: Fit): string {
  const n = f.map.length, cell = 8, size = n * cell
  const cmin = Math.min(...f.map.flat())
  let svg = `<svg width="${size + 40}" height="${size + 30}" font-size="10">`
  f.map.forEach((row, i) => row.forEach((c, k) => {
    const r = Math.min(1, Math.log(c / cmin) / Math.log(20))
    const l = Math.round(15 + 80 * r)
    // N up, E right
    svg += `<rect x="${30 + k * cell}" y="${(n - 1 - i) * cell}" width="${cell}" height="${cell}" fill="hsl(${240 - 240 * r},80%,${l}%)"/>`
  }))
  const px = (e: number) => 30 + (e / GSTEP + GRID) * cell + cell / 2
  const py = (nn: number) => (n - 1 - (nn / GSTEP + GRID)) * cell + cell / 2
  svg += `<circle cx="${px(f.wE)}" cy="${py(f.wN)}" r="4" fill="none" stroke="#fff" stroke-width="2"/>`
  svg += `<circle cx="${px(0)}" cy="${py(0)}" r="2" fill="#000"/>`
  svg += `<text x="30" y="${size + 12}">E −${GRID}</text><text x="${size - 10}" y="${size + 12}">+${GRID}</text>`
  svg += `<text x="0" y="10">N+${GRID}</text><text x="0" y="${size}">−${GRID}</text>`
  svg += `<text x="30" y="${size + 26}">white ○ best (wD ${f.wD}), • zero wind; colour = log cost/min</text></svg>`
  return svg
}

const EXT_COL = ['rgba(20,160,60,0.6)', 'rgba(230,140,0,0.6)']
const EXT_NAME = ['green', 'orange']

function scatter(s: SegResult): string {
  const W = 300, H = 260
  const xs = s.mode === 'canopy' ? 25 : 70, ys = s.mode === 'canopy' ? 15 : 50
  const X = (x: number) => 30 + x / xs * (W - 40), Y = (y: number) => 10 + y / ys * (H - 30)
  let svg = `<svg width="${W}" height="${H}" font-size="10"><rect x="30" y="10" width="${W - 40}" height="${H - 30}" fill="#fafafa" stroke="#ccc"/>`
  for (const c of s.field.curves) svg += `<polyline fill="none" stroke="#999" points="${c.map(p => `${X(p.x).toFixed(1)},${Y(p.y).toFixed(1)}`).join(' ')}"/>`
  const dots = (arr: { x: number; y: number }[], col: string) => arr.filter((_, i) => i % 2 === 0)
    .filter(p => p.x >= 0 && p.x <= xs && p.y >= 0 && p.y <= ys)
    .map(p => `<circle cx="${X(p.x).toFixed(1)}" cy="${Y(p.y).toFixed(1)}" r="1.3" fill="${col}"/>`).join('')
  svg += dots(s.ss0, 'rgba(220,60,60,0.5)') + dots(s.ssBest, 'rgba(30,90,220,0.6)') + s.ext.map((e, i) => dots(e.ss, EXT_COL[i % EXT_COL.length])).join('')
  svg += `<text x="32" y="${H - 6}">vxs 0–${xs} m/s →, vys ↓ 0–${ys} (ρ ${RHO_REF}); red = zero wind, blue = best${s.ext.map((e, i) => `, ${EXT_NAME[i % EXT_NAME.length]} = ${e.name}`).join('')}</text></svg>`
  return svg
}

function windowChart(r: JumpResult): string {
  if (!r.windows.length) return ''
  const W = 640, H = 200
  const ta = r.windows[0].t, tb = r.windows[r.windows.length - 1].t
  const X = (t: number) => 40 + (t - ta) / Math.max(1, tb - ta) * (W - 60)
  const Y = (v: number) => H / 2 - v * (H / 2 - 10) / 12
  const line = (f: (w: JumpResult['windows'][0]) => number, col: string) =>
    `<polyline fill="none" stroke="${col}" stroke-width="2" points="${r.windows.map(w => `${X(w.t).toFixed(1)},${Y(f(w)).toFixed(1)}`).join(' ')}"/>`
  let svg = `<svg width="${W}" height="${H + 20}" font-size="10"><line x1="40" x2="${W - 20}" y1="${Y(0)}" y2="${Y(0)}" stroke="#ccc"/>`
  svg += line(w => w.wN, '#c33') + line(w => w.wE, '#33c') + line(w => Math.hypot(w.wN, w.wE), '#333')
  r.windows.forEach(w => { svg += `<rect x="${X(w.t) - 2}" y="${H - 6}" width="4" height="${Math.min(1, w.turn / 360) * 30}" transform="translate(0,-${Math.min(1, w.turn / 360) * 30})" fill="#9c9"/>` })
  svg += `<text x="40" y="${H + 14}">${WIN}s canopy windows: wN (red), wE (blue), |w| (black), ±12 m/s; green bar = heading change (360° full)</text></svg>`
  return svg
}

let html = `<!doctype html><meta charset="utf-8"><title>Wind diagnostics (W0)</title>
<style>body{font-family:system-ui;margin:20px}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:3px 6px;text-align:right}h2{margin-top:30px}.row{display:flex;gap:20px;flex-wrap:wrap;align-items:flex-start}</style>
<h1>Wind estimator — W0 residual diagnostics</h1>
<p>Constant-wind fit per segment. Residual = distance of the wind-corrected sustained speeds (ρ_ref ${RHO_REF}) to the polar family
(wingsuit: a5segments, pitch throttle −1…1; canopy: ibexul, brakes 0…1, front risers). Cost = mean min(d², ${CAP}²). Wind is the "from" convention (air = ground + w).</p>
<table><tr><th>jump</th><th>mode</th><th>n</th><th>wN</th><th>wE</th><th>wD</th><th>|w|</th><th>from°</th><th>rms best</th><th>rms zero</th><th>rms CloudBASE</th><th>rms filter</th><th>spread N/E</th></tr>`
for (const r of results) for (const s of r.segs) {
  const f = s.fit
  html += `<tr><td style="text-align:left">${r.id}</td><td style="text-align:left">${s.mode}</td><td>${s.n}</td><td>${f.wN.toFixed(2)}</td><td>${f.wE.toFixed(2)}</td><td>${f.wD.toFixed(1)}</td><td>${Math.hypot(f.wN, f.wE).toFixed(1)}</td><td>${fromDir(f.wN, f.wE).toFixed(0)}</td><td>${Math.sqrt(f.cost).toFixed(2)}</td><td>${Math.sqrt(f.cost0).toFixed(2)}</td>${['CloudBASE', 'filter'].map(n => { const e = s.ext.find(x => x.name === n); return `<td>${e ? Math.sqrt(e.cost).toFixed(2) : '—'}</td>` }).join('')}<td>±${f.spreadN} / ±${f.spreadE}</td></tr>`
}
html += `</table>`
for (const r of results) {
  html += `<h2>${r.id}</h2>`
  for (const s of r.segs) html += `<h3>${s.mode} (${s.t0.toFixed(0)}–${s.t1.toFixed(0)} s)</h3><div class="row">${heatmap(s.fit)}${scatter(s)}</div>`
  html += windowChart(r)
}
fs.mkdirSync(path.dirname(OUT), { recursive: true })
fs.writeFileSync(OUT, html)
console.log(`\nReport: ${OUT}`)
