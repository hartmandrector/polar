/**
 * Main-thread client for the polar wind estimator worker: one run at a time,
 * a new run cancels the previous one (terminates the worker).
 */

import type { WindEstimate, WindEstimatorOptions } from '../gps/wind-estimator'

export interface WindWorkerRequest {
  id: number
  /** TRACK.CSV text */
  track: string
  options: Partial<WindEstimatorOptions>
}

export type WindWorkerResponse =
  | { type: 'result'; id: number; estimate: WindEstimate }
  | { type: 'error'; id: number; message: string }

export class WindEstimatorRunner {
  private worker: Worker | null = null
  private nextId = 1
  private pending: { reject: (e: Error) => void } | null = null

  run(track: string, options: Partial<WindEstimatorOptions> = {}): Promise<WindEstimate> {
    this.cancel()
    if (!this.worker) {
      this.worker = new Worker(new URL('./wind-estimator-worker.ts', import.meta.url), { type: 'module' })
    }
    const worker = this.worker
    const id = this.nextId++
    return new Promise<WindEstimate>((resolve, reject) => {
      this.pending = { reject }
      worker.onmessage = (ev: MessageEvent<WindWorkerResponse>) => {
        const msg = ev.data
        if (msg.id !== id) return
        this.pending = null
        if (msg.type === 'error') reject(new Error(msg.message))
        else resolve(msg.estimate)
      }
      worker.onerror = (ev: ErrorEvent) => {
        this.pending = null
        reject(new Error(ev.message || 'wind estimator worker error'))
      }
      worker.postMessage({ id, track, options } satisfies WindWorkerRequest)
    })
  }

  cancel(): void {
    if (!this.pending) return
    const { reject } = this.pending
    this.pending = null
    this.worker?.terminate()
    this.worker = null
    reject(new Error('wind estimate cancelled'))
  }
}
