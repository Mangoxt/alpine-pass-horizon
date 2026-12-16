import * as THREE from 'three';
import type { GuardrailColliderDesc } from '../types/game';
import type { HeightmapData } from './Heightmap';
import {
  BRIDGE_T_END,
  BRIDGE_T_START,
  ROAD_HALF_WIDTH,
  RoadSpline,
  START_FINISH_T,
  TUNNEL_T_END,
  TUNNEL_T_START,
  VIEWPOINT_T,
} from './RoadSpline';

export interface RoadTextures {
  asphaltDiff: THREE.Texture;
  asphaltNor: THREE.Texture;
  asphaltRough: THREE.Texture;
  asphaltAO: THREE.Texture;
  gravelDiff: THREE.Texture;
}

export interface RoadBuildResult {
  group: THREE.Group;
  materials: THREE.Material[];
  physicsVertices: Float32Array;
  physicsIndices: Uint32Array;
  guardrailColliders: GuardrailColliderDesc[];
}

const LENGTH_SEGMENTS = 720;
const DRIVABLE_CROSS_SEGMENTS = 8;
const TOTAL_CROSS_SEGMENTS = 10; // 1 skirt + 8 drivable + 1 skirt
const ROAD_ELEVATION_OFFSET = 0.025; // +2.5cm above carved roadbed
const SKIRT_EXTRA_WIDTH = 0.6;
const SKIRT_DROP_Y = -0.42;

function wrapDeltaT(a: number, b: number): number {
  let d = a - b;
  if (d > 0.5) d -= 1;
  if (d < -0.5) d += 1;
  return d;
}

function createChevronSignTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 320;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#c89b1e';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // Outer black border
  ctx.strokeStyle = '#181a1d';
  ctx.lineWidth = 14;
  ctx.strokeRect(10, 10, canvas.width - 20, canvas.height - 20);

  // Bold chevron arrow pointing left (flipped via UVs or rotation if needed; pointing right here)
  ctx.fillStyle = '#181a1d';
  ctx.beginPath();
  ctx.moveTo(64, 48);
  ctx.lineTo(132, 48);
  ctx.lineTo(208, 160);
  ctx.lineTo(132, 272);
  ctx.lineTo(64, 272);
  ctx.lineTo(140, 160);
  ctx.closePath();
  ctx.fill();

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

function createWarningSignTexture(kind: 'bridge' | 'tunnel'): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#c89b1e';
  ctx.fillRect(0, 0, 256, 256);

  ctx.strokeStyle = '#181a1d';
  ctx.lineWidth = 14;
  ctx.strokeRect(12, 12, 232, 232);

  ctx.fillStyle = '#181a1d';
  if (kind === 'tunnel') {
    // Tunnel arch silhouette
    ctx.fillRect(48, 56, 160, 144);
    ctx.fillStyle = '#c89b1e';
    ctx.beginPath();
    ctx.arc(128, 142, 48, Math.PI, 0, false);
    ctx.lineTo(176, 200);
    ctx.lineTo(80, 200);
    ctx.closePath();
    ctx.fill();
  } else {
    // Narrow bridge hourglass silhouette
    ctx.fillRect(62, 46, 18, 164);
    ctx.fillRect(176, 46, 18, 164);
    ctx.beginPath();
    ctx.moveTo(46, 46);
    ctx.lineTo(80, 92);
    ctx.lineTo(80, 164);
    ctx.lineTo(46, 210);
    ctx.lineTo(46, 184);
    ctx.lineTo(66, 158);
    ctx.lineTo(66, 98);
    ctx.lineTo(46, 72);
    ctx.closePath();
    ctx.fill();

    ctx.beginPath();
    ctx.moveTo(210, 46);
    ctx.lineTo(176, 92);
    ctx.lineTo(176, 164);
    ctx.lineTo(210, 210);
    ctx.lineTo(210, 184);
    ctx.lineTo(190, 158);
    ctx.lineTo(190, 98);
    ctx.lineTo(210, 72);
    ctx.closePath();
    ctx.fill();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Physically based asphalt material with:
 * - Damp wet asphalt sheen patches (roughness ~0.16-0.24) near lake/bridge/curves
 * - Worn surface cracks & polished rubber tire ruts
 * - Weathered dashed yellow centerline & white edge lines
 * - Bridge expansion joints & tunnel roadway tuning
 * - Dusty gravel shoulder blending on non-structure road edges
 */
function createAsphaltMaterial(tex: RoadTextures): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({
    map: tex.asphaltDiff,
    normalMap: tex.asphaltNor,
    normalScale: new THREE.Vector2(1.05, 1.05),
    roughnessMap: tex.asphaltRough,
    roughness: 0.9,
    metalness: 0.02,
    aoMap: tex.asphaltAO,
    aoMapIntensity: 0.8,
    envMapIntensity: 1.0,
  });

  mat.customProgramCacheKey = () => 'alpine-asphalt-pbr-v2';

  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uGravelDiff = { value: tex.gravelDiff };

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        attribute vec4 aRoadCoord;
        varying vec4 vRoadCoord;
        varying vec3 vRoadWorldPos;`
      )
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
        vRoadCoord = aRoadCoord;
        vRoadWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;`
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec4 vRoadCoord;
        varying vec3 vRoadWorldPos;
        uniform sampler2D uGravelDiff;

        float roadHash(vec2 p) {
          return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
        }

        float roadNoise(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          vec2 u = f * f * (3.0 - 2.0 * f);
          return mix(
            mix(roadHash(i), roadHash(i + vec2(1.0, 0.0)), u.x),
            mix(roadHash(i + vec2(0.0, 1.0)), roadHash(i + vec2(1.0, 1.0)), u.x),
            u.y
          );
        }`
      )
      .replace(
        '#include <map_fragment>',
        `#include <map_fragment>
        float uAcross = vRoadCoord.x; // 0 = left edge, 1 = right edge (<0 or >1 on skirts)
        float sMeters = vRoadCoord.y;
        float isBridge = vRoadCoord.z;
        float isTunnel = vRoadCoord.w;

        float wearNoise = roadNoise(vec2(uAcross * 18.0, sMeters * 0.25));
        float macroWear = roadNoise(vRoadWorldPos.xz * 0.045);

        // Rich dark aggregate tarmac base
        diffuseColor.rgb *= 0.88;

        // Tire tracks along both driving lanes (4 wheel paths)
        float tL1 = exp(-pow((uAcross - 0.23) / 0.055, 2.0));
        float tL2 = exp(-pow((uAcross - 0.37) / 0.055, 2.0));
        float tR1 = exp(-pow((uAcross - 0.63) / 0.055, 2.0));
        float tR2 = exp(-pow((uAcross - 0.77) / 0.055, 2.0));
        float tireTrack = clamp(tL1 + tL2 + tR1 + tR2, 0.0, 1.0) * (0.72 + 0.28 * macroWear);

        // Worn asphalt micro-cracks
        float crackA = roadNoise(vec2(uAcross * 9.0 + sMeters * 0.04, sMeters * 0.32));
        float crackB = roadNoise(vec2(uAcross * 22.0 - sMeters * 0.08, sMeters * 0.75));
        float crackLine = (1.0 - smoothstep(0.0, 0.042, abs(crackA - 0.5))) * smoothstep(0.35, 0.7, crackB);
        diffuseColor.rgb *= mix(1.0, 0.62, crackLine * 0.55 * (1.0 - isBridge));

        // Subtle damp asphalt patches (never blown-out mirror smears)
        float puddleMacro = roadNoise(vRoadWorldPos.xz * 0.036 + vec2(4.2, -7.1));
        float puddleDetail = roadNoise(vRoadWorldPos.xz * 0.12 - vec2(1.9, 5.4));
        float lakeMoisture = 1.0 - smoothstep(14.0, 22.0, vRoadWorldPos.y);
        float dampField = puddleMacro * 0.68 + puddleDetail * 0.32 + lakeMoisture * 0.10 + isBridge * 0.06 + isTunnel * 0.06;
        float dampMask = smoothstep(0.62, 0.82, dampField + tireTrack * 0.10) * 0.65;

        // Darken asphalt slightly in polished tire tracks & damp patches
        diffuseColor.rgb *= mix(1.0, 0.78, tireTrack * 0.80);
        diffuseColor.rgb *= mix(1.0, 0.74, dampMask * 0.55);

        // Subtle bridge deck transverse expansion joints every 17m
        if (isBridge > 0.5) {
          float jointDist = abs(fract(sMeters / 17.0) - 0.5) * 17.0;
          float jointLine = 1.0 - smoothstep(0.03, 0.07, jointDist);
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.18, 0.19, 0.20), jointLine * 0.75);
        }

        // Weathered dashed yellow/amber centerline (3.2m paint, 5.8m gap)
        float dashPhase = fract(sMeters / 9.0);
        float dashMask = smoothstep(0.0, 0.025, dashPhase) * (1.0 - smoothstep(0.355, 0.38, dashPhase));
        float centerDist = abs(uAcross - 0.5);
        float centerBand = 1.0 - smoothstep(0.0085, 0.0125, centerDist);
        float paintWear = smoothstep(0.20, 0.66, diffuseColor.r * 2.1 + wearNoise * 0.32);
        float yellowMask = centerBand * dashMask * paintWear * mix(0.84, 0.95, isTunnel);
        vec3 yellowPaint = vec3(0.64, 0.45, 0.10);
        diffuseColor.rgb = mix(diffuseColor.rgb, yellowPaint, yellowMask);

        // Faded weathered white edge lines
        float leftEdgeBand = 1.0 - smoothstep(0.009, 0.013, abs(uAcross - 0.048));
        float rightEdgeBand = 1.0 - smoothstep(0.009, 0.013, abs(uAcross - 0.952));
        float edgeWear = smoothstep(0.24, 0.70, diffuseColor.r * 1.9 + wearNoise * 0.35);
        float whiteMask = (leftEdgeBand + rightEdgeBand) * edgeWear * mix(0.70, 0.88, isTunnel);
        vec3 whitePaint = vec3(0.68, 0.67, 0.63);
        diffuseColor.rgb = mix(diffuseColor.rgb, whitePaint, whiteMask);

        // Dusty gravel encroaching on outer edges only on open mountain sections (not bridge/tunnel)
        float edgeDist = min(uAcross, 1.0 - uAcross);
        float dustMask = (1.0 - smoothstep(-0.02, 0.06 + 0.03 * wearNoise, edgeDist)) * (1.0 - max(isBridge, isTunnel));
        vec3 gravelDust = texture2D(uGravelDiff, vRoadWorldPos.xz * 0.19).rgb * vec3(0.85, 0.84, 0.82);
        diffuseColor.rgb = mix(diffuseColor.rgb, gravelDust, clamp(dustMask * 0.90, 0.0, 1.0));`
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        // Tire tracks catch restrained grazing golden-hour sheen
        roughnessFactor = mix(roughnessFactor, clamp(roughnessFactor * 0.66, 0.48, 0.72), tireTrack);
        // Subtle damp tarmac roughness (0.38..0.48 — realistic sheen without white mirror glare)
        float wetRough = 0.38 + 0.10 * puddleDetail;
        roughnessFactor = mix(roughnessFactor, wetRough, dampMask * (1.0 - clamp(dustMask, 0.0, 1.0)));
        // Painted markings slightly smoother than raw aggregate
        roughnessFactor = mix(roughnessFactor, 0.50, clamp(yellowMask + whiteMask, 0.0, 1.0) * 0.45);
        // Dusty gravel edges remain matte
        roughnessFactor = mix(roughnessFactor, 0.92, clamp(dustMask, 0.0, 1.0));`
      );
  };

  return mat;
}

function createWBeamGeometry(): THREE.BufferGeometry {
  const len = 4.05;
  const pts: [number, number][] = [
    [-0.03, -0.155],
    [0.035, -0.095],
    [-0.025, -0.035],
    [-0.025, 0.035],
    [0.035, 0.095],
    [-0.03, 0.155],
  ];

  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];

  const halfL = len * 0.5;
  const segCount = pts.length - 1;

  for (let i = 0; i < pts.length; i++) {
    const [x, y] = pts[i];
    const prev = pts[Math.max(0, i - 1)];
    const next = pts[Math.min(pts.length - 1, i + 1)];
    const dy = next[1] - prev[1];
    const dx = next[0] - prev[0];
    const nl = Math.hypot(dy, dx) || 1;
    const nx = dy / nl;
    const ny = -dx / nl;

    positions.push(x, y, -halfL, x, y, halfL);
    normals.push(nx, ny, 0, nx, ny, 0);
  }

  for (let i = 0; i < segCount; i++) {
    const a = i * 2;
    const b = a + 1;
    const c = a + 2;
    const d = a + 3;
    indices.push(a, c, b, b, c, d);
  }

  const backOffset = pts.length * 2;
  for (let i = 0; i < pts.length; i++) {
    const [x, y] = pts[i];
    const prev = pts[Math.max(0, i - 1)];
    const next = pts[Math.min(pts.length - 1, i + 1)];
    const dy = next[1] - prev[1];
    const dx = next[0] - prev[0];
    const nl = Math.hypot(dy, dx) || 1;
    const nx = -dy / nl;
    const ny = dx / nl;

    positions.push(x - 0.015, y, -halfL, x - 0.015, y, halfL);
    normals.push(nx, ny, 0, nx, ny, 0);
  }

  for (let i = 0; i < segCount; i++) {
    const a = backOffset + i * 2;
    const b = a + 1;
    const c = a + 2;
    const d = a + 3;
    indices.push(a, b, c, b, d, c);
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geom.setIndex(indices);
  return geom;
}

/**
 * Build the continuous road ribbon, physics road mesh, weathered steel guardrails,
 * instanced reflective chevron curve signs, bridge/tunnel warning signs, and GuardrailColliderDesc[].
 */
export function buildRoadMesh(
  roadSpline: RoadSpline,
  heightmap: HeightmapData,
  textures: RoadTextures
): RoadBuildResult {
  const group = new THREE.Group();
  group.name = 'MountainRoadGroup';

  const cols = TOTAL_CROSS_SEGMENTS + 1; // 11
  const rows = LENGTH_SEGMENTS + 1; // 1025
  const vertCount = rows * cols;

  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);
  const uv2s = new Float32Array(vertCount * 2);
  const roadCoords = new Float32Array(vertCount * 4);

  const physCols = DRIVABLE_CROSS_SEGMENTS + 1; // 9
  const physVertCount = LENGTH_SEGMENTS * physCols;
  const physicsVertices = new Float32Array(physVertCount * 3);
  const physIdxList: number[] = [];

  for (let r = 0; r < rows; r++) {
    const t = (r % LENGTH_SEGMENTS) / LENGTH_SEGMENTS;
    const s = roadSpline.getSampleAtT(t);
    const arcLen = r === LENGTH_SEGMENTS ? roadSpline.totalLength : s.arcLength;
    const onStructure = s.isBridge || s.isTunnel;
    const skirtExtra = onStructure ? 0.2 : SKIRT_EXTRA_WIDTH;
    const skirtDrop = onStructure ? -0.02 : SKIRT_DROP_Y;

    for (let c = 0; c < cols; c++) {
      let uAcross: number;
      let lateral: number;
      let dropY = 0;

      if (c === 0) {
        uAcross = -skirtExtra / (ROAD_HALF_WIDTH * 2);
        lateral = -ROAD_HALF_WIDTH - skirtExtra;
        dropY = skirtDrop;
      } else if (c === cols - 1) {
        uAcross = 1 + skirtExtra / (ROAD_HALF_WIDTH * 2);
        lateral = ROAD_HALF_WIDTH + skirtExtra;
        dropY = skirtDrop;
      } else {
        uAcross = (c - 1) / DRIVABLE_CROSS_SEGMENTS;
        lateral = -ROAD_HALF_WIDTH + uAcross * (ROAD_HALF_WIDTH * 2);
      }

      const px = s.position.x + s.right.x * lateral;
      const py = s.position.y + s.right.y * lateral + ROAD_ELEVATION_OFFSET + dropY;
      const pz = s.position.z + s.right.z * lateral;

      const vIdx = r * cols + c;
      positions[vIdx * 3] = px;
      positions[vIdx * 3 + 1] = py;
      positions[vIdx * 3 + 2] = pz;

      normals[vIdx * 3] = s.normal.x;
      normals[vIdx * 3 + 1] = s.normal.y;
      normals[vIdx * 3 + 2] = s.normal.z;

      uvs[vIdx * 2] = uAcross * 3.5;
      uvs[vIdx * 2 + 1] = arcLen / 3.0;
      uv2s[vIdx * 2] = uvs[vIdx * 2];
      uv2s[vIdx * 2 + 1] = uvs[vIdx * 2 + 1];

      roadCoords[vIdx * 4] = uAcross;
      roadCoords[vIdx * 4 + 1] = arcLen;
      roadCoords[vIdx * 4 + 2] = s.isBridge ? 1.0 : 0.0;
      roadCoords[vIdx * 4 + 3] = s.isTunnel ? 1.0 : 0.0;

      if (r < LENGTH_SEGMENTS && c >= 1 && c <= cols - 2) {
        const pc = c - 1;
        const pIdx = r * physCols + pc;
        physicsVertices[pIdx * 3] = px;
        physicsVertices[pIdx * 3 + 1] = py;
        physicsVertices[pIdx * 3 + 2] = pz;
      }
    }
  }

  const visIndices: number[] = [];
  for (let r = 0; r < LENGTH_SEGMENTS; r++) {
    for (let c = 0; c < TOTAL_CROSS_SEGMENTS; c++) {
      const a = r * cols + c;
      const b = a + 1;
      const d = (r + 1) * cols + c;
      const e = d + 1;
      visIndices.push(a, b, d, b, e, d);
    }
  }

  for (let r = 0; r < LENGTH_SEGMENTS; r++) {
    const rNext = (r + 1) % LENGTH_SEGMENTS;
    for (let pc = 0; pc < DRIVABLE_CROSS_SEGMENTS; pc++) {
      const a = r * physCols + pc;
      const b = a + 1;
      const d = rNext * physCols + pc;
      const e = d + 1;
      physIdxList.push(a, b, d, b, e, d);
    }
  }

  const roadGeom = new THREE.BufferGeometry();
  roadGeom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  roadGeom.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  roadGeom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  roadGeom.setAttribute('uv1', new THREE.BufferAttribute(uv2s, 2));
  roadGeom.setAttribute('aRoadCoord', new THREE.BufferAttribute(roadCoords, 4));
  roadGeom.setIndex(visIndices);

  const asphaltMat = createAsphaltMaterial(textures);
  const roadMesh = new THREE.Mesh(roadGeom, asphaltMat);
  roadMesh.name = 'MountainAsphaltRoad';
  roadMesh.receiveShadow = true;
  roadMesh.castShadow = false;
  roadMesh.userData.noCastShadow = true;
  group.add(roadMesh);

  // --- Instanced Guardrails, Delineators & Reflective Signage ---
  const stepMeters = 4.0;
  const numSteps = Math.floor(roadSpline.totalLength / stepMeters);
  const guardrailOffset = ROAD_HALF_WIDTH + 0.55; // 6.05m from centerline

  const railTransforms: THREE.Matrix4[] = [];
  const railColors: THREE.Color[] = [];
  const postTransforms: THREE.Matrix4[] = [];
  const reflectorTransforms: THREE.Matrix4[] = [];
  const reflectorTipTransforms: THREE.Matrix4[] = [];
  const chevronPlateTransforms: THREE.Matrix4[] = [];
  const chevronPostTransforms: THREE.Matrix4[] = [];
  const guardrailColliders: GuardrailColliderDesc[] = [];

  const dummy = new THREE.Object3D();
  const rotMat = new THREE.Matrix4();
  const basisX = new THREE.Vector3();
  const basisY = new THREE.Vector3();
  const basisZ = new THREE.Vector3();

  for (const sideSign of [-1, 1] as const) {
    // sideSign: -1 = Left edge (-right), +1 = Right edge (+right)
    const needed = new Uint8Array(numSteps);

    for (let i = 0; i < numSteps; i++) {
      const t = i / numSteps;
      const s = roadSpline.getSampleAtT(t);

      // Bridge has parapets, Tunnel has concrete walls
      if (s.isBridge || s.isTunnel) continue;
      // Leave scenic viewpoint pull-off open on lake side (-1)
      if (sideSign < 0 && Math.abs(wrapDeltaT(t, VIEWPOINT_T)) < 0.0085) continue;
      // Leave Start/Finish gantry column clearance
      if (Math.abs(wrapDeltaT(t, START_FINISH_T)) < 0.003) continue;

      const edgeY = s.position.y + s.right.y * (sideSign * ROAD_HALF_WIDTH);
      const probeX1 = s.position.x + s.right.x * (sideSign * 10.5);
      const probeZ1 = s.position.z + s.right.z * (sideSign * 10.5);
      const probeX2 = s.position.x + s.right.x * (sideSign * 16.5);
      const probeZ2 = s.position.z + s.right.z * (sideSign * 16.5);

      const drop1 = edgeY - heightmap.getHeightAt(probeX1, probeZ1);
      const drop2 = edgeY - heightmap.getHeightAt(probeX2, probeZ2);

      const isOuterCurve =
        (sideSign > 0 && s.curvature > 0.008) || (sideSign < 0 && s.curvature < -0.008);

      if (drop1 > 1.35 || drop2 > 2.8 || (isOuterCurve && drop1 > 0.35)) {
        needed[i] = 1;
      }
    }

    const closed = new Uint8Array(needed);
    for (let i = 0; i < numSteps; i++) {
      const t = i / numSteps;
      const s = roadSpline.getSampleAtT(t);
      if (s.isBridge || s.isTunnel) continue;
      const p = needed[(i - 1 + numSteps) % numSteps];
      const n = needed[(i + 1) % numSteps];
      if (p && n) closed[i] = 1;
    }
    const finalMask = new Uint8Array(closed);
    for (let i = 0; i < numSteps; i++) {
      if (!closed[i]) continue;
      const sum =
        closed[(i - 1 + numSteps) % numSteps] + closed[i] + closed[(i + 1) % numSteps];
      if (sum < 2) finalMask[i] = 0;
    }

    for (let i = 0; i < numSteps; i++) {
      const tMid = (i + 0.5) / numSteps;
      const sMid = roadSpline.getSampleAtT(tMid);

      if (sMid.isBridge || sMid.isTunnel) continue;

      // Reflective Chevron Curve Signs along sharp outer curves (outside drivable shoulder!)
      const isSharpOuter =
        (sideSign > 0 && sMid.curvature > 0.0115) ||
        (sideSign < 0 && sMid.curvature < -0.0115);

      if (isSharpOuter && i % 4 === 0) {
        const lat = sideSign * (ROAD_HALF_WIDTH + 1.65);
        const sx = sMid.position.x + sMid.right.x * lat;
        const sz = sMid.position.z + sMid.right.z * lat;
        const sy = Math.max(sMid.position.y - 0.15, heightmap.getHeightAt(sx, sz));
        // Angle sign toward oncoming traffic (-tangent) and slightly inward toward lane
        const signYaw =
          Math.atan2(-sMid.tangent.x, -sMid.tangent.z) + (sideSign > 0 ? 0.28 : -0.28);

        dummy.position.set(sx, sy + 0.8, sz);
        dummy.rotation.set(0, signYaw, 0);
        dummy.scale.set(1, 1.6, 1);
        dummy.updateMatrix();
        chevronPostTransforms.push(dummy.matrix.clone());

        dummy.position.set(sx, sy + 1.48, sz);
        // Flip chevron horizontally depending on left/right curve direction
        dummy.rotation.set(0, signYaw, sMid.curvature > 0 ? Math.PI : 0);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        chevronPlateTransforms.push(dummy.matrix.clone());
      } else if (i % 5 === 0 && Math.abs(sMid.curvature) > 0.006 && !finalMask[i]) {
        const px = sMid.position.x + sMid.right.x * (sideSign * (ROAD_HALF_WIDTH + 0.82));
        const pz = sMid.position.z + sMid.right.z * (sideSign * (ROAD_HALF_WIDTH + 0.82));
        const py = heightmap.getHeightAt(px, pz);

        dummy.position.set(px, py + 0.42, pz);
        dummy.rotation.set(0, Math.atan2(sMid.tangent.x, sMid.tangent.z), 0);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        reflectorTransforms.push(dummy.matrix.clone());

        dummy.position.set(px, py + 0.76, pz);
        dummy.updateMatrix();
        reflectorTipTransforms.push(dummy.matrix.clone());
      }

      if (!finalMask[i]) continue;

      const t0 = i / numSteps;
      const t1 = ((i + 1) % numSteps) / numSteps;
      const s0 = roadSpline.getSampleAtT(t0);
      const s1 = roadSpline.getSampleAtT(t1);

      const p0 = new THREE.Vector3(
        s0.position.x + s0.right.x * (sideSign * guardrailOffset),
        s0.position.y + s0.right.y * (sideSign * guardrailOffset) + 0.58,
        s0.position.z + s0.right.z * (sideSign * guardrailOffset)
      );
      const p1 = new THREE.Vector3(
        s1.position.x + s1.right.x * (sideSign * guardrailOffset),
        s1.position.y + s1.right.y * (sideSign * guardrailOffset) + 0.58,
        s1.position.z + s1.right.z * (sideSign * guardrailOffset)
      );

      const segDir = new THREE.Vector3().subVectors(p1, p0);
      const segLen = segDir.length();
      segDir.normalize();

      const midPos = new THREE.Vector3().addVectors(p0, p1).multiplyScalar(0.5);

      basisZ.copy(segDir);
      const inwardX = sMid.right.clone().multiplyScalar(-sideSign);
      basisY.crossVectors(basisZ, inwardX).normalize();
      if (basisY.y < 0) basisY.negate();
      basisX.crossVectors(basisY, basisZ).normalize();

      rotMat.makeBasis(basisX, basisY, basisZ);
      const scaleMat = new THREE.Matrix4().makeScale(1, 1, segLen / 4.0);
      const finalRailMat = new THREE.Matrix4().makeTranslation(midPos.x, midPos.y, midPos.z);
      finalRailMat.multiply(rotMat).multiply(scaleMat);

      railTransforms.push(finalRailMat);
      const shade = 0.86 + ((i * 73 + (sideSign > 0 ? 19 : 7)) % 23) * 0.008;
      railColors.push(new THREE.Color(shade, shade * 0.99, shade * 0.97));

      const postGroundY = Math.min(p0.y - 0.55, heightmap.getHeightAt(p0.x, p0.z));
      const postHeight = p0.y + 0.14 - postGroundY + 0.35;
      dummy.position.set(p0.x, postGroundY + postHeight * 0.5 - 0.25, p0.z);
      dummy.rotation.set(0, Math.atan2(s0.tangent.x, s0.tangent.z), 0);
      dummy.scale.set(1, postHeight, 1);
      dummy.updateMatrix();
      postTransforms.push(dummy.matrix.clone());

      guardrailColliders.push({
        position: { x: midPos.x, y: midPos.y - 0.08, z: midPos.z },
        rotationY: Math.atan2(segDir.x, segDir.z),
        halfExtents: { x: 0.18, y: 0.65, z: segLen * 0.52 },
      });
    }
  }

  // Bridge & Tunnel Warning Signs (~38m ahead of approaches)
  const signLeadT = 38.0 / roadSpline.totalLength;
  const warningPlacements: Array<{ t: number; side: 1 | -1; faceForward: boolean; kind: 'bridge' | 'tunnel' }> = [
    { t: BRIDGE_T_START - signLeadT, side: 1, faceForward: false, kind: 'bridge' },
    { t: BRIDGE_T_END + signLeadT, side: -1, faceForward: true, kind: 'bridge' },
    { t: TUNNEL_T_START - signLeadT, side: 1, faceForward: false, kind: 'tunnel' },
    { t: TUNNEL_T_END + signLeadT, side: -1, faceForward: true, kind: 'tunnel' },
  ];

  const steelMat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(0x9ea4aa),
    metalness: 0.72,
    roughness: 0.45,
    envMapIntensity: 0.9,
  });

  const postMat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(0x6e7378),
    metalness: 0.65,
    roughness: 0.58,
    envMapIntensity: 0.75,
  });

  const reflectorPostMat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(0xd2cfc7),
    metalness: 0.1,
    roughness: 0.55,
  });

  const reflectorTipMat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(0xd85c18),
    emissive: new THREE.Color(0x3a1404),
    metalness: 0.2,
    roughness: 0.25,
  });

  const chevronMat = new THREE.MeshStandardMaterial({
    map: createChevronSignTexture(),
    emissive: new THREE.Color(0x221904),
    roughness: 0.28,
    metalness: 0.15,
    envMapIntensity: 0.85,
  });

  const bridgeWarnMat = new THREE.MeshStandardMaterial({
    map: createWarningSignTexture('bridge'),
    emissive: new THREE.Color(0x221904),
    roughness: 0.28,
    metalness: 0.15,
    envMapIntensity: 0.85,
  });

  const tunnelWarnMat = new THREE.MeshStandardMaterial({
    map: createWarningSignTexture('tunnel'),
    emissive: new THREE.Color(0x221904),
    roughness: 0.28,
    metalness: 0.15,
    envMapIntensity: 0.85,
  });

  const materials: THREE.Material[] = [
    asphaltMat,
    steelMat,
    postMat,
    reflectorPostMat,
    reflectorTipMat,
    chevronMat,
    bridgeWarnMat,
    tunnelWarnMat,
  ];

  if (railTransforms.length > 0) {
    const beamGeom = createWBeamGeometry();
    const railInst = new THREE.InstancedMesh(beamGeom, steelMat, railTransforms.length);
    railInst.name = 'GuardrailBeams';
    railInst.castShadow = true;
    railInst.receiveShadow = true;
    for (let i = 0; i < railTransforms.length; i++) {
      railInst.setMatrixAt(i, railTransforms[i]);
      railInst.setColorAt(i, railColors[i]);
    }
    railInst.instanceMatrix.needsUpdate = true;
    if (railInst.instanceColor) railInst.instanceColor.needsUpdate = true;
    group.add(railInst);
  }

  if (postTransforms.length > 0) {
    const postGeom = new THREE.BoxGeometry(0.11, 1.0, 0.11);
    const postInst = new THREE.InstancedMesh(postGeom, postMat, postTransforms.length);
    postInst.name = 'GuardrailPosts';
    postInst.castShadow = true;
    postInst.receiveShadow = true;
    for (let i = 0; i < postTransforms.length; i++) {
      postInst.setMatrixAt(i, postTransforms[i]);
    }
    postInst.instanceMatrix.needsUpdate = true;
    group.add(postInst);
  }

  if (reflectorTransforms.length > 0) {
    const delGeom = new THREE.BoxGeometry(0.08, 0.9, 0.04);
    const delInst = new THREE.InstancedMesh(delGeom, reflectorPostMat, reflectorTransforms.length);
    delInst.name = 'RoadsideDelineators';
    delInst.castShadow = true;
    delInst.receiveShadow = true;
    for (let i = 0; i < reflectorTransforms.length; i++) {
      delInst.setMatrixAt(i, reflectorTransforms[i]);
    }
    delInst.instanceMatrix.needsUpdate = true;
    group.add(delInst);

    const tipGeom = new THREE.BoxGeometry(0.084, 0.12, 0.046);
    const tipInst = new THREE.InstancedMesh(tipGeom, reflectorTipMat, reflectorTipTransforms.length);
    tipInst.name = 'RoadsideReflectorTips';
    for (let i = 0; i < reflectorTipTransforms.length; i++) {
      tipInst.setMatrixAt(i, reflectorTipTransforms[i]);
    }
    tipInst.instanceMatrix.needsUpdate = true;
    group.add(tipInst);
  }

  if (chevronPlateTransforms.length > 0) {
    const signPostGeom = new THREE.CylinderGeometry(0.04, 0.04, 1.0, 8);
    const signPostInst = new THREE.InstancedMesh(
      signPostGeom,
      postMat,
      chevronPostTransforms.length
    );
    signPostInst.name = 'ChevronSignPosts';
    signPostInst.castShadow = true;
    for (let i = 0; i < chevronPostTransforms.length; i++) {
      signPostInst.setMatrixAt(i, chevronPostTransforms[i]);
    }
    signPostInst.instanceMatrix.needsUpdate = true;
    group.add(signPostInst);

    const chevGeom = new THREE.BoxGeometry(0.62, 0.78, 0.04);
    const chevInst = new THREE.InstancedMesh(
      chevGeom,
      chevronMat,
      chevronPlateTransforms.length
    );
    chevInst.name = 'ReflectiveChevronSigns';
    chevInst.castShadow = true;
    for (let i = 0; i < chevronPlateTransforms.length; i++) {
      chevInst.setMatrixAt(i, chevronPlateTransforms[i]);
    }
    chevInst.instanceMatrix.needsUpdate = true;
    group.add(chevInst);
  }

  // Place Diamond Bridge/Tunnel Warning Signs
  const warnPostGeom = new THREE.CylinderGeometry(0.045, 0.045, 2.2, 8);
  const warnPlateGeom = new THREE.BoxGeometry(0.82, 0.82, 0.04);
  for (const wp of warningPlacements) {
    const s = roadSpline.getSampleAtT(wp.t);
    const lat = wp.side * (ROAD_HALF_WIDTH + 1.75);
    const wx = s.position.x + s.right.x * lat;
    const wz = s.position.z + s.right.z * lat;
    const wy = Math.max(s.position.y - 0.1, heightmap.getHeightAt(wx, wz));
    const yaw =
      Math.atan2(s.tangent.x, s.tangent.z) + (wp.faceForward ? 0 : Math.PI);

    const wPost = new THREE.Mesh(warnPostGeom, postMat);
    wPost.position.set(wx, wy + 1.05, wz);
    wPost.castShadow = true;
    group.add(wPost);

    const wPlate = new THREE.Mesh(
      warnPlateGeom,
      wp.kind === 'bridge' ? bridgeWarnMat : tunnelWarnMat
    );
    wPlate.position.set(wx, wy + 2.05, wz);
    wPlate.rotation.set(0, yaw, Math.PI * 0.25); // diamond orientation
    wPlate.castShadow = true;
    group.add(wPlate);
  }

  return {
    group,
    materials,
    physicsVertices,
    physicsIndices: new Uint32Array(physIdxList),
    guardrailColliders,
  };
}
