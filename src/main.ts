import * as THREE from 'three';
import './style.css';
import { loadCar } from './car';
import { createTerrain } from './terrain';
import { createLighting } from './lighting';
import { PhysicsWorld, type VehicleControlInput } from './physics';
import { createParticleSystem } from './vfx';
import { RaceManager } from './ai';
import { InputManager } from './driving/InputManager';
import { OrbitChaseCamera } from './camera';
import { AudioEngine } from './audio';
import { HudUI, MenuUI, MinimapUI } from './ui';
import { DebugOverlay } from './debug';
import {
  MultiplayerManager,
  generateRoomCode,
  getInitialRoomFromUrl,
} from './multiplayer';
import type {
  CarVisualState,
  GraphicsQuality,
  OpponentAudioState,
  PerformanceStats,
  RaceStanding,
  VehicleTelemetry,
} from './types/game';

const P99_WINDOW = 120;

function setLoadingProgress(percent: number, message: string): void {
  const fill = document.getElementById('loading-bar-fill');
  const status = document.getElementById('loading-status');
  if (fill) fill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
  if (status) status.textContent = message;
}

function hideLoadingOverlay(): void {
  const overlay = document.getElementById('loading-overlay');
  if (!overlay) return;
  overlay.classList.add('hidden');
  window.setTimeout(() => overlay.remove(), 500);
}

async function bootstrap(): Promise<void> {
  const appContainer = document.getElementById('app') ?? document.body;

  const renderer = new THREE.WebGLRenderer({
    antialias: true,
    powerPreference: 'high-performance',
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
  renderer.setSize(window.innerWidth, window.innerHeight);
  appContainer.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(
    50,
    window.innerWidth / window.innerHeight,
    0.25,
    1800
  );

  setLoadingProgress(8, 'Loading golden-hour sky & HDRI lighting...');
  const lighting = await createLighting(renderer, scene, camera);

  setLoadingProgress(24, 'Sculpting mountain pass, bridge, tunnel & forest...');
  const [terrain, car] = await Promise.all([
    createTerrain(renderer),
    loadCar(),
  ]);

  setLoadingProgress(48, 'Calibrating PBR materials & shadow cascades...');
  scene.add(terrain.root);
  scene.add(car.root);
  lighting.auditAndCalibrateMaterials(terrain.root);
  lighting.auditAndCalibrateMaterials(car.root);

  setLoadingProgress(60, 'Building physics world & opponent grid...');
  const physicsWorld = await PhysicsWorld.create(
    terrain.physicsData,
    terrain.getSurfaceAt
  );
  const playerVehicle = physicsWorld.createVehicle(
    car.metrics,
    terrain.spawnPoint
  );

  const raceManager = await RaceManager.create({
    scene,
    terrain,
    physicsWorld,
    playerVehicle,
    playerName: 'YOU',
    totalLaps: 3,
    lighting,
  });

  setLoadingProgress(78, 'Initializing particle effects, audio & UI...');
  const particles = createParticleSystem();
  scene.add(particles.root);

  const inputManager = new InputManager();
  const orbitCamera = new OrbitChaseCamera({
    camera,
    domElement: renderer.domElement,
    terrain,
  });

  const hud = new HudUI(appContainer);
  const minimap = new MinimapUI(terrain.getMinimapPath(), appContainer);
  hud.setVisible(false);
  minimap.setVisible(false);

  let currentQuality: GraphicsQuality = 'high';
  let paused = false;
  let raceStarted = false;
  let finishShown = false;

  let menuUI!: MenuUI;

  const audio = new AudioEngine({
    initialSettings: { muted: false, masterVolume: 0.75 },
    onSettingsChange: (settings) => {
      menuUI?.syncAudioSettings(settings);
    },
  });

  const debugOverlay = new DebugOverlay({
    container: appContainer,
    initialVisible: false,
  });

  const multiplayer = new MultiplayerManager({
    scene,
    lighting,
    onPeerCountChange: (count, code) => {
      menuUI?.setMultiplayerStatus(code, count);
    },
  });

  const combinedStandings: RaceStanding[] = [];
  const combinedAudioStates: OpponentAudioState[] = [];

  const syncImmediate = (): void => {
    const tel = playerVehicle.getTelemetry();
    orbitCamera.snapToTarget(tel.interpolatedPosition, tel.interpolatedQuaternion);
    carVisualState.position.copy(tel.interpolatedPosition);
    carVisualState.quaternion.copy(tel.interpolatedQuaternion);
    carVisualState.wheelSteerAngle = tel.wheelSteerAngle;
    for (let i = 0; i < 4; i++) {
      carVisualState.wheelSpinAngles[i] = tel.wheelSpinAngles[i];
      carVisualState.wheelSuspensionOffsets[i] = tel.wheelSuspensionOffsets[i];
    }
    carVisualState.isBraking = tel.isBraking;
    carVisualState.isReversing = tel.isReversing;
    carVisualState.headlightsOn = true;
    carVisualState.speedKmh = tel.speedKmh;
    car.update(carVisualState, 0);
  };

  menuUI = new MenuUI({
    container: appContainer,
    initialAudio: { muted: false, masterVolume: 0.75 },
    initialQuality: currentQuality,
    initialRoomCode: getInitialRoomFromUrl() || generateRoomCode(),
    callbacks: {
      onStart: () => {
        multiplayer.leave();
        void audio.unlock();
        audio.setPaused(false);
        raceStarted = true;
        paused = false;
        finishShown = false;
        raceManager.startRace();
        hud.setVisible(true);
        minimap.setVisible(true);
      },
      onStartMultiplayer: (roomCode, playerName) => {
        void audio.unlock();
        audio.setPaused(false);
        raceStarted = true;
        paused = false;
        finishShown = false;
        raceManager.startRace();
        multiplayer.join(roomCode, playerName);
        hud.setVisible(true);
        minimap.setVisible(true);
      },
      onResume: () => {
        paused = false;
        raceManager.setPaused(false);
        audio.setPaused(false);
      },
      onPauseToggle: (isPaused) => {
        paused = isPaused;
        raceManager.setPaused(isPaused);
        audio.setPaused(isPaused);
      },
      onRestart: () => {
        void audio.unlock();
        paused = false;
        raceStarted = true;
        finishShown = false;
        particles.reset();
        raceManager.resetRace();
        raceManager.startRace();
        audio.setPaused(false);
        syncImmediate();
        hud.setVisible(true);
        minimap.setVisible(true);
      },
      onVolumeChange: (vol) => {
        void audio.unlock();
        audio.setMasterVolume(vol);
      },
      onMuteToggle: (muted) => {
        void audio.unlock();
        audio.setMuted(muted);
      },
      onQualityChange: (quality) => {
        currentQuality = quality;
        lighting.setQuality(quality);
        if (quality === 'low' || quality === 'medium') {
          car.setReflectionMap?.(null);
          raceManager.setReflectionMap(null);
        }
      },
    },
  });

  // Pre-allocated frame objects (zero per-frame heap allocations)
  const carVisualState: CarVisualState = {
    position: new THREE.Vector3(),
    quaternion: new THREE.Quaternion(),
    wheelSteerAngle: 0,
    wheelSpinAngles: [0, 0, 0, 0],
    wheelSuspensionOffsets: [0, 0, 0, 0],
    isBraking: false,
    isReversing: false,
    headlightsOn: true,
    speedKmh: 0,
  };

  const controlInput: VehicleControlInput = {
    throttle: 0,
    brake: 0,
    steer: 0,
    handbrake: false,
  };

  const hiddenForProbe: THREE.Object3D[] = [car.root];

  const perfStats: PerformanceStats = {
    frameTimeMs: 16.6,
    fps: 60,
    p99FrameTimeMs: 16.6,
    physicsTimeMs: 0,
    renderTimeMs: 0,
    drawCalls: 0,
    triangles: 0,
  };

  const frameRing = new Float32Array(P99_WINDOW);
  const frameSortScratch = new Float32Array(P99_WINDOW);
  let frameRingHead = 0;
  let frameRingCount = 0;

  const computeP99 = (ms: number): number => {
    frameRing[frameRingHead] = ms;
    frameRingHead = (frameRingHead + 1) % P99_WINDOW;
    if (frameRingCount < P99_WINDOW) frameRingCount++;
    for (let i = 0; i < frameRingCount; i++) {
      frameSortScratch[i] = frameRing[i];
    }
    frameSortScratch.subarray(0, frameRingCount).sort();
    const idx = Math.min(frameRingCount - 1, Math.floor(frameRingCount * 0.99));
    return frameSortScratch[idx];
  };

  const copyTelemetryToVisual = (tel: VehicleTelemetry, headlightsOn: boolean): void => {
    carVisualState.position.copy(tel.interpolatedPosition);
    carVisualState.quaternion.copy(tel.interpolatedQuaternion);
    carVisualState.wheelSteerAngle = tel.wheelSteerAngle;
    for (let i = 0; i < 4; i++) {
      carVisualState.wheelSpinAngles[i] = tel.wheelSpinAngles[i];
      carVisualState.wheelSuspensionOffsets[i] = tel.wheelSuspensionOffsets[i];
    }
    carVisualState.isBraking = tel.isBraking;
    carVisualState.isReversing = tel.isReversing;
    carVisualState.headlightsOn = headlightsOn;
    carVisualState.speedKmh = tel.speedKmh;
  };

  const handleResize = (): void => {
    const width = window.innerWidth;
    const height = window.innerHeight;
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    renderer.setSize(width, height);
    lighting.onResize(width, height);
  };
  window.addEventListener('resize', handleResize);

  // Snap camera and sync all vehicles on grid before shader warmup
  syncImmediate();
  raceManager.update(0);

  setLoadingProgress(92, 'Precompiling GPU shaders & warming reflection probe...');
  await renderer.compileAsync(scene, camera);

  // Two warm-up frames so CubeCamera, GTAOPass, Bloom, and CSM render targets allocate before Start Screen
  for (let w = 0; w < 2; w++) {
    const tel = playerVehicle.getTelemetry();
    terrain.update(0, camera, lighting.sunDirection);
    lighting.updateReflectionProbe(renderer, scene, tel.interpolatedPosition, hiddenForProbe);
    const reflTex = lighting.getReflectionTexture();
    car.setReflectionMap?.(reflTex);
    raceManager.setReflectionMap(reflTex);
    lighting.update(camera, tel.interpolatedPosition);
    lighting.render(1 / 60);
  }

  setLoadingProgress(100, 'Ready');
  hideLoadingOverlay();

  let lastTime = performance.now();
  let elapsed = 0;

  const animate = (now: number): void => {
    requestAnimationFrame(animate);

    const rawFrameMs = now - lastTime;
    const rawDt = rawFrameMs * 0.001;
    lastTime = now;
    const dt = Math.min(Math.max(rawDt, 0.001), 0.05);

    const physStart = performance.now();

    inputManager.update(dt);
    const input = inputManager.getState();

    if (!paused) {
      elapsed += dt;

      if (raceStarted && inputManager.consumeReset()) {
        const nearest = terrain.getNearestRoadPoint(playerVehicle.getPosition());
        playerVehicle.resetToRoad(nearest);
        orbitCamera.snapToTarget(nearest.position, playerVehicle.getTelemetry().interpolatedQuaternion);
      } else {
        inputManager.consumeReset();
      }

      if (!raceStarted || finishShown) {
        controlInput.throttle = 0;
        controlInput.brake = finishShown ? 0.65 : 0;
        controlInput.steer = 0;
        controlInput.handbrake = !finishShown;
      } else {
        controlInput.throttle = input.throttle;
        controlInput.brake = input.brake;
        controlInput.steer = input.steer;
        controlInput.handbrake = input.handbrake;
      }

      playerVehicle.setControlInput(controlInput);
      raceManager.updatePrePhysics(dt);
      physicsWorld.step(dt);
    } else {
      inputManager.consumeReset();
    }

    const physEnd = performance.now();
    const raceState = raceManager.update(paused ? 0 : dt);
    const playerTelemetry = playerVehicle.getTelemetry();

    if (!paused) {
      copyTelemetryToVisual(playerTelemetry, input.headlightsOn);
      car.update(carVisualState, dt);

      particles.emitFromTelemetry(playerTelemetry, dt);
      for (let i = 0; i < raceManager.opponents.length; i++) {
        particles.emitFromTelemetry(raceManager.opponents[i].getTelemetry(), dt);
      }
      particles.update(dt, lighting.sunDirection);
      terrain.update(elapsed, camera, lighting.sunDirection);

      if (raceStarted && raceState.finished && !finishShown) {
        finishShown = true;
        hud.setVisible(false);
        minimap.setVisible(false);
        menuUI.showFinish(raceState);
      }
    }

    orbitCamera.update(dt, playerTelemetry);

    const reflTex = lighting.getReflectionTexture();
    car.setReflectionMap?.(reflTex);
    raceManager.setReflectionMap(reflTex);

    if (multiplayer.isConnected()) {
      let playerProgress = 0;
      for (let i = 0; i < raceState.standings.length; i++) {
        if (raceState.standings[i].isPlayer) {
          playerProgress = raceState.standings[i].progress;
          break;
        }
      }
      multiplayer.update(dt, playerTelemetry, raceState.currentLap, playerProgress, reflTex);
    }

    combinedAudioStates.length = 0;
    const aiAudio = raceManager.getOpponentAudioStates();
    for (let i = 0; i < aiAudio.length; i++) {
      combinedAudioStates.push(aiAudio[i]);
    }
    if (multiplayer.isConnected()) {
      multiplayer.appendRemoteAudioStates(combinedAudioStates);
    }

    audio.update(dt, playerTelemetry, camera, combinedAudioStates);

    if (raceStarted && !finishShown) {
      hud.update(playerTelemetry, raceState);
      combinedStandings.length = 0;
      for (let i = 0; i < raceState.standings.length; i++) {
        combinedStandings.push(raceState.standings[i]);
      }
      if (multiplayer.isConnected()) {
        multiplayer.appendRemoteStandings(combinedStandings);
      }
      minimap.update(combinedStandings);
    }

    const renderStart = performance.now();
    lighting.setSpeedNormalized(
      paused ? 0 : Math.min(1, playerTelemetry.speedKmh / 250)
    );
    lighting.updateReflectionProbe(
      renderer,
      scene,
      playerTelemetry.interpolatedPosition,
      hiddenForProbe
    );

    lighting.update(camera, playerTelemetry.interpolatedPosition);
    lighting.render(dt);
    const renderEnd = performance.now();

    const clampedFrameMs = Math.min(Math.max(rawFrameMs, 0.1), 250);
    perfStats.frameTimeMs = clampedFrameMs;
    perfStats.fps = clampedFrameMs > 0 ? 1000 / clampedFrameMs : 0;
    perfStats.p99FrameTimeMs = computeP99(clampedFrameMs);
    perfStats.physicsTimeMs = physEnd - physStart;
    perfStats.renderTimeMs = renderEnd - renderStart;
    perfStats.drawCalls = renderer.info.render.calls;
    perfStats.triangles = renderer.info.render.triangles;
    debugOverlay.recordFrame(perfStats);
  };

  requestAnimationFrame(animate);
}

bootstrap().catch((err) => {
  console.error('Failed to initialize game:', err);
  setLoadingProgress(
    100,
    `Initialization error: ${err instanceof Error ? err.message : String(err)}`
  );
});
