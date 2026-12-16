import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import type { CarMetrics, CarModule, CarVisualState, Vec3 } from '../types/game';
import { assetUrl } from '../utils/assetUrl';
import { createCarMaterials, type CarMaterialPalette } from './carMaterials';

const SPORTS_CAR_GLB_URL = assetUrl('assets/car/sports_car.glb');
const DRACO_DECODER_PATH = assetUrl('draco/');
const TARGET_CAR_LENGTH_M = 4.53;
const SUSPENSION_REST_LENGTH_M = 0.24;
const HEADLIGHT_INTENSITY = 16;

interface WheelRig {
  suspensionGroup: THREE.Group;
  steerPivot: THREE.Group;
  spinPivot: THREE.Group;
  restLocalY: number;
}

const WHEEL_NODE_NAMES: readonly [string, string, string, string] = [
  'wheel_fl', // 0: Front-Left (+X, +Z)
  'wheel_fr', // 1: Front-Right (-X, +Z)
  'wheel_rl', // 2: Rear-Left (+X, -Z)
  'wheel_rr', // 3: Rear-Right (-X, -Z)
];

function createBrakeCaliperMesh(
  material: THREE.Material,
  rotorRadius: number,
  isFront: boolean
): THREE.Mesh {
  // Curved Brembo-style caliper arc straddling the outer rim of the brake rotor
  const innerR = rotorRadius * 0.68;
  const outerR = rotorRadius * 1.04;
  const arcAngle = Math.PI * 0.28;
  // Mount calipers inboard toward the car's center of mass (rear side of front rotor, front side of rear rotor)
  const startAngle = isFront ? -arcAngle * 0.5 : Math.PI - arcAngle * 0.5;

  const shape = new THREE.Shape();
  shape.absarc(0, 0, outerR, startAngle, startAngle + arcAngle, false);
  shape.absarc(0, 0, innerR, startAngle + arcAngle, startAngle, true);
  shape.closePath();

  const width = 0.056;
  const geom = new THREE.ExtrudeGeometry(shape, {
    depth: width,
    bevelEnabled: true,
    bevelThickness: 0.004,
    bevelSize: 0.004,
    bevelSegments: 2,
    curveSegments: 12,
  });
  // ExtrudeGeometry extrudes along +Z; rotate so extrusion thickness aligns along X (axle)
  geom.translate(0, 0, -width * 0.5);
  geom.rotateY(Math.PI * 0.5);
  geom.computeVertexNormals();

  const mesh = new THREE.Mesh(geom, material);
  mesh.name = 'brake_caliper';
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

function assignMeshMaterial(
  mesh: THREE.Mesh,
  palette: CarMaterialPalette
): void {
  const nodeName = mesh.name;
  const origMat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
  const origName = origMat?.name ?? '';

  let chosen: THREE.Material;
  let castsShadow = true;

  switch (nodeName) {
    case 'body':
      chosen = palette.bodyPaint;
      break;
    case 'glass':
      chosen = palette.glass;
      castsShadow = false;
      break;
    case 'lights':
      chosen = palette.headlightLens;
      castsShadow = false;
      break;
    case 'leds':
      chosen = palette.drlLed;
      break;
    case 'lights_red':
      chosen = palette.taillight;
      break;
    case 'brakes':
      chosen = palette.brakelight;
      break;
    case 'steering_red_lights':
      chosen = palette.steeringLed;
      break;
    case 'tire':
      chosen = palette.tire;
      break;
    case 'wheel':
    case 'rim_fl':
    case 'rim_fr':
    case 'rim_rl':
    case 'rim_rr':
      chosen = palette.rim;
      break;
    case 'brake':
      chosen = palette.brakeRotor;
      break;
    case 'chrome':
      chosen = palette.chrome;
      break;
    case 'metal':
    case 'steering_metal':
      chosen = palette.satinMetal;
      break;
    case 'plastic_gray':
    case 'grills':
    case 'wipers':
      chosen = palette.matteTrim;
      break;
    case 'leather':
    case 'interior_light':
    case 'steering_leather':
    case 'steering_column':
    case 'nuts':
      chosen = palette.interiorDark;
      break;
    case 'interior_dark':
      chosen = palette.interiorLight;
      break;
    case 'trim':
    case 'steering_trim':
      chosen = palette.leatherRed;
      break;
    case 'carpet':
      chosen = palette.carpet;
      break;
    case 'carbon_fibre_trim':
    case 'carbon fibre':
    case 'steering_carbon':
      chosen = palette.carbonFiber;
      break;
    case 'yellow_trim':
    case 'centre':
    case 'steering_centre':
      chosen = palette.badgeYellow;
      break;
    case 'blue':
      chosen = palette.badgeBlue;
      break;
    default: {
      // Fallback by original material name
      if (origName === 'Body_Color') chosen = palette.bodyPaint;
      else if (origName === 'Glass_Gray') {
        chosen = palette.glass;
        castsShadow = false;
      } else if (origName === 'Projector_Glass') {
        chosen = palette.headlightLens;
        castsShadow = false;
      } else if (origName === 'Taillight_Glass') chosen = palette.taillight;
      else if (origName === 'Tires') chosen = palette.tire;
      else if (origName === 'metal_chrome') chosen = palette.chrome;
      else if (origName === 'Carbon_Fiber') chosen = palette.carbonFiber;
      else if (origName === 'Ferrari_Yellow') chosen = palette.badgeYellow;
      else chosen = palette.interiorDark;
      break;
    }
  }

  mesh.material = chosen;
  mesh.castShadow = castsShadow;
  mesh.receiveShadow = true;
}

function createHeadlights(
  chassisGroup: THREE.Group,
  leftAnchor: THREE.Vector3,
  rightAnchor: THREE.Vector3
): [THREE.SpotLight, THREE.SpotLight] {
  const anchors = [leftAnchor, rightAnchor];
  const names = ['headlight_left', 'headlight_right'];
  const targetOffsets = [0.11, -0.11];

  const lights: THREE.SpotLight[] = [];
  for (let i = 0; i < 2; i++) {
    const anchor = anchors[i];
    const spot = new THREE.SpotLight(
      0xffe9c4,
      HEADLIGHT_INTENSITY,
      42,
      0.52,
      0.75,
      2
    );
    spot.name = names[i];
    spot.castShadow = false; // Headlights must never cast shadows
    spot.position.copy(anchor);
    spot.target.position.set(anchor.x - targetOffsets[i], -0.25, 22.0);
    chassisGroup.add(spot);
    chassisGroup.add(spot.target);
    lights.push(spot);
  }

  return [lights[0], lights[1]];
}

function measureSymmetricSides(
  targetObj: THREE.Object3D | undefined,
  chassisGroup: THREE.Group,
  fallbackLeft: THREE.Vector3,
  fallbackRight: THREE.Vector3,
  useFrontFace: boolean
): [THREE.Vector3, THREE.Vector3] {
  if (!targetObj) {
    return [fallbackLeft.clone(), fallbackRight.clone()];
  }

  chassisGroup.updateMatrixWorld(true);
  const invChassis = new THREE.Matrix4().copy(chassisGroup.matrixWorld).invert();
  const toChassis = new THREE.Matrix4();
  const v = new THREE.Vector3();
  const leftBox = new THREE.Box3();
  const rightBox = new THREE.Box3();

  targetObj.traverse((node) => {
    if (!(node instanceof THREE.Mesh)) return;
    const posAttr = node.geometry.getAttribute('position');
    if (!posAttr) return;
    toChassis.multiplyMatrices(invChassis, node.matrixWorld);
    for (let i = 0; i < posAttr.count; i++) {
      v.fromBufferAttribute(posAttr, i).applyMatrix4(toChassis);
      if (v.x > 0.05) {
        leftBox.expandByPoint(v);
      } else if (v.x < -0.05) {
        rightBox.expandByPoint(v);
      }
    }
  });

  const left = fallbackLeft.clone();
  const right = fallbackRight.clone();
  if (!leftBox.isEmpty()) {
    leftBox.getCenter(left);
    left.z = useFrontFace ? leftBox.max.z - 0.04 : leftBox.min.z - 0.035;
  }
  if (!rightBox.isEmpty()) {
    rightBox.getCenter(right);
    right.z = useFrontFace ? rightBox.max.z - 0.04 : rightBox.min.z - 0.035;
  }
  return [left, right];
}

function createBrakeGlowTexture(): THREE.CanvasTexture {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const img = ctx.createImageData(size, size);
    const data = img.data;
    const half = size * 0.5;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const dx = (x + 0.5 - half) / half;
        const dy = (y + 0.5 - half) / half;
        const r = Math.sqrt(dx * dx + dy * dy);
        const edgeFade = Math.max(0, 1 - Math.min(1, r));
        const glow = Math.exp(-r * r * 4.8) * edgeFade;
        const idx = (y * size + x) * 4;
        data[idx] = 255;
        data[idx + 1] = 255;
        data[idx + 2] = 255;
        data[idx + 3] = Math.round(glow * 255);
      }
    }
    ctx.putImageData(img, 0, 0);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function createBrakeHalos(
  chassisGroup: THREE.Group,
  leftAnchor: THREE.Vector3,
  rightAnchor: THREE.Vector3
): {
  sprites: [THREE.Sprite, THREE.Sprite];
  materials: [THREE.SpriteMaterial, THREE.SpriteMaterial];
} {
  const tex = createBrakeGlowTexture();
  const makeMat = () =>
    new THREE.SpriteMaterial({
      name: 'Car_Brakelight_Halo',
      map: tex,
      color: new THREE.Color('#ff2216'),
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      depthTest: true,
      opacity: 0.0,
    });

  const leftMat = makeMat();
  const leftSprite = new THREE.Sprite(leftMat);
  leftSprite.name = 'brakelight_halo_left';
  leftSprite.position.copy(leftAnchor);
  leftSprite.scale.set(0.46, 0.25, 1.0);
  leftSprite.visible = false;
  chassisGroup.add(leftSprite);

  const rightMat = makeMat();
  const rightSprite = new THREE.Sprite(rightMat);
  rightSprite.name = 'brakelight_halo_right';
  rightSprite.position.copy(rightAnchor);
  rightSprite.scale.set(0.46, 0.25, 1.0);
  rightSprite.visible = false;
  chassisGroup.add(rightSprite);

  return {
    sprites: [leftSprite, rightSprite],
    materials: [leftMat, rightMat],
  };
}

export class CarController implements CarModule {
  public readonly root: THREE.Group;
  public readonly metrics: CarMetrics;
  public readonly materials: THREE.Material[];

  private readonly palette: CarMaterialPalette;
  private readonly reflectionTargets: THREE.MeshStandardMaterial[];
  private readonly wheels: [WheelRig, WheelRig, WheelRig, WheelRig];
  private readonly headlights: [THREE.SpotLight, THREE.SpotLight];
  private readonly brakeHalos: [THREE.Sprite, THREE.Sprite];
  private readonly brakeHaloMaterials: [THREE.SpriteMaterial, THREE.SpriteMaterial];

  private constructor(
    root: THREE.Group,
    metrics: CarMetrics,
    palette: CarMaterialPalette,
    wheels: [WheelRig, WheelRig, WheelRig, WheelRig],
    headlights: [THREE.SpotLight, THREE.SpotLight],
    brakeHalos: [THREE.Sprite, THREE.Sprite],
    brakeHaloMaterials: [THREE.SpriteMaterial, THREE.SpriteMaterial]
  ) {
    this.root = root;
    this.metrics = metrics;
    this.palette = palette;
    this.reflectionTargets = [
      palette.bodyPaint,
      palette.glass,
      palette.chrome,
      palette.rim,
    ];
    this.materials = palette.all;
    this.wheels = wheels;
    this.headlights = headlights;
    this.brakeHalos = brakeHalos;
    this.brakeHaloMaterials = brakeHaloMaterials;
  }

  public static async load(): Promise<CarController> {
    const dracoLoader = new DRACOLoader();
    dracoLoader.setDecoderPath(DRACO_DECODER_PATH);
    const gltfLoader = new GLTFLoader();
    gltfLoader.setDRACOLoader(dracoLoader);

    const gltf = await gltfLoader.loadAsync(SPORTS_CAR_GLB_URL).finally(() => {
      dracoLoader.dispose();
    });

    const palette = createCarMaterials();

    // Stage the raw GLB scene so we can reorient (+Z forward, +X left), scale, and ground it
    const stagingRoot = new THREE.Group();
    const modelScene = gltf.scene;
    stagingRoot.add(modelScene);

    // Raw ferrari.glb faces -Z with left at -X; rotating Math.PI around +Y puts front at +Z and left at +X
    modelScene.rotation.y = Math.PI;
    stagingRoot.updateMatrixWorld(true);

    // Upgrade every mesh material before measuring/re-parenting
    modelScene.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        assignMeshMaterial(obj, palette);
      }
    });

    // Normalize overall length to ~4.53m based on the body mesh
    const bodyObj = modelScene.getObjectByName('body') ?? modelScene;
    const rawBodyBox = new THREE.Box3().setFromObject(bodyObj);
    const rawLength = rawBodyBox.max.z - rawBodyBox.min.z;
    const scaleFactor = rawLength > 0.1 ? TARGET_CAR_LENGTH_M / rawLength : 1.0;
    modelScene.scale.multiplyScalar(scaleFactor);
    stagingRoot.updateMatrixWorld(true);

    // Ground the lowest tire bottom to y = 0 in stagingRoot space
    let minTireY = Infinity;
    for (const wName of WHEEL_NODE_NAMES) {
      const wNode = modelScene.getObjectByName(wName);
      const tireObj = wNode?.getObjectByName('tire') ?? wNode;
      if (tireObj) {
        const tBox = new THREE.Box3().setFromObject(tireObj);
        if (tBox.min.y < minTireY) {
          minTireY = tBox.min.y;
        }
      }
    }
    if (Number.isFinite(minTireY)) {
      modelScene.position.y -= minTireY;
    }
    stagingRoot.updateMatrixWorld(true);

    // Build final root hierarchy centered at Rapier chassisBody origin (0, 0, 0)
    const root = new THREE.Group();
    root.name = 'SportsCarRoot';

    const chassisGroup = new THREE.Group();
    chassisGroup.name = 'CarChassisGroup';
    root.add(chassisGroup);

    // Measure chassis bounding box excluding wheels
    const chassisBox = new THREE.Box3();
    const wheelNodeSet = new Set<THREE.Object3D>();
    for (const wName of WHEEL_NODE_NAMES) {
      const wNode = modelScene.getObjectByName(wName);
      if (wNode) {
        wheelNodeSet.add(wNode);
      }
    }

    const collectChassisBounds = (obj: THREE.Object3D): void => {
      if (wheelNodeSet.has(obj)) return;
      if (obj instanceof THREE.Mesh) {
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

    // Attach chassis nodes while chassisGroup is at y=0 so world transforms stay exact
    const mainNode = modelScene.getObjectByName('main');
    const steeringNode = modelScene.getObjectByName('steering_wheel');
    if (mainNode) chassisGroup.attach(mainNode);
    if (steeringNode) chassisGroup.attach(steeringNode);

    // Re-parent any remaining non-wheel children cleanly
    for (const leftover of [...modelScene.children]) {
      if (!wheelNodeSet.has(leftover)) {
        chassisGroup.attach(leftover);
      }
    }

    // Re-parent each wheel into [suspensionGroup -> steerPivot -> spinPivot -> wheelMeshes]
    const wheelRigs: WheelRig[] = [];
    const wheelPositions: Vec3[] = [];
    let radiusSum = 0;
    let radiusCount = 0;

    for (let i = 0; i < 4; i++) {
      const wName = WHEEL_NODE_NAMES[i];
      const wheelNode = modelScene.getObjectByName(wName);

      const suspensionGroup = new THREE.Group();
      suspensionGroup.name = `wheel_suspension_${i}`;
      const steerPivot = new THREE.Group();
      steerPivot.name = `wheel_steer_${i}`;
      const spinPivot = new THREE.Group();
      spinPivot.name = `wheel_spin_${i}`;

      root.add(suspensionGroup);
      suspensionGroup.add(steerPivot);
      steerPivot.add(spinPivot);

      let wx = i === 0 || i === 2 ? 0.83 : -0.83;
      let wy = 0.358;
      let wz = i < 2 ? 1.155 : -1.495;
      let wheelRadius = 0.358;

      if (wheelNode) {
        const tireMesh = wheelNode.getObjectByName('tire') ?? wheelNode;
        const tireBox = new THREE.Box3().setFromObject(tireMesh);
        const tireCenter = tireBox.getCenter(new THREE.Vector3());
        const tireSize = tireBox.getSize(new THREE.Vector3());

        // Align individual tire bottom flush to y = 0 if a few mm off in source GLB
        if (Math.abs(tireBox.min.y) > 0.0005 && Math.abs(tireBox.min.y) < 0.02) {
          wheelNode.position.y -= tireBox.min.y / scaleFactor;
          stagingRoot.updateMatrixWorld(true);
          tireBox.setFromObject(tireMesh);
          tireBox.getCenter(tireCenter);
        }

        wx = tireCenter.x;
        wy = tireCenter.y;
        wz = tireCenter.z;
        wheelRadius = tireSize.y * 0.5;
        radiusSum += wheelRadius;
        radiusCount += 1;

        // Place suspensionGroup at wy (before chassisVisualOffsetY) so attach() centers meshes at (0,0,0)
        suspensionGroup.position.set(wx, wy, wz);
        root.updateMatrixWorld(true);

        for (const child of [...wheelNode.children]) {
          spinPivot.attach(child);
        }

        // Mount non-spinning brake caliper on steerPivot straddling the brake rotor
        const brakeMesh = spinPivot.getObjectByName('brake');
        if (brakeMesh) {
          spinPivot.updateMatrixWorld(true);
          const rotorBox = new THREE.Box3().setFromObject(brakeMesh);
          const rotorCenter = rotorBox.getCenter(new THREE.Vector3());
          const rotorSize = rotorBox.getSize(new THREE.Vector3());
          const rotorRadius = rotorSize.y * 0.5;
          const caliper = createBrakeCaliperMesh(
            palette.brakeCaliper,
            rotorRadius,
            i < 2
          );
          caliper.position.set(rotorCenter.x - wx, 0, 0);
          steerPivot.add(caliper);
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

      // Suspension hardpoint in chassisBody-local space (root origin = chassis center)
      wheelPositions.push({
        x: wx,
        y: restLocalY + SUSPENSION_REST_LENGTH_M,
        z: wz,
      });
    }

    // Shift chassisGroup down by chassisVisualOffsetY so chassis center aligns with root (0, 0, 0)
    chassisGroup.position.y = chassisVisualOffsetY;
    root.updateMatrixWorld(true);

    const avgWheelRadius = radiusCount > 0 ? radiusSum / radiusCount : 0.358;

    // Measure exact headlight & brake-light cluster positions on the loaded GLB
    const headlightObj =
      chassisGroup.getObjectByName('lights') ??
      chassisGroup.getObjectByName('leds');
    const [hlLeft, hlRight] = measureSymmetricSides(
      headlightObj,
      chassisGroup,
      new THREE.Vector3(0.66, 0.62, 1.88),
      new THREE.Vector3(-0.66, 0.62, 1.88),
      true
    );

    const brakeObj =
      chassisGroup.getObjectByName('brakes') ??
      chassisGroup.getObjectByName('lights_red');
    const [blLeft, blRight] = measureSymmetricSides(
      brakeObj,
      chassisGroup,
      new THREE.Vector3(0.66, 0.74, -2.1),
      new THREE.Vector3(-0.66, 0.74, -2.1),
      false
    );

    const headlights = createHeadlights(chassisGroup, hlLeft, hlRight);
    const brakeHalos = createBrakeHalos(chassisGroup, blLeft, blRight);

    const metrics: CarMetrics = {
      chassisHalfExtents: {
        x: chassisSize.x * 0.5,
        y: chassisSize.y * 0.5,
        z: chassisSize.z * 0.5,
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

    return new CarController(
      root,
      metrics,
      palette,
      [wheelRigs[0], wheelRigs[1], wheelRigs[2], wheelRigs[3]],
      headlights,
      brakeHalos.sprites,
      brakeHalos.materials
    );
  }

  public setReflectionMap(envMap: THREE.Texture | null): void {
    for (let i = 0; i < this.reflectionTargets.length; i++) {
      const mat = this.reflectionTargets[i];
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

  public update(state: CarVisualState, dt: number): void {
    this.root.position.copy(state.position);
    this.root.quaternion.copy(state.quaternion);

    // Front wheels steer around +Y (+ angle = turn left / CCW)
    this.wheels[0].steerPivot.rotation.y = state.wheelSteerAngle;
    this.wheels[1].steerPivot.rotation.y = state.wheelSteerAngle;

    // All 4 wheels translate vertically by suspension offset and spin around +X (forward = +X rot)
    for (let i = 0; i < 4; i++) {
      const rig = this.wheels[i];
      rig.suspensionGroup.position.y =
        rig.restLocalY + state.wheelSuspensionOffsets[i];
      rig.spinPivot.rotation.x = state.wheelSpinAngles[i];
    }

    // Headlights, volumetric beams & DRLs
    const hlVisible = state.headlightsOn;
    const targetHlIntensity = hlVisible ? HEADLIGHT_INTENSITY : 0;
    for (let i = 0; i < 2; i++) {
      const spot = this.headlights[i];
      spot.visible = hlVisible;
      spot.intensity = targetHlIntensity;
    }

    const alpha = dt > 0 ? 1 - Math.exp(-24 * dt) : 1;

    const targetLensEmissive = hlVisible ? 1.35 : 0.05;
    const targetDrlEmissive = hlVisible ? 0.9 : 0.25;
    this.palette.headlightLens.emissiveIntensity +=
      (targetLensEmissive - this.palette.headlightLens.emissiveIntensity) * alpha;
    this.palette.drlLed.emissiveIntensity +=
      (targetDrlEmissive - this.palette.drlLed.emissiveIntensity) * alpha;

    // Taillights, brake lights & soft optical brake-light halos
    const targetBrakeEmissive = state.isBraking ? 3.1 : 0.65;
    const targetTailEmissive = state.isBraking ? 1.25 : 0.65;
    this.palette.brakelight.emissiveIntensity +=
      (targetBrakeEmissive - this.palette.brakelight.emissiveIntensity) * alpha;
    this.palette.taillight.emissiveIntensity +=
      (targetTailEmissive - this.palette.taillight.emissiveIntensity) * alpha;

    const targetHaloOpacity = state.isBraking ? 0.42 : 0.0;
    for (let i = 0; i < 2; i++) {
      const mat = this.brakeHaloMaterials[i];
      mat.opacity += (targetHaloOpacity - mat.opacity) * alpha;
      this.brakeHalos[i].visible = mat.opacity > 0.005;
    }

    // Reverse lights
    const targetReverseEmissive = state.isReversing ? 1.2 : 0.0;
    this.palette.reverseLight.emissiveIntensity +=
      (targetReverseEmissive - this.palette.reverseLight.emissiveIntensity) * alpha;
  }
}
