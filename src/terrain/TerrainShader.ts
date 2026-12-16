import * as THREE from 'three';

export interface TerrainTextures {
  grassDiff: THREE.Texture;
  grassNor: THREE.Texture;
  grassRough: THREE.Texture;
  gravelDiff: THREE.Texture;
  gravelNor: THREE.Texture;
  gravelRough: THREE.Texture;
  rockDiff: THREE.Texture;
  rockNor: THREE.Texture;
  rockRough: THREE.Texture;
  roadMask: THREE.DataTexture;
}

/**
 * Photorealistic alpine terrain MeshStandardMaterial extended via onBeforeCompile:
 * - World-space blending by height, slope (vWorldNormal.y), and roadMaskTexture
 * - Dual-scale rotated UV anti-tiling + triplanar cliff rock projection
 * - Macro 40m-150m tint/roughness breakup + embankment cavity AO
 * - CSM-compatible (preserves #include <lights_fragment_begin> & customProgramCacheKey)
 */
export function createTerrainMaterial(textures: TerrainTextures): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(0xffffff),
    roughness: 1.0,
    metalness: 0.0,
    envMapIntensity: 0.65,
  });

  mat.customProgramCacheKey = () => 'alpine-terrain-pbr-v2';

  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uRoadMask = { value: textures.roadMask };
    shader.uniforms.uGrassDiff = { value: textures.grassDiff };
    shader.uniforms.uGrassNor = { value: textures.grassNor };
    shader.uniforms.uGrassRough = { value: textures.grassRough };
    shader.uniforms.uGravelDiff = { value: textures.gravelDiff };
    shader.uniforms.uGravelNor = { value: textures.gravelNor };
    shader.uniforms.uGravelRough = { value: textures.gravelRough };
    shader.uniforms.uRockDiff = { value: textures.rockDiff };
    shader.uniforms.uRockNor = { value: textures.rockNor };
    shader.uniforms.uRockRough = { value: textures.rockRough };

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vTerrainWorldPos;
        varying vec3 vTerrainWorldNormal;`
      )
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
        vTerrainWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
        vTerrainWorldNormal = normalize(mat3(modelMatrix) * objectNormal);`
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vTerrainWorldPos;
        varying vec3 vTerrainWorldNormal;

        uniform sampler2D uRoadMask;
        uniform sampler2D uGrassDiff;
        uniform sampler2D uGrassNor;
        uniform sampler2D uGrassRough;
        uniform sampler2D uGravelDiff;
        uniform sampler2D uGravelNor;
        uniform sampler2D uGravelRough;
        uniform sampler2D uRockDiff;
        uniform sampler2D uRockNor;
        uniform sampler2D uRockRough;

        float terrainHash(vec2 p) {
          return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
        }

        float terrainNoise(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          vec2 u = f * f * (3.0 - 2.0 * f);
          return mix(
            mix(terrainHash(i), terrainHash(i + vec2(1.0, 0.0)), u.x),
            mix(terrainHash(i + vec2(0.0, 1.0)), terrainHash(i + vec2(1.0, 1.0)), u.x),
            u.y
          );
        }

        // Dual-scale rotated anti-tiling sample returning albedo, tangent-XY normal, and roughness
        void sampleAntiTile(
          sampler2D diffTex,
          sampler2D norTex,
          sampler2D roughTex,
          vec2 worldXZ,
          float scale,
          float antiTileBlend,
          out vec3 outDiff,
          out vec2 outNorXY,
          out float outRough
        ) {
          vec2 uvA = worldXZ * scale;
          // Rotated ~37 deg + scaled 0.43x to break all grid periodicity
          const float c = 0.7986355;
          const float s = 0.6018150;
          vec2 rotXZ = vec2(c * worldXZ.x - s * worldXZ.y, s * worldXZ.x + c * worldXZ.y);
          vec2 uvB = rotXZ * (scale * 0.43) + vec2(0.37, 0.71);

          vec3 dA = texture2D(diffTex, uvA).rgb;
          vec3 dB = texture2D(diffTex, uvB).rgb;
          outDiff = mix(dA, dB, antiTileBlend);

          vec2 nA = texture2D(norTex, uvA).xy * 2.0 - 1.0;
          vec2 nB_rot = texture2D(norTex, uvB).xy * 2.0 - 1.0;
          // Rotate normal B back to world XZ frame (transpose of rotation matrix)
          vec2 nB = vec2(c * nB_rot.x + s * nB_rot.y, -s * nB_rot.x + c * nB_rot.y);
          outNorXY = mix(nA, nB, antiTileBlend);

          float rA = texture2D(roughTex, uvA).r;
          float rB = texture2D(roughTex, uvB).r;
          outRough = mix(rA, rB, antiTileBlend);
        }

        // Triplanar cliff rock sampling for steep faces (zero UV stretching)
        void sampleRockTriplanar(
          vec3 wPos,
          vec3 wNorm,
          float antiTileBlend,
          out vec3 outDiff,
          out vec3 outWorldNorPerturb,
          out float outRough
        ) {
          vec3 blend = pow(abs(wNorm), vec3(4.0));
          blend /= max(blend.x + blend.y + blend.z, 1e-4);

          vec3 dY; vec2 nY; float rY;
          sampleAntiTile(uRockDiff, uRockNor, uRockRough, wPos.xz, 0.11, antiTileBlend, dY, nY, rY);

          vec2 uvX = wPos.zy * vec2(0.11, 0.14);
          vec2 uvZ = wPos.xy * vec2(0.11, 0.14);

          vec3 dX = texture2D(uRockDiff, uvX).rgb;
          vec3 dZ = texture2D(uRockDiff, uvZ).rgb;
          vec2 nX = texture2D(uRockNor, uvX).xy * 2.0 - 1.0;
          vec2 nZ = texture2D(uRockNor, uvZ).xy * 2.0 - 1.0;
          float rX = texture2D(uRockRough, uvX).r;
          float rZ = texture2D(uRockRough, uvZ).r;

          outDiff = dX * blend.x + dY * blend.y + dZ * blend.z;
          outRough = rX * blend.x + rY * blend.y + rZ * blend.z;

          // Project tangent perturbations into world axes
          vec3 pX = vec3(0.0, nX.y, nX.x * sign(wNorm.x));
          vec3 pY = vec3(nY.x, 0.0, nY.y);
          vec3 pZ = vec3(nZ.x * sign(wNorm.z), nZ.y, 0.0);
          outWorldNorPerturb = pX * blend.x + pY * blend.y + pZ * blend.z;
        }`
      )
      .replace(
        '#include <map_fragment>',
        `#include <map_fragment>
        vec2 maskUV = (vTerrainWorldPos.xz + 500.0) / 1000.0;
        vec4 tMask = texture2D(uRoadMask, clamp(maskUV, 0.001, 0.999));
        float roadProx = tMask.r;
        float shoulderMask = tMask.g;
        float macroNoise = tMask.b;
        float cavityAO = tMask.a;

        vec3 wNorm = normalize(vTerrainWorldNormal);
        float detailBreakup = terrainNoise(vTerrainWorldPos.xz * 0.032);
        float antiTileW = smoothstep(0.24, 0.76, detailBreakup);
        float microVar = terrainNoise(vTerrainWorldPos.xz * 0.14);

        vec3 grassD; vec2 grassN; float grassR;
        sampleAntiTile(uGrassDiff, uGrassNor, uGrassRough, vTerrainWorldPos.xz, 0.085, antiTileW, grassD, grassN, grassR);

        vec3 gravelD; vec2 gravelN; float gravelR;
        sampleAntiTile(uGravelDiff, uGravelNor, uGravelRough, vTerrainWorldPos.xz, 0.19, antiTileW, gravelD, gravelN, gravelR);

        vec3 rockD; vec3 rockWorldPerturb; float rockR;
        sampleRockTriplanar(vTerrainWorldPos, wNorm, antiTileW, rockD, rockWorldPerturb, rockR);

        // Calibrate natural lush alpine forest & meadow albedos (rich moss/pine greens, cool granite)
        vec3 grassTint = mix(vec3(0.55, 0.78, 0.54), vec3(0.74, 0.80, 0.56), macroNoise);
        grassD *= grassTint * (0.86 + 0.24 * microVar);

        gravelD *= vec3(0.76, 0.77, 0.78) * (0.88 + 0.20 * microVar);

        // Cool granite tint on alpine rock + slight darkening in rock cracks
        rockD *= vec3(0.72, 0.77, 0.85) * (0.86 + 0.24 * macroNoise);

        // Blend weights by slope, height, shoreline, and roadMaskTexture
        float slopeRock = smoothstep(0.83, 0.66, wNorm.y + (macroNoise - 0.5) * 0.08);
        float altRock = smoothstep(62.0, 90.0, vTerrainWorldPos.y + (macroNoise - 0.5) * 14.0) * 0.88;
        float wRock = clamp(max(slopeRock, altRock), 0.0, 1.0);

        float shoreGravel = (1.0 - smoothstep(11.3, 13.0, vTerrainWorldPos.y + (macroNoise - 0.5) * 0.8)) * 0.85;
        float slopeGravel = smoothstep(0.89, 0.76, wNorm.y) * 0.26 * (0.5 + 0.5 * microVar);
        float wGravel = clamp(max(max(shoulderMask, slopeGravel), shoreGravel) * (1.0 - wRock * 0.72), 0.0, 1.0);
        // Under the asphalt ribbon itself, keep dark earthy gravel bed so edge skirts blend cleanly
        wGravel = max(wGravel, roadProx * 0.85);

        float wGrass = max(0.0, 1.0 - wRock - wGravel);
        float wSum = max(wRock + wGravel + wGrass, 1e-4);
        wRock /= wSum;
        wGravel /= wSum;
        wGrass /= wSum;

        vec3 terrainAlbedo = grassD * wGrass + gravelD * wGravel + rockD * wRock;

        // Subtle damp shadow-cavity darkening on concave terrain, roadbed ditches, & wet water shoreline
        float shoreWetness = 1.0 - smoothstep(11.3, 12.55, vTerrainWorldPos.y);
        float slopeShadow = mix(0.82, 1.0, smoothstep(0.55, 0.92, wNorm.y));
        float macroTint = 0.88 + 0.22 * macroNoise;
        diffuseColor.rgb = terrainAlbedo * macroTint * cavityAO * slopeShadow * mix(1.0, 0.66, shoreWetness);`
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        float blendedRough = grassR * wGrass + gravelR * wGravel + rockR * wRock;
        // Modulate roughness organically with macro variation (keep natural matte ground 0.68..0.96, wet shore ~0.34)
        float baseGroundRough = clamp(blendedRough * (0.88 + 0.22 * macroNoise) + 0.10, 0.58, 0.96);
        roughnessFactor = mix(baseGroundRough, 0.34, shoreWetness);`
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
        vec3 planarPerturb = vec3(grassN.x * wGrass + gravelN.x * wGravel, 0.0, grassN.y * wGrass + gravelN.y * wGravel);
        vec3 totalWorldPerturb = planarPerturb * 0.78 + rockWorldPerturb * wRock * 0.92;
        vec3 perturbedWorldNorm = normalize(wNorm + totalWorldPerturb);
        normal = normalize((viewMatrix * vec4(perturbedWorldNorm, 0.0)).xyz);`
      )
      .replace(
        '#include <aomap_fragment>',
        `#include <aomap_fragment>
        reflectedLight.indirectDiffuse *= mix(0.65, 1.0, cavityAO);`
      );
  };

  return mat;
}
