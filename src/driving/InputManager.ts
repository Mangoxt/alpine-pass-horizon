export interface DrivingInputState {
  throttle: number;
  brake: number;
  steer: number;
  handbrake: boolean;
  headlightsOn: boolean;
}

const PREVENT_DEFAULT_CODES = new Set<string>([
  'Space',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
]);

function moveToward(current: number, target: number, maxDelta: number): number {
  const diff = target - current;
  if (Math.abs(diff) <= maxDelta) return target;
  return current + Math.sign(diff) * maxDelta;
}

export class InputManager {
  private readonly pressed = new Set<string>();
  private throttle = 0;
  private brake = 0;
  private steer = 0;
  private headlightsOn = true;
  private resetPending = false;
  private disposed = false;

  private readonly onKeyDownBound: (e: KeyboardEvent) => void;
  private readonly onKeyUpBound: (e: KeyboardEvent) => void;
  private readonly onBlurBound: () => void;
  private readonly onVisibilityChangeBound: () => void;

  constructor(target: Window = window) {
    this.onKeyDownBound = this.handleKeyDown.bind(this);
    this.onKeyUpBound = this.handleKeyUp.bind(this);
    this.onBlurBound = this.clearKeys.bind(this);
    this.onVisibilityChangeBound = () => {
      if (document.hidden) this.clearKeys();
    };

    target.addEventListener('keydown', this.onKeyDownBound, { passive: false });
    target.addEventListener('keyup', this.onKeyUpBound);
    target.addEventListener('blur', this.onBlurBound);
    document.addEventListener('visibilitychange', this.onVisibilityChangeBound);
  }

  private handleKeyDown(e: KeyboardEvent): void {
    const active = document.activeElement;
    if (
      active &&
      (active.tagName === 'INPUT' ||
        active.tagName === 'TEXTAREA' ||
        (active as HTMLElement).isContentEditable)
    ) {
      return;
    }

    if (PREVENT_DEFAULT_CODES.has(e.code)) {
      e.preventDefault();
    }

    if (!e.repeat) {
      if (e.code === 'KeyR') {
        this.resetPending = true;
      } else if (e.code === 'KeyL') {
        this.headlightsOn = !this.headlightsOn;
      }
    }

    this.pressed.add(e.code);
  }

  private handleKeyUp(e: KeyboardEvent): void {
    this.pressed.delete(e.code);
  }

  private clearKeys(): void {
    this.pressed.clear();
  }

  private isDown(codeA: string, codeB?: string): boolean {
    return this.pressed.has(codeA) || (codeB !== undefined && this.pressed.has(codeB));
  }

  update(dt: number): void {
    if (this.disposed) return;
    const clampedDt = Math.min(Math.max(dt, 0), 0.1);

    const throttleTarget = this.isDown('KeyW', 'ArrowUp') ? 1 : 0;
    const brakeTarget = this.isDown('KeyS', 'ArrowDown') ? 1 : 0;
    const steerLeft = this.isDown('KeyA', 'ArrowLeft') ? 1 : 0;
    const steerRight = this.isDown('KeyD', 'ArrowRight') ? 1 : 0;
    const steerTarget = steerLeft - steerRight; // +1 = Left (+X), -1 = Right (-X)

    // Smooth throttle & brake response
    const throttleRate = throttleTarget > this.throttle ? 10.0 : 14.0;
    const brakeRate = brakeTarget > this.brake ? 12.0 : 16.0;
    this.throttle = moveToward(this.throttle, throttleTarget, throttleRate * clampedDt);
    this.brake = moveToward(this.brake, brakeTarget, brakeRate * clampedDt);

    // Progressive steering interpolation: fast counter-steer, smooth turn-in & auto-center
    if (steerTarget === 0) {
      const centerRate = 7.5;
      const decay = 1 - Math.exp(-centerRate * clampedDt);
      this.steer += (0 - this.steer) * decay;
      if (Math.abs(this.steer) < 0.002) this.steer = 0;
    } else {
      const reversingDirection = Math.sign(steerTarget) !== Math.sign(this.steer) && Math.abs(this.steer) > 0.05;
      const steerRate = reversingDirection ? 9.5 : 5.4;
      this.steer = moveToward(this.steer, steerTarget, steerRate * clampedDt);
    }
  }

  consumeReset(): boolean {
    if (!this.resetPending) return false;
    this.resetPending = false;
    return true;
  }

  getState(): DrivingInputState {
    return {
      throttle: this.throttle,
      brake: this.brake,
      steer: this.steer,
      handbrake: this.pressed.has('Space'),
      headlightsOn: this.headlightsOn,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    window.removeEventListener('keydown', this.onKeyDownBound);
    window.removeEventListener('keyup', this.onKeyUpBound);
    window.removeEventListener('blur', this.onBlurBound);
    document.removeEventListener('visibilitychange', this.onVisibilityChangeBound);
    this.pressed.clear();
  }
}
