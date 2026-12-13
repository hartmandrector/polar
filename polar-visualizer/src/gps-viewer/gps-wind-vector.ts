import * as THREE from 'three'
import type { GPSPipelinePoint } from '../gps/types'
import { nedToThreeJS } from '../viewer/frames'
import { GPS_METERS_TO_SCENE } from './deploy-chain'

const WIND_THRESHOLD = 0.05
const VECTOR_SCALE = 0.08
const MAX_VECTOR_LENGTH = 0.9
const MIN_VECTOR_LENGTH = 0.08
const WIND_COLOR = 0x46c3ff

export class GPSWindVector {
  readonly group = new THREE.Group()
  private readonly arrow = new THREE.ArrowHelper(
    new THREE.Vector3(1, 0, 0),
    new THREE.Vector3(),
    MIN_VECTOR_LENGTH,
    WIND_COLOR,
    0.15,
    0.1,
  )
  private readonly marker = new THREE.Mesh(
    new THREE.SphereGeometry(0.055, 12, 8),
    new THREE.MeshBasicMaterial({ color: WIND_COLOR }),
  )
  visible = true

  constructor(parent: THREE.Object3D) {
    this.group.name = 'gps-wind-vector'
    this.arrow.name = 'gps-wind-arrow'
    this.marker.name = 'gps-wind-marker'
    this.group.add(this.arrow, this.marker)
    parent.add(this.group)
  }

  update(
    point: GPSPipelinePoint,
    position: THREE.Vector3,
    frameQuat?: THREE.Quaternion,
  ): void {
    const p = point.processed
    // The pipeline stores wind-from; ground minus air points downwind, toward the pilot.
    const flowNED = {
      x: p.velN - p.airN,
      y: p.velE - p.airE,
      z: p.velD - p.airD,
    }
    const flow = nedToThreeJS(flowNED)
    if (frameQuat) flow.applyQuaternion(frameQuat)
    const speed = flow.length()
    this.group.position.copy(position)
    this.group.visible = this.visible && speed > WIND_THRESHOLD
    if (!this.group.visible) return

    flow.normalize()
    const sphereRadius = GPS_METERS_TO_SCENE
    const tail = flow.clone().multiplyScalar(-sphereRadius)
    const length = Math.min(MAX_VECTOR_LENGTH, Math.max(MIN_VECTOR_LENGTH, speed * VECTOR_SCALE))
    this.marker.position.copy(tail)
    this.arrow.position.copy(tail)
    this.arrow.setDirection(flow)
    this.arrow.setLength(length, Math.min(0.18, length * 0.4), Math.min(0.12, length * 0.25))
  }
}
