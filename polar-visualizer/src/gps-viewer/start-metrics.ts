import type { GPSProcessedPoint } from '../gps/types'
import type { ExitEstimate } from './exit-detector'

type MetricPoint = Pick<GPSProcessedPoint, 't' | 'posN' | 'posE' | 'posD' | 'velN' | 'velE' | 'velD'>

interface MetricSample {
  t: number
  x: number
  y: number
  speed: number
}

/** x/y in meters (y up), speed in m/s, t in seconds since exit. */
export interface StartMetricValue extends MetricSample {
  reached: boolean
}

export interface StartMetricsSnapshot {
  time: number
  speed: number
  beforeExit: boolean
  first11: StartMetricValue
  cross11: StartMetricValue
  feather: StartMetricValue
}

function interpolate(a: MetricSample, b: MetricSample, fraction: number): MetricSample {
  return {
    t: a.t + (b.t - a.t) * fraction,
    x: a.x + (b.x - a.x) * fraction,
    y: a.y + (b.y - a.y) * fraction,
    speed: a.speed + (b.speed - a.speed) * fraction,
  }
}

/** CloudBASE start geometry on Polar's smoothed, exit-relative NED positions. */
export class StartMetrics {
  private readonly samples: MetricSample[]
  private readonly exit: MetricSample
  private first11: MetricSample | null = null
  private cross11: MetricSample | null = null
  private feather: MetricSample | null = null

  constructor(points: readonly { processed: MetricPoint }[], exit: Pick<ExitEstimate, 'pushOffIndex'>) {
    const origin = points[exit.pushOffIndex]?.processed
    if (!origin) throw new Error('Start metrics require a valid exit point')

    this.samples = points.map(({ processed: p }) => ({
      t: p.t,
      x: Math.hypot(p.posN - origin.posN, p.posE - origin.posE),
      y: origin.posD - p.posD,
      speed: Math.hypot(p.velN, p.velE, p.velD),
    }))
    this.exit = this.samples[exit.pushOffIndex]

    for (let i = exit.pushOffIndex + 1; i < points.length; i++) {
      const p = points[i].processed
      const current = this.samples[i]
      const previous = this.samples[i - 1]
      const drop = -current.y

      // CloudBASE ignores the first 5 m so standing/push-off cannot count as 1:1.
      if (!this.first11 && drop > 5 && p.velD > 0 && Math.hypot(p.velN, p.velE) >= p.velD) {
        this.first11 = current
      }

      const gap = current.x + current.y
      const previousGap = previous.x + previous.y
      if (!this.cross11 && drop > 5 && gap >= 0) {
        this.cross11 = previousGap < 0
          ? interpolate(previous, current, -previousGap / (gap - previousGap))
          : current
      }

      if (!this.feather && drop >= 200 && -previous.y < 200) {
        this.feather = interpolate(previous, current, (-200 - previous.y) / (current.y - previous.y))
      }
    }
  }

  at(index: number, fraction = 0): StartMetricsSnapshot {
    const current = this.samples[index]
    const next = this.samples[Math.min(index + 1, this.samples.length - 1)]
    const live = interpolate(current, next, fraction)
    const beforeExit = live.t < this.exit.t
    const metric = (event: MetricSample | null): StartMetricValue => {
      const reached = event !== null && live.t >= event.t
      const value = reached ? event : beforeExit ? { ...this.exit, speed: 0 } : live
      return { ...value, t: Math.max(0, value.t - this.exit.t), reached }
    }
    return {
      time: Math.max(0, live.t - this.exit.t),
      speed: live.speed,
      beforeExit,
      first11: metric(this.first11),
      cross11: metric(this.cross11),
      feather: metric(this.feather),
    }
  }
}
