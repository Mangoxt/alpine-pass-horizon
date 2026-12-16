import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import type { GraphicsQuality } from '../types/game';

const FilmicGradeShader = {
  name: 'FilmicGradeShader',
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    tDepth: { value: null as THREE.Texture | null },
    uHasDepth: { value: 0.0 },
    uTexelSize: { value: new THREE.Vector2(1 / 1280, 1 / 720) },
    uCameraNear: { value: 0.25 },
    uCameraFar: { value: 1800.0 },
    uDofStrength: { value: 0.55 },
    uMotionBlurStrength: { value: 0.0 },
    uTime: { value: 0.0 },
    uGrainStrength: { value: 0.018 },
    uSharpenStrength: { value: 0.14 },
    contrastExponent: { value: 1.045 },
    vignetteStrength: { value: 0.16 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform sampler2D tDepth;
    uniform float uHasDepth;
    uniform vec2 uTexelSize;
    uniform float uCameraNear;
    uniform float uCameraFar;
    uniform float uDofStrength;
    uniform float uMotionBlurStrength;
    uniform float uTime;
    uniform float uGrainStrength;
    uniform float uSharpenStrength;
    uniform float contrastExponent;
    uniform float vignetteStrength;
    varying vec2 vUv;

    float linearizeDepth(float rawDepth) {
      float denom = (uCameraFar - uCameraNear) * rawDepth - uCameraFar;
      return -(uCameraNear * uCameraFar) / min(denom, -1e-5);
    }

    vec3 sampleDofTap(vec2 sampleUv, inout float weightSum) {
      vec2 clamped = clamp(sampleUv, vec2(0.001), vec2(0.999));
      float sDist = linearizeDepth(texture2D(tDepth, clamped).r);
      float sWeight = smoothstep(140.0, 480.0, sDist);
      weightSum += sWeight;
      return max(texture2D(tDiffuse, clamped).rgb, vec3(0.0)) * sWeight;
    }

    float hash12(vec2 p) {
      vec3 p3 = fract(vec3(p.xyx) * 0.1031);
      p3 += dot(p3, p3.yzx + 33.33);
      return fract((p3.x + p3.y) * p3.z);
    }

    void main() {
      vec4 texel = texture2D(tDiffuse, vUv);
      vec3 color = max(texel.rgb, vec3(0.0));

      // 0) Subtle ACES-safe CAS micro-sharpening for crisp car edges, asphalt & pine needles
      if (uSharpenStrength > 0.001) {
        vec3 nU = max(texture2D(tDiffuse, clamp(vUv + vec2(0.0, uTexelSize.y), vec2(0.001), vec2(0.999))).rgb, vec3(0.0));
        vec3 nD = max(texture2D(tDiffuse, clamp(vUv - vec2(0.0, uTexelSize.y), vec2(0.001), vec2(0.999))).rgb, vec3(0.0));
        vec3 nL = max(texture2D(tDiffuse, clamp(vUv - vec2(uTexelSize.x, 0.0), vec2(0.001), vec2(0.999))).rgb, vec3(0.0));
        vec3 nR = max(texture2D(tDiffuse, clamp(vUv + vec2(uTexelSize.x, 0.0), vec2(0.001), vec2(0.999))).rgb, vec3(0.0));
        vec3 avgN = (nU + nD + nL + nR) * 0.25;
        vec3 detail = clamp(color - avgN, vec3(-0.08), vec3(0.08));
        color = max(color + detail * uSharpenStrength * 2.2, vec3(0.0));
      }

      // 1) Subtle far-distance Depth of Field (> 160m), keeping car & foreground road razor sharp
      if (uDofStrength > 0.001 && uHasDepth > 0.5) {
        float centerDist = linearizeDepth(texture2D(tDepth, vUv).r);
        float centerCoc = smoothstep(160.0, 520.0, centerDist);
        if (centerCoc > 0.01) {
          vec2 r = uTexelSize * (2.4 * centerCoc * uDofStrength);
          vec3 dofAcc = color;
          float weightSum = 1.0;

          dofAcc += sampleDofTap(vUv + vec2( r.x,  0.0), weightSum);
          dofAcc += sampleDofTap(vUv + vec2(-r.x,  0.0), weightSum);
          dofAcc += sampleDofTap(vUv + vec2( 0.0,  r.y), weightSum);
          dofAcc += sampleDofTap(vUv + vec2( 0.0, -r.y), weightSum);
          vec2 diag = r * 0.70710678;
          dofAcc += sampleDofTap(vUv + vec2( diag.x,  diag.y), weightSum);
          dofAcc += sampleDofTap(vUv + vec2(-diag.x,  diag.y), weightSum);
          dofAcc += sampleDofTap(vUv + vec2( diag.x, -diag.y), weightSum);
          dofAcc += sampleDofTap(vUv + vec2(-diag.x, -diag.y), weightSum);

          color = mix(color, dofAcc / weightSum, centerCoc * uDofStrength);
        }
      }

      // 2) Subtle velocity-scaled radial motion blur (6-tap directional blur from screen center)
      if (uMotionBlurStrength > 0.0005) {
        vec2 radial = vUv - 0.5;
        float rDist = length(radial);
        float radialMask = smoothstep(0.18, 0.72, rDist);
        if (radialMask > 0.001) {
          vec2 stepUv = radial * (uMotionBlurStrength * radialMask * 0.036 / 5.0);
          vec3 blurAcc = color;
          for (int i = 1; i <= 5; i++) {
            vec2 sUv = clamp(vUv - stepUv * float(i), vec2(0.001), vec2(0.999));
            blurAcc += max(texture2D(tDiffuse, sUv).rgb, vec3(0.0));
          }
          color = blurAcc / 6.0;
        }
      }

      // 3) Luminance-preserving HDR-safe S-curve micro-contrast around 18% mid-grey.
      float lum = dot(color, vec3(0.2126, 0.7152, 0.0722));
      if (lum > 1e-5) {
        float gradedLum = pow(lum / 0.18, contrastExponent) * 0.18;
        color *= gradedLum / lum;
      }

      // 4) Subtle luminance-weighted fine film grain
      if (uGrainStrength > 0.0001) {
        float frameTick = floor(uTime * 60.0);
        vec2 seedCoord = gl_FragCoord.xy + vec2(mod(frameTick * 17.0, 251.0), mod(frameTick * 31.0, 257.0));
        float grain = hash12(seedCoord) - 0.5;
        float lumWeight = 1.0 - smoothstep(0.35, 2.0, lum);
        color *= 1.0 + grain * uGrainStrength * 2.0 * lumWeight;
        color = max(color, vec3(0.0));
      }

      // 5) Subtle natural optical vignette
      vec2 centered = vUv - 0.5;
      float r2 = dot(centered, centered) * 2.0;
      float vignette = 1.0 - vignetteStrength * smoothstep(0.18, 0.95, r2);
      color *= vignette;

      gl_FragColor = vec4(color, texel.a);
    }
  `,
};

function isGtaoExcludedMaterial(m: THREE.Material | null | undefined): boolean {
  return (
    Boolean(m) &&
    (m!.transparent ||
      m!.alphaTest > 0 ||
      (m as THREE.ShaderMaterial).isShaderMaterial === true)
  );
}

function gtaoExcludeVisitor(obj: THREE.Object3D): void {
  if (!obj.visible) return;
  if ((obj as THREE.Sprite).isSprite) {
    obj.visible = false;
    return;
  }
  const mesh = obj as THREE.Mesh;
  if (!mesh.isMesh) return;
  const matOrArray = mesh.material;
  if (Array.isArray(matOrArray)) {
    for (let i = 0; i < matOrArray.length; i++) {
      if (isGtaoExcludedMaterial(matOrArray[i])) {
        mesh.visible = false;
        return;
      }
    }
  } else if (isGtaoExcludedMaterial(matOrArray)) {
    mesh.visible = false;
  }
}

export class PostProcessingPipeline {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly composer: EffectComposer;
  private readonly renderPass: RenderPass;
  private readonly gtaoPass: GTAOPass;
  private readonly bloomPass: UnrealBloomPass;
  private readonly filmicGradePass: ShaderPass;
  private readonly outputPass: OutputPass;
  private hasRenderedFrame = false;
  private elapsedTime = 0;

  constructor(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.Camera
  ) {
    this.renderer = renderer;

    const size = renderer.getSize(new THREE.Vector2());
    const cssWidth = Math.max(1, size.x);
    const cssHeight = Math.max(1, size.y);
    const pixelRatio = renderer.getPixelRatio();
    const effectiveWidth = Math.max(1, Math.floor(cssWidth * pixelRatio));
    const effectiveHeight = Math.max(1, Math.floor(cssHeight * pixelRatio));

    const msaaRenderTarget = new THREE.WebGLRenderTarget(cssWidth, cssHeight, {
      samples: 2,
      type: THREE.HalfFloatType,
    });
    msaaRenderTarget.texture.name = 'HDR_MSAA_RT';

    this.composer = new EffectComposer(renderer, msaaRenderTarget);
    this.composer.setPixelRatio(pixelRatio);
    this.composer.setSize(cssWidth, cssHeight);

    // 1) Base HDR scene render into 4x MSAA target
    this.renderPass = new RenderPass(scene, camera);
    this.composer.addPass(this.renderPass);

    // 2) Half-res Ground-Truth Ambient Occlusion + Poisson Bilateral Denoise (~4x faster GPU fill-rate)
    const halfWidth = Math.max(1, Math.floor(effectiveWidth * 0.5));
    const halfHeight = Math.max(1, Math.floor(effectiveHeight * 0.5));
    this.gtaoPass = new GTAOPass(scene, camera, halfWidth, halfHeight);
    const origGtaoSetSize = this.gtaoPass.setSize.bind(this.gtaoPass);
    this.gtaoPass.setSize = (w: number, h: number): void => {
      origGtaoSetSize(Math.max(1, Math.floor(w * 0.5)), Math.max(1, Math.floor(h * 0.5)));
    };
    this.gtaoPass.output = GTAOPass.OUTPUT.Default;
    this.gtaoPass.blendIntensity = 0.78;
    this.gtaoPass.updateGtaoMaterial({
      radius: 0.45,
      distanceExponent: 1.5,
      thickness: 1.2,
      scale: 1.0,
      samples: 6,
    });
    this.gtaoPass.updatePdMaterial({
      lumaPhi: 10,
      depthPhi: 2,
      normalPhi: 3,
    });

    // Exclude transparent clouds, alpha-tested foliage cards, sprites, and custom shader overlays
    // from GTAO's override normal/depth pass so un-cutout quads never cast dark AO halos or sky rectangles.
    const origOverrideVisibility = this.gtaoPass.overrideVisibility.bind(this.gtaoPass);
    this.gtaoPass.overrideVisibility = (): void => {
      origOverrideVisibility();
      scene.traverse(gtaoExcludeVisitor);
    };

    this.composer.addPass(this.gtaoPass);

    // 3) Half-res high-threshold bloom for sun specular glints, headlights, and brake lights only
    this.bloomPass = new UnrealBloomPass(
      new THREE.Vector2(halfWidth, halfHeight),
      0.15,
      0.45,
      1.22
    );
    const origBloomSetSize = this.bloomPass.setSize.bind(this.bloomPass);
    this.bloomPass.setSize = (w: number, h: number): void => {
      origBloomSetSize(Math.max(1, Math.floor(w * 0.5)), Math.max(1, Math.floor(h * 0.5)));
    };
    this.composer.addPass(this.bloomPass);

    // 4) Filmic grade: far-distance DoF + velocity radial motion blur + S-curve + grain + vignette
    this.filmicGradePass = new ShaderPass(FilmicGradeShader);
    const gradeUniforms = this.filmicGradePass.uniforms;
    gradeUniforms.uTexelSize.value.set(1 / effectiveWidth, 1 / effectiveHeight);
    if (camera instanceof THREE.PerspectiveCamera) {
      gradeUniforms.uCameraNear.value = camera.near;
      gradeUniforms.uCameraFar.value = camera.far;
    }
    this.composer.addPass(this.filmicGradePass);

    // 5) Final ACESFilmicToneMapping + sRGB transfer
    this.outputPass = new OutputPass();
    this.composer.addPass(this.outputPass);

    this.setQuality('high');
  }

  public getSceneDepthTexture(): THREE.DepthTexture | null {
    return this.hasRenderedFrame && this.gtaoPass.enabled
      ? this.gtaoPass.depthTexture
      : null;
  }

  public setCamera(camera: THREE.Camera): void {
    this.renderPass.camera = camera;
    this.gtaoPass.camera = camera;
    if (camera instanceof THREE.PerspectiveCamera) {
      this.filmicGradePass.uniforms.uCameraNear.value = camera.near;
      this.filmicGradePass.uniforms.uCameraFar.value = camera.far;
    }
  }

  public setQuality(quality: GraphicsQuality): void {
    const uniforms = this.filmicGradePass.uniforms;
    switch (quality) {
      case 'low':
        this.gtaoPass.enabled = false;
        this.bloomPass.enabled = false;
        uniforms.uDofStrength.value = 0.0;
        uniforms.uHasDepth.value = 0.0;
        uniforms.uGrainStrength.value = 0.012;
        uniforms.uSharpenStrength.value = 0.08;
        break;
      case 'medium':
        this.gtaoPass.enabled = true;
        this.gtaoPass.updateGtaoMaterial({ samples: 5 });
        this.bloomPass.enabled = true;
        uniforms.uDofStrength.value = 0.0;
        uniforms.uGrainStrength.value = 0.016;
        uniforms.uSharpenStrength.value = 0.12;
        break;
      case 'high':
        this.gtaoPass.enabled = true;
        this.gtaoPass.updateGtaoMaterial({ samples: 6 });
        this.bloomPass.enabled = true;
        uniforms.uDofStrength.value = 0.55;
        uniforms.uGrainStrength.value = 0.016;
        uniforms.uSharpenStrength.value = 0.14;
        break;
      case 'ultra':
        this.gtaoPass.enabled = true;
        this.gtaoPass.updateGtaoMaterial({ samples: 10 });
        this.bloomPass.enabled = true;
        uniforms.uDofStrength.value = 0.75;
        uniforms.uGrainStrength.value = 0.016;
        uniforms.uSharpenStrength.value = 0.16;
        break;
    }
  }

  public setSpeedNormalized(speedNorm: number): void {
    const clamped = speedNorm < 0 ? 0 : speedNorm > 1 ? 1 : speedNorm;
    // Zero below ~90 km/h (~0.35 of 252 km/h top speed), smooth ramp to 1.0 at top speed
    const t = clamped <= 0.35 ? 0 : (clamped - 0.35) / 0.65;
    const smoothT = t * t * (3 - 2 * t);
    this.filmicGradePass.uniforms.uMotionBlurStrength.value = smoothT;
  }

  public setSize(width: number, height: number): void {
    const safeWidth = Math.max(1, width);
    const safeHeight = Math.max(1, height);
    const pixelRatio = this.renderer.getPixelRatio();
    const effectiveWidth = Math.max(1, Math.floor(safeWidth * pixelRatio));
    const effectiveHeight = Math.max(1, Math.floor(safeHeight * pixelRatio));
    this.composer.setPixelRatio(pixelRatio);
    this.composer.setSize(safeWidth, safeHeight);
    this.filmicGradePass.uniforms.uTexelSize.value.set(
      1 / effectiveWidth,
      1 / effectiveHeight
    );
  }

  public render(dt: number): void {
    this.elapsedTime = (this.elapsedTime + dt) % 1000.0;
    const uniforms = this.filmicGradePass.uniforms;
    uniforms.uTime.value = this.elapsedTime;
    if (this.gtaoPass.enabled) {
      uniforms.tDepth.value = this.gtaoPass.depthTexture;
      uniforms.uHasDepth.value = 1.0;
    } else {
      uniforms.tDepth.value = null;
      uniforms.uHasDepth.value = 0.0;
    }
    this.composer.render(dt);
    this.hasRenderedFrame = true;
  }

  public dispose(): void {
    this.gtaoPass.dispose();
    this.bloomPass.dispose();
    this.filmicGradePass.dispose();
    this.outputPass.dispose();
    this.composer.dispose();
  }
}
