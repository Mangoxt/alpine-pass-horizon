import type * as THREE from 'three';

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export type SurfaceType = 'asphalt' | 'dirt' | 'grass' | 'rock' | 'bridge';

export type GraphicsQuality = 'low' | 'medium' | 'high' | 'ultra';

/**
 * Wheel indices across all modules:
 * 0: Front-Left (+X, +Z)
 * 1: Front-Right (-X, +Z)
 * 2: Rear-Left (+X, -Z)
 * 3: Rear-Right (-X, -Z)
 */
export interface CarMetrics {
  chassisHalfExtents: Vec3;
  wheelRadius: number;
  wheelPositions: [Vec3, Vec3, Vec3, Vec3];
  suspensionRestLength: number;
  chassisVisualOffsetY: number;
}

export interface CarVisualState {
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  wheelSteerAngle: number;
  wheelSpinAngles: [number, number, number, number];
  wheelSuspensionOffsets: [number, number, number, number];
  isBraking: boolean;
  isReversing: boolean;
  headlightsOn: boolean;
  speedKmh: number;
}

export interface CarModule {
  root: THREE.Group;
  metrics: CarMetrics;
  materials: THREE.Material[];
  update(state: CarVisualState, dt: number): void;
  setReflectionMap?(envMap: THREE.Texture | null): void;
}

export interface RoadPoint {
  position: THREE.Vector3;
  tangent: THREE.Vector3;
  normal: THREE.Vector3;
  right: THREE.Vector3;
  t: number;
}

export interface RoadSampleInfo {
  t: number;
  arcLength: number;
  position: THREE.Vector3;
  tangent: THREE.Vector3;
  normal: THREE.Vector3;
  right: THREE.Vector3;
  curvature: number;
  bankAngle: number;
  isBridge: boolean;
  isTunnel: boolean;
}

export interface GuardrailColliderDesc {
  position: Vec3;
  rotationY: number;
  halfExtents: Vec3;
}

export interface TerrainPhysicsData {
  vertices: Float32Array;
  indices: Uint32Array;
  guardrailColliders?: GuardrailColliderDesc[];
}

export interface TerrainModule {
  root: THREE.Group;
  physicsData: TerrainPhysicsData;
  spawnPoint: RoadPoint;
  materials: THREE.Material[];
  roadLength: number;
  roadHalfWidth: number;
  getHeightAt(x: number, z: number): number;
  getSurfaceAt(x: number, z: number): SurfaceType;
  getNearestRoadPoint(pos: THREE.Vector3): RoadPoint;
  getRoadPointAtT(t: number): RoadPoint;
  getRoadSampleAtT(t: number, out?: RoadSampleInfo): RoadSampleInfo;
  getMinimapPath(): Array<{ x: number; z: number }>;
  update(elapsedTime: number, camera: THREE.Camera, sunDirection: THREE.Vector3): void;
}

export interface WheelTelemetry {
  grounded: boolean;
  contactPoint: THREE.Vector3;
  contactNormal: THREE.Vector3;
  suspensionLength: number;
  suspensionOffset: number;
  compressionRatio: number;
  spinAngle: number;
  steerAngle: number;
  loadN: number;
  longitudinalSlip: number;
  lateralSlip: number;
  surface: SurfaceType;
  impactImpulse: number;
}

export interface VehicleTelemetry {
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  interpolatedPosition: THREE.Vector3;
  interpolatedQuaternion: THREE.Quaternion;
  velocity: THREE.Vector3;
  speedKmh: number;
  speedMs: number;
  throttle: number;
  wheelSteerAngle: number;
  wheelSpinAngles: [number, number, number, number];
  wheelSuspensionOffsets: [number, number, number, number];
  isBraking: boolean;
  isHandbraking: boolean;
  isReversing: boolean;
  isDrifting: boolean;
  rpmNormalized: number;
  gear: number;
  gearShiftEvent: boolean;
  collisionImpulse: number;
  bodyPitchRad: number;
  bodyRollRad: number;
  wheels: [WheelTelemetry, WheelTelemetry, WheelTelemetry, WheelTelemetry];
}

export interface LightingModule {
  sunDirection: THREE.Vector3;
  registerMaterial(mat: THREE.Material): void;
  auditAndCalibrateMaterials(root: THREE.Object3D): void;
  render(dt: number): void;
  onResize(width: number, height: number): void;
  update(camera: THREE.Camera, carPosition?: THREE.Vector3): void;
  setQuality(quality: GraphicsQuality): void;
  setSpeedNormalized(speedNorm: number): void;
  getReflectionTexture(): THREE.Texture | null;
  updateReflectionProbe(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    carPos: THREE.Vector3,
    hiddenObjects?: THREE.Object3D[]
  ): void;
  dispose(): void;
}

export interface RaceStanding {
  id: string;
  name: string;
  isPlayer: boolean;
  isRemotePlayer?: boolean;
  lap: number;
  progress: number;
  place: number;
  finished: boolean;
  finishTimeSec: number | null;
  positionX: number;
  positionZ: number;
  headingYaw: number;
}

export interface RaceState {
  started: boolean;
  paused: boolean;
  finished: boolean;
  currentLap: number;
  totalLaps: number;
  playerPlace: number;
  totalRacers: number;
  raceTimeSec: number;
  standings: RaceStanding[];
}

export interface OpponentAudioState {
  id: string;
  position: THREE.Vector3;
  velocity: THREE.Vector3;
  rpmNormalized: number;
  speedMs: number;
  throttle: number;
}

export interface AudioSettings {
  muted: boolean;
  masterVolume: number;
}

export interface GraphicsSettings {
  quality: GraphicsQuality;
}

export interface PerformanceStats {
  frameTimeMs: number;
  fps: number;
  p99FrameTimeMs: number;
  physicsTimeMs: number;
  renderTimeMs: number;
  drawCalls: number;
  triangles: number;
}
