import type { RaceStanding } from '../types/game';

const CANVAS_CSS_SIZE = 168;
const PADDING_PX = 18;

/**
 * Minimalist bottom-left track minimap:
 * - Pre-bakes the static closed-loop mountain road path onto an offscreen canvas once on init
 * - Draws only opponent dots + oriented player directional marker each frame
 */
export class MinimapUI {
  private readonly root: HTMLDivElement;
  private readonly styleEl: HTMLStyleElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly offscreenCanvas: HTMLCanvasElement;

  private readonly dpr: number;
  private centerX = 0;
  private centerZ = 0;
  private scale = 1;

  private visible = true;
  private disposed = false;
  private lastStandings: RaceStanding[] | null = null;

  constructor(
    minimapPath: Array<{ x: number; z: number }>,
    container: HTMLElement = document.body
  ) {
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);

    this.styleEl = document.createElement('style');
    this.styleEl.textContent = `
      .mp-minimap {
        position: fixed;
        left: 24px;
        bottom: 22px;
        width: ${CANVAS_CSS_SIZE}px;
        height: ${CANVAS_CSS_SIZE}px;
        z-index: 20;
        pointer-events: none;
        user-select: none;
        border-radius: 12px;
        overflow: hidden;
        background: rgba(10, 12, 16, 0.52);
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
        border: 1px solid rgba(255, 255, 255, 0.10);
        transition: opacity 0.25s ease;
      }
      .mp-minimap.is-hidden {
        opacity: 0;
      }
      .mp-minimap canvas {
        display: block;
        width: ${CANVAS_CSS_SIZE}px;
        height: ${CANVAS_CSS_SIZE}px;
      }
    `;
    document.head.appendChild(this.styleEl);

    this.root = document.createElement('div');
    this.root.className = 'mp-minimap';
    this.root.setAttribute('aria-hidden', 'true');

    this.canvas = document.createElement('canvas');
    this.canvas.width = Math.round(CANVAS_CSS_SIZE * this.dpr);
    this.canvas.height = Math.round(CANVAS_CSS_SIZE * this.dpr);
    this.root.appendChild(this.canvas);

    const ctx = this.canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Failed to create 2D context for MinimapUI');
    }
    this.ctx = ctx;

    this.offscreenCanvas = document.createElement('canvas');
    this.offscreenCanvas.width = this.canvas.width;
    this.offscreenCanvas.height = this.canvas.height;

    this.bakeStaticTrack(minimapPath);
    container.appendChild(this.root);
  }

  private toCanvasX(worldX: number): number {
    return CANVAS_CSS_SIZE * 0.5 + (worldX - this.centerX) * this.scale;
  }

  private toCanvasY(worldZ: number): number {
    return CANVAS_CSS_SIZE * 0.5 + (worldZ - this.centerZ) * this.scale;
  }

  private bakeStaticTrack(path: Array<{ x: number; z: number }>): void {
    const offCtx = this.offscreenCanvas.getContext('2d');
    if (!offCtx || path.length < 2) return;

    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;

    for (let i = 0; i < path.length; i++) {
      const p = path[i];
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.z < minZ) minZ = p.z;
      if (p.z > maxZ) maxZ = p.z;
    }

    const spanX = Math.max(10, maxX - minX);
    const spanZ = Math.max(10, maxZ - minZ);
    const drawableSize = CANVAS_CSS_SIZE - PADDING_PX * 2;
    this.scale = drawableSize / Math.max(spanX, spanZ);
    this.centerX = (minX + maxX) * 0.5;
    this.centerZ = (minZ + maxZ) * 0.5;

    offCtx.save();
    offCtx.scale(this.dpr, this.dpr);
    offCtx.clearRect(0, 0, CANVAS_CSS_SIZE, CANVAS_CSS_SIZE);

    offCtx.lineJoin = 'round';
    offCtx.lineCap = 'round';

    const traceLoop = (): void => {
      offCtx.beginPath();
      offCtx.moveTo(this.toCanvasX(path[0].x), this.toCanvasY(path[0].z));
      for (let i = 1; i < path.length; i++) {
        offCtx.lineTo(this.toCanvasX(path[i].x), this.toCanvasY(path[i].z));
      }
      offCtx.closePath();
    };

    // Subtle dark outer track casing
    traceLoop();
    offCtx.strokeStyle = 'rgba(0, 0, 0, 0.45)';
    offCtx.lineWidth = 5.5;
    offCtx.stroke();

    // Clean translucent white road loop
    traceLoop();
    offCtx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
    offCtx.lineWidth = 2.6;
    offCtx.stroke();

    // Start / Finish line perpendicular tick
    const p0 = path[0];
    const p1 = path[1];
    const dx = p1.x - p0.x;
    const dz = p1.z - p0.z;
    const len = Math.hypot(dx, dz) || 1;
    const nx = -dz / len;
    const nz = dx / len;
    const sx = this.toCanvasX(p0.x);
    const sy = this.toCanvasY(p0.z);

    offCtx.beginPath();
    offCtx.moveTo(sx - nx * 5, sy - nz * 5);
    offCtx.lineTo(sx + nx * 5, sy + nz * 5);
    offCtx.strokeStyle = 'rgba(255, 255, 255, 0.72)';
    offCtx.lineWidth = 1.6;
    offCtx.stroke();

    offCtx.restore();
  }

  setVisible(visible: boolean): void {
    if (this.disposed || this.visible === visible) return;
    this.visible = visible;
    this.root.classList.toggle('is-hidden', !visible);
    if (visible && this.lastStandings) {
      this.update(this.lastStandings);
    }
  }

  update(standings: RaceStanding[]): void {
    if (this.disposed) return;
    this.lastStandings = standings;
    if (!this.visible) return;

    const ctx = this.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.drawImage(this.offscreenCanvas, 0, 0);

    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

    let player: RaceStanding | null = null;

    // Draw opponent dots first so player marker always renders cleanly on top
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(10, 12, 16, 0.75)';
    for (let i = 0; i < standings.length; i++) {
      const r = standings[i];
      if (r.isPlayer) {
        player = r;
        continue;
      }

      const px = this.toCanvasX(r.positionX);
      const py = this.toCanvasY(r.positionZ);

      ctx.fillStyle = r.isRemotePlayer
        ? 'rgba(110, 226, 255, 0.94)'
        : 'rgba(210, 218, 228, 0.72)';
      ctx.beginPath();
      ctx.arc(px, py, r.isRemotePlayer ? 3.8 : 3.1, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    if (player) {
      const px = this.toCanvasX(player.positionX);
      const py = this.toCanvasY(player.positionZ);

      ctx.save();
      ctx.translate(px, py);
      // World forward = (sin(yaw), cos(yaw)) maps to canvas (+x, +y).
      // Local chevron points down (0, +1); rotating by -headingYaw aligns it with (sin, cos).
      ctx.rotate(-player.headingYaw);

      ctx.beginPath();
      ctx.moveTo(0, 6.2);
      ctx.lineTo(-4.3, -4.4);
      ctx.lineTo(0, -2.2);
      ctx.lineTo(4.3, -4.4);
      ctx.closePath();

      ctx.fillStyle = 'rgba(255, 255, 255, 0.96)';
      ctx.fill();
      ctx.lineWidth = 1.1;
      ctx.strokeStyle = 'rgba(10, 12, 16, 0.85)';
      ctx.stroke();

      ctx.restore();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.root.remove();
    this.styleEl.remove();
  }
}
