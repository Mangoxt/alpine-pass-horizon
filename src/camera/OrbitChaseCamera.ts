import * as THREE from 'three';
import type { RoadSampleInfo, TerrainModule, VehicleTelemetry } from '../types/game';

const BASE_FOV = 50;
const MAX_FOV = 60;
const DEFAULT_DISTANCE = 6.0;
const MIN_DISTANCE = 3.8;
const MAX_DISTANCE = 11.0;

const DEFAULT_ORBIT_PITCH = 0.21;
const MIN_ORBIT_PITCH = 0.06;
const MAX_ORBIT_PITCH = 1.15;

const LOOK_AHEAD_DISTANCE = 4.5;
const LOOK_HEIGHT = 1.05;
const ORBIT_PIVOT_HEIGHT = 0.95;

const MIN_TERRAIN_CLEARANCE = 0.9;
const TUNNEL_CEILING_CLEARANCE = 4.8;

const YAW_SENSITIVITY = 0.0052;
const PITCH_SENSITIVITY = 0.0044;
const WHEEL_ZOOM_STEP = 0.0045;

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function dampAlpha(lambda: number, dt: number): number {
  return 1 - Math.exp(-lambda * dt);
}

function wrapAngleRad(angle: number): number {
  let a = (angle + Math.PI) % (Math.PI * 2);
  if (a < 0) a += Math.PI * 2;
  return a - Math.PI;
}

export type OrbitChaseCameraTerrain = Pick<
  TerrainModule,
  'getHeightAt' | 'getNearestRoadPoint' | 'getRoadSampleAtT'
>;

export interface OrbitChaseCameraOptions {
  camera: THREE.PerspectiveCamera;
  domElement: HTMLElement;
  terrain?: OrbitChaseCameraTerrain;
  getTerrainHeight?: (x: number, z: number) => number;
  getRoadSampleNear?: (pos: THREE.Vector3, out: RoadSampleInfo) => boolean;
}

/**
 * Photorealistic Forza-style chase camera with smooth right-mouse-button free orbit,
 * mouse-wheel zoom, velocity-blended drift framing, dynamic speed FOV, terrain clearance,
 * and tunnel ceiling clamping. Zero per-frame allocations in update().
 */
export class OrbitChaseCamera {
  private readonly camera: THREE.PerspectiveCamera;
  private readonly domElement: HTMLElement;
  private readonly getTerrainHeight: (x: number, z: number) => number;
  private readonly getRoadSampleNear: ((pos: THREE.Vector3, out: RoadSampleInfo) => boolean) | null;

  private readonly currentPosition = new THREE.Vector3();
  private readonly currentLookAt = new THREE.Vector3();
  private readonly followHeading = new THREE.Vector3(0, 0, 1);

  // Pre-allocated scratch vectors (zero per-frame allocations)
  private readonly tmpForward = new THREE.Vector3();
  private readonly tmpCarHeadingFlat = new THREE.Vector3();
  private readonly tmpVelDir = new THREE.Vector3();
  private readonly tmpDesiredHeading = new THREE.Vector3();
  private readonly tmpDesiredPos = new THREE.Vector3();
  private readonly tmpDesiredLook = new THREE.Vector3();
  private readonly tmpScanSample: RoadSampleInfo = {
    t: 0,
    arcLength: 0,
    position: new THREE.Vector3(),
    tangent: new THREE.Vector3(),
    normal: new THREE.Vector3(),
    right: new THREE.Vector3(),
    curvature: 0,
    bankAngle: 0,
    isBridge: false,
    isTunnel: false,
  };
  private cachedRoadT = 0;
  private hasCachedRoadT = false;
  private readonly tmpRoadSample: RoadSampleInfo = {
    t: 0,
    arcLength: 0,
    position: new THREE.Vector3(),
    tangent: new THREE.Vector3(),
    normal: new THREE.Vector3(),
    right: new THREE.Vector3(),
    curvature: 0,
    bankAngle: 0,
    isBridge: false,
    isTunnel: false,
  };

  private initialized = false;
  private disposed = false;

  // Orbit & zoom state
  private isOrbiting = false;
  private lastPointerX = 0;
  private lastPointerY = 0;
  private targetOrbitYaw = 0;
  private currentOrbitYaw = 0;
  private targetOrbitPitch = DEFAULT_ORBIT_PITCH;
  private currentOrbitPitch = DEFAULT_ORBIT_PITCH;
  private targetDistance = DEFAULT_DISTANCE;
  private currentDistance = DEFAULT_DISTANCE;

  private readonly onMouseDownBound: (e: MouseEvent) => void;
  private readonly onMouseMoveBound: (e: MouseEvent) => void;
  private readonly onMouseUpBound: (e: MouseEvent) => void;
  private readonly onContextMenuBound: (e: MouseEvent) => void;
  private readonly onWheelBound: (e: WheelEvent) => void;
  private readonly onBlurBound: () => void;

  constructor(options: OrbitChaseCameraOptions) {
    this.camera = options.camera;
    this.domElement = options.domElement;

    if (options.getTerrainHeight) {
      this.getTerrainHeight = options.getTerrainHeight;
    } else if (options.terrain) {
      const terrain = options.terrain;
      this.getTerrainHeight = (x, z) => terrain.getHeightAt(x, z);
    } else {
      this.getTerrainHeight = () => 0;
    }

    if (options.getRoadSampleNear) {
      this.getRoadSampleNear = options.getRoadSampleNear;
    } else if (
      options.terrain &&
      typeof options.terrain.getRoadSampleAtT === 'function'
    ) {
      const terrain = options.terrain;
      this.getRoadSampleNear = (pos, out) => {
        let bestT = this.cachedRoadT;
        let bestDistSq = Infinity;

        if (this.hasCachedRoadT) {
          const windowRadius = 0.04;
          const localSteps = 13;
          for (let i = 0; i < localSteps; i++) {
            const offset = -windowRadius + (2 * windowRadius * i) / (localSteps - 1);
            const candT = (((this.cachedRoadT + offset) % 1) + 1) % 1;
            terrain.getRoadSampleAtT(candT, this.tmpScanSample);
            const dSq = pos.distanceToSquared(this.tmpScanSample.position);
            if (dSq < bestDistSq) {
              bestDistSq = dSq;
              bestT = candT;
            }
          }
        }

        if (!this.hasCachedRoadT || bestDistSq > 32 * 32) {
          const globalSteps = 64;
          bestDistSq = Infinity;
          for (let i = 0; i < globalSteps; i++) {
            const candT = i / globalSteps;
            terrain.getRoadSampleAtT(candT, this.tmpScanSample);
            const dSq = pos.distanceToSquared(this.tmpScanSample.position);
            if (dSq < bestDistSq) {
              bestDistSq = dSq;
              bestT = candT;
            }
          }
        }

        const fineStep = 0.004;
        for (let j = -3; j <= 3; j++) {
          const candT = (((bestT + j * fineStep) % 1) + 1) % 1;
          terrain.getRoadSampleAtT(candT, this.tmpScanSample);
          const dSq = pos.distanceToSquared(this.tmpScanSample.position);
          if (dSq < bestDistSq) {
            bestDistSq = dSq;
            bestT = candT;
          }
        }

        this.cachedRoadT = bestT;
        this.hasCachedRoadT = true;
        terrain.getRoadSampleAtT(bestT, out);
        return true;
      };
    } else {
      this.getRoadSampleNear = null;
    }

    this.onMouseDownBound = this.handleMouseDown.bind(this);
    this.onMouseMoveBound = this.handleMouseMove.bind(this);
    this.onMouseUpBound = this.handleMouseUp.bind(this);
    this.onContextMenuBound = this.handleContextMenu.bind(this);
    this.onWheelBound = this.handleWheel.bind(this);
    this.onBlurBound = this.endOrbit.bind(this);

    this.domElement.addEventListener('mousedown', this.onMouseDownBound);
    window.addEventListener('mousemove', this.onMouseMoveBound);
    window.addEventListener('mouseup', this.onMouseUpBound);
    this.domElement.addEventListener('contextmenu', this.onContextMenuBound);
    this.domElement.addEventListener('wheel', this.onWheelBound, { passive: false });
    window.addEventListener('blur', this.onBlurBound);
  }

  private handleContextMenu(e: MouseEvent): void {
    e.preventDefault();
  }

  private handleMouseDown(e: MouseEvent): void {
    if (this.disposed || e.button !== 2) return;
    e.preventDefault();
    this.isOrbiting = true;
    this.lastPointerX = e.clientX;
    this.lastPointerY = e.clientY;
  }

  private handleMouseMove(e: MouseEvent): void {
    if (this.disposed || !this.isOrbiting) return;
    if ((e.buttons & 2) === 0) {
      this.endOrbit();
      return;
    }

    const dx = e.clientX - this.lastPointerX;
    const dy = e.clientY - this.lastPointerY;
    this.lastPointerX = e.clientX;
    this.lastPointerY = e.clientY;

    this.targetOrbitYaw -= dx * YAW_SENSITIVITY;
    this.targetOrbitPitch = clamp(
      this.targetOrbitPitch + dy * PITCH_SENSITIVITY,
      MIN_ORBIT_PITCH,
      MAX_ORBIT_PITCH
    );
  }

  private handleMouseUp(e: MouseEvent): void {
    if (e.button === 2) {
      this.endOrbit();
    }
  }

  private endOrbit(): void {
    if (!this.isOrbiting) return;
    this.isOrbiting = false;
    this.currentOrbitYaw = wrapAngleRad(this.currentOrbitYaw);
    this.targetOrbitYaw = 0;
    this.targetOrbitPitch = DEFAULT_ORBIT_PITCH;
  }

  private handleWheel(e: WheelEvent): void {
    if (this.disposed) return;
    e.preventDefault();
    const delta = clamp(e.deltaY, -160, 160);
    this.targetDistance = clamp(
      this.targetDistance + delta * WHEEL_ZOOM_STEP,
      MIN_DISTANCE,
      MAX_DISTANCE
    );
  }

  resetOrbit(): void {
    this.isOrbiting = false;
    this.targetOrbitYaw = 0;
    this.currentOrbitYaw = 0;
    this.targetOrbitPitch = DEFAULT_ORBIT_PITCH;
    this.currentOrbitPitch = DEFAULT_ORBIT_PITCH;
  }

  snapToTarget(position: THREE.Vector3, quaternion: THREE.Quaternion): void {
    this.tmpForward.set(0, 0, 1).applyQuaternion(quaternion);
    this.tmpCarHeadingFlat.copy(this.tmpForward);
    this.tmpCarHeadingFlat.y *= 0.35;
    if (this.tmpCarHeadingFlat.lengthSq() < 1e-6) {
      this.tmpCarHeadingFlat.set(0, 0, 1);
    } else {
      this.tmpCarHeadingFlat.normalize();
    }

    this.followHeading.copy(this.tmpCarHeadingFlat);
    this.resetOrbit();
    this.currentDistance = this.targetDistance;

    const baseYaw = Math.atan2(this.followHeading.x, this.followHeading.z);
    const horizDist = this.currentDistance * Math.cos(this.currentOrbitPitch);
    const vertOffset = this.currentDistance * Math.sin(this.currentOrbitPitch);

    this.currentPosition.set(
      position.x - Math.sin(baseYaw) * horizDist,
      position.y + ORBIT_PIVOT_HEIGHT + vertOffset,
      position.z - Math.cos(baseYaw) * horizDist
    );

    this.applyClearances(position, this.currentPosition);

    this.currentLookAt
      .copy(position)
      .addScaledVector(this.followHeading, LOOK_AHEAD_DISTANCE);
    this.currentLookAt.y += LOOK_HEIGHT;

    this.camera.position.copy(this.currentPosition);
    this.camera.lookAt(this.currentLookAt);

    if (Math.abs(this.camera.fov - BASE_FOV) > 0.01) {
      this.camera.fov = BASE_FOV;
      this.camera.updateProjectionMatrix();
    }

    this.initialized = true;
  }

  private applyClearances(carPos: THREE.Vector3, camPos: THREE.Vector3): void {
    const terrainY = this.getTerrainHeight(camPos.x, camPos.z);
    const minGroundY = Number.isFinite(terrainY) ? terrainY + MIN_TERRAIN_CLEARANCE : -Infinity;

    let maxCeilingY = Infinity;
    if (this.getRoadSampleNear && this.getRoadSampleNear(camPos, this.tmpRoadSample)) {
      if (this.tmpRoadSample.isTunnel) {
        const dx = camPos.x - this.tmpRoadSample.position.x;
        const dz = camPos.z - this.tmpRoadSample.position.z;
        if (dx * dx + dz * dz < 196) {
          maxCeilingY = this.tmpRoadSample.position.y + TUNNEL_CEILING_CLEARANCE;
        }
      } else if (this.getRoadSampleNear(carPos, this.tmpRoadSample) && this.tmpRoadSample.isTunnel) {
        maxCeilingY = this.tmpRoadSample.position.y + TUNNEL_CEILING_CLEARANCE;
      }
    }

    if (camPos.y > maxCeilingY && maxCeilingY > minGroundY) {
      camPos.y = maxCeilingY;
    }
    if (camPos.y < minGroundY) {
      camPos.y = minGroundY;
    }
  }

  update(dt: number, telemetry: VehicleTelemetry): void {
    if (this.disposed) return;

    const targetPos = telemetry.interpolatedPosition;
    const targetQuat = telemetry.interpolatedQuaternion;

    if (!this.initialized) {
      this.snapToTarget(targetPos, targetQuat);
      return;
    }

    const clampedDt = clamp(dt, 0.0001, 0.05);

    // Car forward direction (+Z in car local space), damped pitch for road grade
    this.tmpForward.set(0, 0, 1).applyQuaternion(targetQuat);
    this.tmpCarHeadingFlat.copy(this.tmpForward);
    this.tmpCarHeadingFlat.y *= 0.35;
    if (this.tmpCarHeadingFlat.lengthSq() < 1e-6) {
      this.tmpCarHeadingFlat.set(0, 0, 1);
    } else {
      this.tmpCarHeadingFlat.normalize();
    }

    // Velocity-blended drift follow angle when not actively orbiting
    this.tmpDesiredHeading.copy(this.tmpCarHeadingFlat);
    const orbitWeight = clamp(
      this.isOrbiting ? 1 : Math.abs(this.currentOrbitYaw) / 0.35,
      0,
      1
    );
    const forwardDotVel = telemetry.velocity.dot(this.tmpForward);
    if (
      orbitWeight < 0.99 &&
      telemetry.speedKmh > 20 &&
      forwardDotVel > 1.5 &&
      telemetry.velocity.lengthSq() > 1
    ) {
      this.tmpVelDir.copy(telemetry.velocity);
      this.tmpVelDir.y *= 0.35;
      if (this.tmpVelDir.lengthSq() > 1e-6) {
        this.tmpVelDir.normalize();
        const speedWeight = clamp((telemetry.speedKmh - 20) / 80, 0, 1) * 0.44 * (1 - orbitWeight);
        this.tmpDesiredHeading.lerp(this.tmpVelDir, speedWeight).normalize();
      }
    }

    this.followHeading.lerp(this.tmpDesiredHeading, dampAlpha(6.0, clampedDt)).normalize();

    // Smooth orbit angles & spring-back when RMB is released
    const orbitLambda = this.isOrbiting ? 20.0 : 6.2;
    const orbitAlpha = dampAlpha(orbitLambda, clampedDt);
    this.currentOrbitYaw += (this.targetOrbitYaw - this.currentOrbitYaw) * orbitAlpha;
    this.currentOrbitPitch += (this.targetOrbitPitch - this.currentOrbitPitch) * orbitAlpha;
    if (!this.isOrbiting && Math.abs(this.currentOrbitYaw) < 0.0005) {
      this.currentOrbitYaw = 0;
    }

    // Smooth wheel zoom + subtle speed pullback
    this.currentDistance += (this.targetDistance - this.currentDistance) * dampAlpha(12.0, clampedDt);
    const speedNorm = clamp(telemetry.speedKmh / 240, 0, 1);
    const dynamicDist = this.currentDistance + speedNorm * 0.55;

    // Road slope pitch contribution fades out during high overhead orbit
    const slopePitch = -Math.asin(clamp(this.followHeading.y, -0.45, 0.45)) * 0.45 * (1 - orbitWeight);
    const effectivePitch = clamp(
      this.currentOrbitPitch + slopePitch - speedNorm * 0.025 * (1 - orbitWeight),
      MIN_ORBIT_PITCH,
      MAX_ORBIT_PITCH
    );

    const baseYaw = Math.atan2(this.followHeading.x, this.followHeading.z);
    const totalYaw = baseYaw + this.currentOrbitYaw;

    const horizDist = dynamicDist * Math.cos(effectivePitch);
    const vertOffset = dynamicDist * Math.sin(effectivePitch);

    this.tmpDesiredPos.set(
      targetPos.x - Math.sin(totalYaw) * horizDist,
      targetPos.y + ORBIT_PIVOT_HEIGHT + vertOffset,
      targetPos.z - Math.cos(totalYaw) * horizDist
    );

    this.applyClearances(targetPos, this.tmpDesiredPos);

    const lookAhead = LOOK_AHEAD_DISTANCE * (1 - orbitWeight * 0.9);
    this.tmpDesiredLook
      .copy(targetPos)
      .addScaledVector(this.tmpCarHeadingFlat, lookAhead);
    this.tmpDesiredLook.y += LOOK_HEIGHT;

    const posAlpha = dampAlpha(this.isOrbiting ? 18.0 : 10.5, clampedDt);
    const lookAlpha = dampAlpha(16.0, clampedDt);

    this.currentPosition.lerp(this.tmpDesiredPos, posAlpha);
    this.applyClearances(targetPos, this.currentPosition);
    this.currentLookAt.lerp(this.tmpDesiredLook, lookAlpha);

    this.camera.position.copy(this.currentPosition);
    this.camera.lookAt(this.currentLookAt);

    // Dynamic FOV: 50° -> 60° with speed
    const targetFov = BASE_FOV + (MAX_FOV - BASE_FOV) * Math.pow(speedNorm, 0.9);
    const nextFov =
      this.camera.fov + (targetFov - this.camera.fov) * dampAlpha(4.8, clampedDt);
    if (Math.abs(nextFov - this.camera.fov) > 0.01) {
      this.camera.fov = nextFov;
      this.camera.updateProjectionMatrix();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.isOrbiting = false;
    this.domElement.removeEventListener('mousedown', this.onMouseDownBound);
    window.removeEventListener('mousemove', this.onMouseMoveBound);
    window.removeEventListener('mouseup', this.onMouseUpBound);
    this.domElement.removeEventListener('contextmenu', this.onContextMenuBound);
    this.domElement.removeEventListener('wheel', this.onWheelBound);
    window.removeEventListener('blur', this.onBlurBound);
  }
}
