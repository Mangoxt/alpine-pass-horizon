import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import type { CarMetrics, Vec3, VehicleTelemetry } from '../types/game';
import { assetUrl } from '../utils/assetUrl';

const DRACO_DECODER_PATH = assetUrl('draco/');
const SUSPENSION_REST_LENGTH_M = 0.24;

export type OpponentModelKind =
  | 'aventador'
  | 'bmw_m2'
  | 'car_concept'
  | 'xiaomi_su7';

export interface OpponentCarSpec {
  id: string;
  name: string;
  carName: string;
  modelKind: OpponentModelKind;
  glbUrl: string;
  paintHex: string;
  caliperHex: string;
  rimHex: string;
  targetLengthM: number;
  driverSkill: number;
  preferredLaneOffset: number;
}

export const OPPONENT_SPECS: readonly OpponentCarSpec[] = [
  {
    id: 'ai_1',
    name: 'M. Rossi',
    carName: 'Aventador LP700',
    modelKind: 'aventador',
    glbUrl: assetUrl('assets/opponents/aventador.glb'),
    paintHex: '#c3c9d0', // Metallic Silver
    caliperHex: '#8a1212',
    rimHex: '#2c3036',
    targetLengthM: 4.62,
    driverSkill: 0.98,
    preferredLaneOffset: -2.0,
  },
  {
    id: 'ai_2',
    name: 'L. Vance',
    carName: 'BMW M2 G87',
    modelKind: 'bmw_m2',
    glbUrl: assetUrl('assets/opponents/bmw_m2_coupe.glb'),
    paintHex: '#132a52', // Midnight Cobalt
    caliperHex: '#c28f1b',
    rimHex: '#b8bec6',
    targetLengthM: 4.52,
    driverSkill: 0.95,
    preferredLaneOffset: 2.0,
  },
  {
    id: 'ai_3',
    name: 'E. Sterling',
    carName: 'Apex Concept GT',
    modelKind: 'car_concept',
    glbUrl: assetUrl('assets/opponents/car_concept.glb'),
    paintHex: '#113825', // British Racing Green
    caliperHex: '#a87d24',
    rimHex: '#c0c5cc',
    targetLengthM: 4.48,
    driverSkill: 0.92,
    preferredLaneOffset: -1.4,
  },
  {
    id: 'ai_4',
    name: 'K. Takahashi',
    carName: 'SU7 Max Track',
    modelKind: 'xiaomi_su7',
    glbUrl: assetUrl('assets/opponents/xiaomi_su7_max.glb'),
    paintHex: '#25292e', // Pearl Charcoal
    caliperHex: '#9c1c1c',
    rimHex: '#9c8b70',
    targetLengthM: 4.65,
    driverSkill: 0.89,
    preferredLaneOffset: 1.5,
  },
];

interface WheelRig {
  suspensionGroup: THREE.Group;
  steerPivot: THREE.Group;
  spinPivot: THREE.Group;
  restLocalY: number;
}

interface OpponentPalette {
  bodyPaint: THREE.MeshPhysicalMaterial;
  glass: THREE.MeshPhysicalMaterial;
  brakelight: THREE.MeshPhysicalMaterial;
  headlight: THREE.MeshPhysicalMaterial;
  tire: THREE.MeshStandardMaterial;
  rim: THREE.MeshStandardMaterial;
  brakeCaliper: THREE.MeshStandardMaterial;
  all: THREE.Material[];
}

let cachedFlakeNormalMap: THREE.CanvasTexture | null = null;

function getSharedFlakeNormalMap(): THREE.CanvasTexture {
  if (cachedFlakeNormalMap) return cachedFlakeNormalMap;

  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const img = ctx.createImageData(size, size);
    const data = img.data;
    let s = 73915;
    const rand = (): number => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 4294967296;
    };
    for (let i = 0; i < size * size; i++) {
      const idx = i * 4;
      const strength = rand() > 0.35 ? 14 : 4;
      data[idx] = Math.max(0, Math.min(255, Math.round(128 + (rand() - 0.5) * 2 * strength)));
      data[idx + 1] = Math.max(0, Math.min(255, Math.round(128 + (rand() - 0.5) * 2 * strength)));
      data[idx + 2] = 250;
      data[idx + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(10, 10);
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  cachedFlakeNormalMap = tex;
  return tex;
}

function createOpponentPalette(spec: OpponentCarSpec): OpponentPalette {
  const flakeNormal = getSharedFlakeNormalMap();

  const bodyPaint = new THREE.MeshPhysicalMaterial({
    name: `Car_${spec.id}_BodyPaint`,
    color: new THREE.Color(spec.paintHex),
    metalness: 0.74,
    roughness: 0.21,
    clearcoat: 1.0,
    clearcoatRoughness: 0.05,
    ior: 1.5,
    normalMap: flakeNormal,
    normalScale: new THREE.Vector2(0.032, 0.032),
    envMapIntensity: 1.18,
  });

  const glass = new THREE.MeshPhysicalMaterial({
    name: `Car_${spec.id}_Glass`,
    color: new THREE.Color('#13191d'),
    roughness: 0.04,
    metalness: 0.05,
    opacity: 0.62,
    transparent: true,
    clearcoat: 1.0,
    clearcoatRoughness: 0.03,
    ior: 1.52,
    depthWrite: false,
    envMapIntensity: 1.25,
  });

  const brakelight = new THREE.MeshPhysicalMaterial({
    name: `Car_${spec.id}_BrakeLight`,
    color: new THREE.Color('#4a0808'),
    emissive: new THREE.Color('#ff180c'),
    emissiveIntensity: 0.55,
    roughness: 0.14,
    metalness: 0.05,
    clearcoat: 0.85,
    clearcoatRoughness: 0.08,
    envMapIntensity: 0.9,
  });

  const headlight = new THREE.MeshPhysicalMaterial({
    name: `Car_${spec.id}_Headlight`,
    color: new THREE.Color('#dce6f2'),
    emissive: new THREE.Color('#ffeed2'),
    emissiveIntensity: 1.1,
    roughness: 0.1,
    metalness: 0.1,
    clearcoat: 1.0,
    clearcoatRoughness: 0.04,
    envMapIntensity: 1.1,
  });

  const tire = new THREE.MeshStandardMaterial({
    name: `Car_${spec.id}_TireRubber`,
    color: new THREE.Color('#1d1e21'),
    roughness: 0.85,
    metalness: 0.02,
    envMapIntensity: 0.75,
  });

  const rim = new THREE.MeshStandardMaterial({
    name: `Car_${spec.id}_RimAlloy`,
    color: new THREE.Color(spec.rimHex),
    metalness: 0.9,
    roughness: 0.24,
    envMapIntensity: 1.12,
  });

  const brakeCaliper = new THREE.MeshStandardMaterial({
    name: `Car_${spec.id}_BrakeCaliper`,
    color: new THREE.Color(spec.caliperHex),
    metalness: 0.38,
    roughness: 0.34,
    envMapIntensity: 0.95,
  });

  return {
    bodyPaint,
    glass,
    brakelight,
    headlight,
    tire,
    rim,
    brakeCaliper,
    all: [bodyPaint, glass, brakelight, headlight, tire, rim, brakeCaliper],
  };
}

function calibratePreservedMaterial(
  mat: THREE.Material,
  spec: OpponentCarSpec,
  collected: THREE.Material[]
): THREE.Material {
  if (!mat.name.startsWith('Car_')) {
    mat.name = `Car_${spec.id}_${mat.name || 'Mat'}`;
  }
  if (mat instanceof THREE.MeshStandardMaterial) {
    mat.roughness = Math.max(0.05, mat.roughness);
    mat.envMapIntensity = THREE.MathUtils.clamp(mat.envMapIntensity ?? 1.0, 0.8, 1.2);
    // Prevent accidental uncalibrated white/full emissive on non-light parts in Concept Car
    if (spec.modelKind === 'car_concept' && mat.emissiveIntensity > 0.25) {
      mat.emissiveIntensity = 0.0;
    }
  }
  if (!collected.includes(mat)) {
    collected.push(mat);
  }
  return mat;
}

function upgradeMeshMaterial(
  mesh: THREE.Mesh,
  spec: OpponentCarSpec,
  palette: OpponentPalette,
  collected: THREE.Material[]
): void {
  const orig = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
  const origName = orig?.name ?? '';
  const meshName = mesh.name;

  mesh.castShadow = true;
  mesh.receiveShadow = true;

  if (spec.modelKind === 'aventador') {
    if (origName === 'Mt_Body' || origName === 'Mt_MirrorCover') {
      mesh.material = palette.bodyPaint;
      return;
    }
    if (origName === 'Mt_WindScreens' || origName === 'Mt_Glass_Translucent') {
      mesh.material = palette.glass;
      mesh.castShadow = false;
      return;
    }
    if (origName === 'Mt_Reflector_BL' || origName === 'Mt_Reflector_TL') {
      mesh.material = palette.brakelight;
      return;
    }
    if (origName === 'Mt_Light_Emissive') {
      mesh.material = palette.headlight;
      return;
    }
    if (origName === 'Mt_BrakeCaliper') {
      mesh.material = palette.brakeCaliper;
      return;
    }
    if (origName === 'Mt_AlloyWheels') {
      mesh.material = palette.rim;
      return;
    }
    if (origName === 'Mt_Tyres') {
      if (orig instanceof THREE.MeshStandardMaterial && orig.normalMap) {
        orig.name = `Car_${spec.id}_TireRubberTex`;
        orig.color.set('#222428');
        orig.roughness = 0.85;
        orig.metalness = 0.02;
        orig.envMapIntensity = 0.75;
        if (!collected.includes(orig)) collected.push(orig);
      } else {
        mesh.material = palette.tire;
      }
      return;
    }
  } else if (spec.modelKind === 'bmw_m2') {
    if (origName.includes('Paint_Material1')) {
      mesh.material = palette.bodyPaint;
      return;
    }
    if (origName.includes('Window_Material1')) {
      mesh.material = palette.glass;
      mesh.castShadow = false;
      return;
    }
    if (origName === 'red_glass') {
      mesh.material = palette.brakelight;
      return;
    }
    if (origName.includes('Calliper') && !origName.includes('Badg')) {
      mesh.material = palette.brakeCaliper;
      return;
    }
    if (origName.includes('ManufacturerPlateA')) {
      mesh.visible = false;
      mesh.castShadow = false;
      return;
    }
    if (origName.includes('LightEmissiveA') && orig instanceof THREE.MeshStandardMaterial) {
      orig.name = `Car_${spec.id}_Lights`;
      if (orig.map && !orig.emissiveMap) {
        orig.emissiveMap = orig.map;
      }
      orig.emissive.set('#ffffff');
      orig.emissiveIntensity = 0.95;
      if (!collected.includes(orig)) collected.push(orig);
      return;
    }
  } else if (spec.modelKind === 'car_concept') {
    if (origName.startsWith('Paint 1') || origName.startsWith('Paint 2')) {
      // Keep Paint 2 as dark metallic contrast trim on lower splitters/roof
      if (origName.startsWith('Paint 2')) {
        if (orig instanceof THREE.MeshStandardMaterial) {
          orig.name = `Car_${spec.id}_CarbonTrim`;
          orig.color.set('#1f2226');
          orig.metalness = 0.45;
          orig.roughness = 0.28;
          orig.envMapIntensity = 0.95;
          if (!collected.includes(orig)) collected.push(orig);
        }
        return;
      }
      mesh.material = palette.bodyPaint;
      return;
    }
    if (origName === 'Glass') {
      mesh.material = palette.glass;
      mesh.castShadow = false;
      return;
    }
    if (origName === 'Brakelight') {
      mesh.material = palette.brakelight;
      return;
    }
    if (origName === 'Headlight') {
      mesh.material = palette.headlight;
      return;
    }
    if (origName === 'Brake' || meshName.includes('BrakePad')) {
      mesh.material = palette.brakeCaliper;
      return;
    }
    if (origName === 'Rim1' || origName === 'Rim2') {
      mesh.material = palette.rim;
      return;
    }
    if (origName === 'Tiretread') {
      mesh.material = palette.tire;
      return;
    }
    if (origName === 'Tireside' && orig instanceof THREE.MeshStandardMaterial) {
      orig.name = `Car_${spec.id}_TireSideTex`;
      orig.color.set('#222428');
      orig.roughness = 0.84;
      orig.metalness = 0.02;
      orig.envMapIntensity = 0.75;
      if (!collected.includes(orig)) collected.push(orig);
      return;
    }
  } else if (spec.modelKind === 'xiaomi_su7') {
    if (origName.includes('CarPaint_SU7_Base')) {
      mesh.material = palette.bodyPaint;
      return;
    }
    if (origName.includes('Glass_231') || origName === 'Light_glass') {
      mesh.material = palette.glass;
      mesh.castShadow = false;
      return;
    }
    if (origName.includes('Tire_Brake')) {
      mesh.material = palette.brakeCaliper;
      return;
    }
    if (origName.includes('Lights_216') && orig instanceof THREE.MeshStandardMaterial) {
      orig.name = `Car_${spec.id}_Lights`;
      if (orig.map && !orig.emissiveMap) {
        orig.emissiveMap = orig.map;
      }
      orig.emissive.set('#ffffff');
      orig.emissiveIntensity = 0.9;
      if (!collected.includes(orig)) collected.push(orig);
      return;
    }
  }

  if (orig) {
    calibratePreservedMaterial(orig, spec, collected);
  }
}

interface WheelNodesLookup {
  wheelRoot: THREE.Object3D | null;
  caliperRoot: THREE.Object3D | null;
  tireMeasureTarget: THREE.Object3D | null;
}

function findWheelNodes(
  modelScene: THREE.Object3D,
  spec: OpponentCarSpec
): [WheelNodesLookup, WheelNodesLookup, WheelNodesLookup, WheelNodesLookup] {
  if (spec.modelKind === 'aventador') {
    const tags = ['FL', 'FR', 'RL', 'RR'] as const;
    return tags.map((tag) => {
      const wheelRoot = modelScene.getObjectByName(`Obj_WheelHub_${tag}`) ?? null;
      const caliperRoot = wheelRoot?.getObjectByName(`Obj_Caliper_${tag}`) ?? null;
      const tireMeasureTarget = wheelRoot?.getObjectByName(`Obj_Tyre_${tag}`) ?? wheelRoot;
      return { wheelRoot, caliperRoot, tireMeasureTarget };
    }) as [WheelNodesLookup, WheelNodesLookup, WheelNodesLookup, WheelNodesLookup];
  }

  if (spec.modelKind === 'bmw_m2') {
    const wheelNames = [
      '3DWheel Front L_47',
      '3DWheel Front R_372',
      '3DWheel Rear L_697',
      '3DWheel Rear R_1016',
    ];
    const caliperNames = [
      'Calliper Front L_1336',
      'Calliper Front R_1703',
      'Calliper Rear L_2070',
      'Calliper Rear R_2245',
    ];
    return wheelNames.map((wName, i) => {
      const wheelRoot = modelScene.getObjectByName(wName) ?? null;
      const caliperRoot = modelScene.getObjectByName(caliperNames[i]) ?? null;
      return { wheelRoot, caliperRoot, tireMeasureTarget: wheelRoot };
    }) as [WheelNodesLookup, WheelNodesLookup, WheelNodesLookup, WheelNodesLookup];
  }

  if (spec.modelKind === 'car_concept') {
    const wheelNames = ['WheelFrontL', 'WheelFrontR', 'WheelRearL', 'WheelRearR'];
    return wheelNames.map((wName) => {
      const wheelRoot = modelScene.getObjectByName(wName) ?? null;
      let caliperRoot: THREE.Object3D | null = null;
      let tireMeasureTarget: THREE.Object3D | null = wheelRoot;
      if (wheelRoot) {
        // Clear pre-baked showcase steering/roll orientation before measurement
        wheelRoot.quaternion.identity();
        for (const child of wheelRoot.children) {
          if (child.name.includes('BrakePad')) {
            caliperRoot = child;
          } else if (
            !child.name.includes('Rim') &&
            !child.name.includes('BrakeDisc')
          ) {
            tireMeasureTarget = child;
          }
        }
      }
      return { wheelRoot, caliperRoot, tireMeasureTarget };
    }) as [WheelNodesLookup, WheelNodesLookup, WheelNodesLookup, WheelNodesLookup];
  }

  // xiaomi_su7
  const wheelNames = [
    '3DWheel Front L',
    '3DWheel Front R',
    '3DWheel Rear L',
    '3DWheel Rear R',
  ];
  const brakeNames = [
    'SM_Brake_FL',
    'SM_Brake_FR',
    'SM_Brake_RL',
    'SM_Brake_RR',
  ];
  return wheelNames.map((wName, i) => {
    const wheelRoot = modelScene.getObjectByName(wName) ?? null;
    let caliperRoot: THREE.Object3D | null = null;
    let tireMeasureTarget: THREE.Object3D | null = wheelRoot;
    if (wheelRoot) {
      for (const child of wheelRoot.children) {
        if (child.name.includes(brakeNames[i])) {
          caliperRoot = child;
        } else if (child.name.includes('polySurface')) {
          tireMeasureTarget = child;
        }
      }
    }
    return { wheelRoot, caliperRoot, tireMeasureTarget };
  }) as [WheelNodesLookup, WheelNodesLookup, WheelNodesLookup, WheelNodesLookup];
}

export class OpponentCarVisual {
  public readonly spec: OpponentCarSpec;
  public readonly root: THREE.Group;
  public readonly metrics: CarMetrics;
  public readonly materials: THREE.Material[];

  private readonly palette: OpponentPalette;
  private readonly wheels: [WheelRig, WheelRig, WheelRig, WheelRig];

  private constructor(
    spec: OpponentCarSpec,
    root: THREE.Group,
    metrics: CarMetrics,
    palette: OpponentPalette,
    materials: THREE.Material[],
    wheels: [WheelRig, WheelRig, WheelRig, WheelRig]
  ) {
    this.spec = spec;
    this.root = root;
    this.metrics = metrics;
    this.palette = palette;
    this.materials = materials;
    this.wheels = wheels;
  }

  public static async load(spec: OpponentCarSpec): Promise<OpponentCarVisual> {
    const dracoLoader = new DRACOLoader();
    dracoLoader.setDecoderPath(DRACO_DECODER_PATH);
    const gltfLoader = new GLTFLoader();
    gltfLoader.setDRACOLoader(dracoLoader);

    const gltf = await gltfLoader.loadAsync(spec.glbUrl).finally(() => {
      dracoLoader.dispose();
    });

    const palette = createOpponentPalette(spec);
    const collectedMaterials: THREE.Material[] = [...palette.all];

    const stagingRoot = new THREE.Group();
    const modelScene = gltf.scene;
    stagingRoot.add(modelScene);

    // Model-specific cleanup & orientation to +Z forward, +X left, +Y up
    if (spec.modelKind === 'aventador') {
      const shadowPlane = modelScene.getObjectByName('Obj_Shadow_Plane');
      if (shadowPlane && shadowPlane.parent) {
        shadowPlane.parent.remove(shadowPlane);
      }
      modelScene.rotation.y = -Math.PI * 0.5;
    }

    const wheelLookups = findWheelNodes(modelScene, spec);
    stagingRoot.updateMatrixWorld(true);

    // Upgrade PBR materials
    modelScene.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        upgradeMeshMaterial(obj, spec, palette, collectedMaterials);
      }
    });

    // Normalize vehicle length to realistic real-world sports car scale
    const fullBox = new THREE.Box3().setFromObject(modelScene);
    const rawLength = fullBox.max.z - fullBox.min.z;
    const scaleFactor = rawLength > 0.001 ? spec.targetLengthM / rawLength : 1.0;
    modelScene.scale.multiplyScalar(scaleFactor);
    stagingRoot.updateMatrixWorld(true);

    // Ground lowest tire bottom to y = 0 in stagingRoot
    let minTireY = Infinity;
    for (let i = 0; i < 4; i++) {
      const target = wheelLookups[i].tireMeasureTarget ?? wheelLookups[i].wheelRoot;
      if (target) {
        const tBox = new THREE.Box3().setFromObject(target);
        if (tBox.min.y < minTireY) {
          minTireY = tBox.min.y;
        }
      }
    }
    if (Number.isFinite(minTireY)) {
      modelScene.position.y -= minTireY;
    }
    stagingRoot.updateMatrixWorld(true);

    // Collect excluded wheel & caliper nodes so chassisBox measures body only
    const excludedSet = new Set<THREE.Object3D>();
    for (let i = 0; i < 4; i++) {
      if (wheelLookups[i].wheelRoot) excludedSet.add(wheelLookups[i].wheelRoot!);
      if (wheelLookups[i].caliperRoot) excludedSet.add(wheelLookups[i].caliperRoot!);
    }

    const chassisBox = new THREE.Box3();
    const collectChassisBounds = (obj: THREE.Object3D): void => {
      if (excludedSet.has(obj)) return;
      if (obj instanceof THREE.Mesh && obj.visible) {
        chassisBox.expandByObject(obj);
      }
      for (const child of obj.children) {
        collectChassisBounds(child);
      }
    };
    collectChassisBounds(modelScene);

    const chassisSize = chassisBox.getSize(new THREE.Vector3());
    const chassisCenter = chassisBox.getCenter(new THREE.Vector3());
    const chassisVisualOffsetY = -chassisCenter.y;

    const root = new THREE.Group();
    root.name = `OpponentRoot_${spec.id}`;

    const chassisGroup = new THREE.Group();
    chassisGroup.name = `OpponentChassis_${spec.id}`;
    root.add(chassisGroup);

    // Measure and rig all 4 wheels BEFORE moving chassis children
    const wheelRigs: WheelRig[] = [];
    const wheelPositions: Vec3[] = [];
    let radiusSum = 0;
    let radiusCount = 0;

    for (let i = 0; i < 4; i++) {
      const lookup = wheelLookups[i];
      const suspensionGroup = new THREE.Group();
      suspensionGroup.name = `opp_wheel_susp_${i}`;
      const steerPivot = new THREE.Group();
      steerPivot.name = `opp_wheel_steer_${i}`;
      const spinPivot = new THREE.Group();
      spinPivot.name = `opp_wheel_spin_${i}`;

      root.add(suspensionGroup);
      suspensionGroup.add(steerPivot);
      steerPivot.add(spinPivot);

      let wx = i === 0 || i === 2 ? 0.83 : -0.83;
      let wy = 0.35;
      let wz = i < 2 ? 1.38 : -1.38;
      let wheelRadius = 0.35;

      const measureObj = lookup.tireMeasureTarget ?? lookup.wheelRoot;
      if (lookup.wheelRoot && measureObj) {
        const tireBox = new THREE.Box3().setFromObject(measureObj);
        const tireCenter = tireBox.getCenter(new THREE.Vector3());
        const tireSize = tireBox.getSize(new THREE.Vector3());

        wx = tireCenter.x;
        wy = tireCenter.y;
        wz = tireCenter.z;
        wheelRadius = Math.max(0.24, Math.min(0.46, tireSize.y * 0.5));
        radiusSum += wheelRadius;
        radiusCount += 1;

        suspensionGroup.position.set(wx, wy, wz);
        root.updateMatrixWorld(true);

        if (lookup.caliperRoot) {
          steerPivot.attach(lookup.caliperRoot);
        }

        // Attach remaining wheel children to spinPivot
        for (const child of [...lookup.wheelRoot.children]) {
          if (child !== lookup.caliperRoot) {
            spinPivot.attach(child);
          }
        }
      } else {
        suspensionGroup.position.set(wx, wy, wz);
      }

      const restLocalY = wy + chassisVisualOffsetY;
      suspensionGroup.position.y = restLocalY;

      wheelRigs.push({
        suspensionGroup,
        steerPivot,
        spinPivot,
        restLocalY,
      });

      wheelPositions.push({
        x: wx,
        y: restLocalY + SUSPENSION_REST_LENGTH_M,
        z: wz,
      });
    }

    // Attach remaining body/chassis hierarchy cleanly
    chassisGroup.attach(modelScene);
    chassisGroup.position.y = chassisVisualOffsetY;
    root.updateMatrixWorld(true);

    const avgWheelRadius = radiusCount > 0 ? radiusSum / radiusCount : 0.35;

    const metrics: CarMetrics = {
      chassisHalfExtents: {
        x: Math.max(0.75, chassisSize.x * 0.5),
        y: Math.max(0.42, chassisSize.y * 0.5),
        z: Math.max(1.85, chassisSize.z * 0.5),
      },
      wheelRadius: avgWheelRadius,
      wheelPositions: [
        wheelPositions[0],
        wheelPositions[1],
        wheelPositions[2],
        wheelPositions[3],
      ],
      suspensionRestLength: SUSPENSION_REST_LENGTH_M,
      chassisVisualOffsetY,
    };

    return new OpponentCarVisual(
      spec,
      root,
      metrics,
      palette,
      collectedMaterials,
      [wheelRigs[0], wheelRigs[1], wheelRigs[2], wheelRigs[3]]
    );
  }

  public setReflectionMap(envMap: THREE.Texture | null): void {
    for (let i = 0; i < this.materials.length; i++) {
      const mat = this.materials[i];
      if (mat instanceof THREE.MeshStandardMaterial) {
        if (mat.envMap === envMap) continue;
        const hadEnv = mat.envMap !== null;
        const hasEnv = envMap !== null;
        const mappingChanged =
          hadEnv !== hasEnv ||
          (mat.envMap !== null &&
            envMap !== null &&
            mat.envMap.mapping !== envMap.mapping);
        mat.envMap = envMap;
        if (mappingChanged) {
          mat.needsUpdate = true;
        }
      }
    }
  }

  /**
   * Zero-allocation per-frame visual update from Rapier interpolated telemetry.
   */
  public update(telemetry: VehicleTelemetry, dt: number): void {
    this.root.position.copy(telemetry.interpolatedPosition);
    this.root.quaternion.copy(telemetry.interpolatedQuaternion);

    this.wheels[0].steerPivot.rotation.y = telemetry.wheelSteerAngle;
    this.wheels[1].steerPivot.rotation.y = telemetry.wheelSteerAngle;

    for (let i = 0; i < 4; i++) {
      const rig = this.wheels[i];
      rig.suspensionGroup.position.y =
        rig.restLocalY + telemetry.wheelSuspensionOffsets[i];
      rig.spinPivot.rotation.x = telemetry.wheelSpinAngles[i];
    }

    const alpha = dt > 0 ? 1 - Math.exp(-22 * dt) : 1;
    const targetBrake = telemetry.isBraking ? 3.0 : 0.55;
    this.palette.brakelight.emissiveIntensity +=
      (targetBrake - this.palette.brakelight.emissiveIntensity) * alpha;
  }

  public dispose(): void {
    this.root.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        obj.geometry.dispose();
      }
    });
    for (let i = 0; i < this.materials.length; i++) {
      this.materials[i].dispose();
    }
  }
}
