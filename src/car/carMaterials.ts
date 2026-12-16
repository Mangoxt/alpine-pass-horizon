import * as THREE from 'three';

export interface CarMaterialPalette {
  bodyPaint: THREE.MeshPhysicalMaterial;
  glass: THREE.MeshPhysicalMaterial;
  tire: THREE.MeshStandardMaterial;
  rim: THREE.MeshStandardMaterial;
  brakeRotor: THREE.MeshStandardMaterial;
  brakeCaliper: THREE.MeshStandardMaterial;
  chrome: THREE.MeshStandardMaterial;
  interiorDark: THREE.MeshStandardMaterial;
  interiorLight: THREE.MeshStandardMaterial;
  leatherRed: THREE.MeshStandardMaterial;
  carpet: THREE.MeshStandardMaterial;
  matteTrim: THREE.MeshStandardMaterial;
  carbonFiber: THREE.MeshPhysicalMaterial;
  satinMetal: THREE.MeshStandardMaterial;
  badgeYellow: THREE.MeshStandardMaterial;
  badgeBlue: THREE.MeshStandardMaterial;
  headlightLens: THREE.MeshPhysicalMaterial;
  drlLed: THREE.MeshStandardMaterial;
  taillight: THREE.MeshPhysicalMaterial;
  brakelight: THREE.MeshPhysicalMaterial;
  steeringLed: THREE.MeshStandardMaterial;
  reverseLight: THREE.MeshStandardMaterial;
  all: THREE.Material[];
}

function createSeededRandom(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function configureTexture(
  canvas: HTMLCanvasElement,
  colorSpace: THREE.ColorSpace,
  repeatX = 1,
  repeatY = 1,
  anisotropy = 8
): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  tex.colorSpace = colorSpace;
  tex.anisotropy = anisotropy;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Generates tileable metallic flake micro-normal and micro-roughness maps (512x512)
 * for automotive clearcoat base paint.
 */
function createMetallicFlakeMaps(): {
  normalMap: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
} {
  const size = 512;
  const normCanvas = document.createElement('canvas');
  normCanvas.width = size;
  normCanvas.height = size;
  const nCtx = normCanvas.getContext('2d');

  const roughCanvas = document.createElement('canvas');
  roughCanvas.width = size;
  roughCanvas.height = size;
  const rCtx = roughCanvas.getContext('2d');

  if (!nCtx || !rCtx) {
    return {
      normalMap: configureTexture(normCanvas, THREE.NoColorSpace, 14, 14, 16),
      roughnessMap: configureTexture(roughCanvas, THREE.NoColorSpace, 14, 14, 16),
    };
  }

  const nImg = nCtx.createImageData(size, size);
  const rImg = rCtx.createImageData(size, size);
  const nData = nImg.data;
  const rData = rImg.data;
  const rand = createSeededRandom(45811);

  for (let i = 0; i < size * size; i++) {
    const idx = i * 4;
    const flakeRoll = rand();
    const isBrightFlake = flakeRoll > 0.62;
    const isSubFlake = flakeRoll > 0.28;
    const strength = isBrightFlake ? 24 : isSubFlake ? 11 : 3;
    const nx = 128 + (rand() - 0.5) * 2 * strength;
    const ny = 128 + (rand() - 0.5) * 2 * strength;
    nData[idx] = Math.max(0, Math.min(255, Math.round(nx)));
    nData[idx + 1] = Math.max(0, Math.min(255, Math.round(ny)));
    nData[idx + 2] = isBrightFlake ? 244 : 252;
    nData[idx + 3] = 255;

    // Subtle per-flake roughness sparkle (0.82..1.0 multiplier on base roughness)
    const rByte = isBrightFlake
      ? Math.round(206 + rand() * 22)
      : Math.round(230 + rand() * 25);
    rData[idx] = rByte;
    rData[idx + 1] = rByte;
    rData[idx + 2] = rByte;
    rData[idx + 3] = 255;
  }

  nCtx.putImageData(nImg, 0, 0);
  rCtx.putImageData(rImg, 0, 0);
  return {
    normalMap: configureTexture(normCanvas, THREE.NoColorSpace, 14, 14, 16),
    roughnessMap: configureTexture(roughCanvas, THREE.NoColorSpace, 14, 14, 16),
  };
}

/**
 * Generates tire tread + sidewall normal and roughness maps (1024x1024).
 * Uses height-field finite differences to produce crisp tangent-space normals.
 */
function createTireMaps(): {
  normalMap: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
} {
  const size = 1024;
  const heightField = new Float32Array(size * size);
  const rand = createSeededRandom(91036);

  const roughCanvas = document.createElement('canvas');
  roughCanvas.width = size;
  roughCanvas.height = size;
  const rCtx = roughCanvas.getContext('2d');
  const rImg = rCtx ? rCtx.createImageData(size, size) : null;

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      // Circumferential main rain grooves + angled lateral sipes + shoulder ribs + rubber grain
      const grooveBand =
        Math.exp(-Math.pow((u - 0.24) / 0.024, 2)) +
        Math.exp(-Math.pow((u - 0.5) / 0.022, 2)) +
        Math.exp(-Math.pow((u - 0.76) / 0.024, 2));

      const sipePhase = (v * 42 + Math.abs(u - 0.5) * 9.5) % 1;
      const sipe = sipePhase < 0.16 && u > 0.16 && u < 0.84 ? 0.65 : 0.0;
      const sidewallRibs =
        u < 0.16 || u > 0.84
          ? 0.24 * Math.sin(v * Math.PI * 2 * 56) +
            0.18 * Math.sin(u * Math.PI * 2 * 22) +
            0.12 * Math.exp(-Math.pow((Math.min(u, 1 - u) - 0.08) / 0.015, 2))
          : 0;

      const microGrain = (rand() - 0.5) * 0.08;
      const h = 1.0 - Math.min(0.9, grooveBand * 0.75 + sipe * 0.45) + sidewallRibs + microGrain;
      heightField[y * size + x] = h;

      if (rImg) {
        const idx = (y * size + x) * 4;
        // Grooves are slightly more matte/dusty, tread blocks slightly smoother rubber
        const roughVal = Math.round(
          Math.max(175, Math.min(245, 212 + (grooveBand * 22 + sipe * 14) + (rand() - 0.5) * 14))
        );
        rImg.data[idx] = roughVal;
        rImg.data[idx + 1] = roughVal;
        rImg.data[idx + 2] = roughVal;
        rImg.data[idx + 3] = 255;
      }
    }
  }

  const normCanvas = document.createElement('canvas');
  normCanvas.width = size;
  normCanvas.height = size;
  const nCtx = normCanvas.getContext('2d');
  if (nCtx) {
    const nImg = nCtx.createImageData(size, size);
    const strength = 2.6;
    for (let y = 0; y < size; y++) {
      const ym = (y - 1 + size) % size;
      const yp = (y + 1) % size;
      for (let x = 0; x < size; x++) {
        const xm = (x - 1 + size) % size;
        const xp = (x + 1) % size;
        const dx = (heightField[y * size + xp] - heightField[y * size + xm]) * strength;
        const dy = (heightField[yp * size + x] - heightField[ym * size + x]) * strength;
        const nz = 1.0;
        const invLen = 1 / Math.sqrt(dx * dx + dy * dy + nz * nz);
        const idx = (y * size + x) * 4;
        nImg.data[idx] = Math.round((-dx * invLen * 0.5 + 0.5) * 255);
        nImg.data[idx + 1] = Math.round((-dy * invLen * 0.5 + 0.5) * 255);
        nImg.data[idx + 2] = Math.round((nz * invLen * 0.5 + 0.5) * 255);
        nImg.data[idx + 3] = 255;
      }
    }
    nCtx.putImageData(nImg, 0, 0);
  }

  if (rCtx && rImg) {
    rCtx.putImageData(rImg, 0, 0);
  }

  return {
    normalMap: configureTexture(normCanvas, THREE.NoColorSpace, 2, 2, 16),
    roughnessMap: configureTexture(roughCanvas, THREE.NoColorSpace, 2, 2, 16),
  };
}

/**
 * Generates radial brushed alloy / grooved steel rotor normal + roughness maps (512x512).
 */
function createBrushedMetalMaps(
  seed: number,
  ringFreq: number,
  normalStrength: number,
  baseRoughByte: number
): {
  normalMap: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
} {
  const size = 512;
  const half = size * 0.5;
  const heightField = new Float32Array(size * size);
  const rand = createSeededRandom(seed);

  // Precompute deterministic angular & radial noise tables for clean concentric streaks
  const radialNoise = new Float32Array(size);
  for (let i = 0; i < size; i++) {
    radialNoise[i] = rand() - 0.5;
  }

  const roughCanvas = document.createElement('canvas');
  roughCanvas.width = size;
  roughCanvas.height = size;
  const rCtx = roughCanvas.getContext('2d');
  const rImg = rCtx ? rCtx.createImageData(size, size) : null;

  for (let y = 0; y < size; y++) {
    const dy = (y - half) / half;
    for (let x = 0; x < size; x++) {
      const dx = (x - half) / half;
      const r = Math.sqrt(dx * dx + dy * dy);
      const rIdx = Math.min(size - 1, Math.floor(r * (size * 0.7)));
      const groove = Math.sin(r * Math.PI * 2 * ringFreq) * 0.35;
      const streak = radialNoise[rIdx] * 0.55 + (rand() - 0.5) * 0.1;
      heightField[y * size + x] = groove + streak;

      if (rImg) {
        const idx = (y * size + x) * 4;
        const val = Math.max(
          40,
          Math.min(255, Math.round(baseRoughByte + groove * 24 + radialNoise[rIdx] * 28))
        );
        rImg.data[idx] = val;
        rImg.data[idx + 1] = val;
        rImg.data[idx + 2] = val;
        rImg.data[idx + 3] = 255;
      }
    }
  }

  const normCanvas = document.createElement('canvas');
  normCanvas.width = size;
  normCanvas.height = size;
  const nCtx = normCanvas.getContext('2d');
  if (nCtx) {
    const nImg = nCtx.createImageData(size, size);
    for (let y = 0; y < size; y++) {
      const ym = Math.max(0, y - 1);
      const yp = Math.min(size - 1, y + 1);
      for (let x = 0; x < size; x++) {
        const xm = Math.max(0, x - 1);
        const xp = Math.min(size - 1, x + 1);
        const ddx = (heightField[y * size + xp] - heightField[y * size + xm]) * normalStrength;
        const ddy = (heightField[yp * size + x] - heightField[ym * size + x]) * normalStrength;
        const invLen = 1 / Math.sqrt(ddx * ddx + ddy * ddy + 1.0);
        const idx = (y * size + x) * 4;
        nImg.data[idx] = Math.round((-ddx * invLen * 0.5 + 0.5) * 255);
        nImg.data[idx + 1] = Math.round((-ddy * invLen * 0.5 + 0.5) * 255);
        nImg.data[idx + 2] = Math.round((invLen * 0.5 + 0.5) * 255);
        nImg.data[idx + 3] = 255;
      }
    }
    nCtx.putImageData(nImg, 0, 0);
  }

  if (rCtx && rImg) {
    rCtx.putImageData(rImg, 0, 0);
  }

  return {
    normalMap: configureTexture(normCanvas, THREE.NoColorSpace, 1, 1, 16),
    roughnessMap: configureTexture(roughCanvas, THREE.NoColorSpace, 1, 1, 16),
  };
}

/**
 * Generates a subtle 2x2 twill carbon-fiber weave normal map (512x512).
 */
function createCarbonWeaveNormalMap(): THREE.CanvasTexture {
  const size = 512;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return configureTexture(canvas, THREE.NoColorSpace, 12, 12);
  }

  const height = new Float32Array(size * size);
  const cells = 32;
  const cellPx = size / cells;

  for (let y = 0; y < size; y++) {
    const cy = Math.floor(y / cellPx);
    const ly = (y % cellPx) / cellPx;
    for (let x = 0; x < size; x++) {
      const cx = Math.floor(x / cellPx);
      const lx = (x % cellPx) / cellPx;
      const twill = ((cx + cy) % 4) < 2;
      const arch = twill
        ? Math.sin(lx * Math.PI) * 0.8 + Math.sin(ly * Math.PI) * 0.2
        : Math.sin(ly * Math.PI) * 0.8 + Math.sin(lx * Math.PI) * 0.2;
      height[y * size + x] = arch;
    }
  }

  const img = ctx.createImageData(size, size);
  const strength = 1.3;
  for (let y = 0; y < size; y++) {
    const ym = (y - 1 + size) % size;
    const yp = (y + 1) % size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const dx = (height[y * size + xp] - height[y * size + xm]) * strength;
      const dy = (height[yp * size + x] - height[ym * size + x]) * strength;
      const invLen = 1 / Math.sqrt(dx * dx + dy * dy + 1.0);
      const idx = (y * size + x) * 4;
      img.data[idx] = Math.round((-dx * invLen * 0.5 + 0.5) * 255);
      img.data[idx + 1] = Math.round((-dy * invLen * 0.5 + 0.5) * 255);
      img.data[idx + 2] = Math.round((invLen * 0.5 + 0.5) * 255);
      img.data[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return configureTexture(canvas, THREE.NoColorSpace, 12, 12);
}

export function createCarMaterials(): CarMaterialPalette {
  const flakeMaps = createMetallicFlakeMaps();
  const tireMaps = createTireMaps();
  const rimMaps = createBrushedMetalMaps(7712, 64, 1.1, 195);
  const rotorMaps = createBrushedMetalMaps(3309, 110, 1.85, 210);
  const carbonNormal = createCarbonWeaveNormalMap();

  const bodyPaint = new THREE.MeshPhysicalMaterial({
    name: 'Car_BodyPaint_RossoCorsa',
    color: new THREE.Color('#8c0e12'),
    metalness: 0.78,
    roughness: 0.19,
    clearcoat: 1.0,
    clearcoatRoughness: 0.035,
    ior: 1.5,
    normalMap: flakeMaps.normalMap,
    normalScale: new THREE.Vector2(0.048, 0.048),
    roughnessMap: flakeMaps.roughnessMap,
    envMapIntensity: 1.38,
  });

  const glass = new THREE.MeshPhysicalMaterial({
    name: 'Car_Glass_Tint',
    color: new THREE.Color('#141b1f'),
    roughness: 0.035,
    metalness: 0.06,
    opacity: 0.58,
    transparent: true,
    clearcoat: 1.0,
    clearcoatRoughness: 0.02,
    reflectivity: 0.96,
    ior: 1.52,
    depthWrite: false,
    envMapIntensity: 1.5,
  });

  const tire = new THREE.MeshStandardMaterial({
    name: 'Car_Tire_Rubber',
    color: new THREE.Color('#1c1d20'),
    roughness: 0.84,
    metalness: 0.02,
    normalMap: tireMaps.normalMap,
    normalScale: new THREE.Vector2(0.78, 0.78),
    roughnessMap: tireMaps.roughnessMap,
    envMapIntensity: 0.75,
  });

  const rim = new THREE.MeshStandardMaterial({
    name: 'Car_Rim_BrushedAlloy',
    color: new THREE.Color('#c8ccd2'),
    metalness: 0.94,
    roughness: 0.20,
    normalMap: rimMaps.normalMap,
    normalScale: new THREE.Vector2(0.28, 0.28),
    roughnessMap: rimMaps.roughnessMap,
    envMapIntensity: 1.35,
  });

  const brakeRotor = new THREE.MeshStandardMaterial({
    name: 'Car_Brake_GroovedRotor',
    color: new THREE.Color('#9ba0a6'),
    metalness: 0.95,
    roughness: 0.34,
    normalMap: rotorMaps.normalMap,
    normalScale: new THREE.Vector2(0.45, 0.45),
    roughnessMap: rotorMaps.roughnessMap,
    envMapIntensity: 1.0,
  });

  const brakeCaliper = new THREE.MeshStandardMaterial({
    name: 'Car_Brake_Caliper',
    color: new THREE.Color('#b88918'),
    metalness: 0.35,
    roughness: 0.35,
    envMapIntensity: 1.0,
  });

  const chrome = new THREE.MeshStandardMaterial({
    name: 'Car_Chrome',
    color: new THREE.Color('#cfd4da'),
    metalness: 0.96,
    roughness: 0.12,
    envMapIntensity: 1.2,
  });

  const interiorDark = new THREE.MeshStandardMaterial({
    name: 'Car_Interior_Dark',
    color: new THREE.Color('#1e2024'),
    roughness: 0.78,
    metalness: 0.04,
    envMapIntensity: 0.65,
  });

  const interiorLight = new THREE.MeshStandardMaterial({
    name: 'Car_Interior_Satin',
    color: new THREE.Color('#34383f'),
    roughness: 0.65,
    metalness: 0.08,
    envMapIntensity: 0.75,
  });

  const leatherRed = new THREE.MeshStandardMaterial({
    name: 'Car_Leather_Red',
    color: new THREE.Color('#4a1818'),
    roughness: 0.72,
    metalness: 0.04,
    envMapIntensity: 0.7,
  });

  const carpet = new THREE.MeshStandardMaterial({
    name: 'Car_Carpet',
    color: new THREE.Color('#191a1d'),
    roughness: 0.92,
    metalness: 0.02,
    envMapIntensity: 0.5,
  });

  const matteTrim = new THREE.MeshStandardMaterial({
    name: 'Car_Matte_Trim',
    color: new THREE.Color('#1d1f23'),
    roughness: 0.72,
    metalness: 0.08,
    envMapIntensity: 0.75,
  });

  const carbonFiber = new THREE.MeshPhysicalMaterial({
    name: 'Car_CarbonFiber',
    color: new THREE.Color('#202226'),
    roughness: 0.34,
    metalness: 0.2,
    clearcoat: 0.55,
    clearcoatRoughness: 0.18,
    normalMap: carbonNormal,
    normalScale: new THREE.Vector2(0.28, 0.28),
    envMapIntensity: 0.95,
  });

  const satinMetal = new THREE.MeshStandardMaterial({
    name: 'Car_Satin_Metal',
    color: new THREE.Color('#5a5f66'),
    metalness: 0.82,
    roughness: 0.34,
    envMapIntensity: 0.95,
  });

  const badgeYellow = new THREE.MeshStandardMaterial({
    name: 'Car_Badge_Yellow',
    color: new THREE.Color('#c9a008'),
    metalness: 0.3,
    roughness: 0.28,
    envMapIntensity: 1.0,
  });

  const badgeBlue = new THREE.MeshStandardMaterial({
    name: 'Car_Badge_Blue',
    color: new THREE.Color('#1d5fa8'),
    metalness: 0.25,
    roughness: 0.35,
    envMapIntensity: 0.9,
  });

  const headlightLens = new THREE.MeshPhysicalMaterial({
    name: 'Car_Headlight_Lens',
    color: new THREE.Color('#fff6e5'),
    emissive: new THREE.Color('#ffe9c4'),
    emissiveIntensity: 1.35,
    roughness: 0.08,
    metalness: 0.05,
    clearcoat: 1.0,
    clearcoatRoughness: 0.04,
    transparent: true,
    opacity: 0.88,
    depthWrite: false,
    envMapIntensity: 1.1,
  });

  const drlLed = new THREE.MeshStandardMaterial({
    name: 'Car_Headlight_DRL',
    color: new THREE.Color('#f0e4cc'),
    emissive: new THREE.Color('#ffdca8'),
    emissiveIntensity: 0.9,
    roughness: 0.2,
    metalness: 0.1,
  });

  const taillight = new THREE.MeshPhysicalMaterial({
    name: 'Car_Taillight_Running',
    color: new THREE.Color('#420505'),
    emissive: new THREE.Color('#ff1a12'),
    emissiveIntensity: 0.65,
    roughness: 0.12,
    metalness: 0.05,
    clearcoat: 1.0,
    clearcoatRoughness: 0.06,
  });

  const brakelight = new THREE.MeshPhysicalMaterial({
    name: 'Car_Brakelight',
    color: new THREE.Color('#420505'),
    emissive: new THREE.Color('#ff1a12'),
    emissiveIntensity: 0.65,
    roughness: 0.12,
    metalness: 0.05,
    clearcoat: 1.0,
    clearcoatRoughness: 0.06,
  });

  const steeringLed = new THREE.MeshStandardMaterial({
    name: 'Car_Steering_LED',
    color: new THREE.Color('#3d0808'),
    emissive: new THREE.Color('#ff2218'),
    emissiveIntensity: 0.45,
    roughness: 0.25,
    metalness: 0.1,
  });

  const reverseLight = new THREE.MeshStandardMaterial({
    name: 'Car_ReverseLight',
    color: new THREE.Color('#cfd6df'),
    emissive: new THREE.Color('#ffffff'),
    emissiveIntensity: 0.0,
    roughness: 0.15,
    metalness: 0.1,
  });

  const all: THREE.Material[] = [
    bodyPaint,
    glass,
    tire,
    rim,
    brakeRotor,
    brakeCaliper,
    chrome,
    interiorDark,
    interiorLight,
    leatherRed,
    carpet,
    matteTrim,
    carbonFiber,
    satinMetal,
    badgeYellow,
    badgeBlue,
    headlightLens,
    drlLed,
    taillight,
    brakelight,
    steeringLed,
    reverseLight,
  ];

  return {
    bodyPaint,
    glass,
    tire,
    rim,
    brakeRotor,
    brakeCaliper,
    chrome,
    interiorDark,
    interiorLight,
    leatherRed,
    carpet,
    matteTrim,
    carbonFiber,
    satinMetal,
    badgeYellow,
    badgeBlue,
    headlightLens,
    drlLed,
    taillight,
    brakelight,
    steeringLed,
    reverseLight,
    all,
  };
}
