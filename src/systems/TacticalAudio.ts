import type { EventBus } from '../core/EventBus';
import {
  WEAPON_SPECS,
  type BulletFiredEvent,
  type BulletImpactEvent,
  type DamageDirectionEvent,
  type EnemyRole,
  type ExplosionEvent,
  type FootstepEvent,
  type HitmarkerEvent,
  type WeaponId,
} from '../types/contracts';

function makeSoftClipCurve(drive: number, samples = 256): Float32Array<ArrayBuffer> {
  const curve = new Float32Array(new ArrayBuffer(samples * 4));
  const denom = Math.tanh(drive);
  for (let i = 0; i < samples; i += 1) {
    const x = (i / (samples - 1)) * 2 - 1;
    curve[i] = Math.tanh(x * drive) / denom;
  }
  return curve;
}

export class TacticalAudio {
  private readonly rng: () => number;
  private readonly unsubscribers: Array<() => void> = [];

  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private duckGain: GainNode | null = null;
  private concussionFilter: BiquadFilterNode | null = null;
  private sfxBus: GainNode | null = null;
  private reverbBus: ConvolverNode | null = null;
  private ambienceBus: GainNode | null = null;
  private saturatorCurve: Float32Array<ArrayBuffer>;

  // Deterministic pre-baked noise & outdoor courtyard IR buffers
  private whiteNoiseBuf: AudioBuffer | null = null;
  private pinkNoiseBuf: AudioBuffer | null = null;

  // Ambient bed nodes for clean teardown
  private ambientSources: AudioScheduledSourceNode[] = [];
  private activeReloadNodes: AudioScheduledSourceNode[] = [];

  // Gesture unlock listeners
  private readonly gestureUnlockHandler: () => void;
  private gestureListenersBound = false;

  // Dynamic mixer / tactical states
  private unlocked = false;
  private muted = false;
  private duckAmount = 0;
  private concussionLevel = 0;
  private heartbeatStress = 0;
  private heartbeatTimer = 0;
  private distantCombatTimer = 8.0;
  private clock = 0;
  private disposed = false;

  // Voice anti-spam throttle timestamps
  private lastImpactSfxTime = -1;
  private lastEnemyFireSfxTime = -1;
  private lastShellClinkTime = -1;

  constructor(events: EventBus, rng: () => number) {
    this.rng = rng;
    this.saturatorCurve = makeSoftClipCurve(2.4, 256);

    // Subscribe to all combat & foley EventBus channels
    this.unsubscribers.push(
      events.on('weapon:fire', (ev) => this.playWeaponFire(ev)),
      events.on('weapon:impact', (ev) => this.playBulletImpact(ev)),
      events.on('weapon:reload-start', (ev) => this.playReloadFoley(ev.weaponId)),
      events.on('weapon:reload-complete', () => this.playReloadCompleteTick()),
      events.on('weapon:swap', () => this.playWeaponSwap()),
      events.on('weapon:dryfire', () => this.playDryfire()),
      events.on('enemy:fire', (ev) => this.playEnemyFire(ev.role)),
      events.on('hitmarker', (ev) => this.playHitmarker(ev)),
      events.on('grenade:throw', () => this.playGrenadeThrow()),
      events.on('grenade:bounce', (ev) => this.playGrenadeBounce(ev.speed)),
      events.on('explosion', (ev) => this.playExplosion(ev)),
      events.on('prop:destroyed', (ev) => {
        if (ev.kind === 'crate') this.playCrateSmash();
      }),
      events.on('player:footstep', (ev) => this.playFootstep(ev)),
      events.on('player:slide', () => this.playSlide()),
      events.on('player:land', (ev) => this.playLand(ev.speed)),
      events.on('player:damaged', (ev) => this.playPlayerDamaged(ev)),
      events.on('pickup:collected', (ev) => this.playPickup(ev.kind)),
      events.on('phase:changed', () => this.playRadioChirp()),
    );

    // Bind automatic one-shot unlock fallback on user gesture
    this.gestureUnlockHandler = () => {
      this.unlock();
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('pointerdown', this.gestureUnlockHandler, { passive: true });
      window.addEventListener('keydown', this.gestureUnlockHandler, { passive: true });
      this.gestureListenersBound = true;
    }
  }

  // -------------------------------------------------------------------------
  // Public API Contract
  // -------------------------------------------------------------------------

  unlock(): void {
    if (this.disposed) return;

    if (!this.ctx) {
      const AudioCtx =
        typeof window !== 'undefined'
          ? window.AudioContext ||
            (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
          : undefined;
      if (!AudioCtx) return;

      try {
        this.ctx = new AudioCtx();
      } catch {
        return;
      }

      this.buildMasterGraph(this.ctx);
      this.bakeDeterministicBuffers(this.ctx);
      this.startAmbientBed(this.ctx);
      this.applyMasterGainImmediate();
    }

    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {
        // Ignore autoplay rejection until next direct user gesture
      });
    }

    if (this.ctx.state === 'running' && this.gestureListenersBound) {
      this.unbindGestureListeners();
    }
    this.unlocked = true;
  }

  setDuck(value: number): void {
    this.duckAmount = Math.max(0, Math.min(1, value));
    if (!this.ctx || !this.duckGain) return;
    const now = this.ctx.currentTime;
    const targetGain = 1.0 - this.duckAmount * 0.74;
    this.duckGain.gain.cancelScheduledValues(now);
    this.duckGain.gain.setTargetAtTime(Math.max(0.05, targetGain), now, 0.06);
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.applyMasterGainImmediate();
  }

  update(delta: number): void {
    if (this.disposed) return;
    const dt = Math.min(Math.max(delta, 0), 0.1);
    this.clock += dt;

    if (!this.isReady() || !this.ctx) return;

    // 1. Recover concussion low-pass ear-muffle smoothly after explosions
    if (this.concussionLevel > 0.002) {
      this.concussionLevel = Math.max(0, this.concussionLevel - dt * 0.78);
      if (this.concussionFilter) {
        const cutoff = 18500 - this.concussionLevel * 17400;
        this.concussionFilter.frequency.setTargetAtTime(
          Math.max(650, cutoff),
          this.ctx.currentTime,
          0.04,
        );
      }
    }

    // 2. Muted low-HP tactical heartbeat pulse after taking heavy damage
    if (this.heartbeatStress > 0.05) {
      this.heartbeatStress = Math.max(0, this.heartbeatStress - dt * 0.22);
      this.heartbeatTimer -= dt;
      if (this.heartbeatTimer <= 0) {
        const bpm = 76 + this.heartbeatStress * 42;
        this.heartbeatTimer = 60 / bpm;
        this.playHeartbeatDoubleThump(Math.min(0.28, this.heartbeatStress * 0.28));
      }
    }

    // 3. Distant muffled urban combat rumbles for authentic warzone immersion
    this.distantCombatTimer -= dt;
    if (this.distantCombatTimer <= 0) {
      this.distantCombatTimer = 8.5 + this.rng() * 10.5;
      this.playDistantBattleRumble();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unbindGestureListeners();

    for (const unsub of this.unsubscribers) {
      unsub();
    }
    this.unsubscribers.length = 0;

    this.cancelReloadFoley();
    for (const src of this.ambientSources) {
      try {
        src.stop();
      } catch {
        // already stopped
      }
    }
    this.ambientSources.length = 0;

    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
    }
  }

  // -------------------------------------------------------------------------
  // Audio Graph & Deterministic Buffers
  // -------------------------------------------------------------------------

  private buildMasterGraph(ctx: AudioContext): void {
    const masterGain = ctx.createGain();
    masterGain.gain.value = this.muted ? 0 : 0.88;

    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -13;
    compressor.knee.value = 18;
    compressor.ratio.value = 6.5;
    compressor.attack.value = 0.0025;
    compressor.release.value = 0.16;

    const duckGain = ctx.createGain();
    duckGain.gain.value = 1.0 - this.duckAmount * 0.74;

    const concussionFilter = ctx.createBiquadFilter();
    concussionFilter.type = 'lowpass';
    concussionFilter.frequency.value = 18500;
    concussionFilter.Q.value = 0.7;

    const sfxBus = ctx.createGain();
    sfxBus.gain.value = 1.0;

    const ambienceBus = ctx.createGain();
    ambienceBus.gain.value = 0.9;

    // Outdoor concrete compound courtyard slapback reverb bus
    const reverbBus = ctx.createConvolver();
    const reverbSendGain = ctx.createGain();
    reverbSendGain.gain.value = 0.44;
    const reverbTone = ctx.createBiquadFilter();
    reverbTone.type = 'lowpass';
    reverbTone.frequency.value = 2400;

    sfxBus.connect(concussionFilter);
    ambienceBus.connect(concussionFilter);
    reverbBus.connect(reverbTone);
    reverbTone.connect(reverbSendGain);
    reverbSendGain.connect(concussionFilter);

    concussionFilter.connect(duckGain);
    duckGain.connect(compressor);
    compressor.connect(masterGain);
    masterGain.connect(ctx.destination);

    this.masterGain = masterGain;
    this.duckGain = duckGain;
    this.concussionFilter = concussionFilter;
    this.sfxBus = sfxBus;
    this.ambienceBus = ambienceBus;
    this.reverbBus = reverbBus;
  }

  private bakeDeterministicBuffers(ctx: AudioContext): void {
    const sr = ctx.sampleRate;

    // 1. White noise buffer (2.0s)
    const whiteLen = Math.floor(sr * 2.0);
    const whiteBuf = ctx.createBuffer(1, whiteLen, sr);
    const wData = whiteBuf.getChannelData(0);
    for (let i = 0; i < whiteLen; i += 1) {
      wData[i] = this.rng() * 2 - 1;
    }
    this.whiteNoiseBuf = whiteBuf;

    // 2. Pink noise buffer (2.5s, Paul Kellet filter)
    const pinkLen = Math.floor(sr * 2.5);
    const pinkBuf = ctx.createBuffer(1, pinkLen, sr);
    const pData = pinkBuf.getChannelData(0);
    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    let b3 = 0;
    let b4 = 0;
    let b5 = 0;
    let b6 = 0;
    for (let i = 0; i < pinkLen; i += 1) {
      const white = this.rng() * 2 - 1;
      b0 = 0.99886 * b0 + white * 0.0555179;
      b1 = 0.99332 * b1 + white * 0.0750759;
      b2 = 0.969 * b2 + white * 0.153852;
      b3 = 0.8665 * b3 + white * 0.3104856;
      b4 = 0.55 * b4 + white * 0.5329522;
      b5 = -0.7616 * b5 - white * 0.016898;
      pData[i] = Math.max(-1, Math.min(1, (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.12));
      b6 = white * 0.115926;
    }
    this.pinkNoiseBuf = pinkBuf;

    // 3. Stereo outdoor concrete compound courtyard slapback impulse response (0.85s)
    const irLen = Math.floor(sr * 0.85);
    const irBuf = ctx.createBuffer(2, irLen, sr);
    const left = irBuf.getChannelData(0);
    const right = irBuf.getChannelData(1);

    // Distinct early reflections off compound concrete walls & safehouse facade
    const taps: Array<[number, number, number]> = [
      [0.036, 0.72, 0.52],
      [0.074, 0.48, 0.68],
      [0.128, 0.36, 0.28],
      [0.195, 0.22, 0.32],
    ];
    for (const [sec, gL, gR] of taps) {
      const idx = Math.floor(sec * sr);
      for (let k = 0; k < 28 && idx + k < irLen; k += 1) {
        const w = Math.exp(-k * 0.16);
        left[idx + k] += (this.rng() * 2 - 1) * gL * w;
        right[idx + k] += (this.rng() * 2 - 1) * gR * w;
      }
    }

    // Diffused outdoor atmospheric tail
    for (let i = Math.floor(sr * 0.02); i < irLen; i += 1) {
      const t = i / irLen;
      const env = Math.pow(1 - t, 3.1) * 0.32;
      left[i] += (this.rng() * 2 - 1) * env;
      right[i] += (this.rng() * 2 - 1) * env;
    }

    if (this.reverbBus) {
      this.reverbBus.buffer = irBuf;
    }
  }

  private startAmbientBed(ctx: AudioContext): void {
    if (!this.pinkNoiseBuf || !this.ambienceBus) return;

    // Layer 1: Low overcast compound wind bed
    const windLow = ctx.createBufferSource();
    windLow.buffer = this.pinkNoiseBuf;
    windLow.loop = true;

    const windLowFilter = ctx.createBiquadFilter();
    windLowFilter.type = 'bandpass';
    windLowFilter.frequency.value = 240;
    windLowFilter.Q.value = 0.85;

    const windLowGain = ctx.createGain();
    windLowGain.gain.value = 0.055;

    // Slow organic wind gust LFO
    const lfo = ctx.createOscillator();
    lfo.type = 'sine';
    lfo.frequency.value = 0.14;
    const lfoDepth = ctx.createGain();
    lfoDepth.gain.value = 95;
    lfo.connect(lfoDepth);
    lfoDepth.connect(windLowFilter.frequency);

    windLow.connect(windLowFilter);
    windLowFilter.connect(windLowGain);
    windLowGain.connect(this.ambienceBus);

    // Layer 2: Subtle high breeze across steel scaffolding / corrugated fences
    const windAir = ctx.createBufferSource();
    windAir.buffer = this.pinkNoiseBuf;
    windAir.loop = true;
    windAir.playbackRate.value = 0.92;

    const windAirFilter = ctx.createBiquadFilter();
    windAirFilter.type = 'bandpass';
    windAirFilter.frequency.value = 780;
    windAirFilter.Q.value = 2.6;

    const windAirGain = ctx.createGain();
    windAirGain.gain.value = 0.018;

    windAir.connect(windAirFilter);
    windAirFilter.connect(windAirGain);
    windAirGain.connect(this.ambienceBus);

    const now = ctx.currentTime;
    windLow.start(now);
    windAir.start(now, 0.7);
    lfo.start(now);
    this.ambientSources.push(windLow, windAir, lfo);
  }

  private isReady(): boolean {
    return (
      this.unlocked &&
      !this.disposed &&
      this.ctx !== null &&
      this.ctx.state === 'running' &&
      this.sfxBus !== null &&
      this.whiteNoiseBuf !== null &&
      this.pinkNoiseBuf !== null
    );
  }

  private jitter(amount = 0.05): number {
    return 1 + (this.rng() * 2 - 1) * amount;
  }

  private applyMasterGainImmediate(): void {
    if (!this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime;
    this.masterGain.gain.cancelScheduledValues(now);
    this.masterGain.gain.setTargetAtTime(this.muted ? 0.0001 : 0.88, now, 0.018);
  }

  private unbindGestureListeners(): void {
    if (!this.gestureListenersBound || typeof window === 'undefined') return;
    window.removeEventListener('pointerdown', this.gestureUnlockHandler);
    window.removeEventListener('keydown', this.gestureUnlockHandler);
    this.gestureListenersBound = false;
  }

  private cancelReloadFoley(): void {
    for (const node of this.activeReloadNodes) {
      try {
        node.stop();
      } catch {
        // already ended
      }
    }
    this.activeReloadNodes.length = 0;
  }

  // -------------------------------------------------------------------------
  // Weapon Fire Synthesis (M4A1 4-Layer NATO Rifle & M19 Tactical 9mm)
  // -------------------------------------------------------------------------

  private playWeaponFire(ev: BulletFiredEvent): void {
    if (!this.isReady() || !this.ctx || !this.sfxBus) return;
    if (ev.weaponId === 'm4a1') {
      this.playM4A1Shot();
    } else {
      this.playM19Shot();
    }
  }

  private playM4A1Shot(): void {
    if (!this.ctx || !this.sfxBus || !this.whiteNoiseBuf || !this.pinkNoiseBuf) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const pitch = this.jitter(0.05);

    // Layer 1: 65Hz sub-bass chest thump (fast pitch-drop sine through soft saturation)
    const thumpOsc = ctx.createOscillator();
    thumpOsc.type = 'sine';
    thumpOsc.frequency.setValueAtTime(132 * pitch, now);
    thumpOsc.frequency.exponentialRampToValueAtTime(44 * pitch, now + 0.088);

    const thumpDrive = ctx.createWaveShaper();
    thumpDrive.curve = this.saturatorCurve;

    const thumpGain = ctx.createGain();
    thumpGain.gain.setValueAtTime(0.001, now);
    thumpGain.gain.linearRampToValueAtTime(0.48, now + 0.0025);
    thumpGain.gain.exponentialRampToValueAtTime(0.0008, now + 0.11);

    thumpOsc.connect(thumpDrive);
    thumpDrive.connect(thumpGain);
    thumpGain.connect(this.sfxBus);
    thumpOsc.start(now);
    thumpOsc.stop(now + 0.12);

    // Layer 2: Razor-sharp supersonic 1.6kHz muzzle crack
    const crackSrc = ctx.createBufferSource();
    crackSrc.buffer = this.whiteNoiseBuf;
    crackSrc.playbackRate.value = pitch;

    const crackFilter = ctx.createBiquadFilter();
    crackFilter.type = 'bandpass';
    crackFilter.frequency.setValueAtTime(1650 * pitch, now);
    crackFilter.frequency.exponentialRampToValueAtTime(720 * pitch, now + 0.075);
    crackFilter.Q.value = 0.88;

    const crackShaper = ctx.createWaveShaper();
    crackShaper.curve = this.saturatorCurve;

    const crackGain = ctx.createGain();
    crackGain.gain.setValueAtTime(0.001, now);
    crackGain.gain.linearRampToValueAtTime(0.62, now + 0.0015);
    crackGain.gain.exponentialRampToValueAtTime(0.001, now + 0.082);

    crackSrc.connect(crackFilter);
    crackFilter.connect(crackShaper);
    crackShaper.connect(crackGain);
    crackGain.connect(this.sfxBus);
    if (this.reverbBus) {
      const send = ctx.createGain();
      send.gain.value = 0.42;
      crackGain.connect(send);
      send.connect(this.reverbBus);
    }
    crackSrc.start(now, this.rng() * 1.4, 0.11);

    // Layer 3: AR-15 metallic bolt-carrier clack & chamber snap (3.8kHz, delayed 8ms)
    const boltTime = now + 0.008;
    const boltOsc = ctx.createOscillator();
    boltOsc.type = 'triangle';
    boltOsc.frequency.setValueAtTime(3820 * pitch, boltTime);
    boltOsc.frequency.exponentialRampToValueAtTime(1950 * pitch, boltTime + 0.022);

    const boltGain = ctx.createGain();
    boltGain.gain.setValueAtTime(0.0005, boltTime);
    boltGain.gain.linearRampToValueAtTime(0.14, boltTime + 0.002);
    boltGain.gain.exponentialRampToValueAtTime(0.0005, boltTime + 0.028);

    boltOsc.connect(boltGain);
    boltGain.connect(this.sfxBus);
    boltOsc.start(boltTime);
    boltOsc.stop(boltTime + 0.032);

    // Layer 4: Low-passed outdoor slapback tail body
    const tailSrc = ctx.createBufferSource();
    tailSrc.buffer = this.pinkNoiseBuf;
    const tailFilter = ctx.createBiquadFilter();
    tailFilter.type = 'lowpass';
    tailFilter.frequency.setValueAtTime(920 * pitch, now + 0.015);
    tailFilter.frequency.exponentialRampToValueAtTime(240, now + 0.28);

    const tailGain = ctx.createGain();
    tailGain.gain.setValueAtTime(0.0005, now + 0.01);
    tailGain.gain.linearRampToValueAtTime(0.24, now + 0.032);
    tailGain.gain.exponentialRampToValueAtTime(0.0008, now + 0.3);

    tailSrc.connect(tailFilter);
    tailFilter.connect(tailGain);
    tailGain.connect(this.sfxBus);
    tailSrc.start(now + 0.008, this.rng() * 1.6, 0.34);

    // Schedule delicate brass shell casing clink on gravel (~460-600ms later)
    this.scheduleBrassShellClink(now + 0.45 + this.rng() * 0.16);
  }

  private playM19Shot(): void {
    if (!this.ctx || !this.sfxBus || !this.whiteNoiseBuf) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const pitch = this.jitter(0.05);

    // Tight punchy 9mm body thump
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(182 * pitch, now);
    osc.frequency.exponentialRampToValueAtTime(58 * pitch, now + 0.058);

    const oscGain = ctx.createGain();
    oscGain.gain.setValueAtTime(0.001, now);
    oscGain.gain.linearRampToValueAtTime(0.38, now + 0.002);
    oscGain.gain.exponentialRampToValueAtTime(0.0008, now + 0.072);

    osc.connect(oscGain);
    oscGain.connect(this.sfxBus);
    osc.start(now);
    osc.stop(now + 0.08);

    // Snappy high-mid pistol pop (2.2kHz)
    const popSrc = ctx.createBufferSource();
    popSrc.buffer = this.whiteNoiseBuf;
    popSrc.playbackRate.value = pitch;

    const popFilter = ctx.createBiquadFilter();
    popFilter.type = 'bandpass';
    popFilter.frequency.setValueAtTime(2250 * pitch, now);
    popFilter.Q.value = 1.1;

    const popGain = ctx.createGain();
    popGain.gain.setValueAtTime(0.001, now);
    popGain.gain.linearRampToValueAtTime(0.52, now + 0.0012);
    popGain.gain.exponentialRampToValueAtTime(0.0008, now + 0.056);

    popSrc.connect(popFilter);
    popFilter.connect(popGain);
    popGain.connect(this.sfxBus);
    if (this.reverbBus) {
      const send = ctx.createGain();
      send.gain.value = 0.28;
      popGain.connect(send);
      send.connect(this.reverbBus);
    }
    popSrc.start(now, this.rng() * 1.4, 0.075);

    // Crisp metallic slide snap
    const slideOsc = ctx.createOscillator();
    slideOsc.type = 'triangle';
    slideOsc.frequency.setValueAtTime(4550 * pitch, now + 0.006);
    slideOsc.frequency.exponentialRampToValueAtTime(2400 * pitch, now + 0.022);
    const slideGain = ctx.createGain();
    slideGain.gain.setValueAtTime(0.0005, now + 0.006);
    slideGain.gain.linearRampToValueAtTime(0.12, now + 0.008);
    slideGain.gain.exponentialRampToValueAtTime(0.0005, now + 0.024);

    slideOsc.connect(slideGain);
    slideGain.connect(this.sfxBus);
    slideOsc.start(now + 0.006);
    slideOsc.stop(now + 0.028);

    this.scheduleBrassShellClink(now + 0.42 + this.rng() * 0.14);
  }

  private scheduleBrassShellClink(atTime: number): void {
    if (!this.ctx || !this.sfxBus) return;
    if (this.clock - this.lastShellClinkTime < 0.055) return;
    this.lastShellClinkTime = this.clock;

    const ctx = this.ctx;
    const pitch = this.jitter(0.08);
    const freqs = [4950 * pitch, 7180 * pitch];

    for (let i = 0; i < 2; i += 1) {
      const t = atTime + i * (0.045 + this.rng() * 0.035);
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freqs[i], t);

      const g = ctx.createGain();
      const peak = i === 0 ? 0.028 : 0.016;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(peak, t + 0.002);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.055);

      osc.connect(g);
      g.connect(this.sfxBus);
      osc.start(t);
      osc.stop(t + 0.062);
    }
  }

  private playEnemyFire(role: EnemyRole): void {
    if (!this.isReady() || !this.ctx || !this.sfxBus || !this.whiteNoiseBuf) return;
    if (this.clock - this.lastEnemyFireSfxTime < 0.045) return;
    this.lastEnemyFireSfxTime = this.clock;

    const ctx = this.ctx;
    const now = ctx.currentTime;
    const pitch = this.jitter(0.06);

    const freq = role === 'breacher' ? 840 : role === 'marksman' ? 2350 : 1220;
    const decay = role === 'breacher' ? 0.13 : role === 'marksman' ? 0.09 : 0.095;
    const peak = role === 'breacher' ? 0.3 : 0.24;

    const src = ctx.createBufferSource();
    src.buffer = this.whiteNoiseBuf;
    src.playbackRate.value = pitch;

    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(freq * pitch, now);
    bp.Q.value = role === 'marksman' ? 1.3 : 0.9;

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0008, now);
    g.gain.linearRampToValueAtTime(peak, now + 0.003);
    g.gain.exponentialRampToValueAtTime(0.0006, now + decay);

    const panner = ctx.createStereoPanner();
    panner.pan.value = (this.rng() * 2 - 1) * 0.65;

    src.connect(bp);
    bp.connect(g);
    g.connect(panner);
    panner.connect(this.sfxBus);
    if (this.reverbBus) {
      const send = ctx.createGain();
      send.gain.value = 0.48;
      panner.connect(send);
      send.connect(this.reverbBus);
    }

    src.start(now, this.rng() * 1.4, decay + 0.03);
  }

  // -------------------------------------------------------------------------
  // Iconic Call of Duty Crisp Hitmarker & Headshot Dink
  // -------------------------------------------------------------------------

  private playHitmarker(ev: HitmarkerEvent): void {
    if (!this.isReady() || !this.ctx || !this.sfxBus || !this.whiteNoiseBuf) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const pitch = this.jitter(0.035);

    // Core CoD razor-sharp double-tick *tchk* (zero reverb, hyper-crisp dry mix!)
    const tickTimes = [now, now + 0.015];
    const tickFreqs = [3150 * pitch, 4850 * pitch];
    for (let i = 0; i < 2; i += 1) {
      const src = ctx.createBufferSource();
      src.buffer = this.whiteNoiseBuf;

      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(tickFreqs[i], tickTimes[i]);
      bp.Q.value = 2.8;

      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0005, tickTimes[i]);
      g.gain.linearRampToValueAtTime(i === 0 ? 0.36 : 0.28, tickTimes[i] + 0.0012);
      g.gain.exponentialRampToValueAtTime(0.0005, tickTimes[i] + 0.018);

      src.connect(bp);
      bp.connect(g);
      g.connect(this.sfxBus);
      src.start(tickTimes[i], this.rng() * 1.5, 0.025);
    }

    if (ev.kind === 'armor') {
      // Crunchy kevlar/ceramic plate crack
      const plateOsc = ctx.createOscillator();
      plateOsc.type = 'triangle';
      plateOsc.frequency.setValueAtTime(860 * pitch, now);
      plateOsc.frequency.exponentialRampToValueAtTime(420 * pitch, now + 0.048);

      const pg = ctx.createGain();
      pg.gain.setValueAtTime(0.0005, now);
      pg.gain.linearRampToValueAtTime(0.24, now + 0.002);
      pg.gain.exponentialRampToValueAtTime(0.0005, now + 0.055);

      plateOsc.connect(pg);
      pg.connect(this.sfxBus);
      plateOsc.start(now);
      plateOsc.stop(now + 0.06);
    } else if (ev.kind === 'headshot') {
      // Unmistakable high metallic helmet *DINK* (inharmonic resonant bell partials) + confirmation thump
      const partials = [
        [2460 * pitch, 0.24, 0.145],
        [3940 * pitch, 0.16, 0.11],
        [5680 * pitch, 0.09, 0.075],
      ] as const;

      for (const [freq, amp, dur] of partials) {
        const osc = ctx.createOscillator();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now);
        osc.frequency.exponentialRampToValueAtTime(freq * 0.96, now + dur);

        const g = ctx.createGain();
        g.gain.setValueAtTime(0.0005, now);
        g.gain.linearRampToValueAtTime(amp, now + 0.002);
        g.gain.exponentialRampToValueAtTime(0.0004, now + dur);

        osc.connect(g);
        g.connect(this.sfxBus);
        osc.start(now);
        osc.stop(now + dur + 0.01);
      }
      this.playKillConfirmThump(now, 0.34);
    } else if (ev.kind === 'kill') {
      // Rewarding CoD kill confirmation punch thump + crisp ping
      this.playKillConfirmThump(now, 0.32);
    }
  }

  private playKillConfirmThump(now: number, amp: number): void {
    if (!this.ctx || !this.sfxBus) return;
    const osc = this.ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(148, now);
    osc.frequency.exponentialRampToValueAtTime(54, now + 0.09);

    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.0005, now);
    g.gain.linearRampToValueAtTime(amp, now + 0.003);
    g.gain.exponentialRampToValueAtTime(0.0005, now + 0.105);

    osc.connect(g);
    g.connect(this.sfxBus);
    osc.start(now);
    osc.stop(now + 0.115);
  }

  // -------------------------------------------------------------------------
  // Material Bullet Impacts
  // -------------------------------------------------------------------------

  private playBulletImpact(ev: BulletImpactEvent): void {
    if (!this.isReady() || !this.ctx || !this.sfxBus || !this.whiteNoiseBuf) return;
    if (this.clock - this.lastImpactSfxTime < 0.028) return;
    this.lastImpactSfxTime = this.clock;

    const ctx = this.ctx;
    const now = ctx.currentTime;
    const pitch = this.jitter(0.08);

    if (ev.surface === 'metal' || ev.surface === 'armor') {
      // Crisp metallic ricochet ping/zwing
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(2800 * pitch, now);
      osc.frequency.exponentialRampToValueAtTime(1250 * pitch, now + 0.14);

      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0004, now);
      g.gain.linearRampToValueAtTime(0.11, now + 0.002);
      g.gain.exponentialRampToValueAtTime(0.0003, now + 0.15);

      osc.connect(g);
      g.connect(this.sfxBus);
      osc.start(now);
      osc.stop(now + 0.16);
    } else if (ev.surface === 'wood') {
      const osc = ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(420 * pitch, now);
      osc.frequency.exponentialRampToValueAtTime(185 * pitch, now + 0.045);

      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0004, now);
      g.gain.linearRampToValueAtTime(0.12, now + 0.002);
      g.gain.exponentialRampToValueAtTime(0.0004, now + 0.05);

      osc.connect(g);
      g.connect(this.sfxBus);
      osc.start(now);
      osc.stop(now + 0.055);
    } else if (ev.surface === 'glass') {
      for (let i = 0; i < 3; i += 1) {
        const t = now + i * 0.018;
        const osc = ctx.createOscillator();
        osc.type = 'sine';
        osc.frequency.setValueAtTime((4800 + i * 1100) * pitch, t);
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.0003, t);
        g.gain.linearRampToValueAtTime(0.06, t + 0.002);
        g.gain.exponentialRampToValueAtTime(0.0003, t + 0.065);
        osc.connect(g);
        g.connect(this.sfxBus);
        osc.start(t);
        osc.stop(t + 0.072);
      }
    } else if (ev.surface === 'concrete' || ev.surface === 'gravel') {
      const src = ctx.createBufferSource();
      src.buffer = this.whiteNoiseBuf;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(1350 * pitch, now);
      bp.Q.value = 1.4;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0004, now);
      g.gain.linearRampToValueAtTime(0.11, now + 0.002);
      g.gain.exponentialRampToValueAtTime(0.0004, now + 0.052);
      src.connect(bp);
      bp.connect(g);
      g.connect(this.sfxBus);
      src.start(now, this.rng() * 1.4, 0.065);
    }
  }

  // -------------------------------------------------------------------------
  // Tactical Reload Foley, Weapon Swap & Dryfire
  // -------------------------------------------------------------------------

  private playReloadFoley(weaponId: WeaponId): void {
    if (!this.isReady() || !this.ctx || !this.sfxBus || !this.whiteNoiseBuf) return;
    this.cancelReloadFoley();

    const ctx = this.ctx;
    const now = ctx.currentTime;
    const total = WEAPON_SPECS[weaponId].reloadSeconds;
    const pitch = this.jitter(0.04);

    // Beat 1: Mag-release catch click (0.04s)
    this.scheduleMechanicalClick(now + 0.04, 2850 * pitch, 0.14, 0.022, true);

    // Beat 2: Magazine sliding out of receiver well (0.14 * total)
    this.scheduleFilteredNoise(now + total * 0.14, 1150 * pitch, 620 * pitch, 0.11, 0.12, true);

    // Beat 3: Fresh magazine firmly seated clunk + latch click (0.52 * total)
    const seatTime = now + total * 0.52;
    this.scheduleMechanicalThud(seatTime, 290 * pitch, 115 * pitch, 0.22, 0.065, true);
    this.scheduleMechanicalClick(seatTime + 0.022, 2300 * pitch, 0.18, 0.028, true);

    // Beat 4: Bolt-catch slap / slide rack *ch-chk* (0.76 * total)
    const boltTime = now + total * 0.76;
    this.scheduleFilteredNoise(boltTime, 2400 * pitch, 3400 * pitch, 0.045, 0.15, true);
    this.scheduleMechanicalClick(boltTime + 0.055, 3650 * pitch, 0.22, 0.032, true);
    this.scheduleMechanicalThud(boltTime + 0.058, 420 * pitch, 170 * pitch, 0.15, 0.04, true);
  }

  private playReloadCompleteTick(): void {
    this.activeReloadNodes.length = 0;
    if (!this.isReady() || !this.ctx) return;
    this.scheduleMechanicalClick(this.ctx.currentTime, 3300 * this.jitter(0.03), 0.08, 0.018, false);
  }

  private playWeaponSwap(): void {
    this.cancelReloadFoley();
    if (!this.isReady() || !this.ctx) return;
    const now = this.ctx.currentTime;
    const pitch = this.jitter(0.05);
    this.scheduleFilteredNoise(now, 920 * pitch, 1450 * pitch, 0.11, 0.1, false);
    this.scheduleMechanicalClick(now + 0.075, 2250 * pitch, 0.1, 0.025, false);
  }

  private playDryfire(): void {
    if (!this.isReady() || !this.ctx) return;
    const now = this.ctx.currentTime;
    this.scheduleMechanicalClick(now, 2650 * this.jitter(0.04), 0.18, 0.016, false);
    this.scheduleMechanicalThud(now, 720, 280, 0.1, 0.02, false);
  }

  private scheduleMechanicalClick(
    at: number,
    freq: number,
    gainPeak: number,
    dur: number,
    trackReload = false,
  ): void {
    if (!this.ctx || !this.sfxBus) return;
    const osc = this.ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(freq, at);
    osc.frequency.exponentialRampToValueAtTime(freq * 0.55, at + dur);

    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.0004, at);
    g.gain.linearRampToValueAtTime(gainPeak, at + 0.002);
    g.gain.exponentialRampToValueAtTime(0.0004, at + dur);

    osc.connect(g);
    g.connect(this.sfxBus);
    osc.start(at);
    osc.stop(at + dur + 0.006);
    if (trackReload) {
      this.activeReloadNodes.push(osc);
    }
  }

  private scheduleMechanicalThud(
    at: number,
    startFreq: number,
    endFreq: number,
    gainPeak: number,
    dur: number,
    trackReload = false,
  ): void {
    if (!this.ctx || !this.sfxBus) return;
    const osc = this.ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(startFreq, at);
    osc.frequency.exponentialRampToValueAtTime(endFreq, at + dur);

    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.0004, at);
    g.gain.linearRampToValueAtTime(gainPeak, at + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0004, at + dur);

    osc.connect(g);
    g.connect(this.sfxBus);
    osc.start(at);
    osc.stop(at + dur + 0.008);
    if (trackReload) {
      this.activeReloadNodes.push(osc);
    }
  }

  private scheduleFilteredNoise(
    at: number,
    fStart: number,
    fEnd: number,
    dur: number,
    gainPeak: number,
    trackReload: boolean,
  ): void {
    if (!this.ctx || !this.sfxBus || !this.whiteNoiseBuf) return;
    const src = this.ctx.createBufferSource();
    src.buffer = this.whiteNoiseBuf;

    const bp = this.ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(fStart, at);
    bp.frequency.exponentialRampToValueAtTime(Math.max(80, fEnd), at + dur);
    bp.Q.value = 1.6;

    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.0004, at);
    g.gain.linearRampToValueAtTime(gainPeak, at + Math.min(0.012, dur * 0.25));
    g.gain.exponentialRampToValueAtTime(0.0004, at + dur);

    src.connect(bp);
    bp.connect(g);
    g.connect(this.sfxBus);
    src.start(at, this.rng() * 1.4, dur + 0.02);
    if (trackReload) {
      this.activeReloadNodes.push(src);
    }
  }

  // -------------------------------------------------------------------------
  // Grenades, Massive Layered Explosions & Crate Smashes
  // -------------------------------------------------------------------------

  private playGrenadeThrow(): void {
    if (!this.isReady() || !this.ctx || !this.sfxBus) return;
    const now = this.ctx.currentTime;
    const pitch = this.jitter(0.05);

    // Pin ring metallic pull *chink*
    const pinOsc = this.ctx.createOscillator();
    pinOsc.type = 'sine';
    pinOsc.frequency.setValueAtTime(4250 * pitch, now);
    pinOsc.frequency.exponentialRampToValueAtTime(2950 * pitch, now + 0.045);
    const pg = this.ctx.createGain();
    pg.gain.setValueAtTime(0.0004, now);
    pg.gain.linearRampToValueAtTime(0.14, now + 0.003);
    pg.gain.exponentialRampToValueAtTime(0.0004, now + 0.05);
    pinOsc.connect(pg);
    pg.connect(this.sfxBus);
    pinOsc.start(now);
    pinOsc.stop(now + 0.056);

    // Arm throw cloth/air whoosh
    this.scheduleFilteredNoise(now + 0.04, 480 * pitch, 1450 * pitch, 0.15, 0.16, false);
  }

  private playGrenadeBounce(speed: number): void {
    if (!this.isReady() || !this.ctx || !this.sfxBus) return;
    const now = this.ctx.currentTime;
    const pitch = this.jitter(0.08);
    const amp = Math.max(0.04, Math.min(0.24, speed * 0.032));

    const freqs = [840 * pitch, 2040 * pitch];
    for (let i = 0; i < 2; i += 1) {
      const osc = this.ctx.createOscillator();
      osc.type = i === 0 ? 'triangle' : 'sine';
      osc.frequency.setValueAtTime(freqs[i], now);
      osc.frequency.exponentialRampToValueAtTime(freqs[i] * 0.72, now + 0.075);

      const g = ctxGainEnvelope(this.ctx, now, amp * (i === 0 ? 1.0 : 0.65), 0.002, 0.08);
      osc.connect(g);
      g.connect(this.sfxBus);
      osc.start(now);
      osc.stop(now + 0.09);
    }
  }

  private playExplosion(ev: ExplosionEvent): void {
    if (!this.isReady() || !this.ctx || !this.sfxBus || !this.whiteNoiseBuf || !this.pinkNoiseBuf) {
      return;
    }

    const ctx = this.ctx;
    const now = ctx.currentTime;
    const intensity = Math.max(0.75, Math.min(1.5, ev.intensity));
    const pitch = this.jitter(0.06);

    // Layer 1: Deep sub-40Hz concussion boom
    const subOsc = ctx.createOscillator();
    subOsc.type = 'sine';
    subOsc.frequency.setValueAtTime(98 * pitch, now);
    subOsc.frequency.exponentialRampToValueAtTime(24, now + 0.58 * intensity);

    const subDrive = ctx.createWaveShaper();
    subDrive.curve = this.saturatorCurve;

    const subGain = ctx.createGain();
    subGain.gain.setValueAtTime(0.001, now);
    subGain.gain.linearRampToValueAtTime(0.86, now + 0.008);
    subGain.gain.exponentialRampToValueAtTime(0.0008, now + 0.72 * intensity);

    subOsc.connect(subDrive);
    subDrive.connect(subGain);
    subGain.connect(this.sfxBus);
    subOsc.start(now);
    subOsc.stop(now + 0.76 * intensity);

    // Layer 2: Supersonic initial pressure crack
    const crackSrc = ctx.createBufferSource();
    crackSrc.buffer = this.whiteNoiseBuf;
    const crackShaper = ctx.createWaveShaper();
    crackShaper.curve = this.saturatorCurve;
    const crackGain = ctx.createGain();
    crackGain.gain.setValueAtTime(0.001, now);
    crackGain.gain.linearRampToValueAtTime(0.74, now + 0.002);
    crackGain.gain.exponentialRampToValueAtTime(0.0008, now + 0.095);

    crackSrc.connect(crackShaper);
    crackShaper.connect(crackGain);
    crackGain.connect(this.sfxBus);
    crackSrc.start(now, this.rng() * 1.2, 0.12);

    // Layer 3: Roaring sweeping fireball body + stereo courtyard slapback
    const roarSrc = ctx.createBufferSource();
    roarSrc.buffer = this.pinkNoiseBuf;
    roarSrc.playbackRate.value = 0.85 * pitch;

    const roarFilter = ctx.createBiquadFilter();
    roarFilter.type = 'lowpass';
    roarFilter.frequency.setValueAtTime(1450 * pitch, now);
    roarFilter.frequency.exponentialRampToValueAtTime(145, now + 1.55 * intensity);
    roarFilter.Q.value = 1.2;

    const roarGain = ctx.createGain();
    roarGain.gain.setValueAtTime(0.001, now);
    roarGain.gain.linearRampToValueAtTime(0.72, now + 0.02);
    roarGain.gain.exponentialRampToValueAtTime(0.0008, now + 1.65 * intensity);

    roarSrc.connect(roarFilter);
    roarFilter.connect(roarGain);
    roarGain.connect(this.sfxBus);
    if (this.reverbBus) {
      const send = ctx.createGain();
      send.gain.value = 0.72;
      roarGain.connect(send);
      send.connect(this.reverbBus);
    }
    roarSrc.start(now, this.rng() * 0.8, 1.75 * intensity);

    // Layer 4: Rattling shrapnel & concrete debris falling tail
    for (let i = 0; i < 6; i += 1) {
      const t = now + 0.22 + i * 0.11 + this.rng() * 0.08;
      this.scheduleFilteredNoise(t, 1600 + this.rng() * 1800, 750, 0.055, 0.09 * (1 - i * 0.11), false);
    }

    // Layer 5: Brief concussion ear-muffle + subtle fading tinnitus shimmer
    this.concussionLevel = Math.min(0.82, Math.max(this.concussionLevel, 0.55 * intensity));
    if (this.concussionFilter) {
      this.concussionFilter.frequency.setTargetAtTime(1050, now + 0.04, 0.03);
    }

    const ringOsc = ctx.createOscillator();
    ringOsc.type = 'sine';
    ringOsc.frequency.setValueAtTime(5650 * this.jitter(0.02), now + 0.06);
    const ringGain = ctx.createGain();
    ringGain.gain.setValueAtTime(0.0001, now + 0.06);
    ringGain.gain.linearRampToValueAtTime(0.022 * Math.min(1.2, intensity), now + 0.16);
    ringGain.gain.exponentialRampToValueAtTime(0.0001, now + 1.15);
    ringOsc.connect(ringGain);
    if (this.masterGain) {
      // Bypass concussion lowpass so subtle tinnitus reads cleanly
      ringGain.connect(this.masterGain);
    }
    ringOsc.start(now + 0.06);
    ringOsc.stop(now + 1.2);
  }

  private playCrateSmash(): void {
    if (!this.isReady() || !this.ctx) return;
    const now = this.ctx.currentTime;
    const pitch = this.jitter(0.07);
    this.scheduleMechanicalThud(now, 240 * pitch, 78, 0.34, 0.14);
    for (let i = 0; i < 4; i += 1) {
      this.scheduleFilteredNoise(
        now + i * 0.032,
        950 + i * 380,
        420,
        0.065,
        0.18 * (1 - i * 0.16),
        false,
      );
    }
  }

  // -------------------------------------------------------------------------
  // Movement, Damage, Pickups, Military Radio & Distant Ambience
  // -------------------------------------------------------------------------

  private playFootstep(ev: FootstepEvent): void {
    if (!this.isReady() || !this.ctx || !this.sfxBus || !this.whiteNoiseBuf) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const pitch = this.jitter(0.09);
    const vol = (ev.isPlayer ? 1.0 : 0.32) * (ev.sprinting ? 1.25 : 0.82);

    if (ev.surface === 'metal') {
      // Hollow steel scaffolding / container clang
      const osc = ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(340 * pitch, now);
      osc.frequency.exponentialRampToValueAtTime(165 * pitch, now + 0.09);

      const over = ctx.createOscillator();
      over.type = 'sine';
      over.frequency.setValueAtTime(810 * pitch, now);
      over.frequency.exponentialRampToValueAtTime(620 * pitch, now + 0.075);

      const g = ctxGainEnvelope(ctx, now, 0.14 * vol, 0.003, 0.095);
      osc.connect(g);
      over.connect(g);
      g.connect(this.sfxBus);
      osc.start(now);
      over.start(now);
      osc.stop(now + 0.105);
      over.stop(now + 0.09);
    } else if (ev.surface === 'wood') {
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(195 * pitch, now);
      osc.frequency.exponentialRampToValueAtTime(88 * pitch, now + 0.065);
      const g = ctxGainEnvelope(ctx, now, 0.16 * vol, 0.003, 0.07);
      osc.connect(g);
      g.connect(this.sfxBus);
      osc.start(now);
      osc.stop(now + 0.08);
    } else {
      // Tactical boot gravel/concrete crunch + heel weight thud
      const heel = ctx.createOscillator();
      heel.type = 'sine';
      heel.frequency.setValueAtTime(135 * pitch, now);
      heel.frequency.exponentialRampToValueAtTime(52 * pitch, now + 0.05);
      const hg = ctxGainEnvelope(ctx, now, 0.14 * vol, 0.003, 0.058);
      heel.connect(hg);
      hg.connect(this.sfxBus);
      heel.start(now);
      heel.stop(now + 0.065);

      const gritSrc = ctx.createBufferSource();
      gritSrc.buffer = this.whiteNoiseBuf;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(1750 * pitch, now);
      bp.Q.value = 1.25;
      const gg = ctxGainEnvelope(ctx, now, 0.11 * vol, 0.004, 0.065);
      gritSrc.connect(bp);
      bp.connect(gg);
      gg.connect(this.sfxBus);
      gritSrc.start(now, this.rng() * 1.4, 0.075);
    }
  }

  private playSlide(): void {
    if (!this.isReady() || !this.ctx || !this.sfxBus || !this.pinkNoiseBuf) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const pitch = this.jitter(0.06);

    const src = ctx.createBufferSource();
    src.buffer = this.pinkNoiseBuf;

    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(920 * pitch, now);
    bp.frequency.linearRampToValueAtTime(2050 * pitch, now + 0.12);
    bp.frequency.exponentialRampToValueAtTime(580 * pitch, now + 0.46);
    bp.Q.value = 1.1;

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.001, now);
    g.gain.linearRampToValueAtTime(0.24, now + 0.04);
    g.gain.exponentialRampToValueAtTime(0.0008, now + 0.48);

    src.connect(bp);
    bp.connect(g);
    g.connect(this.sfxBus);
    src.start(now, this.rng() * 1.4, 0.52);
  }

  private playLand(speed: number): void {
    if (!this.isReady() || !this.ctx) return;
    const now = this.ctx.currentTime;
    const weight = Math.max(0.35, Math.min(1.4, speed * 0.18));
    this.scheduleMechanicalThud(now, 125, 42, 0.24 * weight, 0.11);
    this.scheduleFilteredNoise(now + 0.01, 1400, 650, 0.08, 0.12 * weight, false);
  }

  private playPlayerDamaged(ev: DamageDirectionEvent): void {
    if (!this.isReady() || !this.ctx || !this.sfxBus) return;
    const now = this.ctx.currentTime;
    const heavy = Math.min(1.3, Math.max(0.5, ev.amount / 22));

    // Visceral ballistic vest/flesh thud
    const osc = this.ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(165, now);
    osc.frequency.exponentialRampToValueAtTime(46, now + 0.12);
    const g = ctxGainEnvelope(this.ctx, now, 0.36 * heavy, 0.003, 0.13);
    osc.connect(g);
    g.connect(this.sfxBus);
    osc.start(now);
    osc.stop(now + 0.14);

    // Cloth/plate impact slap
    this.scheduleFilteredNoise(now, 1050, 420, 0.065, 0.2 * heavy, false);

    // Ramp tactical heartbeat stress when sustaining damage
    this.heartbeatStress = Math.min(1.0, this.heartbeatStress + 0.42 * heavy);
  }

  private playHeartbeatDoubleThump(amp: number): void {
    if (!this.ctx || !this.sfxBus) return;
    const now = this.ctx.currentTime;
    const beats: Array<[number, number, number]> = [
      [0.0, 58, amp],
      [0.18, 49, amp * 0.72],
    ];
    for (const [offset, freq, peak] of beats) {
      const t = now + offset;
      const osc = this.ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, t);
      osc.frequency.exponentialRampToValueAtTime(32, t + 0.12);

      const g = ctxGainEnvelope(this.ctx, t, peak, 0.012, 0.13);
      osc.connect(g);
      g.connect(this.sfxBus);
      osc.start(t);
      osc.stop(t + 0.15);
    }
  }

  private playPickup(kind: 'armor' | 'ammo'): void {
    if (!this.isReady() || !this.ctx) return;
    const now = this.ctx.currentTime;
    if (kind === 'armor') {
      // Velcro rip + solid plate carrier lock
      this.scheduleFilteredNoise(now, 1600, 2900, 0.12, 0.14, false);
      this.scheduleMechanicalThud(now + 0.11, 220, 95, 0.24, 0.07);
      this.scheduleMechanicalClick(now + 0.14, 1900, 0.12, 0.025);
    } else {
      // Magazine pouch brass/steel rattle + snap
      this.scheduleMechanicalClick(now, 2400, 0.14, 0.024);
      this.scheduleMechanicalClick(now + 0.06, 3150, 0.16, 0.028);
      this.scheduleMechanicalThud(now + 0.09, 340, 140, 0.14, 0.05);
    }
  }

  private playRadioChirp(): void {
    if (!this.isReady() || !this.ctx || !this.sfxBus || !this.whiteNoiseBuf) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;

    // VHF opening squelch
    this.scheduleFilteredNoise(now, 2100, 2600, 0.055, 0.12, false);

    // Twin crisp military radio confirmation beeps (1320Hz -> 1760Hz)
    const tones: Array<[number, number]> = [
      [0.06, 1320],
      [0.145, 1760],
    ];
    for (const [offset, freq] of tones) {
      const t = now + offset;
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, t);

      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = freq;
      bp.Q.value = 2.0;

      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0004, t);
      g.gain.linearRampToValueAtTime(0.11, t + 0.005);
      g.gain.setValueAtTime(0.11, t + 0.055);
      g.gain.exponentialRampToValueAtTime(0.0004, t + 0.072);

      osc.connect(bp);
      bp.connect(g);
      g.connect(this.sfxBus);
      osc.start(t);
      osc.stop(t + 0.08);
    }

    // Closing VHF squelch tail
    this.scheduleFilteredNoise(now + 0.23, 2400, 1700, 0.07, 0.1, false);
  }

  private playDistantBattleRumble(): void {
    if (!this.ctx || !this.ambienceBus || !this.pinkNoiseBuf) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;

    const src = ctx.createBufferSource();
    src.buffer = this.pinkNoiseBuf;
    src.playbackRate.value = 0.65 + this.rng() * 0.2;

    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(210 + this.rng() * 90, now);
    lp.frequency.exponentialRampToValueAtTime(75, now + 1.2);

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0004, now);
    g.gain.linearRampToValueAtTime(0.042, now + 0.08);
    g.gain.exponentialRampToValueAtTime(0.0004, now + 1.35);

    const panner = ctx.createStereoPanner();
    panner.pan.value = (this.rng() * 2 - 1) * 0.85;

    src.connect(lp);
    lp.connect(g);
    g.connect(panner);
    panner.connect(this.ambienceBus);
    src.start(now, this.rng() * 0.9, 1.45);
  }
}

function ctxGainEnvelope(
  ctx: AudioContext,
  start: number,
  peak: number,
  attack: number,
  decay: number,
): GainNode {
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0003, start);
  g.gain.linearRampToValueAtTime(Math.max(0.0006, peak), start + attack);
  g.gain.exponentialRampToValueAtTime(0.0003, start + attack + decay);
  return g;
}
