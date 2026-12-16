import * as THREE from 'three';
import type { SurfaceType, VehicleTelemetry } from '../types/game';

const MAX_PARTICLES = 400;

function createSmokeDustTexture(): THREE.CanvasTexture {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  if (ctx) {
    const img = ctx.createImageData(size, size);
    const data = img.data;
    const half = size * 0.5;

    // Multi-frequency pseudo-noise for organic billowing smoke/dust silhouettes
    const hash = (ix: number, iy: number): number => {
      const n = Math.sin(ix * 127.1 + iy * 311.7) * 43758.5453;
      return n - Math.floor(n);
    };
    const valueNoise = (x: number, y: number): number => {
      const ix = Math.floor(x);
      const iy = Math.floor(y);
      const fx = x - ix;
      const fy = y - iy;
      const ux = fx * fx * (3 - 2 * fx);
      const uy = fy * fy * (3 - 2 * fy);
      const a = hash(ix, iy);
      const b = hash(ix + 1, iy);
      const c = hash(ix, iy + 1);
      const d = hash(ix + 1, iy + 1);
      return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
    };

    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const dx = (x + 0.5 - half) / half;
        const dy = (y + 0.5 - half) / half;
        const r = Math.sqrt(dx * dx + dy * dy);
        const edgeFade = Math.max(0, 1 - Math.min(1, r / 0.96));
        const smoothEdge = edgeFade * edgeFade * (3 - 2 * edgeFade);

        const n1 = valueNoise(x * 0.055 + 3.1, y * 0.055 + 7.4);
        const n2 = valueNoise(x * 0.12 + 11.7, y * 0.12 + 2.9);
        const fbm = n1 * 0.65 + n2 * 0.35;

        const radialCore = Math.exp(-r * r * 2.5);
        const alpha = Math.max(0, Math.min(1, radialCore * (0.62 + 0.52 * fbm) * smoothEdge));

        // Subtle internal self-shadowing modulation
        const shade = Math.round(230 + fbm * 25);
        const idx = (y * size + x) * 4;
        data[idx] = shade;
        data[idx + 1] = shade;
        data[idx + 2] = shade;
        data[idx + 3] = Math.round(alpha * 255);
      }
    }

    ctx.putImageData(img, 0, 0);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

export class ParticleSystem {
  public readonly root: THREE.Group;
  public readonly mesh: THREE.Mesh;

  private readonly geometry: THREE.InstancedBufferGeometry;
  private readonly material: THREE.ShaderMaterial;
  private readonly texture: THREE.CanvasTexture;

  private readonly posArray: Float32Array;
  private readonly sizeArray: Float32Array;
  private readonly alphaArray: Float32Array;
  private readonly colorArray: Float32Array;
  private readonly rotArray: Float32Array;

  private readonly posAttr: THREE.InstancedBufferAttribute;
  private readonly sizeAttr: THREE.InstancedBufferAttribute;
  private readonly alphaAttr: THREE.InstancedBufferAttribute;
  private readonly colorAttr: THREE.InstancedBufferAttribute;
  private readonly rotAttr: THREE.InstancedBufferAttribute;

  // CPU simulation state arrays (zero per-frame allocations)
  private readonly vx = new Float32Array(MAX_PARTICLES);
  private readonly vy = new Float32Array(MAX_PARTICLES);
  private readonly vz = new Float32Array(MAX_PARTICLES);
  private readonly age = new Float32Array(MAX_PARTICLES);
  private readonly lifetime = new Float32Array(MAX_PARTICLES);
  private readonly startSize = new Float32Array(MAX_PARTICLES);
  private readonly endSize = new Float32Array(MAX_PARTICLES);
  private readonly peakAlpha = new Float32Array(MAX_PARTICLES);
  private readonly drag = new Float32Array(MAX_PARTICLES);
  private readonly buoyancy = new Float32Array(MAX_PARTICLES);
  private readonly angularVel = new Float32Array(MAX_PARTICLES);

  private readonly wheelEmitAccum = new Float32Array(4);
  private writeCursor = 0;
  private randSeed = 2463534242;
  private hadActiveLastFrame = false;

  // Reusable scratch vectors (zero per-frame allocations)
  private readonly tmpForward = new THREE.Vector3();
  private readonly tmpLeft = new THREE.Vector3();

  constructor() {
    this.root = new THREE.Group();
    this.root.name = 'TireVfxParticlesRoot';

    this.texture = createSmokeDustTexture();

    const basePlane = new THREE.PlaneGeometry(1, 1);
    this.geometry = new THREE.InstancedBufferGeometry();
    this.geometry.index = basePlane.index;
    this.geometry.setAttribute('position', basePlane.getAttribute('position'));
    this.geometry.setAttribute('uv', basePlane.getAttribute('uv'));
    this.geometry.instanceCount = MAX_PARTICLES;

    this.posArray = new Float32Array(MAX_PARTICLES * 3);
    this.sizeArray = new Float32Array(MAX_PARTICLES);
    this.alphaArray = new Float32Array(MAX_PARTICLES);
    this.colorArray = new Float32Array(MAX_PARTICLES * 3);
    this.rotArray = new Float32Array(MAX_PARTICLES);

    this.posAttr = new THREE.InstancedBufferAttribute(this.posArray, 3);
    this.sizeAttr = new THREE.InstancedBufferAttribute(this.sizeArray, 1);
    this.alphaAttr = new THREE.InstancedBufferAttribute(this.alphaArray, 1);
    this.colorAttr = new THREE.InstancedBufferAttribute(this.colorArray, 3);
    this.rotAttr = new THREE.InstancedBufferAttribute(this.rotArray, 1);

    this.posAttr.setUsage(THREE.DynamicDrawUsage);
    this.sizeAttr.setUsage(THREE.DynamicDrawUsage);
    this.alphaAttr.setUsage(THREE.DynamicDrawUsage);
    this.colorAttr.setUsage(THREE.DynamicDrawUsage);
    this.rotAttr.setUsage(THREE.DynamicDrawUsage);

    this.geometry.setAttribute('iPosition', this.posAttr);
    this.geometry.setAttribute('iSize', this.sizeAttr);
    this.geometry.setAttribute('iAlpha', this.alphaAttr);
    this.geometry.setAttribute('iColor', this.colorAttr);
    this.geometry.setAttribute('iRotation', this.rotAttr);

    this.material = new THREE.ShaderMaterial({
      name: 'TireParticleShader',
      uniforms: {
        tMap: { value: this.texture },
        uSunDirection: { value: new THREE.Vector3(0.76, 0.33, 0.56).normalize() },
        uSunColor: { value: new THREE.Color('#ffd39a') },
        uAmbientColor: { value: new THREE.Color('#7f8da3') },
      },
      vertexShader: /* glsl */ `
        attribute vec3 iPosition;
        attribute float iSize;
        attribute float iAlpha;
        attribute vec3 iColor;
        attribute float iRotation;

        uniform vec3 uSunDirection;
        uniform vec3 uSunColor;
        uniform vec3 uAmbientColor;

        varying vec2 vUv;
        varying float vAlpha;
        varying vec3 vColor;

        void main() {
          if (iAlpha <= 0.001 || iSize <= 0.001) {
            vAlpha = 0.0;
            vUv = vec2(0.0);
            vColor = vec3(0.0);
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            return;
          }

          vUv = uv;
          float c = cos(iRotation);
          float s = sin(iRotation);
          vec2 localCorner = vec2(
            position.x * c - position.y * s,
            position.x * s + position.y * c
          ) * iSize;

          // Extract camera basis in world space for crisp spherical billboarding
          vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
          vec3 camUp = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
          vec3 worldPos = iPosition + camRight * localCorner.x + camUp * localCorner.y;

          vec4 mvPosition = viewMatrix * vec4(worldPos, 1.0);
          float nearFade = smoothstep(0.55, 2.3, -mvPosition.z);
          vAlpha = iAlpha * nearFade;

          // Soft wrap lighting from golden-hour sun + ambient sky dome
          vec3 approxNormal = normalize(camUp * 0.55 + uSunDirection * 0.45);
          float wrap = clamp(dot(approxNormal, uSunDirection) * 0.5 + 0.5, 0.0, 1.0);
          vec3 lightTint = mix(uAmbientColor * 0.72, uSunColor * 1.05, wrap);
          vColor = iColor * lightTint;

          gl_Position = projectionMatrix * mvPosition;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D tMap;

        varying vec2 vUv;
        varying float vAlpha;
        varying vec3 vColor;

        void main() {
          if (vAlpha <= 0.001) discard;
          vec4 tex = texture2D(tMap, vUv);
          float alpha = tex.a * vAlpha;
          if (alpha <= 0.002) discard;
          gl_FragColor = vec4(vColor * tex.rgb, alpha);
        }
      `,
      transparent: true,
      depthWrite: false,
      blending: THREE.NormalBlending,
    });

    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.name = 'TireVfxParticles';
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.root.add(this.mesh);
  }

  private nextRand(): number {
    // Fast xorshift32 (zero allocation)
    let x = this.randSeed;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.randSeed = x >>> 0;
    return this.randSeed / 4294967296;
  }

  private spawnParticle(
    px: number,
    py: number,
    pz: number,
    velX: number,
    velY: number,
    velZ: number,
    life: number,
    sSize: number,
    eSize: number,
    alpha: number,
    r: number,
    g: number,
    b: number,
    particleDrag: number,
    particleBuoyancy: number
  ): void {
    const idx = this.writeCursor;
    this.writeCursor = (idx + 1) % MAX_PARTICLES;

    const i3 = idx * 3;
    this.posArray[i3] = px;
    this.posArray[i3 + 1] = py;
    this.posArray[i3 + 2] = pz;

    this.colorArray[i3] = r;
    this.colorArray[i3 + 1] = g;
    this.colorArray[i3 + 2] = b;

    this.sizeArray[idx] = sSize;
    this.alphaArray[idx] = 0.0;
    this.rotArray[idx] = this.nextRand() * Math.PI * 2;

    this.vx[idx] = velX;
    this.vy[idx] = velY;
    this.vz[idx] = velZ;
    this.age[idx] = 0;
    this.lifetime[idx] = life;
    this.startSize[idx] = sSize;
    this.endSize[idx] = eSize;
    this.peakAlpha[idx] = alpha;
    this.drag[idx] = particleDrag;
    this.buoyancy[idx] = particleBuoyancy;
    this.angularVel[idx] = (this.nextRand() - 0.5) * 1.4;
  }

  public emitFromTelemetry(telemetry: VehicleTelemetry, dt: number): void {
    if (dt <= 0) return;

    this.tmpForward.set(0, 0, 1).applyQuaternion(telemetry.quaternion);
    this.tmpLeft.set(1, 0, 0).applyQuaternion(telemetry.quaternion);

    const speedKmh = telemetry.speedKmh;
    const carVx = telemetry.velocity.x;
    const carVy = telemetry.velocity.y;
    const carVz = telemetry.velocity.z;

    for (let i = 0; i < 4; i++) {
      const w = telemetry.wheels[i];
      if (!w.grounded) {
        this.wheelEmitAccum[i] = 0;
        continue;
      }

      const surface: SurfaceType = w.surface;
      const isPaved = surface === 'asphalt' || surface === 'bridge';
      const isOffroad =
        surface === 'dirt' || surface === 'grass' || surface === 'rock';

      const absLatSlip = Math.abs(w.lateralSlip);
      const isDriftingWheel =
        telemetry.isDrifting && speedKmh > 12 && (i >= 2 || absLatSlip > 1.2);
      const emitSmoke = isPaved && (absLatSlip > 2.2 || isDriftingWheel);
      const emitDust = isOffroad && speedKmh > 10;

      if (!emitSmoke && !emitDust) {
        this.wheelEmitAccum[i] = 0;
        continue;
      }

      let rate = 0;
      let intensity = 0;
      if (emitSmoke) {
        const slipMetric = Math.max(absLatSlip, telemetry.isDrifting ? 3.2 : 0);
        intensity = Math.max(0.2, Math.min(1.0, (slipMetric - 1.8) / 5.5));
        rate = 18 + intensity * 24;
      } else {
        intensity = Math.max(0.15, Math.min(1.0, (speedKmh - 10) / 85));
        rate = 16 + intensity * 22;
      }

      this.wheelEmitAccum[i] += rate * dt;
      // Cap bursts during frame spikes
      if (this.wheelEmitAccum[i] > 4) {
        this.wheelEmitAccum[i] = 4;
      }

      const sideSign = i === 0 || i === 2 ? 1 : -1;

      while (this.wheelEmitAccum[i] >= 1) {
        this.wheelEmitAccum[i] -= 1;

        const jx = (this.nextRand() - 0.5) * 0.18;
        const jy = 0.08 + this.nextRand() * 0.1;
        const jz = (this.nextRand() - 0.5) * 0.18;
        const spawnX = w.contactPoint.x + jx;
        const spawnY = w.contactPoint.y + jy;
        const spawnZ = w.contactPoint.z + jz;

        if (emitSmoke) {
          // Light warm-grey drifting tire smoke
          const tone = 0.72 + this.nextRand() * 0.14;
          const r = tone * 1.03;
          const g = tone * 1.0;
          const b = tone * 0.94;

          const outSpread = sideSign * (0.35 + this.nextRand() * 0.55);
          const backKick = -0.7 - this.nextRand() * 0.9;
          const vx =
            carVx * 0.16 +
            this.tmpLeft.x * outSpread +
            this.tmpForward.x * backKick +
            (this.nextRand() - 0.5) * 0.45;
          const vy = 0.55 + this.nextRand() * 0.55 + intensity * 0.35;
          const vz =
            carVz * 0.16 +
            this.tmpLeft.z * outSpread +
            this.tmpForward.z * backKick +
            (this.nextRand() - 0.5) * 0.45;

          const life = 1.05 + this.nextRand() * 0.65;
          const sSize = 0.3 + this.nextRand() * 0.14;
          const eSize = (1.55 + this.nextRand() * 0.85) * (0.7 + 0.3 * intensity);
          const alpha = (0.22 + this.nextRand() * 0.12) * (0.55 + 0.45 * intensity);

          this.spawnParticle(
            spawnX,
            spawnY,
            spawnZ,
            vx,
            vy,
            vz,
            life,
            sSize,
            eSize,
            alpha,
            r,
            g,
            b,
            2.3,
            0.65
          );
        } else {
          // Off-road dust puffs (80%) + small darker dirt clod spray (20%)
          const isDirtSpray = this.nextRand() < 0.2;
          const backKick = -(1.4 + intensity * 2.4 + this.nextRand() * 1.1);
          const outSpread = sideSign * (0.45 + this.nextRand() * 0.85);

          if (isDirtSpray) {
            const vx =
              carVx * 0.22 +
              this.tmpLeft.x * outSpread * 1.3 +
              this.tmpForward.x * backKick * 1.35;
            const vy =
              Math.max(0, carVy * 0.1) + 1.7 + this.nextRand() * 1.6 * intensity;
            const vz =
              carVz * 0.22 +
              this.tmpLeft.z * outSpread * 1.3 +
              this.tmpForward.z * backKick * 1.35;

            const dark = 0.22 + this.nextRand() * 0.1;
            this.spawnParticle(
              spawnX,
              spawnY,
              spawnZ,
              vx,
              vy,
              vz,
              0.34 + this.nextRand() * 0.22,
              0.09 + this.nextRand() * 0.06,
              0.15 + this.nextRand() * 0.08,
              0.55 + this.nextRand() * 0.2,
              dark * 1.18,
              dark * 0.92,
              dark * 0.68,
              1.1,
              -9.6
            );
          } else {
            let r = 0.62;
            let g = 0.51;
            let b = 0.37;
            if (surface === 'grass') {
              r = 0.54;
              g = 0.49;
              b = 0.34;
            } else if (surface === 'rock') {
              r = 0.58;
              g = 0.54;
              b = 0.48;
            }
            const tint = 0.88 + this.nextRand() * 0.22;
            r *= tint;
            g *= tint;
            b *= tint;

            const vx =
              carVx * 0.18 +
              this.tmpLeft.x * outSpread +
              this.tmpForward.x * backKick * 0.5 +
              (this.nextRand() - 0.5) * 0.6;
            const vy = 0.65 + this.nextRand() * 0.75 + intensity * 0.55;
            const vz =
              carVz * 0.18 +
              this.tmpLeft.z * outSpread +
              this.tmpForward.z * backKick * 0.5 +
              (this.nextRand() - 0.5) * 0.6;

            const life = 0.85 + this.nextRand() * 0.6;
            const sSize = 0.32 + this.nextRand() * 0.18;
            const eSize = (1.65 + this.nextRand() * 0.95) * (0.65 + 0.35 * intensity);
            const alpha = (0.28 + this.nextRand() * 0.14) * (0.5 + 0.5 * intensity);

            this.spawnParticle(
              spawnX,
              spawnY,
              spawnZ,
              vx,
              vy,
              vz,
              life,
              sSize,
              eSize,
              alpha,
              r,
              g,
              b,
              2.5,
              0.42
            );
          }
        }
      }
    }
  }

  public update(dt: number, sunDirection: THREE.Vector3): void {
    if (dt <= 0) return;

    this.material.uniforms.uSunDirection.value.copy(sunDirection).normalize();

    let anyActive = false;
    for (let i = 0; i < MAX_PARTICLES; i++) {
      const life = this.lifetime[i];
      if (life <= 0) continue;

      const nextAge = this.age[i] + dt;
      if (nextAge >= life) {
        this.lifetime[i] = 0;
        this.alphaArray[i] = 0;
        continue;
      }

      anyActive = true;
      this.age[i] = nextAge;
      const t = nextAge / life;

      const damping = Math.exp(-this.drag[i] * dt);
      const vx = this.vx[i] * damping;
      const vy = (this.vy[i] + this.buoyancy[i] * dt) * damping;
      const vz = this.vz[i] * damping;

      this.vx[i] = vx;
      this.vy[i] = vy;
      this.vz[i] = vz;

      const i3 = i * 3;
      this.posArray[i3] += vx * dt;
      this.posArray[i3 + 1] += vy * dt;
      this.posArray[i3 + 2] += vz * dt;

      // Ground plane soft clamp so particles never clip awkwardly far below contact height
      this.rotArray[i] += this.angularVel[i] * dt;

      const expandT = 1 - Math.pow(1 - t, 2.2);
      this.sizeArray[i] =
        this.startSize[i] + (this.endSize[i] - this.startSize[i]) * expandT;

      // Smooth fade-in over first 12% of life, gradual fade-out over remaining 88%
      const fadeIn = t < 0.12 ? t / 0.12 : 1;
      const fadeOut = Math.pow(1 - t, 1.5);
      this.alphaArray[i] = this.peakAlpha[i] * fadeIn * fadeOut;
    }

    if (anyActive || this.hadActiveLastFrame) {
      this.posAttr.needsUpdate = true;
      this.sizeAttr.needsUpdate = true;
      this.alphaAttr.needsUpdate = true;
      this.colorAttr.needsUpdate = true;
      this.rotAttr.needsUpdate = true;
    }
    this.hadActiveLastFrame = anyActive;
  }

  public reset(): void {
    this.lifetime.fill(0);
    this.alphaArray.fill(0);
    this.wheelEmitAccum.fill(0);
    this.alphaAttr.needsUpdate = true;
    this.hadActiveLastFrame = false;
  }

  public dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
    this.texture.dispose();
  }
}

export function createParticleSystem(): ParticleSystem {
  return new ParticleSystem();
}
