/**
 * Parity: the Polar in-app ESKF pipeline (SENSOR parser, $TIME median sync,
 * parseTrackCSV, seed/options, typed-array packing) against the reference JSON
 * produced by sensor_fusion_viewer `fusion_viewer/scripts/eskf-reference.mjs` @ dfd950e:
 *
 *   node scripts/eskf-reference.mjs <SENSOR.CSV> <TRACK.CSV> src/tests/fixtures/dome-2026-11-21.eskf-ref.json 1
 *
 * The source CSVs are large and not committed; their paths are taken from the
 * fixture (`inputs.sensorFile` / `inputs.trackFile`) or ESKF_PARITY_SENSOR /
 * ESKF_PARITY_TRACK. The test is skipped when they are absent.
 * Full-recording replay takes ≈1 min.
 */
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'
import { parseSensorCSV } from '../gps/sensor-csv'
import { parseTrackCSV } from '../gps/track-parser'
import { ESKF_STATUS, runPolarEskf, type PolarEskfResult } from '../gps-viewer/eskf-pipeline'
import { eskfToHeadSensorPoints, headSensorAutoOffset } from '../gps-viewer/eskf-head-adapter'
import { findHeadIndex } from '../gps-viewer/head-sensor'
import { STANDARD_GRAVITY } from '../eskf/propagation'

interface RefSample {
  sensorTime: number; utcMs: number; status: string
  qEskf: number[]; qViewer: number[]; velNWU: (number | null)[]; earthAccelG: number[]
  gyroBiasDps: (number | null)[]; headingSigmaDeg: number | null
}
interface Ref {
  inputs: {
    sensorFile: string; trackFile: string; firmware: string; imuSamples: number; imuRateHz: number
    gnssFixes: number; timeEntries: number; sensorToGpsOffsetMs: number; firstTimeEntryOffsetMs: number
  }
  summary: {
    initTime: number; acceptedUpdates: number; rejectedUpdates: number; gnssRejected: number; reinitializations: number
    innovationRms: number[]; meanNis: number; secondsByStatus: Record<string, number>
    finalGyroBiasDps: number[]; finalAccelBiasMg: number[]; warnings: string[]; runtimeMs: number
  }
  sampleHz: number
  samples: RefSample[]
}

const fixturePath = fileURLToPath(new URL('./fixtures/dome-2026-11-21.eskf-ref.json', import.meta.url))
const ref: Ref = JSON.parse(readFileSync(fixturePath, 'utf8'))
const sensorPath = process.env.ESKF_PARITY_SENSOR ?? ref.inputs.sensorFile
const trackPath = process.env.ESKF_PARITY_TRACK ?? ref.inputs.trackFile
const available = existsSync(sensorPath) && existsSync(trackPath)

const DEG = 180 / Math.PI
/** Largest |a − b| over a list, treating null (reference NaN) as matching NaN. */
function maxDiff(pairs: [number, number | null][]): number {
  let m = 0
  for (const [a, b] of pairs) {
    if (b === null) { expect(Number.isNaN(a), `expected NaN, got ${a}`).toBe(true); continue }
    m = Math.max(m, Math.abs(a - b))
  }
  return m
}

describe.skipIf(!available)('ESKF parity with sensor_fusion_viewer reference (dome 2026-11-21)', () => {
  let r: PolarEskfResult
  let startEpochMs: number

  beforeAll(() => {
    const sensor = parseSensorCSV(readFileSync(sensorPath, 'utf8'))
    const gnss = parseTrackCSV(readFileSync(trackPath, 'utf8')).gnssData
    startEpochMs = gnss[0].timestamp
    r = runPolarEskf(sensor, gnss, startEpochMs)
    console.log(`Polar ESKF replay: ${(r.runtimeMs / 1000).toFixed(1)} s (reference ${(ref.summary.runtimeMs / 1000).toFixed(1)} s)`)
  }, 600_000)

  it('reproduces the reference inputs (parser + median $TIME sync)', () => {
    expect(r.inputs.firmware).toBe(ref.inputs.firmware)
    expect(r.inputs.imuSamples).toBe(ref.inputs.imuSamples)
    expect(r.inputs.imuRateHz).toBe(ref.inputs.imuRateHz)
    expect(r.inputs.gnssFixes).toBe(ref.inputs.gnssFixes)
    expect(r.inputs.timeEntries).toBe(ref.inputs.timeEntries)
    expect(Math.abs(r.sync.offsetMs - ref.inputs.sensorToGpsOffsetMs)).toBeLessThan(0.01)
    expect(Math.abs(r.sync.firstEntryOffsetMs - ref.inputs.firstTimeEntryOffsetMs)).toBeLessThan(0.01)
    // The first $TIME entry is ~963 ms off on this recording and must not drive the sync.
    expect(r.sync.firstEntryOffsetMs - r.sync.offsetMs).toBeGreaterThan(900)
    // Single whole-second group: automatic resolution must leave the reference median untouched.
    expect(r.syncResolution).toBeNull()
    expect(r.medianOffsetMs).toBe(r.sync.offsetMs)
    expect(r.inputs.gyroScale).toBe(1.14)
    expect(r.inputs.seed).toBe('device')
  })

  it('reproduces the reference summary exactly', () => {
    const s = r.summary, e = ref.summary
    expect(s.acceptedUpdates).toBe(25032)
    expect(s.rejectedUpdates).toBe(0)
    expect(s.gnssRejected).toBe(13)
    expect(s.reinitializations).toBe(0)
    expect([s.acceptedUpdates, s.rejectedUpdates, s.gnssRejected, s.reinitializations])
      .toEqual([e.acceptedUpdates, e.rejectedUpdates, e.gnssRejected, e.reinitializations])
    expect(s.initTime).toBe(e.initTime)
    for (const k of Object.keys(e.secondsByStatus)) {
      expect(Math.abs(s.secondsByStatus[k as keyof typeof s.secondsByStatus] - e.secondsByStatus[k])).toBeLessThan(1e-9)
    }
    expect(s.meanNis).toBe(e.meanNis)
    expect(s.innovationRms).toEqual(e.innovationRms)
    expect(s.finalGyroBiasDps).toEqual(e.finalGyroBiasDps)
    expect(s.finalAccelBiasMg).toEqual(e.finalAccelBiasMg)
    expect(r.warnings).toEqual(e.warnings)
  })

  it('matches every 1 Hz reference sample within tolerance', () => {
    // Same sample selection as eskf-reference.mjs.
    const idx: number[] = []
    let next = -Infinity
    for (let i = 0; i < r.n; i++) {
      if (r.tSensor[i] < next) continue
      next = r.tSensor[i] + 1 / ref.sampleHz
      idx.push(i)
    }
    expect(idx.length).toBe(ref.samples.length)

    const d = { time: 0, utc: 0, qEskf: 0, qViewer: 0, vel: 0, accel: 0, gyroBias: 0, headingSigma: 0 }
    idx.forEach((i, k) => {
      const s = ref.samples[k]
      expect(ESKF_STATUS[r.status[i]]).toBe(s.status)
      d.time = Math.max(d.time, Math.abs(r.tSensor[i] - s.sensorTime))
      d.utc = Math.max(d.utc, Math.abs(r.utcMs[i] - s.utcMs))
      const q4 = (a: ArrayLike<number>) => [0, 1, 2, 3].map(j => a[4 * i + j])
      const v3 = (a: ArrayLike<number>, scale = 1) => [0, 1, 2].map(j => a[3 * i + j] * scale)
      d.qEskf = Math.max(d.qEskf, maxDiff(q4(r.qEskf).map((x, j) => [x, s.qEskf[j]])))
      d.qViewer = Math.max(d.qViewer, maxDiff(q4(r.qViewer).map((x, j) => [x, s.qViewer[j]])))
      d.vel = Math.max(d.vel, maxDiff(v3(r.velNwu).map((x, j) => [x, s.velNWU[j]])))
      d.accel = Math.max(d.accel, maxDiff(v3(r.earthAccelNwu, 1 / STANDARD_GRAVITY).map((x, j) => [x, s.earthAccelG[j]])))
      d.gyroBias = Math.max(d.gyroBias, maxDiff(v3(r.gyroBias, DEG).map((x, j) => [x, s.gyroBiasDps[j]])))
      d.headingSigma = Math.max(d.headingSigma, maxDiff([[r.headingSigma[i] * DEG, s.headingSigmaDeg]]))
    })
    console.log('ESKF parity max differences:', JSON.stringify(d))
    // Reference values are rounded (q 6 dp, v 3 dp, accel 4 dp, utc 1 dp), so half a unit is rounding.
    expect(d.time).toBeLessThan(1e-6)
    expect(d.utc).toBeLessThan(0.051)
    expect(d.qEskf).toBeLessThan(1e-6)
    expect(d.qViewer).toBeLessThan(1e-6)
    expect(d.vel).toBeLessThan(1e-3)
    expect(d.accel).toBeLessThan(1e-4)
    expect(d.gyroBias).toBeLessThan(1e-4)
    expect(d.headingSigma).toBeLessThan(1e-3)
  })

  it('maps sensor time to pipeline time per §5 and aligns the head adapter with it', () => {
    for (const i of [0, r.firstInitIndex, r.n - 1]) {
      expect(r.tPipeline[i]).toBeCloseTo((r.tSensor[i] * 1000 + r.sync.offsetMs - startEpochMs) / 1000, 9)
    }
    const { points, gpsStartIndex } = eskfToHeadSensorPoints(r)
    const offset = headSensorAutoOffset(points, gpsStartIndex, startEpochMs)!
    expect(offset).toBeCloseTo(-r.tPipeline[0], 6)
    // Renderer lookup (sensorT = pipelineT + offset) lands on the sample with that pipeline time.
    const i = r.firstInitIndex + Math.floor((r.n - r.firstInitIndex) / 2)
    const { index } = findHeadIndex(points, r.tPipeline[i] + offset)
    expect(Math.abs((points[index].gpsTimeMs - startEpochMs) / 1000 - r.tPipeline[i])).toBeLessThan(0.021)
    expect(points[0].qw).toBe(r.qViewer[4 * r.firstInitIndex])
  })
})
