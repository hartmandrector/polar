/**
 * GPS Viewer — PNG Capture Handler
 * 
 * Listens for postMessage commands from playwright-capture to render
 * individual frames at exact timestamps with full output interpolation.
 * 
 * Protocol:
 *   CAPTURE_INIT  → CAPTURE_READY   (negotiate frame range)
 *   REQUEST_FRAME → FRAME_READY     (render + signal)
 *   CAPTURE_ABORT                    (cancel)
 */

import type { GPSPipelinePoint } from '../gps/types'
import type { CaptureSessionState } from './capture-session'

export interface CaptureCallbacks {
  /** Render frame at time t with interpolation fraction between indices */
  renderFrame: (index: number, fraction: number) => void
  /** Get flight time boundaries from flight computer modes */
  getFlightBounds: () => { startTime: number; endTime: number }
}

export class CaptureHandler {
  private points: GPSPipelinePoint[] = []
  private frameRate = 60
  private startTime = 0
  private endTime = 0
  private totalFrames = 0
  private active = false
  private statusEl: HTMLElement | null = null
  private frameCountEl: HTMLElement | null = null
  private flightDate: string = ''

  constructor(private callbacks: CaptureCallbacks) {
    window.addEventListener('message', this.onMessage)
  }

  setData(points: GPSPipelinePoint[], flightDate?: string) {
    this.points = points
    if (flightDate) this.flightDate = flightDate
    ;(window as any).__dataLoaded = true
  }

  bindUI(statusEl: HTMLElement, frameCountEl: HTMLElement) {
    this.statusEl = statusEl
    this.frameCountEl = frameCountEl
  }

  private onMessage = (e: MessageEvent) => {
    const d = e.data
    if (!d || typeof d.type !== 'string') return

    switch (d.type) {
      case 'CAPTURE_INIT':
        this.handleInit(d)
        break
      case 'REQUEST_FRAME':
        this.handleFrame(d.frame)
        break
      case 'CAPTURE_ABORT':
        this.active = false
        this.updateStatus('Aborted')
        break
    }
  }

  private handleInit(d: any) {
    // Priority: CAPTURE_INIT message → URL params → getFlightBounds() auto-detect
    const url = new URL(window.location.href)
    const urlStart = url.searchParams.get('startTime')
    const urlEnd = url.searchParams.get('endTime')
    const urlRate = url.searchParams.get('frameRate')
    const urlFrames = url.searchParams.get('totalFrames')

    this.frameRate = d.frameRate || (urlRate ? Number(urlRate) : 60)

    const bounds = this.callbacks.getFlightBounds()
    this.startTime = d.startTime ?? (urlStart ? Number(urlStart) : bounds.startTime)
    this.endTime = d.endTime ?? (urlEnd ? Number(urlEnd) : bounds.endTime)
    this.totalFrames = urlFrames
      ? Number(urlFrames)
      : Math.ceil((this.endTime - this.startTime) * this.frameRate)
    this.active = true

    this.updateStatus('Ready')
    this.updateFrameCount(0)

    window.postMessage({
      type: 'CAPTURE_READY',
      totalFrames: this.totalFrames,
      startTime: this.startTime,
      endTime: this.endTime,
      frameRate: this.frameRate,
    }, '*')

    // Also set on window for playwright waitForFunction
    ;(window as any).__captureReady = {
      totalFrames: this.totalFrames,
      startTime: this.startTime,
      endTime: this.endTime,
    }
  }

  private handleFrame(frame: number) {
    if (!this.active || this.points.length === 0) return

    const t = this.startTime + frame / this.frameRate
    const { index, fraction } = this.findIndexFraction(t)

    // Render the interpolated frame
    this.callbacks.renderFrame(index, fraction)

    // Signal frame is ready
    ;(window as any).__lastRenderedFrame = frame
    window.postMessage({ type: 'FRAME_READY', frame }, '*')

    this.updateStatus('Capturing')
    this.updateFrameCount(frame)
  }

  /**
   * Find the bracketing index and interpolation fraction for time t.
   * Returns { index, fraction } where fraction ∈ [0, 1) between index and index+1.
   */
  private findIndexFraction(t: number): { index: number; fraction: number } {
    const pts = this.points
    if (pts.length === 0) return { index: 0, fraction: 0 }

    // Binary search for the last point with t <= target
    let lo = 0, hi = pts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (pts[mid].processed.t <= t) lo = mid
      else hi = mid - 1
    }

    const index = lo
    if (index >= pts.length - 1) return { index: pts.length - 1, fraction: 0 }

    const t0 = pts[index].processed.t
    const t1 = pts[index + 1].processed.t
    const dt = t1 - t0
    const fraction = dt > 0 ? Math.min(1, Math.max(0, (t - t0) / dt)) : 0

    return { index, fraction }
  }

  /**
   * Build a complete URL with all session state as query params.
   * Playwright navigates to this URL to replicate the exact scene.
   */
  private buildCaptureUrl(session: CaptureSessionState | null): string {
    const base = new URL('/gps.html', window.location.origin)
    if (!session) {
      // Fallback: just pass current URL
      return window.location.href
    }

    if (session.trackPath) base.searchParams.set('track', session.trackPath)
    if (session.sensorPath) {
      base.searchParams.set('sensor', session.sensorPath)
      base.searchParams.set('headOffset', session.headTimeOffset.toFixed(2))
    }
    if (session.eskfSensorPath) base.searchParams.set('eskfSensor', session.eskfSensorPath)
    if (session.eskfSensorPath) base.searchParams.set('gpsShift', String(session.eskfGpsShift ?? 0))
    if (session.headSource) base.searchParams.set('head', session.headSource)
    base.searchParams.set('trim', String(session.trimOffset))
    base.searchParams.set('roll', session.rollMethod)
    const overlayMode = session.overlayMode ?? (session.displayOverlays ? 'data' : 'none')
    base.searchParams.set('overlays', overlayMode === 'start' ? 'start' : overlayMode === 'data' ? '1' : '0')
    base.searchParams.set('forces', session.forcesVisible === false ? '0' : '1')
    base.searchParams.set('rotationRates', session.rotationRatesVisible === false ? '0' : '1')
    base.searchParams.set('rotationAccels', session.rotationAccelsVisible === false ? '0' : '1')
    base.searchParams.set('accelBall', session.accelBallVisible === false ? '0' : '1')
    base.searchParams.set('trails', session.positionTrailsVisible === false ? '0' : '1')
    base.searchParams.set('windVector', session.windVectorVisible === false ? '0' : '1')
    base.searchParams.set('solver', session.controlSolver ? '1' : '0')
    base.searchParams.set('axis', session.axisHelpers)
    base.searchParams.set('glb', session.glbHidden ? '0' : '1')
    base.searchParams.set('headingLock', session.headingLock ? '1' : '0')
    base.searchParams.set('headingLockReverse', session.headingLockReverse ? '1' : '0')
    if (session.deployLsOffset) base.searchParams.set('lsOffset', String(session.deployLsOffset))
    if (session.deployPcLead) base.searchParams.set('pcLead', String(session.deployPcLead))
    if (session.windSource) base.searchParams.set('windSource', session.windSource)
    if (session.windParam) base.searchParams.set('wind', session.windParam)
    if (session.cbTrackId) base.searchParams.set('cbTrack', session.cbTrackId)
    if (new URLSearchParams(window.location.search).get('headMotion') === '1') base.searchParams.set('headMotion', '1')
    base.searchParams.set('kf', session.keyframeEnabled ? '1' : '0')

    // Keyframes as base64 JSON (includes captureStart/captureEnd)
    if (session.keyframes) {
      const kfJson = JSON.stringify(session.keyframes)
      base.searchParams.set('keyframes', btoa(kfJson))
    }

    // Explicit start/end times for Playwright (from keyframe capture range or flight bounds)
    if (session.capture) {
      base.searchParams.set('startTime', String(session.capture.startTime))
      base.searchParams.set('endTime', String(session.capture.endTime))
      base.searchParams.set('frameRate', String(session.capture.frameRate))
      base.searchParams.set('totalFrames', String(session.capture.totalFrames))
    }

    return base.toString()
  }

  /** True if the dev server serves `/<path>` as a data file (not Vite's SPA HTML fallback) */
  private async isServed(path: string): Promise<boolean> {
    try {
      const resp = await fetch(`/${path}`, { method: 'HEAD' })
      return resp.ok && !(resp.headers.get('content-type') || '').includes('html')
    } catch {
      return false
    }
  }

  /** Trigger capture externally (from UI button) */
  async startCapture() {
    if (this.points.length === 0) {
      this.updateStatus('No data loaded')
      return
    }

    // Playwright reloads the track from the URL, so it must be reachable under public/.
    // A dragged-in file only knows its bare name — stop here instead of failing 60 s later.
    const trackPath: string | undefined = (window as any).__getCaptureSession?.()?.trackPath
    if (trackPath && !(await this.isServed(trackPath))) {
      this.updateStatus(`/${trackPath} not served — open with ?track=<folder>/TRACK.CSV`)
      return
    }

    const bounds = this.callbacks.getFlightBounds()
    this.startTime = bounds.startTime
    this.endTime = bounds.endTime
    this.frameRate = 60
    this.totalFrames = Math.ceil((this.endTime - this.startTime) * this.frameRate)
    this.active = true

    this.updateStatus('Waiting for playwright...')
    this.updateFrameCount(0)

    // Build flight metadata for folder naming
    const dateStr = this.flightDate || new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)

    // POST to playwright-capture server to start the capture
    // Include full session state so Playwright can auto-configure a fresh instance
    const sessionState = (window as any).__getCaptureSession?.()
    if (sessionState) {
      sessionState.capture = {
        frameRate: this.frameRate,
        startTime: this.startTime,
        endTime: this.endTime,
        totalFrames: this.totalFrames,
        flightDate: dateStr,
      }
    }

    // Build complete capture URL with all current state as params
    const captureUrl = this.buildCaptureUrl(sessionState)

    fetch('http://localhost:3333/capture-polar', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        totalFrames: this.totalFrames,
        frameRate: this.frameRate,
        startTime: this.startTime,
        endTime: this.endTime,
        flightDate: dateStr,
        url: captureUrl,
        session: sessionState ?? null,
      }),
    }).then(r => {
      if (!r.ok) this.updateStatus('Server error')
    }).catch(() => {
      this.updateStatus('Cannot reach capture server (port 3333)')
    })
  }

  private updateStatus(text: string) {
    if (this.statusEl) this.statusEl.textContent = text
  }

  private updateFrameCount(frame: number) {
    if (this.frameCountEl) {
      this.frameCountEl.textContent = `${frame} / ${this.totalFrames}`
    }
  }

  dispose() {
    window.removeEventListener('message', this.onMessage)
  }
}
