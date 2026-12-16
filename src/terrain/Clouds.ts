import * as THREE from 'three';
import { clamp, fbm2D, mulberry32, smoothstep } from './Noise';

export interface CloudLayer {
  group: THREE.Group;
  update(elapsedTime: number, camera: THREE.Camera, sunDirection: THREE.Vector3): void;
}

/**
 * Generate a soft, wispy multi-octave FBM cloud puff alpha + thickness DataTexture.
 */
function createCloudSpriteTexture(size = 256): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);

  for (let y = 0; y < size; y++) {
    const ny = (y / (size - 1)) * 2 - 1;
    for (let x = 0; x < size; x++) {
      const nx = (x / (size - 1)) * 2 - 1;
      // Elliptical horizontal cloud puff silhouette reaching strict 0 before quad edges
      const r = Math.hypot(nx * 1.18, ny * 1.48);
      const radialFalloff = 1.0 - smoothstep(0.18, 0.96, r);
      const edgeFade =
        (1.0 - smoothstep(0.72, 0.96, Math.abs(nx))) *
        (1.0 - smoothstep(0.72, 0.96, Math.abs(ny)));

      const n1 = fbm2D(nx * 2.8 + 4.3, ny * 3.4 - 1.9, 5, 2.05, 0.52, 313);
      const n2 = fbm2D(nx * 6.0 - 2.1, ny * 7.2 + 5.7, 3, 2.1, 0.5, 709);

      const density = clamp((radialFalloff * 1.15 - (1.0 - n1) * 0.55) * 1.55 * edgeFade, 0, 1);
      // Thickness / vertical normal proxy for golden-hour underside vs cool top
      const thickness = clamp(density * (0.65 + 0.35 * n2), 0, 1);
      // Vertical gradient inside puff (top = 1, bottom = 0)
      const topBias = clamp(0.5 - ny * 0.5, 0, 1);

      const idx = (y * size + x) * 4;
      data[idx] = Math.round(thickness * 255);
      data[idx + 1] = Math.round(topBias * 255);
      data[idx + 2] = Math.round(n1 * 255);
      data[idx + 3] = Math.round(Math.pow(density, 1.3) * 255);
    }
  }

  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Subtle high-altitude photorealistic golden-hour cloud layer with warm sunlit rims,
 * cool atmospheric shadow tops, horizon fade, and slow ambient wind drift.
 */
export function createCloudLayer(): CloudLayer {
  const group = new THREE.Group();
  group.name = 'GoldenHourClouds';

  const cloudTex = createCloudSpriteTexture(256);

  const uniforms = {
    uMap: { value: cloudTex },
    uTime: { value: 0 },
    uSunDirection: { value: new THREE.Vector3(0.6, 0.25, 0.75).normalize() },
  };

  const mat = new THREE.ShaderMaterial({
    uniforms,
    transparent: true,
    opacity: 0.42,
    depthWrite: false,
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      varying vec3 vWorldPos;
      varying float vLayerTint;

      void main() {
        vUv = uv;
        vLayerTint = 0.0;
        vec4 wPos = vec4(position, 1.0);
        #ifdef USE_INSTANCING
          wPos = instanceMatrix * wPos;
          vLayerTint = fract(sin(dot(instanceMatrix[3].xz, vec2(12.9898, 78.233))) * 43758.5453);
        #endif
        vWorldPos = (modelMatrix * wPos).xyz;
        gl_Position = projectionMatrix * viewMatrix * vec4(vWorldPos, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D uMap;
      uniform float uTime;
      uniform vec3 uSunDirection;

      varying vec2 vUv;
      varying vec3 vWorldPos;
      varying float vLayerTint;

      void main() {
        vec4 cSample = texture2D(uMap, vUv);
        float alpha = cSample.a;
        if (alpha < 0.01) discard;

        float thickness = cSample.r;
        float topBias = cSample.g;

        vec3 viewDir = normalize(vWorldPos - cameraPosition);
        vec3 sunDir = normalize(uSunDirection);
        float sunAlign = clamp(dot(viewDir, sunDir), -1.0, 1.0);
        float forwardMie = pow(clamp(sunAlign, 0.0, 1.0), 4.0);

        // Warm golden-amber sunlit undersides & rims, cool slate-blue upper shadow body
        vec3 coolTop = vec3(0.48, 0.53, 0.66);
        vec3 warmRim = vec3(0.98, 0.74, 0.48);
        vec3 silverLining = vec3(1.0, 0.88, 0.68);

        float sunLit = clamp((1.0 - topBias) * 0.68 + (1.0 - thickness) * 0.45, 0.0, 1.0);
        vec3 col = mix(coolTop, warmRim, sunLit * 0.78);
        col = mix(col, silverLining, forwardMie * (1.0 - thickness * 0.55) * 0.65);
        col *= (0.92 + 0.14 * vLayerTint);

        // Soft aerial distance fade toward outer horizon
        float distXZ = length(vWorldPos.xz - cameraPosition.xz);
        float horizonFade = 1.0 - smoothstep(1050.0, 1850.0, distXZ);

        gl_FragColor = vec4(col, alpha * 0.42 * horizonFade);
      }
    `,
  });

  // High-altitude cloud billboards/cards scattered across upper sky ring (240m-420m altitude)
  const cardGeom = new THREE.PlaneGeometry(1, 1);
  const rng = mulberry32(8841);
  const count = 64;
  const inst = new THREE.InstancedMesh(cardGeom, mat, count);
  inst.name = 'CloudCards';
  inst.castShadow = false;
  inst.receiveShadow = false;
  inst.frustumCulled = false;

  const basePositions: THREE.Vector3[] = [];
  const baseScales: THREE.Vector2[] = [];
  const baseSpeeds: number[] = [];

  for (let i = 0; i < count; i++) {
    const angle = (i / count) * Math.PI * 2 + (rng() - 0.5) * 0.28;
    const radius = 380 + rng() * 1050;
    const x = Math.cos(angle) * radius;
    const z = Math.sin(angle) * radius;
    const y = 240 + rng() * 170;

    basePositions.push(new THREE.Vector3(x, y, z));
    const width = 220 + rng() * 340;
    const height = width * (0.28 + rng() * 0.16);
    baseScales.push(new THREE.Vector2(width, height));
    baseSpeeds.push(1.2 + rng() * 1.4);
  }

  const dummy = new THREE.Object3D();
  group.add(inst);

  const update = (elapsedTime: number, camera: THREE.Camera, sunDirection: THREE.Vector3) => {
    uniforms.uTime.value = elapsedTime;
    uniforms.uSunDirection.value.copy(sunDirection).normalize();

    const camPos = camera.position;
    for (let i = 0; i < count; i++) {
      const bp = basePositions[i];
      // Slow wrap-around wind drift along +X/+Z
      const driftX = ((bp.x + elapsedTime * baseSpeeds[i] + 1500) % 3000) - 1500;
      const driftZ = ((bp.z + elapsedTime * baseSpeeds[i] * 0.35 + 1500) % 3000) - 1500;

      dummy.position.set(driftX, bp.y, driftZ);
      // Softly orient toward camera in XZ while keeping slight natural tilt
      dummy.lookAt(camPos.x, bp.y - 35, camPos.z);
      dummy.scale.set(baseScales[i].x, baseScales[i].y, 1);
      dummy.updateMatrix();
      inst.setMatrixAt(i, dummy.matrix);
    }
    inst.instanceMatrix.needsUpdate = true;
  };

  return { group, update };
}
