import * as THREE from 'three';
import type { AudioSettings, OpponentAudioState, VehicleTelemetry } from '../types/game';
import { assetUrl } from '../utils/assetUrl';

const SOUND_URLS = {
  engine: assetUrl('assets/audio/engine.mp3'),
  accelerate: assetUrl('assets/audio/accelerate.mp3'),
  tire: assetUrl('assets/audio/tire-brake.mp3'),
  crash: assetUrl('assets/audio/crash.mp3'),
} as const;

type SoundKey = keyof typeof SOUND_URLS;

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function createSoftClipCurve(drive = 2.4): Float32Array<ArrayBuffer> {
  const samples = 1024;
  const buffer = new ArrayBuffer(samples * 4);
  const curve = new Float32Array(buffer);
  const norm = Math.tanh(drive);
  for (let i = 0; i < samples; i++) {
    const x = (i / (samples - 1)) * 2 - 1;
    curve[i] = Math.tanh(x * drive) / norm;
  }
  return curve;
}

function createPinkNoiseBuffer(ctx: AudioContext, durationSec = 4): AudioBuffer {
  const length = Math.floor(ctx.sampleRate * durationSec);
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const out = buffer.getChannelData(0);

  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let b3 = 0;
  let b4 = 0;
  let b5 = 0;
  let b6 = 0;

  for (let i = 0; i < length; i++) {
    const white = Math.random() * 2 - 1;
    b0 = 0.99886 * b0 + white * 0.0555179;
    b1 = 0.99332 * b1 + white * 0.0750759;
    b2 = 0.96900 * b2 + white * 0.1538520;
    b3 = 0.86650 * b3 + white * 0.3104856;
    b4 = 0.55000 * b4 + white * 0.5329522;
    b5 = -0.7616 * b5 - white * 0.0168980;
    const pink = b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362;
    b6 = white * 0.115926;
    out[i] = clamp(pink * 0.11, -1, 1);
  }
  return buffer;
}

interface OpponentVoice {
  panner: PannerNode;
  oscMain: OscillatorNode;
  oscHarm: OscillatorNode;
  subGain: GainNode;
  filter: BiquadFilterNode;
  gain: GainNode;
  lastSeenFrame: number;
}

export interface AudioEngineOptions {
  initialSettings?: Partial<AudioSettings>;
  onSettingsChange?: (settings: AudioSettings) => void;
}

/**
 * Web Audio API driving soundscape engine:
 * - Lazy gesture-unlocked AudioContext (zero autoplay errors)
 * - Blended sampled + warm multi-harmonic waveshaped player engine + gear-shift bark
 * - Asphalt/bridge tire squeal, dirt/grass/rock rolling noise, speed wind rush
 * - Rate-limited suspension thuds & crash impacts
 * - Gentle atmospheric mountain-pine breeze
 * - 3D HRTF positional opponent engine audio synced to camera AudioListener
 */
export class AudioEngine {
  private ctx: AudioContext | null = null;
  private unlockPromise: Promise<void> | null = null;
  private graphReady = false;
  private disposed = false;

  private muted: boolean;
  private masterVolume: number;
  private paused = false;
  private readonly onSettingsChange?: (settings: AudioSettings) => void;

  private masterGain: GainNode | null = null;
  private vehicleBusGain: GainNode | null = null;
  private ambientGain: GainNode | null = null;

  // Decoded audio buffers
  private readonly buffers: Partial<Record<SoundKey, AudioBuffer>> = {};
  private pinkNoiseBuffer: AudioBuffer | null = null;

  // Player engine synthesis + sample nodes
  private engineOscFund: OscillatorNode | null = null;
  private engineOsc2nd: OscillatorNode | null = null;
  private engineOscSub: OscillatorNode | null = null;
  private engineFilter: BiquadFilterNode | null = null;
  private engineSynthGain: GainNode | null = null;

  private engineSampleIdleSrc: AudioBufferSourceNode | null = null;
  private engineSampleIdleGain: GainNode | null = null;
  private engineSampleAccelSrc: AudioBufferSourceNode | null = null;
  private engineSampleAccelGain: GainNode | null = null;
  private engineSampleFilter: BiquadFilterNode | null = null;

  // Tire squeal
  private tireNoiseSrc: AudioBufferSourceNode | null = null;
  private tireNoiseFilter: BiquadFilterNode | null = null;
  private tireNoiseGain: GainNode | null = null;
  private tireSampleSrc: AudioBufferSourceNode | null = null;
  private tireSampleGain: GainNode | null = null;

  // Off-road rolling gravel/grass
  private gravelSrc: AudioBufferSourceNode | null = null;
  private gravelLowFilter: BiquadFilterNode | null = null;
  private gravelMidFilter: BiquadFilterNode | null = null;
  private gravelGain: GainNode | null = null;

  // Wind rush
  private windSrc: AudioBufferSourceNode | null = null;
  private windFilter: BiquadFilterNode | null = null;
  private windGain: GainNode | null = null;

  // Ambient forest wind-in-pines
  private forestSrc: AudioBufferSourceNode | null = null;
  private forestLfo: OscillatorNode | null = null;
  private forestRustleSrc: AudioBufferSourceNode | null = null;

  // Opponent 3D voices
  private readonly opponentVoices = new Map<string, OpponentVoice>();
  private frameCounter = 0;
  private pruneNow = 0;
  private readonly pruneOpponentVoiceBound = (voice: OpponentVoice, id: string): void => {
    if (voice.lastSeenFrame < this.frameCounter - 120) {
      this.destroyOpponentVoice(voice);
      this.opponentVoices.delete(id);
    } else if (voice.lastSeenFrame !== this.frameCounter) {
      voice.gain.gain.setTargetAtTime(0, this.pruneNow, 0.06);
    }
  };

  // Cooldowns & smoothed states
  private readonly wheelImpactCooldown = [0, 0, 0, 0];
  private collisionCooldown = 0;
  private shiftCooldown = 0;
  private shiftEnvelope = 0;
  private smoothTireLevel = 0;
  private smoothGravelLevel = 0;
  private smoothWindLevel = 0;
  private smoothRpm = 0.12;

  // Scratch vectors for zero-allocation AudioListener updates
  private readonly tmpCamPos = new THREE.Vector3();
  private readonly tmpCamForward = new THREE.Vector3();
  private readonly tmpCamUp = new THREE.Vector3();

  private readonly onKeyDownBound: (e: KeyboardEvent) => void;
  private readonly onGestureBound: () => void;

  constructor(options: AudioEngineOptions = {}) {
    this.muted = options.initialSettings?.muted ?? false;
    this.masterVolume = clamp(options.initialSettings?.masterVolume ?? 0.75, 0, 1);
    this.onSettingsChange = options.onSettingsChange;

    this.onKeyDownBound = this.handleKeyDown.bind(this);
    this.onGestureBound = () => {
      void this.unlock();
    };

    window.addEventListener('keydown', this.onKeyDownBound);
    window.addEventListener('pointerdown', this.onGestureBound, { passive: true });
    window.addEventListener('keydown', this.onGestureBound, { passive: true });
    window.addEventListener('touchstart', this.onGestureBound, { passive: true });
  }

  private handleKeyDown(e: KeyboardEvent): void {
    if (this.disposed || e.repeat) return;
    const active = document.activeElement;
    if (
      active &&
      (active.tagName === 'INPUT' ||
        active.tagName === 'TEXTAREA' ||
        (active as HTMLElement).isContentEditable)
    ) {
      return;
    }

    if (e.code === 'KeyM') {
      this.toggleMute();
    }
  }

  async unlock(): Promise<void> {
    if (this.disposed) return;
    if (this.unlockPromise) return this.unlockPromise;

    this.unlockPromise = (async () => {
      try {
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        if (!AudioCtx) return;

        if (!this.ctx) {
          this.ctx = new AudioCtx();
        }
        if (this.ctx.state === 'suspended') {
          await this.ctx.resume();
        }
        if (!this.graphReady && !this.disposed) {
          this.buildAudioGraph(this.ctx);
          this.graphReady = true;
          void this.loadAllSamples(this.ctx);
        }
        this.applyMasterAndPauseGains();
      } catch {
        // Ignore gesture/context restrictions until next user interaction
        this.unlockPromise = null;
      }
    })();

    return this.unlockPromise;
  }

  private buildAudioGraph(ctx: AudioContext): void {
    const now = ctx.currentTime;
    this.pinkNoiseBuffer = createPinkNoiseBuffer(ctx, 4.5);

    this.masterGain = ctx.createGain();
    this.masterGain.gain.setValueAtTime(this.muted ? 0 : this.masterVolume, now);

    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.setValueAtTime(-12, now);
    compressor.knee.setValueAtTime(14, now);
    compressor.ratio.setValueAtTime(4, now);
    compressor.attack.setValueAtTime(0.005, now);
    compressor.release.setValueAtTime(0.18, now);

    compressor.connect(this.masterGain);
    this.masterGain.connect(ctx.destination);

    this.vehicleBusGain = ctx.createGain();
    this.vehicleBusGain.gain.setValueAtTime(this.paused ? 0 : 1, now);
    this.vehicleBusGain.connect(compressor);

    this.ambientGain = ctx.createGain();
    this.ambientGain.gain.setValueAtTime(this.paused ? 0.2 : 1, now);
    this.ambientGain.connect(compressor);

    // 1. Player Engine Synth (warm multi-harmonic + soft saturation)
    const shaper = ctx.createWaveShaper();
    shaper.curve = createSoftClipCurve(2.2);
    shaper.oversample = '2x';

    this.engineFilter = ctx.createBiquadFilter();
    this.engineFilter.type = 'lowpass';
    this.engineFilter.frequency.setValueAtTime(320, now);
    this.engineFilter.Q.setValueAtTime(1.6, now);

    this.engineSynthGain = ctx.createGain();
    this.engineSynthGain.gain.setValueAtTime(0.16, now);

    this.engineOscFund = ctx.createOscillator();
    this.engineOscFund.type = 'sawtooth';
    this.engineOscFund.frequency.setValueAtTime(42, now);

    this.engineOsc2nd = ctx.createOscillator();
    this.engineOsc2nd.type = 'triangle';
    this.engineOsc2nd.frequency.setValueAtTime(84, now);
    const osc2Gain = ctx.createGain();
    osc2Gain.gain.setValueAtTime(0.55, now);

    this.engineOscSub = ctx.createOscillator();
    this.engineOscSub.type = 'sine';
    this.engineOscSub.frequency.setValueAtTime(21, now);
    const oscSubGain = ctx.createGain();
    oscSubGain.gain.setValueAtTime(0.45, now);

    this.engineOscFund.connect(shaper);
    this.engineOsc2nd.connect(osc2Gain);
    osc2Gain.connect(shaper);
    this.engineOscSub.connect(oscSubGain);
    oscSubGain.connect(shaper);

    shaper.connect(this.engineFilter);
    this.engineFilter.connect(this.engineSynthGain);
    this.engineSynthGain.connect(this.vehicleBusGain);

    this.engineOscFund.start(now);
    this.engineOsc2nd.start(now);
    this.engineOscSub.start(now);

    // Sampled engine filter bus (sources attached once decoded)
    this.engineSampleFilter = ctx.createBiquadFilter();
    this.engineSampleFilter.type = 'lowpass';
    this.engineSampleFilter.frequency.setValueAtTime(950, now);
    this.engineSampleFilter.connect(this.vehicleBusGain);

    this.engineSampleIdleGain = ctx.createGain();
    this.engineSampleIdleGain.gain.setValueAtTime(0, now);
    this.engineSampleIdleGain.connect(this.engineSampleFilter);

    this.engineSampleAccelGain = ctx.createGain();
    this.engineSampleAccelGain.gain.setValueAtTime(0, now);
    this.engineSampleAccelGain.connect(this.engineSampleFilter);

    // 2. Tire Squeal (procedural resonant bandpass + sampled tire loop)
    this.tireNoiseSrc = ctx.createBufferSource();
    this.tireNoiseSrc.buffer = this.pinkNoiseBuffer;
    this.tireNoiseSrc.loop = true;

    this.tireNoiseFilter = ctx.createBiquadFilter();
    this.tireNoiseFilter.type = 'bandpass';
    this.tireNoiseFilter.frequency.setValueAtTime(1280, now);
    this.tireNoiseFilter.Q.setValueAtTime(4.2, now);

    this.tireNoiseGain = ctx.createGain();
    this.tireNoiseGain.gain.setValueAtTime(0, now);

    this.tireNoiseSrc.connect(this.tireNoiseFilter);
    this.tireNoiseFilter.connect(this.tireNoiseGain);
    this.tireNoiseGain.connect(this.vehicleBusGain);
    this.tireNoiseSrc.start(now);

    this.tireSampleGain = ctx.createGain();
    this.tireSampleGain.gain.setValueAtTime(0, now);
    this.tireSampleGain.connect(this.vehicleBusGain);

    // 3. Gravel / Grass Rolling Noise
    this.gravelSrc = ctx.createBufferSource();
    this.gravelSrc.buffer = this.pinkNoiseBuffer;
    this.gravelSrc.loop = true;

    this.gravelLowFilter = ctx.createBiquadFilter();
    this.gravelLowFilter.type = 'lowpass';
    this.gravelLowFilter.frequency.setValueAtTime(340, now);

    this.gravelMidFilter = ctx.createBiquadFilter();
    this.gravelMidFilter.type = 'bandpass';
    this.gravelMidFilter.frequency.setValueAtTime(780, now);
    this.gravelMidFilter.Q.setValueAtTime(1.1, now);

    this.gravelGain = ctx.createGain();
    this.gravelGain.gain.setValueAtTime(0, now);

    this.gravelSrc.connect(this.gravelLowFilter);
    this.gravelSrc.connect(this.gravelMidFilter);
    this.gravelLowFilter.connect(this.gravelGain);
    this.gravelMidFilter.connect(this.gravelGain);
    this.gravelGain.connect(this.vehicleBusGain);
    this.gravelSrc.start(now);

    // 4. Wind Rush
    this.windSrc = ctx.createBufferSource();
    this.windSrc.buffer = this.pinkNoiseBuffer;
    this.windSrc.loop = true;

    this.windFilter = ctx.createBiquadFilter();
    this.windFilter.type = 'bandpass';
    this.windFilter.frequency.setValueAtTime(420, now);
    this.windFilter.Q.setValueAtTime(0.65, now);

    this.windGain = ctx.createGain();
    this.windGain.gain.setValueAtTime(0, now);

    this.windSrc.connect(this.windFilter);
    this.windFilter.connect(this.windGain);
    this.windGain.connect(this.vehicleBusGain);
    this.windSrc.start(now);

    // 5. Ambient Forest Soundscape (subtle wind in mountain pines)
    this.forestSrc = ctx.createBufferSource();
    this.forestSrc.buffer = this.pinkNoiseBuffer;
    this.forestSrc.loop = true;

    const forestBand = ctx.createBiquadFilter();
    forestBand.type = 'bandpass';
    forestBand.frequency.setValueAtTime(380, now);
    forestBand.Q.setValueAtTime(0.85, now);

    const forestBedGain = ctx.createGain();
    forestBedGain.gain.setValueAtTime(0.055, now);

    this.forestLfo = ctx.createOscillator();
    this.forestLfo.type = 'sine';
    this.forestLfo.frequency.setValueAtTime(0.11, now);
    const lfoDepth = ctx.createGain();
    lfoDepth.gain.setValueAtTime(140, now);
    this.forestLfo.connect(lfoDepth);
    lfoDepth.connect(forestBand.frequency);

    this.forestSrc.connect(forestBand);
    forestBand.connect(forestBedGain);
    forestBedGain.connect(this.ambientGain);
    this.forestSrc.start(now);
    this.forestLfo.start(now);

    this.forestRustleSrc = ctx.createBufferSource();
    this.forestRustleSrc.buffer = this.pinkNoiseBuffer;
    this.forestRustleSrc.loop = true;

    const rustleFilter = ctx.createBiquadFilter();
    rustleFilter.type = 'bandpass';
    rustleFilter.frequency.setValueAtTime(1650, now);
    rustleFilter.Q.setValueAtTime(1.4, now);

    const rustleGain = ctx.createGain();
    rustleGain.gain.setValueAtTime(0.015, now);

    this.forestRustleSrc.connect(rustleFilter);
    rustleFilter.connect(rustleGain);
    rustleGain.connect(this.ambientGain);
    this.forestRustleSrc.start(now);
  }

  private async loadAllSamples(ctx: AudioContext): Promise<void> {
    const entries = Object.entries(SOUND_URLS) as Array<[SoundKey, string]>;
    await Promise.all(
      entries.map(async ([key, url]) => {
        try {
          const resp = await fetch(url);
          if (!resp.ok) return;
          const arrayBuf = await resp.arrayBuffer();
          if (this.disposed) return;
          const decoded = await ctx.decodeAudioData(arrayBuf);
          if (this.disposed) return;
          this.buffers[key] = decoded;
          this.attachLoopSample(key, decoded);
        } catch {
          // Procedural synthesis keeps playing seamlessly if a sample fails
        }
      })
    );
  }

  private attachLoopSample(key: SoundKey, buffer: AudioBuffer): void {
    const ctx = this.ctx;
    if (!ctx || this.disposed) return;
    const now = ctx.currentTime;

    if (key === 'engine' && this.engineSampleIdleGain && !this.engineSampleIdleSrc) {
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.loop = true;
      src.connect(this.engineSampleIdleGain);
      src.start(now);
      this.engineSampleIdleSrc = src;
    } else if (key === 'accelerate' && this.engineSampleAccelGain && !this.engineSampleAccelSrc) {
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.loop = true;
      src.connect(this.engineSampleAccelGain);
      src.start(now);
      this.engineSampleAccelSrc = src;
    } else if (key === 'tire' && this.tireSampleGain && !this.tireSampleSrc) {
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.loop = true;
      src.connect(this.tireSampleGain);
      src.start(now);
      this.tireSampleSrc = src;
    }
  }

  private applyMasterAndPauseGains(): void {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    if (this.masterGain) {
      const targetMaster = this.muted ? 0 : this.masterVolume;
      this.masterGain.gain.setTargetAtTime(targetMaster, now, 0.03);
    }
    if (this.vehicleBusGain) {
      this.vehicleBusGain.gain.setTargetAtTime(this.paused ? 0 : 1, now, 0.04);
    }
    if (this.ambientGain) {
      this.ambientGain.gain.setTargetAtTime(this.paused ? 0.18 : 1, now, 0.08);
    }
  }

  private emitSettingsChange(): void {
    this.onSettingsChange?.(this.getSettings());
  }

  setMuted(muted: boolean): void {
    if (this.muted === muted) return;
    this.muted = muted;
    this.applyMasterAndPauseGains();
    this.emitSettingsChange();
  }

  toggleMute(): boolean {
    this.setMuted(!this.muted);
    return this.muted;
  }

  isMuted(): boolean {
    return this.muted;
  }

  setMasterVolume(volume: number): void {
    const clamped = clamp(volume, 0, 1);
    if (Math.abs(this.masterVolume - clamped) < 0.001) return;
    this.masterVolume = clamped;
    this.applyMasterAndPauseGains();
    this.emitSettingsChange();
  }

  getMasterVolume(): number {
    return this.masterVolume;
  }

  getSettings(): AudioSettings {
    return {
      muted: this.muted,
      masterVolume: this.masterVolume,
    };
  }

  setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    this.applyMasterAndPauseGains();
  }

  private triggerSuspensionThud(impulse: number): void {
    const ctx = this.ctx;
    if (!ctx || !this.vehicleBusGain || this.paused) return;

    const now = ctx.currentTime;
    const intensity = clamp((impulse - 15) / 140, 0.12, 1.0);

    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(92 + intensity * 24, now);
    osc.frequency.exponentialRampToValueAtTime(36, now + 0.11);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(0.24 * intensity, now + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.13);

    osc.connect(gain);
    gain.connect(this.vehicleBusGain);
    osc.start(now);
    osc.stop(now + 0.14);
  }

  private triggerCollision(impulse: number): void {
    const ctx = this.ctx;
    if (!ctx || !this.vehicleBusGain || this.paused) return;

    const now = ctx.currentTime;
    const intensity = clamp((impulse - 10) / 180, 0.15, 1.0);

    if (this.buffers.crash) {
      const src = ctx.createBufferSource();
      src.buffer = this.buffers.crash;
      src.playbackRate.setValueAtTime(0.9 + Math.random() * 0.22, now);

      const g = ctx.createGain();
      g.gain.setValueAtTime(0.38 * intensity, now);
      src.connect(g);
      g.connect(this.vehicleBusGain);
      src.start(now);
      src.stop(now + Math.min(this.buffers.crash.duration, 1.2));
    }

    // Low-end body thump
    const thud = ctx.createOscillator();
    thud.type = 'triangle';
    thud.frequency.setValueAtTime(105, now);
    thud.frequency.exponentialRampToValueAtTime(28, now + 0.18);

    const thudGain = ctx.createGain();
    thudGain.gain.setValueAtTime(0.32 * intensity, now);
    thudGain.gain.exponentialRampToValueAtTime(0.001, now + 0.2);

    thud.connect(thudGain);
    thudGain.connect(this.vehicleBusGain);
    thud.start(now);
    thud.stop(now + 0.21);
  }

  private triggerShiftBark(): void {
    const ctx = this.ctx;
    if (!ctx || !this.vehicleBusGain || this.paused) return;

    const now = ctx.currentTime;
    if (this.pinkNoiseBuffer) {
      const pop = ctx.createBufferSource();
      pop.buffer = this.pinkNoiseBuffer;

      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(220, now);
      bp.Q.setValueAtTime(2.2, now);

      const g = ctx.createGain();
      g.gain.setValueAtTime(0.12, now);
      g.gain.exponentialRampToValueAtTime(0.001, now + 0.085);

      pop.connect(bp);
      bp.connect(g);
      g.connect(this.vehicleBusGain);
      pop.start(now, Math.random() * 2.0, 0.09);
    }
  }

  private syncAudioListener(ctx: AudioContext, camera: THREE.Camera): void {
    camera.getWorldPosition(this.tmpCamPos);
    camera.getWorldDirection(this.tmpCamForward);
    this.tmpCamUp.copy(camera.up).applyQuaternion(camera.quaternion).normalize();

    const listener = ctx.listener;
    const now = ctx.currentTime;

    if (listener.positionX) {
      listener.positionX.setTargetAtTime(this.tmpCamPos.x, now, 0.015);
      listener.positionY.setTargetAtTime(this.tmpCamPos.y, now, 0.015);
      listener.positionZ.setTargetAtTime(this.tmpCamPos.z, now, 0.015);
      listener.forwardX.setTargetAtTime(this.tmpCamForward.x, now, 0.015);
      listener.forwardY.setTargetAtTime(this.tmpCamForward.y, now, 0.015);
      listener.forwardZ.setTargetAtTime(this.tmpCamForward.z, now, 0.015);
      listener.upX.setTargetAtTime(this.tmpCamUp.x, now, 0.015);
      listener.upY.setTargetAtTime(this.tmpCamUp.y, now, 0.015);
      listener.upZ.setTargetAtTime(this.tmpCamUp.z, now, 0.015);
    } else if (typeof listener.setPosition === 'function') {
      listener.setPosition(this.tmpCamPos.x, this.tmpCamPos.y, this.tmpCamPos.z);
      listener.setOrientation(
        this.tmpCamForward.x,
        this.tmpCamForward.y,
        this.tmpCamForward.z,
        this.tmpCamUp.x,
        this.tmpCamUp.y,
        this.tmpCamUp.z
      );
    }
  }

  private createOpponentVoice(ctx: AudioContext): OpponentVoice {
    const now = ctx.currentTime;
    const panner = ctx.createPanner();
    try {
      panner.panningModel = 'HRTF';
    } catch {
      panner.panningModel = 'equalpower';
    }
    panner.distanceModel = 'inverse';
    panner.refDistance = 7;
    panner.maxDistance = 150;
    panner.rolloffFactor = 1.4;

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(420, now);
    filter.Q.setValueAtTime(1.4, now);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0, now);

    const oscMain = ctx.createOscillator();
    oscMain.type = 'sawtooth';
    oscMain.frequency.setValueAtTime(52, now);

    const oscHarm = ctx.createOscillator();
    oscHarm.type = 'triangle';
    oscHarm.frequency.setValueAtTime(104, now);

    const subGain = ctx.createGain();
    subGain.gain.setValueAtTime(0.5, now);

    oscMain.connect(filter);
    oscHarm.connect(subGain);
    subGain.connect(filter);
    filter.connect(gain);
    gain.connect(panner);
    if (this.vehicleBusGain) {
      panner.connect(this.vehicleBusGain);
    }

    oscMain.start(now);
    oscHarm.start(now);

    return {
      panner,
      oscMain,
      oscHarm,
      subGain,
      filter,
      gain,
      lastSeenFrame: this.frameCounter,
    };
  }

  private destroyOpponentVoice(voice: OpponentVoice): void {
    try {
      voice.oscMain.stop();
      voice.oscHarm.stop();
      voice.oscMain.disconnect();
      voice.oscHarm.disconnect();
      voice.filter.disconnect();
      voice.gain.disconnect();
      voice.panner.disconnect();
    } catch {
      // Ignore already-stopped nodes
    }
  }

  private updateOpponents(ctx: AudioContext, opponents: OpponentAudioState[] | undefined): void {
    this.frameCounter++;
    const now = ctx.currentTime;

    if (opponents && opponents.length > 0 && !this.paused) {
      for (let i = 0; i < opponents.length; i++) {
        const opp = opponents[i];
        let voice = this.opponentVoices.get(opp.id);
        if (!voice) {
          voice = this.createOpponentVoice(ctx);
          this.opponentVoices.set(opp.id, voice);
        }
        voice.lastSeenFrame = this.frameCounter;

        if (voice.panner.positionX) {
          voice.panner.positionX.setTargetAtTime(opp.position.x, now, 0.02);
          voice.panner.positionY.setTargetAtTime(opp.position.y, now, 0.02);
          voice.panner.positionZ.setTargetAtTime(opp.position.z, now, 0.02);
        } else if (typeof voice.panner.setPosition === 'function') {
          voice.panner.setPosition(opp.position.x, opp.position.y, opp.position.z);
        }

        const rpm = clamp(opp.rpmNormalized, 0.08, 1);
        const throttle = clamp(opp.throttle, 0, 1);
        const freq = 40 + rpm * 108;
        voice.oscMain.frequency.setTargetAtTime(freq, now, 0.04);
        voice.oscHarm.frequency.setTargetAtTime(freq * 2.0, now, 0.04);
        voice.filter.frequency.setTargetAtTime(320 + rpm * 1500 + throttle * 650, now, 0.05);
        voice.gain.gain.setTargetAtTime(0.085 + throttle * 0.075 + rpm * 0.04, now, 0.05);
      }
    }

    this.pruneNow = now;
    if (this.opponentVoices.size > 0) {
      this.opponentVoices.forEach(this.pruneOpponentVoiceBound);
    }
  }

  update(
    dt: number,
    telemetry: VehicleTelemetry,
    camera: THREE.Camera,
    opponents?: OpponentAudioState[]
  ): void {
    if (this.disposed || !this.ctx || !this.graphReady || this.ctx.state !== 'running') {
      return;
    }

    const ctx = this.ctx;
    const now = ctx.currentTime;
    const clampedDt = clamp(dt, 0.001, 0.05);

    this.syncAudioListener(ctx, camera);
    this.updateOpponents(ctx, opponents);

    if (this.paused) return;

    // Cooldown timers
    for (let i = 0; i < 4; i++) {
      if (this.wheelImpactCooldown[i] > 0) {
        this.wheelImpactCooldown[i] = Math.max(0, this.wheelImpactCooldown[i] - clampedDt);
      }
    }
    if (this.collisionCooldown > 0) {
      this.collisionCooldown = Math.max(0, this.collisionCooldown - clampedDt);
    }
    if (this.shiftCooldown > 0) {
      this.shiftCooldown = Math.max(0, this.shiftCooldown - clampedDt);
    }
    if (this.shiftEnvelope > 0) {
      this.shiftEnvelope = Math.max(0, this.shiftEnvelope - clampedDt * 6.5);
    }

    // Gear-shift bark & brief RPM dip
    if (telemetry.gearShiftEvent && this.shiftCooldown <= 0) {
      this.shiftCooldown = 0.16;
      this.shiftEnvelope = 1.0;
      this.triggerShiftBark();
    }

    // 1. Player Engine
    const targetRpm = clamp(telemetry.rpmNormalized, 0.08, 1.0);
    this.smoothRpm += (targetRpm - this.smoothRpm) * (1 - Math.exp(-16 * clampedDt));
    const rpmEffective = clamp(this.smoothRpm - this.shiftEnvelope * 0.09, 0.08, 1.0);
    const throttle = clamp(telemetry.throttle, 0, 1);

    const fundFreq = 37 + rpmEffective * 116;
    this.engineOscFund?.frequency.setTargetAtTime(fundFreq, now, 0.025);
    this.engineOsc2nd?.frequency.setTargetAtTime(fundFreq * 2.005, now, 0.025);
    this.engineOscSub?.frequency.setTargetAtTime(fundFreq * 0.5, now, 0.025);

    const cutoff = 260 + rpmEffective * 1750 + throttle * 850;
    this.engineFilter?.frequency.setTargetAtTime(cutoff, now, 0.035);
    this.engineSampleFilter?.frequency.setTargetAtTime(580 + rpmEffective * 2400 + throttle * 900, now, 0.04);

    const hasSampleEngine = Boolean(this.engineSampleIdleSrc || this.engineSampleAccelSrc);
    const synthVol = (hasSampleEngine ? 0.105 : 0.165) * (0.62 + throttle * 0.38) * (0.75 + rpmEffective * 0.25);
    this.engineSynthGain?.gain.setTargetAtTime(synthVol, now, 0.035);

    const samplePitch = 0.68 + rpmEffective * 1.38;
    if (this.engineSampleIdleSrc && this.engineSampleIdleGain) {
      this.engineSampleIdleSrc.playbackRate.setTargetAtTime(samplePitch, now, 0.035);
      const idleWeight = (1 - throttle * 0.65) * (1 - clamp((rpmEffective - 0.5) * 1.4, 0, 0.75));
      this.engineSampleIdleGain.gain.setTargetAtTime(0.11 * idleWeight, now, 0.045);
    }
    if (this.engineSampleAccelSrc && this.engineSampleAccelGain) {
      this.engineSampleAccelSrc.playbackRate.setTargetAtTime(0.64 + rpmEffective * 1.25, now, 0.035);
      const accelWeight = clamp(throttle * 0.75 + rpmEffective * 0.45, 0.05, 1.0);
      this.engineSampleAccelGain.gain.setTargetAtTime(0.125 * accelWeight, now, 0.045);
    }

    // 2. Analyze wheel contacts for Tire Squeal, Gravel/Grass Noise, and Suspension Thuds
    let maxAsphaltSlip = 0;
    let offroadWheelCount = 0;

    for (let i = 0; i < 4; i++) {
      const w = telemetry.wheels[i];
      if (w.grounded) {
        if (w.surface === 'asphalt' || w.surface === 'bridge') {
          const latSlip = Math.abs(w.lateralSlip);
          const longSlip = (telemetry.isBraking || telemetry.isHandbraking) ? Math.abs(w.longitudinalSlip) * 0.55 : 0;
          const slip = Math.max(latSlip, longSlip);
          if (slip > maxAsphaltSlip) maxAsphaltSlip = slip;
        } else {
          // dirt, grass, or rock
          offroadWheelCount++;
        }
      }

      if (w.impactImpulse > 18 && this.wheelImpactCooldown[i] <= 0) {
        this.wheelImpactCooldown[i] = 0.14;
        this.triggerSuspensionThud(w.impactImpulse);
      }
    }

    // Tire Squeal level
    const speedFactor = clamp(telemetry.speedKmh / 22, 0, 1);
    const targetTire = clamp((maxAsphaltSlip - 0.18) / 0.55, 0, 1) * speedFactor;
    this.smoothTireLevel += (targetTire - this.smoothTireLevel) * (1 - Math.exp(-14 * clampedDt));

    const tireCutoff = 1120 + this.smoothTireLevel * 520 + speedFactor * 140;
    this.tireNoiseFilter?.frequency.setTargetAtTime(tireCutoff, now, 0.04);
    const hasTireSample = Boolean(this.tireSampleSrc);
    this.tireNoiseGain?.gain.setTargetAtTime(
      this.smoothTireLevel * (hasTireSample ? 0.095 : 0.16),
      now,
      0.035
    );
    if (this.tireSampleSrc && this.tireSampleGain) {
      this.tireSampleSrc.playbackRate.setTargetAtTime(0.88 + this.smoothTireLevel * 0.28, now, 0.05);
      this.tireSampleGain.gain.setTargetAtTime(this.smoothTireLevel * 0.14, now, 0.035);
    }

    // Gravel / Grass rolling noise
    const offroadFrac = offroadWheelCount * 0.25;
    const speedRoll = clamp(telemetry.speedMs / 28, 0, 1);
    const targetGravel = offroadFrac * speedRoll;
    this.smoothGravelLevel += (targetGravel - this.smoothGravelLevel) * (1 - Math.exp(-10 * clampedDt));

    this.gravelLowFilter?.frequency.setTargetAtTime(240 + speedRoll * 260, now, 0.05);
    this.gravelMidFilter?.frequency.setTargetAtTime(620 + speedRoll * 440, now, 0.05);
    this.gravelGain?.gain.setTargetAtTime(this.smoothGravelLevel * 0.22, now, 0.04);

    // 3. Wind Rush (> 45 km/h)
    const targetWind = clamp((telemetry.speedKmh - 45) / 175, 0, 1);
    this.smoothWindLevel += (targetWind - this.smoothWindLevel) * (1 - Math.exp(-5.5 * clampedDt));
    this.windFilter?.frequency.setTargetAtTime(340 + this.smoothWindLevel * 1050, now, 0.06);
    this.windGain?.gain.setTargetAtTime(Math.pow(this.smoothWindLevel, 1.35) * 0.15, now, 0.05);

    // 4. Chassis Collisions
    if (telemetry.collisionImpulse > 12 && this.collisionCooldown <= 0) {
      this.collisionCooldown = 0.18;
      this.triggerCollision(telemetry.collisionImpulse);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    window.removeEventListener('keydown', this.onKeyDownBound);
    window.removeEventListener('pointerdown', this.onGestureBound);
    window.removeEventListener('keydown', this.onGestureBound);
    window.removeEventListener('touchstart', this.onGestureBound);

    for (const voice of this.opponentVoices.values()) {
      this.destroyOpponentVoice(voice);
    }
    this.opponentVoices.clear();

    const stopSources: Array<AudioScheduledSourceNode | null> = [
      this.engineOscFund,
      this.engineOsc2nd,
      this.engineOscSub,
      this.engineSampleIdleSrc,
      this.engineSampleAccelSrc,
      this.tireNoiseSrc,
      this.tireSampleSrc,
      this.gravelSrc,
      this.windSrc,
      this.forestSrc,
      this.forestLfo,
      this.forestRustleSrc,
    ];
    for (const src of stopSources) {
      try {
        src?.stop();
        src?.disconnect();
      } catch {
        // Ignore already-stopped sources
      }
    }

    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }
}
