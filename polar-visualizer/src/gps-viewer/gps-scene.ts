/**
 * GPS Flight Viewer — 3D Scene
 * 
 * Vehicle-at-origin architecture:
 *   - Vehicle model always at (0,0,0)
 *   - World group (trail, etc.) translated so vehicle appears stationary
 *   - OrbitControls around origin for free camera inspection
 *   - Inertial frame: vehicle rotated by body-to-inertial quat
 */

import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { bodyToInertialQuat, nedToThreeJS, threeJSToNed } from '../viewer/frames'
import { GPSAeroOverlay, type AeroOverlayConfig } from './gps-aero-overlay'
import { EulerAxisHelper, BodyRateAxisHelper } from './axis-helper'
import { createWingsuitWireframes, type WingsuitWireframes } from '../viewer/wingsuit-wireframes'
import { createGpsMassOverlay, type GpsMassOverlay } from './gps-mass-overlay'
import { createCellWireframes, type CellWireframes } from '../viewer/cell-wireframes'
import { CANOPY_GEOMETRY } from '../viewer/model-registry'
import type { GPSPipelinePoint } from '../gps/types'
import type { OrientationEKF } from '../kalman/orientation-ekf'
import type { CanopyState } from './canopy-estimator'
import type { DeployReplayTimeline } from './deploy-replay'
import type { ExitEstimate } from './exit-detector'
import { computeExitPose } from './exit-pose'
import { DEPLOY_POSE_PARAMS } from './deploy-pose'
import { GPS_METERS_TO_SCENE, canopyDeployScale } from './deploy-chain'
import { DeploySlider } from './deploy-slider'
import { GPSCanopyTrail } from './gps-canopy-trail'
import { HeadModelRenderer } from './head-renderer'
import type { HeadSensorPoint } from './head-sensor'
import type { CameraSensorPoint, CameraMountOffset } from './camera-sensor'
import { GPSDeployRenderer } from './gps-deploy-renderer'
import { WingsuitBodySwap } from './wingsuit-body-swap'
import { GPSWindVector } from './gps-wind-vector'

const MODEL_PATH = '/models/WSV9.glb'
const CANOPY_PATH = '/models/cp2.gltf'
// GLB model is 3.55 units tall. Visual scale is intentionally ~10% larger
// than physical pilot height (1.875 m) so the mesh "fills out" the aero
// reference points (shoulders/wingtips line up better with the segment
// positions and the canopy fits over the pilot more naturally).
// Physics is unaffected — segment positions still denormalize by massRef =
// 1.875 m in setAeroConfig.
const MODEL_SCALE = 2.06 / 3.55  // ≈ 0.580

export class GPSScene {
  private renderer: THREE.WebGLRenderer
  private scene: THREE.Scene
  private camera: THREE.PerspectiveCamera
  private controls: OrbitControls
  private model: THREE.Group | null = null
  private canopyModel: THREE.Group | null = null
  private deploySlider: DeploySlider | null = null
  private glbHidden = false
  private canopyStates: CanopyState[] = []
  private deployTimeline: DeployReplayTimeline | null = null
    /** Last valid canopy state — used during landing when airspeed drops below estimator threshold */
  private lastValidCanopyState: CanopyState | null = null
  private exitEstimate: ExitEstimate | null = null
  private deployRenderer: GPSDeployRenderer | null = null
  private canvas: HTMLCanvasElement
  private headRenderer: HeadModelRenderer | null = null
  private bodySwap: WingsuitBodySwap | null = null

  // World group — everything that moves relative to the vehicle
  private worldGroup: THREE.Group

  // Trail (child of worldGroup)
  private trail: THREE.Line | null = null
  private trailPositions: THREE.Vector3[] = []

  // Canopy trail (child of worldGroup)
  private canopyTrail: GPSCanopyTrail

  // Data
  private data: GPSPipelinePoint[] = []
  private currentIndex = 0
  private currentFraction = 0

  // Aero overlay
  private aeroOverlay: GPSAeroOverlay
  private canopyAeroOverlay: GPSAeroOverlay
  private windVector: GPSWindVector
  private wingsuitWireframes: WingsuitWireframes | null = null
  private wingsuitMassOverlay: GpsMassOverlay | null = null
  /** Scene-unit forward offset (body-local +X / three -Z) of the body's true
   *  CG from the GLB bbox centre. Sim applies this to the inner GLB; here we
   *  keep the GLB at origin and shift the mass overlay so its CG sphere
   *  registers with the body skin's true CG. */
  private wingsuitCgOffsetScene = 0
  private cellWireframes: CellWireframes | null = null
  private eulerAxis: EulerAxisHelper
  private bodyRateAxis: BodyRateAxisHelper  // shown in "all" mode

  /** Exposed for external moment inset to read */
  get lastOverlayState() {
    return {
      moments: this.aeroOverlay.lastMoments,
      controls: this.aeroOverlay.lastControls,
      converged: this.aeroOverlay.lastConverged,
      solvedSegmentControls: this.aeroOverlay.lastSolvedSegmentControls,
      canopyMoments: this.canopyAeroOverlay.lastMoments,
      canopyControls: this.canopyAeroOverlay.lastControls,
      canopyCanopyControls: this.canopyAeroOverlay.lastCanopyControls,
      canopyControlMap: this.canopyAeroOverlay.lastCanopyControlMap,
      canopyConverged: this.canopyAeroOverlay.lastConverged,
      canopySolvedSegmentControls: this.canopyAeroOverlay.lastSolvedSegmentControls,
    }
  }

  // Orientation EKF (optional)
  private ekf: OrientationEKF | null = null

  // Camera change callbacks (for keyframe popup editor)
  private _onCameraChangeCallbacks: (() => void)[] = []

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas

    // Renderer
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true })
    this.renderer.setPixelRatio(window.devicePixelRatio)
    this.renderer.setClearColor(0x000000, 0)  // transparent for PNG export

    // Scene
    this.scene = new THREE.Scene()

    // World group — holds trail and any world-frame objects
    this.worldGroup = new THREE.Group()
    this.scene.add(this.worldGroup)

    this.canopyTrail = new GPSCanopyTrail(this.worldGroup)

    // Lighting
    const ambient = new THREE.AmbientLight(0x404060, 1.5)
    this.scene.add(ambient)
    const dirLight = new THREE.DirectionalLight(0xffffff, 2.0)
    dirLight.position.set(5, 10, 5)
    this.scene.add(dirLight)
    const fillLight = new THREE.DirectionalLight(0x4060ff, 0.5)
    fillLight.position.set(-3, -2, -5)
    this.scene.add(fillLight)

    // Camera — starts behind and above
    this.camera = new THREE.PerspectiveCamera(50, 1, 0.1, 50000)
    this.camera.position.set(0, 5, -12)

    // OrbitControls around origin (where vehicle always is)
    this.controls = new OrbitControls(this.camera, canvas)
    this.controls.enableDamping = true
    this.controls.dampingFactor = 0.1
    this.controls.target.set(0, 0, 0)

    // Log camera state after user stops dragging (for playwright capture presets)
    this.controls.addEventListener('end', () => {
      const p = this.camera.position
      console.log(`[Inertial Camera] position: [${p.x.toFixed(2)}, ${p.y.toFixed(2)}, ${p.z.toFixed(2)}], zoom: ${this.camera.zoom.toFixed(2)}`)
    })

    // Camera change callback — used by keyframe popup editor to get live updates
    this.controls.addEventListener('change', () => {
      this._onCameraChangeCallbacks.forEach(cb => cb())
    })
    // Aero overlay (attached to scene root, not worldGroup — stays at vehicle)
    this.aeroOverlay = new GPSAeroOverlay(this.scene)
    this.canopyAeroOverlay = new GPSAeroOverlay(this.scene)
    this.canopyAeroOverlay.canopyMode = true
    this.windVector = new GPSWindVector(this.scene)

    // Euler angle axis helper (φ/θ/ψ)
    this.eulerAxis = new EulerAxisHelper()
    this.scene.add(this.eulerAxis.group)

    // Body rate axis helper (p/q/r + gravity) — hidden by default, shown in "all" mode
    this.bodyRateAxis = new BodyRateAxisHelper()
    this.bodyRateAxis.group.visible = false
    this.scene.add(this.bodyRateAxis.group)

    // Resize handling
    this.handleResize()
    window.addEventListener('resize', () => this.handleResize())

    // Load models
    this.loadModel()

    // Render loop
    this.animate()
  }

  private async loadModel() {
    const loader = new GLTFLoader()
    try {
      const gltf = await loader.loadAsync(MODEL_PATH)
      this.model = gltf.scene as THREE.Group
      this.model.scale.setScalar(MODEL_SCALE)
      // Model at origin (always)
      this.model.position.set(0, 0, 0)
      this.scene.add(this.model)
      // Headless body swap — loads in the background alongside the canopy
      this.bodySwap = new WingsuitBodySwap(this.model)
      this.bodySwap.setGlbHidden(this.glbHidden)
      void this.bodySwap.load(loader, this.model)
      // Create head renderer (attached to wingsuit model)
      this.headRenderer = new HeadModelRenderer(this.scene)
      // Apply any sensor data that arrived before model loaded
      if (this.pendingSensorData) {
        this.headRenderer.setSensorData(this.pendingSensorData.data)
        this.headRenderer.setTimeOffset(this.pendingSensorData.offset)
        console.log('Applied queued head sensor data after model load')
        this.pendingSensorData = null
      }
      if (this.pendingCameraData) {
        this.headRenderer.setCameraData(this.pendingCameraData)
        console.log('Applied queued camera head data after model load')
        this.pendingCameraData = null
      }
      this.syncBodySwap()
    } catch (e) {
      console.error('Failed to load wingsuit model:', e)
    }

    // Load canopy model
    try {
      const gltf = await loader.loadAsync(CANOPY_PATH)
      this.canopyModel = gltf.scene as THREE.Group
      this.canopyModel.scale.setScalar(1.39 * 0.66)
      this.canopyModel.visible = false
      // Make canopy semi-transparent so aero vectors show through
      this.canopyModel.traverse((child) => {
        if ((child as THREE.Mesh).isMesh) {
          const mesh = child as THREE.Mesh
          const mat = mesh.material as THREE.Material
          if (mat) {
            mat.transparent = true
            mat.opacity = 0.65
            mat.depthWrite = false  // prevents z-fighting with vectors behind
          }
        }
      })
      this.scene.add(this.canopyModel)
      // Cell wireframes — parented to canopy mesh so they inherit transform.
      // LineSegments are not Mesh, so they survive the mesh-only Hide GLB toggle.
      this.cellWireframes = createCellWireframes(CANOPY_GEOMETRY)
      this.canopyModel.add(this.cellWireframes.group)
      this.cellWireframes.setVisible(this.glbHidden)
      this.deploySlider = new DeploySlider(this.canopyModel)
      this.applyGlbHide()
    } catch (e) {
      console.error('Failed to load canopy model:', e)
    }

    // Create deploy renderer (bodyLength in scene units = MODEL_SCALE * 3.55 ≈ 2.06)
    this.deployRenderer = new GPSDeployRenderer(this.scene, MODEL_SCALE * 3.55)
    if (this.deployTimeline) {
      this.deployRenderer.setTimeline(this.deployTimeline)
    }
  }

  /** Set the aero model config for force vector overlay */
  setAeroConfig(config: AeroOverlayConfig) {
    this.aeroOverlay.setConfig(config)
    // Wingsuit body mass-point overlay (replaces the old cell wireframe).
    // Same point-mass spheres + CG marker the simulation uses, anchored
    // in inertial body space at MODEL_SCALE units per metre.
    if (config.segments.length > 0 && config.inertiaMassSegments && config.inertiaMassSegments.length > 0) {
      if (!this.wingsuitMassOverlay) {
        // pilotScale = scene-units per metre of pilot body. The wingsuit GLB
        // renders at ~2.06 scene units representing the 1.875 m pilot height
        // (mass reference). MODEL_SCALE is GLB-units→scene-units, which is
        // not what mass-overlay wants.
        this.wingsuitMassOverlay = createGpsMassOverlay(2.06 / 1.875)
        this.scene.add(this.wingsuitMassOverlay.group)
      }
      this.wingsuitMassOverlay.update(
        config.inertiaMassSegments,
        config.massSegments,
        1.875, // pilot height (mass reference)
        config.mass,
      )
      // bodyLength in scene units = MODEL_SCALE * 3.55 ≈ 2.06.
      // Plus a small forward nudge ≈ head radius (≈10 cm) so the head sphere
      // centres on the head's centroid rather than the neck attachment point.
      const HEAD_RADIUS_M = -0.10
      const PILOT_M_TO_SCENE = 2.06 / 1.875
      this.wingsuitCgOffsetScene =
        (config.cgOffsetFraction ?? 0) * (MODEL_SCALE * 3.55)
        + HEAD_RADIUS_M * PILOT_M_TO_SCENE
      this.wingsuitMassOverlay.setVisible(this.glbHidden)
    }
  }

  /** Set the canopy aero model config */
  setCanopyAeroConfig(config: AeroOverlayConfig) {
    this.canopyAeroOverlay.setConfig(config)
  }

  /** Set axis helper visibility mode: 'none' | 'frame' | 'all' */
  setAxisMode(mode: 'none' | 'frame' | 'all') {
    this.eulerAxis.group.visible = mode === 'frame' || mode === 'all'
    this.bodyRateAxis.group.visible = mode === 'all'
  }

  setData(points: GPSPipelinePoint[]) {
    this.data = points
    this.currentIndex = 0
    this.buildTrail()
    this.canopyTrail.rebuild(this.data, this.canopyStates, this.nedToScene.bind(this), this.deployTimeline)

    // Set initial camera position behind the flight direction
    if (points.length > 0) {
      this.camera.position.set(0, 5, -12)
      this.controls.update()
    }
  }

  /** Set orientation EKF for physics-based rotation interpolation */
  setEKF(ekf: OrientationEKF) {
    this.ekf = ekf
  }

  /** Set canopy state estimates (aligned 1:1 with data points) */
  setCanopyStates(states: CanopyState[]) {
    this.canopyStates = states
    this.canopyTrail.rebuild(this.data, this.canopyStates, this.nedToScene.bind(this), this.deployTimeline)
  }

  /** Hide the wingsuit + canopy GLB meshes (overlays / helpers / wireframes remain). */
  setGlbHidden(hidden: boolean) {
    this.glbHidden = hidden
    this.applyGlbHide()
    if (this.wingsuitMassOverlay) this.wingsuitMassOverlay.setVisible(hidden)
    if (this.wingsuitWireframes) this.wingsuitWireframes.setVisible(hidden)
    if (this.cellWireframes) this.cellWireframes.setVisible(hidden)
  }

  /** Toggle visibility of every Mesh inside the wingsuit + canopy GLBs.
   * Group .visible is left alone so wireframe children parented to the canopy
   * group continue to render. */
  private applyGlbHide() {
    const hideMeshes = (root: THREE.Object3D | null) => {
      if (!root) return
      root.traverse((child) => {
        if ((child as THREE.Mesh).isMesh) child.visible = !this.glbHidden
      })
    }
    this.bodySwap?.setGlbHidden(this.glbHidden)
    hideMeshes(this.canopyModel)
  }

  /** Show the headless wingsuit body whenever the separate head model is displayed. */
  private syncBodySwap() {
    this.bodySwap?.setHeadShown(this.headRenderer?.hasAnyData ?? false)
  }

  setDeployTimeline(timeline: DeployReplayTimeline) {
    this.deployTimeline = timeline
    if (this.deployRenderer) this.deployRenderer.setTimeline(timeline)
    this.canopyTrail.rebuild(this.data, this.canopyStates, this.nedToScene.bind(this), this.deployTimeline)
  }

  setExitEstimate(est: ExitEstimate | null) {
    this.exitEstimate = est
  }

  private pendingSensorData: { data: HeadSensorPoint[]; offset: number } | null = null

  setHeadSensorData(data: HeadSensorPoint[], timeOffset = 0) {
    if (this.headRenderer) {
      this.headRenderer.setSensorData(data)
      this.headRenderer.setTimeOffset(timeOffset)
      this.syncBodySwap()
    } else {
      // Head renderer not loaded yet (GLB still loading) — queue for later
      this.pendingSensorData = { data, offset: timeOffset }
      console.log('Head sensor data queued (waiting for model load)')
    }
  }

  setHeadTimeOffset(timeOffset: number) {
    if (this.headRenderer) this.headRenderer.setTimeOffset(timeOffset)
    else if (this.pendingSensorData) this.pendingSensorData.offset = timeOffset
  }

  private pendingCameraData: CameraSensorPoint[] | null = null

  setCameraData(data: CameraSensorPoint[]) {
    if (this.headRenderer) {
      this.headRenderer.setCameraData(data)
      this.syncBodySwap()
    } else {
      this.pendingCameraData = data
      console.log('Camera head data queued (waiting for model load)')
    }
  }

  setCameraMountOffset(offset: CameraMountOffset) {
    this.headRenderer?.setCameraMountOffset(offset)
  }

  /** Convert NED point to Three.js scene coordinates */
  private nedToScene(p: GPSPipelinePoint): THREE.Vector3 {
    return new THREE.Vector3(
      -p.processed.posE,
      -p.processed.posD,
      p.processed.posN,
    )
  }

  private buildTrail() {
    // Remove old trail
    if (this.trail) {
      this.worldGroup.remove(this.trail)
      this.trail.geometry.dispose()
    }

    if (this.data.length < 2) return

    // Trail in absolute scene coordinates (worldGroup translation handles centering)
    this.trailPositions = this.data.map(p => this.nedToScene(p))

    const geometry = new THREE.BufferGeometry().setFromPoints(this.trailPositions)
    const material = new THREE.LineBasicMaterial({ color: 0xffffff, opacity: 0.4, transparent: true })
    this.trail = new THREE.Line(geometry, material)
    this.trail.visible = this.aeroOverlay.displayOptions.positionTrailsVisible
    this.worldGroup.add(this.trail)
  }

  setIndex(index: number, fraction = 0) {
    this.currentIndex = Math.max(0, Math.min(index, this.data.length - 1))
    this.currentFraction = fraction

    if (!this.model || this.data.length === 0) return

    const pt = this.data[this.currentIndex]

    // Vehicle scene position (absolute)
    const vehicleScenePos = this.nedToScene(pt)

    // Interpolate between current and next for smooth 60fps
    if (fraction > 0 && this.currentIndex < this.data.length - 1) {
      const next = this.nedToScene(this.data[this.currentIndex + 1])
      vehicleScenePos.lerp(next, fraction)
    }

    // ── Vehicle-at-origin: translate world group so vehicle appears at (0,0,0) ──
    this.worldGroup.position.copy(vehicleScenePos.clone().negate())

    // Model stays at origin
    this.model.position.set(0, 0, 0)

    // ── Orientation ──
    const mode = pt.flightMode?.mode ?? 0
    const isGround = mode === 1  // FlightMode.GROUND
    const canopyPhase = mode >= 5 && mode <= 7
    const cs = this.canopyStates[this.currentIndex]
    const hasSensor = this.headRenderer?.hasSensorData ?? false

    // Deploy timeline: use sub-phase to determine rendering mode
    const drp = this.deployTimeline?.points[this.currentIndex]
    const isPreLineStretch = drp && (drp.subPhase === 'pc_toss' || drp.subPhase === 'bridle_stretch')
    const isPostLineStretch = drp && drp.subPhase !== 'pre_deploy' && !isPreLineStretch
    const isFullFlight = drp?.subPhase === 'full_flight'
    const isDeploying = drp && drp.subPhase !== 'pre_deploy'
    const isLanding = mode === 7

    // Canopy trail: visible only when canopy model would be shown
    this.canopyTrail.setVisible(canopyPhase && this.aeroOverlay.displayOptions.positionTrailsVisible)

    // Use current canopy state, or fall back to last valid when estimator loses lock
    const effectiveCs = (cs && cs.valid) ? cs
      : ((isLanding || canopyPhase) && this.lastValidCanopyState) ? this.lastValidCanopyState
      : null
    if (cs && cs.valid) this.lastValidCanopyState = cs

    const exitGroundHeading = this.headRenderer?.hasSensorData
      ? this.headRenderer.getHeadingAtTime(pt.processed.t)
      : null
    const exitPose = this.exitEstimate && this.data
      ? computeExitPose(this.data, this.exitEstimate, this.currentIndex, exitGroundHeading)
      : null
    const deployPose = this.deployTimeline?.pose

    if (exitPose) {
      // Exit: lean → push-off → airspeed-driven trim (see exit-pose.ts)
      this.model.quaternion.copy(bodyToInertialQuat(exitPose.roll, exitPose.theta, exitPose.psi))
    } else if (isGround && hasSensor) {
      // Ground mode with sensor data: stand upright, chest facing the head's heading
      const heading = this.headRenderer!.getHeadingAtTime(pt.processed.t)
      const standingPitch = Math.PI / 2  // 90° nose-up = standing on feet
      if (heading !== null) this.model.quaternion.copy(bodyToInertialQuat(0, standingPitch, heading))
    } else if (isGround) {
      // Ground mode without sensor: stand upright, heading from flying index (stable)
      const standingPitch = Math.PI / 2
      const groundHeading = this.exitEstimate
        ? this.data![Math.min(this.exitEstimate.flyingIndex, this.data!.length - 1)].aero.psi
        : pt.aero.psi
      this.model.quaternion.copy(bodyToInertialQuat(0, standingPitch, groundHeading))
    } else if (deployPose?.valid[this.currentIndex]) {
      // PC toss → canopy flight: frozen wingsuit pose, then pilot pendulum (see deploy-pose.ts)
      this.model.quaternion.copy(deployPose.pilot[this.currentIndex])
    } else if (canopyPhase && !this.deployTimeline && effectiveCs) {
      // No deploy timeline: pilot hangs at the nominal pitch under the canopy
      const canopyQuat = bodyToInertialQuat(effectiveCs.phi, effectiveCs.theta, effectiveCs.psi)
      canopyQuat.multiply(new THREE.Quaternion().setFromAxisAngle(
        new THREE.Vector3(1, 0, 0), -DEPLOY_POSE_PARAMS.HANG_PITCH_DEG * Math.PI / 180
      ))
      this.model.quaternion.copy(canopyQuat)
    } else {
      // Wingsuit/freefall: SG pipeline angles
      this.model.quaternion.copy(bodyToInertialQuat(pt.aero.roll, pt.aero.theta, pt.aero.psi))
    }

    // ── Head model (only when sensor data loaded) ──
    if (this.headRenderer && hasSensor) {
      this.headRenderer.update(pt.processed.t, this.model.position, this.model.quaternion, MODEL_SCALE)
    }

    // ── Canopy model + deploy rendering ──
    const BASE_CANOPY_SCALE = 1.39 * 0.66
    // Canopy origin offset and attitude (post-line-stretch lerp), see deploy-chain.ts
    const chainFrame = this.deployTimeline?.chain[this.currentIndex]
    const canopyOffsetM = chainFrame?.canopyOffset
    const canopyOffsetScene = canopyOffsetM
      ? nedToThreeJS(canopyOffsetM).multiplyScalar(GPS_METERS_TO_SCENE)
      : new THREE.Vector3()
    const canopyQ: THREE.Quaternion | null = chainFrame?.canopyQuat
      ?? (effectiveCs ? bodyToInertialQuat(effectiveCs.phi, effectiveCs.theta, effectiveCs.psi) : null)

    if (isGround) {
      // Ground mode: hide all canopy/deploy visuals
      if (this.deployRenderer) this.deployRenderer.hide()
      if (this.canopyModel) this.canopyModel.visible = false
    } else if (this.deployRenderer && isDeploying) {
      // During deployment: deploy renderer controls bridle/PC visuals (chain frames
      // are inertial, pilot-relative — see deploy-chain.ts)
      this.deployRenderer.update(this.currentIndex, this.canopyModel)
      // Canopy GLB: only show from line_stretch onward, span/chord scaled with the slider
      if (this.canopyModel) {
        if (isPostLineStretch && !isPreLineStretch && drp!.deployFraction > 0.05) {
          this.canopyModel.visible = true
          const sc = canopyDeployScale(drp!.deployFraction)
          this.canopyModel.scale.set(BASE_CANOPY_SCALE * sc.span, BASE_CANOPY_SCALE, BASE_CANOPY_SCALE * sc.chord)
          // Just after line stretch the canopy hangs from the bridle chain and lerps to its flying position
          this.canopyModel.position.copy(canopyOffsetScene)
          if (canopyQ) this.canopyModel.quaternion.copy(canopyQ)
        } else {
          this.canopyModel.visible = false
        }
      }
    } else {
      // Not deploying — hide deploy renderer, normal canopy logic
      if (this.deployRenderer) this.deployRenderer.hide()
      if (this.canopyModel) {
        if (canopyQ && (isFullFlight || isLanding || (canopyPhase && !this.deployTimeline))) {
          this.canopyModel.visible = true
          this.canopyModel.scale.set(BASE_CANOPY_SCALE, BASE_CANOPY_SCALE, BASE_CANOPY_SCALE)
          this.canopyModel.position.set(0, 0, 0)
          this.canopyModel.quaternion.copy(canopyQ)
        } else {
          this.canopyModel.visible = false
        }
      }
    }

    // Slider rides on the canopy group: slides down the lines with the deploy fraction
    if (this.deploySlider && this.canopyModel?.visible) {
      this.deploySlider.update(drp ? drp.deployFraction : 1)
    }

    // Note: We deliberately do NOT touch canopyModel.visible / model.visible here.
    // setGlbHidden() does a one-shot mesh-only hide via applyGlbHide(); the
    // per-frame canopy logic above toggles the *group* visibility, so wireframes
    // parented to canopyModel correctly appear only during canopy phase.

    // Wingsuit wireframes follow model pose (identity in cruise, hangPitch /
    // standing under canopy/ground) so they remain registered to the GLB.
    if (this.wingsuitWireframes) {
      this.wingsuitWireframes.group.position.copy(this.model.position)
      this.wingsuitWireframes.group.quaternion.copy(this.model.quaternion)
    }
    // Mass overlay tracks model pose, plus a body-local forward offset so its
    // CG sphere coincides with the body skin's true CG (the GLB bbox centre is
    // aft of the actual CG by cgOffsetFraction × bodyLength).
    if (this.wingsuitMassOverlay) {
      const offset = new THREE.Vector3(0, 0, -this.wingsuitCgOffsetScene)
        .applyQuaternion(this.model.quaternion)
      this.wingsuitMassOverlay.group.position.copy(this.model.position).add(offset)
      this.wingsuitMassOverlay.group.quaternion.copy(this.model.quaternion)
    }

    // ── Update body rate axes in inertial scene (for "all" mode) ──
    // pqr axes rotate with the vehicle in the inertial frame
    if (this.bodyRateAxis.group.visible) {
      this.bodyRateAxis.group.quaternion.copy(this.model.quaternion)
      const inverseQuat = this.model.quaternion.clone().invert()
      this.bodyRateAxis.updateGravity(inverseQuat)
    }

    // ── Aero overlay ──
    const showCanopyAero = (isPostLineStretch || (canopyPhase && !this.deployTimeline)) && !isPreLineStretch
    // Wingsuit aero vectors: apply the same body-frame CG offset as the mass overlay
    // so force/moment arrows register with the pilot skin rather than the GLB bbox centre.
    // (0, 0, -offset) is the forward/head direction in this Three.js scene convention,
    // same formula used for wingsuitMassOverlay.group.position above.
    const wsAeroOrigin = this.wingsuitCgOffsetScene !== 0
      ? new THREE.Vector3(0, 0, 0).applyQuaternion(this.model.quaternion)//new THREE.Vector3(0, 0, -this.wingsuitCgOffsetScene /4).applyQuaternion(this.model.quaternion)
      : new THREE.Vector3(0, 0, 0)
    const origin = new THREE.Vector3(0, 0, 0)  // canopy stays at GLB bbox centre
    if (!showCanopyAero) {
      // Prescribed ground / exit pose: airflow from the pose the GLB is drawn in
      this.aeroOverlay.attitudeQuat = (exitPose || isGround) ? this.model.quaternion.clone() : undefined
      this.aeroOverlay.update(pt, wsAeroOrigin)
      this.canopyAeroOverlay.hide()
    } else if (effectiveCs) {
      this.aeroOverlay.hide()
      this.canopyAeroOverlay.deployFraction = (isDeploying && drp) ? drp.deployFraction : 1.0
      this.canopyAeroOverlay.aeroOverrides = {
        aoa: effectiveCs.aoa,
        roll: effectiveCs.phi,
        theta: effectiveCs.theta,
        psi: effectiveCs.psi,
      }
      // Displaced / re-oriented canopy: shift the draw origin and the lever arms (ω × r),
      // and orient the overlay axes with the rendered canopy
      const dBody = canopyOffsetM && canopyQ
        ? threeJSToNed(nedToThreeJS(canopyOffsetM).applyQuaternion(canopyQ.clone().invert()))
        : { x: 0, y: 0, z: 0 }
      this.canopyAeroOverlay.canopyDisplacementNED = dBody
      this.canopyAeroOverlay.axesQuat = canopyQ ?? undefined
      this.canopyAeroOverlay.inertialQuat = canopyQ ?? undefined
      this.canopyAeroOverlay.update(pt, canopyOffsetScene)
    } else {
      this.aeroOverlay.hide()
      this.canopyAeroOverlay.hide()
    }
    this.windVector.visible = this.aeroOverlay.displayOptions.windVectorVisible
    const windPosition = this.wingsuitMassOverlay?.group.position ?? this.model.position
    this.windVector.update(pt, windPosition)
  }

  private handleResize() {
    const parent = this.canvas.parentElement
    if (!parent) return
    const w = parent.clientWidth
    const h = parent.clientHeight
    this.renderer.setSize(w, h)
    this.camera.aspect = w / h
    this.camera.updateProjectionMatrix()
  }

  private animate = () => {
    requestAnimationFrame(this.animate)
    this.controls.update()
    this.renderer.render(this.scene, this.camera)
  }

  // ── Camera accessors for keyframe system ──

  getCameraPosition(): THREE.Vector3 { return this.camera.position.clone() }
  getCameraZoom(): number { return this.camera.zoom }

  /** Subscribe to live camera orbit changes (for keyframe popup live-update). */
  onCameraChange(cb: () => void): () => void {
    this._onCameraChangeCallbacks.push(cb)
    return () => {
      this._onCameraChangeCallbacks = this._onCameraChangeCallbacks.filter(x => x !== cb)
    }
  }

  setCameraState(position: THREE.Vector3, zoom: number) {
    // Temporarily disable damping to prevent momentum carry-over
    this.controls.enableDamping = false
    this.camera.position.copy(position)
    this.camera.zoom = zoom
    this.camera.updateProjectionMatrix()
    // Force OrbitControls to adopt new position as rest state
    this.controls.update()
    this.controls.enableDamping = true
  }

  releaseKeyframeOverride() { /* no-op — controls always active */ }

  setControlSolverEnabled(enabled: boolean) {
    this.aeroOverlay.enableControlSolver = enabled
    this.canopyAeroOverlay.enableControlSolver = enabled
  }

  setDisplayOptions(options: import('./capture-session').GPSDisplayOptions) {
    this.aeroOverlay.displayOptions = options
    this.canopyAeroOverlay.displayOptions = options
    this.windVector.visible = options.windVectorVisible
    if (this.trail) this.trail.visible = options.positionTrailsVisible
    if (!options.positionTrailsVisible) this.canopyTrail.setVisible(false)
    this.setIndex(this.currentIndex, this.currentFraction)
  }

  setCanopyConstraint(constraint: import('./control-solver').CanopyControlConstraint) {
    this.canopyAeroOverlay.canopyConstraint = constraint
  }
}

