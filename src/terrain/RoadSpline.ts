import * as THREE from 'three';
import type { RoadPoint, RoadSampleInfo } from '../types/game';
import { clamp, smoothstep } from './Noise';

export const ROAD_HALF_WIDTH = 5.5; // 11.0m total drivable asphalt width
export const ROAD_FLAT_MARGIN = 3.4; // Flat verge outside asphalt so 3.125m grid never pokes through
export const ROAD_SHOULDER_WIDTH = 28.0; // Wide natural alpine embankment blend
export const MAX_BANK_RAD = THREE.MathUtils.degToRad(3.0);

// Normalized spline t-intervals for landmark features along the ~2.25 km loop
export const SPAWN_T = 0.025;
export const START_FINISH_T = 0.044;
export const VIEWPOINT_T = 0.072;
export const BRIDGE_T_START = 0.2850;
export const BRIDGE_T_END = 0.3195;
export const TUNNEL_T_START = 0.6680;
export const TUNNEL_T_END = 0.7025;

export type RoadSample = RoadSampleInfo;

export interface NearestRoadXZ {
  t: number;
  dist: number;
  signedLateral: number; // + = right of center, - = left of center
  roadY: number;
  roadPoint: RoadPoint;
  curvature: number;
  bankAngle: number;
  isBridge: boolean;
  isTunnel: boolean;
}

const WORLD_UP = new THREE.Vector3(0, 1, 0);

function wrapDeltaT(a: number, b: number): number {
  let d = a - b;
  if (d > 0.5) d -= 1;
  if (d < -0.5) d += 1;
  return d;
}

function isInTRange(t: number, start: number, end: number): boolean {
  const w = ((t % 1) + 1) % 1;
  return w >= start && w <= end;
}

function smoothRangeWeight(t: number, start: number, end: number, marginT: number): number {
  const w = ((t % 1) + 1) % 1;
  if (w >= start && w <= end) return 1.0;
  const distToStart = Math.abs(wrapDeltaT(w, start));
  const distToEnd = Math.abs(wrapDeltaT(w, end));
  const d = Math.min(distToStart, distToEnd);
  return 1.0 - smoothstep(0, marginT, d);
}

/**
 * Closed-loop alpine mountain pass (~2.25 km) on a 1000m x 1000m map featuring:
 * - Scenic lakeside Start/Finish straight & stone-founded viewpoint pull-off
 * - Sweeping south shore curves leading to an ~78m concrete/steel arch bridge over a river inlet
 * - Forested eastern climb into a wide drift hairpin
 * - ~78m stone-portal mountain tunnel passing under a forested granite headland
 * - Sweeping west alpine pine descent back to the lakefront
 */
export class RoadSpline {
  public readonly curve: THREE.CatmullRomCurve3;
  public readonly totalLength: number;
  public readonly samples: RoadSampleInfo[];
  public readonly spawnPoint: RoadPoint;

  private readonly sampleCount = 1024;
  private readonly tmpSample: RoadSampleInfo = {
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
  private readonly tmpDelta = new THREE.Vector3();

  constructor() {
    // Gentle, flowing elevation profile (15.5m lakeside -> 42.5m mountain crest, max grade <= 6.5%)
    const controlPoints = [
      new THREE.Vector3(-118.0, 15.5, -165.0), // 0: Lakeside straight entry
      new THREE.Vector3(-114.0, 15.5, -55.0),  // 1: Lakeside straight mid (spawn / gantry / viewpoint)
      new THREE.Vector3(-108.0, 15.8, 55.0),   // 2: Lakeside straight south exit
      new THREE.Vector3(-72.0, 17.5, 165.0),   // 3: South bay sweeper
      new THREE.Vector3(28.0, 20.5, 228.0),    // 4: Valley S-curve
      new THREE.Vector3(145.0, 22.8, 245.0),   // 5: Gorge bridge approach
      new THREE.Vector3(235.0, 23.5, 198.0),   // 6: Bridge south abutment
      new THREE.Vector3(238.0, 24.0, 108.0),   // 7: Bridge north abutment
      new THREE.Vector3(285.0, 28.5, 10.0),    // 8: East forest climb
      new THREE.Vector3(358.0, 34.5, -88.0),   // 9: East mountain sweeper
      new THREE.Vector3(362.0, 39.5, -200.0),  // 10: Drift hairpin entry
      new THREE.Vector3(296.0, 42.0, -278.0),  // 11: Drift hairpin apex
      new THREE.Vector3(212.0, 42.5, -226.0),  // 12: Drift hairpin exit
      new THREE.Vector3(132.0, 41.5, -296.0),  // 13: Tunnel east approach
      new THREE.Vector3(38.0, 39.5, -308.0),   // 14: Tunnel midpoint (under rocky ridge)
      new THREE.Vector3(-56.0, 36.5, -298.0),  // 15: Tunnel west exit
      new THREE.Vector3(-168.0, 31.5, -292.0), // 16: West alpine ridge
      new THREE.Vector3(-278.0, 26.0, -252.0), // 17: West outer sweeper
      new THREE.Vector3(-312.0, 21.0, -168.0), // 18: Pine forest bend
      new THREE.Vector3(-245.0, 17.5, -118.0), // 19: Final S-bend
      new THREE.Vector3(-172.0, 15.8, -192.0), // 20: Entry back onto lakeside straight
    ];

    this.curve = new THREE.CatmullRomCurve3(controlPoints, true, 'centripetal', 0.5);
    this.curve.arcLengthDivisions = 2048;

    const { samples, totalLength } = this.buildSamples();
    this.samples = samples;
    this.totalLength = totalLength;
    this.spawnPoint = this.getPointAtT(SPAWN_T);
  }

  private buildSamples(): { samples: RoadSampleInfo[]; totalLength: number } {
    const n = this.sampleCount;
    const rawPositions: THREE.Vector3[] = new Array(n);
    const rawTangents: THREE.Vector3[] = new Array(n);
    const rawCurvatures = new Float64Array(n);
    const rawBank = new Float64Array(n);
    const cumArc = new Float64Array(n);

    for (let i = 0; i < n; i++) {
      const t = i / n;
      rawPositions[i] = this.curve.getPointAt(t);
      rawTangents[i] = this.curve.getTangentAt(t).normalize();
      if (i > 0) {
        cumArc[i] = cumArc[i - 1] + rawPositions[i].distanceTo(rawPositions[i - 1]);
      }
    }
    const totalLength = cumArc[n - 1] + rawPositions[0].distanceTo(rawPositions[n - 1]);

    const ds = totalLength / n;
    const tmpRight = new THREE.Vector3();
    const dTan = new THREE.Vector3();

    for (let i = 0; i < n; i++) {
      const prev = rawTangents[(i - 2 + n) % n];
      const next = rawTangents[(i + 2) % n];
      const tan = rawTangents[i];
      tmpRight.crossVectors(tan, WORLD_UP).normalize();
      dTan.subVectors(next, prev);
      const signedCurv = -dTan.dot(tmpRight) / (4 * ds);
      rawCurvatures[i] = signedCurv;

      const t = i / n;
      const flatStructWeight = Math.max(
        smoothRangeWeight(t, BRIDGE_T_START, BRIDGE_T_END, 0.018),
        smoothRangeWeight(t, TUNNEL_T_START, TUNNEL_T_END, 0.018),
        smoothRangeWeight(t, 0.0, 0.095, 0.018)
      );
      rawBank[i] =
        clamp(signedCurv * 1.35, -MAX_BANK_RAD, MAX_BANK_RAD) * (1.0 - flatStructWeight);
    }

    let smoothedBank = new Float64Array(rawBank);
    const scratch = new Float64Array(n);
    for (let pass = 0; pass < 10; pass++) {
      for (let i = 0; i < n; i++) {
        const p2 = smoothedBank[(i - 2 + n) % n];
        const p1 = smoothedBank[(i - 1 + n) % n];
        const c = smoothedBank[i];
        const n1 = smoothedBank[(i + 1) % n];
        const n2 = smoothedBank[(i + 2) % n];
        scratch[i] = 0.1 * p2 + 0.2 * p1 + 0.4 * c + 0.2 * n1 + 0.1 * n2;
      }
      smoothedBank.set(scratch);
    }

    for (let i = 0; i < n; i++) {
      const t = i / n;
      if (
        isInTRange(t, BRIDGE_T_START, BRIDGE_T_END) ||
        isInTRange(t, TUNNEL_T_START, TUNNEL_T_END) ||
        isInTRange(t, 0.0, 0.092)
      ) {
        smoothedBank[i] = 0;
      }
    }

    const samples: RoadSampleInfo[] = new Array(n);
    for (let i = 0; i < n; i++) {
      const t = i / n;
      const tan = rawTangents[i];
      const baseRight = new THREE.Vector3().crossVectors(tan, WORLD_UP).normalize();
      const baseNormal = new THREE.Vector3().crossVectors(baseRight, tan).normalize();

      const bank = smoothedBank[i];
      const cosB = Math.cos(bank);
      const sinB = Math.sin(bank);

      const right = new THREE.Vector3()
        .addScaledVector(baseRight, cosB)
        .addScaledVector(baseNormal, sinB)
        .normalize();
      const normal = new THREE.Vector3()
        .addScaledVector(baseNormal, cosB)
        .addScaledVector(baseRight, -sinB)
        .normalize();

      samples[i] = {
        t,
        arcLength: cumArc[i],
        position: rawPositions[i],
        tangent: tan,
        normal,
        right,
        curvature: rawCurvatures[i],
        bankAngle: bank,
        isBridge: isInTRange(t, BRIDGE_T_START, BRIDGE_T_END),
        isTunnel: isInTRange(t, TUNNEL_T_START, TUNNEL_T_END),
      };
    }

    return { samples, totalLength };
  }

  public getSampleAtT(t: number, out?: RoadSampleInfo): RoadSampleInfo {
    const wrapped = ((t % 1) + 1) % 1;
    const fIdx = wrapped * this.sampleCount;
    const i0 = Math.floor(fIdx) % this.sampleCount;
    const i1 = (i0 + 1) % this.sampleCount;
    const alpha = fIdx - Math.floor(fIdx);

    const s0 = this.samples[i0];
    const s1 = this.samples[i1];

    const target: RoadSampleInfo = out ?? {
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

    target.position.lerpVectors(s0.position, s1.position, alpha);
    target.tangent.lerpVectors(s0.tangent, s1.tangent, alpha).normalize();
    target.normal.lerpVectors(s0.normal, s1.normal, alpha).normalize();
    target.right.crossVectors(target.tangent, target.normal).normalize();

    const arc1 = i1 === 0 ? this.totalLength : s1.arcLength;
    target.t = wrapped;
    target.arcLength = s0.arcLength + (arc1 - s0.arcLength) * alpha;
    target.bankAngle = s0.bankAngle + (s1.bankAngle - s0.bankAngle) * alpha;
    target.curvature = s0.curvature + (s1.curvature - s0.curvature) * alpha;
    target.isBridge = isInTRange(wrapped, BRIDGE_T_START, BRIDGE_T_END);
    target.isTunnel = isInTRange(wrapped, TUNNEL_T_START, TUNNEL_T_END);

    return target;
  }

  public getPointAtT(t: number): RoadPoint {
    const s = this.getSampleAtT(t);
    return {
      position: s.position,
      tangent: s.tangent,
      normal: s.normal,
      right: s.right,
      t: s.t,
    };
  }

  public getNearestXZ(x: number, z: number, out?: NearestRoadXZ): NearestRoadXZ {
    const n = this.sampleCount;
    const stride = 4;
    let bestIdx = 0;
    let bestDistSq = Infinity;

    for (let i = 0; i < n; i += stride) {
      const p = this.samples[i].position;
      const dx = x - p.x;
      const dz = z - p.z;
      const dSq = dx * dx + dz * dz;
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        bestIdx = i;
      }
    }

    let fineBestIdx = bestIdx;
    let fineBestSq = bestDistSq;
    for (let offset = -stride; offset <= stride; offset++) {
      const idx = (bestIdx + offset + n) % n;
      const p = this.samples[idx].position;
      const dx = x - p.x;
      const dz = z - p.z;
      const dSq = dx * dx + dz * dz;
      if (dSq < fineBestSq) {
        fineBestSq = dSq;
        fineBestIdx = idx;
      }
    }

    const baseT = fineBestIdx / n;
    const halfStep = 1.0 / n;
    let low = baseT - halfStep;
    let high = baseT + halfStep;
    const s = this.tmpSample;

    for (let iter = 0; iter < 5; iter++) {
      const m1 = low + (high - low) / 3;
      const m2 = high - (high - low) / 3;
      this.getSampleAtT(m1, s);
      const d1 = (x - s.position.x) ** 2 + (z - s.position.z) ** 2;
      this.getSampleAtT(m2, s);
      const d2 = (x - s.position.x) ** 2 + (z - s.position.z) ** 2;
      if (d1 < d2) {
        high = m2;
      } else {
        low = m1;
      }
    }

    const bestT = ((0.5 * (low + high)) % 1 + 1) % 1;
    this.getSampleAtT(bestT, s);

    this.tmpDelta.set(x - s.position.x, 0, z - s.position.z);
    const horizLen = Math.hypot(s.right.x, s.right.z) || 1;
    const horizRightX = s.right.x / horizLen;
    const horizRightZ = s.right.z / horizLen;

    const signedLateral = this.tmpDelta.x * horizRightX + this.tmpDelta.z * horizRightZ;
    const dist = Math.hypot(this.tmpDelta.x, this.tmpDelta.z);

    const clampedLat = clamp(signedLateral, -ROAD_HALF_WIDTH, ROAD_HALF_WIDTH);
    const roadY = s.position.y + clampedLat * Math.sin(s.bankAngle);

    if (out) {
      out.t = bestT;
      out.dist = dist;
      out.signedLateral = signedLateral;
      out.roadY = roadY;
      out.curvature = s.curvature;
      out.bankAngle = s.bankAngle;
      out.isBridge = s.isBridge;
      out.isTunnel = s.isTunnel;
      out.roadPoint.position.copy(s.position);
      out.roadPoint.tangent.copy(s.tangent);
      out.roadPoint.normal.copy(s.normal);
      out.roadPoint.right.copy(s.right);
      out.roadPoint.t = bestT;
      return out;
    }

    return {
      t: bestT,
      dist,
      signedLateral,
      roadY,
      roadPoint: {
        position: s.position.clone(),
        tangent: s.tangent.clone(),
        normal: s.normal.clone(),
        right: s.right.clone(),
        t: bestT,
      },
      curvature: s.curvature,
      bankAngle: s.bankAngle,
      isBridge: s.isBridge,
      isTunnel: s.isTunnel,
    };
  }

  public getNearestRoadPoint(pos: THREE.Vector3): RoadPoint {
    return this.getNearestXZ(pos.x, pos.z).roadPoint;
  }

  public getMinimapPath(pointCount = 192): Array<{ x: number; z: number }> {
    const path: Array<{ x: number; z: number }> = new Array(pointCount);
    const s = this.tmpSample;
    for (let i = 0; i < pointCount; i++) {
      this.getSampleAtT(i / pointCount, s);
      path[i] = { x: s.position.x, z: s.position.z };
    }
    return path;
  }
}
