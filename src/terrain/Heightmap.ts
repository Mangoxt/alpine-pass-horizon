import * as THREE from 'three';
import type { SurfaceType } from '../types/game';
import { clamp, fbm2D, ridgedMultifractal2D, smoothstep } from './Noise';
import {
  BRIDGE_T_END,
  BRIDGE_T_START,
  NearestRoadXZ,
  ROAD_FLAT_MARGIN,
  ROAD_HALF_WIDTH,
  ROAD_SHOULDER_WIDTH,
  RoadSpline,
  TUNNEL_T_END,
  TUNNEL_T_START,
  VIEWPOINT_T,
} from './RoadSpline';

export const WORLD_SIZE = 1000; // 1000m x 1000m ([-500, +500])
export const WORLD_HALF = WORLD_SIZE * 0.5;
export const HEIGHTMAP_RES = 512;
export const WATER_LEVEL = 11.5;

export interface HeightmapData {
  resolution: number;
  worldSize: number;
  heights: Float32Array;
  roadMaskRGBA: Uint8Array;
  roadMaskTexture: THREE.DataTexture;
  roadDistField: Float32Array;
  minHeight: number;
  maxHeight: number;
  getHeightAt: (x: number, z: number) => number;
  getNormalAt: (x: number, z: number, target?: THREE.Vector3) => THREE.Vector3;
  getSlopeAt: (x: number, z: number) => number;
  getRoadDistanceAt: (x: number, z: number) => number;
  getWaterDepthAt: (x: number, z: number) => number;
  getSurfaceAt: (x: number, z: number) => SurfaceType;
}

function smootherstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * t * (t * (t * 6 - 15) + 10);
}

const RIVER_PATH: ReadonlyArray<readonly [number, number]> = [
  [455, 200],
  [320, 175],
  [236, 152], // Directly under bridge center
  [162, 130],
  [102, 55],  // Empties into eastern bay of Alpine Lake
];

function distToSegmentSq(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number
): number {
  const vx = bx - ax;
  const vz = bz - az;
  const wx = px - ax;
  const wz = pz - az;
  const lenSq = vx * vx + vz * vz;
  const t = lenSq > 1e-8 ? clamp((wx * vx + wz * vz) / lenSq, 0, 1) : 0;
  const dx = px - (ax + t * vx);
  const dz = pz - (az + t * vz);
  return dx * dx + dz * dz;
}

function distToRiverPath(x: number, z: number): number {
  let minSq = Infinity;
  for (let i = 0; i < RIVER_PATH.length - 1; i++) {
    const a = RIVER_PATH[i];
    const b = RIVER_PATH[i + 1];
    const d2 = distToSegmentSq(x, z, a[0], a[1], b[0], b[1]);
    if (d2 < minSq) minSq = d2;
  }
  return Math.sqrt(minSq);
}

function sampleLakeSignedDist(x: number, z: number): number {
  const cx = 22.0;
  const cz = -28.0;
  const dx = (x - cx) / 108.0;
  const dz = (z - cz) / 132.0;
  const angle = Math.atan2(dz, dx);
  const lobe =
    0.13 * Math.sin(angle * 2.0 + 0.6) +
    0.08 * Math.cos(angle * 3.0 - 1.1) +
    (fbm2D(x * 0.0085 + 3.1, z * 0.0085 - 4.7, 3, 2.0, 0.5, 419) - 0.5) * 0.24;
  const normR = Math.hypot(dx, dz) - lobe;
  return (normR - 1.0) * 112.0;
}

/**
 * Natural alpine valley & rolling forested foothills inside the loop,
 * surrounded by dramatic 90m–132m outer mountain peaks framing the horizon.
 */
export function sampleNaturalMountainHeight(x: number, z: number): number {
  const nx = x * 0.0021;
  const nz = z * 0.0021;

  const warpX = (fbm2D(nx * 1.4 + 4.1, nz * 1.4 - 2.3, 3, 2.0, 0.5, 101) - 0.5) * 0.55;
  const warpZ = (fbm2D(nx * 1.4 - 7.7, nz * 1.4 + 5.9, 3, 2.0, 0.5, 202) - 0.5) * 0.55;

  const ridgeMajor = ridgedMultifractal2D(nx + warpX, nz + warpZ, 5, 2.08, 0.52, 7919);
  const ridgeDetail = ridgedMultifractal2D(
    nx * 2.6 - warpZ * 0.5,
    nz * 2.6 + warpX * 0.5,
    4,
    2.1,
    0.48,
    3571
  );
  const rollingBase = fbm2D(nx * 0.95 + 11.3, nz * 0.95 - 8.4, 4, 2.0, 0.5, 5113);

  const rNorm = Math.hypot(x * 0.95, z * 0.92) / WORLD_HALF;
  const outerMountainMask = smoothstep(0.58, 1.05, rNorm);

  // Outer perimeter mountain massifs (framing horizon without slicing the inner road valley)
  const peakNW = Math.exp(-((x + 410) ** 2 + (z + 390) ** 2) / (150 ** 2)) * 62.0;
  const peakNE = Math.exp(-((x - 420) ** 2 + (z + 370) ** 2) / (160 ** 2)) * 68.0;
  const peakSW = Math.exp(-((x + 415) ** 2 + (z - 355) ** 2) / (165 ** 2)) * 58.0;
  const peakSE = Math.exp(-((x - 410) ** 2 + (z - 375) ** 2) / (165 ** 2)) * 62.0;
  const peakNorth = Math.exp(-((x - 35) ** 2 + (z + 445) ** 2) / (155 ** 2)) * 56.0;
  const peakSouth = Math.exp(-((x - 10) ** 2 + (z - 445) ** 2) / (155 ** 2)) * 52.0;

  const valleyHills = 13.0 + rollingBase * 18.0 + ridgeMajor * 14.0 + ridgeDetail * 4.5;
  const perimeterRise =
    outerMountainMask * (26.0 + ridgeMajor * 28.0) +
    peakNW +
    peakNE +
    peakSW +
    peakSE +
    peakNorth +
    peakSouth;

  return clamp(valleyHills + perimeterRise, 5.0, 132.0);
}

/**
 * Generate the 512x512 heightmap with terrain-first rolling foothills along the road corridor,
 * wide quintic road-shoulder blending (zero quarry trench walls, zero road poke-through),
 * deep Alpine Lake, river gorge under the bridge, and rocky ridge over the tunnel.
 */
export function buildHeightmap(roadSpline: RoadSpline): HeightmapData {
  const res = HEIGHTMAP_RES;
  const count = res * res;
  const heights = new Float32Array(count);
  const roadDistField = new Float32Array(count);
  const roadMaskRGBA = new Uint8Array(count * 4);

  const step = WORLD_SIZE / (res - 1);

  let minHeight = Infinity;
  let maxHeight = -Infinity;

  const bridgeLenMeters = (BRIDGE_T_END - BRIDGE_T_START) * roadSpline.totalLength;
  const tunnelLenMeters = (TUNNEL_T_END - TUNNEL_T_START) * roadSpline.totalLength;

  const nearestScratch: NearestRoadXZ = {
    t: 0,
    dist: 0,
    signedLateral: 0,
    roadY: 0,
    roadPoint: {
      position: new THREE.Vector3(),
      tangent: new THREE.Vector3(),
      normal: new THREE.Vector3(),
      right: new THREE.Vector3(),
      t: 0,
    },
    curvature: 0,
    bankAngle: 0,
    isBridge: false,
    isTunnel: false,
  };

  const flatVergeEdge = ROAD_HALF_WIDTH + ROAD_FLAT_MARGIN; // 8.9m
  const outerBlendEdge = flatVergeEdge + ROAD_SHOULDER_WIDTH; // 36.9m

  for (let row = 0; row < res; row++) {
    const z = -WORLD_HALF + row * step;
    for (let col = 0; col < res; col++) {
      const x = -WORLD_HALF + col * step;
      const idx = row * res + col;

      let natH = sampleNaturalMountainHeight(x, z);

      // Softly harmonize natural hills near the road corridor so slopes never look like harsh quarry walls
      const nearest = roadSpline.getNearestXZ(x, z, nearestScratch);
      const absDist = nearest.dist;
      roadDistField[idx] = absDist;

      if (absDist < 85.0 && !nearest.isTunnel && !nearest.isBridge) {
        const corridorHarmonize = (1.0 - smoothstep(22.0, 85.0, absDist)) * 0.58;
        const softTarget = nearest.roadY + (natH - nearest.roadY) * 0.42;
        natH = natH * (1.0 - corridorHarmonize) + softTarget * corridorHarmonize;
      }

      // Carve deep Alpine Lake & River Gorge
      const lakeSD = sampleLakeSignedDist(x, z);
      const riverDist = distToRiverPath(x, z);

      if (lakeSD < 54.0) {
        const lakeBlend = 1.0 - smoothstep(-16.0, 54.0, lakeSD);
        const shoreSlope = smoothstep(-22.0, 44.0, lakeSD) * 14.5;
        const lakeTarget = WATER_LEVEL - 6.8 + shoreSlope;
        natH = natH * (1.0 - lakeBlend) + Math.min(natH, lakeTarget) * lakeBlend;
      }

      if (riverDist < 32.0) {
        const gorgeBlend = 1.0 - smoothstep(8.0, 32.0, riverDist);
        const channelFloor = WATER_LEVEL - 3.6;
        const bankShape = smoothstep(7.0, 27.0, riverDist);
        const targetGorgeH = channelFloor + bankShape * 16.0;
        natH = natH * (1.0 - gorgeBlend) + Math.min(natH, targetGorgeH) * gorgeBlend;
      }

      let h = natH;

      if (nearest.isBridge) {
        const fracInBridge = clamp(
          (nearest.t - BRIDGE_T_START) / (BRIDGE_T_END - BRIDGE_T_START),
          0,
          1
        );
        const distFromEnd = Math.min(fracInBridge, 1.0 - fracInBridge) * bridgeLenMeters;
        const abutmentHold = 1.0 - smoothstep(4.5, 13.0, distFromEnd);

        if (abutmentHold > 0.001) {
          let roadTarget = natH;
          if (absDist <= flatVergeEdge) {
            roadTarget = nearest.roadY;
          } else if (absDist < outerBlendEdge) {
            const w = smootherstep(flatVergeEdge, outerBlendEdge, absDist);
            roadTarget = nearest.roadY * (1.0 - w) + natH * w;
          }
          h = natH * (1.0 - abutmentHold) + roadTarget * abutmentHold;
        }
      } else if (nearest.isTunnel) {
        const fracInTunnel = clamp(
          (nearest.t - TUNNEL_T_START) / (TUNNEL_T_END - TUNNEL_T_START),
          0,
          1
        );
        const distFromPortal = Math.min(fracInTunnel, 1.0 - fracInTunnel) * tunnelLenMeters;

        const ridgeLift = smoothstep(2.0, 11.5, distFromPortal);
        const ridgeProfileLat = 1.0 - smoothstep(8.0, 62.0, absDist);
        const centerArchHeight =
          nearest.roadY +
          10.5 +
          Math.sin(Math.PI * fracInTunnel) * 14.0 +
          fbm2D(x * 0.025, z * 0.025, 3, 2.0, 0.5, 733) * 5.0;

        const targetRidge = Math.max(natH, centerArchHeight);
        const raisedRidge = natH * (1.0 - ridgeProfileLat) + targetRidge * ridgeProfileLat;

        let cutH = natH;
        if (absDist <= flatVergeEdge) {
          cutH = nearest.roadY;
        } else if (absDist < outerBlendEdge) {
          const w = smootherstep(flatVergeEdge, outerBlendEdge, absDist);
          cutH = nearest.roadY * (1.0 - w) + natH * w;
        }

        h = cutH * (1.0 - ridgeLift) + raisedRidge * ridgeLift;
      } else {
        // Wide flat verge (8.9m) + smooth quintic shoulder blend (28m) -> ZERO poke-through & ZERO quarry trenches
        if (absDist <= flatVergeEdge) {
          h = nearest.roadY;
        } else if (absDist < outerBlendEdge) {
          const w = smootherstep(flatVergeEdge, outerBlendEdge, absDist);
          h = nearest.roadY * (1.0 - w) + natH * w;
        }

        // Lakeside Viewpoint pad on left (lake) side near VIEWPOINT_T
        let dViewT = Math.abs(nearest.t - VIEWPOINT_T);
        if (dViewT > 0.5) dViewT = 1.0 - dViewT;
        const viewArcDist = dViewT * roadSpline.totalLength;
        if (
          viewArcDist < 22.0 &&
          nearest.signedLateral < -ROAD_HALF_WIDTH &&
          nearest.signedLateral > -18.0
        ) {
          const padLon = 1.0 - smoothstep(13.0, 22.0, viewArcDist);
          const padLat = 1.0 - smoothstep(12.5, 18.0, -nearest.signedLateral);
          const padW = padLon * padLat;
          const padY = nearest.roadY - 0.05;
          h = h * (1.0 - padW) + padY * padW;
        }
      }

      heights[idx] = h;
      if (h < minHeight) minHeight = h;
      if (h > maxHeight) maxHeight = h;
    }
  }

  // Pass 2: Bake 512x512 RGBA roadMaskTexture
  for (let row = 0; row < res; row++) {
    const z = -WORLD_HALF + row * step;
    for (let col = 0; col < res; col++) {
      const x = -WORLD_HALF + col * step;
      const idx = row * res + col;
      const dist = roadDistField[idx];

      // R: asphalt proximity
      const roadProx = 1.0 - smoothstep(ROAD_HALF_WIDTH - 0.2, ROAD_HALF_WIDTH + 1.0, dist);

      // G: crisp road-verge gravel (stays close to road ~2.8m wide instead of broad mud aprons)
      const innerRise = smoothstep(ROAD_HALF_WIDTH - 0.2, ROAD_HALF_WIDTH + 0.5, dist);
      const gravelNoise = fbm2D(x * 0.06 + 3.7, z * 0.06 - 1.9, 3, 2.0, 0.5, 811);
      const outerFade =
        1.0 -
        smoothstep(
          ROAD_HALF_WIDTH + 1.8,
          ROAD_HALF_WIDTH + 4.4 + gravelNoise * 2.2,
          dist
        );
      const shoulderMask = clamp(innerRise * outerFade * (0.82 + 0.22 * gravelNoise), 0, 1);

      // B: macro world variation
      const macroA = fbm2D(x * 0.0085 + 19.1, z * 0.0085 - 7.3, 3, 2.0, 0.5, 929);
      const macroB = fbm2D(x * 0.022 - 4.4, z * 0.022 + 12.6, 2, 2.0, 0.5, 443);
      const macro = clamp(macroA * 0.65 + macroB * 0.35, 0, 1);

      // A: concavity / embankment AO
      const cL = heights[row * res + Math.max(0, col - 1)];
      const cR = heights[row * res + Math.min(res - 1, col + 1)];
      const cD = heights[Math.max(0, row - 1) * res + col];
      const cU = heights[Math.min(res - 1, row + 1) * res + col];
      const avgNeighbor = 0.25 * (cL + cR + cD + cU);
      const concavity = clamp((avgNeighbor - heights[idx]) * 1.4, -0.3, 0.8);
      const ao = clamp(0.88 - concavity * 0.45, 0.44, 1.0);

      const p = idx * 4;
      roadMaskRGBA[p] = Math.round(roadProx * 255);
      roadMaskRGBA[p + 1] = Math.round(shoulderMask * 255);
      roadMaskRGBA[p + 2] = Math.round(macro * 255);
      roadMaskRGBA[p + 3] = Math.round(ao * 255);
    }
  }

  const roadMaskTexture = new THREE.DataTexture(
    roadMaskRGBA,
    res,
    res,
    THREE.RGBAFormat,
    THREE.UnsignedByteType
  );
  roadMaskTexture.wrapS = THREE.ClampToEdgeWrapping;
  roadMaskTexture.wrapT = THREE.ClampToEdgeWrapping;
  roadMaskTexture.magFilter = THREE.LinearFilter;
  roadMaskTexture.minFilter = THREE.LinearMipmapLinearFilter;
  roadMaskTexture.generateMipmaps = true;
  roadMaskTexture.flipY = false;
  roadMaskTexture.needsUpdate = true;

  const getHeightAt = (x: number, z: number): number => {
    const gx = clamp(((x + WORLD_HALF) / WORLD_SIZE) * (res - 1), 0, res - 1.0001);
    const gz = clamp(((z + WORLD_HALF) / WORLD_SIZE) * (res - 1), 0, res - 1.0001);
    const c0 = Math.floor(gx);
    const r0 = Math.floor(gz);
    const c1 = Math.min(res - 1, c0 + 1);
    const r1 = Math.min(res - 1, r0 + 1);
    const tx = gx - c0;
    const tz = gz - r0;

    const h00 = heights[r0 * res + c0];
    const h10 = heights[r0 * res + c1];
    const h01 = heights[r1 * res + c0];
    const h11 = heights[r1 * res + c1];

    const hx0 = h00 + (h10 - h00) * tx;
    const hx1 = h01 + (h11 - h01) * tx;
    return hx0 + (hx1 - hx0) * tz;
  };

  const getRoadDistanceAt = (x: number, z: number): number => {
    const gx = clamp(((x + WORLD_HALF) / WORLD_SIZE) * (res - 1), 0, res - 1.0001);
    const gz = clamp(((z + WORLD_HALF) / WORLD_SIZE) * (res - 1), 0, res - 1.0001);
    const c0 = Math.floor(gx);
    const r0 = Math.floor(gz);
    const c1 = Math.min(res - 1, c0 + 1);
    const r1 = Math.min(res - 1, r0 + 1);
    const tx = gx - c0;
    const tz = gz - r0;

    const d00 = roadDistField[r0 * res + c0];
    const d10 = roadDistField[r0 * res + c1];
    const d01 = roadDistField[r1 * res + c0];
    const d11 = roadDistField[r1 * res + c1];

    const dx0 = d00 + (d10 - d00) * tx;
    const dx1 = d01 + (d11 - d01) * tx;
    return dx0 + (dx1 - dx0) * tz;
  };

  const getNormalAt = (x: number, z: number, target?: THREE.Vector3): THREE.Vector3 => {
    const eps = step;
    const hL = getHeightAt(x - eps, z);
    const hR = getHeightAt(x + eps, z);
    const hD = getHeightAt(x, z - eps);
    const hU = getHeightAt(x, z + eps);

    const out = target ?? new THREE.Vector3();
    out.set(hL - hR, 2 * eps, hD - hU).normalize();
    return out;
  };

  const tmpNormal = new THREE.Vector3();
  const getSlopeAt = (x: number, z: number): number => {
    getNormalAt(x, z, tmpNormal);
    return 1.0 - tmpNormal.y;
  };

  const getWaterDepthAt = (x: number, z: number): number => {
    return WATER_LEVEL - getHeightAt(x, z);
  };

  const surfaceScratch: NearestRoadXZ = {
    t: 0,
    dist: 0,
    signedLateral: 0,
    roadY: 0,
    roadPoint: {
      position: new THREE.Vector3(),
      tangent: new THREE.Vector3(),
      normal: new THREE.Vector3(),
      right: new THREE.Vector3(),
      t: 0,
    },
    curvature: 0,
    bankAngle: 0,
    isBridge: false,
    isTunnel: false,
  };

  const getSurfaceAt = (x: number, z: number): SurfaceType => {
    const nearest = roadSpline.getNearestXZ(x, z, surfaceScratch);
    if (nearest.dist <= ROAD_HALF_WIDTH + 0.15) {
      return nearest.isBridge ? 'bridge' : 'asphalt';
    }
    if (nearest.dist <= ROAD_HALF_WIDTH + 3.8) {
      return 'dirt';
    }
    const y = getHeightAt(x, z);
    if (y <= WATER_LEVEL + 1.2) {
      return 'dirt';
    }
    const slope = getSlopeAt(x, z);
    if (slope > 0.22 || y > 72.0) {
      return 'rock';
    }
    if (slope > 0.12) {
      return 'dirt';
    }
    return 'grass';
  };

  return {
    resolution: res,
    worldSize: WORLD_SIZE,
    heights,
    roadMaskRGBA,
    roadMaskTexture,
    roadDistField,
    minHeight,
    maxHeight,
    getHeightAt,
    getNormalAt,
    getSlopeAt,
    getRoadDistanceAt,
    getWaterDepthAt,
    getSurfaceAt,
  };
}
