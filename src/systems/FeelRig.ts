import * as THREE from 'three';

const TRAUMA_MAX = 1;
const TRAUMA_DECAY = 1.65;
const MAX_OFFSET = 0.085;
const MAX_ROLL = 0.055;
const MAX_PITCH = 0.032;

function pseudoNoise(t: number, seed: number): number {
  const x = Math.sin(t * 12.9898 + seed * 78.233) * 43758.5453;
  return (x - Math.floor(x)) * 2 - 1;
}

export class FeelRig {
  private trauma = 0;
  private time = 0;
  private fovPunch = 0;
  private hitstopRemaining = 0;
  private timeScale = 1;
  private reducedMotion = false;

  setReducedMotion(enabled: boolean): void {
    this.reducedMotion = enabled;
    if (enabled) {
      this.trauma = 0;
      this.fovPunch = 0;
      this.hitstopRemaining = 0;
      this.timeScale = 1;
    }
  }

  addTrauma(amount: number): void {
    if (this.reducedMotion) return;
    this.trauma = Math.min(TRAUMA_MAX, this.trauma + amount);
  }

  punchFov(degrees: number): void {
    if (this.reducedMotion) return;
    this.fovPunch = Math.max(-6, Math.min(9, this.fovPunch + degrees));
  }

  hitstop(durationMs: number, scale = 0.08): void {
    if (this.reducedMotion) return;
    this.hitstopRemaining = Math.max(this.hitstopRemaining, durationMs / 1000);
    this.timeScale = scale;
  }

  rumble(durationMs: number, strong = 0.5, weak = 0.25): void {
    if (this.reducedMotion) return;
    const pads = navigator.getGamepads?.() ?? [];
    for (const pad of pads) {
      const actuator = pad?.vibrationActuator;
      if (!actuator) continue;
      void actuator
        .playEffect('dual-rumble', {
          duration: durationMs,
          strongMagnitude: strong,
          weakMagnitude: weak,
        })
        .catch(() => undefined);
    }
  }

  stepHitstop(realDelta: number): number {
    if (this.hitstopRemaining > 0) {
      this.hitstopRemaining -= realDelta;
      if (this.hitstopRemaining <= 0) {
        this.hitstopRemaining = 0;
        this.timeScale = 1;
      }
    }
    return realDelta * this.timeScale;
  }

  getTimeScale(): number {
    return this.timeScale;
  }

  getFovOffset(): number {
    return this.fovPunch;
  }

  updateCamera(realDelta: number, camera: THREE.PerspectiveCamera): void {
    this.time += realDelta;
    this.trauma = Math.max(0, this.trauma - TRAUMA_DECAY * realDelta);
    this.fovPunch *= Math.exp(-realDelta / 0.16);
    if (Math.abs(this.fovPunch) < 0.01) this.fovPunch = 0;

    if (this.reducedMotion || this.trauma <= 0.0001) return;
    const shake = this.trauma * this.trauma;
    const freq = this.time * 38;
    camera.position.x += MAX_OFFSET * shake * pseudoNoise(freq, 1.3);
    camera.position.y += MAX_OFFSET * shake * pseudoNoise(freq, 2.7);
    camera.rotation.z += MAX_ROLL * shake * pseudoNoise(freq, 4.1);
    camera.rotation.x += MAX_PITCH * shake * pseudoNoise(freq, 6.9);
  }

  reset(): void {
    this.trauma = 0;
    this.fovPunch = 0;
    this.hitstopRemaining = 0;
    this.timeScale = 1;
  }
}
