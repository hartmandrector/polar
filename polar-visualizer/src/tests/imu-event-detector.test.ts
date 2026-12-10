import { describe, expect, it } from 'vitest'
import { detectImuLineStretch, refineDeployWithImu, type ImuMagnitudes } from '../gps-viewer/imu-event-detector'
import { DEFAULT_CONFIG, processGNSSData } from '../gps/gps-pipeline'
import { holdModeUntilLineStretch, type DeployEstimate } from '../gps-viewer/deploy-detector'
import type { GNSSData, GPSPipelinePoint } from '../gps/types'

function deploymentWithFlare(rateHz: number): ImuMagnitudes {
  const t = Float64Array.from({ length: 20 * rateHz }, (_, i) => i / rateHz)
  const f = Float64Array.from(t, time => {
    if (time >= 6 && time < 6.5) return 0.4
    if (time >= 8 && time < 10) return 2.2
    if (time >= 12 && time < 14) return 0.4
    if (time >= 14.5 && time < 14.6) return 2.0
    if (time >= 15 && time < 16) return 3
    return 1
  })
  return { t, f }
}

describe('IMU line stretch', () => {
  for (const rateHz of [101, 203]) {
    it(`rejects a pre-flare low-g dip at ${rateHz} Hz using the GPS opening peak`, () => {
      const imu = detectImuLineStretch(deploymentWithFlare(rateHz), 10, 15.5)
      expect(imu).not.toBeNull()
      expect(imu!.floatStartTime).toBeGreaterThan(11)
      expect(imu!.lineStretchTime).toBeCloseTo(14.5, 1)
      expect(imu!.loadPeakTime).toBeGreaterThan(15)
    })
  }

  it('retains the transition-only search when no GPS peak is supplied', () => {
    const imu = detectImuLineStretch(deploymentWithFlare(203), 13)
    expect(imu!.lineStretchTime).toBeCloseTo(14.5, 1)
  })

  it('returns no refinement when the opening window has no load', () => {
    const s = deploymentWithFlare(203)
    s.f.fill(0.4)
    expect(detectImuLineStretch(s, 10, 15.5)).toBeNull()
  })

  it('uses the GPS opening peak when refining a transition triggered by the flare', () => {
    const gnss: GNSSData[] = Array.from({ length: 401 }, (_, i) => ({
      type: 'GNSS', timestamp: i * 50, isoTime: new Date(i * 50).toISOString(),
      lat: 0, lon: 0, hMSL: 1000, velN: 20, velE: 0, velD: 10,
      hAcc: 1, vAcc: 1, sAcc: 0.1, numSV: 10,
    }))
    const points = processGNSSData(gnss, DEFAULT_CONFIG)
    const gps: DeployEstimate = {
      transitionIndex: 200, peakDecelIndex: 310, peakDecel: 30,
      lineStretchIndex: 290, lineStretchTime: 14.5, lineStretchSource: 'gps',
      fullInflationIndex: 360, fullInflationTime: 18, inflationDuration: 3.5, confidence: 0.5,
    }
    const refined = refineDeployWithImu(points, gps, deploymentWithFlare(203))
    expect(refined.lineStretchSource).toBe('imu')
    expect(refined.lineStretchTime).toBeCloseTo(14.5, 1)
    expect(refined.fullInflationTime).toBe(18)
    expect(refined.inflationDuration).toBeCloseTo(3.5, 1)

    // An IMU jolt far from the speed-based estimate is not trusted.
    const far = { ...gps, lineStretchIndex: 200, lineStretchTime: 10 }
    expect(refineDeployWithImu(points, far, deploymentWithFlare(203))).toBe(far)
  })
})

describe('mode hold until line stretch', () => {
  // wingsuit 0–9, flight computer switches to canopy at 10, line stretch at 14
  const modes = () => Array.from({ length: 20 }, (_, i) => ({
    flightMode: { mode: i < 10 ? 3 : 6, modeString: i < 10 ? 'Wingsuit' : 'Canopy', deployConfidence: 0, landingConfidence: 0 },
  })) as unknown as GPSPipelinePoint[]
  const dep = { transitionIndex: 10, lineStretchIndex: 14 } as DeployEstimate

  it('relabels early canopy points as wingsuit, idempotently', () => {
    const pts = modes()
    expect(holdModeUntilLineStretch(pts, dep)).toBe(4)
    expect(holdModeUntilLineStretch(pts, dep)).toBe(4)
    expect(pts.map(p => p.flightMode!.mode)).toEqual([...Array(14).fill(3), ...Array(6).fill(6)])
    expect(pts[12].flightMode!.rawMode).toBe(6)
    holdModeUntilLineStretch(pts, null)
    expect(pts[12].flightMode!.mode).toBe(6)
    expect(pts[12].flightMode!.rawMode).toBeUndefined()
  })

  it('holds nothing when line stretch precedes the switch', () => {
    const pts = modes()
    expect(holdModeUntilLineStretch(pts, { ...dep, lineStretchIndex: 8 })).toBe(0)
    expect(pts[10].flightMode!.mode).toBe(6)
  })
})
