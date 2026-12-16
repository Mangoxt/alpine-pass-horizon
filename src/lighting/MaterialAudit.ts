import * as THREE from 'three';

const auditedMaterials = new WeakSet<THREE.Material>();

const CAR_NAME_HINT = /car|chassis|body|paint|rim|wheel|tire|caliper|brake|headlight|taillight|glass|windshield|window|interior|mirror|exhaust|grille|badge/i;

function isCarLikeMaterial(mat: THREE.Material, mesh: THREE.Mesh): boolean {
  if (mat instanceof THREE.MeshPhysicalMaterial) {
    if (mat.clearcoat > 0.08 || mat.transmission > 0.1 || mat.ior > 1.55) {
      return true;
    }
  }
  if (CAR_NAME_HINT.test(mat.name) || CAR_NAME_HINT.test(mesh.name)) {
    return true;
  }
  let parent = mesh.parent;
  while (parent) {
    if (CAR_NAME_HINT.test(parent.name)) {
      return true;
    }
    parent = parent.parent;
  }
  return false;
}

function isTransparentGlassOnly(materials: THREE.Material[]): boolean {
  return materials.every(
    (m) =>
      m.transparent &&
      m.opacity < 0.45 &&
      !(m instanceof THREE.MeshPhysicalMaterial && m.transmission > 0.5)
  );
}

function isVfxOrAdditiveOverlay(materials: THREE.Material[]): boolean {
  return materials.every(
    (m) =>
      (m as THREE.ShaderMaterial).isShaderMaterial === true ||
      (m.transparent && m.depthWrite === false && m.blending === THREE.AdditiveBlending)
  );
}

/**
 * Traverses all meshes under `root`, ensures realistic shadow flags,
 * calibrates MeshStandardMaterial / MeshPhysicalMaterial PBR values
 * (diffuse reflectance cap, natural saturation bounds, roughness floor,
 * balanced IBL envMapIntensity), and registers each lit material with CSM.
 */
export function auditAndCalibrateMaterials(
  root: THREE.Object3D,
  registerCSM: (mat: THREE.Material) => void
): void {
  const hsl = { h: 0, s: 0, l: 0 };

  root.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;

    const rawMaterials = Array.isArray(obj.material) ? obj.material : [obj.material];
    const materials = rawMaterials.filter((m): m is THREE.Material => Boolean(m));
    if (materials.length === 0) return;

    if (isVfxOrAdditiveOverlay(materials)) {
      obj.castShadow = false;
      obj.receiveShadow = false;
      return;
    }

    obj.receiveShadow = true;
    if (!isTransparentGlassOnly(materials) && obj.userData.noCastShadow !== true) {
      obj.castShadow = true;
    }

    for (const mat of materials) {
      if (mat instanceof THREE.MeshStandardMaterial && !auditedMaterials.has(mat)) {
        auditedMaterials.add(mat);

        const carMaterial = isCarLikeMaterial(mat, obj);

        // Enforce physically plausible roughness floor to prevent GGX specular aliasing
        if (mat.roughness < 0.04) {
          mat.roughness = 0.04;
        }

        // Prevent washed-out non-metal diffuse reflectance (> 0.80 linear luminance)
        const isTransmissionGlass =
          mat instanceof THREE.MeshPhysicalMaterial && mat.transmission > 0.2;
        if (mat.metalness < 0.5 && !isTransmissionGlass) {
          const lum =
            0.2126 * mat.color.r +
            0.7152 * mat.color.g +
            0.0722 * mat.color.b;
          if (lum > 0.80) {
            mat.color.multiplyScalar(0.80 / lum);
          }
        }

        // Clamp oversaturated natural albedos on non-car materials (terrain, foliage, rocks)
        if (!carMaterial && mat.metalness < 0.4 && mat.emissiveIntensity <= 0.1) {
          mat.color.getHSL(hsl, THREE.SRGBColorSpace);
          if (hsl.s > 0.62) {
            const clampedS = Math.min(0.70, 0.62 + (hsl.s - 0.62) * 0.25);
            mat.color.setHSL(hsl.h, clampedS, hsl.l, THREE.SRGBColorSpace);
          }
        }

        // Balance indirect IBL reflection intensity relative to scene.environmentIntensity
        if (
          carMaterial &&
          (mat.metalness > 0.5 ||
            (mat instanceof THREE.MeshPhysicalMaterial && mat.clearcoat > 0.1))
        ) {
          mat.envMapIntensity = THREE.MathUtils.clamp(mat.envMapIntensity ?? 1.0, 0.9, 1.35);
        } else if (mat.metalness < 0.25) {
          mat.envMapIntensity = Math.min(mat.envMapIntensity ?? 1.0, 1.0);
        } else {
          mat.envMapIntensity = THREE.MathUtils.clamp(mat.envMapIntensity ?? 1.0, 0.85, 1.15);
        }
      }

      registerCSM(mat);
    }
  });
}
