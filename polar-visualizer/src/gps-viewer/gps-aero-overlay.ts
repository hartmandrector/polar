/**
 * GPS Aero Overlay — Force vectors + moment arcs from segment model
 *
 * Evaluates the segment aero model at GPS-derived flight conditions,
 * renders per-segment lift/drag/sideforce arrows, velocity arrows,
 * and moment arcs (curved arrows for p-dot, q-dot, r-dot).
 *
 * Pass 1: neutral controls → shows what aero predicts at measured state.
 * Pass 2 (future): back-solve controls from measured vs predicted acceleration.
 */

import * as THREE from 'three'
import {
  evaluateAeroForcesDetailed,
  computeWindFrameNED,
  defaultControls,
  type SegmentAeroResult,
  type SystemForces,
  type Vec3NED,
} from '../polar/aero-segment'
import type { AeroSegment, SegmentControls } from '../polar/continuous-polar'
import type { GPSPipelinePoint } from '../gps/types'
import { bodyToInertialQuat, nedToThreeJS, threeJSToNed } from '../viewer/frames'
import { CurvedArrow } from '../viewer/curved-arrow'
import { CMArrow } from '../viewer/cm-arrow'
import type { AxisMoments, CanopyControlMap } from './moment-types'
import { solveControlInputs, solveCanopyControls, type ControlInversionConfig, type ControlInversionResult, type CanopyControlResult, type CanopyControlConstraint } from './control-solver'
import type { InertiaComponents } from '../polar/inertia'

// ─── Configuration ──────────────────────────────────────────────────────────

/** Force arrow scale: Newtons → scene meters */
const FORCE_SCALE = 0.003
/** Velocity arrow scale: m/s → scene meters */
const VEL_SCALE = 0.08
/** Extra multiplier applied to canopy-mode force/velocity arrows so they
 *  remain visible behind the canopy mesh. */
const CANOPY_VEC_BOOST = 1.5
/** Moment arc scale: N·m → radians of arc sweep (matches main viewer) */
const TORQUE_SCALE = 0.002  // (reserved for future torque decomposition)
/** Minimum arrow length to render (avoids clutter) */
const MIN_ARROW = 0.02

// Arrow colors
const COL_LIFT  = 0x00ff88
const COL_DRAG  = 0xff4444
const COL_SIDE  = 0xffff44
const COL_VEL   = 0x44aaff
const COL_MX    = 0xff6644  // roll — angular velocity (outer)
const COL_MY    = 0x44ff66  // pitch — angular velocity (outer)
const COL_MZ    = 0x6644ff  // yaw — angular velocity (outer)
// Angular acceleration arc colors — paler versions (inner arcs)
const COL_ACCEL_P = 0xffbb88  // roll accel (pale orange)
const COL_ACCEL_Q = 0x88ffbb  // pitch accel (pale green)
const COL_ACCEL_R = 0xbb88ff  // yaw accel (pale purple)

// ─── Types ──────────────────────────────────────────────────────────────────

import type { MassSegment } from '../polar/continuous-polar'

interface SegmentArrows {
  lift: THREE.ArrowHelper
  drag: THREE.ArrowHelper
  side: THREE.ArrowHelper
  vel: THREE.ArrowHelper
}

export interface AeroOverlayConfig {
  segments: AeroSegment[]
  cgMeters: Vec3NED
  height: number       // reference height for denormalization
  mass: number
  rho?: number
  inertia?: InertiaComponents
  /** System reference area [m²] for CL/CD normalization in the joint α solve. */
  sRef?: number
  /** Inertia mass segments (used by the mass-point overlay). */
  inertiaMassSegments?: MassSegment[]
  /** Weight-only segments for CG marker (typically excludes buoyant air mass). */
  massSegments?: MassSegment[]
  /** CG offset forward of GLB bbox centre, as a fraction of body length.
   *  Used by the mass-point overlay to align its CG sphere with the GLB skin's
   *  true CG (sim does the same via applyCgOffset on the inner model). */
  cgOffsetFraction?: number
}

// ─── Aero Overlay ───────────────────────────────────────────────────────────

export class GPSAeroOverlay {
  displayOptions: import('./capture-session').GPSDisplayOptions = {
    forcesVisible: true,
    rotationRatesVisible: true,
    rotationAccelsVisible: true,
    accelBallVisible: true,
    positionTrailsVisible: true,
    windVectorVisible: true,
  }
  private group: THREE.Group
  private segArrows: SegmentArrows[] = []
  /** Per-segment CM (pitching moment) arcs at each segment's AC. */
  private cmArrows: CMArrow[] = []
  private momentGroup: THREE.Group  // sub-group for body-frame rotation
  private rollArc: CurvedArrow
  private pitchArc: CurvedArrow
  private yawArc: CurvedArrow
  // Body rate arcs (angular velocity — what the wingsuit is actually doing)
  private pitchRateArc: CurvedArrow
  private yawRateArc: CurvedArrow
  private rollRateArc: CurvedArrow
  private netForceArrow: THREE.ArrowHelper
  private accelBall: THREE.Mesh
  private config: AeroOverlayConfig | null = null
  private controls: SegmentControls = defaultControls()

  /** Deploy fraction (0–1) — scales segment positions horizontally (span-wise) */
  deployFraction = 1.0

  /**
   * Displacement of the overlay's geometry from the pilot CG, in the overlay's body
   * axes [m] (canopy origin offset during the post-line-stretch lerp; zero in flight).
   * Shifts the segment lever arms; callers also shift the draw origin (modelPos).
   */
  canopyDisplacementNED: Vec3NED = { x: 0, y: 0, z: 0 }

  /**
   * Orientation of the overlay axes in the displayed frame (overrides the roll/theta/psi
   * or body-frame identity default). Used while the canopy lerps to its attitude after
   * line stretch. `inertialQuat` is the same axes' inertial orientation (for the accel ball).
   */
  axesQuat?: THREE.Quaternion
  inertialQuat?: THREE.Quaternion

  /**
   * Prescribed body→inertial attitude of the rendered pilot (ground standing, exit lean /
   * push-off), where the pose is not the one the GPS aero extraction solved. When set, the
   * body airflow is the wind-corrected air velocity rotated into these axes (α, β follow,
   * incl. reverse flow) instead of being rebuilt from the extracted α with β = 0.
   */
  attitudeQuat?: THREE.Quaternion

  /** When true, skip body-to-inertial rotation (vectors stay in body frame) */
  bodyFrame = false
  /** When true, use canopy brake solver instead of wingsuit throttle solver */
  canopyMode = false
  /** Canopy solver control constraint */
  canopyConstraint: CanopyControlConstraint = 'auto'

  /** Last computed moment breakdown (for external consumers like MomentInset) */
  lastMoments: AxisMoments = {
    pitch: { aero: 0, pilot: 0, gyro: 0, net: 0 },
    roll:  { aero: 0, pilot: 0, gyro: 0, net: 0 },
    yaw:   { aero: 0, pilot: 0, gyro: 0, net: 0 },
  }

  /** Last solved control inputs (Pass 2) — wingsuit shape */
  lastControls: { pitch: number; roll: number; yaw: number; dirty: number } = { pitch: 0, roll: 0, yaw: 0, dirty: 0 }
  /** Last solved canopy controls (Pass 2) — brake/riser shape */
  lastCanopyControls: { brakeLeft: number; brakeRight: number; frontRiserLeft: number; frontRiserRight: number } = { brakeLeft: 0, brakeRight: 0, frontRiserLeft: 0, frontRiserRight: 0 }
  /** Per-control moment mapping (which controls drive which axes) */
  lastCanopyControlMap: CanopyControlMap | null = null
  lastConverged = false

  /** Full SegmentControls from last solver pass (for polar sweep) */
  lastSolvedSegmentControls: SegmentControls = defaultControls()

  /** Per-segment results evaluated with solved controls (for CP-adjusted arrow positions) */
  private controlledPerSegment: import('../polar/aero-segment').SegmentAeroResult[] | null = null
  /** Last converged controlled per-segment (held through non-converged frames) */
  private lastConvergedPerSegment: import('../polar/aero-segment').SegmentAeroResult[] | null = null

  /** Enable Pass 2 control inversion (requires inertia in config) */
  enableControlSolver = false

  constructor(scene: THREE.Scene) {
    this.group = new THREE.Group()
    this.group.name = 'aero-overlay'
    scene.add(this.group)

    // Net force arrow (white, from CG) — hidden, replaced by accel ball
    this.netForceArrow = new THREE.ArrowHelper(
      new THREE.Vector3(0, 1, 0), new THREE.Vector3(), 1, 0xffffff, 0.08, 0.04,
    )
    this.netForceArrow.visible = false
    this.group.add(this.netForceArrow)

    // Acceleration ball — white sphere scaled by total 3D acceleration magnitude
    const accelGeo = new THREE.SphereGeometry(1, 16, 12)
    const accelMat = new THREE.MeshPhongMaterial({ color: 0xffffff, transparent: true, opacity: 0.85 })
    this.accelBall = new THREE.Mesh(accelGeo, accelMat)
    this.accelBall.visible = false
    this.group.add(this.accelBall)

    // Moment arcs — CurvedArrow with TubeGeometry + arrowheads
    // Axes match main viewer convention: pitch='x', yaw='y', roll='z' (Three.js body frame)
    this.momentGroup = new THREE.Group()
    this.momentGroup.name = 'moment-arcs'
    this.group.add(this.momentGroup)

    // Angular velocity arcs (outer, r=1.2) — what the body is doing rotationally
    this.pitchArc = new CurvedArrow('x', COL_MY, 'gps-pitch-omega', { radius: 1.2 })
    this.yawArc   = new CurvedArrow('y', COL_MZ, 'gps-yaw-omega',   { radius: 1.2 })
    this.rollArc  = new CurvedArrow('z', COL_MX, 'gps-roll-omega',  { radius: 1.2 })

    // Angular acceleration arcs (inner, r=0.9) — derivative of body rates (ṗ, q̇, ṙ)
    this.pitchRateArc = new CurvedArrow('x', COL_ACCEL_Q, 'gps-pitch-accel', { radius: 0.9 })
    this.yawRateArc   = new CurvedArrow('y', COL_ACCEL_R, 'gps-yaw-accel',   { radius: 0.9 })
    this.rollRateArc  = new CurvedArrow('z', COL_ACCEL_P, 'gps-roll-accel',  { radius: 0.9 })

    this.momentGroup.add(
      this.pitchArc, this.yawArc, this.rollArc,
      this.pitchRateArc, this.yawRateArc, this.rollRateArc,
    )
  }

  /** Set the aero model configuration (segments, CG, etc.) */
  setConfig(config: AeroOverlayConfig) {
    this.config = config
    this.rebuildSegmentArrows()
  }

  /** Set control inputs (for future Pass 2 — default is neutral) */
  setControls(controls: SegmentControls) {
    this.controls = controls
  }

  private rebuildSegmentArrows() {
    // Remove old arrows
    for (const sa of this.segArrows) {
      this.group.remove(sa.lift, sa.drag, sa.side, sa.vel)
      sa.lift.dispose(); sa.drag.dispose(); sa.side.dispose(); sa.vel.dispose()
    }
    this.segArrows = []
    // Remove old CM arrows
    for (const arc of this.cmArrows) {
      this.group.remove(arc)
      arc.dispose()
    }
    this.cmArrows = []

    if (!this.config) return

    for (let i = 0; i < this.config.segments.length; i++) {
      const lift = new THREE.ArrowHelper(new THREE.Vector3(0, 1, 0), new THREE.Vector3(), 1, COL_LIFT, 0.06, 0.03)
      const drag = new THREE.ArrowHelper(new THREE.Vector3(0, 1, 0), new THREE.Vector3(), 1, COL_DRAG, 0.06, 0.03)
      const side = new THREE.ArrowHelper(new THREE.Vector3(0, 1, 0), new THREE.Vector3(), 1, COL_SIDE, 0.06, 0.03)
      const vel  = new THREE.ArrowHelper(new THREE.Vector3(0, 1, 0), new THREE.Vector3(), 1, COL_VEL,  0.04, 0.02)
      lift.visible = drag.visible = side.visible = vel.visible = false
      this.group.add(lift, drag, side, vel)
      this.segArrows.push({ lift, drag, side, vel })

      const seg = this.config.segments[i]
      const cmArc = new CMArrow(`gps-seg-${seg.name}-cm`)
      cmArc.visible = false
      this.group.add(cmArc)
      this.cmArrows.push(cmArc)
    }
  }

  /** Optional aero angle overrides (e.g. canopy estimator provides its own AOA/orientation) */
  aeroOverrides?: { aoa: number; roll: number; theta: number; psi: number }

  /**
   * Update the overlay for a GPS data point.
   * Evaluates segment model at the measured flight condition.
   */
  update(pt: GPSPipelinePoint, modelPos: THREE.Vector3) {
    if (!this.config) {
      this.hideAll()
      return
    }

    const cfg = this.config
    const rho = pt.processed.rho ?? cfg.rho ?? 1.225
    // Canopy displaced from the pilot (just after line stretch): segment lever arms
    // r = seg + d − cg, so ω×r uses the displaced position
    const d = this.canopyDisplacementNED
    const cg: Vec3NED = { x: cfg.cgMeters.x - d.x, y: cfg.cgMeters.y - d.y, z: cfg.cgMeters.z - d.z }

    const V = pt.processed.airspeed
    const ov = this.aeroOverrides
    const attitude = ov ? undefined : this.attitudeQuat
    let alpha: number, beta: number, bodyVel: Vec3NED
    if (attitude) {
      // Prescribed pose: rotate the inertial air velocity into the body axes
      const air = { x: pt.processed.airN, y: pt.processed.airE, z: pt.processed.airD }
      bodyVel = threeJSToNed(nedToThreeJS(air).applyQuaternion(attitude.clone().invert()))
      alpha = Math.atan2(bodyVel.z, bodyVel.x)
      beta = V > 1e-6 ? Math.asin(Math.max(-1, Math.min(1, bodyVel.y / V))) : 0
    } else {
      // Build body velocity from GPS airspeed + extracted α
      // u = V·cos(α)·cos(β), v = V·sin(β), w = V·sin(α)·cos(β)
      alpha = ov?.aoa ?? pt.aero.aoa       // radians
      beta = 0                   // TODO: sideslip from pipeline when available
      bodyVel = {
        x: V * Math.cos(alpha) * Math.cos(beta),
        y: V * Math.sin(beta),
        z: V * Math.sin(alpha) * Math.cos(beta),
      }
    }

    // Body rates from pipeline
    const D2R = Math.PI / 180
    const omega = {
      p: (pt.bodyRates?.p ?? 0) * D2R,
      q: (pt.bodyRates?.q ?? 0) * D2R,
      r: (pt.bodyRates?.r ?? 0) * D2R,
    }

    // Evaluate segment model with trim-baseline controls so arrow forces match
    // the solver's neutral pass.  Wingsuit trim baseline = hipCamber 0.30, legBend 0.80
    // (matches gamepad slider neutral and ControlInversionConfig defaults).
    // Canopy uses true defaults.
    this.controls = defaultControls()
    if (!this.canopyMode) {
      this.controls.hipCamber = 0.30
      this.controls.legBend = 0.80
    } else {
      // Canopy area / span / chord / lever arms follow the slider-driven deploy fraction
      this.controls.deploy = this.deployFraction
      // Segment positions/areas are written by getCoeffs and read at the start of the next
      // eval (and the solver passes leave them at their own deploy): prime them to this
      // frame's deploy so the arrows and lever arms below are current.
      evaluateAeroForcesDetailed(cfg.segments, cg, cfg.height, bodyVel, omega, this.controls, rho)
    }
    const result = evaluateAeroForcesDetailed(
      cfg.segments, cg, cfg.height,
      bodyVel, omega, this.controls, rho,
    )

    // ── Control solver (for readout/moments only, does not affect arrows) ──
    // The solver calls evaluateAeroForcesDetailed many times with the SAME
    // segment objects.  getCoeffs() mutates seg.position.y and seg.orientation
    // based on control inputs.  With CONTROL_CLAMP up to 2000, yaw shifts can
    // push position.y tens of meters off, and those mutations persist on the
    // segment objects.  evaluateAeroForcesDetailed reads seg.position BEFORE
    // calling getCoeffs, so the NEXT frame's neutral eval would pick up the
    // solver's stale mutations → arrows fly away.
    // Fix: snapshot segment state before the solver and restore it after.
    let solverActive = false
    if (this.enableControlSolver && cfg.inertia && pt.bodyRates?.pDot !== undefined) {
      // Save mutable segment state
      const savedState = cfg.segments.map(s => ({
        posY: s.position.y,
        orientation: s.orientation ? { ...s.orientation } : undefined,
      }))

      const solverCfg: ControlInversionConfig = {
        segments: cfg.segments,
        cgMeters: cg,
        height: cfg.height,
        mass: cfg.mass,
        inertia: cfg.inertia,
        rho,
        rollGain: this.canopyMode ? 1.0 : 1.0,
        canopyControlGain: this.canopyMode ? 3.0 : undefined,
        phi: this.canopyMode ? this.aeroOverrides?.roll : undefined,
        theta: this.canopyMode ? this.aeroOverrides?.theta : undefined,
        riserLength: 6.0,
        sRef: cfg.sRef,
      }

      // Dispatch to wingsuit or canopy solver
      let solvedControls: import('../polar/continuous-polar').SegmentControls
      if (this.canopyMode) {
        const sol = solveCanopyControls(pt, solverCfg, undefined, this.canopyConstraint)
        this.lastMoments = sol.moments
        this.lastControls = { pitch: (sol.brakeLeft + sol.brakeRight) / 2, roll: (sol.brakeRight - sol.brakeLeft) / 2, yaw: (sol.frontRiserLeft + sol.frontRiserRight) / 2, dirty: 0 }
        this.lastCanopyControls = { brakeLeft: sol.brakeLeft, brakeRight: sol.brakeRight, frontRiserLeft: sol.frontRiserLeft, frontRiserRight: sol.frontRiserRight }
        this.lastCanopyControlMap = sol.controlMap
        this.lastConverged = sol.converged
        solvedControls = { ...defaultControls(), deploy: this.deployFraction, brakeLeft: sol.brakeLeft, brakeRight: sol.brakeRight, frontRiserLeft: sol.frontRiserLeft, frontRiserRight: sol.frontRiserRight }
      } else {
        const sol = solveControlInputs(pt, solverCfg)
        this.lastMoments = sol.moments
        this.lastControls = { pitch: sol.pitchThrottle, roll: sol.rollThrottle, yaw: sol.yawThrottle, dirty: sol.dirty }
        this.lastConverged = sol.converged
        // Match the solver's trim baseline so the re-evaluation pass below renders
        // segments with the same hipCamber/legBend the solver assumed.
        solvedControls = {
          ...defaultControls(),
          hipCamber: solverCfg.trimHipCamber ?? 0.30,
          legBend: solverCfg.trimLegBend ?? 0.80,
          pitchThrottle: sol.pitchThrottle,
          rollThrottle: sol.rollThrottle,
          yawThrottle: sol.yawThrottle,
          dirty: sol.dirty,
        }
      }
      this.lastSolvedSegmentControls = solvedControls
      solverActive = true

      // Restore segment state so next frame's neutral eval reads clean positions
      cfg.segments.forEach((s, i) => {
        s.position.y = savedState[i].posY
        if (savedState[i].orientation) s.orientation = savedState[i].orientation
      })

      // ── Pass 2b: Re-evaluate with solved controls for CP-adjusted arrow positions ──
      // Snapshot again, evaluate with solved controls, extract CP positions, restore.
      const savedState2 = cfg.segments.map(s => ({
        posY: s.position.y,
        orientation: s.orientation ? { ...s.orientation } : undefined,
      }))
      const controlledResult = evaluateAeroForcesDetailed(
        cfg.segments, cg, cfg.height,
        bodyVel, omega, solvedControls, rho,
      )
      // Store controlled per-segment data for arrow positioning
      this.controlledPerSegment = controlledResult.perSegment
      // Cache on convergence; hold through non-converged frames
      if (this.lastConverged) {
        this.lastConvergedPerSegment = controlledResult.perSegment
      }
      cfg.segments.forEach((s, i) => {
        s.position.y = savedState2[i].posY
        if (savedState2[i].orientation) s.orientation = savedState2[i].orientation
      })
    } else {
      this.controlledPerSegment = null
    }

    // For non-converged frames, fall back to last converged CP positions
    // (avoids jerking arrows back to neutral for 1-2 frame gaps)
    if (this.controlledPerSegment && !this.lastConverged && this.lastConvergedPerSegment) {
      this.controlledPerSegment = this.lastConvergedPerSegment
    }

    // Body-to-world quaternion for rotating vectors into scene frame
    // In body frame mode, use identity (vectors stay in body frame)
    const bodyQuat = this.axesQuat
      ? this.axesQuat.clone()
      : this.bodyFrame
      ? new THREE.Quaternion()
      : attitude
      ? attitude.clone()
      : bodyToInertialQuat(
          ov?.roll ?? pt.aero.roll,
          ov?.theta ?? pt.aero.theta,
          ov?.psi ?? pt.aero.psi,
        )

    // Wind frame directions in body NED — same decomposition as the segment model
    // (drag opposes the airflow, lift ⊥ airflow toward body "up", side = wind × lift)
    const wf = computeWindFrameNED(alpha * 180 / Math.PI, beta * 180 / Math.PI)
    const negWind = { x: -wf.windDir.x, y: -wf.windDir.y, z: -wf.windDir.z }

    // Convert to scene frame
    const liftDirWorld = nedToThreeJS(wf.liftDir).applyQuaternion(bodyQuat).normalize()
    const dragDirWorld = nedToThreeJS(negWind).applyQuaternion(bodyQuat).normalize()
    const sideDirWorld = nedToThreeJS(wf.sideDir).applyQuaternion(bodyQuat).normalize()

    // Per-segment arrows
    for (let i = 0; i < cfg.segments.length && i < this.segArrows.length; i++) {
      const seg = cfg.segments[i]
      const sa = this.segArrows[i]
      const ps = result.perSegment[i]

      // Segment position in world space (body NED → Three.js → world).
      // Deploy scaling (span / chord / chord offset) is already in the segment model
      // via controls.deploy, so positions, areas and forces here are the deployed ones.
      // Use CP offset for aerodynamic surfaces only (not pilot body segments
      // where pitchOffset=90° maps the offset into vertical, pulling arrows to knees)
      const isPilotBody = (seg.pitchOffset_deg ?? 0) > 45
      const cpSrc = (this.controlledPerSegment?.[i]?.forces ?? ps.forces)
      const cpFrac = isPilotBody ? 0.25 : (cpSrc.cp ?? 0.25)
      // CP offset along chord in meters (same math as aero-segment.ts)
      const basePitchRad = -(seg.pitchOffset_deg ?? 0) * Math.PI / 180
      const cpOffsetM = -(cpFrac - 0.25) * seg.chord
      const cpOffX = cpOffsetM * Math.cos(basePitchRad)
      const cpOffZ = cpOffsetM * Math.sin(basePitchRad)
      const segPosNED = {
        x: ps.positionMeters.x + cpOffX,
        y: ps.positionMeters.y,
        z: ps.positionMeters.z + cpOffZ,
      }
      const segPosWorld = nedToThreeJS(segPosNED).applyQuaternion(bodyQuat).add(modelPos)

      const vecScale = this.canopyMode ? CANOPY_VEC_BOOST : 1.0
      const fScale = FORCE_SCALE * vecScale
      const vScale = VEL_SCALE * vecScale

      // Lift
      const liftLen = Math.abs(ps.forces.lift) * fScale
      if (this.displayOptions.forcesVisible && liftLen > MIN_ARROW) {
        const dir = ps.forces.lift >= 0 ? liftDirWorld.clone() : liftDirWorld.clone().negate()
        sa.lift.setDirection(dir)
        sa.lift.setLength(liftLen, 0.06, 0.03)
        sa.lift.position.copy(segPosWorld)
        sa.lift.visible = true
      } else {
        sa.lift.visible = false
      }

      // Drag
      const dragLen = ps.forces.drag * fScale
      if (this.displayOptions.forcesVisible && dragLen > MIN_ARROW) {
        sa.drag.setDirection(dragDirWorld)
        sa.drag.setLength(dragLen, 0.06, 0.03)
        sa.drag.position.copy(segPosWorld)
        sa.drag.visible = true
      } else {
        sa.drag.visible = false
      }

      // Side force
      const sideLen = Math.abs(ps.forces.side) * fScale
      if (this.displayOptions.forcesVisible && sideLen > MIN_ARROW) {
        const dir = ps.forces.side >= 0 ? sideDirWorld.clone() : sideDirWorld.clone().negate()
        sa.side.setDirection(dir)
        sa.side.setLength(sideLen, 0.06, 0.03)
        sa.side.position.copy(segPosWorld)
        sa.side.visible = true
      } else {
        sa.side.visible = false
      }

      // Velocity arrow at segment
      const velNED = ps.localVelocity
      const velThree = nedToThreeJS(velNED).applyQuaternion(bodyQuat)
      const velLen = velThree.length() * vScale
      if (this.displayOptions.forcesVisible && velLen > MIN_ARROW) {
        sa.vel.setDirection(velThree.normalize())
        sa.vel.setLength(velLen, 0.04, 0.02)
        sa.vel.position.copy(segPosWorld)
        sa.vel.visible = true
      } else {
        sa.vel.visible = false
      }

      // CM arrow — positioned at the segment's aerodynamic center (no CP
      // offset).  Rotates with the body via bodyQuat (mirrors main viewer).
      const acNED = {
        x: ps.positionMeters.x,
        y: ps.positionMeters.y,
        z: ps.positionMeters.z,
      }
      const acWorld = nedToThreeJS(acNED).applyQuaternion(bodyQuat).add(modelPos)
      const cmArc = this.cmArrows[i]
      if (cmArc) {
        cmArc.position.copy(acWorld)
        cmArc.quaternion.copy(bodyQuat)
        cmArc.setMoment(ps.forces.moment)
        cmArc.visible = this.displayOptions.rotationAccelsVisible && Math.abs(ps.forces.moment) > 0.01
      }
    }

    // CG position in world space
    const cgWorld = nedToThreeJS(cg).applyQuaternion(bodyQuat).add(modelPos)

    // Net force arrow — hidden (replaced by accel ball)
    this.netForceArrow.visible = false

    // Acceleration ball — fixed radius, position offset from CG by acceleration vector
    // accelN/E/D is inertial NED from GPS pipeline. In body-frame mode we must
    // rotate it into body frame so the ball direction is consistent with the
    // body-fixed view (all other arrows are already body-frame native).
    const ACCEL_BALL_RADIUS = 0.1    // fixed scene-meters radius
    const ACCEL_POS_SCALE  = 0.08   // m/s² → scene meters offset
    const accelNED: Vec3NED = {
      x: pt.processed.accelN,
      y: pt.processed.accelE,
      z: pt.processed.accelD,
    }
    const accelThree = nedToThreeJS(accelNED)
    if (this.bodyFrame) {
      // Rotate inertial acceleration into body frame: q_inv = inverse(body→inertial)
      const inertialToBody = (this.inertialQuat ?? attitude ?? bodyToInertialQuat(
        ov?.roll ?? pt.aero.roll,
        ov?.theta ?? pt.aero.theta,
        ov?.psi ?? pt.aero.psi,
      )).clone().invert()
      accelThree.applyQuaternion(inertialToBody)
      // Overlay axes may sit rotated in the displayed frame (canopy lerp after line stretch)
      if (this.axesQuat) accelThree.applyQuaternion(this.axesQuat)
    }
    const offsetLen = accelThree.length() * ACCEL_POS_SCALE
    if (this.displayOptions.accelBallVisible && offsetLen > 0.005) {
      this.accelBall.scale.setScalar(ACCEL_BALL_RADIUS)
      this.accelBall.position.copy(cgWorld).add(accelThree.normalize().multiplyScalar(offsetLen))
      this.accelBall.visible = true
    } else {
      this.accelBall.visible = false
    }

    // Angular velocity arcs (outer) — ω = (p, q, r) from fixed orientation pass
    // Sign conventions match main viewer (vectors.ts): pitch/yaw negated, roll positive
    // Scale: 120 deg/s fills 3/4 circle (CurvedArrow max = 1.5π)
    const RATE_DEG_SCALE = 1.5 * Math.PI / 120  // ≈ 0.0393 rad per deg/s
    const pSrc = pt.fixed?.p ?? (pt.bodyRates?.p ?? 0)
    const qSrc = pt.fixed?.q ?? (pt.bodyRates?.q ?? 0)
    const rSrc = pt.fixed?.r ?? (pt.bodyRates?.r ?? 0)
    const pArc =  pSrc * RATE_DEG_SCALE
    const qArc = -qSrc * RATE_DEG_SCALE
    const rArc = -rSrc * RATE_DEG_SCALE

    this.pitchArc.setAngle(qArc)
    this.pitchArc.visible = this.displayOptions.rotationRatesVisible && Math.abs(qArc) > 0.005

    this.yawArc.setAngle(rArc)
    this.yawArc.visible = this.displayOptions.rotationRatesVisible && Math.abs(rArc) > 0.005

    this.rollArc.setAngle(pArc)
    this.rollArc.visible = this.displayOptions.rotationRatesVisible && Math.abs(pArc) > 0.005

    // Angular acceleration arcs (inner) — ω̇ = (ṗ, q̇, ṙ) from fixed orientation pass
    // Scale: 200 deg/s² fills 3/4 circle
    const ACCEL_DEG_SCALE = 1.5 * Math.PI / 200  // ≈ 0.0236 rad per deg/s²
    const pDotSrc = pt.fixed?.pDot ?? pt.bodyRates?.pDot ?? 0
    const qDotSrc = pt.fixed?.qDot ?? pt.bodyRates?.qDot ?? 0
    const rDotSrc = pt.fixed?.rDot ?? pt.bodyRates?.rDot ?? 0
    const pDotArc =  pDotSrc * ACCEL_DEG_SCALE
    const qDotArc = -qDotSrc * ACCEL_DEG_SCALE
    const rDotArc = -rDotSrc * ACCEL_DEG_SCALE

    this.pitchRateArc.setAngle(qDotArc)
    this.pitchRateArc.visible = this.displayOptions.rotationAccelsVisible && Math.abs(qDotArc) > 0.005

    this.yawRateArc.setAngle(rDotArc)
    this.yawRateArc.visible = this.displayOptions.rotationAccelsVisible && Math.abs(rDotArc) > 0.005

    this.rollRateArc.setAngle(pDotArc)
    this.rollRateArc.visible = this.displayOptions.rotationAccelsVisible && Math.abs(pDotArc) > 0.005

    // Position moment group at CG and rotate to body orientation
    this.momentGroup.position.copy(cgWorld)
    this.momentGroup.quaternion.copy(bodyQuat)

    // Populate moment breakdown for non-solver path
    if (!solverActive) {
      const mx = result.system.moment.x
      const my = result.system.moment.y
      const mz = result.system.moment.z
      this.lastMoments = {
        roll:  { aero: mx, pilot: 0, gyro: 0, net: mx },
        pitch: { aero: my, pilot: 0, gyro: 0, net: my },
        yaw:   { aero: mz, pilot: 0, gyro: 0, net: mz },
      }
      this.lastControls = { pitch: 0, roll: 0, yaw: 0, dirty: 0 }
      this.lastSolvedSegmentControls = defaultControls()
      this.lastConverged = true
    }
  }

  hide() {
    this.hideAll()
  }

  private hideAll() {
    this.netForceArrow.visible = false
    this.accelBall.visible = false
    for (const sa of this.segArrows) {
      sa.lift.visible = sa.drag.visible = sa.side.visible = sa.vel.visible = false
    }
    for (const arc of this.cmArrows) {
      arc.visible = false
    }
    this.pitchArc.visible = false
    this.yawArc.visible = false
    this.rollArc.visible = false
    this.pitchRateArc.visible = false
    this.yawRateArc.visible = false
    this.rollRateArc.visible = false
  }

  /** Show/hide entire overlay */
  set visible(v: boolean) { this.group.visible = v }
  get visible() { return this.group.visible }
}
