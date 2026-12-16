import * as THREE from 'three';
import type { GuardrailColliderDesc, RoadSampleInfo } from '../types/game';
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

export interface StructureTextures {
  concreteDiff: THREE.Texture;
  concreteNor: THREE.Texture;
  concreteRough: THREE.Texture;
  concreteAO: THREE.Texture;
  rockDiff: THREE.Texture;
  rockNor: THREE.Texture;
  rockRough: THREE.Texture;
  barkDiff: THREE.Texture;
  barkNor: THREE.Texture;
  barkRough: THREE.Texture;
}

export interface StructuresBuildResult {
  group: THREE.Group;
  materials: THREE.Material[];
  colliders: GuardrailColliderDesc[];
}

function createGantryBannerTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 192;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#1f2329';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // Subtle brushed horizontal metallic band
  ctx.fillStyle = '#2b313a';
  ctx.fillRect(0, 14, canvas.width, canvas.height - 28);

  // Warm gold-amber accent stripes
  ctx.fillStyle = '#b97b2c';
  ctx.fillRect(0, 14, canvas.width, 8);
  ctx.fillRect(0, canvas.height - 22, canvas.width, 8);

  // Checkered timing blocks on ends
  const sq = 20;
  for (let side = 0; side < 2; side++) {
    const startX = side === 0 ? 28 : canvas.width - 28 - sq * 4;
    for (let r = 0; r < 5; r++) {
      for (let c = 0; c < 4; c++) {
        ctx.fillStyle = (r + c) % 2 === 0 ? '#c8c4bc' : '#1b1e23';
        ctx.fillRect(startX + c * sq, 46 + r * sq, sq, sq);
      }
    }
  }

  ctx.fillStyle = '#ddd7cc';
  ctx.font = 'bold 56px "Segoe UI", Arial, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('ALPINE PASS  •  STAGE 01', canvas.width * 0.5, canvas.height * 0.52);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Extrude a closed 2D cross-section polygon `(lateral, heightOffset)` along a spline t-range.
 * Cross-section points must be ordered CCW when viewed looking along +tangent (so outward normal
 * points away from polygon interior).
 */
function buildExtrudedProfile(
  roadSpline: RoadSpline,
  tStart: number,
  tEnd: number,
  lengthSegs: number,
  profile: ReadonlyArray<readonly [number, number]>,
  uvScaleU: number,
  uvScaleV: number,
  inwardFacing = false
): THREE.BufferGeometry {
  const ringCount = profile.length;
  const rows = lengthSegs + 1;
  const cols = ringCount + 1; // duplicate seam vertex for clean UVs

  const positions = new Float32Array(rows * cols * 3);
  const uvs = new Float32Array(rows * cols * 2);
  const indices: number[] = [];

  // Compute cumulative perimeter distance for UVs
  const perimDist = new Float32Array(cols);
  for (let c = 1; c < cols; c++) {
    const p0 = profile[(c - 1) % ringCount];
    const p1 = profile[c % ringCount];
    perimDist[c] = perimDist[c - 1] + Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
  }

  const s = roadSpline.getSampleAtT(tStart);
  const startArc = s.arcLength;

  for (let r = 0; r < rows; r++) {
    const frac = r / lengthSegs;
    const t = tStart + (tEnd - tStart) * frac;
    roadSpline.getSampleAtT(t, s);
    const arc = s.arcLength - startArc;

    // Upright frame aligned to road tangent in XZ + flat +Y up (bridge & tunnel are unbanked)
    const upY = 1;
    const horizLen = Math.hypot(s.right.x, s.right.z) || 1;
    const rx = s.right.x / horizLen;
    const rz = s.right.z / horizLen;

    for (let c = 0; c < cols; c++) {
      const [lat, hOff] = profile[c % ringCount];
      const idx = r * cols + c;
      positions[idx * 3] = s.position.x + rx * lat;
      positions[idx * 3 + 1] = s.position.y + upY * hOff;
      positions[idx * 3 + 2] = s.position.z + rz * lat;

      uvs[idx * 2] = perimDist[c] * uvScaleU;
      uvs[idx * 2 + 1] = arc * uvScaleV;
    }
  }

  for (let r = 0; r < lengthSegs; r++) {
    for (let c = 0; c < ringCount; c++) {
      const a = r * cols + c;
      const b = a + 1;
      const d = (r + 1) * cols + c;
      const e = d + 1;
      if (inwardFacing) {
        indices.push(a, b, d, b, e, d);
      } else {
        indices.push(a, d, b, b, d, e);
      }
    }
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geom.setIndex(indices);
  geom.computeVertexNormals();
  return geom;
}

function buildBridge(
  roadSpline: RoadSpline,
  heightmap: HeightmapData,
  concreteMat: THREE.MeshStandardMaterial,
  steelMat: THREE.MeshStandardMaterial
): { group: THREE.Group; colliders: GuardrailColliderDesc[] } {
  const group = new THREE.Group();
  group.name = 'AlpineArchBridge';
  const colliders: GuardrailColliderDesc[] = [];

  const segs = 28;
  // 1. Concrete deck box girder (sits right beneath the road ribbon at y = -0.04m)
  const deckProfile: Array<[number, number]> = [
    [-6.6, -0.04],
    [6.6, -0.04],
    [6.6, -0.45],
    [5.6, -1.25],
    [-5.6, -1.25],
    [-6.6, -0.45],
  ];
  // Note: Looking along +tangent, +right is right (+X_lat), +Y is up.
  // Verify winding: p0=(-6.6,-0.04), p1=(6.6,-0.04) -> c+1 goes +right, r+1 goes +tangent.
  // (d-a) = +tangent, (b-a) = +right. tangent × right = -Y!
  // So inwardFacing=true gives (b-a) × (d-a) = +right × +tangent = +Y UP!
  const deckGeom = buildExtrudedProfile(
    roadSpline,
    BRIDGE_T_START,
    BRIDGE_T_END,
    segs,
    deckProfile,
    0.25,
    0.25,
    true
  );
  const deckMesh = new THREE.Mesh(deckGeom, concreteMat);
  deckMesh.name = 'BridgeDeckGirder';
  deckMesh.castShadow = true;
  deckMesh.receiveShadow = true;
  group.add(deckMesh);

  // 2. Concrete side parapet curbs (left & right)
  for (const side of [-1, 1] as const) {
    const inner = side * (ROAD_HALF_WIDTH + 0.16);
    const outer = side * (ROAD_HALF_WIDTH + 0.72);
    const xMin = Math.min(inner, outer);
    const xMax = Math.max(inner, outer);
    const curbProfile: Array<[number, number]> = [
      [xMin, 0.72],
      [xMax, 0.72],
      [xMax, -0.25],
      [xMin, -0.25],
    ];
    const curbGeom = buildExtrudedProfile(
      roadSpline,
      BRIDGE_T_START,
      BRIDGE_T_END,
      segs,
      curbProfile,
      0.35,
      0.35,
      true
    );
    const curbMesh = new THREE.Mesh(curbGeom, concreteMat);
    curbMesh.name = side < 0 ? 'BridgeParapetLeft' : 'BridgeParapetRight';
    curbMesh.castShadow = true;
    curbMesh.receiveShadow = true;
    group.add(curbMesh);
  }

  // 3. Galvanized steel bridge railings (2 horizontal rails + stanchion posts + OBB colliders)
  const postGeom = new THREE.BoxGeometry(0.1, 0.56, 0.1);
  const railBoxGeom = new THREE.BoxGeometry(0.08, 0.07, 1.0);
  const postMatrices: THREE.Matrix4[] = [];
  const railMatrices: THREE.Matrix4[] = [];
  const dummy = new THREE.Object3D();

  const s0 = roadSpline.getSampleAtT(BRIDGE_T_START);
  const s1 = roadSpline.getSampleAtT(BRIDGE_T_END);
  const bridgeLen = (BRIDGE_T_END - BRIDGE_T_START) * roadSpline.totalLength;
  const railSegs = Math.max(18, Math.round(bridgeLen / 3.0));

  for (const side of [-1, 1] as const) {
    const lat = side * (ROAD_HALF_WIDTH + 0.44);
    for (let i = 0; i < railSegs; i++) {
      const tA = BRIDGE_T_START + ((BRIDGE_T_END - BRIDGE_T_START) * i) / railSegs;
      const tB = BRIDGE_T_START + ((BRIDGE_T_END - BRIDGE_T_START) * (i + 1)) / railSegs;
      roadSpline.getSampleAtT(tA, s0);
      roadSpline.getSampleAtT(tB, s1);

      const ax = s0.position.x + s0.right.x * lat;
      const ay = s0.position.y;
      const az = s0.position.z + s0.right.z * lat;

      const bx = s1.position.x + s1.right.x * lat;
      const by = s1.position.y;
      const bz = s1.position.z + s1.right.z * lat;

      const dx = bx - ax;
      const dy = by - ay;
      const dz = bz - az;
      const segLen = Math.hypot(dx, dy, dz);
      const yaw = Math.atan2(dx, dz);

      // Post at A
      dummy.position.set(ax, ay + 0.96, az);
      dummy.rotation.set(0, yaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      postMatrices.push(dummy.matrix.clone());

      // Upper & mid steel rails
      const pitch = -Math.asin(THREE.MathUtils.clamp(dy / Math.max(segLen, 1e-4), -1, 1));
      for (const railY of [0.95, 1.19]) {
        dummy.position.set((ax + bx) * 0.5, (ay + by) * 0.5 + railY, (az + bz) * 0.5);
        dummy.rotation.set(pitch, yaw, 0, 'YXZ');
        dummy.scale.set(1, 1, segLen + 0.04);
        dummy.updateMatrix();
        railMatrices.push(dummy.matrix.clone());
      }

      // Parapet physics OBB collider
      colliders.push({
        position: {
          x: (ax + bx) * 0.5,
          y: (ay + by) * 0.5 + 0.65,
          z: (az + bz) * 0.5,
        },
        rotationY: yaw,
        halfExtents: {
          x: 0.32,
          y: 0.92,
          z: segLen * 0.54,
        },
      });
    }
  }

  const postsInst = new THREE.InstancedMesh(postGeom, steelMat, postMatrices.length);
  postsInst.name = 'BridgeRailingPosts';
  postsInst.castShadow = true;
  postsInst.receiveShadow = true;
  postMatrices.forEach((m, i) => postsInst.setMatrixAt(i, m));
  postsInst.instanceMatrix.needsUpdate = true;
  group.add(postsInst);

  const railsInst = new THREE.InstancedMesh(railBoxGeom, steelMat, railMatrices.length);
  railsInst.name = 'BridgeRailingBars';
  railsInst.castShadow = true;
  railsInst.receiveShadow = true;
  railMatrices.forEach((m, i) => railsInst.setMatrixAt(i, m));
  railsInst.instanceMatrix.needsUpdate = true;
  group.add(railsInst);

  // 4. Twin Parabolic Steel/Concrete Arch Ribs & Spandrel Columns under bridge
  const archSegs = 28;
  const archDip = 12.2; // springs 12.2m below deck at abutments, rises to -1.45m at crown
  const archCrownDrop = 1.45;
  const spandrelGeom = new THREE.BoxGeometry(0.55, 1.0, 0.55);
  const spandrelMats: THREE.Matrix4[] = [];

  for (const side of [-1, 1] as const) {
    const lat = side * 4.6;
    const ribW = 0.78;
    const ribH = 1.1;

    // Build custom parabolic box rib along the bridge spline
    const ribVerts: number[] = [];
    const ribUvs: number[] = [];
    const ribIndices: number[] = [];

    const ringPts: Array<[number, number]> = [
      [-ribW * 0.5, 0],
      [ribW * 0.5, 0],
      [ribW * 0.5, -ribH],
      [-ribW * 0.5, -ribH],
    ];

    for (let r = 0; r <= archSegs; r++) {
      const u = r / archSegs;
      const t = BRIDGE_T_START + (BRIDGE_T_END - BRIDGE_T_START) * u;
      roadSpline.getSampleAtT(t, s0);

      const parabola = 1.0 - 4.0 * (u - 0.5) * (u - 0.5); // 0 at ends, 1 at crown
      const archCenterY = s0.position.y - archDip + (archDip - archCrownDrop) * parabola;

      const hl = Math.hypot(s0.right.x, s0.right.z) || 1;
      const rx = s0.right.x / hl;
      const rz = s0.right.z / hl;

      for (let c = 0; c <= 4; c++) {
        const [offX, offY] = ringPts[c % 4];
        ribVerts.push(
          s0.position.x + rx * (lat + offX),
          archCenterY + offY,
          s0.position.z + rz * (lat + offX)
        );
        ribUvs.push(c * 0.5, u * 16.0);
      }

      // Add vertical spandrel columns connecting arch to deck
      if (r >= 2 && r <= archSegs - 2 && r % 3 === 0) {
        const deckBottomY = s0.position.y - 1.15;
        const colH = Math.max(0.5, deckBottomY - archCenterY + 0.3);
        const yaw = Math.atan2(s0.tangent.x, s0.tangent.z);
        dummy.position.set(
          s0.position.x + rx * lat,
          archCenterY + colH * 0.5 - 0.15,
          s0.position.z + rz * lat
        );
        dummy.rotation.set(0, yaw, 0);
        dummy.scale.set(1, colH, 1);
        dummy.updateMatrix();
        spandrelMats.push(dummy.matrix.clone());
      }
    }

    for (let r = 0; r < archSegs; r++) {
      for (let c = 0; c < 4; c++) {
        const a = r * 5 + c;
        const b = a + 1;
        const d = (r + 1) * 5 + c;
        const e = d + 1;
        ribIndices.push(a, b, d, b, e, d);
      }
    }

    const ribGeom = new THREE.BufferGeometry();
    ribGeom.setAttribute('position', new THREE.Float32BufferAttribute(ribVerts, 3));
    ribGeom.setAttribute('uv', new THREE.Float32BufferAttribute(ribUvs, 2));
    ribGeom.setIndex(ribIndices);
    ribGeom.computeVertexNormals();

    const ribMesh = new THREE.Mesh(ribGeom, steelMat);
    ribMesh.name = side < 0 ? 'BridgeArchRibLeft' : 'BridgeArchRibRight';
    ribMesh.castShadow = true;
    ribMesh.receiveShadow = true;
    group.add(ribMesh);
  }

  const spandrelInst = new THREE.InstancedMesh(spandrelGeom, concreteMat, spandrelMats.length);
  spandrelInst.name = 'BridgeSpandrelColumns';
  spandrelInst.castShadow = true;
  spandrelInst.receiveShadow = true;
  spandrelMats.forEach((m, i) => spandrelInst.setMatrixAt(i, m));
  spandrelInst.instanceMatrix.needsUpdate = true;
  group.add(spandrelInst);

  // 5. Solid Concrete Abutments seated deeply into gorge banks at both bridge ends
  for (const endIdx of [0, 1] as const) {
    const tEnd = endIdx === 0 ? BRIDGE_T_START : BRIDGE_T_END;
    const dirSign = endIdx === 0 ? -1 : 1;
    const sEnd = roadSpline.getSampleAtT(tEnd);
    const yaw = Math.atan2(sEnd.tangent.x, sEnd.tangent.z);

    const groundAtCenter = heightmap.getHeightAt(sEnd.position.x, sEnd.position.z);
    const bottomY = Math.min(groundAtCenter - 4.0, sEnd.position.y - 16.0);
    const topY = sEnd.position.y - 0.05;
    const h = topY - bottomY;

    const abutGeom = new THREE.BoxGeometry(14.8, h, 5.2);
    const abutMesh = new THREE.Mesh(abutGeom, concreteMat);
    abutMesh.name = endIdx === 0 ? 'BridgeAbutmentStart' : 'BridgeAbutmentEnd';
    abutMesh.position.set(
      sEnd.position.x + sEnd.tangent.x * dirSign * 1.4,
      bottomY + h * 0.5,
      sEnd.position.z + sEnd.tangent.z * dirSign * 1.4
    );
    abutMesh.rotation.y = yaw;
    abutMesh.castShadow = true;
    abutMesh.receiveShadow = true;
    group.add(abutMesh);

    // Flared wing walls into embankment
    for (const side of [-1, 1] as const) {
      const wingGeom = new THREE.BoxGeometry(0.9, 6.2, 6.5);
      const wing = new THREE.Mesh(wingGeom, concreteMat);
      const hl = Math.hypot(sEnd.right.x, sEnd.right.z) || 1;
      const rx = sEnd.right.x / hl;
      const rz = sEnd.right.z / hl;
      wing.position.set(
        sEnd.position.x + rx * side * 7.2 + sEnd.tangent.x * dirSign * 3.8,
        sEnd.position.y - 2.3,
        sEnd.position.z + rz * side * 7.2 + sEnd.tangent.z * dirSign * 3.8
      );
      wing.rotation.y = yaw + side * dirSign * 0.35;
      wing.castShadow = true;
      wing.receiveShadow = true;
      group.add(wing);
    }
  }

  return { group, colliders };
}

function buildTunnelPortalMesh(
  stoneMat: THREE.MeshStandardMaterial,
  concreteMat: THREE.MeshStandardMaterial,
  sample: RoadSampleInfo,
  outwardSign: number // -1 at entry (faces -tangent), +1 at exit (faces +tangent)
): THREE.Group {
  const portalGroup = new THREE.Group();
  const yaw = Math.atan2(sample.tangent.x, sample.tangent.z);
  portalGroup.position.copy(sample.position);
  portalGroup.rotation.y = yaw + (outwardSign < 0 ? Math.PI : 0);

  // Build extruded stone headwall in local portal coordinates (+Z = outward, +X = right/left, +Y = up)
  const hw = 12.2; // 24.4m total headwall width
  const topH = 12.6;
  const botH = -2.5;
  const archW = 6.35;
  const springH = 2.65;
  const archR = 3.85; // semicircular arch radius above springH -> crown = 6.50m

  const shape = new THREE.Shape();
  shape.moveTo(-hw, botH);
  shape.lineTo(-archW, botH);
  shape.lineTo(-archW, springH);
  // Semicircular/elliptical arch opening from (-archW, springH) over crown (0, springH + archR) to (+archW, springH)
  const archSteps = 20;
  for (let i = 1; i <= archSteps; i++) {
    const ang = Math.PI - (i / archSteps) * Math.PI;
    const ax = Math.cos(ang) * archW;
    const ay = springH + Math.sin(ang) * archR;
    shape.lineTo(ax, ay);
  }
  shape.lineTo(archW, botH);
  shape.lineTo(hw, botH);
  shape.lineTo(hw, topH);
  shape.lineTo(-hw, topH);
  shape.closePath();

  const extrudeGeom = new THREE.ExtrudeGeometry(shape, {
    depth: 5.5,
    bevelEnabled: true,
    bevelThickness: 0.25,
    bevelSize: 0.22,
    bevelSegments: 2,
  });
  // Shift so back sits inside the mountain (-4.2m) and face extends outward (+1.3m)
  extrudeGeom.translate(0, 0, -4.2);

  // Re-scale UVs for realistic 4m stone masonry tiling
  const uvAttr = extrudeGeom.getAttribute('uv') as THREE.BufferAttribute;
  for (let i = 0; i < uvAttr.count; i++) {
    uvAttr.setXY(i, uvAttr.getX(i) * 0.22, uvAttr.getY(i) * 0.22);
  }

  const headwall = new THREE.Mesh(extrudeGeom, stoneMat);
  headwall.castShadow = true;
  headwall.receiveShadow = true;
  portalGroup.add(headwall);

  // Concrete coping cap along top of stone headwall
  const capGeom = new THREE.BoxGeometry(hw * 2 + 0.8, 0.55, 6.2);
  const capMesh = new THREE.Mesh(capGeom, concreteMat);
  capMesh.position.set(0, topH + 0.2, -1.45);
  capMesh.castShadow = true;
  capMesh.receiveShadow = true;
  portalGroup.add(capMesh);

  // Angled stone retaining wing walls extending outward along approach road
  for (const side of [-1, 1] as const) {
    const wingGeom = new THREE.BoxGeometry(1.1, 8.5, 9.5);
    const wing = new THREE.Mesh(wingGeom, stoneMat);
    wing.position.set(side * (archW + 1.85), 2.1, 4.4);
    wing.rotation.y = side * 0.24;
    wing.castShadow = true;
    wing.receiveShadow = true;
    portalGroup.add(wing);
  }

  return portalGroup;
}

function buildTunnel(
  roadSpline: RoadSpline,
  tunnelConcreteMat: THREE.MeshStandardMaterial,
  stoneMat: THREE.MeshStandardMaterial,
  steelMat: THREE.MeshStandardMaterial
): { group: THREE.Group; materials: THREE.Material[]; colliders: GuardrailColliderDesc[] } {
  const group = new THREE.Group();
  group.name = 'MountainRidgeTunnel';
  const colliders: GuardrailColliderDesc[] = [];

  const archW = 6.35;
  const curbW = 5.75;
  const curbH = 0.36;
  const springH = 2.65;
  const archR = 3.85; // crown at 6.50m

  // Horseshoe inner profile (ordered from right road curb -> arch -> left road curb)
  const innerProfile: Array<[number, number]> = [
    [curbW, -0.15],
    [curbW, curbH],
    [archW, curbH],
    [archW, springH],
  ];
  const archSteps = 16;
  for (let i = 1; i < archSteps; i++) {
    const ang = (i / archSteps) * Math.PI;
    innerProfile.push([Math.cos(ang) * archW, springH + Math.sin(ang) * archR]);
  }
  innerProfile.push([-archW, springH], [-archW, curbH], [-curbW, curbH], [-curbW, -0.15]);

  const segs = 36;
  const innerGeom = buildExtrudedProfile(
    roadSpline,
    TUNNEL_T_START,
    TUNNEL_T_END,
    segs,
    innerProfile,
    0.22,
    0.22,
    true // face inward toward road
  );
  const innerMesh = new THREE.Mesh(innerGeom, tunnelConcreteMat);
  innerMesh.name = 'TunnelConcreteLining';
  innerMesh.receiveShadow = true;
  innerMesh.castShadow = false;
  group.add(innerMesh);

  // Outer backing shell (+0.6m thicker) so no stray light leaks from exterior
  const outerProfile: Array<[number, number]> = [
    [archW + 0.65, -0.5],
    [archW + 0.65, springH],
  ];
  for (let i = 1; i < archSteps; i++) {
    const ang = (i / archSteps) * Math.PI;
    outerProfile.push([
      Math.cos(ang) * (archW + 0.65),
      springH + Math.sin(ang) * (archR + 0.65),
    ]);
  }
  outerProfile.push([-archW - 0.65, springH], [-archW - 0.65, -0.5]);

  const outerGeom = buildExtrudedProfile(
    roadSpline,
    TUNNEL_T_START,
    TUNNEL_T_END,
    segs,
    outerProfile,
    0.2,
    0.2,
    false
  );
  const outerMesh = new THREE.Mesh(outerGeom, tunnelConcreteMat);
  outerMesh.name = 'TunnelOuterShell';
  outerMesh.castShadow = true;
  outerMesh.receiveShadow = true;
  group.add(outerMesh);

  // Stone masonry portals at both ends
  const sEntry = roadSpline.getSampleAtT(TUNNEL_T_START);
  const sExit = roadSpline.getSampleAtT(TUNNEL_T_END);
  group.add(buildTunnelPortalMesh(stoneMat, tunnelConcreteMat, sEntry, -1));
  group.add(buildTunnelPortalMesh(stoneMat, tunnelConcreteMat, sExit, 1));

  // Overhead tunnel LED/sodium light fixtures + 3 restrained short-range warm PointLights ONLY inside tunnel
  const fixtureHousingMat = steelMat;
  const fixtureGlowMat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(0xffd699),
    emissive: new THREE.Color(0xffa94d),
    emissiveIntensity: 2.4,
    roughness: 0.25,
    metalness: 0.0,
  });

  const housingGeom = new THREE.BoxGeometry(0.44, 0.14, 2.8);
  const glowGeom = new THREE.BoxGeometry(0.32, 0.05, 2.6);
  const fixtureCount = 8;
  const housingInst = new THREE.InstancedMesh(housingGeom, fixtureHousingMat, fixtureCount);
  const glowInst = new THREE.InstancedMesh(glowGeom, fixtureGlowMat, fixtureCount);
  housingInst.name = 'TunnelLightHousings';
  glowInst.name = 'TunnelLightEmissiveStrips';

  const dummy = new THREE.Object3D();
  const tmpS = roadSpline.getSampleAtT(TUNNEL_T_START);
  for (let i = 0; i < fixtureCount; i++) {
    const u = (i + 0.5) / fixtureCount;
    const t = TUNNEL_T_START + (TUNNEL_T_END - TUNNEL_T_START) * u;
    roadSpline.getSampleAtT(t, tmpS);
    const yaw = Math.atan2(tmpS.tangent.x, tmpS.tangent.z);

    dummy.position.set(tmpS.position.x, tmpS.position.y + 6.26, tmpS.position.z);
    dummy.rotation.set(0, yaw, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    housingInst.setMatrixAt(i, dummy.matrix);

    dummy.position.set(tmpS.position.x, tmpS.position.y + 6.18, tmpS.position.z);
    dummy.updateMatrix();
    glowInst.setMatrixAt(i, dummy.matrix);
  }
  housingInst.instanceMatrix.needsUpdate = true;
  glowInst.instanceMatrix.needsUpdate = true;
  group.add(housingInst, glowInst);

  // Exactly 3 restrained short-range warm PointLights inside the tunnel
  for (const uLight of [0.22, 0.5, 0.78]) {
    const t = TUNNEL_T_START + (TUNNEL_T_END - TUNNEL_T_START) * uLight;
    roadSpline.getSampleAtT(t, tmpS);
    const light = new THREE.PointLight(0xffb468, 14, 28, 2);
    light.castShadow = false;
    light.position.set(tmpS.position.x, tmpS.position.y + 5.1, tmpS.position.z);
    group.add(light);
  }

  // Segmented tunnel wall/curb OBB colliders
  const s0 = roadSpline.getSampleAtT(TUNNEL_T_START);
  const s1 = roadSpline.getSampleAtT(TUNNEL_T_END);
  const colSegs = 24;
  for (const side of [-1, 1] as const) {
    const lat = side * (curbW + 0.42);
    for (let i = 0; i < colSegs; i++) {
      const tA = TUNNEL_T_START + ((TUNNEL_T_END - TUNNEL_T_START) * i) / colSegs;
      const tB = TUNNEL_T_START + ((TUNNEL_T_END - TUNNEL_T_START) * (i + 1)) / colSegs;
      roadSpline.getSampleAtT(tA, s0);
      roadSpline.getSampleAtT(tB, s1);

      const ax = s0.position.x + s0.right.x * lat;
      const ay = s0.position.y;
      const az = s0.position.z + s0.right.z * lat;

      const bx = s1.position.x + s1.right.x * lat;
      const by = s1.position.y;
      const bz = s1.position.z + s1.right.z * lat;

      const segLen = Math.hypot(bx - ax, by - ay, bz - az);
      const yaw = Math.atan2(bx - ax, bz - az);

      colliders.push({
        position: {
          x: (ax + bx) * 0.5,
          y: (ay + by) * 0.5 + 1.8,
          z: (az + bz) * 0.5,
        },
        rotationY: yaw,
        halfExtents: {
          x: 0.45,
          y: 2.2,
          z: segLen * 0.54,
        },
      });
    }
  }

  return { group, materials: [fixtureGlowMat], colliders };
}

function buildStartFinishGantry(
  roadSpline: RoadSpline,
  darkSteelMat: THREE.MeshStandardMaterial,
  timberMat: THREE.MeshStandardMaterial,
  concreteMat: THREE.MeshStandardMaterial
): { group: THREE.Group; materials: THREE.Material[]; colliders: GuardrailColliderDesc[] } {
  const group = new THREE.Group();
  group.name = 'StartFinishGantry';
  const colliders: GuardrailColliderDesc[] = [];

  const s = roadSpline.getSampleAtT(START_FINISH_T);
  const yaw = Math.atan2(s.tangent.x, s.tangent.z);

  const gantryRoot = new THREE.Group();
  gantryRoot.position.copy(s.position);
  gantryRoot.rotation.y = yaw;

  const halfSpan = ROAD_HALF_WIDTH + 1.85; // 7.35m from centerline (outside shoulders)
  const clearH = 6.2;

  for (const side of [-1, 1] as const) {
    // Concrete footing plinth
    const plinth = new THREE.Mesh(new THREE.BoxGeometry(1.15, 1.8, 1.35), concreteMat);
    plinth.position.set(side * halfSpan, -0.35, 0);
    plinth.castShadow = true;
    plinth.receiveShadow = true;
    gantryRoot.add(plinth);

    // Main vertical dark steel column
    const col = new THREE.Mesh(new THREE.BoxGeometry(0.42, clearH + 1.2, 0.55), darkSteelMat);
    col.position.set(side * halfSpan, (clearH + 1.2) * 0.5, 0);
    col.castShadow = true;
    col.receiveShadow = true;
    gantryRoot.add(col);

    // World-space OBB collider for column footing
    const hl = Math.hypot(s.right.x, s.right.z) || 1;
    colliders.push({
      position: {
        x: s.position.x + (s.right.x / hl) * side * halfSpan,
        y: s.position.y + 1.8,
        z: s.position.z + (s.right.z / hl) * side * halfSpan,
      },
      rotationY: yaw,
      halfExtents: { x: 0.52, y: 2.2, z: 0.62 },
    });
  }

  // Timber & steel horizontal gantry beam
  const upperChord = new THREE.Mesh(
    new THREE.BoxGeometry(halfSpan * 2 + 0.8, 0.36, 0.62),
    darkSteelMat
  );
  upperChord.position.set(0, clearH + 1.12, 0);
  upperChord.castShadow = true;
  gantryRoot.add(upperChord);

  const timberBeam = new THREE.Mesh(
    new THREE.BoxGeometry(halfSpan * 2 - 0.5, 0.42, 0.38),
    timberMat
  );
  timberBeam.position.set(0, clearH + 0.72, 0);
  timberBeam.castShadow = true;
  gantryRoot.add(timberBeam);

  // Double-sided timing banner sign board
  const bannerTex = createGantryBannerTexture();
  const bannerMat = new THREE.MeshStandardMaterial({
    map: bannerTex,
    roughness: 0.42,
    metalness: 0.18,
    envMapIntensity: 0.65,
  });
  const banner = new THREE.Mesh(new THREE.BoxGeometry(11.4, 1.55, 0.22), bannerMat);
  banner.position.set(0, clearH - 0.25, 0);
  banner.castShadow = true;
  banner.receiveShadow = true;
  gantryRoot.add(banner);

  group.add(gantryRoot);
  return { group, materials: [bannerMat], colliders };
}

function buildScenicViewpoint(
  roadSpline: RoadSpline,
  heightmap: HeightmapData,
  stoneMat: THREE.MeshStandardMaterial,
  timberMat: THREE.MeshStandardMaterial
): { group: THREE.Group; colliders: GuardrailColliderDesc[] } {
  const group = new THREE.Group();
  group.name = 'LakesideScenicViewpoint';
  const colliders: GuardrailColliderDesc[] = [];

  const s = roadSpline.getSampleAtT(VIEWPOINT_T);
  const yaw = Math.atan2(s.tangent.x, s.tangent.z);

  const hl = Math.hypot(s.right.x, s.right.z) || 1;
  const rx = s.right.x / hl;
  const rz = s.right.z / hl;

  // Viewpoint sits on the left (-right) lakeside shoulder at lateral = -11.5m
  const centerLat = -11.5;
  const vx = s.position.x + rx * centerLat;
  const vz = s.position.z + rz * centerLat;
  const vy = Math.min(s.position.y - 0.04, heightmap.getHeightAt(vx, vz) + 0.18);

  const vpRoot = new THREE.Group();
  vpRoot.position.set(vx, vy, vz);
  vpRoot.rotation.y = yaw;

  // Deep stone foundation retaining wall seated into lakeshore slope (never floats)
  const base = new THREE.Mesh(new THREE.BoxGeometry(6.8, 12.0, 16.5), stoneMat);
  base.position.set(0, -6.0, 0);
  base.receiveShadow = true;
  base.castShadow = true;
  vpRoot.add(base);

  // Alpine timber boardwalk deck
  const deck = new THREE.Mesh(new THREE.BoxGeometry(6.2, 0.14, 15.6), timberMat);
  deck.position.set(0, 0.06, 0);
  deck.receiveShadow = true;
  deck.castShadow = true;
  vpRoot.add(deck);

  // Lake-facing timber railing & stone corner piers (at local +X side, which is -right = lake side!)
  const railX = 2.85;
  for (let i = -3; i <= 3; i++) {
    const zOff = i * 2.4;
    if (i === -3 || i === 3) {
      const pier = new THREE.Mesh(new THREE.BoxGeometry(0.55, 1.15, 0.55), stoneMat);
      pier.position.set(railX, 0.62, zOff);
      pier.castShadow = true;
      pier.receiveShadow = true;
      vpRoot.add(pier);
    } else {
      const post = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.98, 0.14), timberMat);
      post.position.set(railX, 0.56, zOff);
      post.castShadow = true;
      vpRoot.add(post);
    }
  }

  const topRail = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.1, 14.8), timberMat);
  topRail.position.set(railX, 1.05, 0);
  topRail.castShadow = true;
  vpRoot.add(topRail);

  const midRail = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.08, 14.6), timberMat);
  midRail.position.set(railX, 0.62, 0);
  midRail.castShadow = true;
  vpRoot.add(midRail);

  // Two alpine timber benches facing the lake
  for (const bz of [-3.6, 3.6]) {
    const seat = new THREE.Mesh(new THREE.BoxGeometry(0.55, 0.08, 2.2), timberMat);
    seat.position.set(1.5, 0.48, bz);
    seat.castShadow = true;
    seat.receiveShadow = true;
    vpRoot.add(seat);

    for (const lz of [-0.85, 0.85]) {
      const leg = new THREE.Mesh(new THREE.BoxGeometry(0.45, 0.44, 0.12), stoneMat);
      leg.position.set(1.5, 0.24, bz + lz);
      leg.castShadow = true;
      vpRoot.add(leg);
    }
  }

  group.add(vpRoot);

  // Outer railing OBB collider so car cannot drive off the viewpoint into the lake
  const railWorldLat = centerLat - railX; // -14.35m from road center
  colliders.push({
    position: {
      x: s.position.x + rx * railWorldLat,
      y: vy + 0.65,
      z: s.position.z + rz * railWorldLat,
    },
    rotationY: yaw,
    halfExtents: { x: 0.35, y: 0.95, z: 7.8 },
  });

  return { group, colliders };
}

/**
 * Build all engineered roadside & landmark structures:
 * - ~85m concrete/steel arch bridge over the river gorge
 * - ~90m stone-portal tunnel with concrete arch & 3 warm interior PointLights
 * - Minimalist dark steel & timber Start/Finish gantry
 * - Lakeside scenic viewpoint pull-off
 */
export function buildStructures(
  roadSpline: RoadSpline,
  heightmap: HeightmapData,
  textures: StructureTextures
): StructuresBuildResult {
  const group = new THREE.Group();
  group.name = 'AlpineStructures';

  const concreteMat = new THREE.MeshStandardMaterial({
    map: textures.concreteDiff,
    normalMap: textures.concreteNor,
    normalScale: new THREE.Vector2(0.85, 0.85),
    roughnessMap: textures.concreteRough,
    aoMap: textures.concreteAO,
    aoMapIntensity: 0.75,
    roughness: 0.9,
    metalness: 0.0,
    color: new THREE.Color(0xc8c5be),
    envMapIntensity: 0.55,
  });

  const tunnelConcreteMat = new THREE.MeshStandardMaterial({
    map: textures.concreteDiff,
    normalMap: textures.concreteNor,
    normalScale: new THREE.Vector2(0.95, 0.95),
    roughnessMap: textures.concreteRough,
    aoMap: textures.concreteAO,
    aoMapIntensity: 0.85,
    roughness: 0.82,
    metalness: 0.0,
    color: new THREE.Color(0x6e7176),
    envMapIntensity: 0.45,
  });

  const stoneMat = new THREE.MeshStandardMaterial({
    map: textures.rockDiff,
    normalMap: textures.rockNor,
    normalScale: new THREE.Vector2(0.95, 0.95),
    roughnessMap: textures.rockRough,
    roughness: 0.92,
    metalness: 0.0,
    color: new THREE.Color(0x989a9e),
    envMapIntensity: 0.5,
  });

  const steelMat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(0x7c838a),
    metalness: 0.78,
    roughness: 0.36,
    envMapIntensity: 0.9,
  });

  const darkSteelMat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(0x282d33),
    metalness: 0.8,
    roughness: 0.4,
    envMapIntensity: 0.85,
  });

  const timberMat = new THREE.MeshStandardMaterial({
    map: textures.barkDiff,
    normalMap: textures.barkNor,
    normalScale: new THREE.Vector2(0.65, 0.65),
    roughnessMap: textures.barkRough,
    roughness: 0.84,
    metalness: 0.0,
    color: new THREE.Color(0x8a684a),
    envMapIntensity: 0.5,
  });

  const materials: THREE.Material[] = [
    concreteMat,
    tunnelConcreteMat,
    stoneMat,
    steelMat,
    darkSteelMat,
    timberMat,
  ];
  const colliders: GuardrailColliderDesc[] = [];

  const bridge = buildBridge(roadSpline, heightmap, concreteMat, steelMat);
  group.add(bridge.group);
  colliders.push(...bridge.colliders);

  const tunnel = buildTunnel(roadSpline, tunnelConcreteMat, stoneMat, darkSteelMat);
  group.add(tunnel.group);
  materials.push(...tunnel.materials);
  colliders.push(...tunnel.colliders);

  const gantry = buildStartFinishGantry(roadSpline, darkSteelMat, timberMat, concreteMat);
  group.add(gantry.group);
  materials.push(...gantry.materials);
  colliders.push(...gantry.colliders);

  const viewpoint = buildScenicViewpoint(roadSpline, heightmap, stoneMat, timberMat);
  group.add(viewpoint.group);
  colliders.push(...viewpoint.colliders);

  return { group, materials, colliders };
}
