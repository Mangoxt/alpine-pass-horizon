import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type {
  CarMetrics,
  RoadPoint,
  SurfaceType,
  VehicleTelemetry,
  WheelTelemetry,
} from '../types/game';

export interface VehicleControlInput {
  /** Forward throttle in [0, 1]. */
  throttle: number;
  /** Service brake / reverse trigger in [0, 1]. */
  brake: number;
  /** Steering in [-1, 1]; positive = turn left (CCW around +Y). */
  steer: number;
  /** Handbrake engaged (Space). */
  handbrake: boolean;
}

export interface VehicleConfig {
  /** Total sprung mass in kg (default: 1420). */
  massKg?: number;
  /** Front-axle drive torque split in [0, 1] (default: 0.30 = 30% F / 70% R). */
  frontDriveBias?: number;
  /** Peak engine drive force in Newtons in 1st gear (default: 13800). */
  peakEngineForceN?: number;
  /** Top forward speed in km/h (default: 252). */
  topSpeedKmh?: number;
  /** Top reverse speed in km/h (default: 58). */
  maxReverseKmh?: number;
  /** Peak tire grip multiplier on asphalt (default: 1.48). */
  tireGripScale?: number;
}

export interface SurfaceProperties {
  grip: number;
  rollingDrag: number;
}

export const SURFACE_TABLE: Readonly<Record<SurfaceType, SurfaceProperties>> = {
  asphalt: { grip: 1.0, rollingDrag: 0.012 },
  bridge: { grip: 0.97, rollingDrag: 0.012 },
  rock: { grip: 0.8, rollingDrag: 0.025 },
  dirt: { grip: 0.72, rollingDrag: 0.042 },
  grass: { grip: 0.6, rollingDrag: 0.06 },
};

interface GearBand {
  readonly minKmh: number;
  readonly maxKmh: number;
  readonly torqueScale: number;
}

const GEAR_BANDS: readonly GearBand[] = [
  { minKmh: 0, maxKmh: 56, torqueScale: 1.05 },
  { minKmh: 46, maxKmh: 98, torqueScale: 0.85 },
  { minKmh: 86, maxKmh: 142, torqueScale: 0.7 },
  { minKmh: 128, maxKmh: 188, torqueScale: 0.58 },
  { minKmh: 172, maxKmh: 228, torqueScale: 0.48 },
  { minKmh: 210, maxKmh: 258, torqueScale: 0.4 },
];

const GRAVITY = 9.81;
const AIR_DENSITY = 1.225;
const AERO_CDA = 0.64;
const AERO_CLA = 0.88;

const DEFAULT_MASS_KG = 1420;
const DEFAULT_FRONT_DRIVE_BIAS = 0.3;
const DEFAULT_PEAK_ENGINE_FORCE = 13800;
const DEFAULT_TOP_SPEED_KMH = 252;
const DEFAULT_MAX_REVERSE_KMH = 58;
const DEFAULT_TIRE_GRIP_SCALE = 1.48;

const MAX_STEER_LOW_RAD = 0.48;
const MAX_STEER_HIGH_RAD = 0.13;
const HIGH_SPEED_STEER_KMH = 220;

const WHEEL_NAMES_COUNT = 4;

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/**
 * Smooth Pacejka-like saturation curve returning normalized force in [-1, 1]
 * with gentle kinetic drop-off past peak slip.
 */
function pacejkaNormalized(normalizedSlip: number): number {
  const x = clamp(normalizedSlip, -6, 6);
  const b = 1.38;
  const c = 1.36;
  const e = -0.32;
  const bx = b * x;
  return Math.sin(c * Math.atan(bx - e * (bx - Math.atan(bx))));
}

function createEmptyWheelTelemetry(): WheelTelemetry {
  return {
    grounded: false,
    contactPoint: new THREE.Vector3(),
    contactNormal: new THREE.Vector3(0, 1, 0),
    suspensionLength: 0,
    suspensionOffset: 0,
    compressionRatio: 0,
    spinAngle: 0,
    steerAngle: 0,
    loadN: 0,
    longitudinalSlip: 0,
    lateralSlip: 0,
    surface: 'asphalt',
    impactImpulse: 0,
  };
}

export type SurfaceLookupFn = (x: number, z: number) => SurfaceType;

/**
 * Full 4-wheel raycast spring-damper suspension & slip-based tire vehicle
 * running inside a shared Rapier World with zero per-step heap allocations.
 */
export class SuspensionVehicle {
  private readonly world: RAPIER.World;
  private readonly chassis: RAPIER.RigidBody;
  private readonly chassisCollider: RAPIER.Collider;
  private readonly metrics: CarMetrics;
  private readonly getSurfaceAt: SurfaceLookupFn;

  // Tuned vehicle parameters (immutable after construction)
  private readonly massKg: number;
  private readonly frontDriveBias: number;
  private readonly peakEngineForceN: number;
  private readonly topSpeedKmh: number;
  private readonly maxReverseKmh: number;
  private readonly tireGripScale: number;

  private readonly restLength: number;
  private readonly wheelRadius: number;
  private readonly maxDroop: number;
  private readonly maxBump: number;
  private readonly rayLength: number;
  private readonly targetSag: number;
  private readonly avgWheelY: number;

  private readonly kSpring: [number, number, number, number];
  private readonly cDampComp: [number, number, number, number];
  private readonly cDampReb: [number, number, number, number];
  private readonly staticLoadWheel: [number, number, number, number];
  private readonly maxSuspForceWheel: [number, number, number, number];
  private readonly kAntiRollFront: number;
  private readonly kAntiRollRear: number;

  // Control & powertrain state
  private readonly input: VehicleControlInput = {
    throttle: 0,
    brake: 0,
    steer: 0,
    handbrake: false,
  };
  private currentSteerAngle = 0;
  private currentGear = 1;
  private rpmNormalized = 0.16;
  private smoothedThrottle = 0;
  private isBraking = false;
  private isHandbraking = false;
  private isReversing = false;
  private isDrifting = false;
  private driftHoldTimer = 0;

  // Per-wheel dynamic state (fixed-length typed arrays / tuples, zero allocation)
  private readonly prevCompression = new Float64Array(WHEEL_NAMES_COUNT);
  private readonly currCompression = new Float64Array(WHEEL_NAMES_COUNT);
  private readonly wheelGrounded = [false, false, false, false];
  private readonly wheelPrevGrounded = [false, false, false, false];
  private readonly wheelRawSuspForce = new Float64Array(WHEEL_NAMES_COUNT);
  private readonly wheelNetLoadN = new Float64Array(WHEEL_NAMES_COUNT);
  private readonly wheelOmega = new Float64Array(WHEEL_NAMES_COUNT);
  private readonly wheelSurfaces: [SurfaceType, SurfaceType, SurfaceType, SurfaceType] = [
    'asphalt',
    'asphalt',
    'asphalt',
    'asphalt',
  ];

  // Interpolation snapshots
  private readonly prevPosition = new THREE.Vector3();
  private readonly currPosition = new THREE.Vector3();
  private readonly prevQuaternion = new THREE.Quaternion();
  private readonly currQuaternion = new THREE.Quaternion();
  private readonly currVelocity = new THREE.Vector3();
  private readonly prevWheelOffsets: [number, number, number, number] = [0, 0, 0, 0];
  private readonly currWheelOffsets: [number, number, number, number] = [0, 0, 0, 0];
  private readonly prevWheelSpins: [number, number, number, number] = [0, 0, 0, 0];
  private readonly currWheelSpins: [number, number, number, number] = [0, 0, 0, 0];

  // Frame-level event accumulators (reset by beginFrame)
  private frameGearShiftEvent = false;
  private frameCollisionImpulse = 0;
  private readonly frameWheelImpact = new Float64Array(WHEEL_NAMES_COUNT);

  // Pre-allocated telemetry output
  private readonly telemetry: VehicleTelemetry;

  // Pre-allocated scratch objects (ZERO per-frame allocations)
  private readonly ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
  private readonly rapierVecA = { x: 0, y: 0, z: 0 };
  private readonly rapierVecB = { x: 0, y: 0, z: 0 };
  private readonly rapierRot = { x: 0, y: 0, z: 0, w: 1 };

  private readonly chassisLeft = new THREE.Vector3(1, 0, 0);
  private readonly chassisUp = new THREE.Vector3(0, 1, 0);
  private readonly chassisForward = new THREE.Vector3(0, 0, 1);
  private readonly worldUp = new THREE.Vector3(0, 1, 0);
  private readonly worldCom = new THREE.Vector3();
  private readonly linVel = new THREE.Vector3();
  private readonly angVel = new THREE.Vector3();
  private readonly hardpoint = new THREE.Vector3();
  private readonly rayDir = new THREE.Vector3();
  private readonly steeredFwd = new THREE.Vector3();
  private readonly wheelFwd = new THREE.Vector3();
  private readonly wheelLeft = new THREE.Vector3();
  private readonly rArm = new THREE.Vector3();
  private readonly omegaCrossR = new THREE.Vector3();
  private readonly vPatch = new THREE.Vector3();
  private readonly forceVec = new THREE.Vector3();
  private readonly torqueVec = new THREE.Vector3();
  private readonly avgGroundNormal = new THREE.Vector3();
  private readonly tmpMat = new THREE.Matrix4();
  private readonly tmpQuat = new THREE.Quaternion();

  private readonly wheelContactPoints: [
    THREE.Vector3,
    THREE.Vector3,
    THREE.Vector3,
    THREE.Vector3
  ] = [
    new THREE.Vector3(),
    new THREE.Vector3(),
    new THREE.Vector3(),
    new THREE.Vector3(),
  ];
  private readonly wheelContactNormals: [
    THREE.Vector3,
    THREE.Vector3,
    THREE.Vector3,
    THREE.Vector3
  ] = [
    new THREE.Vector3(0, 1, 0),
    new THREE.Vector3(0, 1, 0),
    new THREE.Vector3(0, 1, 0),
    new THREE.Vector3(0, 1, 0),
  ];
  private readonly wheelHardpoints: [
    THREE.Vector3,
    THREE.Vector3,
    THREE.Vector3,
    THREE.Vector3
  ] = [
    new THREE.Vector3(),
    new THREE.Vector3(),
    new THREE.Vector3(),
    new THREE.Vector3(),
  ];

  // Pre-bound contact callbacks (zero per-step closure allocation)
  private stepContactImpulseAccum = 0;
  private readonly onContactManifold = (manifold: RAPIER.TempContactManifold): void => {
    const nContacts = manifold.numContacts();
    for (let i = 0; i < nContacts; i++) {
      const imp = manifold.contactImpulse(i);
      if (imp > 0) {
        this.stepContactImpulseAccum += imp;
      }
    }
  };
  private readonly onContactPair = (otherHandle: RAPIER.ColliderHandle): void => {
    this.world.narrowPhase.contactPair(
      this.chassisCollider.handle,
      otherHandle,
      this.onContactManifold
    );
  };

  private disposed = false;

  constructor(
    world: RAPIER.World,
    metrics: CarMetrics,
    getSurfaceAt: SurfaceLookupFn,
    spawnPoint: RoadPoint,
    config: VehicleConfig = {}
  ) {
    this.world = world;
    this.metrics = metrics;
    this.getSurfaceAt = getSurfaceAt;

    this.massKg = config.massKg ?? DEFAULT_MASS_KG;
    this.frontDriveBias = clamp(config.frontDriveBias ?? DEFAULT_FRONT_DRIVE_BIAS, 0, 1);
    this.peakEngineForceN = config.peakEngineForceN ?? DEFAULT_PEAK_ENGINE_FORCE;
    this.topSpeedKmh = config.topSpeedKmh ?? DEFAULT_TOP_SPEED_KMH;
    this.maxReverseKmh = config.maxReverseKmh ?? DEFAULT_MAX_REVERSE_KMH;
    this.tireGripScale = config.tireGripScale ?? DEFAULT_TIRE_GRIP_SCALE;

    this.restLength = Math.max(0.08, metrics.suspensionRestLength);
    this.wheelRadius = Math.max(0.15, metrics.wheelRadius);
    this.maxDroop = Math.max(0.11, this.restLength * 0.6);
    this.maxBump = Math.max(0.12, this.restLength * 0.65);
    this.rayLength = this.restLength + this.maxDroop + this.wheelRadius;
    this.targetSag = clamp(this.restLength * 0.24, 0.04, this.restLength * 0.35);

    this.avgWheelY =
      (metrics.wheelPositions[0].y +
        metrics.wheelPositions[1].y +
        metrics.wheelPositions[2].y +
        metrics.wheelPositions[3].y) *
      0.25;

    const frontZ = (metrics.wheelPositions[0].z + metrics.wheelPositions[1].z) * 0.5;
    const rearZ = (metrics.wheelPositions[2].z + metrics.wheelPositions[3].z) * 0.5;
    const midZ = (frontZ + rearZ) * 0.5;
    // Slight 48/52 rear-mid-engine weight balance relative to wheelbase center
    const comZ = midZ - 0.04;
    const comY = this.avgWheelY - 0.16;

    const dFront = Math.max(0.2, frontZ - comZ);
    const dRear = Math.max(0.2, comZ - rearZ);
    const wheelbase = dFront + dRear;

    const totalWeightN = this.massKg * GRAVITY;
    const frontStaticWheelN = 0.5 * totalWeightN * (dRear / wheelbase);
    const rearStaticWheelN = 0.5 * totalWeightN * (dFront / wheelbase);

    this.staticLoadWheel = [
      frontStaticWheelN,
      frontStaticWheelN,
      rearStaticWheelN,
      rearStaticWheelN,
    ];

    const kFront = frontStaticWheelN / this.targetSag;
    const kRear = rearStaticWheelN / this.targetSag;
    this.kSpring = [kFront, kFront, kRear, kRear];

    const mFrontWheel = frontStaticWheelN / GRAVITY;
    const mRearWheel = rearStaticWheelN / GRAVITY;
    const cCritFront = 2 * Math.sqrt(kFront * mFrontWheel);
    const cCritRear = 2 * Math.sqrt(kRear * mRearWheel);

    this.cDampComp = [0.48 * cCritFront, 0.48 * cCritFront, 0.48 * cCritRear, 0.48 * cCritRear];
    this.cDampReb = [0.64 * cCritFront, 0.64 * cCritFront, 0.64 * cCritRear, 0.64 * cCritRear];

    this.maxSuspForceWheel = [
      frontStaticWheelN * 5.5,
      frontStaticWheelN * 5.5,
      rearStaticWheelN * 5.5,
      rearStaticWheelN * 5.5,
    ];

    // Anti-roll bars tuned to limit roll to ~2.5-3.5 deg in hard 1.4g cornering
    this.kAntiRollFront = kFront * 0.48;
    this.kAntiRollRear = kRear * 0.42;

    // Create dynamic chassis RigidBody with explicit mass & inertia tensor
    const bodyDesc = RAPIER.RigidBodyDesc.dynamic()
      .setLinearDamping(0.02)
      .setAngularDamping(0.08)
      .setCanSleep(false)
      .setCcdEnabled(true)
      .setAdditionalMassProperties(
        this.massKg,
        { x: 0, y: comY, z: comZ },
        { x: 2550, y: 2420, z: 980 },
        { x: 0, y: 0, z: 0, w: 1 }
      );
    this.chassis = this.world.createRigidBody(bodyDesc);

    // Chassis collider kept above full-bump tire bottom so belly never snags road
    const hx = Math.max(0.4, metrics.chassisHalfExtents.x * 0.92);
    const hy = Math.max(0.2, metrics.chassisHalfExtents.y * 0.68);
    const hz = Math.max(0.8, metrics.chassisHalfExtents.z * 0.95);
    const fullBumpTireBottomY =
      this.avgWheelY - this.restLength + this.maxBump - this.wheelRadius;
    const minBottomY = fullBumpTireBottomY + 0.05;
    const colliderCenterY = Math.max(
      metrics.chassisVisualOffsetY + metrics.chassisHalfExtents.y * 0.15,
      minBottomY + hy
    );

    const colliderDesc = RAPIER.ColliderDesc.cuboid(hx, hy, hz)
      .setTranslation(0, colliderCenterY, 0)
      .setDensity(0)
      .setFriction(0.2)
      .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Min)
      .setRestitution(0.04);
    this.chassisCollider = this.world.createCollider(colliderDesc, this.chassis);

    this.telemetry = {
      position: new THREE.Vector3(),
      quaternion: new THREE.Quaternion(),
      interpolatedPosition: new THREE.Vector3(),
      interpolatedQuaternion: new THREE.Quaternion(),
      velocity: new THREE.Vector3(),
      speedKmh: 0,
      speedMs: 0,
      throttle: 0,
      wheelSteerAngle: 0,
      wheelSpinAngles: [0, 0, 0, 0],
      wheelSuspensionOffsets: [0, 0, 0, 0],
      isBraking: false,
      isHandbraking: false,
      isReversing: false,
      isDrifting: false,
      rpmNormalized: 0.16,
      gear: 1,
      gearShiftEvent: false,
      collisionImpulse: 0,
      bodyPitchRad: 0,
      bodyRollRad: 0,
      wheels: [
        createEmptyWheelTelemetry(),
        createEmptyWheelTelemetry(),
        createEmptyWheelTelemetry(),
        createEmptyWheelTelemetry(),
      ],
    };

    this.resetToRoad(spawnPoint);
  }

  public getRigidBody(): RAPIER.RigidBody {
    return this.chassis;
  }

  public getCollider(): RAPIER.Collider {
    return this.chassisCollider;
  }

  public getColliderHandle(): RAPIER.ColliderHandle {
    return this.chassisCollider.handle;
  }

  public getPosition(): THREE.Vector3 {
    return this.telemetry.interpolatedPosition;
  }

  public getTelemetry(): VehicleTelemetry {
    return this.telemetry;
  }

  public setControlInput(input: VehicleControlInput): void {
    this.input.throttle = clamp(input.throttle, 0, 1);
    this.input.brake = clamp(input.brake, 0, 1);
    this.input.steer = clamp(input.steer, -1, 1);
    this.input.handbrake = Boolean(input.handbrake);
  }

  public setTransform(
    position: THREE.Vector3 | { x: number; y: number; z: number },
    quaternion: THREE.Quaternion | { x: number; y: number; z: number; w: number }
  ): void {
    if (this.disposed) return;

    this.rapierVecA.x = position.x;
    this.rapierVecA.y = position.y;
    this.rapierVecA.z = position.z;
    this.chassis.setTranslation(this.rapierVecA, true);

    this.rapierRot.x = quaternion.x;
    this.rapierRot.y = quaternion.y;
    this.rapierRot.z = quaternion.z;
    this.rapierRot.w = quaternion.w;
    this.chassis.setRotation(this.rapierRot, true);

    this.rapierVecB.x = 0;
    this.rapierVecB.y = 0;
    this.rapierVecB.z = 0;
    this.chassis.setLinvel(this.rapierVecB, true);
    this.chassis.setAngvel(this.rapierVecB, true);
    this.chassis.resetForces(true);
    this.chassis.resetTorques(true);

    this.world.propagateModifiedBodyPositionsToColliders();
    this.world.updateSceneQueries();

    this.syncSnapshotsFromBody();
    this.probeInitialContacts();
  }

  public resetToRoad(roadPoint: RoadPoint): void {
    if (this.disposed) return;

    // Right-handed basis: +X Left, +Y Up, +Z Forward
    this.chassisForward.copy(roadPoint.tangent);
    if (this.chassisForward.lengthSq() < 1e-6) {
      this.chassisForward.set(0, 0, 1);
    } else {
      this.chassisForward.normalize();
    }

    this.chassisUp.copy(roadPoint.normal);
    if (this.chassisUp.lengthSq() < 1e-6) {
      this.chassisUp.set(0, 1, 0);
    } else {
      this.chassisUp.normalize();
    }
    this.chassisUp.lerp(this.worldUp, 0.35).normalize();

    this.chassisLeft.crossVectors(this.chassisUp, this.chassisForward);
    if (this.chassisLeft.lengthSq() < 1e-6) {
      this.chassisLeft.set(1, 0, 0);
    } else {
      this.chassisLeft.normalize();
    }
    this.chassisUp.crossVectors(this.chassisForward, this.chassisLeft).normalize();

    this.tmpMat.makeBasis(this.chassisLeft, this.chassisUp, this.chassisForward);
    this.tmpQuat.setFromRotationMatrix(this.tmpMat);

    // Place chassis so tires sit at equilibrium static sag on roadPoint.position.y
    const eqTireBottomLocalY =
      this.avgWheelY - this.restLength + this.targetSag - this.wheelRadius;
    const spawnX = roadPoint.position.x;
    const spawnY = roadPoint.position.y - eqTireBottomLocalY;
    const spawnZ = roadPoint.position.z;

    this.currentSteerAngle = 0;
    this.currentGear = 1;
    this.rpmNormalized = 0.16;
    this.smoothedThrottle = 0;
    this.isBraking = false;
    this.isHandbraking = false;
    this.isReversing = false;
    this.isDrifting = false;
    this.driftHoldTimer = 0;
    this.frameGearShiftEvent = false;
    this.frameCollisionImpulse = 0;

    for (let i = 0; i < 4; i++) {
      this.prevCompression[i] = this.targetSag;
      this.currCompression[i] = this.targetSag;
      this.wheelGrounded[i] = true;
      this.wheelPrevGrounded[i] = true;
      this.wheelOmega[i] = 0;
      this.frameWheelImpact[i] = 0;
      this.prevWheelOffsets[i] = this.targetSag;
      this.currWheelOffsets[i] = this.targetSag;
      this.prevWheelSpins[i] = 0;
      this.currWheelSpins[i] = 0;
    }

    this.rapierVecA.x = spawnX;
    this.rapierVecA.y = spawnY;
    this.rapierVecA.z = spawnZ;
    this.chassis.setTranslation(this.rapierVecA, true);

    this.rapierRot.x = this.tmpQuat.x;
    this.rapierRot.y = this.tmpQuat.y;
    this.rapierRot.z = this.tmpQuat.z;
    this.rapierRot.w = this.tmpQuat.w;
    this.chassis.setRotation(this.rapierRot, true);

    this.rapierVecB.x = 0;
    this.rapierVecB.y = 0;
    this.rapierVecB.z = 0;
    this.chassis.setLinvel(this.rapierVecB, true);
    this.chassis.setAngvel(this.rapierVecB, true);
    this.chassis.resetForces(true);
    this.chassis.resetTorques(true);

    this.world.propagateModifiedBodyPositionsToColliders();
    this.world.updateSceneQueries();

    this.syncSnapshotsFromBody();
    this.probeInitialContacts();
  }

  /**
   * Called once per render frame before any substeps to clear per-frame pulse flags.
   */
  public beginFrame(): void {
    this.frameGearShiftEvent = false;
    this.frameCollisionImpulse = 0;
    for (let i = 0; i < 4; i++) {
      this.frameWheelImpact[i] = 0;
    }
    this.telemetry.gearShiftEvent = false;
    this.telemetry.collisionImpulse = 0;
    for (let i = 0; i < 4; i++) {
      this.telemetry.wheels[i].impactImpulse = 0;
    }
  }

  /**
   * Called before each fixed physics step to snapshot interpolation sources.
   */
  public preStep(): void {
    if (this.disposed) return;

    const t = this.chassis.translation();
    const r = this.chassis.rotation();
    this.prevPosition.set(t.x, t.y, t.z);
    this.prevQuaternion.set(r.x, r.y, r.z, r.w);

    for (let i = 0; i < 4; i++) {
      this.prevWheelOffsets[i] = this.currWheelOffsets[i];
      this.prevWheelSpins[i] = this.currWheelSpins[i];
    }
  }

  /**
   * Runs one fixed-timestep vehicle dynamics pass (suspension rays + tire forces + powertrain).
   * Must be followed by world.step() and postStep().
   */
  public stepFixed(dt: number): void {
    if (this.disposed) return;

    this.chassis.resetForces(true);
    this.chassis.resetTorques(true);

    const t = this.chassis.translation();
    const r = this.chassis.rotation();
    const lv = this.chassis.linvel();
    const av = this.chassis.angvel();
    const wCom = this.chassis.worldCom();

    this.currPosition.set(t.x, t.y, t.z);
    this.currQuaternion.set(r.x, r.y, r.z, r.w);
    this.linVel.set(lv.x, lv.y, lv.z);
    this.angVel.set(av.x, av.y, av.z);
    this.worldCom.set(wCom.x, wCom.y, wCom.z);

    this.chassisLeft.set(1, 0, 0).applyQuaternion(this.currQuaternion).normalize();
    this.chassisUp.set(0, 1, 0).applyQuaternion(this.currQuaternion).normalize();
    this.chassisForward.set(0, 0, 1).applyQuaternion(this.currQuaternion).normalize();

    const speedMs = this.linVel.length();
    const speedKmh = speedMs * 3.6;
    const forwardSpeedMs = this.linVel.dot(this.chassisForward);
    const lateralSpeedMs = this.linVel.dot(this.chassisLeft);

    // 1. Speed-sensitive steering (0.48 rad at 0 km/h -> 0.13 rad at 220+ km/h)
    const speedNorm = clamp(speedKmh / HIGH_SPEED_STEER_KMH, 0, 1);
    const maxSteer = lerp(MAX_STEER_LOW_RAD, MAX_STEER_HIGH_RAD, Math.pow(speedNorm, 0.72));
    const targetSteer = this.input.steer * maxSteer;

    // Faster response when counter-steering into a slide
    const isCounterSteering =
      Math.abs(this.input.steer) > 0.05 &&
      Math.abs(this.angVel.y) > 0.15 &&
      Math.sign(this.input.steer) !== Math.sign(this.angVel.y);
    const steerRate = isCounterSteering
      ? 9.0
      : lerp(6.6, 4.1, speedNorm);
    const maxDeltaSteer = steerRate * dt;
    this.currentSteerAngle += clamp(
      targetSteer - this.currentSteerAngle,
      -maxDeltaSteer,
      maxDeltaSteer
    );

    // 2. Smart brake-to-reverse & 6-gear automatic transmission
    const throttleIn = this.input.throttle;
    const brakeIn = this.input.brake;
    this.isHandbraking = this.input.handbrake;

    this.isBraking = false;
    this.isReversing = false;

    if (brakeIn > 0.05) {
      if (forwardSpeedMs > 1.2) {
        this.isBraking = true;
      } else if (throttleIn < 0.05) {
        this.isReversing = true;
      }
    } else if (throttleIn > 0.05 && forwardSpeedMs < -1.2) {
      this.isBraking = true;
    }

    this.smoothedThrottle = lerp(
      this.smoothedThrottle,
      this.isReversing ? brakeIn : throttleIn,
      1 - Math.exp(-14 * dt)
    );

    // Gear shifts with hysteresis
    const prevGear = this.currentGear;
    if (this.isReversing) {
      this.currentGear = 1;
    } else {
      const band = GEAR_BANDS[this.currentGear - 1];
      if (this.currentGear < GEAR_BANDS.length && speedKmh > band.maxKmh) {
        this.currentGear++;
      } else if (this.currentGear > 1 && speedKmh < band.minKmh) {
        this.currentGear--;
      }
    }
    if (this.currentGear !== prevGear) {
      this.frameGearShiftEvent = true;
    }

    // RPM calculation
    const activeBand = GEAR_BANDS[this.currentGear - 1];
    const span = Math.max(1, activeBand.maxKmh - activeBand.minKmh);
    const speedRatioInGear = this.isReversing
      ? clamp(speedKmh / this.maxReverseKmh, 0, 1)
      : clamp((speedKmh - activeBand.minKmh) / span, 0, 1);
    const targetRpm = clamp(
      0.16 + speedRatioInGear * 0.78 + (throttleIn > 0.1 ? 0.08 : 0),
      0.16,
      1.0
    );
    this.rpmNormalized = lerp(this.rpmNormalized, targetRpm, 1 - Math.exp(-12 * dt));

    // Compute total engine drive force (positive = forward, negative = reverse)
    let totalDriveForce = 0;
    if (this.isBraking) {
      totalDriveForce = 0;
    } else if (this.isReversing) {
      if (speedKmh < this.maxReverseKmh) {
        const revScale = 1 - clamp(speedKmh / this.maxReverseKmh, 0, 0.92);
        totalDriveForce = -brakeIn * this.peakEngineForceN * 0.56 * revScale;
      }
    } else if (throttleIn > 0.02 && speedKmh < this.topSpeedKmh) {
      const torqueCurve = 0.8 + 0.25 * Math.sin(this.rpmNormalized * Math.PI);
      const topLimitScale =
        speedKmh > this.topSpeedKmh - 14
          ? clamp((this.topSpeedKmh - speedKmh) / 14, 0, 1)
          : 1;
      totalDriveForce =
        throttleIn *
        this.peakEngineForceN *
        activeBand.torqueScale *
        torqueCurve *
        topLimitScale;
    }

    // 3. Per-wheel raycasts & Hooke spring-damper suspension
    this.rayDir.copy(this.chassisUp).negate();
    this.ray.dir.x = this.rayDir.x;
    this.ray.dir.y = this.rayDir.y;
    this.ray.dir.z = this.rayDir.z;

    let groundedCount = 0;
    this.avgGroundNormal.set(0, 0, 0);

    for (let i = 0; i < 4; i++) {
      const wp = this.metrics.wheelPositions[i];
      this.hardpoint
        .copy(this.currPosition)
        .addScaledVector(this.chassisLeft, wp.x)
        .addScaledVector(this.chassisUp, wp.y)
        .addScaledVector(this.chassisForward, wp.z);
      this.wheelHardpoints[i].copy(this.hardpoint);

      this.ray.origin.x = this.hardpoint.x;
      this.ray.origin.y = this.hardpoint.y;
      this.ray.origin.z = this.hardpoint.z;

      const hit = this.world.castRayAndGetNormal(
        this.ray,
        this.rayLength,
        false,
        RAPIER.QueryFilterFlags.ONLY_FIXED,
        undefined,
        this.chassisCollider,
        this.chassis
      );

      this.wheelPrevGrounded[i] = this.wheelGrounded[i];
      this.prevCompression[i] = this.currCompression[i];

      let grounded = false;
      if (hit !== null && hit.timeOfImpact <= this.rayLength) {
        const nx = hit.normal.x;
        const ny = hit.normal.y;
        const nz = hit.normal.z;
        const nLen = Math.hypot(nx, ny, nz);
        if (nLen > 1e-5) {
          const invLen = 1 / nLen;
          const unx = nx * invLen;
          const uny = ny * invLen;
          const unz = nz * invLen;
          const dotUp =
            unx * this.chassisUp.x + uny * this.chassisUp.y + unz * this.chassisUp.z;
          // Reject vertical walls/guardrail faces
          if (dotUp > 0.25 && uny > 0.2) {
            grounded = true;
            this.wheelContactNormals[i].set(unx, uny, unz);
            this.wheelContactPoints[i]
              .copy(this.hardpoint)
              .addScaledVector(this.rayDir, hit.timeOfImpact);

            const suspLen = hit.timeOfImpact - this.wheelRadius;
            const rawComp = this.restLength - suspLen;
            const comp = clamp(rawComp, 0, this.maxBump);
            this.currCompression[i] = comp;
            this.currWheelOffsets[i] = clamp(rawComp, -this.maxDroop, this.maxBump);

            const suspVel = clamp((comp - this.prevCompression[i]) / dt, -6, 6);
            const dampCoeff = suspVel >= 0 ? this.cDampComp[i] : this.cDampReb[i];
            let fSpring = this.kSpring[i] * comp + dampCoeff * suspVel;

            // Progressive rubber bump-stop near full compression
            const bumpThreshold = this.maxBump * 0.78;
            if (rawComp > bumpThreshold) {
              const over = rawComp - bumpThreshold;
              fSpring += 180000 * over * over + 3500 * Math.max(0, suspVel);
            }

            this.wheelRawSuspForce[i] = clamp(fSpring, 0, this.maxSuspForceWheel[i]);
            this.wheelSurfaces[i] = this.getSurfaceAt(
              this.wheelContactPoints[i].x,
              this.wheelContactPoints[i].z
            );

            this.avgGroundNormal.add(this.wheelContactNormals[i]);
            groundedCount++;

            // Telemetry & impact impulse on landing / hard curb hit
            const wheelTel = this.telemetry.wheels[i];
            wheelTel.suspensionLength = clamp(
              suspLen,
              this.restLength - this.maxBump,
              this.restLength + this.maxDroop
            );
            wheelTel.compressionRatio = comp / this.maxBump;

            if (!this.wheelPrevGrounded[i]) {
              const mWheel = this.staticLoadWheel[i] / GRAVITY;
              this.rArm.subVectors(this.wheelContactPoints[i], this.worldCom);
              this.omegaCrossR.crossVectors(this.angVel, this.rArm);
              this.vPatch.addVectors(this.linVel, this.omegaCrossR);
              const vDown = Math.max(0, -this.vPatch.dot(this.wheelContactNormals[i]));
              const impact = mWheel * vDown;
              if (impact > this.frameWheelImpact[i]) {
                this.frameWheelImpact[i] = impact;
              }
            } else if (suspVel > 1.35) {
              const mWheel = this.staticLoadWheel[i] / GRAVITY;
              const impact = (suspVel - 1.35) * mWheel * 0.55;
              if (impact > this.frameWheelImpact[i]) {
                this.frameWheelImpact[i] = impact;
              }
            }
          }
        }
      }

      this.wheelGrounded[i] = grounded;
      if (!grounded) {
        this.currCompression[i] = 0;
        this.wheelRawSuspForce[i] = 0;
        this.wheelNetLoadN[i] = 0;
        this.currWheelOffsets[i] = lerp(
          this.currWheelOffsets[i],
          -this.maxDroop,
          1 - Math.exp(-14 * dt)
        );
        const wheelTel = this.telemetry.wheels[i];
        wheelTel.suspensionLength = this.restLength + this.maxDroop;
        wheelTel.compressionRatio = 0;
        wheelTel.longitudinalSlip = 0;
        wheelTel.lateralSlip = 0;
        wheelTel.loadN = 0;
      }
    }

    // 4. Anti-Roll Bars (left/right load transfer resistance per axle)
    const arbFront =
      this.wheelGrounded[0] && this.wheelGrounded[1]
        ? this.kAntiRollFront * (this.currCompression[0] - this.currCompression[1])
        : 0;
    const arbRear =
      this.wheelGrounded[2] && this.wheelGrounded[3]
        ? this.kAntiRollRear * (this.currCompression[2] - this.currCompression[3])
        : 0;

    this.wheelNetLoadN[0] = this.wheelGrounded[0]
      ? clamp(this.wheelRawSuspForce[0] + arbFront, 0, this.maxSuspForceWheel[0])
      : 0;
    this.wheelNetLoadN[1] = this.wheelGrounded[1]
      ? clamp(this.wheelRawSuspForce[1] - arbFront, 0, this.maxSuspForceWheel[1])
      : 0;
    this.wheelNetLoadN[2] = this.wheelGrounded[2]
      ? clamp(this.wheelRawSuspForce[2] + arbRear, 0, this.maxSuspForceWheel[2])
      : 0;
    this.wheelNetLoadN[3] = this.wheelGrounded[3]
      ? clamp(this.wheelRawSuspForce[3] - arbRear, 0, this.maxSuspForceWheel[3])
      : 0;

    // Update drift state with hysteresis so audio/VFX don't flicker
    const rawDrifting =
      groundedCount >= 2 &&
      speedKmh > 22 &&
      (Math.abs(lateralSpeedMs) > 2.3 || (this.isHandbraking && speedKmh > 25));
    if (rawDrifting) {
      this.driftHoldTimer = 0.14;
      this.isDrifting = true;
    } else if (this.driftHoldTimer > 0) {
      this.driftHoldTimer = Math.max(0, this.driftHoldTimer - dt);
      this.isDrifting = this.driftHoldTimer > 0;
    } else {
      this.isDrifting = false;
    }

    // 5. Apply suspension forces + slip-based tire forces per grounded wheel
    const hillHoldActive =
      throttleIn < 0.05 &&
      !this.isReversing &&
      brakeIn < 0.05 &&
      !this.isHandbraking &&
      speedMs < 0.85;

    // Throttle oversteer factor: eases rear lateral bite slightly on full throttle + turn
    const powerOversteer =
      throttleIn > 0.65 && Math.abs(this.input.steer) > 0.35 && speedKmh > 38
        ? clamp((throttleIn - 0.65) / 0.35, 0, 1) * 0.22
        : 0;

    for (let i = 0; i < 4; i++) {
      const isFront = i < 2;
      const steerAngle = isFront ? this.currentSteerAngle : 0;
      const wheelTel = this.telemetry.wheels[i];
      wheelTel.steerAngle = steerAngle;
      wheelTel.grounded = this.wheelGrounded[i];

      if (!this.wheelGrounded[i]) {
        // Free-spin decay in mid-air
        const targetAirOmega =
          isFront || this.isHandbraking
            ? this.wheelOmega[i] * Math.exp(-2.5 * dt)
            : lerp(
                this.wheelOmega[i],
                (forwardSpeedMs + totalDriveForce * 0.002) / this.wheelRadius,
                1 - Math.exp(-6 * dt)
              );
        this.wheelOmega[i] = targetAirOmega;
        this.currWheelSpins[i] += this.wheelOmega[i] * dt;
        continue;
      }

      const normalLoad = this.wheelNetLoadN[i];
      const cNormal = this.wheelContactNormals[i];
      const cPoint = this.wheelContactPoints[i];
      const hp = this.wheelHardpoints[i];
      const surface = this.wheelSurfaces[i];
      const surfProps = SURFACE_TABLE[surface];

      wheelTel.contactPoint.copy(cPoint);
      wheelTel.contactNormal.copy(cNormal);
      wheelTel.surface = surface;
      wheelTel.loadN = normalLoad;

      // Apply normal suspension force along contactNormal at wheel hardpoint
      this.forceVec.copy(cNormal).multiplyScalar(normalLoad);
      this.applyForceAtWorldPoint(this.forceVec, hp);

      if (normalLoad <= 1e-3) {
        this.currWheelSpins[i] += (forwardSpeedMs / this.wheelRadius) * dt;
        continue;
      }

      // Steered wheel forward projected onto contact plane
      const cosS = Math.cos(steerAngle);
      const sinS = Math.sin(steerAngle);
      this.steeredFwd
        .copy(this.chassisForward)
        .multiplyScalar(cosS)
        .addScaledVector(this.chassisLeft, sinS);

      this.wheelFwd
        .copy(this.steeredFwd)
        .addScaledVector(cNormal, -this.steeredFwd.dot(cNormal));
      if (this.wheelFwd.lengthSq() < 1e-6) {
        this.wheelFwd.copy(this.chassisForward);
      } else {
        this.wheelFwd.normalize();
      }
      this.wheelLeft.crossVectors(cNormal, this.wheelFwd).normalize();

      // Contact patch velocity: v_patch = v_lin + omega x (contactPoint - worldCom)
      this.rArm.subVectors(cPoint, this.worldCom);
      this.omegaCrossR.crossVectors(this.angVel, this.rArm);
      this.vPatch.addVectors(this.linVel, this.omegaCrossR);

      const vLong = this.vPatch.dot(this.wheelFwd);
      const vLat = this.vPatch.dot(this.wheelLeft);

      // Peak friction capacity for this wheel on this surface
      const muBase = this.tireGripScale * surfProps.grip;
      const rearGripMod = isFront
        ? 1.03
        : this.isHandbraking
          ? 0.42
          : 1.0 - powerOversteer;
      const fLatMax = normalLoad * muBase * rearGripMod;
      const fLongMax = normalLoad * muBase * 1.08;

      // Longitudinal force
      let fLong = 0;
      const mWheel = this.staticLoadWheel[i] / GRAVITY;

      if (hillHoldActive) {
        // Cancel gravity tangent component along slope + critically damp creeping
        const gravityCancel = mWheel * GRAVITY * this.wheelFwd.y;
        const holdDamp = (-vLong * mWheel) / (2 * dt);
        fLong = clamp(gravityCancel + holdDamp, -fLongMax, fLongMax);
      } else if (this.isHandbraking && !isFront) {
        // Rear wheels lock under handbrake
        const lockGain = clamp(Math.abs(vLong) * 3.5, 0, 1);
        fLong = -Math.sign(vLong) * lockGain * fLongMax * 0.92;
      } else if (this.isBraking) {
        const brakeBias = isFront ? 1.24 : 0.76;
        const brakeStrength = brakeIn * brakeBias * fLongMax;
        const stopScale = clamp(Math.abs(vLong) * 3.2, 0, 1);
        fLong = -Math.sign(vLong) * stopScale * Math.min(brakeStrength, fLongMax);
      } else {
        const axleShare = isFront
          ? 0.5 * this.frontDriveBias
          : 0.5 * (1 - this.frontDriveBias);
        const fDrive = totalDriveForce * axleShare;
        const fRoll =
          -Math.sign(vLong) *
          normalLoad *
          surfProps.rollingDrag *
          clamp(Math.abs(vLong) * 0.6, 0, 1);
        fLong = clamp(fDrive + fRoll, -fLongMax, fLongMax);
      }

      // Lateral slip angle & Pacejka saturation curve
      // Regularized denominator + low-speed no-overshoot cap prevents discrete-time ringing
      const vDenom = Math.max(Math.abs(vLong), 2.2);
      const slipAngle = Math.atan2(-vLat, vDenom);
      const peakSlipRad = isFront ? 0.165 : 0.185;
      let fLat = fLatMax * pacejkaNormalized(slipAngle / peakSlipRad);

      // Anti-overshoot bound for lateral friction in fixed-timestep integration:
      // never reverse vLat beyond ~45% per step when tire isn't already sliding fast
      const maxLatStopForce = (mWheel * 0.45 * Math.abs(vLat)) / dt;

      if (speedMs < 2.0) {
        const lowSpeedBlend = 1 - speedMs * 0.5;
        const creepCancel = mWheel * GRAVITY * this.wheelLeft.y * lowSpeedBlend;
        const latDamp = clamp((-vLat * mWheel * 0.42) / dt, -fLatMax, fLatMax);
        const boundedDamp = clamp(fLat + latDamp, -maxLatStopForce, maxLatStopForce);
        fLat = clamp(creepCancel + boundedDamp, -fLatMax, fLatMax);
      } else if (Math.abs(vLat) < 0.8) {
        fLat = clamp(fLat, -maxLatStopForce, maxLatStopForce);
      }

      // Friction circle coupling (combined longitudinal + lateral traction limit)
      const normLong = fLongMax > 1 ? fLong / fLongMax : 0;
      const normLat = fLatMax > 1 ? fLat / fLatMax : 0;
      const combSq = normLong * normLong + normLat * normLat;
      if (combSq > 1.0) {
        const invComb = 1 / Math.sqrt(combSq);
        fLong *= invComb;
        fLat *= invComb;
      }

      // Apply combined tire force at tire contact patch (slightly lifted toward wheel center
      // by 30% of wheelRadius to keep roll/dive authentic without roll-over on high curbs)
      this.forceVec
        .copy(this.wheelFwd)
        .multiplyScalar(fLong)
        .addScaledVector(this.wheelLeft, fLat);
      this.rArm.copy(cPoint).addScaledVector(cNormal, this.wheelRadius * 0.25);
      this.applyForceAtWorldPoint(this.forceVec, this.rArm);

      // Wheel angular speed & slip telemetry
      let targetOmega = vLong / this.wheelRadius;
      if (this.isHandbraking && !isFront) {
        targetOmega = 0;
      } else if (this.isBraking && brakeIn > 0.7 && speedKmh > 10) {
        targetOmega *= 0.68;
      } else if (Math.abs(normLong) > 0.72 && Math.abs(totalDriveForce) > 100) {
        targetOmega += Math.sign(totalDriveForce) * (Math.abs(normLong) - 0.72) * 18;
      }
      this.wheelOmega[i] = lerp(this.wheelOmega[i], targetOmega, 1 - Math.exp(-22 * dt));
      this.currWheelSpins[i] += this.wheelOmega[i] * dt;

      wheelTel.longitudinalSlip = clamp(
        (this.wheelOmega[i] * this.wheelRadius - vLong) / Math.max(Math.abs(vLong), 3.0),
        -1,
        1
      );
      wheelTel.lateralSlip = clamp(slipAngle / 0.55, -1, 1);
    }

    // 6. Aerodynamic drag & speed-squared downforce
    if (speedMs > 0.5) {
      const dragMag = -0.5 * AIR_DENSITY * AERO_CDA * speedMs;
      this.forceVec.copy(this.linVel).multiplyScalar(dragMag);
      this.applyCenterForce(this.forceVec);

      if (forwardSpeedMs > 2) {
        const downforce = 0.5 * AIR_DENSITY * AERO_CLA * forwardSpeedMs * forwardSpeedMs;
        this.forceVec.copy(this.chassisUp).multiplyScalar(-downforce);
        this.applyCenterForce(this.forceVec);
      }
    }

    // 7. Subtle Forza-style yaw stability assist & airborne attitude damping
    if (groundedCount >= 2 && speedMs > 5.0) {
      const bodySlip = Math.atan2(lateralSpeedMs, Math.max(Math.abs(forwardSpeedMs), 2.5));
      const yawRate = this.angVel.dot(this.chassisUp);
      // Gentle yaw damping proportional to excessive slip past ~34 deg to avoid 180 spinouts
      let assistTorqueY = -yawRate * 320;
      if (Math.abs(bodySlip) > 0.58) {
        const excess = Math.sign(bodySlip) * (Math.abs(bodySlip) - 0.58);
        assistTorqueY += excess * 2600;
      }
      this.torqueVec.copy(this.chassisUp).multiplyScalar(assistTorqueY);
      this.applyCenterTorque(this.torqueVec);
    } else if (groundedCount === 0) {
      // Gentle air attitude damping so jumps look natural without chaotic flipping
      const pitchVel = this.angVel.dot(this.chassisLeft);
      const rollVel = this.angVel.dot(this.chassisForward);
      this.torqueVec
        .copy(this.chassisLeft)
        .multiplyScalar(-pitchVel * 480)
        .addScaledVector(this.chassisForward, -rollVel * 420);
      this.applyCenterTorque(this.torqueVec);
    }
  }

  /**
   * Called after world.step() to record final step pose, velocity, and collision impulses.
   */
  public postStep(): void {
    if (this.disposed) return;

    const t = this.chassis.translation();
    const r = this.chassis.rotation();
    const lv = this.chassis.linvel();

    this.currPosition.set(t.x, t.y, t.z);
    this.currQuaternion.set(r.x, r.y, r.z, r.w);
    this.currVelocity.set(lv.x, lv.y, lv.z);

    // Measure chassis collision impulses from Rapier's NarrowPhase contact manifolds
    this.stepContactImpulseAccum = 0;
    this.world.narrowPhase.contactPairsWith(
      this.chassisCollider.handle,
      this.onContactPair
    );
    if (this.stepContactImpulseAccum > this.frameCollisionImpulse) {
      this.frameCollisionImpulse = this.stepContactImpulseAccum;
    }

    // Update fixed-step telemetry snapshot
    const tel = this.telemetry;
    tel.position.copy(this.currPosition);
    tel.quaternion.copy(this.currQuaternion);
    tel.velocity.copy(this.currVelocity);

    const speedMs = this.currVelocity.length();
    tel.speedMs = speedMs;
    tel.speedKmh = speedMs * 3.6;
    tel.throttle = this.smoothedThrottle;
    tel.wheelSteerAngle = this.currentSteerAngle;
    tel.isBraking = this.isBraking;
    tel.isHandbraking = this.isHandbraking;
    tel.isReversing = this.isReversing;
    tel.isDrifting = this.isDrifting;
    tel.rpmNormalized = this.rpmNormalized;
    tel.gear = this.currentGear;
    tel.gearShiftEvent = this.frameGearShiftEvent;
    tel.collisionImpulse = this.frameCollisionImpulse;

    for (let i = 0; i < 4; i++) {
      tel.wheels[i].impactImpulse = this.frameWheelImpact[i];
      tel.wheels[i].suspensionOffset = this.currWheelOffsets[i];
      tel.wheels[i].spinAngle = this.currWheelSpins[i];
      tel.wheelSuspensionOffsets[i] = this.currWheelOffsets[i];
      tel.wheelSpinAngles[i] = this.currWheelSpins[i];
    }

    // Body pitch & roll relative to road surface normal
    this.chassisLeft.set(1, 0, 0).applyQuaternion(this.currQuaternion).normalize();
    this.chassisForward.set(0, 0, 1).applyQuaternion(this.currQuaternion).normalize();
    if (this.avgGroundNormal.lengthSq() > 1e-5) {
      this.avgGroundNormal.normalize();
    } else {
      this.avgGroundNormal.copy(this.worldUp);
    }
    tel.bodyPitchRad = Math.asin(
      clamp(this.chassisForward.dot(this.avgGroundNormal), -1, 1)
    );
    tel.bodyRollRad = Math.asin(
      clamp(this.chassisLeft.dot(this.avgGroundNormal), -1, 1)
    );
  }

  /**
   * Computes smoothly interpolated render pose and wheel offsets for alpha in [0, 1].
   */
  public updateInterpolated(alpha: number): void {
    const a = clamp(alpha, 0, 1);
    const tel = this.telemetry;

    tel.interpolatedPosition.lerpVectors(this.prevPosition, this.currPosition, a);
    tel.interpolatedQuaternion.slerpQuaternions(
      this.prevQuaternion,
      this.currQuaternion,
      a
    );

    for (let i = 0; i < 4; i++) {
      const interpOffset = lerp(this.prevWheelOffsets[i], this.currWheelOffsets[i], a);
      const interpSpin = lerp(this.prevWheelSpins[i], this.currWheelSpins[i], a);
      tel.wheelSuspensionOffsets[i] = interpOffset;
      tel.wheelSpinAngles[i] = interpSpin;
      tel.wheels[i].suspensionOffset = interpOffset;
      tel.wheels[i].spinAngle = interpSpin;
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.chassis.isValid()) {
      this.world.removeRigidBody(this.chassis);
    }
  }

  private applyForceAtWorldPoint(force: THREE.Vector3, point: THREE.Vector3): void {
    this.rapierVecA.x = force.x;
    this.rapierVecA.y = force.y;
    this.rapierVecA.z = force.z;
    this.rapierVecB.x = point.x;
    this.rapierVecB.y = point.y;
    this.rapierVecB.z = point.z;
    this.chassis.addForceAtPoint(this.rapierVecA, this.rapierVecB, true);
  }

  private applyCenterForce(force: THREE.Vector3): void {
    this.rapierVecA.x = force.x;
    this.rapierVecA.y = force.y;
    this.rapierVecA.z = force.z;
    this.chassis.addForce(this.rapierVecA, true);
  }

  private applyCenterTorque(torque: THREE.Vector3): void {
    this.rapierVecA.x = torque.x;
    this.rapierVecA.y = torque.y;
    this.rapierVecA.z = torque.z;
    this.chassis.addTorque(this.rapierVecA, true);
  }

  private syncSnapshotsFromBody(): void {
    const t = this.chassis.translation();
    const r = this.chassis.rotation();
    const lv = this.chassis.linvel();

    this.prevPosition.set(t.x, t.y, t.z);
    this.currPosition.set(t.x, t.y, t.z);
    this.prevQuaternion.set(r.x, r.y, r.z, r.w);
    this.currQuaternion.set(r.x, r.y, r.z, r.w);
    this.currVelocity.set(lv.x, lv.y, lv.z);

    this.telemetry.position.copy(this.currPosition);
    this.telemetry.quaternion.copy(this.currQuaternion);
    this.telemetry.interpolatedPosition.copy(this.currPosition);
    this.telemetry.interpolatedQuaternion.copy(this.currQuaternion);
    this.telemetry.velocity.copy(this.currVelocity);
    this.telemetry.speedMs = 0;
    this.telemetry.speedKmh = 0;
  }

  private probeInitialContacts(): void {
    this.chassisLeft.set(1, 0, 0).applyQuaternion(this.currQuaternion).normalize();
    this.chassisUp.set(0, 1, 0).applyQuaternion(this.currQuaternion).normalize();
    this.chassisForward.set(0, 0, 1).applyQuaternion(this.currQuaternion).normalize();

    this.rayDir.copy(this.chassisUp).negate();
    this.ray.dir.x = this.rayDir.x;
    this.ray.dir.y = this.rayDir.y;
    this.ray.dir.z = this.rayDir.z;

    for (let i = 0; i < 4; i++) {
      const wp = this.metrics.wheelPositions[i];
      this.hardpoint
        .copy(this.currPosition)
        .addScaledVector(this.chassisLeft, wp.x)
        .addScaledVector(this.chassisUp, wp.y)
        .addScaledVector(this.chassisForward, wp.z);

      this.ray.origin.x = this.hardpoint.x;
      this.ray.origin.y = this.hardpoint.y;
      this.ray.origin.z = this.hardpoint.z;

      const hit = this.world.castRayAndGetNormal(
        this.ray,
        this.rayLength,
        false,
        RAPIER.QueryFilterFlags.ONLY_FIXED,
        undefined,
        this.chassisCollider,
        this.chassis
      );

      const wheelTel = this.telemetry.wheels[i];
      if (hit !== null && hit.timeOfImpact <= this.rayLength) {
        const suspLen = hit.timeOfImpact - this.wheelRadius;
        const rawComp = this.restLength - suspLen;
        const comp = clamp(rawComp, 0, this.maxBump);
        const offset = clamp(rawComp, -this.maxDroop, this.maxBump);

        this.prevCompression[i] = comp;
        this.currCompression[i] = comp;
        this.prevWheelOffsets[i] = offset;
        this.currWheelOffsets[i] = offset;
        this.wheelGrounded[i] = true;
        this.wheelPrevGrounded[i] = true;
        this.wheelNetLoadN[i] = this.kSpring[i] * comp;

        wheelTel.grounded = true;
        wheelTel.contactPoint
          .copy(this.hardpoint)
          .addScaledVector(this.rayDir, hit.timeOfImpact);
        wheelTel.contactNormal.set(hit.normal.x, hit.normal.y, hit.normal.z).normalize();
        wheelTel.suspensionLength = clamp(
          suspLen,
          this.restLength - this.maxBump,
          this.restLength + this.maxDroop
        );
        wheelTel.suspensionOffset = offset;
        wheelTel.compressionRatio = comp / this.maxBump;
        wheelTel.loadN = this.wheelNetLoadN[i];
        wheelTel.surface = this.getSurfaceAt(
          wheelTel.contactPoint.x,
          wheelTel.contactPoint.z
        );
        this.telemetry.wheelSuspensionOffsets[i] = offset;
      } else {
        this.wheelGrounded[i] = false;
        this.wheelPrevGrounded[i] = false;
        this.prevWheelOffsets[i] = -this.maxDroop;
        this.currWheelOffsets[i] = -this.maxDroop;
        wheelTel.grounded = false;
        wheelTel.suspensionLength = this.restLength + this.maxDroop;
        wheelTel.suspensionOffset = -this.maxDroop;
        wheelTel.compressionRatio = 0;
        wheelTel.loadN = 0;
        this.telemetry.wheelSuspensionOffsets[i] = -this.maxDroop;
      }
    }
  }
}
