import * as THREE from 'three';
import { HeightmapData, WATER_LEVEL } from './Heightmap';

export interface WaterModule {
  mesh: THREE.Mesh;
  material: THREE.Material;
  update(elapsedTime: number, sunDirection: THREE.Vector3): void;
}

/**
 * Physically based Alpine Lake & River Gorge water plane with:
 * - Per-vertex terrain depth attribute for seamless shore blending & zero hard edges
 * - Dual-scroll procedural normal wave ripples
 * - Schlick Fresnel golden-hour sky reflection & crisp sun specular glint
 * - Deep alpine teal-green tint + Three.js FogExp2 integration
 */
export function createWater(heightmap: HeightmapData): WaterModule {
  const minX = -105;
  const maxX = 475;
  const minZ = -195;
  const maxZ = 225;
  const width = maxX - minX;
  const depthZ = maxZ - minZ;

  const segX = 96;
  const segZ = 80;

  const geom = new THREE.PlaneGeometry(width, depthZ, segX, segZ);
  geom.rotateX(-Math.PI * 0.5);
  geom.translate(minX + width * 0.5, WATER_LEVEL, minZ + depthZ * 0.5);

  const posAttr = geom.getAttribute('position') as THREE.BufferAttribute;
  const waterDepth = new Float32Array(posAttr.count);

  for (let i = 0; i < posAttr.count; i++) {
    const x = posAttr.getX(i);
    const z = posAttr.getZ(i);
    const groundY = heightmap.getHeightAt(x, z);
    waterDepth[i] = WATER_LEVEL - groundY;
  }

  geom.setAttribute('aWaterDepth', new THREE.BufferAttribute(waterDepth, 1));

  const uniforms = THREE.UniformsUtils.merge([
    THREE.UniformsLib.fog,
    {
      uTime: { value: 0 },
      uSunDirection: { value: new THREE.Vector3(0.76, 0.33, 0.56).normalize() },
    },
  ]);

  const mat = new THREE.ShaderMaterial({
    uniforms,
    transparent: true,
    depthWrite: false,
    fog: true,
    vertexShader: /* glsl */ `
      #include <fog_pars_vertex>
      attribute float aWaterDepth;
      varying vec3 vWorldPos;
      varying float vWaterDepth;

      void main() {
        vWaterDepth = aWaterDepth;
        vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
        vWorldPos = (modelMatrix * vec4(position, 1.0)).xyz;
        gl_Position = projectionMatrix * mvPosition;
        #include <fog_vertex>
      }
    `,
    fragmentShader: /* glsl */ `
      #include <fog_pars_fragment>
      uniform float uTime;
      uniform vec3 uSunDirection;

      varying vec3 vWorldPos;
      varying float vWaterDepth;

      float wHash(vec2 p) {
        return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
      }

      float wNoise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(wHash(i), wHash(i + vec2(1.0, 0.0)), u.x),
          mix(wHash(i + vec2(0.0, 1.0)), wHash(i + vec2(1.0, 1.0)), u.x),
          u.y
        );
      }

      float waveHeight(vec2 p, float t, float riverFlow) {
        vec2 uv1 = p * 0.24 + vec2(t * 0.14 + riverFlow * t * 0.35, t * 0.09);
        vec2 uv2 = p * 0.53 + vec2(-t * 0.11 + riverFlow * t * 0.28, t * 0.17);
        vec2 uv3 = p * 1.15 + vec2(t * 0.21, -t * 0.16);
        float h = wNoise(uv1) * 0.52 + wNoise(uv2) * 0.32 + wNoise(uv3) * 0.16;
        return h;
      }

      void main() {
        if (vWaterDepth < -0.04) discard;

        float riverFlow = smoothstep(135.0, 210.0, vWorldPos.x);
        float eps = 0.22;
        float hC = waveHeight(vWorldPos.xz, uTime, riverFlow);
        float hX = waveHeight(vWorldPos.xz + vec2(eps, 0.0), uTime, riverFlow);
        float hZ = waveHeight(vWorldPos.xz + vec2(0.0, eps), uTime, riverFlow);

        float rippleAmp = mix(0.28, 0.48, riverFlow) * smoothstep(0.0, 0.5, vWaterDepth);
        vec3 N = normalize(vec3((hC - hX) * rippleAmp / eps, 1.0, (hC - hZ) * rippleAmp / eps));

        vec3 V = normalize(cameraPosition - vWorldPos);
        vec3 L = normalize(uSunDirection);
        float NdotV = clamp(dot(N, V), 0.001, 1.0);

        // Schlick Fresnel for water (IOR 1.333 -> F0 = 0.032 for crisp alpine sky reflection)
        float fresnel = 0.032 + 0.968 * pow(1.0 - NdotV, 5.0);

        // Reflection vector & golden-hour alpine sky gradient
        vec3 R = reflect(-V, N);
        float rElev = clamp(R.y, 0.0, 1.0);
        vec3 skyHorizon = vec3(0.76, 0.72, 0.66);
        vec3 skyZenith = vec3(0.20, 0.36, 0.58);
        vec3 skyRefl = mix(skyHorizon, skyZenith, pow(rElev, 0.55));

        // Warm golden scatter toward sun azimuth in reflection
        float sunGlow = pow(clamp(dot(R, L), 0.0, 1.0), 8.0);
        skyRefl += vec3(0.98, 0.72, 0.40) * sunGlow * 0.40;

        // Crisp sun specular sparkle on wave crests
        float specTight = pow(clamp(dot(R, L), 0.0, 1.0), 340.0) * 2.4;
        float specBroad = pow(clamp(dot(R, L), 0.0, 1.0), 36.0) * 0.20;
        vec3 sunColor = vec3(1.0, 0.86, 0.62);

        // Deep alpine sapphire-teal lake body + clear blue-teal shallows
        vec3 shallowColor = vec3(0.048, 0.145, 0.175);
        vec3 deepColor = vec3(0.014, 0.068, 0.125);
        float depthFactor = smoothstep(0.05, 2.2, vWaterDepth);
        vec3 waterBody = mix(shallowColor, deepColor, depthFactor);

        // Subtle sunlit subsurface scatter in shallow water
        float backScatter = pow(clamp(dot(V, -L), 0.0, 1.0), 3.0) * (1.0 - depthFactor * 0.45);
        waterBody += vec3(0.03, 0.11, 0.14) * backScatter;

        vec3 color = mix(waterBody, skyRefl, clamp(fresnel * 0.92, 0.12, 0.94));
        color += sunColor * (specTight + specBroad);

        // Soft shoreline foam/ripple line right at water's edge
        float shoreLine = smoothstep(0.01, 0.10, vWaterDepth) * (1.0 - smoothstep(0.10, 0.32, vWaterDepth));
        float foamNoise = smoothstep(0.45, 0.72, hC);
        color = mix(color, vec3(0.78, 0.82, 0.84), shoreLine * foamNoise * 0.38);

        float shoreAlpha = smoothstep(0.0, 0.42, vWaterDepth);
        float alpha = clamp(mix(0.48, 0.96, depthFactor) * shoreAlpha + fresnel * 0.22 * shoreAlpha, 0.0, 0.98);

        gl_FragColor = vec4(color, alpha);
        #include <fog_fragment>
      }
    `,
  });

  const mesh = new THREE.Mesh(geom, mat);
  mesh.name = 'AlpineLakeAndRiverWater';
  mesh.receiveShadow = false;
  mesh.castShadow = false;
  mesh.renderOrder = 2;

  const update = (elapsedTime: number, sunDirection: THREE.Vector3): void => {
    uniforms.uTime.value = elapsedTime;
    uniforms.uSunDirection.value.copy(sunDirection).normalize();
  };

  return { mesh, material: mat, update };
}
