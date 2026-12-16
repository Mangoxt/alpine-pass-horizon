import type { AudioSettings, GraphicsQuality, RaceState } from '../types/game';
import { formatRaceTime } from './HudUI';

export type MenuScreenState = 'start' | 'playing' | 'paused' | 'finished';

export interface MenuCallbacks {
  onStart: () => void;
  onStartMultiplayer?: (roomCode: string, playerName: string) => void;
  onResume: () => void;
  onRestart: () => void;
  onPauseToggle?: (paused: boolean) => void;
  onVolumeChange: (volume: number) => void;
  onMuteToggle: (muted: boolean) => void;
  onQualityChange: (quality: GraphicsQuality) => void;
}

export interface MenuUIOptions {
  container?: HTMLElement;
  initialAudio?: Partial<AudioSettings>;
  initialQuality?: GraphicsQuality;
  initialRoomCode?: string;
  callbacks: MenuCallbacks;
}

const QUALITY_OPTIONS: Array<{ value: GraphicsQuality; label: string }> = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'ultra', label: 'Ultra' },
];

function formatOrdinalPlace(place: number): string {
  const n = Math.max(1, Math.round(place));
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}TH`;
  switch (n % 10) {
    case 1:
      return `${n}ST`;
    case 2:
      return `${n}ND`;
    case 3:
      return `${n}RD`;
    default:
      return `${n}TH`;
  }
}

/**
 * Minimalist translucent Start Screen, Esc Pause Menu, and Finish Overlay.
 */
export class MenuUI {
  private readonly root: HTMLDivElement;
  private readonly styleEl: HTMLStyleElement;

  private readonly startOverlay: HTMLDivElement;
  private readonly pauseOverlay: HTMLDivElement;
  private readonly finishOverlay: HTMLDivElement;

  private readonly volumeSlider: HTMLInputElement;
  private readonly volumeValueEl: HTMLSpanElement;
  private readonly muteBtn: HTMLButtonElement;
  private readonly qualityButtons = new Map<GraphicsQuality, HTMLButtonElement>();

  private readonly finishPlaceEl: HTMLDivElement;
  private readonly finishTimeEl: HTMLDivElement;
  private readonly finishStandingsEl: HTMLDivElement;
  private readonly roomPillEl: HTMLDivElement;
  private readonly pauseInviteBtn: HTMLButtonElement;
  private readonly mpNameInput: HTMLInputElement;
  private readonly mpRoomInput: HTMLInputElement;
  private activeRoomCode = '';

  private readonly callbacks: MenuCallbacks;
  private screen: MenuScreenState = 'start';
  private muted: boolean;
  private masterVolume: number;
  private quality: GraphicsQuality;
  private disposed = false;

  private readonly onKeyDownBound: (e: KeyboardEvent) => void;

  constructor(options: MenuUIOptions) {
    const container = options.container ?? document.body;
    this.callbacks = options.callbacks;
    this.muted = options.initialAudio?.muted ?? false;
    this.masterVolume = Math.max(0, Math.min(1, options.initialAudio?.masterVolume ?? 0.75));
    this.quality = options.initialQuality ?? 'high';

    this.styleEl = document.createElement('style');
    this.styleEl.textContent = `
      .mp-menu-root {
        position: fixed;
        inset: 0;
        z-index: 40;
        pointer-events: none;
        user-select: none;
        font-family: 'Segoe UI', system-ui, -apple-system, BlinkMacSystemFont, sans-serif;
        color: rgba(255, 255, 255, 0.94);
      }

      .mp-overlay {
        position: fixed;
        inset: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 24px;
        opacity: 0;
        pointer-events: none;
        transition: opacity 0.28s ease;
      }
      .mp-overlay.is-active {
        opacity: 1;
        pointer-events: auto;
      }
      .mp-overlay--scrim {
        background: radial-gradient(circle at 50% 48%, rgba(10, 12, 16, 0.16) 0%, rgba(10, 12, 16, 0.46) 100%);
      }
      .mp-overlay--modal {
        background: rgba(8, 10, 14, 0.36);
        backdrop-filter: blur(4px);
        -webkit-backdrop-filter: blur(4px);
      }

      .mp-card {
        width: 100%;
        max-width: 420px;
        padding: 34px 32px 28px;
        border-radius: 16px;
        background: rgba(10, 12, 16, 0.52);
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
        border: 1px solid rgba(255, 255, 255, 0.10);
        display: flex;
        flex-direction: column;
        align-items: center;
        text-align: center;
      }
      .mp-card--start {
        max-width: 560px;
        padding: 40px 38px 30px;
      }

      .mp-kicker {
        font-size: 10px;
        font-weight: 500;
        letter-spacing: 0.3em;
        color: rgba(255, 255, 255, 0.48);
        text-transform: uppercase;
        margin-bottom: 10px;
      }
      .mp-title {
        font-size: 34px;
        font-weight: 200;
        letter-spacing: 0.24em;
        color: rgba(255, 255, 255, 0.96);
        text-indent: 0.24em;
        margin-bottom: 26px;
      }
      .mp-subtitle {
        font-size: 20px;
        font-weight: 200;
        letter-spacing: 0.2em;
        color: rgba(255, 255, 255, 0.92);
        text-indent: 0.2em;
        margin-bottom: 24px;
      }

      .mp-btn-primary {
        min-width: 184px;
        height: 44px;
        padding: 0 28px;
        border-radius: 999px;
        border: 1px solid rgba(255, 255, 255, 0.24);
        background: rgba(255, 255, 255, 0.10);
        color: rgba(255, 255, 255, 0.96);
        font-family: inherit;
        font-size: 12px;
        font-weight: 500;
        letter-spacing: 0.26em;
        text-indent: 0.26em;
        cursor: pointer;
        transition: background 0.18s ease, border-color 0.18s ease, transform 0.12s ease;
      }
      .mp-btn-primary:hover {
        background: rgba(255, 255, 255, 0.18);
        border-color: rgba(255, 255, 255, 0.42);
      }
      .mp-btn-primary:active {
        transform: scale(0.985);
      }

      .mp-btn-secondary {
        width: 100%;
        height: 40px;
        padding: 0 18px;
        border-radius: 10px;
        border: 1px solid rgba(255, 255, 255, 0.10);
        background: rgba(255, 255, 255, 0.04);
        color: rgba(255, 255, 255, 0.86);
        font-family: inherit;
        font-size: 12px;
        font-weight: 400;
        letter-spacing: 0.16em;
        text-transform: uppercase;
        cursor: pointer;
        transition: background 0.16s ease, border-color 0.16s ease;
      }
      .mp-btn-secondary:hover {
        background: rgba(255, 255, 255, 0.11);
        border-color: rgba(255, 255, 255, 0.22);
      }

      .mp-controls-hint {
        margin-top: 26px;
        padding-top: 18px;
        border-top: 1px solid rgba(255, 255, 255, 0.08);
        font-size: 11px;
        font-weight: 300;
        line-height: 1.75;
        letter-spacing: 0.04em;
        color: rgba(255, 255, 255, 0.56);
      }
      .mp-controls-hint kbd {
        display: inline-block;
        padding: 1px 5px;
        margin: 0 2px;
        border-radius: 4px;
        border: 1px solid rgba(255, 255, 255, 0.14);
        background: rgba(255, 255, 255, 0.05);
        font-family: inherit;
        font-size: 10px;
        font-weight: 500;
        color: rgba(255, 255, 255, 0.86);
      }

      .mp-pause-section {
        width: 100%;
        display: flex;
        flex-direction: column;
        gap: 10px;
        margin-bottom: 18px;
        text-align: left;
      }
      .mp-row-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        font-size: 10px;
        font-weight: 500;
        letter-spacing: 0.16em;
        color: rgba(255, 255, 255, 0.54);
        text-transform: uppercase;
      }
      .mp-audio-row {
        display: flex;
        align-items: center;
        gap: 12px;
      }
      .mp-slider {
        flex: 1;
        -webkit-appearance: none;
        appearance: none;
        height: 3px;
        border-radius: 3px;
        background: rgba(255, 255, 255, 0.16);
        outline: none;
        cursor: pointer;
      }
      .mp-slider::-webkit-slider-thumb {
        -webkit-appearance: none;
        appearance: none;
        width: 13px;
        height: 13px;
        border-radius: 50%;
        background: rgba(255, 255, 255, 0.94);
        border: 1px solid rgba(10, 12, 16, 0.6);
        cursor: pointer;
      }
      .mp-slider::-moz-range-thumb {
        width: 13px;
        height: 13px;
        border-radius: 50%;
        background: rgba(255, 255, 255, 0.94);
        border: 1px solid rgba(10, 12, 16, 0.6);
        cursor: pointer;
      }

      .mp-mute-btn {
        min-width: 72px;
        height: 30px;
        padding: 0 10px;
        border-radius: 8px;
        border: 1px solid rgba(255, 255, 255, 0.12);
        background: rgba(255, 255, 255, 0.05);
        color: rgba(255, 255, 255, 0.86);
        font-family: inherit;
        font-size: 10px;
        font-weight: 500;
        letter-spacing: 0.12em;
        text-transform: uppercase;
        cursor: pointer;
        transition: background 0.15s ease, border-color 0.15s ease;
      }
      .mp-mute-btn.is-muted {
        background: rgba(232, 108, 96, 0.16);
        border-color: rgba(232, 108, 96, 0.36);
        color: rgba(255, 224, 220, 0.95);
      }

      .mp-quality-grid {
        display: grid;
        grid-template-columns: repeat(4, 1fr);
        gap: 6px;
      }
      .mp-quality-btn {
        height: 32px;
        border-radius: 8px;
        border: 1px solid rgba(255, 255, 255, 0.10);
        background: rgba(255, 255, 255, 0.04);
        color: rgba(255, 255, 255, 0.65);
        font-family: inherit;
        font-size: 11px;
        font-weight: 400;
        letter-spacing: 0.06em;
        cursor: pointer;
        transition: all 0.15s ease;
      }
      .mp-quality-btn:hover {
        background: rgba(255, 255, 255, 0.10);
        color: rgba(255, 255, 255, 0.92);
      }
      .mp-quality-btn.is-selected {
        background: rgba(255, 255, 255, 0.16);
        border-color: rgba(255, 255, 255, 0.36);
        color: rgba(255, 255, 255, 0.98);
        font-weight: 500;
      }

      .mp-action-stack {
        width: 100%;
        display: flex;
        flex-direction: column;
        gap: 10px;
        margin-top: 6px;
      }

      .mp-finish-place {
        font-size: 40px;
        font-weight: 200;
        letter-spacing: 0.1em;
        color: rgba(255, 255, 255, 0.96);
        margin-bottom: 4px;
      }
      .mp-finish-time {
        font-size: 16px;
        font-weight: 300;
        letter-spacing: 0.14em;
        font-variant-numeric: tabular-nums;
        color: rgba(255, 255, 255, 0.64);
        margin-bottom: 20px;
      }
      .mp-finish-standings {
        width: 100%;
        display: flex;
        flex-direction: column;
        gap: 6px;
        margin-bottom: 22px;
        padding-top: 14px;
        border-top: 1px solid rgba(255, 255, 255, 0.08);
      }
      .mp-standing-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 5px 10px;
        border-radius: 6px;
        font-size: 12px;
        font-weight: 300;
        color: rgba(255, 255, 255, 0.68);
        font-variant-numeric: tabular-nums;
      }
      .mp-standing-row.is-player {
        background: rgba(255, 255, 255, 0.08);
        color: rgba(255, 255, 255, 0.96);
        font-weight: 400;
      }

      .mp-online-box {
        width: 100%;
        margin-top: 16px;
        padding-top: 14px;
        border-top: 1px solid rgba(255, 255, 255, 0.10);
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .mp-online-inputs {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 8px;
      }
      .mp-input {
        width: 100%;
        height: 34px;
        padding: 0 10px;
        border-radius: 8px;
        border: 1px solid rgba(255, 255, 255, 0.14);
        background: rgba(255, 255, 255, 0.05);
        color: rgba(255, 255, 255, 0.94);
        font-family: inherit;
        font-size: 11px;
        letter-spacing: 0.08em;
        outline: none;
        box-sizing: border-box;
      }
      .mp-input:focus {
        border-color: rgba(120, 225, 255, 0.55);
      }
      .mp-online-actions {
        display: grid;
        grid-template-columns: 1fr auto;
        gap: 8px;
      }
      .mp-btn-online {
        height: 34px;
        border-radius: 8px;
        border: 1px solid rgba(120, 225, 255, 0.32);
        background: rgba(120, 225, 255, 0.12);
        color: rgba(235, 250, 255, 0.96);
        font-family: inherit;
        font-size: 10px;
        font-weight: 500;
        letter-spacing: 0.14em;
        text-transform: uppercase;
        cursor: pointer;
        transition: background 0.15s ease;
      }
      .mp-btn-online:hover {
        background: rgba(120, 225, 255, 0.22);
      }
      .mp-btn-copy {
        height: 34px;
        padding: 0 12px;
        border-radius: 8px;
        border: 1px solid rgba(255, 255, 255, 0.14);
        background: rgba(255, 255, 255, 0.06);
        color: rgba(255, 255, 255, 0.85);
        font-family: inherit;
        font-size: 10px;
        letter-spacing: 0.12em;
        text-transform: uppercase;
        cursor: pointer;
      }
      .mp-room-pill {
        position: fixed;
        top: 18px;
        left: 50%;
        transform: translateX(-50%);
        z-index: 25;
        display: none;
        align-items: center;
        gap: 8px;
        padding: 6px 14px;
        border-radius: 999px;
        background: rgba(10, 12, 16, 0.52);
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
        border: 1px solid rgba(120, 225, 255, 0.25);
        font-size: 10px;
        font-weight: 400;
        letter-spacing: 0.14em;
        color: rgba(235, 248, 255, 0.88);
        pointer-events: none;
        text-transform: uppercase;
      }
      .mp-room-pill.is-visible {
        display: flex;
      }
    `;
    document.head.appendChild(this.styleEl);

    this.root = document.createElement('div');
    this.root.className = 'mp-menu-root';

    const initialRoom = (options.initialRoomCode || '').toUpperCase() || 'ALPINE1';

    // 1. Start Screen Overlay
    this.startOverlay = document.createElement('div');
    this.startOverlay.className = 'mp-overlay mp-overlay--scrim is-active';
    this.startOverlay.innerHTML = `
      <div class="mp-card mp-card--start">
        <div class="mp-kicker">Alpine Time Trial &middot; Online P2P</div>
        <h1 class="mp-title">MOUNTAIN PASS</h1>
        <button type="button" class="mp-btn-primary mp-start-btn">START SOLO</button>
        <div class="mp-online-box">
          <div class="mp-row-header">
            <span>Multiplayer (Serverless P2P)</span>
          </div>
          <div class="mp-online-inputs">
            <input type="text" maxlength="16" value="DRIVER" placeholder="Name" class="mp-input mp-name-input" aria-label="Driver Name" />
            <input type="text" maxlength="16" value="${initialRoom}" placeholder="Room" class="mp-input mp-room-input" aria-label="Room Code" />
          </div>
          <div class="mp-online-actions">
            <button type="button" class="mp-btn-online mp-mp-btn">JOIN / HOST ONLINE</button>
            <button type="button" class="mp-btn-copy mp-copy-btn">COPY LINK</button>
          </div>
        </div>
        <div class="mp-controls-hint">
          <kbd>WASD</kbd> / <kbd>Arrows</kbd> Drive &middot;
          <kbd>Space</kbd> Handbrake &middot;
          <kbd>RMB</kbd> Orbit &middot;
          <kbd>Scroll</kbd> Zoom<br/>
          <kbd>R</kbd> Reset &middot;
          <kbd>M</kbd> Mute &middot;
          <kbd>Esc</kbd> Pause &middot;
          <kbd>F3</kbd> Debug
        </div>
      </div>
    `;

    // 2. Pause Menu Overlay
    this.pauseOverlay = document.createElement('div');
    this.pauseOverlay.className = 'mp-overlay mp-overlay--modal';
    this.pauseOverlay.innerHTML = `
      <div class="mp-card">
        <div class="mp-kicker">Mountain Pass</div>
        <div class="mp-subtitle">PAUSED</div>

        <div class="mp-pause-section">
          <div class="mp-row-header">
            <span>Master Volume</span>
            <span class="mp-vol-val">75%</span>
          </div>
          <div class="mp-audio-row">
            <input type="range" min="0" max="100" value="75" class="mp-slider mp-vol-slider" aria-label="Master Volume" />
            <button type="button" class="mp-mute-btn">Mute</button>
          </div>
        </div>

        <div class="mp-pause-section">
          <div class="mp-row-header">
            <span>Graphics Quality</span>
          </div>
          <div class="mp-quality-grid"></div>
        </div>

        <div class="mp-action-stack">
          <button type="button" class="mp-btn-primary mp-resume-btn" style="width: 100%;">RESUME</button>
          <button type="button" class="mp-btn-secondary mp-pause-invite-btn" style="display: none;">Copy Room Invite Link</button>
          <button type="button" class="mp-btn-secondary mp-restart-btn">Restart Race</button>
        </div>
      </div>
    `;

    // 3. Finish Overlay
    this.finishOverlay = document.createElement('div');
    this.finishOverlay.className = 'mp-overlay mp-overlay--modal';
    this.finishOverlay.innerHTML = `
      <div class="mp-card">
        <div class="mp-kicker">Race Complete</div>
        <div class="mp-finish-place">1ST PLACE</div>
        <div class="mp-finish-time">00:00.0</div>
        <div class="mp-finish-standings"></div>
        <button type="button" class="mp-btn-primary mp-again-btn">RACE AGAIN</button>
      </div>
    `;

    this.roomPillEl = document.createElement('div');
    this.roomPillEl.className = 'mp-room-pill';
    this.root.appendChild(this.roomPillEl);

    this.root.appendChild(this.startOverlay);
    this.root.appendChild(this.pauseOverlay);
    this.root.appendChild(this.finishOverlay);
    container.appendChild(this.root);

    this.volumeSlider = this.pauseOverlay.querySelector('.mp-vol-slider') as HTMLInputElement;
    this.volumeValueEl = this.pauseOverlay.querySelector('.mp-vol-val') as HTMLSpanElement;
    this.muteBtn = this.pauseOverlay.querySelector('.mp-mute-btn') as HTMLButtonElement;
    this.pauseInviteBtn = this.pauseOverlay.querySelector('.mp-pause-invite-btn') as HTMLButtonElement;
    this.mpNameInput = this.startOverlay.querySelector('.mp-name-input') as HTMLInputElement;
    this.mpRoomInput = this.startOverlay.querySelector('.mp-room-input') as HTMLInputElement;
    this.finishPlaceEl = this.finishOverlay.querySelector('.mp-finish-place') as HTMLDivElement;
    this.finishTimeEl = this.finishOverlay.querySelector('.mp-finish-time') as HTMLDivElement;
    this.finishStandingsEl = this.finishOverlay.querySelector('.mp-finish-standings') as HTMLDivElement;

    const qualityGrid = this.pauseOverlay.querySelector('.mp-quality-grid') as HTMLDivElement;
    for (const opt of QUALITY_OPTIONS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mp-quality-btn';
      btn.textContent = opt.label;
      btn.addEventListener('click', () => {
        this.syncQuality(opt.value);
        this.callbacks.onQualityChange(opt.value);
        btn.blur();
      });
      this.qualityButtons.set(opt.value, btn);
      qualityGrid.appendChild(btn);
    }

    const startBtn = this.startOverlay.querySelector('.mp-start-btn') as HTMLButtonElement;
    startBtn.addEventListener('click', () => {
      startBtn.blur();
      this.setScreen('playing');
      this.callbacks.onStart();
    });

    const copyRoomLink = (btn: HTMLButtonElement, prevLabel: string): void => {
      const code = (this.activeRoomCode || this.mpRoomInput.value || 'ALPINE1')
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9_-]/g, '');
      const url = `${window.location.origin}${window.location.pathname}?room=${encodeURIComponent(code)}`;
      if (navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(url).catch(() => {});
      }
      btn.textContent = 'COPIED!';
      window.setTimeout(() => {
        btn.textContent = prevLabel;
      }, 1400);
    };

    const mpBtn = this.startOverlay.querySelector('.mp-mp-btn') as HTMLButtonElement;
    mpBtn.addEventListener('click', () => {
      mpBtn.blur();
      const name = this.mpNameInput.value.trim() || 'DRIVER';
      const room = this.mpRoomInput.value.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '') || 'ALPINE1';
      this.mpRoomInput.value = room;
      this.setScreen('playing');
      this.callbacks.onStartMultiplayer?.(room, name);
    });

    const copyBtn = this.startOverlay.querySelector('.mp-copy-btn') as HTMLButtonElement;
    copyBtn.addEventListener('click', () => {
      copyBtn.blur();
      copyRoomLink(copyBtn, 'COPY LINK');
    });

    this.pauseInviteBtn.addEventListener('click', () => {
      this.pauseInviteBtn.blur();
      copyRoomLink(this.pauseInviteBtn, 'Copy Room Invite Link');
    });

    const resumeBtn = this.pauseOverlay.querySelector('.mp-resume-btn') as HTMLButtonElement;
    resumeBtn.addEventListener('click', () => {
      resumeBtn.blur();
      this.setScreen('playing');
      this.callbacks.onResume();
    });

    const restartBtn = this.pauseOverlay.querySelector('.mp-restart-btn') as HTMLButtonElement;
    restartBtn.addEventListener('click', () => {
      restartBtn.blur();
      this.setScreen('playing');
      this.callbacks.onRestart();
    });

    const againBtn = this.finishOverlay.querySelector('.mp-again-btn') as HTMLButtonElement;
    againBtn.addEventListener('click', () => {
      againBtn.blur();
      this.setScreen('playing');
      this.callbacks.onRestart();
    });

    this.volumeSlider.addEventListener('input', () => {
      const vol = Number(this.volumeSlider.value) / 100;
      this.masterVolume = Math.max(0, Math.min(1, vol));
      this.volumeValueEl.textContent = `${Math.round(this.masterVolume * 100)}%`;
      this.callbacks.onVolumeChange(this.masterVolume);
    });

    this.muteBtn.addEventListener('click', () => {
      this.muteBtn.blur();
      this.muted = !this.muted;
      this.renderAudioControls();
      this.callbacks.onMuteToggle(this.muted);
    });

    this.onKeyDownBound = this.handleKeyDown.bind(this);
    window.addEventListener('keydown', this.onKeyDownBound);

    this.renderAudioControls();
    this.syncQuality(this.quality);
    this.setScreen('start');
  }

  private handleKeyDown(e: KeyboardEvent): void {
    if (this.disposed || e.repeat) return;
    if (e.code === 'Escape') {
      if (this.screen === 'playing') {
        this.setScreen('paused');
        this.callbacks.onPauseToggle?.(true);
      } else if (this.screen === 'paused') {
        this.setScreen('playing');
        this.callbacks.onPauseToggle?.(false);
        this.callbacks.onResume();
      }
    }
  }

  private renderAudioControls(): void {
    const pct = Math.round(this.masterVolume * 100);
    this.volumeSlider.value = String(pct);
    this.volumeValueEl.textContent = `${pct}%`;
    this.muteBtn.textContent = this.muted ? 'Unmute' : 'Mute';
    this.muteBtn.classList.toggle('is-muted', this.muted);
  }

  setMultiplayerStatus(roomCode: string, peerCount: number): void {
    if (this.disposed) return;
    this.activeRoomCode = roomCode;
    const active = Boolean(roomCode);
    this.roomPillEl.classList.toggle('is-visible', active);
    this.pauseInviteBtn.style.display = active ? 'block' : 'none';
    if (active) {
      const total = peerCount + 1;
      this.roomPillEl.textContent = `ONLINE · ROOM ${roomCode} · ${total} ${total === 1 ? 'DRIVER' : 'DRIVERS'}`;
    }
  }

  syncAudioSettings(settings: AudioSettings): void {
    if (this.disposed) return;
    this.muted = settings.muted;
    this.masterVolume = Math.max(0, Math.min(1, settings.masterVolume));
    this.renderAudioControls();
  }

  syncQuality(quality: GraphicsQuality): void {
    if (this.disposed) return;
    this.quality = quality;
    for (const [key, btn] of this.qualityButtons.entries()) {
      btn.classList.toggle('is-selected', key === quality);
    }
  }

  setScreen(screen: MenuScreenState): void {
    if (this.disposed) return;
    this.screen = screen;
    this.startOverlay.classList.toggle('is-active', screen === 'start');
    this.pauseOverlay.classList.toggle('is-active', screen === 'paused');
    this.finishOverlay.classList.toggle('is-active', screen === 'finished');
  }

  getScreen(): MenuScreenState {
    return this.screen;
  }

  showFinish(raceState: RaceState): void {
    if (this.disposed) return;
    this.finishPlaceEl.textContent = `${formatOrdinalPlace(raceState.playerPlace)} PLACE`;
    this.finishTimeEl.textContent = `TIME  ${formatRaceTime(raceState.raceTimeSec)}`;

    this.finishStandingsEl.innerHTML = '';
    if (raceState.standings.length > 0) {
      const sorted = [...raceState.standings].sort((a, b) => a.place - b.place);
      for (const s of sorted) {
        const row = document.createElement('div');
        row.className = `mp-standing-row${s.isPlayer ? ' is-player' : ''}`;

        const left = document.createElement('span');
        left.textContent = `P${s.place}  ${s.name}`;

        const right = document.createElement('span');
        right.textContent =
          s.finishTimeSec !== null
            ? formatRaceTime(s.finishTimeSec)
            : s.isPlayer
              ? formatRaceTime(raceState.raceTimeSec)
              : `LAP ${s.lap}`;

        row.appendChild(left);
        row.appendChild(right);
        this.finishStandingsEl.appendChild(row);
      }
      this.finishStandingsEl.style.display = 'flex';
    } else {
      this.finishStandingsEl.style.display = 'none';
    }

    this.setScreen('finished');
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    window.removeEventListener('keydown', this.onKeyDownBound);
    this.root.remove();
    this.styleEl.remove();
  }
}
