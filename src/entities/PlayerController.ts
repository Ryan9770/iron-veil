import * as THREE from 'three';
import type { EventBus } from '../core/EventBus';
import type { PhysicsWorld } from '../systems/PhysicsWorld';

export interface PlayerInputFrame {
  forward: number;
  right: number;
  lookDeltaX: number;
  lookDeltaY: number;
  sprint: boolean;
  crouch: boolean;
  jumpPressed: boolean;
}

const SPAWN_X = 0;
const SPAWN_Y = 0;
const SPAWN_Z = 18.5;

const WALK_SPEED = 5.4;
const ADS_WALK_SPEED = 3.1;
const SPRINT_SPEED = 7.6;
const TAC_SPRINT_SPEED = 8.8;
const CROUCH_SPEED = 2.9;

const SLIDE_INITIAL_SPEED = 10.2;
const SLIDE_DURATION = 0.65;
const SLIDE_COOLDOWN = 0.45;
const SLIDE_MIN_TRIGGER_SPEED = 5.9;
const SLIDE_ROLL_RAD = (-5 * Math.PI) / 180;

const JUMP_IMPULSE = 6.9;
const GRAVITY = -18.5;
const COYOTE_TIME = 0.095;
const JUMP_BUFFER_TIME = 0.1;

const EYE_HEIGHT_STAND = 1.62;
const EYE_HEIGHT_CROUCH = 1.04;
const EYE_HEIGHT_SLIDE = 0.78;

const GROUND_ACCEL = 54.0;
const GROUND_FRICTION = 14.5;
const AIR_ACCEL = 15.0;
const AIR_DRAG = 1.2;

const REGEN_DELAY_SECONDS = 4.5;
const REGEN_RATE_PER_SECOND = 24.0;
const ARMOR_ABSORB_RATIO = 0.6;

const TAC_SPRINT_MAX_ENERGY = 3.6;
const TAC_SPRINT_RECHARGE_RATE = 1.15;
const TAC_SPRINT_RESUME_THRESHOLD = 0.75;

const PITCH_LIMIT = 1.44;

export class PlayerController {
  readonly position = new THREE.Vector3(SPAWN_X, SPAWN_Y, SPAWN_Z);
  readonly velocity = new THREE.Vector3();

  yaw = 0;
  pitch = 0;

  health = 100;
  maxHealth = 100;
  armor = 100;
  maxArmor = 100;

  stance: 'stand' | 'crouch' | 'slide' | 'air' = 'stand';
  sprinting = false;
  tacSprinting = false;
  grounded = true;

  private readonly camera: THREE.PerspectiveCamera;
  private readonly physics: PhysicsWorld;
  private readonly events: EventBus;

  private currentEyeHeight = EYE_HEIGHT_STAND;
  private currentRoll = 0;
  private landDip = 0;
  private landDipVel = 0;

  private slideTimer = 0;
  private slideCooldown = 0;
  private readonly slideDir = new THREE.Vector3(0, 0, -1);
  private prevCrouchInput = false;

  private coyoteTimer = 0;
  private jumpBufferTimer = 0;
  private airPeakDownSpeed = 0;

  private tacSprintEnergy = TAC_SPRINT_MAX_ENERGY;
  private tacSprintExhausted = false;

  private timeSinceLastDamage = REGEN_DELAY_SECONDS;
  private strideAccum = 0;
  private bobPhase = 0;

  private readonly forwardVec = new THREE.Vector3();
  private readonly rightVec = new THREE.Vector3();
  private readonly wishDir = new THREE.Vector3();
  private readonly desiredDelta = new THREE.Vector3();

  constructor(camera: THREE.PerspectiveCamera, physics: PhysicsWorld, events: EventBus) {
    this.camera = camera;
    this.physics = physics;
    this.events = events;
    this.camera.rotation.order = 'YXZ';
    this.syncCameraTransform(0, 0);
  }

  update(
    delta: number,
    input: PlayerInputFrame,
    recoilOffset: { pitch: number; yaw: number },
    adsActive: boolean,
  ): void {
    const dt = Math.min(Math.max(delta, 0), 0.05);
    if (dt <= 0) {
      this.syncCameraTransform(recoilOffset.pitch, recoilOffset.yaw);
      return;
    }

    // 1. Look orientation (mouse delta or keyboard fallback)
    const safeLookX = Number.isFinite(input.lookDeltaX) ? input.lookDeltaX : 0;
    const safeLookY = Number.isFinite(input.lookDeltaY) ? input.lookDeltaY : 0;
    this.yaw -= safeLookX;
    if (this.yaw > Math.PI || this.yaw < -Math.PI) {
      this.yaw = Math.atan2(Math.sin(this.yaw), Math.cos(this.yaw));
    }
    this.pitch = THREE.MathUtils.clamp(this.pitch - safeLookY, -PITCH_LIMIT, PITCH_LIMIT);

    // 2. CoD health regeneration after 4.5s clear of incoming damage
    this.timeSinceLastDamage += dt;
    if (
      this.health > 0 &&
      this.health < this.maxHealth &&
      this.timeSinceLastDamage >= REGEN_DELAY_SECONDS
    ) {
      this.health = Math.min(this.maxHealth, this.health + REGEN_RATE_PER_SECOND * dt);
    }

    // 3. Derive horizontal basis vectors from yaw (yaw = 0 faces -Z North)
    const sinY = Math.sin(this.yaw);
    const cosY = Math.cos(this.yaw);
    this.forwardVec.set(-sinY, 0, -cosY);
    this.rightVec.set(cosY, 0, -sinY);

    const inForward = THREE.MathUtils.clamp(input.forward, -1, 1);
    const inRight = THREE.MathUtils.clamp(input.right, -1, 1);
    this.wishDir
      .set(0, 0, 0)
      .addScaledVector(this.forwardVec, inForward)
      .addScaledVector(this.rightVec, inRight);
    const wishLen = this.wishDir.length();
    if (wishLen > 1e-4) {
      this.wishDir.divideScalar(Math.max(1, wishLen));
    }

    // 4. Timers & jump buffer / coyote time
    this.slideCooldown = Math.max(0, this.slideCooldown - dt);
    if (this.grounded) {
      this.coyoteTimer = COYOTE_TIME;
    } else {
      this.coyoteTimer = Math.max(0, this.coyoteTimer - dt);
    }

    if (input.jumpPressed) {
      this.jumpBufferTimer = JUMP_BUFFER_TIME;
    } else {
      this.jumpBufferTimer = Math.max(0, this.jumpBufferTimer - dt);
    }

    const horizSpeed = Math.hypot(this.velocity.x, this.velocity.z);
    const crouchJustPressed = input.crouch && !this.prevCrouchInput;
    this.prevCrouchInput = input.crouch;

    // 5. Tactical Knee Slide activation (press crouch while sprinting on ground)
    const canStartSlide =
      this.slideTimer <= 0 &&
      this.slideCooldown <= 0 &&
      this.grounded &&
      !adsActive &&
      (crouchJustPressed || (input.crouch && this.sprinting)) &&
      (this.sprinting || horizSpeed >= SLIDE_MIN_TRIGGER_SPEED) &&
      inForward > 0.25;

    if (canStartSlide) {
      this.slideTimer = SLIDE_DURATION;
      this.slideCooldown = SLIDE_COOLDOWN;
      if (horizSpeed > 0.5) {
        this.slideDir.set(this.velocity.x / horizSpeed, 0, this.velocity.z / horizSpeed);
      } else {
        this.slideDir.copy(this.forwardVec);
      }
      this.velocity.x = this.slideDir.x * SLIDE_INITIAL_SPEED;
      this.velocity.z = this.slideDir.z * SLIDE_INITIAL_SPEED;
      this.sprinting = false;
      this.tacSprinting = false;
      this.stance = 'slide';
      this.events.emit('player:slide', { position: this.position.clone() });
    }

    // 6. Slide-cancel / Jump trigger
    if (this.jumpBufferTimer > 0 && this.coyoteTimer > 0) {
      this.velocity.y = JUMP_IMPULSE;
      this.grounded = false;
      this.coyoteTimer = 0;
      this.jumpBufferTimer = 0;
      if (this.slideTimer > 0) {
        this.slideTimer = 0;
      }
    }

    // 7. Determine stance, sprint state, and horizontal velocity
    if (this.slideTimer > 0) {
      this.slideTimer = Math.max(0, this.slideTimer - dt);
      const t = 1 - this.slideTimer / SLIDE_DURATION; // 0 -> 1
      // Fast burst decaying smoothly down to crouch speed
      const easeDecay = (1 - t) * (1 - t);
      const currentSlideSpeed =
        CROUCH_SPEED + (SLIDE_INITIAL_SPEED - CROUCH_SPEED) * easeDecay;

      // Subtle lateral steering while sliding
      if (Math.abs(inRight) > 0.05) {
        this.slideDir.addScaledVector(this.rightVec, inRight * dt * 0.75).normalize();
      }
      this.velocity.x = this.slideDir.x * currentSlideSpeed;
      this.velocity.z = this.slideDir.z * currentSlideSpeed;
      this.sprinting = false;
      this.tacSprinting = false;
    } else {
      const wantsSprint =
        input.sprint &&
        !input.crouch &&
        !adsActive &&
        inForward > 0.45 &&
        this.grounded;

      this.sprinting = wantsSprint;

      if (wantsSprint) {
        if (!this.tacSprintExhausted && this.tacSprintEnergy > 0.05) {
          this.tacSprinting = true;
          this.tacSprintEnergy = Math.max(0, this.tacSprintEnergy - dt);
          if (this.tacSprintEnergy <= 0.05) {
            this.tacSprintExhausted = true;
            this.tacSprinting = false;
          }
        } else {
          this.tacSprinting = false;
        }
      } else {
        this.tacSprinting = false;
        this.tacSprintEnergy = Math.min(
          TAC_SPRINT_MAX_ENERGY,
          this.tacSprintEnergy + TAC_SPRINT_RECHARGE_RATE * dt,
        );
        if (this.tacSprintExhausted && this.tacSprintEnergy >= TAC_SPRINT_RESUME_THRESHOLD) {
          this.tacSprintExhausted = false;
        }
      }

      let maxSpeed = WALK_SPEED;
      if (input.crouch) {
        maxSpeed = CROUCH_SPEED;
      } else if (adsActive) {
        maxSpeed = ADS_WALK_SPEED;
      } else if (this.tacSprinting) {
        maxSpeed = TAC_SPRINT_SPEED;
      } else if (this.sprinting) {
        maxSpeed = SPRINT_SPEED;
      }

      if (this.grounded) {
        if (wishLen > 1e-3) {
          const targetVx = this.wishDir.x * maxSpeed;
          const targetVz = this.wishDir.z * maxSpeed;
          const blend = 1 - Math.exp(-GROUND_ACCEL * 0.28 * dt);
          this.velocity.x += (targetVx - this.velocity.x) * blend;
          this.velocity.z += (targetVz - this.velocity.z) * blend;
        } else {
          // Crisp CoD strafe stop
          const stopFactor = Math.exp(-GROUND_FRICTION * dt);
          this.velocity.x *= stopFactor;
          this.velocity.z *= stopFactor;
          if (Math.hypot(this.velocity.x, this.velocity.z) < 0.04) {
            this.velocity.x = 0;
            this.velocity.z = 0;
          }
        }
      } else {
        // Controlled air strafing without breaking horizontal momentum
        if (wishLen > 1e-3) {
          const airTargetVx = this.wishDir.x * maxSpeed;
          const airTargetVz = this.wishDir.z * maxSpeed;
          const airBlend = Math.min(1, AIR_ACCEL * dt * 0.35);
          this.velocity.x += (airTargetVx - this.velocity.x) * airBlend;
          this.velocity.z += (airTargetVz - this.velocity.z) * airBlend;
        } else {
          const drag = Math.exp(-AIR_DRAG * dt);
          this.velocity.x *= drag;
          this.velocity.z *= drag;
        }
      }
    }

    // 8. Vertical gravity + slight grounded stickiness for stairs/slopes
    if (this.grounded && this.velocity.y <= 0) {
      this.velocity.y = -2.2;
    } else {
      this.velocity.y += GRAVITY * dt;
      if (this.velocity.y < -30) {
        this.velocity.y = -30;
      }
      if (this.velocity.y < 0) {
        this.airPeakDownSpeed = Math.max(this.airPeakDownSpeed, -this.velocity.y);
      }
    }

    // 9. Swept Rapier KinematicCharacterController movement
    const prevX = this.position.x;
    const prevZ = this.position.z;
    const prevGrounded = this.grounded;

    const crouchingNow = this.slideTimer > 0 || input.crouch;
    this.desiredDelta.set(
      this.velocity.x * dt,
      this.velocity.y * dt,
      this.velocity.z * dt,
    );

    const moved = this.physics.moveCharacter(this.position, this.desiredDelta, crouchingNow);
    this.position.copy(moved.position);
    this.grounded = moved.grounded;

    // 10. Landing feedback & velocity clamp
    if (!prevGrounded && this.grounded) {
      const impactSpeed = this.airPeakDownSpeed;
      this.airPeakDownSpeed = 0;
      if (impactSpeed > 2.4) {
        this.landDipVel -= Math.min(1.6, impactSpeed * 0.14);
        this.events.emit('player:land', { speed: impactSpeed });
      }
      this.velocity.y = 0;
    } else if (this.grounded) {
      this.airPeakDownSpeed = 0;
      if (this.velocity.y < 0) {
        this.velocity.y = 0;
      }
    }

    // 11. Update stance enum cleanly
    if (!this.grounded) {
      this.stance = 'air';
    } else if (this.slideTimer > 0) {
      this.stance = 'slide';
    } else if (input.crouch) {
      this.stance = 'crouch';
    } else {
      this.stance = 'stand';
    }

    // 12. Distance-driven footstep cadence & headbob
    const movedHoriz = Math.hypot(this.position.x - prevX, this.position.z - prevZ);
    if (this.grounded && this.stance !== 'slide' && movedHoriz > 0.0005) {
      this.strideAccum += movedHoriz;
      const strideThreshold =
        this.stance === 'crouch'
          ? 1.55
          : this.tacSprinting
            ? 2.75
            : this.sprinting
              ? 2.5
              : 2.15;

      if (this.strideAccum >= strideThreshold) {
        this.strideAccum -= strideThreshold;
        this.events.emit('player:footstep', {
          position: this.position.clone(),
          surface: this.physics.getLastGroundSurface(),
          sprinting: this.sprinting || this.tacSprinting,
          isPlayer: true,
        });
      }

      const bobFreq = this.tacSprinting ? 12.5 : this.sprinting ? 10.8 : 8.2;
      this.bobPhase += dt * bobFreq * Math.min(1.3, movedHoriz / Math.max(dt * 3.5, 0.001));
    } else {
      this.strideAccum = Math.min(this.strideAccum, 0.5);
    }

    // 13. Smooth eye height, landing spring dip, and tactical slide camera roll
    const targetEye =
      this.stance === 'slide'
        ? EYE_HEIGHT_SLIDE
        : this.stance === 'crouch'
          ? EYE_HEIGHT_CROUCH
          : EYE_HEIGHT_STAND;
    this.currentEyeHeight += (targetEye - this.currentEyeHeight) * (1 - Math.exp(-14 * dt));

    // Damped spring for landing knee dip
    const springK = 140;
    const springDamp = 16;
    this.landDipVel += (-springK * this.landDip - springDamp * this.landDipVel) * dt;
    this.landDip = THREE.MathUtils.clamp(this.landDip + this.landDipVel * dt, -0.18, 0.05);

    const targetRoll =
      this.stance === 'slide'
        ? SLIDE_ROLL_RAD
        : -inRight * (adsActive ? 0.003 : 0.011);
    this.currentRoll += (targetRoll - this.currentRoll) * (1 - Math.exp(-12 * dt));

    // Subtle movement headbob (muted cleanly during ADS)
    const speedRatio = Math.min(1, Math.hypot(this.velocity.x, this.velocity.z) / SPRINT_SPEED);
    const bobAmp =
      this.grounded && this.stance !== 'slide'
        ? (adsActive ? 0.004 : this.tacSprinting ? 0.042 : this.sprinting ? 0.032 : 0.018) *
          speedRatio
        : 0;
    const bobY = Math.sin(this.bobPhase) * bobAmp;

    this.syncCameraTransform(recoilOffset.pitch, recoilOffset.yaw, bobY + this.landDip);
  }

  applyDamage(amount: number, attackerPos: THREE.Vector3): boolean {
    if (amount <= 0 || this.health <= 0) {
      return this.health <= 0;
    }

    const armorAbsorb = Math.min(this.armor, amount * ARMOR_ABSORB_RATIO);
    this.armor = Math.max(0, this.armor - armorAbsorb);
    const hpDamage = Math.max(0, amount - armorAbsorb);
    this.health = Math.max(0, this.health - hpDamage);
    this.timeSinceLastDamage = 0;

    this.events.emit('player:damaged', {
      attackerPos: attackerPos.clone(),
      amount,
    });

    return this.health <= 0;
  }

  addArmor(amount: number): void {
    if (amount <= 0) return;
    this.armor = Math.min(this.maxArmor, this.armor + amount);
  }

  setPose(pos: THREE.Vector3, yaw: number, pitch: number): void {
    this.position.copy(pos);
    this.velocity.set(0, 0, 0);
    this.yaw = yaw;
    this.pitch = THREE.MathUtils.clamp(pitch, -PITCH_LIMIT, PITCH_LIMIT);
    this.slideTimer = 0;
    this.sprinting = false;
    this.tacSprinting = false;
    this.grounded = true;
    this.stance = 'stand';
    this.currentEyeHeight = EYE_HEIGHT_STAND;
    this.currentRoll = 0;
    this.landDip = 0;
    this.landDipVel = 0;

    this.physics.teleportCharacter(this.position, false);
    this.syncCameraTransform(0, 0, 0);
  }

  reset(): void {
    this.position.set(SPAWN_X, SPAWN_Y, SPAWN_Z);
    this.velocity.set(0, 0, 0);
    this.yaw = 0;
    this.pitch = 0;

    this.health = this.maxHealth;
    this.armor = this.maxArmor;

    this.stance = 'stand';
    this.sprinting = false;
    this.tacSprinting = false;
    this.grounded = true;

    this.currentEyeHeight = EYE_HEIGHT_STAND;
    this.currentRoll = 0;
    this.landDip = 0;
    this.landDipVel = 0;

    this.slideTimer = 0;
    this.slideCooldown = 0;
    this.prevCrouchInput = false;

    this.coyoteTimer = 0;
    this.jumpBufferTimer = 0;
    this.airPeakDownSpeed = 0;

    this.tacSprintEnergy = TAC_SPRINT_MAX_ENERGY;
    this.tacSprintExhausted = false;

    this.timeSinceLastDamage = REGEN_DELAY_SECONDS;
    this.strideAccum = 0;
    this.bobPhase = 0;

    this.physics.teleportCharacter(this.position, false);
    this.syncCameraTransform(0, 0, 0);
  }

  getEyePosition(out = new THREE.Vector3()): THREE.Vector3 {
    return out.set(
      this.position.x,
      this.position.y + this.currentEyeHeight + this.landDip,
      this.position.z,
    );
  }

  private syncCameraTransform(recoilPitch: number, recoilYaw: number, verticalOffset = 0): void {
    this.camera.position.set(
      this.position.x,
      this.position.y + this.currentEyeHeight + verticalOffset,
      this.position.z,
    );
    this.camera.rotation.order = 'YXZ';
    this.camera.rotation.y = this.yaw + recoilYaw;
    this.camera.rotation.x = THREE.MathUtils.clamp(
      this.pitch + recoilPitch,
      -PITCH_LIMIT,
      PITCH_LIMIT,
    );
    this.camera.rotation.z = this.currentRoll;
  }
}
