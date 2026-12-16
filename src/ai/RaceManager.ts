import * as THREE from 'three';
import type { PhysicsWorld, SuspensionVehicle } from '../physics';
import type {
  LightingModule,
  OpponentAudioState,
  RaceStanding,
  RaceState,
  RoadPoint,
  RoadSampleInfo,
  TerrainModule,
  VehicleTelemetry,
} from '../types/game';
import { AIOpponent, type RacerSpatialState } from './AIOpponent';
import { OPPONENT_SPECS, OpponentCarVisual } from './OpponentCarVisual';

const DEFAULT_TOTAL_LAPS = 3;
const CHECKPOINT_COUNT = 16;

interface GridSlotDef {
  arcBackM: number;
  lateralOffsetM: number;
}

// Staggered 2-wide starting grid behind start/finish arch (t = 0.0)
// P1-P4 = AI Opponents, P5 = Player at rear of pack
const STARTING_GRID: readonly GridSlotDef[] = [
  { arcBackM: 7.0, lateralOffsetM: -2.1 },  // P1
  { arcBackM: 11.5, lateralOffsetM: 2.1 },  // P2
  { arcBackM: 16.0, lateralOffsetM: -2.1 }, // P3
  { arcBackM: 20.5, lateralOffsetM: 2.1 },  // P4
  { arcBackM: 25.5, lateralOffsetM: -1.6 }, // P5 (Player)
];

interface RacerTracker {
  id: string;
  name: string;
  isPlayer: boolean;
  t: number;
  prevT: number;
  lap: number;
  nextCheckpoint: number;
  finished: boolean;
  finishTimeSec: number | null;
  sortScore: number;
  standing: RaceStanding;
}

export interface RaceManagerOptions {
  scene: THREE.Scene;
  terrain: TerrainModule;
  physicsWorld: PhysicsWorld;
  playerVehicle: SuspensionVehicle;
  playerName?: string;
  totalLaps?: number;
  lighting?: LightingModule;
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function wrapT(t: number): number {
  const m = t % 1;
  return m < 0 ? m + 1 : m;
}

function createScratchSample(): RoadSampleInfo {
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

function buildGridRoadPoint(
  terrain: TerrainModule,
  slot: GridSlotDef,
  sampleScratch: RoadSampleInfo
): RoadPoint {
  const roadLen = Math.max(100, terrain.roadLength);
  const t = wrapT(-slot.arcBackM / roadLen);
  terrain.getRoadSampleAtT(t, sampleScratch);

  const clampedLat = clamp(
    slot.lateralOffsetM,
    -(terrain.roadHalfWidth - 1.3),
    terrain.roadHalfWidth - 1.3
  );

  return {
    position: sampleScratch.position
      .clone()
      .addScaledVector(sampleScratch.right, clampedLat),
    tangent: sampleScratch.tangent.clone(),
    normal: sampleScratch.normal.clone(),
    right: sampleScratch.right.clone(),
    t: sampleScratch.t,
  };
}

export class RaceManager {
  public readonly opponents: AIOpponent[];

  private readonly terrain: TerrainModule;
  private readonly playerVehicle: SuspensionVehicle;
  private readonly playerGridPoint: RoadPoint;
  private readonly totalLaps: number;

  private readonly trackers: RacerTracker[];
  private readonly sortedTrackers: RacerTracker[];
  private readonly spatialStates: RacerSpatialState[];
  private readonly opponentAudioStates: OpponentAudioState[];
  private readonly opponentRoots: THREE.Object3D[];
  private readonly raceState: RaceState;

  private started = false;
  private paused = false;
  private finished = false;
  private raceTimeSec = 0;
  private prePhysicsSteppedThisFrame = false;

  // Scratch objects (zero per-frame allocations)
  private readonly tmpSample: RoadSampleInfo = createScratchSample();
  private readonly tmpForward = new THREE.Vector3();

  private constructor(
    terrain: TerrainModule,
    playerVehicle: SuspensionVehicle,
    playerGridPoint: RoadPoint,
    opponents: AIOpponent[],
    playerName: string,
    totalLaps: number
  ) {
    this.terrain = terrain;
    this.playerVehicle = playerVehicle;
    this.playerGridPoint = playerGridPoint;
    this.opponents = opponents;
    this.totalLaps = totalLaps;

    const totalRacers = opponents.length + 1;
    this.trackers = [];
    this.spatialStates = [];
    this.opponentAudioStates = [];

    // Tracker 0 = Player (starts P5)
    const playerStanding: RaceStanding = {
      id: 'player',
      name: playerName,
      isPlayer: true,
      lap: 1,
      progress: 0,
      place: totalRacers,
      finished: false,
      finishTimeSec: null,
      positionX: playerGridPoint.position.x,
      positionZ: playerGridPoint.position.z,
      headingYaw: 0,
    };

    this.trackers.push({
      id: 'player',
      name: playerName,
      isPlayer: true,
      t: playerGridPoint.t,
      prevT: playerGridPoint.t,
      lap: 1,
      nextCheckpoint: 1,
      finished: false,
      finishTimeSec: null,
      sortScore: playerGridPoint.t - 1.0,
      standing: playerStanding,
    });

    this.spatialStates.push({
      id: 'player',
      position: new THREE.Vector3().copy(playerGridPoint.position),
      t: playerGridPoint.t,
      speedMs: 0,
    });

    // Trackers 1..4 = AI Opponents (start P1..P4)
    for (let i = 0; i < opponents.length; i++) {
      const opp = opponents[i];
      const tel = opp.getTelemetry();
      const oppStanding: RaceStanding = {
        id: opp.spec.id,
        name: opp.spec.name,
        isPlayer: false,
        lap: 1,
        progress: 0,
        place: i + 1,
        finished: false,
        finishTimeSec: null,
        positionX: tel.interpolatedPosition.x,
        positionZ: tel.interpolatedPosition.z,
        headingYaw: 0,
      };

      this.trackers.push({
        id: opp.spec.id,
        name: opp.spec.name,
        isPlayer: false,
        t: opp.currentT,
        prevT: opp.currentT,
        lap: 1,
        nextCheckpoint: 1,
        finished: false,
        finishTimeSec: null,
        sortScore: opp.currentT - 1.0,
        standing: oppStanding,
      });

      this.spatialStates.push({
        id: opp.spec.id,
        position: new THREE.Vector3().copy(tel.interpolatedPosition),
        t: opp.currentT,
        speedMs: 0,
      });

      this.opponentAudioStates.push({
        id: opp.spec.id,
        position: new THREE.Vector3().copy(tel.interpolatedPosition),
        velocity: new THREE.Vector3(),
        rpmNormalized: 0.16,
        speedMs: 0,
        throttle: 0,
      });
    }

    const standings: RaceStanding[] = this.trackers.map((tr) => tr.standing);
    this.sortedTrackers = [...this.trackers];
    this.opponentRoots = opponents.map((o) => o.visual.root);
    this.raceState = {
      started: false,
      paused: false,
      finished: false,
      currentLap: 1,
      totalLaps: this.totalLaps,
      playerPlace: totalRacers,
      totalRacers,
      raceTimeSec: 0,
      standings,
    };

    this.sortAndAssignPlaces();
  }

  public static async create(options: RaceManagerOptions): Promise<RaceManager> {
    const {
      scene,
      terrain,
      physicsWorld,
      playerVehicle,
      playerName = 'You',
      totalLaps = DEFAULT_TOTAL_LAPS,
      lighting,
    } = options;

    const sampleScratch = createScratchSample();

    const visuals = await Promise.all(
      OPPONENT_SPECS.map((spec) => OpponentCarVisual.load(spec))
    );

    const opponents: AIOpponent[] = [];
    for (let i = 0; i < OPPONENT_SPECS.length; i++) {
      const gridPoint = buildGridRoadPoint(
        terrain,
        STARTING_GRID[i],
        sampleScratch
      );
      const visual = visuals[i];
      scene.add(visual.root);
      if (lighting) {
        lighting.auditAndCalibrateMaterials(visual.root);
        visual.setReflectionMap(lighting.getReflectionTexture());
      }
      const opponent = new AIOpponent(
        OPPONENT_SPECS[i],
        visual,
        physicsWorld,
        terrain,
        gridPoint
      );
      opponent.syncVisual(0);
      opponents.push(opponent);
    }

    const playerGridPoint = buildGridRoadPoint(
      terrain,
      STARTING_GRID[STARTING_GRID.length - 1],
      sampleScratch
    );
    playerVehicle.resetToRoad(playerGridPoint);

    return new RaceManager(
      terrain,
      playerVehicle,
      playerGridPoint,
      opponents,
      playerName,
      totalLaps
    );
  }

  public getPlayerGridPoint(): RoadPoint {
    return this.playerGridPoint;
  }

  public getOpponentRoots(): THREE.Object3D[] {
    return this.opponentRoots;
  }

  public setReflectionMap(envMap: THREE.Texture | null): void {
    for (let i = 0; i < this.opponents.length; i++) {
      this.opponents[i].visual.setReflectionMap(envMap);
    }
  }

  public startRace(): void {
    this.started = true;
    this.paused = false;
    this.raceState.started = true;
    this.raceState.paused = false;
  }

  public setPaused(paused: boolean): void {
    this.paused = paused;
    this.raceState.paused = paused;
  }

  public resetRace(): void {
    this.started = false;
    this.paused = false;
    this.finished = false;
    this.raceTimeSec = 0;
    this.prePhysicsSteppedThisFrame = false;

    this.playerVehicle.resetToRoad(this.playerGridPoint);
    this.resetTracker(this.trackers[0], this.playerGridPoint.t);

    for (let i = 0; i < this.opponents.length; i++) {
      const opp = this.opponents[i];
      opp.resetToGrid();
      this.resetTracker(this.trackers[i + 1], opp.currentT);
    }

    this.raceState.started = false;
    this.raceState.paused = false;
    this.raceState.finished = false;
    this.raceState.currentLap = 1;
    this.raceState.raceTimeSec = 0;
    this.sortAndAssignPlaces();
  }

  /**
   * Updates AI steering/throttle/brake inputs before `physicsWorld.step(dt)`.
   * Zero allocations.
   */
  public updatePrePhysics(dt: number): void {
    this.refreshSpatialStates();
    const activeDriving = this.started && !this.paused;
    for (let i = 0; i < this.opponents.length; i++) {
      this.opponents[i].updateControl(dt, activeDriving, this.spatialStates, i + 1);
    }
    this.prePhysicsSteppedThisFrame = true;
  }

  /**
   * Syncs opponent visuals, checkpoints, laps, live standings, and audio telemetry.
   * Performs ZERO per-frame array or object allocations.
   */
  public update(dt: number): RaceState {
    if (!this.prePhysicsSteppedThisFrame) {
      this.updatePrePhysics(dt);
    }
    this.prePhysicsSteppedThisFrame = false;

    const playerTracker = this.trackers[0];
    if (this.started && !this.paused && !playerTracker.finished) {
      this.raceTimeSec += dt;
    }

    // Update Player tracker & standing
    const playerTel = this.playerVehicle.getTelemetry();
    const playerT = this.updatePlayerNearestT(playerTracker.t, playerTel.interpolatedPosition);
    this.updateRacerProgress(playerTracker, playerT, playerTel);

    // Sync AI visuals, trackers, and positional audio states
    for (let i = 0; i < this.opponents.length; i++) {
      const opp = this.opponents[i];
      opp.syncVisual(dt);

      const oppTel = opp.getTelemetry();
      const tracker = this.trackers[i + 1];
      this.updateRacerProgress(tracker, opp.currentT, oppTel);

      const audio = this.opponentAudioStates[i];
      audio.position.copy(oppTel.interpolatedPosition);
      audio.velocity.copy(oppTel.velocity);
      audio.rpmNormalized = oppTel.rpmNormalized;
      audio.speedMs = oppTel.speedMs;
      audio.throttle = oppTel.throttle;
    }

    this.sortAndAssignPlaces();

    this.finished = playerTracker.finished;
    this.raceState.started = this.started;
    this.raceState.paused = this.paused;
    this.raceState.finished = this.finished;
    this.raceState.currentLap = playerTracker.lap;
    this.raceState.playerPlace = playerTracker.standing.place;
    this.raceState.raceTimeSec = this.raceTimeSec;

    return this.raceState;
  }

  public getRaceState(): RaceState {
    return this.raceState;
  }

  public getOpponentAudioStates(): readonly OpponentAudioState[] {
    return this.opponentAudioStates;
  }

  private resetTracker(tracker: RacerTracker, startT: number): void {
    tracker.t = startT;
    tracker.prevT = startT;
    tracker.lap = 1;
    tracker.nextCheckpoint = 1;
    tracker.finished = false;
    tracker.finishTimeSec = null;
    tracker.sortScore = startT - 1.0;
    tracker.standing.lap = 1;
    tracker.standing.progress = 0;
    tracker.standing.finished = false;
    tracker.standing.finishTimeSec = null;
  }

  private refreshSpatialStates(): void {
    const playerTel = this.playerVehicle.getTelemetry();
    this.spatialStates[0].position.copy(playerTel.position);
    this.spatialStates[0].t = this.trackers[0].t;
    this.spatialStates[0].speedMs = playerTel.speedMs;

    for (let i = 0; i < this.opponents.length; i++) {
      const opp = this.opponents[i];
      const oppTel = opp.getTelemetry();
      const s = this.spatialStates[i + 1];
      s.position.copy(oppTel.position);
      s.t = opp.currentT;
      s.speedMs = oppTel.speedMs;
    }
  }

  private updatePlayerNearestT(prevT: number, pos: THREE.Vector3): number {
    const windowRadius = 0.035;
    const steps = 15;
    let bestT = prevT;
    let bestDistSq = Infinity;

    for (let i = 0; i < steps; i++) {
      const offset = -windowRadius + (2 * windowRadius * i) / (steps - 1);
      const candT = wrapT(prevT + offset);
      this.terrain.getRoadSampleAtT(candT, this.tmpSample);
      const dSq = pos.distanceToSquared(this.tmpSample.position);
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        bestT = candT;
      }
    }

    const fineStep = ((2 * windowRadius) / (steps - 1)) * 0.35;
    for (let j = -3; j <= 3; j++) {
      const candT = wrapT(bestT + j * fineStep);
      this.terrain.getRoadSampleAtT(candT, this.tmpSample);
      const dSq = pos.distanceToSquared(this.tmpSample.position);
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        bestT = candT;
      }
    }

    if (bestDistSq > 26 * 26) {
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

    return bestT;
  }

  private updateRacerProgress(
    tracker: RacerTracker,
    currT: number,
    tel: VehicleTelemetry
  ): void {
    const prevT = tracker.t;
    tracker.prevT = prevT;
    tracker.t = currT;

    // Update world XZ position & yaw heading for minimap
    this.tmpForward.set(0, 0, 1).applyQuaternion(tel.interpolatedQuaternion);
    tracker.standing.positionX = tel.interpolatedPosition.x;
    tracker.standing.positionZ = tel.interpolatedPosition.z;
    tracker.standing.headingYaw = Math.atan2(this.tmpForward.x, this.tmpForward.z);

    if (tracker.finished) {
      return;
    }

    if (this.started) {
      // Advance ordered checkpoints 1 .. 15
      while (tracker.nextCheckpoint < CHECKPOINT_COUNT) {
        const cpT = tracker.nextCheckpoint / CHECKPOINT_COUNT;
        if (currT >= cpT && currT < cpT + 0.16 && prevT < cpT + 0.05) {
          tracker.nextCheckpoint += 1;
        } else {
          break;
        }
      }

      // Crossing start/finish line (t = 0.0) forward after clearing all 15 checkpoints
      if (tracker.nextCheckpoint === CHECKPOINT_COUNT) {
        if (prevT > 0.82 && currT < 0.18) {
          if (tracker.lap < this.totalLaps) {
            tracker.lap += 1;
            tracker.nextCheckpoint = 1;
          } else {
            tracker.finished = true;
            tracker.finishTimeSec = this.raceTimeSec;
            tracker.standing.finished = true;
            tracker.standing.finishTimeSec = this.raceTimeSec;
          }
        }
      }
    }

    if (tracker.finished) {
      tracker.sortScore = 10000 - (tracker.finishTimeSec ?? this.raceTimeSec);
      tracker.standing.lap = this.totalLaps;
      tracker.standing.progress = 1;
      return;
    }

    let signedLapT = currT;
    if (tracker.nextCheckpoint === 1) {
      if (currT > 0.82) {
        signedLapT = currT - 1.0;
      } else if (currT > 0.25) {
        // Prevent reverse-across-start-line exploit from reading 0.99
        signedLapT = 0;
      }
    }

    tracker.sortScore = (tracker.lap - 1) + signedLapT;
    tracker.standing.lap = tracker.lap;
    tracker.standing.progress = clamp(
      (tracker.lap - 1 + Math.max(0, signedLapT)) / this.totalLaps,
      0,
      1
    );
  }

  /**
   * In-place insertion sort on 5 standings items (zero allocations).
   */
  private sortAndAssignPlaces(): void {
    const standings = this.raceState.standings;
    const sorted = this.sortedTrackers;
    // Insertion sort sortedTrackers by sortScore descending without mutating fixed trackers[] order
    for (let i = 1; i < sorted.length; i++) {
      const key = sorted[i];
      let j = i - 1;
      while (j >= 0 && sorted[j].sortScore < key.sortScore) {
        sorted[j + 1] = sorted[j];
        j--;
      }
      sorted[j + 1] = key;
    }

    for (let i = 0; i < sorted.length; i++) {
      const tr = sorted[i];
      tr.standing.place = i + 1;
      standings[i] = tr.standing;
    }
  }

  public dispose(): void {
    for (let i = 0; i < this.opponents.length; i++) {
      this.opponents[i].dispose();
    }
  }
}
