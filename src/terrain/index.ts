import * as THREE from 'three';
import type { TerrainModule, TerrainPhysicsData } from '../types/game';
import { assetUrl } from '../utils/assetUrl';
import { createCloudLayer } from './Clouds';
import { buildHeightmap, HeightmapData, WORLD_HALF, WORLD_SIZE } from './Heightmap';
import { clamp, smoothstep } from './Noise';
import { buildRoadMesh } from './RoadMesh';
import {
  NearestRoadXZ,
  ROAD_HALF_WIDTH,
  RoadSpline,
  TUNNEL_T_END,
  TUNNEL_T_START,
} from './RoadSpline';
import { buildStructures } from './Structures';
import { createTerrainMaterial } from './TerrainShader';
import { buildVegetation } from './Vegetation';
import { createWater } from './Water';

// Exact same 320x320 grid resolution (3.125m spacing) used for BOTH visual mesh and Rapier physicsData
const TERRAIN_SEGMENTS = 320;

function loadTexture(
  loader: THREE.TextureLoader,
  url: string,
  anisotropy: number,
  isColor: boolean
): Promise<THREE.Texture> {
  return new Promise((resolve, reject) => {
    loader.load(
      url,
      (tex) => {
        tex.wrapS = THREE.RepeatWrapping;
        tex.wrapT = THREE.RepeatWrapping;
        tex.anisotropy = anisotropy;
        tex.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
        tex.minFilter = THREE.LinearMipmapLinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.generateMipmaps = true;
        tex.needsUpdate = true;
        resolve(tex);
      },
      undefined,
      (err) => reject(new Error(`Failed to load texture ${url}: ${String(err)}`))
    );
  });
}

/**
 * Build unified 256x256 terrain grid geometry shared identically by visual mesh and Rapier physics.
 * - Depresses vertices under normal open roadbed (-0.14m) so the exact road ribbon sits cleanly on top.
 * - Cleanly omits only the few portal-mouth doorway triangles where the heightmap transitions
 *   into the mountain ridge above the tunnel roof (sealed by stone portals & concrete barrel).
 */
function buildTerrainGridData(
  heightmap: HeightmapData,
  roadSpline: RoadSpline,
  segments: number
): {
  vertices: Float32Array;
  indices: Uint32Array;
  normals: Float32Array;
  uvs: Float32Array;
} {
  const vertsPerSide = segments + 1;
  const vertCount = vertsPerSide * vertsPerSide;
  const vertices = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);

  const step = WORLD_SIZE / segments;
  const tmpNorm = new THREE.Vector3();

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

  for (let row = 0; row < vertsPerSide; row++) {
    const z = -WORLD_HALF + row * step;
    for (let col = 0; col < vertsPerSide; col++) {
      const x = -WORLD_HALF + col * step;
      const idx = row * vertsPerSide + col;

      let y = heightmap.getHeightAt(x, z);
      const nearest = roadSpline.getNearestXZ(x, z, nearestScratch);

      if (nearest.dist < ROAD_HALF_WIDTH + 3.2 && !nearest.isBridge && (!nearest.isTunnel || y < nearest.roadY + 1.2)) {
        const depress = 1.0 - smoothstep(ROAD_HALF_WIDTH + 1.2, ROAD_HALF_WIDTH + 3.2, nearest.dist);
        y -= depress * 0.24;
      }

      vertices[idx * 3] = x;
      vertices[idx * 3 + 1] = y;
      vertices[idx * 3 + 2] = z;

      heightmap.getNormalAt(x, z, tmpNorm);
      normals[idx * 3] = tmpNorm.x;
      normals[idx * 3 + 1] = tmpNorm.y;
      normals[idx * 3 + 2] = tmpNorm.z;

      uvs[idx * 2] = col / segments;
      uvs[idx * 2 + 1] = row / segments;
    }
  }

  const portalMarginT = 6.5 / roadSpline.totalLength;
  const shouldOmitTunnelPortalTri = (i0: number, i1: number, i2: number): boolean => {
    const cx = (vertices[i0 * 3] + vertices[i1 * 3] + vertices[i2 * 3]) / 3;
    const cz = (vertices[i0 * 3 + 2] + vertices[i1 * 3 + 2] + vertices[i2 * 3 + 2]) / 3;

    const nearest = roadSpline.getNearestXZ(cx, cz, nearestScratch);
    if (Math.abs(nearest.signedLateral) > ROAD_HALF_WIDTH + 1.35) return false;

    const inPortalZone =
      nearest.t >= TUNNEL_T_START - portalMarginT && nearest.t <= TUNNEL_T_END + portalMarginT;
    if (!inPortalZone) return false;

    const y0 = vertices[i0 * 3 + 1];
    const y1 = vertices[i1 * 3 + 1];
    const y2 = vertices[i2 * 3 + 1];
    const minY = Math.min(y0, y1, y2);
    const maxY = Math.max(y0, y1, y2);

    // Keep mountain ridge triangles strictly above the tunnel arch (minY >= roadY + 6.65m).
    // Inside tunnel interior, omit any triangle dipping below roof; in portal transition, omit wall triangles rising > 1.2m.
    if (minY >= nearest.roadY + 6.65) return false;
    if (nearest.isTunnel) return true;
    return maxY > nearest.roadY + 1.2;
  };

  const indexList: number[] = [];
  for (let row = 0; row < segments; row++) {
    for (let col = 0; col < segments; col++) {
      const a = row * vertsPerSide + col;
      const b = a + 1;
      const c = (row + 1) * vertsPerSide + col;
      const d = c + 1;

      if (!shouldOmitTunnelPortalTri(a, c, b)) {
        indexList.push(a, c, b);
      }
      if (!shouldOmitTunnelPortalTri(b, c, d)) {
        indexList.push(b, c, d);
      }
    }
  }

  return {
    vertices,
    indices: new Uint32Array(indexList),
    normals,
    uvs,
  };
}

/**
 * Create the complete Terrain & Environment module:
 * - 1200m x 1200m alpine terrain heightmap + custom CSM-compatible PBR shader
 * - ~2.47 km closed-loop mountain pass (11m wide, max grade <= 8.1%, C2 banking <= 3.5 deg)
 * - Alpine Lake & River Gorge water plane with dual-scroll ripples & golden-hour Fresnel
 * - ~85m concrete/steel arch bridge, ~90m stone-portal tunnel with 3 warm PointLights,
 *   Start/Finish gantry, lakeside scenic viewpoint, and reflective chevron/warning signage
 * - ~2,100 instanced conifers, ~450 CC0 boulders, ~2,800 ferns & grass tufts
 * - Bit-exact 256x256 terrain + 1024x8 road + structure/guardrail colliders for Rapier
 */
export async function createTerrain(renderer: THREE.WebGLRenderer): Promise<TerrainModule> {
  const maxAniso = clamp(renderer.capabilities.getMaxAnisotropy(), 1, 8);
  const loader = new THREE.TextureLoader();

  const [
    asphaltDiff,
    asphaltNor,
    asphaltRough,
    asphaltAO,
    gravelDiff,
    gravelNor,
    gravelRough,
    rockDiff,
    rockNor,
    rockRough,
    grassDiff,
    grassNor,
    grassRough,
    barkDiff,
    barkNor,
    barkRough,
    concreteDiff,
    concreteNor,
    concreteRough,
    concreteAO,
    pineTwigRGBA,
    pineTwigNor,
    pineTwigRough,
    firTwigRGBA,
    firTwigNor,
    firTwigRough,
    fernRGBA,
    fernNor,
    fernRough,
    grassTuftRGBA,
    grassTuftNor,
    grassTuftRough,
  ] = await Promise.all([
    loadTexture(loader, assetUrl('assets/terrain/textures/asphalt/diffuse.jpg'), maxAniso, true),
    loadTexture(loader, assetUrl('assets/terrain/textures/asphalt/nor_gl.jpg'), maxAniso, false),
    loadTexture(loader, assetUrl('assets/terrain/textures/asphalt/rough.jpg'), maxAniso, false),
    loadTexture(loader, assetUrl('assets/terrain/textures/asphalt/ao.jpg'), maxAniso, false),
    loadTexture(loader, assetUrl('assets/terrain/textures/gravel/diffuse.jpg'), maxAniso, true),
    loadTexture(loader, assetUrl('assets/terrain/textures/gravel/nor_gl.jpg'), maxAniso, false),
    loadTexture(loader, assetUrl('assets/terrain/textures/gravel/rough.jpg'), maxAniso, false),
    loadTexture(loader, assetUrl('assets/terrain/textures/rock/diffuse.jpg'), maxAniso, true),
    loadTexture(loader, assetUrl('assets/terrain/textures/rock/nor_gl.jpg'), maxAniso, false),
    loadTexture(loader, assetUrl('assets/terrain/textures/rock/rough.jpg'), maxAniso, false),
    loadTexture(loader, assetUrl('assets/terrain/textures/grass/diffuse.jpg'), maxAniso, true),
    loadTexture(loader, assetUrl('assets/terrain/textures/grass/nor_gl.jpg'), maxAniso, false),
    loadTexture(loader, assetUrl('assets/terrain/textures/grass/rough.jpg'), maxAniso, false),
    loadTexture(loader, assetUrl('assets/terrain/textures/bark/diffuse.jpg'), maxAniso, true),
    loadTexture(loader, assetUrl('assets/terrain/textures/bark/nor_gl.jpg'), maxAniso, false),
    loadTexture(loader, assetUrl('assets/terrain/textures/bark/rough.jpg'), maxAniso, false),
    loadTexture(loader, assetUrl('assets/terrain/textures/concrete/diffuse.jpg'), maxAniso, true),
    loadTexture(loader, assetUrl('assets/terrain/textures/concrete/nor_gl.jpg'), maxAniso, false),
    loadTexture(loader, assetUrl('assets/terrain/textures/concrete/rough.jpg'), maxAniso, false),
    loadTexture(loader, assetUrl('assets/terrain/textures/concrete/ao.jpg'), maxAniso, false),
    loadTexture(loader, assetUrl('assets/terrain/textures/foliage/pine_twig/albedo_alpha.png'), maxAniso, true),
    loadTexture(loader, assetUrl('assets/terrain/textures/foliage/pine_twig/nor_gl.jpg'), maxAniso, false),
    loadTexture(loader, assetUrl('assets/terrain/textures/foliage/pine_twig/rough.jpg'), maxAniso, false),
    loadTexture(loader, assetUrl('assets/terrain/textures/foliage/fir_twig/albedo_alpha.png'), maxAniso, true),
    loadTexture(loader, assetUrl('assets/terrain/textures/foliage/fir_twig/nor_gl.jpg'), maxAniso, false),
    loadTexture(loader, assetUrl('assets/terrain/textures/foliage/fir_twig/rough.jpg'), maxAniso, false),
    loadTexture(loader, assetUrl('assets/terrain/textures/foliage/fern/albedo_alpha.png'), maxAniso, true),
    loadTexture(loader, assetUrl('assets/terrain/textures/foliage/fern/nor_gl.jpg'), maxAniso, false),
    loadTexture(loader, assetUrl('assets/terrain/textures/foliage/fern/rough.jpg'), maxAniso, false),
    loadTexture(loader, assetUrl('assets/terrain/textures/foliage/grass_tuft/albedo_alpha.png'), maxAniso, true),
    loadTexture(loader, assetUrl('assets/terrain/textures/foliage/grass_tuft/nor_gl.jpg'), maxAniso, false),
    loadTexture(loader, assetUrl('assets/terrain/textures/foliage/grass_tuft/rough.jpg'), maxAniso, false),
  ]);

  const roadSpline = new RoadSpline();
  const heightmap = buildHeightmap(roadSpline);

  const root = new THREE.Group();
  root.name = 'TerrainEnvironmentRoot';

  // 1. Unified 256x256 Terrain Mesh (shared bit-exact with Rapier physicsData)
  const terrainGrid = buildTerrainGridData(heightmap, roadSpline, TERRAIN_SEGMENTS);
  const terrainGeom = new THREE.BufferGeometry();
  terrainGeom.setAttribute('position', new THREE.BufferAttribute(terrainGrid.vertices, 3));
  terrainGeom.setAttribute('normal', new THREE.BufferAttribute(terrainGrid.normals, 3));
  terrainGeom.setAttribute('uv', new THREE.BufferAttribute(terrainGrid.uvs, 2));
  terrainGeom.setIndex(new THREE.BufferAttribute(terrainGrid.indices, 1));
  terrainGeom.computeBoundingSphere();

  const terrainMat = createTerrainMaterial({
    grassDiff,
    grassNor,
    grassRough,
    gravelDiff,
    gravelNor,
    gravelRough,
    rockDiff,
    rockNor,
    rockRough,
    roadMask: heightmap.roadMaskTexture,
  });

  const terrainMesh = new THREE.Mesh(terrainGeom, terrainMat);
  terrainMesh.name = 'AlpineTerrainMesh';
  terrainMesh.receiveShadow = true;
  terrainMesh.castShadow = false;
  terrainMesh.userData.noCastShadow = true;
  root.add(terrainMesh);

  // 2. Continuous Road Ribbon, Guardrails, Reflective Signage & Road Physics Ribbon
  const roadBuild = buildRoadMesh(roadSpline, heightmap, {
    asphaltDiff,
    asphaltNor,
    asphaltRough,
    asphaltAO,
    gravelDiff,
  });
  root.add(roadBuild.group);

  // 3. Bridge, Tunnel, Start/Finish Gantry & Lakeside Viewpoint
  const structures = buildStructures(roadSpline, heightmap, {
    concreteDiff,
    concreteNor,
    concreteRough,
    concreteAO,
    rockDiff,
    rockNor,
    rockRough,
    barkDiff,
    barkNor,
    barkRough,
  });
  root.add(structures.group);

  // 4. Alpine Lake & River Gorge Water
  const water = createWater(heightmap);
  root.add(water.mesh);

  // 5. Instanced Conifer Forest (~2,100), CC0 Boulders (~450), Ferns & Grass Tufts (~2,800)
  const vegBuild = await buildVegetation(heightmap, roadSpline, {
    barkDiff,
    barkNor,
    barkRough,
    pineTwigRGBA,
    pineTwigNor,
    pineTwigRough,
    firTwigRGBA,
    firTwigNor,
    firTwigRough,
    fernRGBA,
    fernNor,
    fernRough,
    grassTuftRGBA,
    grassTuftNor,
    grassTuftRough,
  });
  root.add(vegBuild.group);

  // 6. High-Altitude Golden-Hour Cloud Layer
  const clouds = createCloudLayer();
  root.add(clouds.group);

  // 7. Unified Bit-Exact Physics Trimesh (256x256 terrain + 1024x8 road ribbon + all wall/parapet/guardrail colliders)
  const tVerts = terrainGrid.vertices;
  const tInds = terrainGrid.indices;
  const rVerts = roadBuild.physicsVertices;
  const rInds = roadBuild.physicsIndices;

  const combinedVertices = new Float32Array(tVerts.length + rVerts.length);
  combinedVertices.set(tVerts, 0);
  combinedVertices.set(rVerts, tVerts.length);

  const combinedIndices = new Uint32Array(tInds.length + rInds.length);
  combinedIndices.set(tInds, 0);
  const roadVertexOffset = tVerts.length / 3;
  for (let i = 0; i < rInds.length; i++) {
    combinedIndices[tInds.length + i] = rInds[i] + roadVertexOffset;
  }

  const physicsData: TerrainPhysicsData = {
    vertices: combinedVertices,
    indices: combinedIndices,
    guardrailColliders: [...roadBuild.guardrailColliders, ...structures.colliders],
  };

  const materials: THREE.Material[] = [
    terrainMat,
    ...roadBuild.materials,
    ...structures.materials,
    water.material,
    ...vegBuild.materials,
  ];

  const minimapPath = roadSpline.getMinimapPath(256);

  const update = (elapsedTime: number, camera: THREE.Camera, sunDirection: THREE.Vector3) => {
    vegBuild.uniforms.uTime.value = elapsedTime;
    vegBuild.uniforms.uSunDirection.value.copy(sunDirection).normalize();
    water.update(elapsedTime, sunDirection);
    clouds.update(elapsedTime, camera, sunDirection);
  };

  return {
    root,
    physicsData,
    spawnPoint: roadSpline.spawnPoint,
    materials,
    roadLength: roadSpline.totalLength,
    roadHalfWidth: ROAD_HALF_WIDTH,
    getHeightAt: heightmap.getHeightAt,
    getSurfaceAt: heightmap.getSurfaceAt,
    getNearestRoadPoint: (pos: THREE.Vector3) => roadSpline.getNearestRoadPoint(pos),
    getRoadPointAtT: (t: number) => roadSpline.getPointAtT(t),
    getRoadSampleAtT: (t, out) => roadSpline.getSampleAtT(t, out),
    getMinimapPath: () => minimapPath,
    update,
  };
}
