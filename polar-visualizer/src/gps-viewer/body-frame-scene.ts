/**
 * GPS Flight Viewer — Body Frame Scene
 * 
 * Vehicle-at-origin, identity rotation.
 * World group rotated by inverse body quaternion so everything
 * appears in the vehicle's body frame.
 * Force vectors and moment arcs are naturally in body frame.
 */

import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { bodyToInertialQuat, nedToThreeJS, threeJSToNed } from '../viewer/frames'
import { GPSAeroOverlay, type AeroOverlayConfig } from './gps-aero-overlay'
import { BodyRateAxisHelper, EulerAxisHelper } from './axis-helper'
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
import { WingsuitBodySwap } from './wingsuit-body-swap'
import { GPSWindVector } from './gps-wind-vector'

const MODEL_PATH = '/models/WSV9.glb'
const CANOPY_PATH = '/models/cp2.gltf'
// Visual-only scale: ~10% larger than physical pilot height so mesh
// shoulders/wingtips align better with aero segment positions. Physics
// untouched — segment positions still use massRef = 1.875 m.
const MODEL_SCALE = 2.06 / 3.55

export class BodyFrameScene {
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
    private lastValidCanopyState: CanopyState | null = null
  private exitEstimate: ExitEstimate | null = null
  private canvas: HTMLCanvasElement
  private headRenderer: HeadModelRenderer | null = null
  private bodySwap: WingsuitBodySwap | null = null

  // World group — rotated by inverse body quat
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

  // Aero overlay (in body frame — no rotation needed)
  private aeroOverlay: GPSAeroOverlay
  private canopyAeroOverlay: GPSAeroOverlay
  private windVector: GPSWindVector
  private wingsuitWireframes: WingsuitWireframes | null = null
  private wingsuitMassOverlay: GpsMassOverlay | null = null
  private wingsuitCgOffsetScene = 0
  private cellWireframes: CellWireframes | null = null
  private bodyRateAxis: BodyRateAxisHelper
  private eulerAxis: EulerAxisHelper  // shown in "all" mode

  private ekf: OrientationEKF | null = null

  // Camera change callbacks (for keyframe popup editor)
  private _onCameraChangeCallbacks: (() => void)[] = []

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas

    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true })
    this.renderer.setPixelRatio(window.devicePixelRatio)
    this.renderer.setClearColor(0x000000, 0)  // transparent for PNG export

    this.scene = new THREE.Scene()

    // World group — holds trail, gets inverse body rotation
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

    // Camera — start from the side for body frame inspection
    this.camera = new THREE.PerspectiveCamera(50, 1, 0.1, 50000)
    this.camera.position.set(8, 3, 0)

    // OrbitControls around origin
    this.controls = new OrbitControls(this.camera, canvas)
    this.controls.enableDamping = true
    this.controls.dampingFactor = 0.1
    this.controls.target.set(0, 0, 0)

    // Log camera state after user stops dragging (for playwright capture presets)
    this.controls.addEventListener('end', () => {
      const p = this.camera.position
      console.log(`[Body Camera] position: [${p.x.toFixed(2)}, ${p.y.toFixed(2)}, ${p.z.toFixed(2)}], zoom: ${this.camera.zoom.toFixed(2)}`)
    })

    // Camera change callback — used by keyframe popup editor to get live updates
    this.controls.addEventListener('change', () => {
      this._onCameraChangeCallbacks.forEach(cb => cb())
    })

    // Aero overlay (body frame — vectors stay in native frame)
    this.aeroOverlay = new GPSAeroOverlay(this.scene)
    this.aeroOverlay.bodyFrame = true
    this.canopyAeroOverlay = new GPSAeroOverlay(this.scene)
    this.canopyAeroOverlay.bodyFrame = true
    this.canopyAeroOverlay.canopyMode = true
    this.windVector = new GPSWindVector(this.scene)

    // Body rate axis helper (p/q/r + gravity)
    this.bodyRateAxis = new BodyRateAxisHelper()
    this.scene.add(this.bodyRateAxis.group)

    // Euler axis helper (φ/θ/ψ) — hidden by default, shown in "all" mode
    this.eulerAxis = new EulerAxisHelper()
    this.eulerAxis.group.visible = false
    this.scene.add(this.eulerAxis.group)

    this.handleResize()
    window.addEventListener('resize', () => this.handleResize())

    this.loadModel()
    this.animate()
  }

  private async loadModel() {
    const loader = new GLTFLoader()
    try {
      const gltf = await loader.loadAsync(MODEL_PATH)
      this.model = gltf.scene as THREE.Group
      this.model.scale.setScalar(MODEL_SCALE)
      this.model.position.set(0, 0, 0)
      this.scene.add(this.model)
      // Headless body swap — loads in the background alongside the canopy
      this.bodySwap = new WingsuitBodySwap(this.model)
      this.bodySwap.setGlbHidden(this.glbHidden)
      void this.bodySwap.load(loader, this.model)
      this.headRenderer = new HeadModelRenderer(this.scene)
      if (this.pendingSensorData) {
        this.headRenderer.setSensorData(this.pendingSensorData.data)
        this.headRenderer.setTimeOffset(this.pendingSensorData.offset)
        this.pendingSensorData = null
      }
      if (this.pendingCameraData) {
        this.headRenderer.setCameraData(this.pendingCameraData)
        this.pendingCameraData = null
      }
      this.syncBodySwap()
    } catch (e) {
      console.error('Failed to load wingsuit model:', e)
    }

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
            mat.depthWrite = false
          }
        }
      })
      this.scene.add(this.canopyModel)
      // Cell wireframes — parented to canopy mesh so they inherit transform/scale.
      // Visibility toggled via setGlbHidden (cells are LineSegments, not Mesh — they
      // stay visible when we mesh-hide the canopy GLB).
      this.cellWireframes = createCellWireframes(CANOPY_GEOMETRY)
      this.canopyModel.add(this.cellWireframes.group)
      this.cellWireframes.setVisible(this.glbHidden)
      this.deploySlider = new DeploySlider(this.canopyModel)
      // Re-apply hide state so the meshes inside the freshly loaded GLB respect it
      this.applyGlbHide()
    } catch (e) {
      console.error('Failed to load canopy model:', e)
    }
  }

  setAeroConfig(config: AeroOverlayConfig) {
    this.aeroOverlay.setConfig(config)
    // Wingsuit body mass-point overlay (replaces the old cell wireframe).
    // Same point-mass spheres + CG marker the simulation uses.
    if (config.segments.length > 0 && config.inertiaMassSegments && config.inertiaMassSegments.length > 0) {
      if (!this.wingsuitMassOverlay) {
        // pilotScale = scene-units per metre of pilot body (~2.06/1.875).
        this.wingsuitMassOverlay = createGpsMassOverlay(2.06 / 1.875)
        this.scene.add(this.wingsuitMassOverlay.group)
      }
      this.wingsuitMassOverlay.update(
        config.inertiaMassSegments,
        config.massSegments,
        1.875,
        config.mass,
      )
      const HEAD_RADIUS_M = -0.10
      const PILOT_M_TO_SCENE = 2.06 / 1.875
      this.wingsuitCgOffsetScene =
        (config.cgOffsetFraction ?? 0) * (MODEL_SCALE * 3.55)
        + HEAD_RADIUS_M * PILOT_M_TO_SCENE
      this.wingsuitMassOverlay.setVisible(this.glbHidden)
    }
  }

  setCanopyAeroConfig(config: AeroOverlayConfig) {
    this.canopyAeroOverlay.setConfig(config)
  }

  /** Set axis helper visibility mode: 'none' | 'frame' | 'all' */
  setAxisMode(mode: 'none' | 'frame' | 'all') {
    this.bodyRateAxis.group.visible = mode === 'frame' || mode === 'all'
    this.eulerAxis.group.visible = mode === 'all'
  }

  setData(points: GPSPipelinePoint[]) {
    this.data = points
    this.currentIndex = 0
    this.buildTrail()
    this.canopyTrail.rebuild(this.data, this.canopyStates, this.nedToScene.bind(this), this.deployTimeline)

    if (points.length > 0) {
      this.camera.position.set(8, 3, 0)
      this.controls.update()
    }
  }

  setEKF(ekf: OrientationEKF) {
    this.ekf = ekf
  }

  setCanopyStates(states: CanopyState[]) {
    this.canopyStates = states
    this.canopyTrail.rebuild(this.data, this.canopyStates, this.nedToScene.bind(this), this.deployTimeline)
  }

  /** Hide the wingsuit + canopy GLB meshes (overlays / helpers / wireframes remain visible). */
  setGlbHidden(hidden: boolean) {
    this.glbHidden = hidden
    this.applyGlbHide()
    if (this.wingsuitMassOverlay) this.wingsuitMassOverlay.setVisible(hidden)
    if (this.wingsuitWireframes) this.wingsuitWireframes.setVisible(hidden)
    if (this.cellWireframes) this.cellWireframes.setVisible(hidden)
  }

  /** Toggle visibility of every Mesh inside the wingsuit + canopy GLBs.
   * We deliberately do NOT toggle the group's own .visible so that wireframe
   * children parented to the canopy GLB (cell wireframes) remain visible. */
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
      this.pendingSensorData = { data, offset: timeOffset }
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
    }
  }

  setCameraMountOffset(offset: CameraMountOffset) {
    this.headRenderer?.setCameraMountOffset(offset)
  }

  private nedToScene(p: GPSPipelinePoint): THREE.Vector3 {
    return new THREE.Vector3(
      -p.processed.posE,
      -p.processed.posD,
      p.processed.posN,
    )
  }

  private buildTrail() {
    if (this.trail) {
      this.worldGroup.remove(this.trail)
      this.trail.geometry.dispose()
    }

    if (this.data.length < 2) return

    this.trailPositions = this.data.map(p => this.nedToScene(p))

    const geometry = new THREE.BufferGeometry().setFromPoints(this.trailPositions)
    const material = new THREE.LineBasicMaterial({ color: 0xffffff, opacity: 0.3, transparent: true })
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
    if (fraction > 0 && this.currentIndex < this.data.length - 1) {
      const next = this.nedToScene(this.data[this.currentIndex + 1])
      vehicleScenePos.lerp(next, fraction)
    }

    // ── Body frame: vehicle at origin with identity rotation ──
    // World group: translate + rotate by inverse body quat
    this.worldGroup.position.copy(vehicleScenePos.clone().negate())

    const mode = pt.flightMode?.mode ?? 0
    const canopyPhase = mode >= 5 && mode <= 7
    const cs = this.canopyStates[this.currentIndex]

    // Deploy timeline awareness
    const drp = this.deployTimeline?.points[this.currentIndex]
    const isPreLineStretch = drp && (drp.subPhase === 'pc_toss' || drp.subPhase === 'bridle_stretch')
    const isPostLineStretch = drp && drp.subPhase !== 'pre_deploy' && !isPreLineStretch
    const isFullFlight = drp?.subPhase === 'full_flight'
    const isDeploying = drp && drp.subPhase !== 'pre_deploy' && drp.subPhase !== 'full_flight'
    const isLanding = mode === 7

    // Canopy trail: visible only when canopy model would be shown
    this.canopyTrail.setVisible(canopyPhase && this.aeroOverlay.displayOptions.positionTrailsVisible)

    // Use current canopy state, or fall back to last valid when estimator loses lock
    const effectiveCs = (cs && cs.valid) ? cs
      : ((isLanding || canopyPhase) && this.lastValidCanopyState) ? this.lastValidCanopyState
      : null
    if (cs && cs.valid) this.lastValidCanopyState = cs

    // Get the body-to-inertial quaternion
    // Pre-line-stretch: use wingsuit angles even if flight mode says canopy
    let bodyQuat: THREE.Quaternion
    let pilotRelQuat: THREE.Quaternion | null = null
    const isGround = mode === 1
    const exitGroundHeading = this.headRenderer?.hasSensorData
      ? this.headRenderer.getHeadingAtTime(pt.processed.t)
      : null
    const exitPose = this.exitEstimate && this.data
      ? computeExitPose(this.data, this.exitEstimate, this.currentIndex, exitGroundHeading)
      : null
    const deployPose = this.deployTimeline?.pose
    if (exitPose) {
      // Exit: lean → push-off → airspeed-driven trim (see exit-pose.ts)
      bodyQuat = bodyToInertialQuat(exitPose.roll, exitPose.theta, exitPose.psi)
    } else if (isGround) {
      // Ground mode: stand upright, chest facing the head's heading when sensor
      // data is loaded (matches the inertial scene); else heading from flying index
      const headHeading = this.headRenderer?.hasSensorData
        ? this.headRenderer.getHeadingAtTime(pt.processed.t)
        : null
      const groundHeading = headHeading ?? (this.exitEstimate
        ? this.data![Math.min(this.exitEstimate.flyingIndex, this.data!.length - 1)].aero.psi
        : pt.aero.psi)
      bodyQuat = bodyToInertialQuat(0, Math.PI / 2, groundHeading)
    } else if (deployPose?.valid[this.currentIndex]) {
      // PC toss → canopy flight (see deploy-pose.ts): the view frame is the pilot
      // pre-line-stretch and eases to the canopy frame after it; the pilot's
      // pendulum swing shows up as rotation relative to that frame.
      bodyQuat = deployPose.frame[this.currentIndex]
      pilotRelQuat = bodyQuat.clone().invert().multiply(deployPose.pilot[this.currentIndex])
    } else if (canopyPhase && !this.deployTimeline && effectiveCs) {
      bodyQuat = bodyToInertialQuat(effectiveCs.phi, effectiveCs.theta, effectiveCs.psi)
    } else {
      bodyQuat = bodyToInertialQuat(pt.aero.roll, pt.aero.theta, pt.aero.psi)
    }

    // Body frame: rotate world by INVERSE body quat
    // This makes the world rotate around the stationary vehicle
    const inverseBodyQuat = bodyQuat.clone().invert()
    this.worldGroup.quaternion.copy(inverseBodyQuat)

    // Update gravity indicator in body frame
    this.bodyRateAxis.updateGravity(inverseBodyQuat)

    // Update euler axes in body scene (for "all" mode)
    // φθψ are inertial-fixed, so they rotate with the world = inverse body quat
    if (this.eulerAxis.group.visible) {
      this.eulerAxis.group.quaternion.copy(inverseBodyQuat)
    }

    // Also need to rotate the translation by the inverse quat
    // so position offset is in body frame coordinates
    const translatedPos = vehicleScenePos.clone().negate()
    translatedPos.applyQuaternion(inverseBodyQuat)
    this.worldGroup.position.copy(translatedPos)

    // Vehicle at origin: pilot pose relative to the view frame (deploy/canopy flight),
    // else identity (or the nominal hang pitch under canopy without a pose series)
    this.model.position.set(0, 0, 0)
    if (pilotRelQuat) {
      this.model.quaternion.copy(pilotRelQuat)
    } else if ((isPostLineStretch || (canopyPhase && !this.deployTimeline && !isPreLineStretch)) || isFullFlight) {
      const hangPitch = new THREE.Quaternion().setFromAxisAngle(
        new THREE.Vector3(1, 0, 0), -DEPLOY_POSE_PARAMS.HANG_PITCH_DEG * Math.PI / 180
      )
      this.model.quaternion.copy(hangPitch)
    } else {
      this.model.quaternion.identity()
    }
    // Wingsuit wireframes follow the model's pose (identity in cruise,
    // hangPitch under canopy/ground) so they remain registered to the GLB.
    if (this.wingsuitWireframes) {
      this.wingsuitWireframes.group.position.set(0, 0, 0)
      this.wingsuitWireframes.group.quaternion.copy(this.model.quaternion)
    }
    // Mass overlay: align CG sphere with body skin's true CG.
    if (this.wingsuitMassOverlay) {
      const offset = new THREE.Vector3(0, 0, -this.wingsuitCgOffsetScene)
        .applyQuaternion(this.model.quaternion)
      this.wingsuitMassOverlay.group.position.copy(this.model.position).add(offset)
      this.wingsuitMassOverlay.group.quaternion.copy(this.model.quaternion)
    }

    // Head model — use bodyQuat for relative rotation computation
    if (this.headRenderer) {
      this.headRenderer.update(pt.processed.t, this.model.position, this.model.quaternion, MODEL_SCALE, bodyQuat)
    }

    // Canopy in body frame — deploy-aware
    const BASE_CANOPY_SCALE_BF = 1.39 * 0.66  // body frame uses slightly different base scale
    // Canopy origin offset and attitude (post-line-stretch lerp), see deploy-chain.ts
    const chainFrame = this.deployTimeline?.chain[this.currentIndex]
    const canopyOffsetM = chainFrame?.canopyOffset
    const canopyOffsetScene = canopyOffsetM
      ? nedToThreeJS(canopyOffsetM).multiplyScalar(GPS_METERS_TO_SCENE)
      : new THREE.Vector3()
    const canopyQ: THREE.Quaternion | null = chainFrame?.canopyQuat
      ?? (effectiveCs ? bodyToInertialQuat(effectiveCs.phi, effectiveCs.theta, effectiveCs.psi) : null)
    if (this.canopyModel) {
      if (isDeploying) {
        // During deployment: only show canopy from line_stretch onward, span/chord scaled with the slider
        if (isPostLineStretch && !isPreLineStretch && drp!.deployFraction > 0.05 && canopyQ) {
          this.canopyModel.visible = true
          const sc = canopyDeployScale(drp!.deployFraction)
          this.canopyModel.scale.set(BASE_CANOPY_SCALE_BF * sc.span, BASE_CANOPY_SCALE_BF, BASE_CANOPY_SCALE_BF * sc.chord)
          this.canopyModel.position.copy(canopyOffsetScene).applyQuaternion(inverseBodyQuat)
          this.canopyModel.quaternion.copy(inverseBodyQuat.clone().multiply(canopyQ))
        } else {
          this.canopyModel.visible = false
        }
      } else if (canopyQ && (isFullFlight || isLanding || (canopyPhase && !this.deployTimeline))) {
        this.canopyModel.visible = true
        this.canopyModel.scale.set(BASE_CANOPY_SCALE_BF, BASE_CANOPY_SCALE_BF, BASE_CANOPY_SCALE_BF)
        this.canopyModel.position.set(0, 0, 0)
        this.canopyModel.quaternion.copy(inverseBodyQuat.clone().multiply(canopyQ))
      } else {
        this.canopyModel.visible = false
      }
    }

    // Slider rides on the canopy group: slides down the lines with the deploy fraction
    if (this.deploySlider && this.canopyModel?.visible) {
      this.deploySlider.update(drp ? drp.deployFraction : 1)
    }

    // Note: We deliberately do NOT touch model.visible / canopyModel.visible here.
    // setGlbHidden() handles the per-mesh hide once via applyGlbHide(); the
    // per-frame canopy show/hide above sets only the *group* visibility, so the
    // mesh-hide persists. Wireframes parented to canopyModel inherit the group
    // toggle, so they appear only during canopy phase — the desired behavior.

    // Aero overlay at origin (body frame — vectors are native)
    // Pre-line-stretch: show wingsuit aero even if flight mode says canopy
    const showCanopyAero = (isPostLineStretch || (canopyPhase && !this.deployTimeline)) && !isPreLineStretch
    const origin = new THREE.Vector3(0, 0, 0)
    if (!showCanopyAero) {
      // Prescribed ground / exit pose: airflow from the pilot's actual attitude
      this.aeroOverlay.attitudeQuat = (exitPose || isGround) ? bodyQuat.clone() : undefined
      this.aeroOverlay.update(pt, origin)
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
      // Displaced / re-oriented canopy: shift the draw origin (in the displayed frame) and the
      // lever arms (in the canopy's body axes), and orient the overlay axes with the rendered canopy
      const dBodyThree = canopyOffsetM && canopyQ
        ? nedToThreeJS(canopyOffsetM).applyQuaternion(canopyQ.clone().invert())
        : new THREE.Vector3()
      this.canopyAeroOverlay.canopyDisplacementNED = threeJSToNed(dBodyThree)
      this.canopyAeroOverlay.axesQuat = canopyQ ? inverseBodyQuat.clone().multiply(canopyQ) : undefined
      this.canopyAeroOverlay.inertialQuat = canopyQ ?? undefined
      this.canopyAeroOverlay.update(pt, canopyOffsetScene.clone().applyQuaternion(inverseBodyQuat))
    } else {
      this.aeroOverlay.hide()
      this.canopyAeroOverlay.hide()
    }
    this.windVector.visible = this.aeroOverlay.displayOptions.windVectorVisible
    const windPosition = this.wingsuitMassOverlay?.group.position ?? this.model.position
    this.windVector.update(pt, windPosition, inverseBodyQuat)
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
    this.controls.enableDamping = false
    this.camera.position.copy(position)
    this.camera.zoom = zoom
    this.camera.updateProjectionMatrix()
    this.controls.update()
    this.controls.enableDamping = true
  }

  releaseKeyframeOverride() { /* no-op */ }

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
