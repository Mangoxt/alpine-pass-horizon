import type { RaceState, VehicleTelemetry } from '../types/game';

const ARC_RADIUS = 66;
const ARC_CX = 78;
const ARC_CY = 78;
const START_DEG = 142;
const SWEEP_DEG = 256;
const END_DEG = START_DEG + SWEEP_DEG;
const REDLINE_START_FRAC = 0.84;
const ARC_LENGTH = ARC_RADIUS * ((SWEEP_DEG * Math.PI) / 180);

function polarToCartesian(
  cx: number,
  cy: number,
  r: number,
  deg: number
): { x: number; y: number } {
  const rad = (deg * Math.PI) / 180;
  return {
    x: cx + r * Math.cos(rad),
    y: cy + r * Math.sin(rad),
  };
}

function describeArc(
  cx: number,
  cy: number,
  r: number,
  startDeg: number,
  endDeg: number
): string {
  const start = polarToCartesian(cx, cy, r, startDeg);
  const end = polarToCartesian(cx, cy, r, endDeg);
  const largeArc = endDeg - startDeg > 180 ? 1 : 0;
  return `M ${start.x.toFixed(2)} ${start.y.toFixed(2)} A ${r} ${r} 0 ${largeArc} 1 ${end.x.toFixed(2)} ${end.y.toFixed(2)}`;
}

export function formatRaceTime(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const totalTenths = Math.floor(safe * 10);
  const tenths = totalTenths % 10;
  const totalSecs = Math.floor(totalTenths / 10);
  const secs = totalSecs % 60;
  const mins = Math.floor(totalSecs / 60);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${tenths}`;
}

/**
 * Cohesive minimalist HUD:
 * - Bottom-right: thin-weight speed readout (km/h), compact gear badge, thin SVG RPM arc
 * - Top-right: minimal lap counter, race position, and timer
 * Zero per-frame DOM thrashing (mutates nodes only when displayed values change).
 */
export class HudUI {
  private readonly root: HTMLDivElement;
  private readonly styleEl: HTMLStyleElement;

  private readonly speedEl: HTMLSpanElement;
  private readonly gearEl: HTMLSpanElement;
  private readonly rpmArcEl: SVGPathElement;

  private readonly lapEl: HTMLSpanElement;
  private readonly posEl: HTMLSpanElement;
  private readonly timeEl: HTMLSpanElement;

  private lastSpeedInt = -1;
  private lastGearText = '';
  private lastDashOffset = -1;
  private lastArcColor = '';
  private lastLap = -1;
  private lastTotalLaps = -1;
  private lastPlace = -1;
  private lastTotalRacers = -1;
  private lastTimeTenths = -1;

  private visible = true;
  private disposed = false;

  constructor(container: HTMLElement = document.body) {
    this.styleEl = document.createElement('style');
    this.styleEl.textContent = `
      .mp-hud-root {
        position: fixed;
        inset: 0;
        z-index: 20;
        pointer-events: none;
        user-select: none;
        font-family: 'Segoe UI', system-ui, -apple-system, BlinkMacSystemFont, sans-serif;
        color: rgba(255, 255, 255, 0.94);
        transition: opacity 0.25s ease;
      }
      .mp-hud-root.is-hidden {
        opacity: 0;
      }

      /* Top-Right Race Telemetry Pill */
      .mp-race-pill {
        position: fixed;
        top: 22px;
        right: 24px;
        display: flex;
        align-items: center;
        gap: 18px;
        padding: 10px 18px;
        border-radius: 12px;
        background: rgba(10, 12, 16, 0.52);
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
        border: 1px solid rgba(255, 255, 255, 0.10);
      }
      .mp-race-cell {
        display: flex;
        flex-direction: column;
        align-items: flex-end;
        gap: 2px;
      }
      .mp-race-label {
        font-size: 9px;
        font-weight: 500;
        letter-spacing: 0.18em;
        color: rgba(255, 255, 255, 0.48);
        text-transform: uppercase;
      }
      .mp-race-value {
        font-size: 16px;
        font-weight: 300;
        letter-spacing: 0.04em;
        font-variant-numeric: tabular-nums;
        color: rgba(255, 255, 255, 0.92);
      }
      .mp-race-divider {
        width: 1px;
        height: 24px;
        background: rgba(255, 255, 255, 0.10);
      }

      /* Bottom-Right Speedometer Cluster */
      .mp-speedo {
        position: fixed;
        right: 24px;
        bottom: 22px;
        width: 156px;
        height: 156px;
        display: flex;
        align-items: center;
        justify-content: center;
      }
      .mp-speedo-disc {
        position: absolute;
        inset: 11px;
        border-radius: 50%;
        background: rgba(10, 12, 16, 0.52);
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
        border: 1px solid rgba(255, 255, 255, 0.10);
      }
      .mp-speedo-svg {
        position: absolute;
        inset: 0;
        width: 156px;
        height: 156px;
        overflow: visible;
      }
      .mp-speedo-center {
        position: relative;
        z-index: 1;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        margin-top: -2px;
      }
      .mp-speed-val {
        font-size: 46px;
        font-weight: 200;
        line-height: 0.95;
        letter-spacing: -0.03em;
        font-variant-numeric: tabular-nums;
        color: rgba(255, 255, 255, 0.96);
      }
      .mp-speed-unit {
        margin-top: 5px;
        font-size: 9px;
        font-weight: 500;
        letter-spacing: 0.22em;
        color: rgba(255, 255, 255, 0.46);
      }
      .mp-gear-badge {
        position: absolute;
        bottom: 14px;
        left: 50%;
        transform: translateX(-50%);
        min-width: 24px;
        height: 20px;
        padding: 0 7px;
        border-radius: 6px;
        background: rgba(255, 255, 255, 0.06);
        border: 1px solid rgba(255, 255, 255, 0.12);
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 11px;
        font-weight: 400;
        letter-spacing: 0.06em;
        font-variant-numeric: tabular-nums;
        color: rgba(255, 255, 255, 0.88);
      }
    `;
    document.head.appendChild(this.styleEl);

    const fullArcPath = describeArc(ARC_CX, ARC_CY, ARC_RADIUS, START_DEG, END_DEG);
    const redlineStartDeg = START_DEG + SWEEP_DEG * REDLINE_START_FRAC;
    const redlineArcPath = describeArc(ARC_CX, ARC_CY, ARC_RADIUS, redlineStartDeg, END_DEG);

    this.root = document.createElement('div');
    this.root.className = 'mp-hud-root';
    this.root.setAttribute('aria-hidden', 'true');
    this.root.innerHTML = `
      <div class="mp-race-pill">
        <div class="mp-race-cell">
          <span class="mp-race-label">LAP</span>
          <span class="mp-race-value mp-hud-lap">1 / 3</span>
        </div>
        <div class="mp-race-divider"></div>
        <div class="mp-race-cell">
          <span class="mp-race-label">POS</span>
          <span class="mp-race-value mp-hud-pos">P1 / 1</span>
        </div>
        <div class="mp-race-divider"></div>
        <div class="mp-race-cell">
          <span class="mp-race-label">TIME</span>
          <span class="mp-race-value mp-hud-time">00:00.0</span>
        </div>
      </div>

      <div class="mp-speedo">
        <div class="mp-speedo-disc"></div>
        <svg class="mp-speedo-svg" viewBox="0 0 156 156" fill="none">
          <path
            d="${fullArcPath}"
            stroke="rgba(255, 255, 255, 0.12)"
            stroke-width="2.2"
            stroke-linecap="round"
          />
          <path
            d="${redlineArcPath}"
            stroke="rgba(220, 105, 92, 0.34)"
            stroke-width="2.2"
            stroke-linecap="round"
          />
          <path
            class="mp-rpm-arc"
            d="${fullArcPath}"
            stroke="rgba(255, 255, 255, 0.88)"
            stroke-width="2.6"
            stroke-linecap="round"
            stroke-dasharray="${ARC_LENGTH.toFixed(2)} ${ARC_LENGTH.toFixed(2)}"
            stroke-dashoffset="${ARC_LENGTH.toFixed(2)}"
          />
        </svg>
        <div class="mp-speedo-center">
          <span class="mp-speed-val">0</span>
          <span class="mp-speed-unit">KM/H</span>
        </div>
        <span class="mp-gear-badge">N</span>
      </div>
    `;

    this.speedEl = this.root.querySelector('.mp-speed-val') as HTMLSpanElement;
    this.gearEl = this.root.querySelector('.mp-gear-badge') as HTMLSpanElement;
    this.rpmArcEl = this.root.querySelector('.mp-rpm-arc') as SVGPathElement;
    this.lapEl = this.root.querySelector('.mp-hud-lap') as HTMLSpanElement;
    this.posEl = this.root.querySelector('.mp-hud-pos') as HTMLSpanElement;
    this.timeEl = this.root.querySelector('.mp-hud-time') as HTMLSpanElement;

    container.appendChild(this.root);
  }

  setVisible(visible: boolean): void {
    if (this.disposed || this.visible === visible) return;
    this.visible = visible;
    this.root.classList.toggle('is-hidden', !visible);
  }

  update(telemetry: VehicleTelemetry, raceState?: RaceState): void {
    if (this.disposed) return;

    const rawSpeedInt = Math.round(telemetry.speedKmh);
    const speedInt = rawSpeedInt < 1 ? 0 : rawSpeedInt;
    if (speedInt !== this.lastSpeedInt) {
      this.speedEl.textContent = String(speedInt);
      this.lastSpeedInt = speedInt;
    }

    let gearText: string;
    if (telemetry.isReversing || telemetry.gear === 0) {
      gearText = 'R';
    } else if (speedInt < 1 && telemetry.rpmNormalized < 0.22 && telemetry.gear <= 1) {
      gearText = 'N';
    } else {
      const g = Math.max(1, Math.min(6, telemetry.gear));
      gearText =
        g === 1 ? '1' : g === 2 ? '2' : g === 3 ? '3' : g === 4 ? '4' : g === 5 ? '5' : '6';
    }

    if (gearText !== this.lastGearText) {
      this.gearEl.textContent = gearText;
      this.lastGearText = gearText;
    }

    const rpm = Math.max(0, Math.min(1, telemetry.rpmNormalized));
    const dashOffset = Math.round(ARC_LENGTH * (1 - rpm) * 10) / 10;
    if (Math.abs(dashOffset - this.lastDashOffset) >= 0.15) {
      this.rpmArcEl.setAttribute('stroke-dashoffset', dashOffset.toFixed(1));
      this.lastDashOffset = dashOffset;
    }

    const arcColor =
      rpm > 0.9
        ? 'rgba(232, 108, 96, 0.94)'
        : rpm > 0.78
          ? 'rgba(232, 184, 120, 0.92)'
          : 'rgba(255, 255, 255, 0.88)';
    if (arcColor !== this.lastArcColor) {
      this.rpmArcEl.setAttribute('stroke', arcColor);
      this.lastArcColor = arcColor;
    }

    if (raceState) {
      const totalLaps = Math.max(1, raceState.totalLaps);
      const lap = Math.max(1, Math.min(totalLaps, raceState.currentLap));
      if (lap !== this.lastLap || totalLaps !== this.lastTotalLaps) {
        this.lapEl.textContent = `${lap} / ${totalLaps}`;
        this.lastLap = lap;
        this.lastTotalLaps = totalLaps;
      }

      const place = Math.max(1, raceState.playerPlace);
      const totalRacers = Math.max(1, raceState.totalRacers);
      if (place !== this.lastPlace || totalRacers !== this.lastTotalRacers) {
        this.posEl.textContent = `P${place} / ${totalRacers}`;
        this.lastPlace = place;
        this.lastTotalRacers = totalRacers;
      }

      const safeSec = raceState.raceTimeSec > 0 ? raceState.raceTimeSec : 0;
      const tenths = Math.floor(safeSec * 10);
      if (tenths !== this.lastTimeTenths) {
        this.timeEl.textContent = formatRaceTime(safeSec);
        this.lastTimeTenths = tenths;
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.root.remove();
    this.styleEl.remove();
  }
}
