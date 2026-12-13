/**
 * Capture Session State — Full scene configuration for Playwright automation
 * 
 * Serialized as JSON, transferred to the Playwright capture server.
 * Playwright navigates to GPS viewer with ?capture=<base64> or posts CAPTURE_INIT
 * with this state, and the viewer auto-configures everything.
 */

export type OverlayMode = 'none' | 'data' | 'start'

export interface GPSDisplayOptions {
  forcesVisible: boolean
  rotationRatesVisible: boolean
  rotationAccelsVisible: boolean
  accelBallVisible: boolean
  positionTrailsVisible: boolean
  windVectorVisible: boolean
}

export interface CaptureSessionState extends Partial<GPSDisplayOptions> {
  /** Schema version */
  version: 1

  /** Track file path relative to public/ (e.g. "07-29-25/TRACK.CSV") */
  trackPath: string

  /** Head sensor fused CSV path relative to public/ (null = no sensor data) */
  sensorPath: string | null

  /** Head sensor time offset (seconds) — auto-computed or manual */
  headTimeOffset: number

  /** Head model source; 'eskf' re-runs the in-app ESKF from eskfSensorPath (or SENSOR.CSV beside the track) */
  headSource?: 'fused' | 'camera' | 'eskf'

  /** Raw SENSOR.CSV path relative to public/ for the in-app ESKF (null/absent = auto-detect beside the track) */
  eskfSensorPath?: string | null

  /** Manual ESKF GPS shift (s) on top of the automatic $TIME sync (absent = per-track saved value / 0) */
  eskfGpsShift?: number

  /** Canopy estimator: trim offset degrees */
  trimOffset: number

  /** Roll method: 'aero' | 'coordinated' | 'full' | 'blended' */
  rollMethod: string

  /** Legacy data-overlay toggle; overlayMode takes precedence when present. */
  displayOverlays: boolean
  /** Text overlay selection; absent = legacy displayOverlays boolean. */
  overlayMode?: OverlayMode

  /** Show control solver output */
  controlSolver: boolean

  /** Axis helpers mode: 'none' | 'frame' | 'all' */
  axisHelpers: string

  /** Hide the GLB model */
  glbHidden?: boolean

  /** Lock inertial camera azimuth to GPS velocity heading each frame */
  headingLock?: boolean
  headingLockReverse?: boolean

  /** Deploy timing overrides [s]: line stretch shift, PC toss lead (0 = auto) */
  deployLsOffset?: number
  deployPcLead?: number

  /** Wind source: 'none' | 'url' | 'cloudbase' (live pull) | 'filter' | 'polarfit' (estimated on demand) | 'auto' (in-browser polar estimator); absent = 'url' if windParam else 'none' */
  windSource?: string
  /** CloudBASE track id for the 'cloudbase' source (else read from a cached cloudbase-wind.json) */
  cbTrackId?: string | null

  /** Wind text for the 'url' source, same format as ?wind= ("N,E,D" or "t@N,E,D;...") */
  windParam?: string | null

  /** Keyframe mode enabled */
  keyframeEnabled: boolean

  /** Full keyframe data (camera keyframes + capture range) */
  keyframes: {
    version: 1
    inertial: { t: number; position: [number, number, number]; zoom: number }[]
    body: { t: number; position: [number, number, number]; zoom: number }[]
    captureStart: number | null
    captureEnd: number | null
  }

  /** Capture parameters */
  capture: {
    frameRate: number
    startTime: number
    endTime: number
    totalFrames: number
    flightDate: string
  }
}
