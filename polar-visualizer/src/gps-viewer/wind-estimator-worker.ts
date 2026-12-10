/**
 * Web Worker: stage A polar wind estimate (docs/WIND-ESTIMATOR.md §6.2) for a
 * TRACK.CSV, off the main thread (polar tables ~1.5 s + estimate ~2 s).
 */

import { processGPSFile } from '../gps/gps-pipeline'
import { windSamples, windPolarTables } from '../gps/wind-residual'
import { estimateWind } from '../gps/wind-estimator'
import { detectDeployment, holdModeUntilLineStretch } from './deploy-detector'
import type { WindWorkerRequest, WindWorkerResponse } from './wind-estimator-client'

const post = (msg: WindWorkerResponse) => (self as unknown as Worker).postMessage(msg)

self.onmessage = (ev: MessageEvent<WindWorkerRequest>) => {
  const { id, track, options } = ev.data
  try {
    // ground velocities only: the pipeline runs without wind
    const pipe = processGPSFile(track)
    const dep = detectDeployment(pipe.points)
    holdModeUntilLineStretch(pipe.points, dep)
    const samples = windSamples(pipe.points, { lineStretchTime: dep?.lineStretchTime })
    const estimate = estimateWind(samples, options, pipe.startEpochMs, windPolarTables())
    post({ type: 'result', id, estimate })
  } catch (e) {
    post({ type: 'error', id, message: e instanceof Error ? e.message : String(e) })
  }
}
