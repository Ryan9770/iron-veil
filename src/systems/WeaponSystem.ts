import * as THREE from 'three';
import type { EventBus } from '../core/EventBus';
import { WeaponViewmodel } from '../entities/WeaponViewmodel';
import {
  WEAPON_SPECS,
  type SurfaceMaterialType,
  type WeaponId,
  type WeaponRuntimeState,
  type WeaponSpec,
} from '../types/contracts';

export interface BulletRayResult {
  point: THREE.Vector3;
  normal: THREE.Vector3;
  distance: number;
  surface: SurfaceMaterialType;
  enemyId?: string;
  hitZone?: 'head' | 'torso' | 'limb';
  destructibleId?: string;
}

export interface WeaponPlayerMotionState {
  moveSpeed: number;
  grounded: boolean;
  crouching: boolean;
  sliding: boolean;
  tacSprinting: boolean;
  lookDeltaX: number;
  lookDeltaY: number;
  reducedMotion: boolean;
}

const MAX_GRENADES = 3;
const INSPECT_DURATION = 2.25;
const SWAP_LOCK_SECONDS = 0.16;
const GRENADE_COOLDOWN_SECONDS = 0.72;
const DRYFIRE_COOLDOWN_SECONDS = 0.26;

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function easeInOutCubic(t: number): number {
  const x = clamp(t, 0, 1);
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

export class WeaponSystem {
  readonly viewmodel: WeaponViewmodel;

  private readonly camera: THREE.PerspectiveCamera;
  private readonly events: EventBus;
  private readonly rng: () => number;

  private activeId: WeaponId = 'm4a1';
  private readonly mag: Record<WeaponId, number> = {
    m4a1: WEAPON_SPECS.m4a1.magSize,
    m19: WEAPON_SPECS.m19.magSize,
  };
  private readonly reserve: Record<WeaponId, number> = {
    m4a1: WEAPON_SPECS.m4a1.maxReserve,
    m19: WEAPON_SPECS.m19.maxReserve,
  };
  private grenades = MAX_GRENADES;

  // Action timers & state flags
  private fireCooldown = 0;
  private swapLockTimer = 0;
  private grenadeCooldown = 0;
  private dryfireCooldown = 0;
  private sprintFireSuppressTimer = 0;
  private autoReloadTimer = -1;

  private reloading = false;
  private reloadElapsed = 0;
  private reloadDuration = WEAPON_SPECS.m4a1.reloadSeconds;

  private adsRequested = false;
  private adsAlpha = 0;
  private tacSprintAlpha = 0;
  private sprintFovAlpha = 0;

  private inspectElapsed = 0;
  private inspectActive = false;

  // Dynamic spread & posture cache
  private spreadBloom = 0;
  private currentSpreadRad = WEAPON_SPECS.m4a1.hipSpreadRad;
  private lastCrouching = false;
  private lastReducedMotion = false;

  // Damped spring camera recoil offset (radians)
  private recoilPitch = 0;
  private recoilPitchVel = 0;
  private recoilYaw = 0;
  private recoilYawVel = 0;
  private fireFovKick = 0;

  // Reusable scratch vectors (avoid GC churn during rapid fire)
  private readonly rayOrigin = new THREE.Vector3();
  private readonly rayForward = new THREE.Vector3();
  private readonly rayRight = new THREE.Vector3();
  private readonly rayUp = new THREE.Vector3();
  private readonly rayDir = new THREE.Vector3();
  private readonly muzzlePos = new THREE.Vector3();
  private readonly ejectPos = new THREE.Vector3();
  private readonly ejectDir = new THREE.Vector3();

  constructor(camera: THREE.PerspectiveCamera, events: EventBus, rng: () => number) {
    this.camera = camera;
    this.events = events;
    this.rng = rng;

    this.viewmodel = new WeaponViewmodel(rng);
    this.camera.add(this.viewmodel.group);
    this.reset();
  }

  getState(): WeaponRuntimeState {
    const reloadProgress =
      this.reloading && this.reloadDuration > 0
        ? clamp(this.reloadElapsed / this.reloadDuration, 0, 1)
        : 0;
    const inspectAlpha = this.inspectActive
      ? Math.sin(clamp(this.inspectElapsed / INSPECT_DURATION, 0, 1) * Math.PI)
      : 0;

    return {
      activeId: this.activeId,
      mag: {
        m4a1: this.mag.m4a1,
        m19: this.mag.m19,
      },
      reserve: {
        m4a1: this.reserve.m4a1,
        m19: this.reserve.m19,
      },
      reloading: this.reloading,
      reloadProgress,
      adsAlpha: this.adsAlpha,
      tacSprintAlpha: this.tacSprintAlpha,
      inspectAlpha,
      spreadRad: this.currentSpreadRad,
      grenades: this.grenades,
      maxGrenades: MAX_GRENADES,
    };
  }

  getActiveSpec(): WeaponSpec {
    return WEAPON_SPECS[this.activeId];
  }

  getCameraRecoilOffset(): { pitch: number; yaw: number } {
    const motionMult = this.lastReducedMotion ? 0.45 : 1.0;
    return {
      pitch: this.recoilPitch * motionMult,
      yaw: this.recoilYaw * motionMult,
    };
  }

  getCurrentFov(baseFov: number, sprinting: boolean): number {
    const spec = this.getActiveSpec();
    const sprintBoost =
      (sprinting ? lerp(2.2, 4.5, this.sprintFovAlpha) : this.sprintFovAlpha * 2.0) +
      this.tacSprintAlpha * 3.2;
    const hipFov = baseFov + sprintBoost;
    const blended = lerp(hipFov, spec.adsFov, easeInOutCubic(this.adsAlpha));
    return blended + this.fireFovKick;
  }

  tryFire(
    isHoldingTrigger: boolean,
    justPressed: boolean,
    hitQuery: (origin: THREE.Vector3, dir: THREE.Vector3) => BulletRayResult | null,
  ): boolean {
    const spec = this.getActiveSpec();

    // Respect fire mode discipline: AUTO fires while held, SEMI requires crisp press
    const wantsFire = spec.fireMode === 'AUTO' ? isHoldingTrigger || justPressed : justPressed;
    if (!wantsFire) return false;

    if (this.swapLockTimer > 0 || this.grenadeCooldown > 0.25) return false;
    if (this.fireCooldown > 0) return false;

    // CoD reload-cancel: pulling trigger with chambered rounds cancels reload immediately
    if (this.reloading) {
      if (justPressed && this.mag[this.activeId] > 0) {
        this.cancelReload();
      } else {
        return false;
      }
    }

    // Empty magazine -> dryfire click & auto-reload when reserve available
    if (this.mag[this.activeId] <= 0) {
      if (justPressed && this.dryfireCooldown <= 0) {
        this.dryfireCooldown = DRYFIRE_COOLDOWN_SECONDS;
        this.events.emit('weapon:dryfire', { weaponId: this.activeId });
        if (this.reserve[this.activeId] > 0) {
          this.tryReload();
        }
      }
      return false;
    }

    // Consume round & schedule fire cadence
    this.mag[this.activeId] -= 1;
    this.fireCooldown = 60 / spec.rpm;
    this.sprintFireSuppressTimer = 0.26;
    this.autoReloadTimer = -1;
    this.inspectActive = false;
    this.inspectElapsed = 0;

    // Ensure camera & viewmodel world matrices are current on this exact frame
    this.camera.updateMatrixWorld(true);
    this.camera.getWorldPosition(this.rayOrigin);
    this.camera.getWorldDirection(this.rayForward).normalize();
    this.rayRight.setFromMatrixColumn(this.camera.matrixWorld, 0).normalize();
    this.rayUp.setFromMatrixColumn(this.camera.matrixWorld, 1).normalize();

    this.viewmodel.getMuzzleWorldPosition(this.muzzlePos);
    this.viewmodel.getEjectionWorldPosition(this.ejectPos);
    this.viewmodel.getEjectionWorldDirection(this.ejectDir);

    const pelletCount = Math.max(1, spec.pelletCount);
    for (let i = 0; i < pelletCount; i += 1) {
      // Deterministic uniform-area cone dispersion using injected rng
      const spread = this.currentSpreadRad;
      const angle = this.rng() * Math.PI * 2;
      const radius = Math.sqrt(this.rng()) * spread;
      const offsetX = Math.cos(angle) * radius;
      const offsetY = Math.sin(angle) * radius;

      this.rayDir
        .copy(this.rayForward)
        .addScaledVector(this.rayRight, offsetX)
        .addScaledVector(this.rayUp, offsetY)
        .normalize();

      this.events.emit('weapon:fire', {
        weaponId: this.activeId,
        origin: this.rayOrigin.clone(),
        direction: this.rayDir.clone(),
        muzzleWorldPos: this.muzzlePos.clone(),
        ejectionWorldPos: this.ejectPos.clone(),
        ejectionDir: this.ejectDir.clone(),
        isPlayer: true,
      });

      const hit = hitQuery(this.rayOrigin.clone(), this.rayDir.clone());
      if (hit) {
        this.events.emit('weapon:impact', {
          point: hit.point.clone(),
          normal: hit.normal.clone(),
          surface: hit.surface,
          isPlayerShot: true,
          isHeadshot: hit.hitZone === 'head',
        });
      }
    }

    // Visual weapon recoil impulse + mechanical bolt/slide cycle
    this.viewmodel.triggerFireRecoil(this.activeId);

    // Camera recoil spring impulse (snappy CoD upward muzzle kick, rewarding crouch & ADS stability)
    const postureMult = this.lastCrouching ? 0.78 : 1.0;
    const adsPitchMult = lerp(1.0, 0.84, this.adsAlpha);
    const adsYawMult = lerp(1.0, 0.68, this.adsAlpha);
    const yawRand = (this.rng() - 0.5) * 2;

    this.recoilPitchVel += spec.recoilPitch * 14.5 * postureMult * adsPitchMult;
    this.recoilYawVel += spec.recoilYaw * 11.8 * yawRand * postureMult * adsYawMult;

    // Dynamic spread bloom & punchy firing FOV micro-kick
    const bloomAdd = this.activeId === 'm4a1' ? 0.0052 : 0.0068;
    const maxBloom = lerp(0.036, 0.0085, this.adsAlpha);
    this.spreadBloom = Math.min(maxBloom, this.spreadBloom + bloomAdd * lerp(1.0, 0.42, this.adsAlpha));
    this.fireFovKick = Math.min(2.8, this.fireFovKick + (this.activeId === 'm4a1' ? 0.92 : 0.68));

    // Brief mechanical beat before automatic reload on empty mag
    if (this.mag[this.activeId] === 0 && this.reserve[this.activeId] > 0) {
      this.autoReloadTimer = 0.24;
    }

    return true;
  }

  tryReload(): boolean {
    if (this.reloading) return false;
    if (this.swapLockTimer > 0) return false;

    const spec = this.getActiveSpec();
    if (this.mag[this.activeId] >= spec.magSize) return false;
    if (this.reserve[this.activeId] <= 0) return false;

    this.reloading = true;
    this.reloadElapsed = 0;
    this.reloadDuration = spec.reloadSeconds;
    this.autoReloadTimer = -1;
    this.inspectActive = false;
    this.inspectElapsed = 0;

    this.viewmodel.triggerReload(this.reloadDuration);
    this.events.emit('weapon:reload-start', { weaponId: this.activeId });
    return true;
  }

  switchWeapon(id: WeaponId): void {
    if (id === this.activeId) return;

    this.cancelReload();
    this.activeId = id;
    this.swapLockTimer = SWAP_LOCK_SECONDS;
    this.fireCooldown = Math.min(this.fireCooldown, 0.08);
    this.spreadBloom = 0;
    this.autoReloadTimer = -1;
    this.inspectActive = false;
    this.inspectElapsed = 0;

    this.viewmodel.setWeapon(id);
    this.viewmodel.triggerSwap();
    this.events.emit('weapon:swap', { weaponId: id });
  }

  cycleWeapon(): void {
    this.switchWeapon(this.activeId === 'm4a1' ? 'm19' : 'm4a1');
  }

  triggerInspect(): void {
    if (this.reloading || this.adsRequested || this.tacSprintAlpha > 0.25 || this.grenadeCooldown > 0) {
      return;
    }
    this.inspectActive = true;
    this.inspectElapsed = 0;
    this.viewmodel.triggerInspect();
  }

  tryThrowGrenade(camera: THREE.PerspectiveCamera): boolean {
    if (this.grenades <= 0 || this.grenadeCooldown > 0) return false;

    this.cancelReload();
    this.inspectActive = false;
    this.inspectElapsed = 0;
    this.grenades -= 1;
    this.grenadeCooldown = GRENADE_COOLDOWN_SECONDS;

    camera.updateMatrixWorld(true);
    const origin = new THREE.Vector3();
    const forward = new THREE.Vector3();
    const right = new THREE.Vector3();
    const up = new THREE.Vector3();

    camera.getWorldPosition(origin);
    camera.getWorldDirection(forward).normalize();
    right.setFromMatrixColumn(camera.matrixWorld, 0).normalize();
    up.setFromMatrixColumn(camera.matrixWorld, 1).normalize();

    origin.addScaledVector(forward, 0.42).addScaledVector(right, -0.14).addScaledVector(up, -0.08);
    const velocity = forward.multiplyScalar(17.5).addScaledVector(up, 4.2);

    this.viewmodel.triggerGrenadeThrow();
    this.events.emit('grenade:throw', { origin, velocity });
    return true;
  }

  addAmmo(amountRatio = 0.5): void {
    const ratio = clamp(amountRatio, 0, 2);
    const ids: WeaponId[] = ['m4a1', 'm19'];
    for (const id of ids) {
      const spec = WEAPON_SPECS[id];
      const add = Math.max(1, Math.ceil(spec.maxReserve * ratio));
      this.reserve[id] = Math.min(spec.maxReserve, this.reserve[id] + add);
    }
  }

  addGrenade(count = 1): void {
    this.grenades = clamp(this.grenades + Math.max(0, Math.floor(count)), 0, MAX_GRENADES);
  }

  setAds(active: boolean): void {
    this.adsRequested = active;
    if (active) {
      this.inspectActive = false;
      this.inspectElapsed = 0;
    }
  }

  /**
   * Immediately snaps weapon & viewmodel cleanly into full ADS (true) or hipfire (false)
   * without waiting for transition timers — guarantees exact dead-center reticle alignment.
   */
  snapAdsState(ads: boolean): void {
    this.adsRequested = ads;
    this.adsAlpha = ads ? 1 : 0;
    this.swapLockTimer = 0;
    this.recoilPitch = 0;
    this.recoilPitchVel = 0;
    this.recoilYaw = 0;
    this.recoilYawVel = 0;
    this.fireFovKick = 0;
    if (ads) {
      this.tacSprintAlpha = 0;
      this.inspectActive = false;
      this.inspectElapsed = 0;
    }
    this.viewmodel.syncViewportAspect(this.camera.aspect);
    this.viewmodel.snapAdsState(ads);
  }

  setBodycamFraming(enabled: boolean): void {
    this.viewmodel.setBodycamFraming(enabled);
  }

  setMobilePortrait(enabled: boolean): void {
    this.viewmodel.setMobilePortrait(enabled);
  }

  /**
   * Deterministically sets active magazine count for mid-burst showcase captures.
   */
  setShowcaseMag(count: number): void {
    const spec = this.getActiveSpec();
    this.mag[this.activeId] = clamp(Math.floor(count), 0, spec.magSize);
  }

  update(
    delta: number,
    elapsed: number,
    playerState: WeaponPlayerMotionState,
    laserDist: number,
  ): void {
    const dt = clamp(delta, 0, 0.05);
    this.lastCrouching = playerState.crouching;
    this.lastReducedMotion = playerState.reducedMotion;

    // 1. Update action cooldowns
    if (this.fireCooldown > 0) this.fireCooldown = Math.max(0, this.fireCooldown - dt);
    if (this.swapLockTimer > 0) this.swapLockTimer = Math.max(0, this.swapLockTimer - dt);
    if (this.grenadeCooldown > 0) this.grenadeCooldown = Math.max(0, this.grenadeCooldown - dt);
    if (this.dryfireCooldown > 0) this.dryfireCooldown = Math.max(0, this.dryfireCooldown - dt);
    if (this.sprintFireSuppressTimer > 0) {
      this.sprintFireSuppressTimer = Math.max(0, this.sprintFireSuppressTimer - dt);
    }

    // Auto-reload beat after firing final round
    if (this.autoReloadTimer > 0) {
      this.autoReloadTimer -= dt;
      if (this.autoReloadTimer <= 0) {
        this.autoReloadTimer = -1;
        if (!this.reloading && this.mag[this.activeId] === 0 && this.reserve[this.activeId] > 0) {
          this.tryReload();
        }
      }
    }

    // 2. CoD Reload Progression & Tac-Sprint Reload Cancel
    if (this.reloading) {
      if (playerState.tacSprinting && this.reloadElapsed > 0.14) {
        this.cancelReload();
      } else {
        this.reloadElapsed += dt;
        if (this.reloadElapsed >= this.reloadDuration) {
          this.completeReload();
        }
      }
    }

    // 3. Snappy CoD ADS (~0.156s full blend) & Tac-Sprint transitions
    const canAds =
      this.adsRequested &&
      !this.reloading &&
      this.swapLockTimer <= 0.08 &&
      this.grenadeCooldown <= 0.15;
    const adsRate = canAds ? 6.4 : 7.8;
    this.adsAlpha = clamp(this.adsAlpha + (canAds ? 1 : -1) * adsRate * dt, 0, 1);

    const wantsTacSprint =
      playerState.tacSprinting &&
      !canAds &&
      !this.reloading &&
      this.sprintFireSuppressTimer <= 0 &&
      this.grenadeCooldown <= 0;
    const tacRate = wantsTacSprint ? 5.6 : 10.5;
    this.tacSprintAlpha = clamp(this.tacSprintAlpha + (wantsTacSprint ? 1 : -1) * tacRate * dt, 0, 1);

    const isMovingFast = playerState.moveSpeed > 5.2 && playerState.grounded;
    this.sprintFovAlpha = lerp(this.sprintFovAlpha, isMovingFast ? 1 : 0, 1 - Math.exp(-8 * dt));

    // 4. Inspect timer
    if (this.inspectActive) {
      if (canAds || wantsTacSprint || this.reloading) {
        this.inspectActive = false;
        this.inspectElapsed = 0;
      } else {
        this.inspectElapsed += dt;
        if (this.inspectElapsed >= INSPECT_DURATION) {
          this.inspectActive = false;
          this.inspectElapsed = 0;
        }
      }
    }

    // 5. Dynamic ballistic spread calculation & bloom recovery
    const spec = this.getActiveSpec();
    this.spreadBloom = Math.max(0, this.spreadBloom - dt * 0.068);
    const baseSpread = lerp(spec.hipSpreadRad, spec.adsSpreadRad, easeInOutCubic(this.adsAlpha));
    const moveRatio = clamp(playerState.moveSpeed / 5.5, 0, 1.3);
    const movePenalty = moveRatio * 0.011 * lerp(1.0, 0.22, this.adsAlpha);
    const airPenalty = playerState.grounded ? 0 : 0.024 * lerp(1.0, 0.5, this.adsAlpha);
    const stanceMult = playerState.crouching ? 0.78 : playerState.sliding ? 1.18 : 1.0;
    this.currentSpreadRad = (baseSpread + movePenalty + airPenalty + this.spreadBloom) * stanceMult;

    // 6. Second-order damped spring camera recoil recovery
    const pitchForce = -this.recoilPitch * 155;
    this.recoilPitchVel += pitchForce * dt;
    this.recoilPitchVel *= Math.exp(-16.0 * dt);
    this.recoilPitch = clamp(this.recoilPitch + this.recoilPitchVel * dt, -0.02, 0.16);

    const yawForce = -this.recoilYaw * 140;
    this.recoilYawVel += yawForce * dt;
    this.recoilYawVel *= Math.exp(-16.0 * dt);
    this.recoilYaw = clamp(this.recoilYaw + this.recoilYawVel * dt, -0.072, 0.072);

    if (Math.abs(this.recoilPitch) < 0.00005 && Math.abs(this.recoilPitchVel) < 0.0005) {
      this.recoilPitch = 0;
      this.recoilPitchVel = 0;
    }
    if (Math.abs(this.recoilYaw) < 0.00005 && Math.abs(this.recoilYawVel) < 0.0005) {
      this.recoilYaw = 0;
      this.recoilYawVel = 0;
    }

    // 7. Firing FOV punch exponential decay
    if (this.fireFovKick > 0.001) {
      this.fireFovKick *= Math.exp(-dt / 0.12);
    } else {
      this.fireFovKick = 0;
    }

    // 8. Drive viewmodel laser & procedural spring animations
    const reloadProgress =
      this.reloading && this.reloadDuration > 0
        ? clamp(this.reloadElapsed / this.reloadDuration, 0, 1)
        : 0;

    this.viewmodel.syncViewportAspect(this.camera.aspect);
    this.viewmodel.setLaserImpactDistance(laserDist);
    this.viewmodel.update(dt, elapsed, {
      adsAlpha: this.adsAlpha,
      tacSprintAlpha: this.tacSprintAlpha,
      moveSpeed: playerState.moveSpeed,
      grounded: playerState.grounded,
      crouching: playerState.crouching,
      sliding: playerState.sliding,
      lookDeltaX: playerState.lookDeltaX,
      lookDeltaY: playerState.lookDeltaY,
      reloading: this.reloading,
      reloadProgress,
      reducedMotion: playerState.reducedMotion,
    });
  }

  reset(): void {
    this.activeId = 'm4a1';
    this.mag.m4a1 = WEAPON_SPECS.m4a1.magSize;
    this.mag.m19 = WEAPON_SPECS.m19.magSize;
    this.reserve.m4a1 = WEAPON_SPECS.m4a1.maxReserve;
    this.reserve.m19 = WEAPON_SPECS.m19.maxReserve;
    this.grenades = MAX_GRENADES;

    this.fireCooldown = 0;
    this.swapLockTimer = 0;
    this.grenadeCooldown = 0;
    this.dryfireCooldown = 0;
    this.sprintFireSuppressTimer = 0;
    this.autoReloadTimer = -1;

    this.reloading = false;
    this.reloadElapsed = 0;
    this.reloadDuration = WEAPON_SPECS.m4a1.reloadSeconds;

    this.adsRequested = false;
    this.adsAlpha = 0;
    this.tacSprintAlpha = 0;
    this.sprintFovAlpha = 0;
    this.inspectActive = false;
    this.inspectElapsed = 0;

    this.spreadBloom = 0;
    this.currentSpreadRad = WEAPON_SPECS.m4a1.hipSpreadRad;
    this.recoilPitch = 0;
    this.recoilPitchVel = 0;
    this.recoilYaw = 0;
    this.recoilYawVel = 0;
    this.fireFovKick = 0;

    this.viewmodel.setWeapon('m4a1');
    this.viewmodel.syncViewportAspect(this.camera.aspect);
    this.viewmodel.snapAdsState(false);
    this.viewmodel.stabilizeVisuals();
  }

  dispose(): void {
    this.camera.remove(this.viewmodel.group);
    this.viewmodel.dispose();
  }

  private cancelReload(): void {
    this.reloading = false;
    this.reloadElapsed = 0;
    this.autoReloadTimer = -1;
  }

  private completeReload(): void {
    const spec = this.getActiveSpec();
    const needed = spec.magSize - this.mag[this.activeId];
    const take = Math.min(needed, this.reserve[this.activeId]);
    this.mag[this.activeId] += take;
    this.reserve[this.activeId] -= take;

    this.reloading = false;
    this.reloadElapsed = 0;
    this.autoReloadTimer = -1;

    this.events.emit('weapon:reload-complete', { weaponId: this.activeId });
  }
}
