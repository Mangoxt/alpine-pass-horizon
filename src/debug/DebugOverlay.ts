import type { PerformanceStats } from '../types/game';

const SPARK_WIDTH = 220;
const SPARK_HEIGHT = 64;
const HISTORY_LEN = 120;
const MAX_SCALE_MS = 50;
const DOM_UPDATE_INTERVAL_MS = 200; // ~5 Hz

export interface DebugOverlayOptions {
  container?: HTMLElement;
  initialVisible?: boolean;
}

/**
 * Minimalist F3-toggled performance & stutter telemetry overlay.
 * - Hidden by default (`visible = false`)
 * - Ring buffer of last 120 frame times (zero per-frame allocations)
 * - 220x64 sparkline canvas (0..50 ms) with 16.6 ms & 33.3 ms reference lines
 * - DOM readouts throttled to ~5 Hz to avoid per-frame DOM/string thrashing
 */
export class DebugOverlay {
  private readonly root: HTMLDivElement;
  private readonly styleEl: HTMLStyleElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;

  private readonly fpsValEl: HTMLSpanElement;
  private readonly frameValEl: HTMLSpanElement;
  private readonly physicsValEl: HTMLSpanElement;
  private readonly renderValEl: HTMLSpanElement;
  private readonly callsValEl: HTMLSpanElement;
  private readonly trisValEl: HTMLSpanElement;

  private readonly dpr: number;
  private readonly frameHistory = new Float32Array(HISTORY_LEN);
  private readonly sortScratch = new Float32Array(HISTORY_LEN);
  private historyHead = 0;
  private historyCount = 0;

  private lastDomUpdateMs = -Infinity;
  private latestStats: PerformanceStats = {
    frameTimeMs: 0,
    fps: 0,
    p99FrameTimeMs: 0,
    physicsTimeMs: 0,
    renderTimeMs: 0,
    drawCalls: 0,
    triangles: 0,
  };

  private visible = false;
  private disposed = false;

  private readonly onKeyDownBound: (e: KeyboardEvent) => void;

  constructor(options: DebugOverlayOptions = {}) {
    const container = options.container ?? document.body;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);

    this.styleEl = document.createElement('style');
    this.styleEl.textContent = `
      .mp-debug-overlay {
        position: fixed;
        top: 14px;
        left: 14px;
        z-index: 60;
        pointer-events: none;
        user-select: none;
        padding: 10px 12px 11px;
        border-radius: 10px;
        background: rgba(10, 12, 16, 0.68);
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
        border: 1px solid rgba(255, 255, 255, 0.12);
        color: rgba(242, 245, 250, 0.92);
        font-family: ui-monospace, 'Cascadia Mono', 'SFMono-Regular', Consolas, monospace;
        font-variant-numeric: tabular-nums;
        font-size: 11px;
        line-height: 1.4;
        width: ${SPARK_WIDTH + 24}px;
        box-sizing: border-box;
        display: none;
      }
      .mp-debug-overlay.is-visible {
        display: block;
      }
      .mp-debug-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        margin-bottom: 6px;
        font-size: 9px;
        letter-spacing: 0.16em;
        text-transform: uppercase;
        color: rgba(255, 255, 255, 0.52);
      }
      .mp-debug-canvas {
        display: block;
        width: ${SPARK_WIDTH}px;
        height: ${SPARK_HEIGHT}px;
        border-radius: 6px;
        background: rgba(255, 255, 255, 0.03);
        border: 1px solid rgba(255, 255, 255, 0.07);
        margin-bottom: 8px;
      }
      .mp-debug-grid {
        display: grid;
        grid-template-columns: auto 1fr;
        column-gap: 12px;
        row-gap: 2px;
      }
      .mp-debug-label {
        color: rgba(255, 255, 255, 0.52);
        font-weight: 400;
      }
      .mp-debug-value {
        text-align: right;
        color: rgba(255, 255, 255, 0.94);
        font-weight: 400;
      }
    `;
    document.head.appendChild(this.styleEl);

    this.root = document.createElement('div');
    this.root.className = 'mp-debug-overlay';
    this.root.setAttribute('aria-hidden', 'true');
    this.root.innerHTML = `
      <div class="mp-debug-header">
        <span>PERF MONITOR</span>
        <span>0–50 MS</span>
      </div>
      <canvas class="mp-debug-canvas"></canvas>
      <div class="mp-debug-grid">
        <span class="mp-debug-label">FPS</span>
        <span class="mp-debug-value mp-dbg-fps">0</span>
        <span class="mp-debug-label">Frame (avg / p99)</span>
        <span class="mp-debug-value mp-dbg-frame">0.0 / 0.0 ms</span>
        <span class="mp-debug-label">Physics</span>
        <span class="mp-debug-value mp-dbg-physics">0.00 ms</span>
        <span class="mp-debug-label">Render</span>
        <span class="mp-debug-value mp-dbg-render">0.00 ms</span>
        <span class="mp-debug-label">Draw Calls</span>
        <span class="mp-debug-value mp-dbg-calls">0</span>
        <span class="mp-debug-label">Triangles</span>
        <span class="mp-debug-value mp-dbg-tris">0</span>
      </div>
    `;

    this.canvas = this.root.querySelector('.mp-debug-canvas') as HTMLCanvasElement;
    this.canvas.width = Math.round(SPARK_WIDTH * this.dpr);
    this.canvas.height = Math.round(SPARK_HEIGHT * this.dpr);

    const ctx = this.canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Failed to create 2D context for DebugOverlay');
    }
    this.ctx = ctx;

    this.fpsValEl = this.root.querySelector('.mp-dbg-fps') as HTMLSpanElement;
    this.frameValEl = this.root.querySelector('.mp-dbg-frame') as HTMLSpanElement;
    this.physicsValEl = this.root.querySelector('.mp-dbg-physics') as HTMLSpanElement;
    this.renderValEl = this.root.querySelector('.mp-dbg-render') as HTMLSpanElement;
    this.callsValEl = this.root.querySelector('.mp-dbg-calls') as HTMLSpanElement;
    this.trisValEl = this.root.querySelector('.mp-dbg-tris') as HTMLSpanElement;

    container.appendChild(this.root);

    this.onKeyDownBound = this.handleKeyDown.bind(this);
    window.addEventListener('keydown', this.onKeyDownBound, { passive: false });

    if (options.initialVisible) {
      this.setVisible(true);
    }
  }

  private handleKeyDown(e: KeyboardEvent): void {
    if (this.disposed) return;
    if (e.code === 'F3') {
      e.preventDefault();
      if (!e.repeat) {
        this.toggle();
      }
    }
  }

  public isVisible(): boolean {
    return this.visible;
  }

  public setVisible(v: boolean): void {
    if (this.disposed || this.visible === v) return;
    this.visible = v;
    this.root.classList.toggle('is-visible', v);
    if (v) {
      this.drawSparkline();
      this.updateDomReadouts(performance.now());
    }
  }

  public toggle(): void {
    this.setVisible(!this.visible);
  }

  /**
   * Records one frame's performance telemetry.
   * Performs zero heap allocations per frame.
   */
  public recordFrame(stats: PerformanceStats): void {
    if (this.disposed) return;

    const frameMs = stats.frameTimeMs > 0 ? stats.frameTimeMs : 0;
    this.frameHistory[this.historyHead] = frameMs;
    this.historyHead = (this.historyHead + 1) % HISTORY_LEN;
    if (this.historyCount < HISTORY_LEN) {
      this.historyCount++;
    }

    this.latestStats.frameTimeMs = frameMs;
    this.latestStats.fps = stats.fps;
    this.latestStats.p99FrameTimeMs = stats.p99FrameTimeMs;
    this.latestStats.physicsTimeMs = stats.physicsTimeMs;
    this.latestStats.renderTimeMs = stats.renderTimeMs;
    this.latestStats.drawCalls = stats.drawCalls;
    this.latestStats.triangles = stats.triangles;

    if (!this.visible) return;

    this.drawSparkline();

    const now = performance.now();
    if (now - this.lastDomUpdateMs >= DOM_UPDATE_INTERVAL_MS) {
      this.updateDomReadouts(now);
    }
  }

  private updateDomReadouts(nowMs: number): void {
    this.lastDomUpdateMs = nowMs;

    const count = this.historyCount;
    let avgMs = this.latestStats.frameTimeMs;
    let p99Ms = this.latestStats.p99FrameTimeMs;

    if (count > 0) {
      let sum = 0;
      for (let i = 0; i < count; i++) {
        const val = this.frameHistory[i];
        sum += val;
        this.sortScratch[i] = val;
      }
      avgMs = sum / count;

      if (!(p99Ms > 0)) {
        if (count < HISTORY_LEN) {
          this.sortScratch.fill(Infinity, count);
        }
        this.sortScratch.sort();
        const p99Idx = Math.min(count - 1, Math.floor(count * 0.99));
        p99Ms = this.sortScratch[p99Idx];
      }
    }

    const fps =
      this.latestStats.fps > 0
        ? this.latestStats.fps
        : avgMs > 0.001
          ? 1000 / avgMs
          : 0;

    this.fpsValEl.textContent = `${Math.round(fps)}`;
    this.frameValEl.textContent = `${avgMs.toFixed(1)} / ${p99Ms.toFixed(1)} ms`;
    this.physicsValEl.textContent = `${this.latestStats.physicsTimeMs.toFixed(2)} ms`;
    this.renderValEl.textContent = `${this.latestStats.renderTimeMs.toFixed(2)} ms`;
    this.callsValEl.textContent = `${Math.round(this.latestStats.drawCalls)}`;
    this.trisValEl.textContent = formatCount(Math.round(this.latestStats.triangles));
  }

  private drawSparkline(): void {
    const ctx = this.ctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, SPARK_WIDTH, SPARK_HEIGHT);

    // 16.6 ms (60 fps) and 33.3 ms (30 fps) reference lines
    const y60 = SPARK_HEIGHT - (16.6 / MAX_SCALE_MS) * SPARK_HEIGHT;
    const y30 = SPARK_HEIGHT - (33.3 / MAX_SCALE_MS) * SPARK_HEIGHT;

    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(130, 220, 160, 0.28)';
    ctx.beginPath();
    ctx.moveTo(0, y60);
    ctx.lineTo(SPARK_WIDTH, y60);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(235, 175, 100, 0.28)';
    ctx.beginPath();
    ctx.moveTo(0, y30);
    ctx.lineTo(SPARK_WIDTH, y30);
    ctx.stroke();

    const count = this.historyCount;
    if (count < 2) return;

    const startOffset = count < HISTORY_LEN ? 0 : this.historyHead;
    const stepX = SPARK_WIDTH / (HISTORY_LEN - 1);
    const xBase = SPARK_WIDTH - (count - 1) * stepX;

    ctx.beginPath();
    for (let i = 0; i < count; i++) {
      const ringIdx = (startOffset + i) % HISTORY_LEN;
      const ms = this.frameHistory[ringIdx];
      const clampedMs = ms < 0 ? 0 : ms > MAX_SCALE_MS ? MAX_SCALE_MS : ms;
      const x = xBase + i * stepX;
      const y = SPARK_HEIGHT - (clampedMs / MAX_SCALE_MS) * SPARK_HEIGHT;
      if (i === 0) {
        ctx.moveTo(x, y);
      } else {
        ctx.lineTo(x, y);
      }
    }

    ctx.lineWidth = 1.4;
    ctx.strokeStyle = 'rgba(240, 244, 250, 0.92)';
    ctx.stroke();

    // Subtle under-fill
    ctx.lineTo(SPARK_WIDTH, SPARK_HEIGHT);
    ctx.lineTo(xBase, SPARK_HEIGHT);
    ctx.closePath();
    ctx.fillStyle = 'rgba(240, 244, 250, 0.08)';
    ctx.fill();
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    window.removeEventListener('keydown', this.onKeyDownBound);
    this.root.remove();
    this.styleEl.remove();
  }
}

function formatCount(n: number): string {
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(2)}M`;
  }
  if (n >= 1_000) {
    return `${(n / 1_000).toFixed(1)}k`;
  }
  return String(n);
}
