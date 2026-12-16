import * as THREE from 'three';
import type { PhysicsWorld, SuspensionVehicle, VehicleControlInput } from '../physics';
import type {
  RoadPoint,
  RoadSampleInfo,
  TerrainModule,
  VehicleTelemetry,
} from '../types/game';
import type { OpponentCarSpec, OpponentCarVisual } from './OpponentCarVisual';

export interface RacerSpatialState {
  id: string;
  position: THREE.Vector3;
  t: number;
  speedMs: number;
}

const LOOKAHEAD_SCANS_M: readonly number[] = [22, 38, 56, 74, 92];
const STUCK_SPEED_KMH = 2.5;
const STUCK_TIMEOUT_SEC = 3.5;
const OFF_ROAD_RESET_DIST_M = 16.0;

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function wrapT(t: number): number {
  const m = t % 1;
  return m < 0 ? m + 1 : m;
}

function shortestSignedTDelta(fromT: number, toT: number): number {
  let d = toT - fromT;
  if (d > 0.5) d -= 1;
  if (d < -0.5) d += 1;
  return d;
}

function createScratchRoadSample(): RoadSampleInfo {
  return {
    t: 0,
    arcLength: 0,
    position: new THREE.Vector3(),
    tangent: new THREE.Vector3(0, 0, 1),
    normal: new THREE.Vector3(0, 1, 0),
    right: new THREE.Vector3(1, 0, 0),
    curvature: 0,
    bankAngle: 0,
    isBridge: false,
    isTunnel: false,
  };
}

export class AIOpponent {
  public readonly spec: OpponentCarSpec;
  public readonly visual: OpponentCarVisual;
  public readonly vehicle: SuspensionVehicle;

  public currentT = 0;
  public lateralOffsetFromRoad = 0;

  private readonly terrain: TerrainModule;
  private startGridPoint: RoadPoint;
  private startGridT = 0;

  private dynamicLaneOffset: number;
  private stuckTimer = 0;
  private offRoadTimer = 0;

  // Pre-allocated scratch objects (zero per-frame allocations)
  private readonly controlInput: VehicleControlInput = {
    throttle: 0,
    brake: 0,
    steer: 0,
    handbrake: false,
  };
  private readonly tmpSample: RoadSampleInfo = createScratchRoadSample();
  private readonly tmpScanSample: RoadSampleInfo = createScratchRoadSample();
  private readonly tmpRoadCenter = new THREE.Vector3();
  private readonly tmpRoadRight = new THREE.Vector3();
  private readonly tmpTargetPos = new THREE.Vector3();
  private readonly tmpToTarget = new THREE.Vector3();
  private readonly tmpDelta = new THREE.Vector3();
  private readonly tmpForward = new THREE.Vector3();
  private readonly tmpLeft = new THREE.Vector3();
  private readonly tmpUp = new THREE.Vector3();
  private readonly tmpAngVel = new THREE.Vector3();
  private readonly tmpResetPoint: RoadPoint = {
    position: new THREE.Vector3(),
    tangent: new THREE.Vector3(0, 0, 1),
    normal: new THREE.Vector3(0, 1, 0),
    right: new THREE.Vector3(1, 0, 0),
    t: 0,
  };

  constructor(
    spec: OpponentCarSpec,
    visual: OpponentCarVisual,
    physicsWorld: PhysicsWorld,
    terrain: TerrainModule,
    startGridPoint: RoadPoint
  ) {
    this.spec = spec;
    this.visual = visual;
    this.terrain = terrain;
    this.startGridPoint = {
      position: startGridPoint.position.clone(),
      tangent: startGridPoint.tangent.clone(),
      normal: startGridPoint.normal.clone(),
      right: startGridPoint.right.clone(),
      t: startGridPoint.t,
    };
    this.startGridT = startGridPoint.t;
    this.currentT = startGridPoint.t;
    this.dynamicLaneOffset = spec.preferredLaneOffset;

    this.vehicle = physicsWorld.createVehicle(visual.metrics, startGridPoint, {
      massKg: 1420,
      frontDriveBias: 0.32,
      peakEngineForceN: 13400 + spec.driverSkill * 600,
      topSpeedKmh: 226 + spec.driverSkill * 22,
      tireGripScale: 1.5,
    });
  }

  public setStartGrid(gridPoint: RoadPoint): void {
    this.startGridPoint.position.copy(gridPoint.position);
    this.startGridPoint.tangent.copy(gridPoint.tangent);
    this.startGridPoint.normal.copy(gridPoint.normal);
    this.startGridPoint.right.copy(gridPoint.right);
    this.startGridPoint.t = gridPoint.t;
    this.startGridT = gridPoint.t;
  }

  public resetToGrid(): void {
    this.currentT = this.startGridT;
    this.dynamicLaneOffset = this.spec.preferredLaneOffset;
    this.stuckTimer = 0;
    this.offRoadTimer = 0;
    this.controlInput.throttle = 0;
    this.controlInput.brake = 1;
    this.controlInput.steer = 0;
    this.controlInput.handbrake = true;
    this.vehicle.setControlInput(this.controlInput);
    this.vehicle.resetToRoad(this.startGridPoint);
    this.visual.update(this.vehicle.getTelemetry(), 0);
  }

  /**
   * Computes AI spline steering, curvature speed control, traffic avoidance,
   * and stuck recovery for the current frame. Zero allocations.
   */
  public updateControl(
    dt: number,
    raceStarted: boolean,
    allRacers: readonly RacerSpatialState[],
    selfIndex: number
  ): void {
    const telemetry = this.vehicle.getTelemetry();
    const pos = telemetry.position;

    this.updateNearestT(pos);

    if (!raceStarted) {
      this.stuckTimer = 0;
      this.offRoadTimer = 0;
      this.controlInput.throttle = 0;
      this.controlInput.brake = 1;
      this.controlInput.steer = 0;
      this.controlInput.handbrake = true;
      this.vehicle.setControlInput(this.controlInput);
      return;
    }

    const roadLen = Math.max(100, this.terrain.roadLength);
    const maxSafeLane = Math.max(1.2, this.terrain.roadHalfWidth - 1.45);

    // 1. Stuck & off-road recovery
    if (telemetry.speedKmh < STUCK_SPEED_KMH) {
      this.stuckTimer += dt;
    } else {
      this.stuckTimer = Math.max(0, this.stuckTimer - dt * 2.0);
    }

    if (Math.abs(this.lateralOffsetFromRoad) > OFF_ROAD_RESET_DIST_M) {
      this.offRoadTimer += dt;
    } else {
      this.offRoadTimer = 0;
    }

    if (this.stuckTimer > STUCK_TIMEOUT_SEC || this.offRoadTimer > 1.5) {
      this.recoverToRoad();
      return;
    }

    // 2. Traffic & overtake lane offset modulation
    let desiredLane = clamp(this.spec.preferredLaneOffset, -maxSafeLane, maxSafeLane);
    let trafficSpeedCapMs = Infinity;

    this.terrain.getRoadSampleAtT(this.currentT, this.tmpSample);
    this.tmpRoadRight.copy(this.tmpSample.right);

    for (let i = 0; i < allRacers.length; i++) {
      if (i === selfIndex) continue;
      const other = allRacers[i];
      const dtSigned = shortestSignedTDelta(this.currentT, other.t);
      const aheadM = dtSigned * roadLen;
      if (aheadM < 1.0 || aheadM > 20.0) continue;

      this.tmpDelta.subVectors(other.position, this.tmpSample.position);
      const otherLat = this.tmpDelta.dot(this.tmpRoadRight);
      const latGap = otherLat - this.lateralOffsetFromRoad;

      if (Math.abs(latGap) < 2.85) {
        // Choose side with more available road width
        const goLeft = otherLat > 0.25 ? -1 : otherLat < -0.25 ? 1 : this.spec.preferredLaneOffset >= 0 ? 1 : -1;
        const passOffset = clamp(otherLat + goLeft * 2.8, -maxSafeLane, maxSafeLane);
        desiredLane = passOffset;

        if (aheadM < 10.5 && Math.abs(latGap) < 2.15) {
          const cap = Math.max(6.0, other.speedMs + (aheadM - 5.5) * 1.4);
          if (cap < trafficSpeedCapMs) {
            trafficSpeedCapMs = cap;
          }
        }
      }
    }

    const laneAlpha = 1 - Math.exp(-3.2 * dt);
    this.dynamicLaneOffset += (desiredLane - this.dynamicLaneOffset) * laneAlpha;
    this.dynamicLaneOffset = clamp(this.dynamicLaneOffset, -maxSafeLane, maxSafeLane);

    // 3. Curvature-aware speed planning across upcoming +22..92 m
    const maxStraightSpeedMs = (214 + this.spec.driverSkill * 22) / 3.6;
    const latAccelBudget = 11.4 * this.spec.driverSkill; // m/s^2 lateral cornering capability
    const brakeDecelBudget = 10.2; // m/s^2 comfortable braking deceleration

    let targetSpeedMs = maxStraightSpeedMs;

    for (let i = 0; i < LOOKAHEAD_SCANS_M.length; i++) {
      const scanDist = LOOKAHEAD_SCANS_M[i];
      const scanT = wrapT(this.currentT + scanDist / roadLen);
      this.terrain.getRoadSampleAtT(scanT, this.tmpScanSample);

      const absCurv = Math.abs(this.tmpScanSample.curvature);
      if (absCurv > 0.0012) {
        // Account for banking aiding lateral grip slightly
        const bankAssist = Math.abs(this.tmpScanSample.bankAngle) * 3.5;
        const vCorner = Math.sqrt((latAccelBudget + bankAssist) / absCurv);
        const vEntry = Math.sqrt(vCorner * vCorner + 2 * brakeDecelBudget * Math.max(0, scanDist - 12));
        if (vEntry < targetSpeedMs) {
          targetSpeedMs = vEntry;
        }
      }
    }

    // Narrow bridge caution for tighter control
    if (this.tmpSample.isBridge) {
      targetSpeedMs = Math.min(targetSpeedMs, 42.0);
    }

    targetSpeedMs = Math.min(targetSpeedMs, trafficSpeedCapMs);

    // 4. Lookahead target steering
    const speedMs = telemetry.speedMs;
    const lookAheadM = clamp(15.0 + speedMs * 0.42, 15.0, 28.0);
    const targetT = wrapT(this.currentT + lookAheadM / roadLen);
    this.terrain.getRoadSampleAtT(targetT, this.tmpSample);

    this.tmpTargetPos
      .copy(this.tmpSample.position)
      .addScaledVector(this.tmpSample.right, this.dynamicLaneOffset);

    this.tmpForward.set(0, 0, 1).applyQuaternion(telemetry.quaternion).normalize();
    this.tmpLeft.set(1, 0, 0).applyQuaternion(telemetry.quaternion).normalize();
    this.tmpUp.set(0, 1, 0).applyQuaternion(telemetry.quaternion).normalize();

    this.tmpToTarget.subVectors(this.tmpTargetPos, pos);
    const localForward = this.tmpToTarget.dot(this.tmpForward);
    const localLeft = this.tmpToTarget.dot(this.tmpLeft);

    const headingErr = Math.atan2(localLeft, Math.max(localForward, 2.0));
    const av = this.vehicle.getRigidBody().angvel();
    this.tmpAngVel.set(av.x, av.y, av.z);
    const yawRate = this.tmpAngVel.dot(this.tmpUp);

    // Smooth PD steering (+ = turn left)
    const steerGain = lerp(1.95, 2.55, clamp(speedMs / 45, 0, 1));
    const steerCmd = clamp(headingErr * steerGain - yawRate * 0.14, -1, 1);

    // 5. Smooth throttle / brake modulation
    const forwardSpeedMs = telemetry.velocity.dot(this.tmpForward);
    const speedErr = targetSpeedMs - forwardSpeedMs;

    // Reduce throttle slightly on sharp steering angles to prevent power-understeer
    const cornerThrottleScale = clamp(1.0 - Math.abs(steerCmd) * 0.35, 0.55, 1.0);

    let throttleCmd = 0;
    let brakeCmd = 0;

    if (speedErr > 0.8) {
      throttleCmd = clamp(speedErr / 7.5, 0.18, 1.0) * cornerThrottleScale;
      brakeCmd = 0;
    } else if (speedErr < -1.8) {
      throttleCmd = 0;
      brakeCmd = clamp((-speedErr - 1.5) / 8.5, 0.08, 0.92);
    } else {
      // Cruise maintenance band
      throttleCmd = clamp(0.18 + speedErr * 0.12, 0.0, 0.45) * cornerThrottleScale;
      brakeCmd = 0;
    }

    this.controlInput.throttle = throttleCmd;
    this.controlInput.brake = brakeCmd;
    this.controlInput.steer = steerCmd;
    this.controlInput.handbrake = false;
    this.vehicle.setControlInput(this.controlInput);
  }

  public syncVisual(dt: number): void {
    this.visual.update(this.vehicle.getTelemetry(), dt);
  }

  public getTelemetry(): VehicleTelemetry {
    return this.vehicle.getTelemetry();
  }

  private updateNearestT(pos: THREE.Vector3): void {
    const windowRadius = 0.032;
    const coarseSteps = 17;
    let bestT = this.currentT;
    let bestDistSq = Infinity;

    for (let i = 0; i < coarseSteps; i++) {
      const offset = -windowRadius + (2 * windowRadius * i) / (coarseSteps - 1);
      const candT = wrapT(this.currentT + offset);
      this.terrain.getRoadSampleAtT(candT, this.tmpSample);
      const dSq = pos.distanceToSquared(this.tmpSample.position);
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        bestT = candT;
      }
    }

    // Fine refinement
    const fineStep = (2 * windowRadius) / (coarseSteps - 1) * 0.35;
    for (let j = -3; j <= 3; j++) {
      const candT = wrapT(bestT + j * fineStep);
      this.terrain.getRoadSampleAtT(candT, this.tmpSample);
      const dSq = pos.distanceToSquared(this.tmpSample.position);
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        bestT = candT;
      }
    }

    // Global fallback if far off spline (zero-allocation coarse-to-fine scan)
    if (bestDistSq > 24 * 24) {
      const globalSteps = 64;
      bestDistSq = Infinity;
      for (let i = 0; i < globalSteps; i++) {
        const candT = i / globalSteps;
        this.terrain.getRoadSampleAtT(candT, this.tmpSample);
        const dSq = pos.distanceToSquared(this.tmpSample.position);
        if (dSq < bestDistSq) {
          bestDistSq = dSq;
          bestT = candT;
        }
      }
      const globalFineStep = (1 / globalSteps) * 0.35;
      for (let j = -3; j <= 3; j++) {
        const candT = wrapT(bestT + j * globalFineStep);
        this.terrain.getRoadSampleAtT(candT, this.tmpSample);
        const dSq = pos.distanceToSquared(this.tmpSample.position);
        if (dSq < bestDistSq) {
          bestDistSq = dSq;
          bestT = candT;
        }
      }
    }

    this.currentT = bestT;
    this.terrain.getRoadSampleAtT(this.currentT, this.tmpSample);
    this.tmpRoadCenter.copy(this.tmpSample.position);
    this.tmpDelta.subVectors(pos, this.tmpRoadCenter);
    this.lateralOffsetFromRoad = this.tmpDelta.dot(this.tmpSample.right);
  }

  private recoverToRoad(): void {
    this.terrain.getRoadSampleAtT(this.currentT, this.tmpSample);
    const safeOffset = clamp(this.spec.preferredLaneOffset, -2.2, 2.2);

    this.tmpResetPoint.position
      .copy(this.tmpSample.position)
      .addScaledVector(this.tmpSample.right, safeOffset);
    this.tmpResetPoint.tangent.copy(this.tmpSample.tangent);
    this.tmpResetPoint.normal.copy(this.tmpSample.normal);
    this.tmpResetPoint.right.copy(this.tmpSample.right);
    this.tmpResetPoint.t = this.tmpSample.t;

    this.stuckTimer = 0;
    this.offRoadTimer = 0;
    this.dynamicLaneOffset = safeOffset;
    this.vehicle.resetToRoad(this.tmpResetPoint);
  }

  public dispose(): void {
    this.visual.dispose();
  }
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}
