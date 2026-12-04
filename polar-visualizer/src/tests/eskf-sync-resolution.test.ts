/**
 * Whole-second $TIME ambiguity: some firmware labels many PPS entries with the
 * neighbouring second (2026-11 recordings: 40–55 % of entries), so the median
 * can be a whole second off. The pipeline scores each whole-second candidate
 * with a short ESKF run against GNSS velocity and keeps the best.
 */
import { describe, expect, it } from 'vitest'
import type { GNSSData } from '../gps/types'
import type { SensorRecording, SensorTimeEntry } from '../gps/sensor-csv'
import { computeSensorTimeSync, gpsWeekTowToUnixMs, wholeSecondCandidates } from '../gps/time-sync'
import { DEFAULT_POLAR_ESKF_SETTINGS, runPolarEskf } from '../gps-viewer/eskf-pipeline'
import { quatToMatrix } from '../eskf/quaternion'
import { mulMat3Vec3, transpose33 } from '../eskf/math3'
import type { Vec3 } from '../eskf/types'

const G0 = 9.80665
const A = 3
const W = 2 * Math.PI / 8
const V0: Vec3 = [20, 0, -10]
/** Body +Y North, +X East, +Z Up — the pose of a firmware ENU identity quaternion. */
const Q_TRUE = [Math.SQRT1_2, 0, 0, -Math.SQRT1_2] as [number, number, number, number]
const WEEK = 2445
const TOW0 = 500000
/** True UTC ms at sensor t = 0: the PPS edge at sensor 2.123 s is TOW0. */
const TRUE_OFFSET = gpsWeekTowToUnixMs(WEEK, TOW0) - 2123

/** Level flight at constant attitude with a turning horizontal acceleration; mislabel(s) adds +1 s to that $TIME entry. */
function simulate(mislabel: (s: number) => boolean, seconds = 90): { sensor: SensorRecording; gnss: GNSSData[] } {
  const rate = 100
  const n = seconds * rate
  const Rt = transpose33(quatToMatrix(Q_TRUE))
  const time = new Float64Array(n)
  const gyroDps = new Float64Array(3 * n)
  const accelG = new Float64Array(3 * n)
  const deviceQuat = new Float64Array(4 * n)
  for (let i = 0; i < n; i++) {
    const t = 1 + i / rate
    time[i] = t
    const f = mulMat3Vec3(Rt, [A * Math.cos(W * t), A * Math.sin(W * t), G0])
    accelG.set(f.map(x => x / G0), 3 * i)
    deviceQuat.set([1, 0, 0, 0], 4 * i)
  }
  const timeEntries: SensorTimeEntry[] = []
  for (let s = 2; s < seconds; s++) {
    timeEntries.push({ sensorTime: s + 0.123, tow: TOW0 + (s - 2) + (mislabel(s) ? 1 : 0), week: WEEK })
  }
  const gnss: GNSSData[] = []
  for (let k = 0; k <= (seconds - 1) * 5; k++) {
    const t = 1 + k / 5
    const v: Vec3 = [V0[0] + A / W * Math.sin(W * t), V0[1] + A / W * (1 - Math.cos(W * t)), V0[2]]
    const timestamp = TRUE_OFFSET + t * 1000
    gnss.push({
      type: 'GNSS', isoTime: new Date(timestamp).toISOString(), timestamp, lat: 0, lon: 0, hMSL: 0,
      velN: v[0], velE: -v[1], velD: -v[2], hAcc: 1, vAcc: 1, sAcc: 0.05, numSV: 12,
    })
  }
  const sensor: SensorRecording = {
    firmwareVersion: 'sim', deviceId: '', sessionId: '', imuCount: n, magCount: 0, baroCount: 0,
    time, gyroDps, accelG, deviceQuat,
    startTime: time[0], endTime: time[n - 1], duration: time[n - 1] - time[0], imuRate: rate, timeEntries,
  }
  return { sensor, gnss }
}

describe('whole-second $TIME sync resolution', () => {
  it('groups $TIME offsets by whole second and ignores small groups', () => {
    const { sensor } = simulate(s => s % 5 < 3)
    const sync = computeSensorTimeSync(sensor.timeEntries)
    // 60 % are mislabelled, so the plain median is a whole second late.
    expect(Math.abs(sync.offsetMs - (TRUE_OFFSET + 1000))).toBeLessThan(1)
    const c = wholeSecondCandidates(sensor.timeEntries, sync)
    expect(c.map(x => x.k).sort()).toEqual([-1, 0])
    expect(Math.abs(c.find(x => x.k === -1)!.offsetMs - TRUE_OFFSET)).toBeLessThan(1)
    // A lone outlier (like the first entry on 2026-11-21) is not a candidate.
    const lone = simulate(s => s === 2)
    expect(wholeSecondCandidates(lone.sensor.timeEntries, computeSensorTimeSync(lone.sensor.timeEntries))).toHaveLength(1)
  })

  it('picks the GNSS-consistent second even when most $TIME entries are mislabelled', () => {
    const { sensor, gnss } = simulate(s => s % 5 < 3)
    const r = runPolarEskf(sensor, gnss, gnss[0].timestamp)
    expect(r.syncResolution?.chosen.k).toBe(-1)
    expect(Math.abs(r.sync.offsetMs - TRUE_OFFSET)).toBeLessThan(1)
    expect(Math.abs(r.medianOffsetMs - (TRUE_OFFSET + 1000))).toBeLessThan(1)
    const [wrong, right] = [r.syncResolution!.candidates.find(c => c.k === 0)!, r.syncResolution!.chosen]
    expect(right.meanNis * 10).toBeLessThan(wrong.meanNis)
    expect(r.summary.meanNis).toBeLessThan(5)

    const median = runPolarEskf(sensor, gnss, gnss[0].timestamp, { ...DEFAULT_POLAR_ESKF_SETTINGS, wholeSecondSync: 'median' })
    expect(median.syncResolution).toBeNull()
    expect(median.summary.meanNis).toBeGreaterThan(10 * r.summary.meanNis)
  }, 60_000)

  it('keeps the median when it is the consistent group', () => {
    const { sensor, gnss } = simulate(s => s % 5 >= 3)
    const r = runPolarEskf(sensor, gnss, gnss[0].timestamp)
    expect(r.syncResolution?.chosen.k).toBe(0)
    expect(Math.abs(r.sync.offsetMs - TRUE_OFFSET)).toBeLessThan(1)
  }, 60_000)
})
