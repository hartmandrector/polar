import { describe, expect, it } from 'vitest'
import type { GNSSData } from '../gps/types'
import { correctGnssForHeadMotion, type HeadMotionEskfData } from '../gps-viewer/head-motion-correction'

function makeGnss(timestamp: number, velN = 10, velE = 20, velD = 3): GNSSData {
  return {
    type: 'GNSS', isoTime: new Date(timestamp).toISOString(), timestamp, lat: 0, lon: 0, hMSL: 100,
    velN, velE, velD, hAcc: 1, vAcc: 1, sAcc: 0.1, numSV: 10,
  }
}

function makeEskf(times: number[], q: number[], rate: number[], statuses?: number[]): HeadMotionEskfData {
  const n = times.length
  return {
    tPipeline: Float64Array.from(times),
    status: Uint8Array.from(statuses ?? times.map(() => 1)),
    qEskf: Float64Array.from(q),
    bodyRate: Float32Array.from(rate),
    firstInitIndex: 0,
  }
}

describe('correctGnssForHeadMotion', () => {
  it('leaves GPS velocities exactly unchanged for a zero arm', () => {
    const gnss = [makeGnss(1000), makeGnss(1500)]
    const eskf = makeEskf([0, 0.5], [1, 0, 0, 0, 1, 0, 0, 0], Array(6).fill(1))
    const result = correctGnssForHeadMotion(gnss, eskf, 1000, [0, 0, 0])
    expect(result.gnssData.map(g => [g.velN, g.velE, g.velD])).toEqual(gnss.map(g => [g.velN, g.velE, g.velD]))
    expect(result.correctedCount).toBe(0)
  })

  it('subtracts the rotated omega cross arm at an interpolated GPS timestamp', () => {
    const eskf = makeEskf(
      [0, 1],
      [1, 0, 0, 0, 1, 0, 0, 0],
      [0, 0, 1, 0, 0, 1],
    )
    const { gnssData, correctedCount } = correctGnssForHeadMotion([makeGnss(1500)], eskf, 1000, [0, 1, 0])
    expect(gnssData[0].velN).toBeCloseTo(11)
    expect(gnssData[0].velE).toBeCloseTo(20)
    expect(gnssData[0].velD).toBeCloseTo(3)
    expect(correctedCount).toBe(1)
  })

  it('rotates the body-frame correction into NWU before converting to NED', () => {
    const half = Math.SQRT1_2
    const eskf = makeEskf(
      [0, 1],
      [half, 0, 0, half, half, 0, 0, half],
      [0, 1, 0, 0, 1, 0],
    )
    const { gnssData } = correctGnssForHeadMotion([makeGnss(1500)], eskf, 1000, [0, 0, 1])
    expect(gnssData[0].velN).toBeCloseTo(10)
    expect(gnssData[0].velE).toBeCloseTo(21)
    expect(gnssData[0].velD).toBeCloseTo(3)
  })

  it('converts the NWU correction into NED signs and skips out-of-range or pre-init fixes', () => {
    const eskf = makeEskf(
      [0, 1],
      [1, 0, 0, 0, 1, 0, 0, 0],
      [1, 0, 0, 1, 0, 0],
      [0, 1],
    )
    eskf.firstInitIndex = 1
    const fixes = [makeGnss(900), makeGnss(1000), makeGnss(2000)]
    const { gnssData, correctedCount } = correctGnssForHeadMotion(fixes, eskf, 1000, [0, 0, 1])
    expect(gnssData.map(g => [g.velN, g.velE, g.velD])).toEqual([
      [10, 20, 3],
      [10, 20, 3],
      [10, 19, 3],
    ])
    expect(correctedCount).toBe(1)
  })
})
