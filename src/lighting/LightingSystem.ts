import * as THREE from 'three';
import { RGBELoader } from 'three/addons/loaders/RGBELoader.js';
import { CSM } from 'three/addons/csm/CSM.js';
import { Lensflare, LensflareElement } from 'three/addons/objects/Lensflare.js';
import type { GraphicsQuality, LightingModule } from '../types/game';
import { assetUrl } from '../utils/assetUrl';
import { auditAndCalibrateMaterials } from './MaterialAudit';
import { PostProcessingPipeline } from './PostProcessing';

interface QualityPreset {
  shadowMapSize: number;
  cascades: number;
  shadowBias: number;
  normalBias: number;
  probeInterval: number;
}

const QUALITY_PRESETS: Record<GraphicsQuality, QualityPreset> = {
  low: {
    shadowMapSize: 1024,
    cascades: 2,
    shadowBias: -0.00045,
    normalBias: 0.032,
    probeInterval: 0,
  },
  medium: {
    shadowMapSize: 2048,
    cascades: 3,
    shadowBias: -0.00035,
    normalBias: 0.028,
    probeInterval: 0,
  },
  high: {
    shadowMapSize: 2048,
    cascades: 4,
    shadowBias: -0.0003,
    normalBias: 0.025,
    probeInterval: 16,
  },
  ultra: {
    shadowMapSize: 4096,
    cascades: 4,
    shadowBias: -0.00022,
    normalBias: 0.018,
    probeInterval: 8,
  },
};

/**
 * Exact measurements extracted from `public/assets/lighting/golden_hour.hdr`
 * (Poly Haven `qwantani_late_afternoon_puresky` 4K, 4096x2048).
 *
 * Brightest sun pixel centroid: col = 2458.54, row = 806.47
 * Equirectangular UV (RGBELoader flipY = true): u = 0.6003515, v = 0.6059735
 */
export const MEASURED_SUN_AZIMUTH_DEG = 36.12653855544266;
export const MEASURED_SUN_ELEVATION_DEG = 19.0752370034628;

/** Unit vector pointing TOWARD the sun in Three.js right-handed world space. */
export const MEASURED_SUN_DIRECTION = new THREE.Vector3(
  0.7633653545617252,
  0.3268094654587158,
  0.5571973696469145
).normalize();

/**
 * Average horizon linear-sRGB radiance measured at equirectangular v = 0.50..0.54
 * (raw HDR mean: [0.860051, 0.857324, 0.801727]), scaled by backgroundIntensity (0.92)
 * so FogExp2 blends seamlessly into the sky dome at the horizon.
 */
export const BACKGROUND_INTENSITY = 0.94;
export const ENVIRONMENT_INTENSITY = 0.62;

export const MEASURED_HORIZON_COLOR = new THREE.Color().setRGB(
  0.8600507385759468 * BACKGROUND_INTENSITY,
  0.8573240917849253 * BACKGROUND_INTENSITY,
  0.801727429929986 * BACKGROUND_INTENSITY,
  THREE.LinearSRGBColorSpace
);

export const FOG_DENSITY = 0.00125;

function isLitMaterial(mat: THREE.Material): boolean {
  const m = mat as Partial<THREE.MeshStandardMaterial> &
    Partial<THREE.MeshLambertMaterial> &
    Partial<THREE.MeshPhongMaterial> &
    Partial<THREE.MeshToonMaterial>;
  return Boolean(
    m.isMeshStandardMaterial ||
      m.isMeshLambertMaterial ||
      m.isMeshPhongMaterial ||
      m.isMeshToonMaterial
  );
}

function createSoftRadialTexture(
  size: number,
  falloffPower: number,
  ringStrength = 0
): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const imgData = ctx.createImageData(size, size);
    const data = imgData.data;
    const half = size * 0.5;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const dx = (x + 0.5 - half) / half;
        const dy = (y + 0.5 - half) / half;
        const r = Math.sqrt(dx * dx + dy * dy);
        const edgeFade = Math.max(0, 1 - Math.min(1, r));
        const radial = Math.exp(-r * r * falloffPower) * edgeFade;
        const ring =
          ringStrength > 0
            ? Math.exp(-Math.pow((r - 0.72) / 0.11, 2)) * ringStrength * edgeFade
            : 0;
        const v = Math.min(1, radial + ring);
        const idx = (y * size + x) * 4;
        data[idx] = 255;
        data[idx + 1] = 248;
        data[idx + 2] = 235;
        data[idx + 3] = Math.round(v * 255);
      }
    }
    ctx.putImageData(imgData, 0, 0);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

interface FlareElementEntry {
  texture: THREE.Texture;
  size: number;
  distance: number;
  color: THREE.Color;
}

function createMsaaSafeFlareRenderer(
  flareElements: FlareElementEntry[],
  sunDirection: THREE.Vector3
) {
  const geometry = new THREE.BufferGeometry();
  const positions = new Float32Array([
    -1, -1, 0,
    1, -1, 0,
    1, 1, 0,
    -1, 1, 0,
  ]);
  const uvs = new Float32Array([
    0, 0,
    1, 0,
    1, 1,
    0, 1,
  ]);
  geometry.setIndex([0, 1, 2, 0, 2, 3]);
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));

  const material = new THREE.RawShaderMaterial({
    name: 'MsaaSafeLensflareShader',
    uniforms: {
      tMap: { value: null as THREE.Texture | null },
      tDepth: { value: null as THREE.DepthTexture | null },
      hasDepth: { value: 0.0 },
      uColor: { value: new THREE.Color(1, 1, 1) },
      uScale: { value: new THREE.Vector2(1, 1) },
      uScreenPosition: { value: new THREE.Vector3(0, 0, 0) },
      uSunUV: { value: new THREE.Vector2(0.5, 0.5) },
      uSunElevationFade: { value: 1.0 },
    },
    vertexShader: /* glsl */ `
      precision highp float;

      uniform vec3 uScreenPosition;
      uniform vec2 uScale;
      uniform sampler2D tDepth;
      uniform float hasDepth;
      uniform vec2 uSunUV;
      uniform float uSunElevationFade;

      attribute vec3 position;
      attribute vec2 uv;

      varying vec2 vUV;
      varying float vVisibility;

      float sampleUnoccluded(vec2 sampleUv) {
        if (sampleUv.x < 0.0 || sampleUv.x > 1.0 || sampleUv.y < 0.0 || sampleUv.y > 1.0) {
          return 0.0;
        }
        float d = texture2D(tDepth, sampleUv).r;
        return step(0.9999, d);
      }

      void main() {
        vUV = uv;

        if (hasDepth < 0.5) {
          vVisibility = 0.0;
        } else {
          vec2 off = vec2(0.0035);
          float vis = sampleUnoccluded(uSunUV);
          vis += sampleUnoccluded(uSunUV + vec2(off.x, 0.0));
          vis += sampleUnoccluded(uSunUV - vec2(off.x, 0.0));
          vis += sampleUnoccluded(uSunUV + vec2(0.0, off.y));
          vis += sampleUnoccluded(uSunUV - vec2(0.0, off.y));
          vis *= 0.2;

          vec2 edge = abs(uSunUV * 2.0 - 1.0);
          float edgeFade = smoothstep(1.0, 0.85, max(edge.x, edge.y));
          vVisibility = vis * edgeFade * uSunElevationFade;
        }

        gl_Position = vec4(position.xy * uScale + uScreenPosition.xy, 0.0, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;

      uniform sampler2D tMap;
      uniform vec3 uColor;

      varying vec2 vUV;
      varying float vVisibility;

      void main() {
        vec4 texel = texture2D(tMap, vUV);
        float alpha = texel.a * vVisibility;
        if (alpha <= 0.001) discard;
        gl_FragColor = vec4(texel.rgb * uColor, alpha);
      }
    `,
    blending: THREE.AdditiveBlending,
    transparent: true,
    depthTest: false,
    depthWrite: false,
  });

  const quadMesh = new THREE.Mesh(geometry, material);
  const viewport = new THREE.Vector4();
  const posView = new THREE.Vector3();
  const posScreen = new THREE.Vector3();

  return {
    setDepthTexture(depthTex: THREE.DepthTexture | null) {
      material.uniforms.tDepth.value = depthTex;
      material.uniforms.hasDepth.value = depthTex ? 1.0 : 0.0;
    },
    render(
      renderer: THREE.WebGLRenderer,
      camera: THREE.Camera,
      flareWorldPos: THREE.Vector3
    ) {
      if (sunDirection.y <= 0.0) return;

      renderer.getCurrentViewport(viewport);
      if (viewport.z <= 0 || viewport.w <= 0) return;

      posView.copy(flareWorldPos).applyMatrix4(camera.matrixWorldInverse);
      if (posView.z > 0) return; // Behind camera

      posScreen.copy(posView).applyMatrix4(camera.projectionMatrix);
      if (Math.abs(posScreen.x) > 1.15 || Math.abs(posScreen.y) > 1.15) return;

      const sunU = posScreen.x * 0.5 + 0.5;
      const sunV = posScreen.y * 0.5 + 0.5;
      const elevFade = THREE.MathUtils.smoothstep(sunDirection.y, 0.0, 0.08);
      const invAspect = viewport.w / viewport.z;
      const vecX = -posScreen.x * 2;
      const vecY = -posScreen.y * 2;

      material.uniforms.uSunUV.value.set(sunU, sunV);
      material.uniforms.uSunElevationFade.value = elevFade;

      for (const el of flareElements) {
        const sizeNdc = el.size / viewport.w;
        material.uniforms.tMap.value = el.texture;
        material.uniforms.uColor.value.copy(el.color);
        material.uniforms.uScale.value.set(sizeNdc * invAspect, sizeNdc);
        material.uniforms.uScreenPosition.value.set(
          posScreen.x + vecX * el.distance,
          posScreen.y + vecY * el.distance,
          posScreen.z
        );
        material.uniformsNeedUpdate = true;
        renderer.renderBufferDirect(camera, null as unknown as THREE.Scene, geometry, material, quadMesh, null);
      }
    },
    dispose() {
      geometry.dispose();
      material.dispose();
    },
  };
}

export async function createLightingSystem(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera
): Promise<LightingModule> {
  // 1. Configure WebGLRenderer color management & shadows
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.96;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  // 2. Load 4K golden-hour HDRI and prefilter IBL cubemap
  const rgbeLoader = new RGBELoader();
  const hdrTex = await rgbeLoader.loadAsync(assetUrl('assets/lighting/golden_hour.hdr'));
  hdrTex.mapping = THREE.EquirectangularReflectionMapping;

  const pmremGenerator = new THREE.PMREMGenerator(renderer);
  pmremGenerator.compileEquirectangularShader();
  const pmremTarget = pmremGenerator.fromEquirectangular(hdrTex);
  pmremGenerator.dispose();

  scene.background = hdrTex;
  scene.backgroundIntensity = BACKGROUND_INTENSITY;
  scene.backgroundBlurriness = 0.0;

  scene.environment = pmremTarget.texture;
  scene.environmentIntensity = ENVIRONMENT_INTENSITY;

  // 3. Atmospheric exponential-squared horizon haze matched to HDRI horizon
  scene.fog = new THREE.FogExp2(MEASURED_HORIZON_COLOR.clone(), FOG_DENSITY);

  // 4. ONE dominant directional sun via Cascaded Shadow Maps (CSM)
  const sunDirection = MEASURED_SUN_DIRECTION.clone();
  const lightDirection = sunDirection.clone().negate().normalize();

  const csm = new CSM({
    camera,
    parent: scene,
    cascades: 4,
    maxFar: 220,
    mode: 'practical',
    shadowMapSize: 2048,
    lightIntensity: 3.6,
    lightDirection,
    shadowBias: -0.0003,
    lightMargin: 70,
  });
  csm.fade = true;

  for (const light of csm.lights) {
    light.color.set('#ffddb3');
    light.shadow.normalBias = 0.025;
  }

  // Track already-patched materials so registerMaterial is strictly idempotent
  const patchedMaterials = new WeakSet<THREE.Material>();
  const registeredMaterials: THREE.Material[] = [];

  const registerMaterial = (mat: THREE.Material): void => {
    if (!mat || patchedMaterials.has(mat) || !isLitMaterial(mat)) {
      return;
    }
    patchedMaterials.add(mat);
    registeredMaterials.push(mat);

    const prevCompile = mat.onBeforeCompile;
    const prevKey = mat.customProgramCacheKey;

    mat.onBeforeCompile = () => {};
    csm.setupMaterial(mat);
    const csmCompile = mat.onBeforeCompile;

    mat.onBeforeCompile = (shader, rendererRef) => {
      prevCompile.call(mat, shader, rendererRef);
      csmCompile.call(mat, shader, rendererRef);
    };
    mat.customProgramCacheKey = () => `${prevKey.call(mat)}_csm${csm.cascades}`;
    mat.needsUpdate = true;
  };

  // 5. Restrained optical sun glare via Lensflare + procedurally soft radial textures
  const haloTex = createSoftRadialTexture(256, 3.6);
  const coreTex = createSoftRadialTexture(256, 9.0);
  const ghostTex = createSoftRadialTexture(128, 3.0, 0.22);

  const flareEntries: FlareElementEntry[] = [
    {
      texture: haloTex,
      size: 380,
      distance: 0.0,
      color: new THREE.Color(0.28, 0.21, 0.13),
    },
    {
      texture: coreTex,
      size: 145,
      distance: 0.0,
      color: new THREE.Color(0.26, 0.21, 0.15),
    },
    {
      texture: ghostTex,
      size: 84,
      distance: 0.36,
      color: new THREE.Color(0.05, 0.038, 0.026),
    },
    {
      texture: ghostTex,
      size: 52,
      distance: 0.64,
      color: new THREE.Color(0.035, 0.028, 0.02),
    },
  ];

  const lensflare = new Lensflare();
  lensflare.name = 'SunLensflare';
  for (const entry of flareEntries) {
    lensflare.addElement(
      new LensflareElement(entry.texture, entry.size, entry.distance, entry.color)
    );
  }

  // Note: Lensflare's built-in copyFramebufferToTexture triggers WebGL2 GL_INVALID_OPERATION
  // when rendering into a multisampled (samples: 4) WebGLRenderTarget. We transparently route
  // MSAA render targets through a depth-texture occlusion shader using GTAOPass's depthTexture.
  const origLensflareOnBeforeRender = lensflare.onBeforeRender;
  const msaaFlareRenderer = createMsaaSafeFlareRenderer(flareEntries, sunDirection);

  lensflare.onBeforeRender = (r, s, cam, geometry, object, group) => {
    const activeTarget = r.getRenderTarget();
    if (activeTarget && activeTarget.samples > 0) {
      msaaFlareRenderer.render(r, cam, lensflare.position);
      return;
    }
    origLensflareOnBeforeRender.call(lensflare, r, s, cam, geometry, object, group);
  };

  const updateFlarePosition = (cam: THREE.Camera): void => {
    const camFar = cam instanceof THREE.PerspectiveCamera ? cam.far : 2000;
    const dist = Math.min(camFar * 0.85, 1600);
    lensflare.position.copy(cam.position).addScaledVector(sunDirection, dist);
  };
  updateFlarePosition(camera);
  scene.add(lensflare);

  // 6. HDR MSAA Post-Processing Pipeline
  const postProcessing = new PostProcessingPipeline(renderer, scene, camera);

  // 7. Real-time Car Reflection Probe (64px HalfFloat cubemap with mipmaps, 350m far)
  const cubeRenderTarget = new THREE.WebGLCubeRenderTarget(64, {
    type: THREE.HalfFloatType,
    generateMipmaps: true,
    minFilter: THREE.LinearMipmapLinearFilter,
  });
  cubeRenderTarget.texture.name = 'CarReflectionProbe';
  const cubeCamera = new THREE.CubeCamera(0.5, 260, cubeRenderTarget);
  const hiddenVisCache: boolean[] = [];

  let currentQuality: GraphicsQuality = 'high';
  let probeInterval = QUALITY_PRESETS.high.probeInterval;
  let probeFrameCounter = 0;
  let probeValid = false;

  // Calibrate any materials already present in the scene
  auditAndCalibrateMaterials(scene, registerMaterial);

  let lastAspect =
    camera instanceof THREE.PerspectiveCamera ? camera.aspect : 0;

  return {
    sunDirection,

    registerMaterial,

    auditAndCalibrateMaterials(root: THREE.Object3D): void {
      auditAndCalibrateMaterials(root, registerMaterial);
    },

    render(dt: number): void {
      msaaFlareRenderer.setDepthTexture(postProcessing.getSceneDepthTexture());
      postProcessing.render(dt);
    },

    onResize(width: number, height: number): void {
      postProcessing.setSize(width, height);
      csm.updateFrustums();
      csm.updateUniforms();
    },

    update(activeCamera: THREE.Camera, _carPosition?: THREE.Vector3): void {
      const cameraSwitched = csm.camera !== activeCamera;
      csm.camera = activeCamera;
      if (cameraSwitched) {
        csm.updateFrustums();
        csm.updateUniforms();
      } else if (
        activeCamera instanceof THREE.PerspectiveCamera &&
        Math.abs(activeCamera.aspect - lastAspect) > 1e-4
      ) {
        lastAspect = activeCamera.aspect;
        csm.updateFrustums();
        csm.updateUniforms();
      }
      csm.update();
      postProcessing.setCamera(activeCamera);
      updateFlarePosition(activeCamera);
    },

    setQuality(quality: GraphicsQuality): void {
      if (quality === currentQuality) return;
      currentQuality = quality;
      const preset = QUALITY_PRESETS[quality];

      // Rebuild CSM directional lights cleanly for the target cascade count & map resolution
      csm.remove();
      for (let i = 0; i < csm.lights.length; i++) {
        const l = csm.lights[i];
        l.shadow.map?.dispose();
        l.dispose();
      }
      csm.lights.length = 0;
      csm.frustums.length = 0;
      csm.breaks.length = 0;

      csm.cascades = preset.cascades;
      csm.shadowMapSize = preset.shadowMapSize;
      csm.shadowBias = preset.shadowBias;
      csm.createLights();

      for (let i = 0; i < csm.lights.length; i++) {
        const light = csm.lights[i];
        light.color.set('#ffddb3');
        light.shadow.normalBias = preset.normalBias;
        light.shadow.bias = preset.shadowBias;
      }

      for (let i = 0; i < registeredMaterials.length; i++) {
        const mat = registeredMaterials[i];
        mat.defines = mat.defines || {};
        mat.defines.CSM_CASCADES = preset.cascades;
        mat.needsUpdate = true;
      }

      csm.updateFrustums();
      csm.update();

      postProcessing.setQuality(quality);

      probeInterval = preset.probeInterval;
      if (probeInterval <= 0) {
        probeValid = false;
      } else {
        probeValid = false;
        probeFrameCounter = 0;
      }
    },

    setSpeedNormalized(speedNorm: number): void {
      postProcessing.setSpeedNormalized(speedNorm);
    },

    getReflectionTexture(): THREE.Texture | null {
      return probeInterval > 0 && probeValid ? cubeRenderTarget.texture : null;
    },

    updateReflectionProbe(
      rendererRef: THREE.WebGLRenderer,
      sceneRef: THREE.Scene,
      carPos: THREE.Vector3,
      hiddenObjects?: THREE.Object3D[]
    ): void {
      if (probeInterval <= 0) {
        probeValid = false;
        return;
      }

      const shouldCapture = !probeValid || probeFrameCounter % probeInterval === 0;
      probeFrameCounter = (probeFrameCounter + 1) % 1000000;
      if (!shouldCapture) return;

      cubeCamera.position.set(carPos.x, carPos.y + 0.9, carPos.z);

      const hiddenCount = hiddenObjects ? hiddenObjects.length : 0;
      while (hiddenVisCache.length < hiddenCount) {
        hiddenVisCache.push(true);
      }
      for (let i = 0; i < hiddenCount; i++) {
        const obj = hiddenObjects![i];
        hiddenVisCache[i] = obj.visible;
        obj.visible = false;
      }

      const prevFlareVisible = lensflare.visible;
      lensflare.visible = false;

      const prevToneMapping = rendererRef.toneMapping;
      const prevShadowAutoUpdate = rendererRef.shadowMap.autoUpdate;
      rendererRef.toneMapping = THREE.NoToneMapping;
      rendererRef.shadowMap.autoUpdate = false;

      try {
        cubeCamera.update(rendererRef, sceneRef);
        probeValid = true;
      } finally {
        rendererRef.toneMapping = prevToneMapping;
        rendererRef.shadowMap.autoUpdate = prevShadowAutoUpdate;
        lensflare.visible = prevFlareVisible;
        for (let i = 0; i < hiddenCount; i++) {
          hiddenObjects![i].visible = hiddenVisCache[i];
        }
      }
    },

    dispose(): void {
      scene.remove(lensflare);
      lensflare.dispose();
      msaaFlareRenderer.dispose();
      haloTex.dispose();
      coreTex.dispose();
      ghostTex.dispose();

      cubeRenderTarget.dispose();

      for (let i = 0; i < csm.lights.length; i++) {
        csm.lights[i].shadow.map?.dispose();
        csm.lights[i].dispose();
      }
      csm.remove();
      csm.dispose();
      registeredMaterials.length = 0;

      postProcessing.dispose();

      if (scene.background === hdrTex) {
        scene.background = null;
      }
      if (scene.environment === pmremTarget.texture) {
        scene.environment = null;
      }
      scene.fog = null;

      hdrTex.dispose();
      pmremTarget.dispose();
    },
  };
}
