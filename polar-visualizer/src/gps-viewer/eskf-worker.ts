/// <reference lib="webworker" />
/**
 * Web Worker: parse SENSOR.CSV + TRACK.CSV and run the in-app ESKF off the main
 * thread (≈50 s for a 20-min 200 Hz recording). Typed-array results are
 * transferred, not copied. Cancellation = Worker.terminate() from the client.
 */

import { parseSensorCSV } from '../gps/sensor-csv'
import { parseTrackCSV } from '../gps/track-parser'
import { computeSensorTimeSync } from '../gps/time-sync'
import { eskfResultTransferables, runPolarEskf } from './eskf-pipeline'
import type { EskfWorkerRequest, EskfWorkerResponse } from './eskf-client'

const post = (msg: EskfWorkerResponse, transfer: Transferable[] = []) => (self as DedicatedWorkerGlobalScope).postMessage(msg, transfer)

self.onmessage = async (ev: MessageEvent<EskfWorkerRequest>) => {
  const { id, sensor, track, startEpochMs, settings } = ev.data
  try {
    post({ type: 'progress', id, phase: 'reading', fraction: 0 })
    const sensorText = typeof sensor === 'string' ? sensor : await sensor.text()
    post({ type: 'progress', id, phase: 'parsing', fraction: 0 })
    const recording = parseSensorCSV(sensorText)
    const gnss = parseTrackCSV(track).gnssData
    if (gnss.length === 0) throw new Error('TRACK.CSV has no $GNSS fixes (the ESKF needs a FlySight TRACK.CSV).')
    const sync = computeSensorTimeSync(recording.timeEntries)
    post({
      type: 'sensor-info', id,
      info: {
        firmware: recording.firmwareVersion,
        imuCount: recording.imuCount,
        imuRate: recording.imuRate,
        duration: recording.duration,
        timeEntries: recording.timeEntries.length,
        syncOffsetMs: sync.offsetMs,
        syncOutliers: sync.outlierCount,
        hasDeviceQuaternion: recording.deviceQuat !== null,
      },
    })
    const epoch = startEpochMs ?? gnss[0].timestamp
    const result = runPolarEskf(recording, gnss, epoch, settings, (fraction, phase) => {
      post({ type: 'progress', id, phase, fraction })
    })
    post({ type: 'result', id, result }, eskfResultTransferables(result))
  } catch (e) {
    post({ type: 'error', id, message: e instanceof Error ? e.message : String(e) })
  }
}
