import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { assetUrl } from '../utils/assetUrl';
import { type HeightmapData, WATER_LEVEL } from './Heightmap';
import { clamp, fbm2D, mulberry32 } from './Noise';
import {
  type NearestRoadXZ,
  ROAD_HALF_WIDTH,
  RoadSpline,
  TUNNEL_T_END,
  TUNNEL_T_START,
  VIEWPOINT_T,
} from './RoadSpline';

export interface VegetationTextures {
  barkDiff: THREE.Texture;
  barkNor: THREE.Texture;
  barkRough: THREE.Texture;
  pineTwigRGBA: THREE.Texture;
  pineTwigNor: THREE.Texture;
  pineTwigRough: THREE.Texture;
  firTwigRGBA: THREE.Texture;
  firTwigNor: THREE.Texture;
  firTwigRough: THREE.Texture;
  fernRGBA: THREE.Texture;
  fernNor: THREE.Texture;
  fernRough: THREE.Texture;
  grassTuftRGBA: THREE.Texture;
  grassTuftNor: THREE.Texture;
  grassTuftRough: THREE.Texture;
}

export interface FoliageUniforms {
  uTime: { value: number };
  uSunDirection: { value: THREE.Vector3 };
}

export interface VegetationBuildResult {
  group: THREE.Group;
  materials: THREE.Material[];
  uniforms: FoliageUniforms;
}

interface ConiferSpec {
  height: number;
  baseRadius: number;
  tiers: number;
  boughsPerTier: number;
  startFrac: number;
  crownSpread: number;
  droop: number;
  seedOffset: number;
}

/**
 * Build a multi-tier botanical conifer tree (separate trunk & needle-cluster BufferGeometries)
 * with arched 3D frond clusters and smoothed hemispherical canopy normals.
 */
function createConiferGeometries(spec: ConiferSpec): {
  trunkGeom: THREE.BufferGeometry;
  foliageGeom: THREE.BufferGeometry;
} {
  const rng = mulberry32(9001 + spec.seedOffset);

  // --- 1. Tapered organic bark trunk ---
  const tPos: number[] = [];
  const tNorm: number[] = [];
  const tUV: number[] = [];
  const tIdx: number[] = [];

  const radialSegs = 6;
  const heightSegs = 5;
  const leanX = (rng() - 0.5) * 0.25;
  const leanZ = (rng() - 0.5) * 0.25;

  for (let ySeg = 0; ySeg <= heightSegs; ySeg++) {
    const v = ySeg / heightSegs;
    const y = v * spec.height * 0.94 - 0.15; // sink base 15cm into ground
    const r = spec.baseRadius * (1.0 - v * 0.86);
    const cx = leanX * v * v;
    const cz = leanZ * v * v;

    for (let s = 0; s <= radialSegs; s++) {
      const u = s / radialSegs;
      const theta = u * Math.PI * 2;
      const cosT = Math.cos(theta);
      const sinT = Math.sin(theta);

      tPos.push(cx + cosT * r, y, cz + sinT * r);
      tNorm.push(cosT, 0.15, sinT);
      tUV.push(u * 1.5, v * 5.0);
    }
  }

  const ringStride = radialSegs + 1;
  for (let ySeg = 0; ySeg < heightSegs; ySeg++) {
    for (let s = 0; s < radialSegs; s++) {
      const a = ySeg * ringStride + s;
      const b = a + 1;
      const c = a + ringStride;
      const d = c + 1;
      tIdx.push(a, c, b, b, c, d);
    }
  }

  const trunkGeom = new THREE.BufferGeometry();
  trunkGeom.setAttribute('position', new THREE.Float32BufferAttribute(tPos, 3));
  trunkGeom.setAttribute('normal', new THREE.Float32BufferAttribute(tNorm, 3));
  trunkGeom.setAttribute('uv', new THREE.Float32BufferAttribute(tUV, 2));
  trunkGeom.setIndex(tIdx);
  trunkGeom.computeVertexNormals();

  // --- 2. Multi-tier botanical 3D branch clusters (NEVER cone primitives) ---
  const fPos: number[] = [];
  const fNorm: number[] = [];
  const fUV: number[] = [];
  const fIdx: number[] = [];

  const canopyBottomY = spec.height * spec.startFrac;
  const canopyTopY = spec.height * 1.02;
  const canopyMidY = (canopyBottomY + canopyTopY) * 0.5;
  const goldenAngle = 2.39996323;
  let boughCounter = 0;

  const pushBough = (
    originX: number,
    originY: number,
    originZ: number,
    yaw: number,
    length: number,
    width: number,
    pitch: number
  ) => {
    const cosY = Math.cos(yaw);
    const sinY = Math.sin(yaw);
    const dirX = cosY;
    const dirZ = sinY;
    const sideX = -sinY;
    const sideZ = cosY;

    // 3D arched V-folded frond: 3 lengthwise stations (0, 0.55, 1.0) x 3 crosswise vertices (left, ridge, right)
    // Plus a diagonal vertical fin so silhouette looks full from any elevation angle
    const baseVert = fPos.length / 3;

    const stations = [
      { t: 0.0, droop: 0.0, wScale: 0.35 },
      { t: 0.55, droop: -spec.droop * length * 0.45, wScale: 1.0 },
      { t: 1.0, droop: -spec.droop * length * 0.85 + 0.08, wScale: 0.55 },
    ];

    for (let si = 0; si < stations.length; si++) {
      const st = stations[si];
      const along = st.t * length;
      const py = originY + along * pitch + st.droop;
      const px = originX + dirX * along;
      const pz = originZ + dirZ * along;
      const hw = width * 0.5 * st.wScale;

      // Left edge (slightly angled down for organic bough arch)
      const pts: [number, number, number, number][] = [
        [px - sideX * hw, py - hw * 0.28, pz - sideZ * hw, 0.0],
        [px, py + hw * 0.14, pz, 0.5],
        [px + sideX * hw, py - hw * 0.28, pz + sideZ * hw, 1.0],
      ];

      for (const [vx, vy, vz, uCoord] of pts) {
        fPos.push(vx, vy, vz);
        fUV.push(uCoord, st.t);
        // Smoothed hemispherical volumetric canopy normal pointing outward & upward
        const hx = vx;
        const hy = (vy - canopyMidY) * 1.15 + 1.4;
        const hz = vz;
        const hl = Math.hypot(hx, hy, hz) || 1;
        fNorm.push(hx / hl, hy / hl, hz / hl);
      }
    }

    // Main arched bough triangles (2 segments x 2 wings = 4 quads = 8 tris)
    for (let si = 0; si < 2; si++) {
      const r0 = baseVert + si * 3;
      const r1 = r0 + 3;
      fIdx.push(r0, r0 + 1, r1, r0 + 1, r1 + 1, r1);
      fIdx.push(r0 + 1, r0 + 2, r1 + 1, r0 + 2, r1 + 2, r1 + 1);
    }

    // Cross-tilted vertical needle fin for dense 3D silhouette from side-on & ground-level
    const finBase = fPos.length / 3;
    const finH = width * 0.48;
    const finCoords: [number, number, number, number, number][] = [
      [originX, originY - finH * 0.35, originZ, 0.15, 0.0],
      [originX, originY + finH * 0.65, originZ, 0.85, 0.0],
      [
        originX + dirX * length * 0.92,
        originY + length * 0.92 * pitch - spec.droop * length * 0.65 - finH * 0.25,
        originZ + dirZ * length * 0.92,
        0.15,
        1.0,
      ],
      [
        originX + dirX * length * 0.92,
        originY + length * 0.92 * pitch - spec.droop * length * 0.65 + finH * 0.55,
        originZ + dirZ * length * 0.92,
        0.85,
        1.0,
      ],
    ];
    for (const [vx, vy, vz, uCoord, vCoord] of finCoords) {
      fPos.push(vx, vy, vz);
      fUV.push(uCoord, vCoord);
      const hx = vx;
      const hy = (vy - canopyMidY) * 1.15 + 1.4;
      const hz = vz;
      const hl = Math.hypot(hx, hy, hz) || 1;
      fNorm.push(hx / hl, hy / hl, hz / hl);
    }
    fIdx.push(finBase, finBase + 1, finBase + 2, finBase + 1, finBase + 3, finBase + 2);
  };

  for (let tier = 0; tier < spec.tiers; tier++) {
    const tierFrac = tier / Math.max(1, spec.tiers - 1); // 0 = lowest tier, 1 = top
    const tierY = THREE.MathUtils.lerp(canopyBottomY, spec.height * 0.95, tierFrac);
    const trunkFrac = clamp(tierY / spec.height, 0, 1);
    const ox = leanX * trunkFrac * trunkFrac;
    const oz = leanZ * trunkFrac * trunkFrac;

    // Taper bough length smoothly with natural irregular organic variation
    const envelope = Math.pow(1.0 - tierFrac * 0.82, 0.85);
    const boughsHere = Math.max(3, Math.round(spec.boughsPerTier * (0.55 + 0.55 * (1 - tierFrac))));

    for (let b = 0; b < boughsHere; b++) {
      const jitterYaw = (rng() - 0.5) * 0.38;
      const yaw = boughCounter * goldenAngle + (b / boughsHere) * Math.PI * 2 + jitterYaw;
      boughCounter++;

      const len = spec.crownSpread * envelope * (0.78 + rng() * 0.36);
      const width = len * (0.78 + rng() * 0.24);
      const pitch = THREE.MathUtils.lerp(-0.28, 0.32, tierFrac) + (rng() - 0.5) * 0.14;
      const yJit = (rng() - 0.5) * (spec.height / spec.tiers) * 0.35;

      pushBough(ox, tierY + yJit, oz, yaw, len, width, pitch);
    }
  }

  // Crown leader tuft at top
  for (let k = 0; k < 3; k++) {
    const yaw = k * ((Math.PI * 2) / 3) + rng() * 0.4;
    pushBough(leanX, spec.height * 0.92, leanZ, yaw, spec.crownSpread * 0.24, spec.crownSpread * 0.22, 0.65);
  }

  const foliageGeom = new THREE.BufferGeometry();
  foliageGeom.setAttribute('position', new THREE.Float32BufferAttribute(fPos, 3));
  foliageGeom.setAttribute('normal', new THREE.Float32BufferAttribute(fNorm, 3));
  foliageGeom.setAttribute('uv', new THREE.Float32BufferAttribute(fUV, 2));
  foliageGeom.setIndex(fIdx);

  return { trunkGeom, foliageGeom };
}

/**
 * Create a 3D multi-blade botanical ground tuft (for ferns or alpine grass tufts).
 */
function createGroundTuftGeometry(bladeCount: number, radius: number, height: number): THREE.BufferGeometry {
  const pos: number[] = [];
  const norm: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  const rng = mulberry32(4242 + bladeCount * 17);

  for (let i = 0; i < bladeCount; i++) {
    const yaw = (i / bladeCount) * Math.PI * 2 + (rng() - 0.5) * 0.45;
    const cosY = Math.cos(yaw);
    const sinY = Math.sin(yaw);
    const sideX = -sinY;
    const sideZ = cosY;

    const r = radius * (0.78 + rng() * 0.42);
    const h = height * (0.78 + rng() * 0.42);
    const halfW = r * 0.52;
    const baseV = pos.length / 3;

    // 3 height rings so each frond/grass clump arches outward organically
    const rings = [
      { t: 0.0, out: 0.08 * r, y: -0.03, w: halfW * 0.75 },
      { t: 0.55, out: 0.48 * r, y: h * 0.65, w: halfW },
      { t: 1.0, out: 1.0 * r, y: h * 0.88, w: halfW * 0.65 },
    ];

    for (const ring of rings) {
      const cx = cosY * ring.out;
      const cz = sinY * ring.out;
      pos.push(
        cx - sideX * ring.w, ring.y, cz - sideZ * ring.w,
        cx + sideX * ring.w, ring.y, cz + sideZ * ring.w
      );
      uv.push(0.0, ring.t, 1.0, ring.t);

      // Soft hemispherical upward normal
      const nx = cosY * 0.45;
      const ny = 0.85;
      const nz = sinY * 0.45;
      const nl = Math.hypot(nx, ny, nz) || 1;
      norm.push(nx / nl, ny / nl, nz / nl, nx / nl, ny / nl, nz / nl);
    }

    idx.push(
      baseV, baseV + 1, baseV + 2,
      baseV + 1, baseV + 3, baseV + 2,
      baseV + 2, baseV + 3, baseV + 4,
      baseV + 3, baseV + 5, baseV + 4
    );
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geom.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
  geom.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geom.setIndex(idx);
  return geom;
}

/**
 * Create CSM-compatible foliage material with subtle wind sway + backlit golden-hour translucency.
 */
function createFoliageMaterial(
  rgbaTex: THREE.Texture,
  norTex: THREE.Texture,
  roughTex: THREE.Texture,
  uniforms: FoliageUniforms,
  swayAmp: number,
  maxHeight: number,
  colorTint: number,
  translucency: number,
  cacheKey: string
): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({
    map: rgbaTex,
    normalMap: norTex,
    normalScale: new THREE.Vector2(0.70, 0.70),
    roughnessMap: roughTex,
    roughness: 0.78,
    metalness: 0.0,
    color: new THREE.Color(colorTint),
    alphaTest: 0.45,
    side: THREE.DoubleSide,
    envMapIntensity: 0.55,
  });

  mat.customProgramCacheKey = () => cacheKey;

  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = uniforms.uTime;
    shader.uniforms.uSunDirection = uniforms.uSunDirection;

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uTime;
        varying vec3 vFoliageWorldPos;`
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        float instSeed = 0.0;
        #ifdef USE_INSTANCING
          instSeed = dot(instanceMatrix[3].xz, vec2(0.17, 0.31));
        #endif
        float hFrac = clamp(position.y / ${maxHeight.toFixed(2)}, 0.0, 1.0);
        float swayWeight = hFrac * hFrac;
        float gust = sin(uTime * 1.45 + instSeed + position.y * 0.35)
                   + 0.45 * cos(uTime * 2.7 + instSeed * 1.9 + position.x);
        transformed.x += gust * swayWeight * ${swayAmp.toFixed(4)};
        transformed.z += cos(uTime * 1.25 + instSeed * 0.8) * swayWeight * ${(swayAmp * 0.65).toFixed(4)};`
      )
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
        vec4 fWPos = vec4(transformed, 1.0);
        #ifdef USE_INSTANCING
          fWPos = instanceMatrix * fWPos;
        #endif
        vFoliageWorldPos = (modelMatrix * fWPos).xyz;`
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform vec3 uSunDirection;
        varying vec3 vFoliageWorldPos;`
      )
      .replace(
        '#include <lights_fragment_end>',
        `#include <lights_fragment_end>
        // Backlit golden-hour subsurface translucency through needles & leaves
        vec3 fViewDir = normalize(cameraPosition - vFoliageWorldPos);
        float backSun = pow(clamp(dot(-fViewDir, normalize(uSunDirection)), 0.0, 1.0), 3.0);
        float rimUp = clamp(uSunDirection.y * 1.8 + 0.35, 0.0, 1.0);
        vec3 sssTint = diffuseColor.rgb * vec3(1.15, 1.05, 0.42);
        reflectedLight.directDiffuse += sssTint * (backSun * ${translucency.toFixed(3)} + 0.04) * rimUp;`
      );
  };

  return mat;
}

/**
 * Matching alphaTest + wind-sway depth material for dappled CSM conifer needle shadows.
 */
function createFoliageDepthMaterial(
  rgbaTex: THREE.Texture,
  uniforms: FoliageUniforms,
  swayAmp: number,
  maxHeight: number
): THREE.MeshDepthMaterial {
  const depthMat = new THREE.MeshDepthMaterial({
    depthPacking: THREE.RGBADepthPacking,
    map: rgbaTex,
    alphaTest: 0.45,
    side: THREE.DoubleSide,
  });

  depthMat.customProgramCacheKey = () => `foliage-depth-${swayAmp.toFixed(3)}`;

  depthMat.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = uniforms.uTime;
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uTime;`
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        float instSeed = 0.0;
        #ifdef USE_INSTANCING
          instSeed = dot(instanceMatrix[3].xz, vec2(0.17, 0.31));
        #endif
        float hFrac = clamp(position.y / ${maxHeight.toFixed(2)}, 0.0, 1.0);
        float swayWeight = hFrac * hFrac;
        float gust = sin(uTime * 1.45 + instSeed + position.y * 0.35)
                   + 0.45 * cos(uTime * 2.7 + instSeed * 1.9 + position.x);
        transformed.x += gust * swayWeight * ${swayAmp.toFixed(4)};
        transformed.z += cos(uTime * 1.25 + instSeed * 0.8) * swayWeight * ${(swayAmp * 0.65).toFixed(4)};`
      );
  };

  return depthMat;
}

/**
 * Load and normalize a downloaded CC0 Poly Haven boulder GLTF so horizontal radius ~1m
 * and base sits cleanly around y = -0.15m.
 */
async function loadNormalizedRockAsset(
  loader: GLTFLoader,
  url: string
): Promise<{ geometry: THREE.BufferGeometry; material: THREE.MeshStandardMaterial }> {
  const gltf = await loader.loadAsync(url);
  let foundMesh: THREE.Mesh | null = null;
  gltf.scene.traverse((obj) => {
    if (!foundMesh && (obj as THREE.Mesh).isMesh) {
      foundMesh = obj as THREE.Mesh;
    }
  });
  if (!foundMesh) {
    throw new Error(`No mesh found in rock GLTF: ${url}`);
  }
  const mesh = foundMesh as THREE.Mesh;
  const geom = mesh.geometry.clone();
  geom.computeBoundingBox();
  const bb = geom.boundingBox!;
  const cx = (bb.min.x + bb.max.x) * 0.5;
  const cz = (bb.min.z + bb.max.z) * 0.5;
  const minY = bb.min.y;
  const spanX = bb.max.x - bb.min.x;
  const spanZ = bb.max.z - bb.min.z;
  const normScale = 2.0 / Math.max(spanX, spanZ, 0.01);

  geom.translate(-cx, -minY, -cz);
  geom.scale(normScale, normScale, normScale);
  geom.translate(0, -0.18, 0);
  geom.computeBoundingBox();
  geom.computeBoundingSphere();

  const srcMat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
  const stdSrc = srcMat as THREE.MeshStandardMaterial;
  const mat = new THREE.MeshStandardMaterial({
    map: stdSrc.map || null,
    normalMap: stdSrc.normalMap || null,
    roughnessMap: stdSrc.roughnessMap || null,
    aoMap: stdSrc.roughnessMap || null,
    roughness: 0.88,
    metalness: 0.0,
    color: new THREE.Color(0xb8bcc2), // subtle cool mountain granite harmonization
    envMapIntensity: 0.55,
  });

  return { geometry: geom, material: mat };
}

/**
 * Build instanced conifer forest (~1,000 trees), instanced CC0 rocks (~350 boulders),
 * and instanced roadside ferns & alpine grass tufts (~2,200 instances).
 */
export async function buildVegetation(
  heightmap: HeightmapData,
  roadSpline: RoadSpline,
  textures: VegetationTextures
): Promise<VegetationBuildResult> {
  const group = new THREE.Group();
  group.name = 'VegetationAndRocks';

  const uniforms: FoliageUniforms = {
    uTime: { value: 0 },
    uSunDirection: { value: new THREE.Vector3(0.6, 0.25, 0.75).normalize() },
  };

  const materials: THREE.Material[] = [];

  // Bark material shared across conifer trunks
  const barkMat = new THREE.MeshStandardMaterial({
    map: textures.barkDiff,
    normalMap: textures.barkNor,
    normalScale: new THREE.Vector2(0.85, 0.85),
    roughnessMap: textures.barkRough,
    roughness: 0.92,
    metalness: 0.0,
    envMapIntensity: 0.4,
  });
  materials.push(barkMat);

  // 3 distinct conifer species
  const coniferSpecs: ConiferSpec[] = [
    // Species 0: Tall Mountain Pine
    { height: 12.5, baseRadius: 0.28, tiers: 10, boughsPerTier: 6, startFrac: 0.24, crownSpread: 3.3, droop: 0.24, seedOffset: 11 },
    // Species 1: Alpine Fir / Spruce
    { height: 11.2, baseRadius: 0.24, tiers: 12, boughsPerTier: 6, startFrac: 0.14, crownSpread: 2.8, droop: 0.34, seedOffset: 37 },
    // Species 2: Mid-story Young Fir
    { height: 7.4, baseRadius: 0.18, tiers: 8, boughsPerTier: 5, startFrac: 0.12, crownSpread: 2.1, droop: 0.28, seedOffset: 73 },
  ];

  const pineFoliageMat = createFoliageMaterial(
    textures.pineTwigRGBA,
    textures.pineTwigNor,
    textures.pineTwigRough,
    uniforms,
    0.16,
    12.5,
    0xc8d2be,
    0.78,
    'foliage-pine-v1'
  );
  const firFoliageMat = createFoliageMaterial(
    textures.firTwigRGBA,
    textures.firTwigNor,
    textures.firTwigRough,
    uniforms,
    0.15,
    11.5,
    0xc4d0ba,
    0.74,
    'foliage-fir-v1'
  );
  materials.push(pineFoliageMat, firFoliageMat);

  const pineDepthMat = createFoliageDepthMaterial(textures.pineTwigRGBA, uniforms, 0.16, 12.5);
  const firDepthMat = createFoliageDepthMaterial(textures.firTwigRGBA, uniforms, 0.15, 11.5);

  // --- Place ~2,100 conifer trees naturally outside road+shoulder, structures & water ---
  const rng = mulberry32(20261215);
  const treeMatrices: [THREE.Matrix4[], THREE.Matrix4[], THREE.Matrix4[]] = [[], [], []];
  const treeColors: [THREE.Color[], THREE.Color[], THREE.Color[]] = [[], [], []];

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

  const isInViewpointPad = (n: NearestRoadXZ): boolean => {
    let dt = Math.abs(n.t - VIEWPOINT_T);
    if (dt > 0.5) dt = 1.0 - dt;
    return dt * roadSpline.totalLength < 22.0 && n.signedLateral < -ROAD_HALF_WIDTH && n.signedLateral > -19.0;
  };

  const isNearTunnelPortal = (n: NearestRoadXZ): boolean => {
    const d1 = Math.abs(n.t - TUNNEL_T_START) * roadSpline.totalLength;
    const d2 = Math.abs(n.t - TUNNEL_T_END) * roadSpline.totalLength;
    return (d1 < 16.0 || d2 < 16.0) && n.dist < 18.0;
  };

  const dummy = new THREE.Object3D();
  const minTreeDistFromRoad = ROAD_HALF_WIDTH + 5.2; // frame the road dramatically while staying off asphalt/verge
  const targetTrees = 1850;
  let attempts = 0;

  while (
    treeMatrices[0].length + treeMatrices[1].length + treeMatrices[2].length < targetTrees &&
    attempts < 56000
  ) {
    attempts++;
    const x = (rng() * 2 - 1) * 475;
    const z = (rng() * 2 - 1) * 475;

    const roadDist = heightmap.getRoadDistanceAt(x, z);
    if (roadDist < minTreeDistFromRoad) continue;

    const y = heightmap.getHeightAt(x, z);
    if (y <= WATER_LEVEL + 0.85) continue; // never underwater or on wet shore edge
    if (y > 82) continue; // timberline above ~82m transitions to bare alpine rock

    const slope = heightmap.getSlopeAt(x, z);
    if (slope > 0.24) continue; // avoid steep cliff faces

    const nearest = roadSpline.getNearestXZ(x, z, nearestScratch);
    if (nearest.isBridge && nearest.dist < ROAD_HALF_WIDTH + 15.0) continue;
    if (nearest.isTunnel && nearest.dist < ROAD_HALF_WIDTH + 12.0) continue;
    if (isNearTunnelPortal(nearest) || isInViewpointPad(nearest)) continue;

    // Natural forest clustering using FBM density field
    const cluster = fbm2D(x * 0.011 + 5.2, z * 0.011 - 3.8, 3, 2.0, 0.5, 613);
    if (rng() > smoothClusterThreshold(cluster, roadDist)) continue;

    const spIdx = rng() < 0.36 ? 0 : rng() < 0.72 ? 1 : 2;
    const scale = 0.72 + rng() * 0.62;
    const tiltX = (rng() - 0.5) * 0.07;
    const tiltZ = (rng() - 0.5) * 0.07;

    dummy.position.set(x, y, z);
    dummy.rotation.set(tiltX, rng() * Math.PI * 2, tiltZ);
    dummy.scale.set(scale * (0.9 + rng() * 0.2), scale, scale * (0.9 + rng() * 0.2));
    dummy.updateMatrix();

    treeMatrices[spIdx].push(dummy.matrix.clone());

    const shade = 0.78 + rng() * 0.32;
    const warmShift = (rng() - 0.5) * 0.08;
    treeColors[spIdx].push(new THREE.Color(shade + warmShift, shade, shade - warmShift * 0.5));
  }

  coniferSpecs.forEach((spec, idx) => {
    const mats = treeMatrices[idx];
    if (mats.length === 0) return;

    const { trunkGeom, foliageGeom } = createConiferGeometries(spec);
    const foliageMat = idx === 0 ? pineFoliageMat : firFoliageMat;
    const depthMat = idx === 0 ? pineDepthMat : firDepthMat;

    const trunkInst = new THREE.InstancedMesh(trunkGeom, barkMat, mats.length);
    trunkInst.name = `ConiferTrunks_${idx}`;
    trunkInst.castShadow = idx !== 2;
    trunkInst.receiveShadow = true;
    if (idx === 2) trunkInst.userData.noCastShadow = true;

    const foliageInst = new THREE.InstancedMesh(foliageGeom, foliageMat, mats.length);
    foliageInst.name = `ConiferCanopy_${idx}`;
    foliageInst.castShadow = idx !== 2;
    foliageInst.receiveShadow = true;
    if (idx === 2) foliageInst.userData.noCastShadow = true;
    foliageInst.customDepthMaterial = depthMat;

    for (let i = 0; i < mats.length; i++) {
      trunkInst.setMatrixAt(i, mats[i]);
      foliageInst.setMatrixAt(i, mats[i]);
      foliageInst.setColorAt(i, treeColors[idx][i]);
    }
    trunkInst.instanceMatrix.needsUpdate = true;
    foliageInst.instanceMatrix.needsUpdate = true;
    if (foliageInst.instanceColor) foliageInst.instanceColor.needsUpdate = true;

    group.add(trunkInst, foliageInst);
  });

  // --- Load 3 CC0 Poly Haven Rock/Boulder GLTFs & place ~350 instances ---
  const gltfLoader = new GLTFLoader();
  const rockUrls = [
    assetUrl('assets/terrain/models/rock_07/rock_07_1k.gltf'),
    assetUrl('assets/terrain/models/rock_09/rock_09_1k.gltf'),
    assetUrl('assets/terrain/models/namaqualand_boulder_03/namaqualand_boulder_03_1k.gltf'),
  ];
  const rockAssets = await Promise.all(rockUrls.map((u) => loadNormalizedRockAsset(gltfLoader, u)));
  for (const ra of rockAssets) materials.push(ra.material);

  const rockMatrices: THREE.Matrix4[][] = [[], [], []];
  const rockColors: THREE.Color[][] = [[], [], []];
  const rockNorm = new THREE.Vector3();
  const rockUp = new THREE.Vector3(0, 1, 0);
  const tiltQuat = new THREE.Quaternion();
  const yawQuat = new THREE.Quaternion();

  const targetRocks = 380;
  let rockAttempts = 0;
  while (
    rockMatrices[0].length + rockMatrices[1].length + rockMatrices[2].length < targetRocks &&
    rockAttempts < 24000
  ) {
    rockAttempts++;
    const x = (rng() * 2 - 1) * 470;
    const z = (rng() * 2 - 1) * 470;

    const roadDist = heightmap.getRoadDistanceAt(x, z);
    if (roadDist < ROAD_HALF_WIDTH + 2.8) continue; // never on road or inside guardrail line

    const y = heightmap.getHeightAt(x, z);
    if (y < WATER_LEVEL - 0.35) continue; // allow shore boulders, never submerged deep in lake

    const nearest = roadSpline.getNearestXZ(x, z, nearestScratch);
    if (nearest.isBridge && nearest.dist < ROAD_HALF_WIDTH + 12.0) continue;
    if (nearest.isTunnel && nearest.dist < ROAD_HALF_WIDTH + 10.0) continue;
    if (isNearTunnelPortal(nearest) || isInViewpointPad(nearest)) continue;

    heightmap.getNormalAt(x, z, rockNorm);
    const slope = 1.0 - rockNorm.y;

    // Prefer road-cut embankments, lake/gorge shoreline, rocky slopes, and high scree
    const nearShore = y >= WATER_LEVEL - 0.35 && y <= WATER_LEVEL + 2.5;
    const nearRoadCut = roadDist < ROAD_HALF_WIDTH + 15.0 && slope > 0.06;
    const rockySlope = slope > 0.14 || y > 58;
    if (!nearShore && !nearRoadCut && !rockySlope && rng() > 0.14) continue;

    const rIdx = Math.floor(rng() * 3);
    const baseScale = nearRoadCut ? 0.65 + rng() * 1.45 : 0.9 + rng() * 2.75;

    tiltQuat.setFromUnitVectors(rockUp, rockNorm);
    yawQuat.setFromAxisAngle(rockUp, rng() * Math.PI * 2);

    dummy.position.set(x, y, z);
    dummy.quaternion.copy(tiltQuat).multiply(yawQuat);
    dummy.scale.set(
      baseScale * (0.85 + rng() * 0.45),
      baseScale * (0.65 + rng() * 0.55),
      baseScale * (0.85 + rng() * 0.45)
    );
    dummy.updateMatrix();

    rockMatrices[rIdx].push(dummy.matrix.clone());
    const tone = 0.78 + rng() * 0.34;
    rockColors[rIdx].push(new THREE.Color(tone * 0.98, tone, tone * 1.03));
  }

  rockAssets.forEach((asset, idx) => {
    const mats = rockMatrices[idx];
    if (mats.length === 0) return;
    const rockInst = new THREE.InstancedMesh(asset.geometry, asset.material, mats.length);
    rockInst.name = `MountainBoulders_${idx}`;
    rockInst.castShadow = true;
    rockInst.receiveShadow = true;
    for (let i = 0; i < mats.length; i++) {
      rockInst.setMatrixAt(i, mats[i]);
      rockInst.setColorAt(i, rockColors[idx][i]);
    }
    rockInst.instanceMatrix.needsUpdate = true;
    if (rockInst.instanceColor) rockInst.instanceColor.needsUpdate = true;
    group.add(rockInst);
  });

  // --- Roadside Shrubs, Ferns & Alpine Grass Tufts (~2,200 instances) ---
  const fernGeom = createGroundTuftGeometry(6, 0.85, 0.72);
  const grassGeom = createGroundTuftGeometry(5, 0.52, 0.48);

  const fernMat = createFoliageMaterial(
    textures.fernRGBA,
    textures.fernNor,
    textures.fernRough,
    uniforms,
    0.09,
    0.8,
    0xbcc9a8,
    0.75,
    'foliage-fern-v1'
  );
  const grassMat = createFoliageMaterial(
    textures.grassTuftRGBA,
    textures.grassTuftNor,
    textures.grassTuftRough,
    uniforms,
    0.08,
    0.55,
    0xdadcb4, // brighten dark scanned grass toward natural dry alpine meadow grass
    0.72,
    'foliage-grass-v1'
  );
  materials.push(fernMat, grassMat);

  const fernMats: THREE.Matrix4[] = [];
  const fernCols: THREE.Color[] = [];
  const grassMats: THREE.Matrix4[] = [];
  const grassCols: THREE.Color[] = [];

  const targetShrubs = 2400;
  let shrubAttempts = 0;
  while (fernMats.length + grassMats.length < targetShrubs && shrubAttempts < 42000) {
    shrubAttempts++;
    // Bias 64% of ground vegetation right along the road shoulders & embankments
    let x: number;
    let z: number;
    if (rng() < 0.64) {
      const sample = roadSpline.getSampleAtT(rng());
      if (sample.isBridge || sample.isTunnel) continue;
      const side = rng() < 0.5 ? -1 : 1;
      const latOffset = side * (ROAD_HALF_WIDTH + 1.45 + Math.pow(rng(), 1.4) * 14.0);
      x = sample.position.x + sample.right.x * latOffset;
      z = sample.position.z + sample.right.z * latOffset;
    } else {
      x = (rng() * 2 - 1) * 465;
      z = (rng() * 2 - 1) * 465;
    }

    const roadDist = heightmap.getRoadDistanceAt(x, z);
    if (roadDist < ROAD_HALF_WIDTH + 1.35) continue;

    const y = heightmap.getHeightAt(x, z);
    if (y <= WATER_LEVEL + 0.45) continue; // never inside lake or river
    if (y > 76) continue;

    const slope = heightmap.getSlopeAt(x, z);
    if (slope > 0.25) continue;

    const nearest = roadSpline.getNearestXZ(x, z, nearestScratch);
    if (nearest.isBridge && nearest.dist < ROAD_HALF_WIDTH + 13.0) continue;
    if (nearest.isTunnel && nearest.dist < ROAD_HALF_WIDTH + 10.0) continue;
    if (isNearTunnelPortal(nearest) || isInViewpointPad(nearest)) continue;

    heightmap.getNormalAt(x, z, rockNorm);
    tiltQuat.setFromUnitVectors(rockUp, rockNorm);
    yawQuat.setFromAxisAngle(rockUp, rng() * Math.PI * 2);

    const isFern = fernMats.length < 1000 && (roadDist > ROAD_HALF_WIDTH + 3.2 || rng() < 0.35);
    const sc = isFern ? 0.72 + rng() * 0.75 : 0.78 + rng() * 0.85;

    dummy.position.set(x, y - 0.03, z);
    dummy.quaternion.copy(tiltQuat).multiply(yawQuat);
    dummy.scale.set(sc, sc * (0.85 + rng() * 0.35), sc);
    dummy.updateMatrix();

    if (isFern) {
      fernMats.push(dummy.matrix.clone());
      const v = 0.8 + rng() * 0.28;
      fernCols.push(new THREE.Color(v * 0.96, v, v * 0.9));
    } else {
      grassMats.push(dummy.matrix.clone());
      const v = 0.85 + rng() * 0.32;
      const dry = rng() * 0.14;
      grassCols.push(new THREE.Color(v + dry, v + dry * 0.5, v * 0.85));
    }
  }

  if (fernMats.length > 0) {
    const fernInst = new THREE.InstancedMesh(fernGeom, fernMat, fernMats.length);
    fernInst.name = 'ForestFerns';
    fernInst.receiveShadow = true;
    fernInst.castShadow = false;
    fernInst.userData.noCastShadow = true;
    for (let i = 0; i < fernMats.length; i++) {
      fernInst.setMatrixAt(i, fernMats[i]);
      fernInst.setColorAt(i, fernCols[i]);
    }
    fernInst.instanceMatrix.needsUpdate = true;
    if (fernInst.instanceColor) fernInst.instanceColor.needsUpdate = true;
    group.add(fernInst);
  }

  if (grassMats.length > 0) {
    const grassInst = new THREE.InstancedMesh(grassGeom, grassMat, grassMats.length);
    grassInst.name = 'AlpineGrassTufts';
    grassInst.receiveShadow = true;
    grassInst.castShadow = false;
    grassInst.userData.noCastShadow = true;
    for (let i = 0; i < grassMats.length; i++) {
      grassInst.setMatrixAt(i, grassMats[i]);
      grassInst.setColorAt(i, grassCols[i]);
    }
    grassInst.instanceMatrix.needsUpdate = true;
    if (grassInst.instanceColor) grassInst.instanceColor.needsUpdate = true;
    group.add(grassInst);
  }

  return { group, materials, uniforms };
}

function smoothClusterThreshold(cluster: number, roadDist: number): number {
  // Dense pine forest framing the road corridor and outer hills
  const corridorBias = roadDist < 22 ? 0.78 : 0.94;
  return cluster * corridorBias + 0.16;
}
