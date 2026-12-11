import { describe, expect, it } from 'vitest'
import { StartMetrics } from '../gps-viewer/start-metrics'

function point(t: number, x: number, drop: number, horizontal: number, vertical: number, east = 0) {
  return {
    processed: {
      t, posN: 1000 + x, posE: 2000 + east, posD: 300 + drop,
      velN: horizontal, velE: 0, velD: vertical,
    },
  }
}

describe('start metrics', () => {
  it('counts from exit and independently freezes the speed and geometric milestones', () => {
    const metrics = new StartMetrics([
      point(99, -1, 0, 0, 0),
      point(100, 0, 0, 0, 0),
      point(101, 2, 8, 4, 12),
      point(102, 12, 20, 20, 20),
      point(104, 60, 40, 30, 15),
      point(110, 200, 220, 40, 20),
      point(115, 300, 300, 50, 20),
    ], { pushOffIndex: 1 })

    expect(metrics.at(0)).toMatchObject({
      time: 0, beforeExit: true,
      first11: { x: 0, y: 0, t: 0, speed: 0, reached: false },
    })
    expect(metrics.at(2, 0.5).first11).toMatchObject({ x: 7, y: -14, t: 1.5, reached: false })
    const first = metrics.at(3).first11
    expect(first).toMatchObject({ x: 12, y: -20, t: 2, reached: true })
    expect(first.speed).toBeCloseTo(Math.hypot(20, 20))
    expect(metrics.at(3, 0.2).cross11.reached).toBe(false)
    const crossed = metrics.at(3, 0.5).cross11
    expect(crossed.reached).toBe(true)
    expect(crossed.x).toBeCloseTo(-crossed.y)
    expect(crossed.t).toBeCloseTo(2 + 2 * 8 / 28)
    const final = metrics.at(6)
    expect(final.first11).toEqual(first)
    expect(final.cross11).toEqual(crossed)
    expect(final.feather).toMatchObject({ y: -200, reached: true })
    expect(final.feather.x).toBeCloseTo(60 + 140 * 160 / 180)
    expect(final.feather.t).toBeCloseTo(4 + 6 * 160 / 180)
    expect(final.time).toBe(15)
    expect(final.speed).toBeCloseTo(Math.hypot(50, 20))
    expect(metrics.at(2).first11.reached).toBe(false)
    expect(metrics.at(2).cross11.reached).toBe(false)
    expect(metrics.at(2).feather.reached).toBe(false)
  })

  it('uses displacement rather than path length, ignores launch noise, and leaves unreached metrics live', () => {
    const metrics = new StartMetrics([
      point(0, 0, 0, 10, 0),
      point(1, 2, 4, 10, 2),
      point(2, 3, 10, 5, 15, 4),
      point(3, 0, 20, 5, 15),
    ], { pushOffIndex: 0 })
    expect(metrics.at(1).first11.reached).toBe(false)
    expect(metrics.at(2).feather.x).toBe(5)
    const last = metrics.at(3)
    expect(last.first11.reached).toBe(false)
    expect(last.cross11.reached).toBe(false)
    expect(last.feather).toMatchObject({ x: 0, y: -20, t: 3, reached: false })
  })

  it('handles exact cross equality and a vertical feather crossing without slope division', () => {
    const metrics = new StartMetrics([
      point(0, 0, 0, 0, 0),
      point(1, 10, 10, 10, 10),
      point(2, 10, 190, 0, 20),
      point(4, 10, 210, 0, 20),
    ], { pushOffIndex: 0 })
    expect(metrics.at(1).cross11).toMatchObject({ x: 10, y: -10, t: 1, reached: true })
    expect(metrics.at(2, 0.49).feather.reached).toBe(false)
    expect(metrics.at(2, 0.5).feather).toMatchObject({ x: 10, y: -200, t: 3, reached: true })
  })
})
