import * as THREE from 'three';
import { joinRoom, type MessageAction, type Room } from 'trystero';
import { OPPONENT_SPECS, OpponentCarVisual } from '../ai/OpponentCarVisual';
import type {
  LightingModule,
  OpponentAudioState,
  RaceStanding,
  SurfaceType,
  VehicleTelemetry,
  WheelTelemetry,
} from '../types/game';

const APP_ID = 'alpine-pass-horizon-v1';
const SEND_INTERVAL_SEC = 0.05; // 20 Hz state sync
const MAX_EXTRAPOLATION_SEC = 0.12;
const ROOM_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

type RemoteStatePacket = {
  x: number;
  y: number;
  z: number;
  qx: number;
  qy: number;
  qz: number;
  qw: number;
  vx: number;
  vy: number;
  vz: number;
  steer: number;
  spin: number;
  susp: number;
  brake: number;
  rpm: number;
  speedMs: number;
  lap: number;
  progress: number;
};

type RemoteMetaPacket = {
  name: string;
  carIdx: number;
};

function createWheelScratch(): WheelTelemetry {
  return {
    grounded: true,
    contactPoint: new THREE.Vector3(),
    contactNormal: new THREE.Vector3(0, 1, 0),
    suspensionLength: 0.24,
    suspensionOffset: 0,
    compressionRatio: 0.3,
    spinAngle: 0,
    steerAngle: 0,
    loadN: 3400,
    longitudinalSlip: 0,
    lateralSlip: 0,
    surface: 'asphalt' as SurfaceType,
    impactImpulse: 0,
  };
}

function createTelemetryScratch(): VehicleTelemetry {
  return {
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
    rpmNormalized: 0.2,
    gear: 1,
    gearShiftEvent: false,
    collisionImpulse: 0,
    bodyPitchRad: 0,
    bodyRollRad: 0,
    wheels: [
      createWheelScratch(),
      createWheelScratch(),
      createWheelScratch(),
      createWheelScratch(),
    ],
  };
}

function createNameplateSprite(label: string): THREE.Sprite {
  const canvas = document.createElement('canvas');
  canvas.width = 320;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const padX = 20;
    const text = (label || 'DRIVER').slice(0, 16);
    ctx.font = '600 24px "Segoe UI", system-ui, sans-serif';
    const textW = Math.min(260, ctx.measureText(text).width);
    const boxW = textW + padX * 2;
    const boxX = (canvas.width - boxW) * 0.5;
    const boxY = 10;
    const boxH = 44;

    ctx.fillStyle = 'rgba(10, 12, 16, 0.70)';
    ctx.strokeStyle = 'rgba(120, 225, 255, 0.45)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(boxX, boxY, boxW, boxH, 10);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = 'rgba(244, 248, 255, 0.96)';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, canvas.width * 0.5, boxY + boxH * 0.5 + 1);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;

  const mat = new THREE.SpriteMaterial({
    map: tex,
    transparent: true,
    depthWrite: false,
    depthTest: true,
  });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(2.4, 0.48, 1);
  sprite.position.set(0, 1.85, 0);
  return sprite;
}

interface RemotePeer {
  peerId: string;
  name: string;
  carIdx: number;
  visual: OpponentCarVisual | null;
  loading: boolean;
  nameplate: THREE.Sprite | null;
  hasPacket: boolean;
  targetPos: THREE.Vector3;
  targetQuat: THREE.Quaternion;
  targetVel: THREE.Vector3;
  targetSteer: number;
  targetSpin: number;
  targetSusp: number;
  targetBrake: boolean;
  targetRpm: number;
  targetSpeedMs: number;
  lap: number;
  progress: number;
  timeSincePacket: number;
  telemetry: VehicleTelemetry;
  standing: RaceStanding;
  audioState: OpponentAudioState;
}

export function generateRoomCode(length = 6): string {
  let code = '';
  for (let i = 0; i < length; i++) {
    code += ROOM_CHARS[Math.floor(Math.random() * ROOM_CHARS.length)];
  }
  return code;
}

export function getInitialRoomFromUrl(): string {
  const params = new URLSearchParams(window.location.search);
  const raw = params.get('room');
  if (!raw) return '';
  return raw.toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 16);
}

export interface MultiplayerManagerOptions {
  scene: THREE.Scene;
  lighting?: LightingModule;
  onPeerCountChange?: (count: number, roomCode: string) => void;
}

/**
 * Serverless WebRTC P2P multiplayer manager powered by Trystero (Nostr relays):
 * - Zero backend server required; works natively on GitHub Pages
 * - Broadcasts compact player car state at 20 Hz with zero per-frame allocations
 * - Smoothly interpolates & extrapolates remote cars with 3D nameplates, minimap & 3D audio
 */
export class MultiplayerManager {
  private readonly scene: THREE.Scene;
  private readonly lighting?: LightingModule;
  private readonly onPeerCountChange?: (count: number, roomCode: string) => void;

  private room: Room | null = null;
  private stateAction: MessageAction<RemoteStatePacket> | null = null;
  private metaAction: MessageAction<RemoteMetaPacket> | null = null;

  private roomCode = '';
  private localCarIdx = 0;
  private sendTimer = 0;
  private disposed = false;

  private readonly peers = new Map<string, RemotePeer>();
  private readonly tmpForward = new THREE.Vector3();
  private readonly tmpPos = new THREE.Vector3();

  private readonly sendPayload: RemoteStatePacket = {
    x: 0,
    y: 0,
    z: 0,
    qx: 0,
    qy: 0,
    qz: 0,
    qw: 1,
    vx: 0,
    vy: 0,
    vz: 0,
    steer: 0,
    spin: 0,
    susp: 0,
    brake: 0,
    rpm: 0.2,
    speedMs: 0,
    lap: 1,
    progress: 0,
  };

  private readonly metaPayload: RemoteMetaPacket = {
    name: 'DRIVER',
    carIdx: 0,
  };

  constructor(options: MultiplayerManagerOptions) {
    this.scene = options.scene;
    this.lighting = options.lighting;
    this.onPeerCountChange = options.onPeerCountChange;
    this.localCarIdx = Math.floor(Math.random() * OPPONENT_SPECS.length);
  }

  public isConnected(): boolean {
    return this.room !== null;
  }

  public getRoomCode(): string {
    return this.roomCode;
  }

  public getPeerCount(): number {
    return this.peers.size;
  }

  public join(roomCode: string, playerName: string): void {
    if (this.disposed) return;
    const cleanCode = roomCode.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '') || generateRoomCode();
    const cleanName = (playerName.trim() || 'DRIVER').slice(0, 16);

    if (this.room && this.roomCode === cleanCode) {
      this.metaPayload.name = cleanName;
      void this.metaAction?.send(this.metaPayload);
      return;
    }

    this.leave();

    this.roomCode = cleanCode;
    this.metaPayload.name = cleanName;
    this.metaPayload.carIdx = this.localCarIdx;
    this.sendTimer = 0;

    const room = joinRoom({ appId: APP_ID }, cleanCode);
    this.room = room;

    const stateAction = room.makeAction<RemoteStatePacket>('carState');
    const metaAction = room.makeAction<RemoteMetaPacket>('carMeta');
    this.stateAction = stateAction;
    this.metaAction = metaAction;

    room.onPeerJoin(({ peerId }) => {
      this.ensurePeer(peerId);
      void metaAction.send(this.metaPayload, { target: peerId });
      this.onPeerCountChange?.(this.peers.size, this.roomCode);
    });

    room.onPeerLeave(({ peerId }) => {
      this.removePeer(peerId);
      this.onPeerCountChange?.(this.peers.size, this.roomCode);
    });

    metaAction.onMessage((meta, ctx) => {
      const peer = this.ensurePeer(ctx.peerId);
      const nextIdx = Math.abs(Math.floor(meta.carIdx)) % OPPONENT_SPECS.length;
      const cleanPeerName = (meta.name || 'DRIVER').slice(0, 16);
      if (peer.name !== cleanPeerName) {
        peer.name = cleanPeerName;
        peer.standing.name = cleanPeerName;
        if (peer.visual && peer.nameplate) {
          this.replaceNameplate(peer, cleanPeerName);
        }
      }
      if (!peer.visual && !peer.loading) {
        peer.carIdx = nextIdx;
        this.spawnPeerVisual(peer);
      }
    });

    stateAction.onMessage((data, ctx) => {
      const peer = this.ensurePeer(ctx.peerId);
      if (!peer.visual && !peer.loading) {
        this.spawnPeerVisual(peer);
      }

      peer.targetPos.set(data.x, data.y, data.z);
      peer.targetQuat.set(data.qx, data.qy, data.qz, data.qw).normalize();
      peer.targetVel.set(data.vx, data.vy, data.vz);
      peer.targetSteer = data.steer;
      peer.targetSpin = data.spin;
      peer.targetSusp = data.susp;
      peer.targetBrake = data.brake > 0.5;
      peer.targetRpm = data.rpm;
      peer.targetSpeedMs = data.speedMs;
      peer.lap = data.lap;
      peer.progress = data.progress;
      peer.timeSincePacket = 0;

      if (!peer.hasPacket) {
        peer.hasPacket = true;
        peer.telemetry.interpolatedPosition.copy(peer.targetPos);
        peer.telemetry.position.copy(peer.targetPos);
        peer.telemetry.interpolatedQuaternion.copy(peer.targetQuat);
        peer.telemetry.quaternion.copy(peer.targetQuat);
        if (peer.visual) {
          peer.visual.root.visible = true;
        }
      }
    });

    this.onPeerCountChange?.(0, this.roomCode);
  }

  private ensurePeer(peerId: string): RemotePeer {
    let peer = this.peers.get(peerId);
    if (peer) return peer;

    const hashIdx =
      Math.abs(peerId.charCodeAt(0) + (peerId.charCodeAt(1) || 0)) % OPPONENT_SPECS.length;
    const telemetry = createTelemetryScratch();

    peer = {
      peerId,
      name: `RACER ${this.peers.size + 1}`,
      carIdx: hashIdx,
      visual: null,
      loading: false,
      nameplate: null,
      hasPacket: false,
      targetPos: new THREE.Vector3(),
      targetQuat: new THREE.Quaternion(),
      targetVel: new THREE.Vector3(),
      targetSteer: 0,
      targetSpin: 0,
      targetSusp: 0,
      targetBrake: false,
      targetRpm: 0.2,
      targetSpeedMs: 0,
      lap: 1,
      progress: 0,
      timeSincePacket: 0,
      telemetry,
      standing: {
        id: peerId,
        name: `RACER ${this.peers.size + 1}`,
        isPlayer: false,
        isRemotePlayer: true,
        lap: 1,
        progress: 0,
        place: 1,
        finished: false,
        finishTimeSec: null,
        positionX: 0,
        positionZ: 0,
        headingYaw: 0,
      },
      audioState: {
        id: peerId,
        position: telemetry.interpolatedPosition,
        velocity: telemetry.velocity,
        rpmNormalized: 0.2,
        speedMs: 0,
        throttle: 0.35,
      },
    };
    this.peers.set(peerId, peer);
    return peer;
  }

  private replaceNameplate(peer: RemotePeer, label: string): void {
    if (!peer.visual) return;
    if (peer.nameplate) {
      peer.visual.root.remove(peer.nameplate);
      peer.nameplate.material.map?.dispose();
      peer.nameplate.material.dispose();
    }
    const sprite = createNameplateSprite(label);
    peer.visual.root.add(sprite);
    peer.nameplate = sprite;
  }

  private spawnPeerVisual(peer: RemotePeer): void {
    peer.loading = true;
    const spec = OPPONENT_SPECS[peer.carIdx % OPPONENT_SPECS.length];
    void OpponentCarVisual.load(spec)
      .then((visual) => {
        if (this.disposed || !this.peers.has(peer.peerId)) {
          visual.dispose();
          return;
        }
        visual.root.name = `RemotePlayer_${peer.peerId.slice(0, 6)}`;
        visual.root.visible = peer.hasPacket;
        this.scene.add(visual.root);
        this.lighting?.auditAndCalibrateMaterials(visual.root);
        peer.visual = visual;
        peer.loading = false;
        this.replaceNameplate(peer, peer.name);
      })
      .catch((err) => {
        peer.loading = false;
        console.warn('Failed to load remote car visual:', err);
      });
  }

  private removePeer(peerId: string): void {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    if (peer.visual) {
      if (peer.nameplate) {
        peer.visual.root.remove(peer.nameplate);
        peer.nameplate.material.map?.dispose();
        peer.nameplate.material.dispose();
      }
      this.scene.remove(peer.visual.root);
      peer.visual.dispose();
    }
    this.peers.delete(peerId);
  }

  public leave(): void {
    if (this.room) {
      void this.room.leave();
      this.room = null;
    }
    this.stateAction = null;
    this.metaAction = null;
    this.roomCode = '';

    for (const peerId of Array.from(this.peers.keys())) {
      this.removePeer(peerId);
    }
    this.onPeerCountChange?.(0, '');
  }

  public update(
    dt: number,
    localTelemetry: VehicleTelemetry,
    localLap: number,
    localProgress: number,
    reflectionMap: THREE.Texture | null
  ): void {
    if (this.disposed || !this.room || !this.stateAction) return;

    // 1. Broadcast local vehicle state at 20 Hz (zero heap allocations)
    this.sendTimer += dt;
    if (this.sendTimer >= SEND_INTERVAL_SEC && this.peers.size > 0) {
      this.sendTimer = 0;
      const p = localTelemetry.interpolatedPosition;
      const q = localTelemetry.interpolatedQuaternion;
      const v = localTelemetry.velocity;
      const payload = this.sendPayload;
      payload.x = p.x;
      payload.y = p.y;
      payload.z = p.z;
      payload.qx = q.x;
      payload.qy = q.y;
      payload.qz = q.z;
      payload.qw = q.w;
      payload.vx = v.x;
      payload.vy = v.y;
      payload.vz = v.z;
      payload.steer = localTelemetry.wheelSteerAngle;
      payload.spin = localTelemetry.wheelSpinAngles[0];
      payload.susp = localTelemetry.wheelSuspensionOffsets[0];
      payload.brake = localTelemetry.isBraking ? 1 : 0;
      payload.rpm = localTelemetry.rpmNormalized;
      payload.speedMs = localTelemetry.speedMs;
      payload.lap = localLap;
      payload.progress = localProgress;
      void this.stateAction.send(payload);
    }

    // 2. Smoothly interpolate & extrapolate remote cars
    const posAlpha = 1 - Math.exp(-15.0 * dt);
    const rotAlpha = 1 - Math.exp(-16.0 * dt);

    this.peers.forEach((peer) => {
      if (!peer.hasPacket) return;
      peer.timeSincePacket += dt;
      const extrap = Math.min(peer.timeSincePacket, MAX_EXTRAPOLATION_SEC);

      this.tmpPos.copy(peer.targetPos).addScaledVector(peer.targetVel, extrap);
      const tel = peer.telemetry;
      tel.interpolatedPosition.lerp(this.tmpPos, posAlpha);
      tel.position.copy(tel.interpolatedPosition);
      tel.interpolatedQuaternion.slerp(peer.targetQuat, rotAlpha);
      tel.quaternion.copy(tel.interpolatedQuaternion);
      tel.velocity.copy(peer.targetVel);
      tel.speedMs = peer.targetSpeedMs;
      tel.speedKmh = peer.targetSpeedMs * 3.6;
      tel.wheelSteerAngle += (peer.targetSteer - tel.wheelSteerAngle) * rotAlpha;
      tel.isBraking = peer.targetBrake;
      tel.rpmNormalized = peer.targetRpm;

      for (let i = 0; i < 4; i++) {
        tel.wheelSpinAngles[i] = peer.targetSpin;
        tel.wheelSuspensionOffsets[i] = peer.targetSusp;
      }

      this.tmpForward.set(0, 0, 1).applyQuaternion(tel.interpolatedQuaternion);
      peer.standing.positionX = tel.interpolatedPosition.x;
      peer.standing.positionZ = tel.interpolatedPosition.z;
      peer.standing.headingYaw = Math.atan2(this.tmpForward.x, this.tmpForward.z);
      peer.standing.lap = peer.lap;
      peer.standing.progress = peer.progress;

      peer.audioState.rpmNormalized = peer.targetRpm;
      peer.audioState.speedMs = peer.targetSpeedMs;
      peer.audioState.throttle = peer.targetSpeedMs > 3 ? 0.55 : 0.15;

      if (peer.visual) {
        peer.visual.setReflectionMap(reflectionMap);
        peer.visual.update(tel, dt);
      }
    });
  }

  public appendRemoteStandings(out: RaceStanding[]): void {
    this.peers.forEach((peer) => {
      if (peer.hasPacket) {
        out.push(peer.standing);
      }
    });
  }

  public appendRemoteAudioStates(out: OpponentAudioState[]): void {
    this.peers.forEach((peer) => {
      if (peer.hasPacket) {
        out.push(peer.audioState);
      }
    });
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.leave();
  }
}
