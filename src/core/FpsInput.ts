export const DEFAULT_MOUSE_SENSITIVITY = 0.0014;
export const MIN_MOUSE_SENSITIVITY = 0.00025;
export const MAX_MOUSE_SENSITIVITY = 0.0045;

// Hard angular cap per rendered frame (~25.8 deg/frame = >1500 deg/sec at 60fps).
// Legitimate fast flicks remain crisp while single-frame 180/360 spin glitches become impossible.
const MAX_FRAME_LOOK_RAD = 0.45;
const HARD_EVENT_LOOK_RAD = 0.72;
const HIGH_POLL_DT_MS = 14;
const HIGH_POLL_SPIKE_RAD = 0.16;
const HIGH_POLL_MIN_JUMP_RAD = 0.09;
const STD_POLL_SPIKE_RAD = 0.36;
const STD_POLL_MIN_JUMP_RAD = 0.24;
const POST_LOCK_IGNORE_COUNT = 2;
const POST_LOCK_IGNORE_WINDOW_MS = 150;
const KEY_TURN_RAD_PER_SEC = 1.9;

export interface FpsInputOptions {
  onPointerLockExit?: () => void;
}

export interface FpsInputSnapshot {
  forward: number;
  right: number;
  lookDeltaX: number;
  lookDeltaY: number;
  sprint: boolean;
  crouch: boolean;
  jumpPressed: boolean;
  fireHeld: boolean;
  fireJustPressed: boolean;
  adsHeld: boolean;
  reloadPressed: boolean;
  grenadePressed: boolean;
  inspectPressed: boolean;
  weaponSwitch: 'm4a1' | 'm19' | 'cycle' | null;
  pausePressed: boolean;
  pointerLocked: boolean;
}

export class FpsInput {
  private readonly keys = new Set<string>();
  private readonly onPointerLockExit?: () => void;
  private mouseDeltaX = 0;
  private mouseDeltaY = 0;
  private fireHeld = false;
  private fireJustPressed = false;
  private adsHeld = false;
  private jumpQueued = false;
  private reloadQueued = false;
  private grenadeQueued = false;
  private inspectQueued = false;
  private pauseQueued = false;
  private weaponSwitchQueued: 'm4a1' | 'm19' | 'cycle' | null = null;
  private crouchToggled = false;
  private pointerLocked = false;
  private lookEnabled = false;
  private mouseSensitivity = DEFAULT_MOUSE_SENSITIVITY;

  // Pointer-lock transition stabilization & Chromium/Windows movementX spike rejection state
  private postLockIgnoreEvents = 0;
  private lockAcquiredAtMs = 0;
  private pauseIgnoreUntilMs = 0;
  private recentAngStep = 0;
  private lastMoveTimeMs = 0;
  private rejectedSpikeCount = 0;

  // Clean CSS-pixel fallback drag tracking when Pointer Lock is unavailable
  private dragActive = false;
  private lastDragClientX = 0;
  private lastDragClientY = 0;

  private touchMoveX = 0;
  private touchMoveY = 0;
  private touchFire = false;
  private touchAds = false;
  private lastTouchLookX = 0;
  private lastTouchLookY = 0;
  private activeLookTouchId: number | null = null;
  private activeStickTouchId: number | null = null;

  constructor(private readonly canvas: HTMLCanvasElement, options?: FpsInputOptions) {
    this.onPointerLockExit = options?.onPointerLockExit;
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('mousemove', this.onMouseMove);
    window.addEventListener('mousedown', this.onMouseDown);
    window.addEventListener('mouseup', this.onMouseUp);
    window.addEventListener('wheel', this.onWheel, { passive: true });
    window.addEventListener('contextmenu', this.onContextMenu);
    window.addEventListener('blur', this.onBlur);
    document.addEventListener('pointerlockchange', this.onPointerLockChange);
    this.bindTouchControls();
  }

  requestPointerLock(): void {
    const isTouchPrimary =
      (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches) ||
      (navigator.maxTouchPoints > 0 && Math.min(window.innerWidth, window.innerHeight) <= 767);
    if (isTouchPrimary) return;

    if (document.pointerLockElement === this.canvas || typeof this.canvas.requestPointerLock !== 'function') {
      return;
    }

    // Prefer raw unadjusted movement on Windows/Chromium to bypass OS pointer acceleration
    // and cursor-recenter warp bugs; fall back cleanly to standard pointer lock if unsupported.
    const tryLock = (unadjusted: boolean) => {
      try {
        const result = unadjusted
          ? (this.canvas.requestPointerLock as (opts?: { unadjustedMovement?: boolean }) => Promise<void> | void)({
              unadjustedMovement: true,
            })
          : this.canvas.requestPointerLock();

        if (result && typeof (result as Promise<unknown>).catch === 'function') {
          void (result as Promise<unknown>).catch((err: unknown) => {
            const name = (err as { name?: string } | null)?.name;
            if (unadjusted && name !== 'SecurityError') {
              tryLock(false);
            }
          });
        }
      } catch {
        if (unadjusted) {
          tryLock(false);
        }
      }
    };

    tryLock(true);
  }

  exitPointerLock(): void {
    try {
      if (document.pointerLockElement && typeof document.exitPointerLock === 'function') {
        document.exitPointerLock();
      }
    } catch {
      // Ignore
    }
  }

  setLookEnabled(enabled: boolean): void {
    if (this.lookEnabled === enabled) return;
    this.lookEnabled = enabled;
    this.mouseDeltaX = 0;
    this.mouseDeltaY = 0;
    this.dragActive = false;
    this.recentAngStep = 0;
    this.lastMoveTimeMs = 0;
    if (!enabled) {
      this.fireHeld = false;
      this.fireJustPressed = false;
      this.adsHeld = false;
    }
  }

  setSensitivity(value: number): void {
    if (!Number.isFinite(value)) return;
    this.mouseSensitivity = Math.max(MIN_MOUSE_SENSITIVITY, Math.min(MAX_MOUSE_SENSITIVITY, value));
  }

  getSensitivity(): number {
    return this.mouseSensitivity;
  }

  getRejectedSpikeCount(): number {
    return this.rejectedSpikeCount;
  }

  isPointerLocked(): boolean {
    return this.pointerLocked;
  }

  consumeFrame(deltaSeconds = 1 / 60): FpsInputSnapshot {
    const dt = Number.isFinite(deltaSeconds) ? Math.max(0, Math.min(deltaSeconds, 0.05)) : 1 / 60;

    let forward = 0;
    let right = 0;
    if (this.keys.has('KeyW') || this.keys.has('ArrowUp')) forward += 1;
    if (this.keys.has('KeyS') || this.keys.has('ArrowDown')) forward -= 1;
    if (this.keys.has('KeyD')) right += 1;
    if (this.keys.has('KeyA')) right -= 1;

    forward += -this.touchMoveY;
    right += this.touchMoveX;

    // Frame-rate-independent keyboard turn fallback for accessibility & automated playtests
    let keyLookX = 0;
    if (this.keys.has('ArrowRight')) keyLookX += KEY_TURN_RAD_PER_SEC * dt;
    if (this.keys.has('ArrowLeft')) keyLookX -= KEY_TURN_RAD_PER_SEC * dt;

    const rawMouseLookX = this.mouseDeltaX * this.mouseSensitivity;
    const rawMouseLookY = this.mouseDeltaY * this.mouseSensitivity;
    const clampedMouseX = Number.isFinite(rawMouseLookX)
      ? Math.max(-MAX_FRAME_LOOK_RAD, Math.min(MAX_FRAME_LOOK_RAD, rawMouseLookX))
      : 0;
    const clampedMouseY = Number.isFinite(rawMouseLookY)
      ? Math.max(-MAX_FRAME_LOOK_RAD, Math.min(MAX_FRAME_LOOK_RAD, rawMouseLookY))
      : 0;

    const lookDeltaX = clampedMouseX + keyLookX;
    const lookDeltaY = clampedMouseY;
    this.mouseDeltaX = 0;
    this.mouseDeltaY = 0;

    const crouchHeld = this.keys.has('ControlLeft') || this.keys.has('ControlRight') || this.keys.has('KeyC');
    const sprintHeld = this.keys.has('ShiftLeft') || this.keys.has('ShiftRight');

    const snapshot: FpsInputSnapshot = {
      forward: Math.max(-1, Math.min(1, forward)),
      right: Math.max(-1, Math.min(1, right)),
      lookDeltaX,
      lookDeltaY,
      sprint: sprintHeld && forward > 0.15,
      crouch: crouchHeld || this.crouchToggled,
      jumpPressed: this.jumpQueued,
      fireHeld: this.fireHeld || this.touchFire || this.keys.has('KeyF'),
      fireJustPressed: this.fireJustPressed,
      adsHeld: this.adsHeld || this.touchAds || this.keys.has('KeyV'),
      reloadPressed: this.reloadQueued,
      grenadePressed: this.grenadeQueued,
      inspectPressed: this.inspectQueued,
      weaponSwitch: this.weaponSwitchQueued,
      pausePressed: this.pauseQueued,
      pointerLocked: this.pointerLocked,
    };

    this.fireJustPressed = false;
    this.jumpQueued = false;
    this.reloadQueued = false;
    this.grenadeQueued = false;
    this.inspectQueued = false;
    this.weaponSwitchQueued = null;
    this.pauseQueued = false;

    return snapshot;
  }

  reset(): void {
    this.keys.clear();
    this.mouseDeltaX = 0;
    this.mouseDeltaY = 0;
    this.fireHeld = false;
    this.fireJustPressed = false;
    this.adsHeld = false;
    this.jumpQueued = false;
    this.reloadQueued = false;
    this.grenadeQueued = false;
    this.inspectQueued = false;
    this.pauseQueued = false;
    this.weaponSwitchQueued = null;
    this.crouchToggled = false;
    this.dragActive = false;
    this.recentAngStep = 0;
    this.lastMoveTimeMs = 0;
  }

  dispose(): void {
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('mousemove', this.onMouseMove);
    window.removeEventListener('mousedown', this.onMouseDown);
    window.removeEventListener('mouseup', this.onMouseUp);
    window.removeEventListener('wheel', this.onWheel);
    window.removeEventListener('contextmenu', this.onContextMenu);
    window.removeEventListener('blur', this.onBlur);
    document.removeEventListener('pointerlockchange', this.onPointerLockChange);
  }

  private readonly onPointerLockChange = (): void => {
    const wasLocked = this.pointerLocked;
    const nowLocked = document.pointerLockElement === this.canvas;
    this.pointerLocked = nowLocked;

    // Discard any queued deltas or drag baselines across pointer lock transitions
    this.mouseDeltaX = 0;
    this.mouseDeltaY = 0;
    this.dragActive = false;
    this.recentAngStep = 0;
    this.lastMoveTimeMs = 0;

    if (!wasLocked && nowLocked) {
      this.postLockIgnoreEvents = POST_LOCK_IGNORE_COUNT;
      this.lockAcquiredAtMs = performance.now();
    } else if (wasLocked && !nowLocked) {
      this.fireHeld = false;
      this.adsHeld = false;
      this.pauseQueued = false;
      // Avoid instant pause -> unpause bounce on browsers that fire both pointerlockchange and Escape keydown
      this.pauseIgnoreUntilMs = performance.now() + 250;
      this.onPointerLockExit?.();
    }
  };

  private readonly onContextMenu = (event: MouseEvent): void => {
    if (event.target === this.canvas) {
      event.preventDefault();
    }
  };

  private readonly onBlur = (): void => {
    this.keys.clear();
    this.mouseDeltaX = 0;
    this.mouseDeltaY = 0;
    this.dragActive = false;
    this.recentAngStep = 0;
    this.lastMoveTimeMs = 0;
    this.fireHeld = false;
    this.adsHeld = false;
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.repeat) return;
    this.keys.add(event.code);

    if (event.code === 'Space') {
      this.jumpQueued = true;
      this.crouchToggled = false;
    } else if (event.code === 'KeyR') {
      this.reloadQueued = true;
    } else if (event.code === 'KeyG') {
      this.grenadeQueued = true;
    } else if (event.code === 'KeyI') {
      this.inspectQueued = true;
    } else if (event.code === 'Digit1') {
      this.weaponSwitchQueued = 'm4a1';
    } else if (event.code === 'Digit2') {
      this.weaponSwitchQueued = 'm19';
    } else if (event.code === 'KeyQ') {
      this.weaponSwitchQueued = 'cycle';
    } else if (event.code === 'KeyP' || event.code === 'Escape') {
      if (event.code === 'Escape' && performance.now() < this.pauseIgnoreUntilMs) {
        return;
      }
      this.pauseQueued = true;
    } else if (event.code === 'KeyF') {
      this.fireJustPressed = true;
    }
  };

  private readonly onKeyUp = (event: KeyboardEvent): void => {
    this.keys.delete(event.code);
  };

  private readonly onMouseMove = (event: MouseEvent): void => {
    if (!this.lookEnabled) return;

    if (this.pointerLocked) {
      const now = Number.isFinite(event.timeStamp) && event.timeStamp > 0 ? event.timeStamp : performance.now();

      // Drop the first 1-2 cursor-warp recenter events browsers emit right when pointer lock engages
      if (this.postLockIgnoreEvents > 0) {
        if (performance.now() - this.lockAcquiredAtMs < POST_LOCK_IGNORE_WINDOW_MS) {
          this.postLockIgnoreEvents -= 1;
          return;
        }
        this.postLockIgnoreEvents = 0;
      }

      const dx = event.movementX;
      const dy = event.movementY;
      if (!Number.isFinite(dx) || !Number.isFinite(dy) || (dx === 0 && dy === 0)) {
        return;
      }

      // Stage 1: Reject OS/Chromium cursor-warp jumps crossing a large fraction of the viewport
      const viewportCap = Math.max(480, Math.min(window.innerWidth || 1280, window.innerHeight || 720) * 0.45);
      if (Math.abs(dx) > viewportCap || Math.abs(dy) > viewportCap) {
        this.rejectedSpikeCount += 1;
        return;
      }

      // Stage 2: DPI-independent angular outlier & high-polling-rate discontinuity rejection
      const angMag = Math.hypot(dx * this.mouseSensitivity, dy * this.mouseSensitivity);
      if (angMag > HARD_EVENT_LOOK_RAD) {
        this.rejectedSpikeCount += 1;
        return;
      }

      const dtMs = this.lastMoveTimeMs > 0 ? Math.max(0, now - this.lastMoveTimeMs) : 16;
      const effectiveRecent = this.recentAngStep * Math.exp(-dtMs / 45);
      const isHighPollSpike =
        dtMs < HIGH_POLL_DT_MS &&
        angMag > HIGH_POLL_SPIKE_RAD &&
        angMag > Math.max(HIGH_POLL_MIN_JUMP_RAD, effectiveRecent * 6);
      const isStdPollSpike =
        dtMs >= HIGH_POLL_DT_MS &&
        angMag > STD_POLL_SPIKE_RAD &&
        angMag > Math.max(STD_POLL_MIN_JUMP_RAD, effectiveRecent * 7);

      if (isHighPollSpike || isStdPollSpike) {
        this.rejectedSpikeCount += 1;
        return;
      }

      this.recentAngStep = effectiveRecent * 0.55 + angMag * 0.45;
      this.lastMoveTimeMs = now;
      this.mouseDeltaX += dx;
      this.mouseDeltaY += dy;
      return;
    }

    // Fallback drag-look when Pointer Lock is not active (uses clean CSS clientX/clientY deltas)
    if (this.dragActive && ((event.buttons & 1) !== 0 || (event.buttons & 2) !== 0)) {
      const dx = event.clientX - this.lastDragClientX;
      const dy = event.clientY - this.lastDragClientY;
      this.lastDragClientX = event.clientX;
      this.lastDragClientY = event.clientY;
      if (Number.isFinite(dx) && Number.isFinite(dy) && Math.abs(dx) <= 240 && Math.abs(dy) <= 240) {
        this.mouseDeltaX += dx;
        this.mouseDeltaY += dy;
      }
    }
  };

  private readonly onMouseDown = (event: MouseEvent): void => {
    if (event.target !== this.canvas && !this.pointerLocked) return;

    if (this.lookEnabled && !this.pointerLocked && event.target === this.canvas) {
      this.dragActive = true;
      this.lastDragClientX = event.clientX;
      this.lastDragClientY = event.clientY;
      // Request Pointer Lock synchronously inside the user gesture handler
      this.requestPointerLock();
    }

    if (event.button === 0) {
      this.fireHeld = true;
      this.fireJustPressed = true;
    } else if (event.button === 2) {
      this.adsHeld = true;
    }
  };

  private readonly onMouseUp = (event: MouseEvent): void => {
    if (event.button === 0) this.fireHeld = false;
    if (event.button === 2) this.adsHeld = false;
    if ((event.buttons & 1) === 0 && (event.buttons & 2) === 0) {
      this.dragActive = false;
    }
  };

  private readonly onWheel = (event: WheelEvent): void => {
    if (Math.abs(event.deltaY) > 4) {
      this.weaponSwitchQueued = 'cycle';
    }
  };

  private bindTouchControls(): void {
    const stick = document.querySelector<HTMLElement>('#touch-stick');
    const knob = document.querySelector<HTMLElement>('#touch-knob');
    const fireBtn = document.querySelector<HTMLElement>('#touch-fire-btn');
    const adsBtn = document.querySelector<HTMLElement>('#touch-ads-btn');
    const reloadBtn = document.querySelector<HTMLElement>('#touch-reload-btn');
    const fragBtn = document.querySelector<HTMLElement>('#touch-frag-btn');
    const crouchBtn = document.querySelector<HTMLElement>('#touch-crouch-btn');
    const swapBtn = document.querySelector<HTMLElement>('#touch-swap-btn');

    if (stick && knob) {
      stick.addEventListener(
        'touchstart',
        (e) => {
          const touch = e.changedTouches[0];
          if (!touch) return;
          this.activeStickTouchId = touch.identifier;
        },
        { passive: true },
      );
      stick.addEventListener(
        'touchmove',
        (e) => {
          for (const touch of Array.from(e.changedTouches)) {
            if (touch.identifier !== this.activeStickTouchId) continue;
            const rect = stick.getBoundingClientRect();
            const cx = rect.left + rect.width * 0.5;
            const cy = rect.top + rect.height * 0.5;
            const maxR = rect.width * 0.4;
            const dx = touch.clientX - cx;
            const dy = touch.clientY - cy;
            const dist = Math.hypot(dx, dy);
            const clamped = Math.min(dist, maxR);
            const nx = dist > 0.001 ? (dx / dist) * (clamped / maxR) : 0;
            const ny = dist > 0.001 ? (dy / dist) * (clamped / maxR) : 0;
            this.touchMoveX = nx;
            this.touchMoveY = ny;
            knob.style.transform = `translate(${(nx * maxR).toFixed(1)}px, ${(ny * maxR).toFixed(1)}px)`;
          }
        },
        { passive: true },
      );
      const resetStick = () => {
        this.activeStickTouchId = null;
        this.touchMoveX = 0;
        this.touchMoveY = 0;
        knob.style.transform = 'translate(0px, 0px)';
      };
      stick.addEventListener('touchend', resetStick, { passive: true });
      stick.addEventListener('touchcancel', resetStick, { passive: true });
    }

    this.canvas.addEventListener(
      'touchstart',
      (e) => {
        if (!this.lookEnabled) return;
        const touch = e.changedTouches[0];
        if (!touch || this.activeLookTouchId !== null) return;
        this.activeLookTouchId = touch.identifier;
        this.lastTouchLookX = touch.clientX;
        this.lastTouchLookY = touch.clientY;
      },
      { passive: true },
    );
    this.canvas.addEventListener(
      'touchmove',
      (e) => {
        if (!this.lookEnabled) return;
        for (const touch of Array.from(e.changedTouches)) {
          if (touch.identifier !== this.activeLookTouchId) continue;
          const dx = touch.clientX - this.lastTouchLookX;
          const dy = touch.clientY - this.lastTouchLookY;
          this.lastTouchLookX = touch.clientX;
          this.lastTouchLookY = touch.clientY;
          if (Number.isFinite(dx) && Number.isFinite(dy) && Math.abs(dx) <= 180 && Math.abs(dy) <= 180) {
            this.mouseDeltaX += dx * 2.0;
            this.mouseDeltaY += dy * 2.0;
          }
        }
      },
      { passive: true },
    );
    const endLook = (e: TouchEvent) => {
      for (const touch of Array.from(e.changedTouches)) {
        if (touch.identifier === this.activeLookTouchId) {
          this.activeLookTouchId = null;
        }
      }
    };
    this.canvas.addEventListener('touchend', endLook, { passive: true });
    this.canvas.addEventListener('touchcancel', endLook, { passive: true });

    fireBtn?.addEventListener(
      'touchstart',
      () => {
        this.touchFire = true;
        this.fireJustPressed = true;
      },
      { passive: true },
    );
    fireBtn?.addEventListener('touchend', () => {
      this.touchFire = false;
    });
    fireBtn?.addEventListener('touchcancel', () => {
      this.touchFire = false;
    });
    adsBtn?.addEventListener('touchstart', () => {
      this.touchAds = !this.touchAds;
    });
    reloadBtn?.addEventListener('touchstart', () => {
      this.reloadQueued = true;
    });
    fragBtn?.addEventListener('touchstart', () => {
      this.grenadeQueued = true;
    });
    crouchBtn?.addEventListener('touchstart', () => {
      this.crouchToggled = !this.crouchToggled;
    });
    swapBtn?.addEventListener('touchstart', () => {
      this.weaponSwitchQueued = 'cycle';
    });
  }
}
