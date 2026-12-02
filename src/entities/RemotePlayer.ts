import * as THREE from 'three';
import { createSharedOperatorRig, type SharedOperatorRig } from './EnemyUnit';
import { COMPOUND_BOUNDS, type WeaponId } from '../types/contracts';
import type { DuelStance, DuelStatePayload } from '../net/DuelProtocol';

interface BufferedState extends DuelStatePayload {
  recvTime: number;
}

const INTERP_DELAY_MS = 85;
const MAX_BUFFER_SIZE = 16;
const MUZZLE_FLASH_SECONDS = 0.06;

function lerpAngle(a: number, b: number, t: number): number {
  let diff = b - a;
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;
  return a + diff * t;
}

export class RemotePlayer {
  readonly group = new THREE.Group();

  alive = true;
  hp = 100;
  armor = 100;
  weaponId: WeaponId = 'm4a1';
  adsAlpha = 0;
  firingTimer = 0;

  private readonly rig: SharedOperatorRig;
  private readonly buffer: BufferedState[] = [];

  private currentYaw = 0;
  private currentPitch = 0;
  private currentStance: DuelStance = 'stand';
  private crouchAlpha = 0;
  private walkPhase = 0;
  private moveSpeedCurrent = 0;
  private flinchTimer = 0;
  private flinchPitch = 0;
  private flinchRoll = 0;
  private recoilKick = 0;
  private muzzleFlashTimer = 0;

  // Death collapse animation state
  private deathElapsed = 0;
  private deathFallSide = 1;
  private baseElevation = 0;

  constructor() {
    this.group.name = 'remote_duel_rival';
    this.rig = createSharedOperatorRig('rifleman', { remotePlayer: true });
    this.group.add(this.rig.rigRoot);
    this.group.visible = false;
  }

  getHitMeshes(): THREE.Object3D[] {
    return this.alive && this.group.visible ? this.rig.hitMeshes : [];
  }

  getWorldPosition(out = new THREE.Vector3()): THREE.Vector3 {
    return out.copy(this.group.position);
  }

  getHeadWorldPosition(out = new THREE.Vector3()): THREE.Vector3 {
    this.group.updateMatrixWorld(true);
    return this.rig.headCenterAnchor.getWorldPosition(out);
  }

  getMuzzleWorldPosition(out = new THREE.Vector3()): THREE.Vector3 {
    this.group.updateMatrixWorld(true);
    return this.rig.muzzleAnchor.getWorldPosition(out);
  }

  setVisible(visible: boolean): void {
    this.group.visible = visible;
  }

  resetForRound(pos: THREE.Vector3, yaw: number): void {
    this.buffer.length = 0;
    this.alive = true;
    this.hp = 100;
    this.armor = 100;
    this.weaponId = 'm4a1';
    this.adsAlpha = 0;
    this.firingTimer = 0;
    this.muzzleFlashTimer = 0;
    this.rig.muzzleFlashMesh.visible = false;

    this.currentYaw = yaw;
    this.currentPitch = 0;
    this.currentStance = 'stand';
    this.crouchAlpha = 0;
    this.walkPhase = 0;
    this.moveSpeedCurrent = 0;
    this.flinchTimer = 0;
    this.flinchPitch = 0;
    this.flinchRoll = 0;
    this.recoilKick = 0;
    this.deathElapsed = 0;
    this.baseElevation = pos.y;

    this.group.position.copy(pos);
    // PlayerController yaw=0 faces -Z while operator rig local forward is +Z -> +Math.PI
    this.group.rotation.set(0, yaw + Math.PI, 0);
    this.group.visible = true;

    this.rig.rigRoot.position.set(0, 0, 0);
    this.rig.rigRoot.rotation.set(0, 0, 0);
    this.rig.rigRoot.scale.set(1, 1, 1);
    this.applyProceduralPose(0.016, 0, false, false);
    this.group.updateMatrixWorld(true);
  }

  pushState(state: DuelStatePayload): void {
    const now = performance.now();
    const entry: BufferedState = { ...state, recvTime: now };

    if (this.buffer.length === 0) {
      this.group.position.set(state.x, state.y, state.z);
      this.currentYaw = state.yaw;
      this.currentPitch = state.pitch;
      this.group.rotation.y = this.currentYaw + Math.PI;
    }

    // Keep buffer sorted by sequence
    if (this.buffer.length > 0 && state.seq <= this.buffer[this.buffer.length - 1].seq) {
      return;
    }

    this.buffer.push(entry);
    if (this.buffer.length > MAX_BUFFER_SIZE) {
      this.buffer.shift();
    }

    this.weaponId = state.weaponId;
    this.adsAlpha = state.adsAlpha;
    this.hp = state.hp;
    this.armor = state.armor;
    this.currentStance = state.stance;

    if (this.alive && !state.alive) {
      this.triggerDeath();
    } else if (!this.alive && state.alive) {
      this.resetForRound(new THREE.Vector3(state.x, state.y, state.z), state.yaw);
    }
  }

  triggerFireFlash(): void {
    if (!this.alive) return;
    this.muzzleFlashTimer = MUZZLE_FLASH_SECONDS;
    this.firingTimer = 1.6;
    this.rig.muzzleFlashMesh.visible = true;
    this.rig.muzzleFlashMesh.rotation.z = Math.random() * Math.PI * 2;
    this.recoilKick = 1.0;
  }

  triggerHitFlinch(headshot: boolean): void {
    if (!this.alive) return;
    this.flinchTimer = headshot ? 0.28 : 0.2;
    this.flinchPitch = headshot ? -0.42 : -0.24;
    this.flinchRoll = (Math.random() > 0.5 ? 1 : -1) * (headshot ? 0.24 : 0.14);
  }

  triggerDeath(): void {
    if (!this.alive) return;
    this.alive = false;
    this.firingTimer = 0;
    this.muzzleFlashTimer = 0;
    this.rig.muzzleFlashMesh.visible = false;
    this.deathElapsed = 0;
    this.deathFallSide = Math.random() > 0.5 ? 1 : -1;
    this.baseElevation = this.group.position.y;
  }

  update(delta: number, elapsed: number, reducedMotion: boolean): void {
    if (!this.group.visible) return;
    const dt = Math.min(Math.max(delta, 0), 0.05);

    this.firingTimer = Math.max(0, this.firingTimer - dt);
    if (this.muzzleFlashTimer > 0) {
      this.muzzleFlashTimer = Math.max(0, this.muzzleFlashTimer - dt);
      this.rig.muzzleFlashMesh.visible = this.muzzleFlashTimer > 0 && this.alive;
    } else if (this.rig.muzzleFlashMesh.visible) {
      this.rig.muzzleFlashMesh.visible = false;
    }

    if (!this.alive) {
      this.updateDeathCollapse(dt);
      return;
    }

    this.recoilKick = Math.max(0, this.recoilKick - dt * 6.5);
    this.flinchTimer = Math.max(0, this.flinchTimer - dt);

    const prevX = this.group.position.x;
    const prevZ = this.group.position.z;

    if (this.buffer.length >= 2) {
      const renderTime = performance.now() - INTERP_DELAY_MS;
      while (this.buffer.length > 2 && this.buffer[1].recvTime <= renderTime) {
        this.buffer.shift();
      }

      const a = this.buffer[0];
      const b = this.buffer[1];
      if (b && renderTime <= b.recvTime) {
        const span = Math.max(1, b.recvTime - a.recvTime);
        const alpha = THREE.MathUtils.clamp((renderTime - a.recvTime) / span, 0, 1);
        this.group.position.set(
          THREE.MathUtils.lerp(a.x, b.x, alpha),
          THREE.MathUtils.lerp(a.y, b.y, alpha),
          THREE.MathUtils.lerp(a.z, b.z, alpha),
        );
        this.currentYaw = lerpAngle(a.yaw, b.yaw, alpha);
        this.currentPitch = THREE.MathUtils.lerp(a.pitch, b.pitch, alpha);
        this.currentStance = alpha > 0.5 ? b.stance : a.stance;
      } else {
        const latest = this.buffer[this.buffer.length - 1];
        const blend = 1 - Math.exp(-18 * dt);
        this.group.position.x = THREE.MathUtils.lerp(this.group.position.x, latest.x, blend);
        this.group.position.y = THREE.MathUtils.lerp(this.group.position.y, latest.y, blend);
        this.group.position.z = THREE.MathUtils.lerp(this.group.position.z, latest.z, blend);
        this.currentYaw = lerpAngle(this.currentYaw, latest.yaw, blend);
        this.currentPitch = THREE.MathUtils.lerp(this.currentPitch, latest.pitch, blend);
        this.currentStance = latest.stance;
      }
    } else if (this.buffer.length === 1) {
      const only = this.buffer[0];
      const blend = 1 - Math.exp(-16 * dt);
      this.group.position.x = THREE.MathUtils.lerp(this.group.position.x, only.x, blend);
      this.group.position.y = THREE.MathUtils.lerp(this.group.position.y, only.y, blend);
      this.group.position.z = THREE.MathUtils.lerp(this.group.position.z, only.z, blend);
      this.currentYaw = lerpAngle(this.currentYaw, only.yaw, blend);
      this.currentPitch = THREE.MathUtils.lerp(this.currentPitch, only.pitch, blend);
      this.currentStance = only.stance;
    }

    this.group.position.x = THREE.MathUtils.clamp(
      this.group.position.x,
      COMPOUND_BOUNDS.minX + 0.6,
      COMPOUND_BOUNDS.maxX - 0.6,
    );
    this.group.position.z = THREE.MathUtils.clamp(
      this.group.position.z,
      COMPOUND_BOUNDS.minZ + 0.6,
      COMPOUND_BOUNDS.maxZ - 0.6,
    );

    // CRITICAL FACING CONVERSION: rig local forward is +Z; PlayerController yaw=0 faces -Z
    this.group.rotation.y = this.currentYaw + Math.PI;

    const distMoved = Math.hypot(this.group.position.x - prevX, this.group.position.z - prevZ);
    const instSpeed = dt > 1e-4 ? distMoved / dt : 0;
    this.moveSpeedCurrent += (instSpeed - this.moveSpeedCurrent) * (1 - Math.exp(-14 * dt));
    const moving = this.moveSpeedCurrent > 0.35;

    const targetCrouch =
      this.currentStance === 'slide' ? 0.92 : this.currentStance === 'crouch' ? 0.78 : 0;
    this.crouchAlpha += (targetCrouch - this.crouchAlpha) * (1 - Math.exp(-14 * dt));

    this.applyProceduralPose(dt, elapsed, moving, reducedMotion);
  }

  dispose(): void {
    // Never dispose shared static geometries/materials from EnemyUnit cache.
    this.buffer.length = 0;
    this.group.clear();
  }

  private applyProceduralPose(
    dt: number,
    elapsed: number,
    moving: boolean,
    reducedMotion: boolean,
  ): void {
    const motionScale = reducedMotion ? 0.35 : 1.0;

    if (moving) {
      this.walkPhase += dt * (4.6 + Math.min(8.5, this.moveSpeedCurrent) * 1.45);
    } else {
      this.walkPhase += dt * 0.5;
    }

    const strideAmp = moving
      ? Math.min(1, this.moveSpeedCurrent / 5.4) * 0.44 * motionScale
      : 0;
    const legSwing = Math.sin(this.walkPhase) * strideAmp;
    const bounce = moving ? Math.abs(Math.cos(this.walkPhase)) * 0.026 * motionScale : 0;

    const crouch = this.crouchAlpha;
    const crouchDrop = crouch * 0.346;
    this.rig.pelvisGroup.position.set(0, 0.885 - crouchDrop + bounce, crouch * 0.05);
    this.rig.pelvisGroup.rotation.set(0.03 + crouch * 0.1, 0, 0);

    const stanceSpread = 0.036 + crouch * 0.072;
    this.rig.leftLegPivot.position.set(0.11 + stanceSpread, -0.02 + crouch * 0.112, 0.05 + crouch * 0.12);
    this.rig.leftLegPivot.rotation.set(legSwing - 0.12 - crouch * 0.5, 0.12 + crouch * 0.08, 0.1 + crouch * 0.18);

    this.rig.rightLegPivot.position.set(-0.11 - stanceSpread, -0.02 + crouch * 0.172, -0.04 - crouch * 0.11);
    this.rig.rightLegPivot.rotation.set(-legSwing + 0.12 + crouch * 0.54, -0.18 - crouch * 0.09, -0.11 - crouch * 0.18);

    const breath = Math.sin(elapsed * 2.4 + this.walkPhase * 0.2) * 0.012 * motionScale;
    const flinchK = this.flinchTimer > 0 ? this.flinchTimer / 0.24 : 0;
    const bladedYaw = -0.24 - crouch * 0.08 + (moving ? Math.sin(this.walkPhase) * 0.05 * motionScale : 0);

    this.rig.torsoPivot.rotation.x = 0.09 + crouch * 0.21 + breath + this.flinchPitch * flinchK;
    this.rig.torsoPivot.rotation.z = this.flinchRoll * flinchK;
    this.rig.torsoPivot.rotation.y = bladedYaw;

    const pitchClamped = THREE.MathUtils.clamp(this.currentPitch, -0.75, 0.75);
    const combinedBodyPitch = this.rig.pelvisGroup.rotation.x + this.rig.torsoPivot.rotation.x;

    this.rig.headPivot.position.set(-0.014, 0.496, 0.028);
    this.rig.headPivot.rotation.x = -pitchClamped * 0.84 - combinedBodyPitch * 0.88;
    this.rig.headPivot.rotation.y = -bladedYaw * 0.94;
    this.rig.headPivot.rotation.z = -0.09;

    const armBob = moving ? Math.sin(this.walkPhase * 2) * 0.02 * motionScale : 0;
    this.rig.weaponArmPivot.position.set(0, 0.405, 0.05 + crouch * 0.035 - this.recoilKick * 0.04);
    this.rig.weaponArmPivot.rotation.x =
      -pitchClamped - combinedBodyPitch - this.recoilKick * 0.12 + armBob;
    this.rig.weaponArmPivot.rotation.y = -bladedYaw * 0.92;
    this.rig.weaponArmPivot.rotation.z = 0.04;
  }

  private updateDeathCollapse(dt: number): void {
    this.deathElapsed += dt;
    const t = Math.min(1, this.deathElapsed / 0.62);
    const ease = 1 - Math.pow(1 - t, 3);

    this.group.position.y = this.baseElevation;
    this.rig.rigRoot.position.y = 0.14 * ease;
    this.rig.rigRoot.rotation.x = -Math.PI * 0.48 * ease;
    this.rig.rigRoot.rotation.z = this.deathFallSide * 0.3 * ease;

    this.rig.pelvisGroup.position.set(0, 0.9 * (1 - ease * 0.14), 0);
    this.rig.pelvisGroup.rotation.set(0, 0, 0);
    this.rig.torsoPivot.rotation.set(0, 0, 0);
    this.rig.leftLegPivot.position.set(0.11, -0.02, 0);
    this.rig.rightLegPivot.position.set(-0.11, -0.02, 0);
    this.rig.leftLegPivot.rotation.set(0.32 * ease, 0, 0.06 * ease);
    this.rig.rightLegPivot.rotation.set(-0.22 * ease, 0, -0.06 * ease);
    this.rig.weaponArmPivot.position.set(0, 0.4, 0.04);
    this.rig.weaponArmPivot.rotation.set(-0.82 * ease, 0, this.deathFallSide * 0.4 * ease);
    this.rig.headPivot.position.set(0, 0.5, 0.01);
    this.rig.headPivot.rotation.set(-0.35 * ease, 0, 0);
  }
}
