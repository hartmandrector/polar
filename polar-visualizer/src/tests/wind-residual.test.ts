import { describe, expect, it } from 'vitest'
import { GRAVITY } from '../gps/atmosphere'
import { FlightMode } from '../gps/flight-computer'
import type { GPSPipelinePoint } from '../gps/types'
import {
  fitConstantWind, windCost, windPolarTables, windSamples,
  type PolarTable, type WindMode, type WindSample, type WindVec,
} from '../gps/wind-residual'
import { estimateWind } from '../gps/wind-estimator'

const tables = windPolarTables()

/** Deterministic PRNG so failures reproduce */
function rng(seed: number): () => number {
  let s = seed >>> 0
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32 }
}

/**
 * Synthetic samples flown exactly on the mode's polar in a constant wind:
 * random polar point, airspeed, heading, flight path and bank, so lift and drag
 * come with real accelerations (turns, pull-outs), not just steady glides.
 * `wind` may vary with time (samples every 0.2 s).
 */
function syntheticTrack(table: PolarTable, mode: WindMode, windArg: WindVec | ((t: number) => WindVec), n: number, vRange: [number, number], seed: number): WindSample[] {
  const r = rng(seed)
  const pts = table.curves.flatMap(c => c.slice(Math.floor(c.length * 0.15), Math.ceil(c.length * 0.85)))
  const out: WindSample[] = []
  for (let i = 0; i < n; i++) {
    const p = pts[Math.floor(r() * pts.length)]
    // sustained speeds → kl, kd:  |ss| = (kl² + kd²)^(−1/4)
    const K = 1 / (p.x * p.x + p.y * p.y)
    const kl = p.x * K ** 1.5, kd = p.y * K ** 1.5
    const V = vRange[0] + r() * (vRange[1] - vRange[0])
    const psi = r() * 2 * Math.PI
    const gam = -(0.1 + r() * 0.6)          // descending flight path [rad]
    const phi = (r() - 0.5) * 1.6           // bank ±46°
    const v = [Math.cos(gam) * Math.cos(psi), Math.cos(gam) * Math.sin(psi), -Math.sin(gam)]
    // lift: "up" (−D) made perpendicular to v, then banked about v
    const up = [0, 0, -1]
    const dot = up[0] * v[0] + up[1] * v[1] + up[2] * v[2]
    const l0 = up.map((u, k) => u - dot * v[k])
    const l0n = Math.hypot(...l0)
    const l = l0.map(x => x / l0n)
    const side = [v[1] * l[2] - v[2] * l[1], v[2] * l[0] - v[0] * l[2], v[0] * l[1] - v[1] * l[0]]
    const lift = l.map((x, k) => Math.cos(phi) * x + Math.sin(phi) * side[k])
    const L = kl * GRAVITY * V * V, D = kd * GRAVITY * V * V
    const f = lift.map((x, k) => L * x - D * v[k])   // specific force
    const air = v.map(x => x * V)
    const wind = typeof windArg === 'function' ? windArg(i * 0.2) : windArg
    out.push({
      t: i * 0.2,
      vN: air[0] - wind[0], vE: air[1] - wind[1], vD: air[2] - wind[2],
      aN: f[0], aE: f[1], aD: f[2] + GRAVITY,
      rhoScale: 1, mode, weight: 1,
    })
  }
  return out
}

function expectWind(fit: { wN: number; wE: number; wD: number }, w: WindVec, tol: number) {
  expect(Math.abs(fit.wN - w[0])).toBeLessThan(tol)
  expect(Math.abs(fit.wE - w[1])).toBeLessThan(tol)
  expect(Math.abs(fit.wD - w[2])).toBeLessThan(tol)
}

describe('wind residual', () => {
  it('is ~0 at the true wind and large at zero wind', () => {
    const w: WindVec = [-4.3, 3.1, 1.6]
    const s = syntheticTrack(tables.canopy, 'canopy', w, 60, [9, 16], 1)
    expect(windCost(tables, s, w)).toBeLessThan(0.01)
    expect(windCost(tables, s, [0, 0, 0])).toBeGreaterThan(1)
  })

  it('recovers a known canopy wind within 0.5 m/s', () => {
    const w: WindVec = [-4.3, 3.1, 1.6]
    const fit = fitConstantWind(tables, syntheticTrack(tables.canopy, 'canopy', w, 120, [9, 16], 2))
    expectWind(fit, w, 0.5)
  })

  it('recovers a known wingsuit wind within 0.5 m/s', () => {
    const w: WindVec = [2.7, -5.4, 2.2]
    const fit = fitConstantWind(tables, syntheticTrack(tables.wingsuit, 'wingsuit', w, 120, [35, 60], 3))
    expectWind(fit, w, 0.5)
  })

  it('fits a horizontal-only solution when the vertical wind is pinned', () => {
    const w: WindVec = [1.8, 4.2, 0]
    const fit = fitConstantWind(tables, syntheticTrack(tables.canopy, 'canopy', w, 120, [9, 16], 4), { wD: 0 })
    expect(fit.wD).toBe(0)
    expectWind(fit, w, 0.5)
  })
})

describe('estimateWind (stage A)', () => {
  it('follows a time-varying canopy wind', () => {
    // wN ramps −4 → +2 m/s over 40 s, wE and wD steady
    const wind = (t: number): WindVec => [-4 + 6 * t / 40, 3, 1]
    const s = syntheticTrack(tables.canopy, 'canopy', wind, 200, [9, 16], 5)
    const est = estimateWind(s, {}, undefined, tables)
    const sec = est.sections[0]
    expect(sec.used).toBe('continuous')
    expect(sec.rms).toBeLessThan(sec.rmsConstant)
    const f = est.field
    for (let i = 0; i < f.t.length; i++) {
      if (f.t[i] < 4 || f.t[i] > 36) continue   // ends lean on the anchor
      expectWind({ wN: f.wN[i], wE: f.wE[i], wD: f.wD[i] }, wind(f.t[i]), 1.2)
    }
  })

  it('stays near zero in calm air and pins wD when horizontal-only', () => {
    const s = syntheticTrack(tables.wingsuit, 'wingsuit', [0, 0, 0], 150, [35, 60], 6)
    const est = estimateWind(s, { horizontalOnly: true }, undefined, tables)
    for (let i = 0; i < est.field.t.length; i++) {
      expect(Math.hypot(est.field.wN[i], est.field.wE[i])).toBeLessThan(0.7)
      expect(est.field.wD[i]).toBe(0)
    }
  })
})

describe('windSamples', () => {
  const pt = (t: number, mode: FlightMode, vel: WindVec): GPSPipelinePoint => ({
    processed: { t, velN: vel[0], velE: vel[1], velD: vel[2], accelN: 0, accelE: 0, accelD: 0, rho: 1.1, airN: 99, airE: 99, airD: 99 },
    flightMode: { mode },
  }) as unknown as GPSPipelinePoint

  it('tags modes, weights freefall low, and excludes ground and the deployment window', () => {
    const s = windSamples([
      pt(0, FlightMode.GROUND, [0, 0, 0]),
      pt(1, FlightMode.FREEFALL, [5, 0, 15]),
      pt(5, FlightMode.WINGSUIT, [40, 0, 20]),
      pt(48, FlightMode.WINGSUIT, [40, 0, 20]),   // within deployLead of line stretch
      pt(53, FlightMode.CANOPY, [10, 0, 5]),      // still settling
      pt(60, FlightMode.CANOPY, [10, 0, 5]),
      pt(90, FlightMode.LANDING, [2, 0, 1]),
    ], { lineStretchTime: 50 })
    expect(s.map(x => [x.t, x.mode, x.weight])).toEqual([[1, 'freefall', 0.2], [5, 'wingsuit', 1], [60, 'canopy', 1]])
    expect(s[1].vN).toBe(40)   // ground velocity, not the wind-corrected air*
  })
})
