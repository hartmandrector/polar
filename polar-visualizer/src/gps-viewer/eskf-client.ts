/**
 * Main-thread client for the ESKF Web Worker: one run at a time, progress
 * callbacks, cancellation (terminates the worker) and a small result cache
 * keyed by (SENSOR, TRACK, settings) so scrubbing or re-selecting never re-runs it.
 */

import type { PolarEskfResult, PolarEskfSettings } from './eskf-pipeline'
import { DEFAULT_POLAR_ESKF_SETTINGS } from './eskf-pipeline'

export interface EskfSensorInfo {
  firmware: string
  imuCount: number
  imuRate: number
  duration: number
  timeEntries: number
  syncOffsetMs: number
  syncOutliers: number
  hasDeviceQuaternion: boolean
}

export type EskfPhase = 'reading' | 'parsing' | 'sync' | 'replay'

export interface EskfWorkerRequest {
  id: number
  /** SENSOR.CSV as a File/Blob (read inside the worker) or text. */
  sensor: Blob | string
  /** TRACK.CSV text. */
  track: string
  /** GPS pipeline time base; null → first TRACK.CSV fix (same as the pipeline). */
  startEpochMs: number | null
  settings: PolarEskfSettings
}

export type EskfWorkerResponse =
  | { type: 'progress'; id: number; phase: EskfPhase; fraction: number }
  | { type: 'sensor-info'; id: number; info: EskfSensorInfo }
  | { type: 'result'; id: number; result: PolarEskfResult }
  | { type: 'error'; id: number; message: string }

export interface EskfRunCallbacks {
  onProgress?: (phase: EskfPhase, fraction: number) => void
  onSensorInfo?: (info: EskfSensorInfo) => void
}

export class EskfCancelledError extends Error {
  constructor() { super('ESKF run cancelled') }
}

const CACHE_SIZE = 2

export class EskfRunner {
  private worker: Worker | null = null
  private nextId = 1
  private pending: { id: number; reject: (e: Error) => void } | null = null
  private cache = new Map<string, { result: PolarEskfResult; info: EskfSensorInfo | null }>()

  get busy(): boolean { return this.pending !== null }

  /** Runs (or returns the cached result for) the given inputs. Cancels any run in progress. */
  run(
    cacheKey: string,
    request: Omit<EskfWorkerRequest, 'id' | 'settings'> & { settings?: PolarEskfSettings },
    cb: EskfRunCallbacks = {},
  ): Promise<PolarEskfResult> {
    const settings = request.settings ?? DEFAULT_POLAR_ESKF_SETTINGS
    const key = `${cacheKey}|${request.startEpochMs}|${JSON.stringify(settings)}`
    const hit = this.cache.get(key)
    if (hit) {
      if (hit.info) cb.onSensorInfo?.(hit.info)
      return Promise.resolve(hit.result)
    }
    this.cancel()
    const worker = this.ensureWorker()
    const id = this.nextId++
    let info: EskfSensorInfo | null = null
    return new Promise<PolarEskfResult>((resolve, reject) => {
      this.pending = { id, reject }
      worker.onmessage = (ev: MessageEvent<EskfWorkerResponse>) => {
        const msg = ev.data
        if (msg.id !== id) return
        if (msg.type === 'progress') cb.onProgress?.(msg.phase, msg.fraction)
        else if (msg.type === 'sensor-info') { info = msg.info; cb.onSensorInfo?.(msg.info) }
        else {
          this.pending = null
          if (msg.type === 'error') reject(new Error(msg.message))
          else {
            this.cache.set(key, { result: msg.result, info })
            while (this.cache.size > CACHE_SIZE) this.cache.delete(this.cache.keys().next().value!)
            resolve(msg.result)
          }
        }
      }
      worker.onerror = (ev: ErrorEvent) => {
        this.pending = null
        reject(new Error(ev.message || 'ESKF worker error'))
      }
      worker.postMessage({ ...request, id, settings } satisfies EskfWorkerRequest)
    })
  }

  /** Abort the run in progress (if any). Its promise rejects with EskfCancelledError. */
  cancel(): void {
    if (!this.pending) return
    const { reject } = this.pending
    this.pending = null
    this.worker?.terminate()
    this.worker = null
    reject(new EskfCancelledError())
  }

  private ensureWorker(): Worker {
    if (!this.worker) {
      this.worker = new Worker(new URL('./eskf-worker.ts', import.meta.url), { type: 'module' })
    }
    return this.worker
  }
}

/** Cache identity for a SENSOR.CSV File. */
export function fileCacheKey(f: File): string {
  return `${f.name}:${f.size}:${f.lastModified}`
}

/** Cheap identity for TRACK.CSV text. */
export function textCacheKey(text: string): string {
  let h = 0
  for (let i = 0; i < text.length; i += 97) h = (h * 31 + text.charCodeAt(i)) | 0
  return `${text.length}:${h}`
}
