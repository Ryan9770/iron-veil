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
  private mouseSensitivity = 0.0021;
  private touchMoveX = 0;
  private touchMoveY = 0;
  private touchFire = false;
  private touchAds = false;
  private lastTouchLookX = 0;
  private lastTouchLookY = 0;
  private activeLookTouchId: number | null = null;
  private activeStickTouchId: number | null = null;

  constructor(private readonly canvas: HTMLCanvasElement) {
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

    try {
      if (document.pointerLockElement !== this.canvas && typeof this.canvas.requestPointerLock === 'function') {
        void Promise.resolve(this.canvas.requestPointerLock()).catch(() => {
          // Headless / automated browsers may decline pointer lock; keyboard/mouse fallback stays live.
        });
      }
    } catch {
      // Ignore pointer lock rejection in automated tests.
    }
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

  setSensitivity(value: number): void {
    this.mouseSensitivity = Math.max(0.0005, Math.min(0.008, value));
  }

  isPointerLocked(): boolean {
    return this.pointerLocked;
  }

  consumeFrame(): FpsInputSnapshot {
    let forward = 0;
    let right = 0;
    if (this.keys.has('KeyW') || this.keys.has('ArrowUp')) forward += 1;
    if (this.keys.has('KeyS') || this.keys.has('ArrowDown')) forward -= 1;
    if (this.keys.has('KeyD')) right += 1;
    if (this.keys.has('KeyA')) right -= 1;

    forward += -this.touchMoveY;
    right += this.touchMoveX;

    // Keyboard turn fallback for accessibility & automated playtests without PointerLock
    let keyLookX = 0;
    if (this.keys.has('ArrowRight')) keyLookX += 0.032;
    if (this.keys.has('ArrowLeft')) keyLookX -= 0.032;

    const lookDeltaX = this.mouseDeltaX * this.mouseSensitivity + keyLookX;
    const lookDeltaY = this.mouseDeltaY * this.mouseSensitivity;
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
    this.pointerLocked = document.pointerLockElement === this.canvas;
  };

  private readonly onContextMenu = (event: MouseEvent): void => {
    if (event.target === this.canvas) {
      event.preventDefault();
    }
  };

  private readonly onBlur = (): void => {
    this.keys.clear();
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
      this.pauseQueued = true;
    } else if (event.code === 'KeyF') {
      this.fireJustPressed = true;
    }
  };

  private readonly onKeyUp = (event: KeyboardEvent): void => {
    this.keys.delete(event.code);
  };

  private readonly onMouseMove = (event: MouseEvent): void => {
    if (this.pointerLocked || (event.buttons & 1) !== 0 || (event.buttons & 2) !== 0) {
      this.mouseDeltaX += event.movementX;
      this.mouseDeltaY += event.movementY;
    }
  };

  private readonly onMouseDown = (event: MouseEvent): void => {
    if (event.target !== this.canvas && !this.pointerLocked) return;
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
        for (const touch of Array.from(e.changedTouches)) {
          if (touch.identifier !== this.activeLookTouchId) continue;
          this.mouseDeltaX += (touch.clientX - this.lastTouchLookX) * 1.4;
          this.mouseDeltaY += (touch.clientY - this.lastTouchLookY) * 1.4;
          this.lastTouchLookX = touch.clientX;
          this.lastTouchLookY = touch.clientY;
        }
      },
      { passive: true },
    );
    const endLook = () => {
      this.activeLookTouchId = null;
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
