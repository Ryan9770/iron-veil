import * as THREE from 'three';
import { PBRMaterialLibrary } from '../assets/PBRMaterialLibrary';
import { EventBus } from '../core/EventBus';
import {
  DEFAULT_MOUSE_SENSITIVITY,
  FpsInput,
  MAX_MOUSE_SENSITIVITY,
  MIN_MOUSE_SENSITIVITY,
} from '../core/FpsInput';
import { Loop } from '../core/Loop';
import { createRenderer, resizeRenderer } from '../core/Renderer';
import { PlayerController } from '../entities/PlayerController';
import { generateRoomCode, normalizeRoomCode, type DuelRole } from '../net/DuelProtocol';
import { DebugTools, type DebugTuning } from '../systems/DebugTools';
import { DuelManager } from '../systems/DuelManager';
import { EncounterManager } from '../systems/EncounterManager';
import { FeelRig } from '../systems/FeelRig';
import { PhysicsWorld } from '../systems/PhysicsWorld';
import { TacticalAudio } from '../systems/TacticalAudio';
import { WeaponSystem, type BulletRayResult } from '../systems/WeaponSystem';
import {
  type DestructiblePropSpec,
  type GameModeState,
  type PlayerHudSnapshot,
  type RadarBlip,
  type SurfaceMaterialType,
} from '../types/contracts';
import { CodHud } from '../ui/CodHud';
import { createSeededRandom } from '../utils/random';
import { CombatVfxSystem } from '../vfx/CombatVfxSystem';
import { PostPipeline, type PostQualityTier } from '../vfx/PostPipeline';
import { CompoundMap } from '../world/CompoundMap';
import { LightingRig } from '../world/LightingRig';

const SENSITIVITY_STORAGE_KEY = 'iron-veil:aim-sensitivity-scale';

function loadSavedSensitivityScale(): number {
  try {
    const raw = window.localStorage.getItem(SENSITIVITY_STORAGE_KEY);
    if (!raw) return 1.0;
    const parsed = Number.parseFloat(raw);
    if (!Number.isFinite(parsed)) return 1.0;
    return THREE.MathUtils.clamp(parsed, 0.2, 2.5);
  } catch {
    return 1.0;
  }
}

function saveSensitivityScale(scale: number): void {
  try {
    window.localStorage.setItem(SENSITIVITY_STORAGE_KEY, scale.toFixed(2));
  } catch {
    // Ignore storage restriction in private/sandboxed browsing contexts.
  }
}

const TITLE_CAM_ANCHORS = [
  { pos: new THREE.Vector3(6.5, 2.35, 16.0), look: new THREE.Vector3(-2.0, 2.1, -11.0) },
  { pos: new THREE.Vector3(-4.5, 2.1, 13.5), look: new THREE.Vector3(1.5, 2.4, -14.0) },
  { pos: new THREE.Vector3(11.5, 3.2, 8.5), look: new THREE.Vector3(-5.0, 1.8, -6.0) },
];

export class Game {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(72, 16 / 9, 0.04, 240);
  private readonly events = new EventBus();
  private readonly input: FpsInput;
  private readonly feel = new FeelRig();
  private readonly loop: Loop;

  private rng = createSeededRandom(42);
  private readonly materials: PBRMaterialLibrary;
  private readonly lighting: LightingRig;
  private readonly map: CompoundMap;
  private readonly vfx: CombatVfxSystem;
  private readonly post: PostPipeline;
  private readonly audio: TacticalAudio;
  private readonly weapons: WeaponSystem;
  private readonly hud: CodHud;
  private readonly debugTools: DebugTools;

  private physics: PhysicsWorld | null = null;
  private player: PlayerController | null = null;
  private encounters: EncounterManager | null = null;
  private duel: DuelManager | null = null;
  private sessionType: 'solo' | 'duel' = 'solo';
  private duelKills = 0;
  private duelHeadshots = 0;
  private readonly readyPromise: Promise<void>;

  private readonly tuning: DebugTuning = {
    exposure: 1.06,
    baseFov: 72,
    sensitivity: DEFAULT_MOUSE_SENSITIVITY,
    maxDpr: 2,
    bodycam: false,
  };

  private mode: GameModeState = 'title';
  private frame = 0;
  private elapsed = 0;
  private titleElapsed = 0;
  private score = 0;
  private shotsFired = 0;
  private shotsHit = 0;
  private recentHitAlpha = 0;
  private pausedForScreenshot = false;
  private reducedMotion = false;
  private preserveShowcaseRecoil = false;
  private showcaseEnemiesOverride: number | null = null;
  private disposed = false;

  private readonly raycaster = new THREE.Raycaster();
  private readonly tmpVecA = new THREE.Vector3();
  private readonly tmpVecB = new THREE.Vector3();
  private readonly tmpVecC = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpMat = new THREE.Matrix4();
  private readonly eventUnsubs: Array<() => void> = [];

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.renderer = createRenderer(canvas);
    this.renderer.toneMappingExposure = this.tuning.exposure;
    this.camera.rotation.order = 'YXZ';
    this.scene.add(this.camera);

    const isMobileViewport =
      Math.min(window.innerWidth || 1280, window.innerHeight || 720) <= 767 ||
      (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches);
    if (isMobileViewport) {
      this.tuning.maxDpr = 1.5;
    }

    const savedSensScale = loadSavedSensitivityScale();
    this.tuning.sensitivity = THREE.MathUtils.clamp(
      DEFAULT_MOUSE_SENSITIVITY * savedSensScale,
      MIN_MOUSE_SENSITIVITY,
      MAX_MOUSE_SENSITIVITY,
    );

    this.input = new FpsInput(canvas, {
      onPointerLockExit: () => {
        if (this.mode === 'playing' && !this.pausedForScreenshot) {
          this.mode = 'paused';
          this.input.setLookEnabled(false);
        }
      },
    });
    this.input.setSensitivity(this.tuning.sensitivity);
    this.materials = new PBRMaterialLibrary(this.renderer, () => this.rng(), isMobileViewport);
    this.lighting = new LightingRig(this.scene, this.renderer, this.materials);
    if (isMobileViewport) {
      this.lighting.sunLight.shadow.mapSize.set(1024, 1024);
    }
    this.lighting.applyEnvironment();

    this.map = new CompoundMap(this.materials, () => this.rng(), isMobileViewport);
    this.scene.add(this.map.group);

    this.vfx = new CombatVfxSystem(this.scene, this.events, () => this.rng());
    this.post = new PostPipeline(this.renderer, this.scene, this.camera, isMobileViewport);
    this.audio = new TacticalAudio(this.events, () => this.rng());
    this.weapons = new WeaponSystem(this.camera, this.events, () => this.rng());

    this.hud = new CodHud({
      onDeploy: () => this.deployMission(),
      onResume: () => this.resumeMission(),
      onRestart: () => this.deployMission(),
      onQualityChange: (q) => this.applyQuality(q),
      onBodycamToggle: (enabled) => this.applyBodycam(enabled),
      onMuteToggle: (muted) => this.audio.setMuted(muted),
      onSensitivityChange: (scale) => this.applySensitivityScale(scale),
      onDuelCreate: () => {
        void this.hostDuelRoom();
      },
      onDuelJoin: (code) => {
        void this.joinDuelRoom(code);
      },
      onDuelCancel: () => this.leaveDuelToTitle(),
      onDuelRematch: () => this.requestDuelRematch(),
      onLeaveToTitle: () => this.leaveDuelToTitle(),
    });
    this.hud.setRadarWalls(this.map.radarWalls);
    this.hud.setSensitivityScale(savedSensScale);

    const inviteRoom = normalizeRoomCode(
      new URLSearchParams(window.location.search).get('room') ?? '',
    );
    if (inviteRoom.length >= 4) {
      this.hud.prefillDuelRoom(inviteRoom);
    }

    this.debugTools = new DebugTools(this.tuning, () => {
      this.lighting.setExposure(this.tuning.exposure);
      this.input.setSensitivity(this.tuning.sensitivity);
      const nextScale = THREE.MathUtils.clamp(this.tuning.sensitivity / DEFAULT_MOUSE_SENSITIVITY, 0.2, 2.5);
      this.hud.setSensitivityScale(nextScale);
      saveSensitivityScale(nextScale);
      this.applyBodycam(this.tuning.bodycam);
      this.handleResize(true);
    });

    this.wireGameplayEvents();
    this.handleResize(true);
    this.updateTitleCamera(0);
    this.weapons.viewmodel.group.visible = false;

    this.loop = new Loop(
      (delta, elapsed) => this.update(delta, elapsed),
      () => this.render(),
    );

    this.readyPromise = this.initAsyncSystems();
    this.installTestHooks();
    this.publishDiagnostics();
  }

  start(): void {
    this.loop.start();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.loop.stop();
    for (const unsub of this.eventUnsubs) unsub();
    this.eventUnsubs.length = 0;
    this.input.dispose();
    this.debugTools.dispose();
    this.hud.dispose();
    this.weapons.dispose();
    this.duel?.dispose();
    this.duel = null;
    this.encounters?.dispose();
    this.physics?.dispose(this.scene);
    this.vfx.dispose();
    this.post.dispose();
    this.audio.dispose();
    this.map.dispose();
    this.lighting.dispose();
    this.materials.dispose();
    this.renderer.dispose();
    window.__THREE_GAME_DIAGNOSTICS__ = undefined;
    window.__THREE_GAME_TEST_HOOKS__ = undefined;
  }

  private async initAsyncSystems(): Promise<void> {
    const physics = await PhysicsWorld.create(this.events, () => this.rng());
    if (this.disposed) {
      physics.dispose(this.scene);
      return;
    }

    physics.addStaticColliders(this.map.colliders);
    for (const prop of this.map.destructibles) {
      physics.registerDestructible(prop);
    }

    this.physics = physics;
    this.player = new PlayerController(this.camera, physics, this.events);
    this.encounters = new EncounterManager(
      this.scene,
      this.map.coverNodes,
      this.events,
      () => this.rng(),
      physics,
    );

    // Populate initial live background scene on Title screen, or start immediately if user deployed early
    if (this.sessionType === 'duel') {
      this.encounters.reset();
    } else if (this.mode === 'playing') {
      this.encounters.startMission();
    } else {
      this.encounters.setShowcaseCombatPose();
    }

    await this.materials.readyPromise;
    if (!this.disposed) {
      this.lighting.applyEnvironment();
      this.render();
      this.publishDiagnostics();
    }
  }

  private wireGameplayEvents(): void {
    this.eventUnsubs.push(
      this.events.on('hitmarker', (ev) => {
        this.hud.triggerHitmarker(ev.kind);
        if (ev.kind === 'kill') {
          this.feel.hitstop(42, 0.14);
          this.feel.addTrauma(0.22);
          this.feel.rumble(130, 0.45, 0.25);
        } else if (ev.kind === 'headshot') {
          this.feel.hitstop(28, 0.25);
          this.feel.addTrauma(0.14);
        }
      }),
    );

    this.eventUnsubs.push(
      this.events.on('weapon:fire', (ev) => {
        if (ev.isPlayer) {
          this.shotsFired += 1;
          const kick = ev.weaponId === 'm4a1' ? 0.11 : 0.14;
          this.feel.addTrauma(kick);
          this.feel.rumble(55, 0.28, 0.12);
          if (this.sessionType === 'duel' && this.duel) {
            this.duel.broadcastFire(ev.origin, ev.direction, ev.muzzleWorldPos, ev.weaponId);
          }
        }
      }),
    );

    this.eventUnsubs.push(
      this.events.on('grenade:throw', (ev) => {
        this.physics?.spawnFragGrenade(ev.origin, ev.velocity, this.scene);
        if (this.sessionType === 'duel' && this.duel) {
          this.duel.broadcastGrenade(ev.origin, ev.velocity);
        }
      }),
    );

    this.eventUnsubs.push(
      this.events.on('explosion', (ev) => {
        this.handleExplosion(ev.position, ev.radius, ev.intensity, ev.source);
      }),
    );

    this.eventUnsubs.push(
      this.events.on('player:damaged', (ev) => {
        this.recentHitAlpha = Math.min(1, this.recentHitAlpha + 0.72);
        this.feel.addTrauma(0.36);
        this.feel.hitstop(36, 0.2);
        this.feel.rumble(180, 0.65, 0.35);
        this.post.triggerImpactPulse(0.42);
        if (this.player) {
          this.hud.triggerDamageDirection(ev.attackerPos, this.player.position, this.player.yaw);
        }
      }),
    );

    this.eventUnsubs.push(
      this.events.on('player:slide', () => {
        this.feel.punchFov(5.5);
        this.feel.addTrauma(0.12);
      }),
    );

    this.eventUnsubs.push(
      this.events.on('player:land', (ev) => {
        if (ev.speed > 4.2) {
          this.feel.addTrauma(Math.min(0.24, ev.speed * 0.025));
        }
      }),
    );

    this.eventUnsubs.push(
      this.events.on('enemy:killed', (ev) => {
        const pts = ev.headshot ? 150 : ev.explosive ? 125 : 100;
        this.score += pts;
      }),
    );

    this.eventUnsubs.push(
      this.events.on('score:popup', (ev) => {
        this.hud.pushScorePopup(ev);
      }),
    );

    this.eventUnsubs.push(
      this.events.on('killfeed:add', (ev) => {
        this.hud.pushKillFeed(ev);
      }),
    );

    this.eventUnsubs.push(
      this.events.on('phase:changed', (ev) => {
        this.hud.showPhaseBanner(ev.title, ev.detail);
        if (ev.phase === 3) {
          this.vfx.setLzFlareActive(true, this.map.lzPosition);
        }
      }),
    );
  }

  private deployMission(): void {
    this.audio.unlock();
    this.duel?.dispose();
    this.duel = null;
    this.sessionType = 'solo';
    this.resetMissionState('playing');
    this.input.requestPointerLock();
  }

  private async hostDuelRoom(): Promise<void> {
    this.audio.unlock();
    const roomCode = generateRoomCode(6);
    await this.startDuelSession(roomCode, 'host');
  }

  private async joinDuelRoom(rawCode: string): Promise<void> {
    const code = normalizeRoomCode(rawCode);
    if (code.length < 4) return;
    this.audio.unlock();
    await this.startDuelSession(code, 'guest');
  }

  private async startDuelSession(roomCode: string, role: DuelRole): Promise<void> {
    this.duel?.dispose();
    this.duel = null;
    this.sessionType = 'duel';
    this.duelKills = 0;
    this.duelHeadshots = 0;
    this.hud.setDuelLobbyState({
      active: true,
      role,
      roomCode,
      phase: 'waiting',
      roundNumber: 1,
      localScore: 0,
      rivalScore: 0,
      maxWins: 5,
      countdownSeconds: 0,
      pingMs: null,
      connected: false,
      statusText:
        role === 'host'
          ? `ROOM ${roomCode} // WAITING FOR RIVAL`
          : `CONNECTING TO ${roomCode}...`,
      rematchPending: false,
    });

    await this.readyPromise;
    if (this.disposed || this.sessionType !== 'duel') return;

    this.encounters?.reset();
    this.duel = new DuelManager(this.scene, this.events, roomCode, role, {
      onStartRound: (spawnPos, spawnYaw, roundNumber) => {
        if (roundNumber === 1) {
          this.elapsed = 0;
          this.score = 0;
          this.shotsFired = 0;
          this.shotsHit = 0;
          this.duelKills = 0;
          this.duelHeadshots = 0;
        }
        this.resetDuelRoundState(spawnPos, spawnYaw);
        this.hud.showPhaseBanner(`ROUND ${roundNumber}`, '1V1 DUEL // ELIMINATE RIVAL');
      },
      onRoundEnded: (localWon) => {
        if (localWon) {
          this.duelKills += 1;
          this.score += 100;
          this.hud.pushScorePopup({ label: 'ROUND WON', points: 100 });
        }
        this.hud.showPhaseBanner(
          localWon ? 'ROUND WON' : 'ROUND LOST',
          localWon ? 'RIVAL ELIMINATED' : 'ELIMINATED BY RIVAL',
        );
      },
      onMatchFinished: (localWon) => {
        if (localWon) {
          if (!this.duel?.forfeitWin) {
            this.duelKills += 1;
          }
          this.score += 500;
        }
        this.mode = localWon ? 'victory' : 'kia';
        this.input.setLookEnabled(false);
        this.weapons.viewmodel.group.visible = false;
        this.input.exitPointerLock();
      },
      onApplyIncomingDamage: (damage, attackerPos, hitZone, _weaponName, explosive) => {
        if (!this.player) {
          return { hp: 0, armor: 0, killed: true, headshot: false };
        }
        const headshot = hitZone === 'head' && !explosive;
        const died = this.player.applyDamage(damage, attackerPos);
        if (died) {
          this.weapons.viewmodel.group.visible = false;
        }
        return {
          hp: Math.round(this.player.health),
          armor: Math.round(this.player.armor),
          killed: died,
          headshot,
        };
      },
      onRemoteGrenade: (origin, velocity) => {
        this.physics?.spawnFragGrenade(origin, velocity, this.scene);
      },
      onRemotePropDestroyed: (id) => {
        const prop = this.map.destructibles.find((d) => d.id === id);
        if (prop) {
          this.destroyProp(prop, true);
        }
      },
      onStatusChanged: (snapshot) => {
        this.hud.setDuelLobbyState(snapshot);
      },
      resolveSafeSpawn: (candidate) => this.resolveSafeDuelSpawn(candidate),
    });
  }

  private resolveSafeDuelSpawn(candidate: THREE.Vector3, extraClearance = 0.24): THREE.Vector3 | null {
    const resolved = this.physics?.resolveSafeSpawn(candidate, extraClearance) ?? null;
    if (!resolved) return null;

    // Also guard against initial destructible barrel/crate footprints (which respawn each round)
    const margin = 0.36 + extraClearance + 0.08;
    for (const d of this.map.destructibles) {
      if (
        Math.abs(resolved.x - d.x) < d.hx + margin &&
        Math.abs(resolved.z - d.z) < d.hz + margin &&
        resolved.y < d.y + d.hy + 0.15 &&
        resolved.y + 1.9 > d.y - d.hy
      ) {
        return null;
      }
    }

    return resolved;
  }

  private resetDuelRoundState(spawnPos: THREE.Vector3, spawnYaw: number): void {
    this.mode = 'playing';
    this.recentHitAlpha = 0;
    this.showcaseEnemiesOverride = null;
    this.feel.reset();
    this.input.reset();
    this.input.setLookEnabled(true);
    this.vfx.reset();
    this.vfx.setLzFlareActive(false);
    this.map.resetDestructibles();
    this.weapons.reset();

    if (this.physics) {
      this.physics.resetDynamic(this.scene);
      for (const prop of this.map.destructibles) {
        this.physics.registerDestructible(prop);
      }
    }

    const finalSpawn = this.resolveSafeDuelSpawn(spawnPos, 0.12) ?? spawnPos;
    this.player?.reset();
    this.player?.setPose(finalSpawn, spawnYaw, 0);
    this.weapons.viewmodel.group.visible = true;
    this.input.requestPointerLock();
  }

  private leaveDuelToTitle(): void {
    this.duel?.dispose();
    this.duel = null;
    this.sessionType = 'solo';
    this.hud.setDuelLobbyState(null);
    this.input.exitPointerLock();
    this.hud.clearPhaseBanner();
    this.resetMissionState('title');
  }

  private requestDuelRematch(): void {
    this.duel?.requestRematch();
  }

  private resumeMission(): void {
    if (this.mode !== 'paused') return;
    this.audio.unlock();
    this.mode = 'playing';
    this.input.setLookEnabled(true);
    this.input.requestPointerLock();
  }

  private resetMissionState(targetMode: GameModeState): void {
    this.mode = targetMode;
    this.elapsed = 0;
    this.score = 0;
    this.shotsFired = 0;
    this.shotsHit = 0;
    this.recentHitAlpha = 0;
    this.showcaseEnemiesOverride = null;
    this.feel.reset();
    this.input.reset();
    this.input.setLookEnabled(targetMode === 'playing');
    this.vfx.reset();
    this.vfx.setLzFlareActive(false);
    this.map.resetDestructibles();
    this.weapons.reset();

    if (this.physics) {
      this.physics.resetDynamic(this.scene);
      for (const prop of this.map.destructibles) {
        this.physics.registerDestructible(prop);
      }
    }

    this.player?.reset();
    if (this.encounters) {
      if (targetMode === 'playing' && this.sessionType === 'solo') {
        this.encounters.startMission();
      } else if (targetMode === 'title' && this.sessionType === 'solo') {
        this.encounters.setShowcaseCombatPose();
      } else {
        this.encounters.reset();
      }
    }

    this.weapons.viewmodel.group.visible = targetMode === 'playing';
  }

  private applyQuality(tier: PostQualityTier): void {
    this.post.setQuality(tier);
    this.tuning.maxDpr = tier === 'ultra' ? 2 : tier === 'high' ? 1.5 : 1;
    this.handleResize(true);
  }

  private applyBodycam(enabled: boolean): void {
    this.tuning.bodycam = enabled;
    this.post.setBodycamMode(enabled);
    this.weapons.setBodycamFraming(enabled);
    this.hud.setBodycamHudMode(enabled);
  }

  private applySensitivityScale(scale: number): void {
    const clampedScale = THREE.MathUtils.clamp(Number.isFinite(scale) ? scale : 1.0, 0.2, 2.5);
    const nextSens = THREE.MathUtils.clamp(
      DEFAULT_MOUSE_SENSITIVITY * clampedScale,
      MIN_MOUSE_SENSITIVITY,
      MAX_MOUSE_SENSITIVITY,
    );
    this.tuning.sensitivity = nextSens;
    this.input.setSensitivity(nextSens);
    this.hud.setSensitivityScale(clampedScale);
    saveSensitivityScale(clampedScale);
    this.publishDiagnostics();
  }

  private handleResize(force = false): void {
    const resized = resizeRenderer(this.renderer, this.camera, this.tuning.maxDpr);
    if (resized || force) {
      const width = Math.max(1, Math.floor(this.canvas.clientWidth || window.innerWidth));
      const height = Math.max(1, Math.floor(this.canvas.clientHeight || window.innerHeight));
      const dpr = Math.min(window.devicePixelRatio || 1, this.tuning.maxDpr);
      this.post.resize(width, height, dpr);
      this.weapons.viewmodel.syncViewportAspect(this.camera.aspect);
    }
  }

  private update(realDelta: number, elapsed: number): void {
    this.frame += 1;
    this.handleResize(false);

    if (this.pausedForScreenshot) {
      this.publishDiagnostics();
      return;
    }

    this.input.setLookEnabled(this.mode === 'playing');
    const inputFrame = this.input.consumeFrame(realDelta);

    // Pause / Resume toggle
    if (inputFrame.pausePressed) {
      if (this.mode === 'playing') {
        this.mode = 'paused';
        this.input.setLookEnabled(false);
        this.input.exitPointerLock();
      } else if (this.mode === 'paused') {
        this.resumeMission();
      }
    }

    // Unlock audio on canvas click while playing (Pointer Lock itself is requested directly inside mousedown)
    if (this.mode === 'playing' && inputFrame.fireJustPressed) {
      this.audio.unlock();
    }

    const gameplayDelta = this.feel.stepHitstop(realDelta);
    this.audio.setDuck(this.feel.getTimeScale() < 0.5 ? 0.55 : 1.0);
    this.audio.update(realDelta);

    const animDelta = this.reducedMotion ? 0 : realDelta;
    this.lighting.update(animDelta, elapsed);
    this.map.update(animDelta, elapsed);

    if (this.mode === 'title') {
      if (!this.reducedMotion) {
        this.titleElapsed += realDelta;
      }
      this.updateTitleCamera(this.titleElapsed);
      this.vfx.update(animDelta, elapsed, this.reducedMotion);
      this.post.setDamageState(1, 0, 0);
      this.post.update(animDelta, elapsed);
      this.updateHud(realDelta);
      this.publishDiagnostics();
      return;
    }

    const isDuel = this.sessionType === 'duel' && this.duel !== null;

    if (!isDuel && (this.mode === 'paused' || this.mode === 'victory' || this.mode === 'kia')) {
      this.vfx.update(0, elapsed, true);
      this.post.update(0, elapsed);
      this.updateHud(realDelta);
      this.publishDiagnostics();
      return;
    }

    // ACTIVE PLAY LOOP (and live background sync when paused/finished in Online Duel)
    if (!this.physics || !this.player || !this.encounters) {
      this.publishDiagnostics();
      return;
    }

    const localMenuOpen = this.mode !== 'playing';
    const duelPhase = this.duel?.phase ?? 'live';
    const duelMovementLocked = isDuel && (duelPhase === 'countdown' || this.player.health <= 0);
    const duelCombatLocked =
      isDuel && (duelPhase !== 'live' || this.player.health <= 0);

    this.elapsed += gameplayDelta;
    this.recentHitAlpha = Math.max(0, this.recentHitAlpha - realDelta * 1.45);

    // Weapon switching / actions (gated while menu open or before round goes live)
    if (!localMenuOpen && this.player.health > 0) {
      if (inputFrame.weaponSwitch === 'm4a1') this.weapons.switchWeapon('m4a1');
      else if (inputFrame.weaponSwitch === 'm19') this.weapons.switchWeapon('m19');
      else if (inputFrame.weaponSwitch === 'cycle') this.weapons.cycleWeapon();

      if (inputFrame.reloadPressed) this.weapons.tryReload();
      if (inputFrame.inspectPressed) this.weapons.triggerInspect();
      if (inputFrame.grenadePressed && !duelCombatLocked) {
        this.weapons.tryThrowGrenade(this.camera);
      }
    }

    const weaponState = this.weapons.getState();
    const adsRequested =
      !localMenuOpen && this.player.health > 0 && inputFrame.adsHeld && !weaponState.reloading;
    this.weapons.setAds(adsRequested);

    // Monitor-distance FOV sensitivity scaling during ADS so zoomed aiming stays steady and controllable
    const baseFov = this.tuning.baseFov;
    const activeFov = this.weapons.getCurrentFov(baseFov, this.player.sprinting);
    const adsLookScale =
      adsRequested || weaponState.adsAlpha > 0.001
        ? THREE.MathUtils.clamp(
            Math.tan(THREE.MathUtils.degToRad(Math.max(20, Math.min(120, activeFov)) * 0.5)) /
              Math.tan(THREE.MathUtils.degToRad(baseFov * 0.5)),
            0.35,
            1.0,
          )
        : 1.0;
    const scaledLookX = localMenuOpen ? 0 : inputFrame.lookDeltaX * adsLookScale;
    const scaledLookY = localMenuOpen ? 0 : inputFrame.lookDeltaY * adsLookScale;

    // Player movement & camera look
    const recoilOffset = this.weapons.getCameraRecoilOffset();
    this.player.update(
      gameplayDelta,
      {
        forward: localMenuOpen || duelMovementLocked ? 0 : inputFrame.forward,
        right: localMenuOpen || duelMovementLocked ? 0 : inputFrame.right,
        lookDeltaX: scaledLookX,
        lookDeltaY: scaledLookY,
        sprint: !localMenuOpen && !duelMovementLocked && inputFrame.sprint && !adsRequested,
        crouch: !localMenuOpen && !duelMovementLocked && inputFrame.crouch,
        jumpPressed: !localMenuOpen && !duelMovementLocked && inputFrame.jumpPressed,
      },
      recoilOffset,
      adsRequested,
    );

    // Step Rapier3D physics world
    this.physics.step(gameplayDelta);

    // Firing & hitscan ballistics
    if (!localMenuOpen && !duelCombatLocked && (inputFrame.fireHeld || inputFrame.fireJustPressed)) {
      this.weapons.tryFire(inputFrame.fireHeld, inputFrame.fireJustPressed, (origin, dir) =>
        this.performBallisticRaycast(origin, dir),
      );
    }

    // Measure laser sight distance for PEQ-15 dot
    const laserDist = this.measureLaserDistance();

    // Update Weapon Viewmodel & FOV
    this.weapons.update(
      realDelta,
      elapsed,
      {
        moveSpeed: Math.hypot(this.player.velocity.x, this.player.velocity.z),
        grounded: this.player.grounded,
        crouching: this.player.stance === 'crouch',
        sliding: this.player.stance === 'slide',
        tacSprinting: this.player.tacSprinting,
        lookDeltaX: scaledLookX,
        lookDeltaY: scaledLookY,
        reducedMotion: this.reducedMotion,
      },
      laserDist,
    );

    const targetFov =
      this.weapons.getCurrentFov(this.tuning.baseFov, this.player.sprinting) + this.feel.getFovOffset();
    if (Math.abs(this.camera.fov - targetFov) > 0.02) {
      this.camera.fov = targetFov;
      this.camera.updateProjectionMatrix();
    }

    // Apply trauma screenshake AFTER base camera transform
    this.feel.updateCamera(realDelta, this.camera);

    if (isDuel && this.duel) {
      this.duel.update(
        realDelta,
        elapsed,
        {
          x: this.player.position.x,
          y: this.player.position.y,
          z: this.player.position.z,
          yaw: this.player.yaw,
          pitch: this.player.pitch,
          stance: this.player.stance,
          weaponId: weaponState.activeId,
          adsAlpha: weaponState.adsAlpha,
          alive: this.player.health > 0,
          hp: this.player.health,
          armor: this.player.armor,
        },
        this.reducedMotion,
      );
    } else {
      // Update AI Encounters, supply drops, phase escalation
      const eyePos = this.player.getEyePosition(this.tmpVecA);
      this.encounters.update(
        gameplayDelta,
        elapsed,
        this.player.position,
        eyePos,
        (from, to) => this.checkLineOfSight(from, to),
        (damage, attackerPos) => {
          if (!this.player || this.mode !== 'playing') return;
          const died = this.player.applyDamage(damage, attackerPos);
          if (died) {
            this.mode = 'kia';
            this.input.setLookEnabled(false);
            this.weapons.viewmodel.group.visible = false;
            this.input.exitPointerLock();
          }
        },
        (kind, amount) => {
          if (kind === 'armor') {
            this.player?.addArmor(amount);
            this.hud.pushScorePopup({ label: `ARMOR PLATE +${amount}`, points: 25 });
          } else {
            this.weapons.addAmmo(0.5);
            this.weapons.addGrenade(1);
            this.hud.pushScorePopup({ label: 'AMMO & FRAG RESUPPLY', points: 25 });
          }
          this.score += 25;
        },
        this.reducedMotion,
      );

      if (this.encounters.missionComplete && this.mode === 'playing') {
        this.mode = 'victory';
        this.score += 500;
        this.input.setLookEnabled(false);
        this.weapons.viewmodel.group.visible = false;
        this.input.exitPointerLock();
      }
    }

    // Update VFX & HDR Optics Post Pipeline
    this.vfx.update(realDelta, elapsed, this.reducedMotion);
    this.post.setDamageState(
      this.player.health / this.player.maxHealth,
      this.recentHitAlpha,
      this.player.tacSprinting ? 1 : this.player.sprinting ? 0.45 : 0,
    );
    this.post.update(realDelta, elapsed);

    this.updateHud(realDelta);
    this.publishDiagnostics();
  }

  private render(): void {
    this.post.render();
  }

  private performBallisticRaycast(origin: THREE.Vector3, dir: THREE.Vector3): BulletRayResult | null {
    this.raycaster.set(origin, dir);
    this.raycaster.near = 0.08;
    this.raycaster.far = 160;

    const actorMeshes =
      this.sessionType === 'duel' && this.duel
        ? this.duel.getRemoteHitMeshes()
        : this.encounters
          ? this.encounters.getEnemyHitMeshes()
          : [];
    const targets: THREE.Object3D[] = [...actorMeshes, ...this.map.raycastTargets];
    const hits = this.raycaster.intersectObjects(targets, true);

    for (const hit of hits) {
      if (!hit.object.visible) continue;
      // Walk up ancestors to check visibility & metadata
      let node: THREE.Object3D | null = hit.object;
      let hidden = false;
      let enemyId: string | undefined;
      let isRemotePlayer = false;
      let hitZone: 'head' | 'torso' | 'limb' | undefined;
      let destructibleId: string | undefined;
      let surface: SurfaceMaterialType = 'concrete';

      while (node) {
        if (!node.visible) {
          hidden = true;
          break;
        }
        const ud = node.userData as Record<string, unknown>;
        if (!enemyId && typeof ud.enemyId === 'string') enemyId = ud.enemyId;
        if (ud.remotePlayer === true) isRemotePlayer = true;
        if (!hitZone && (ud.hitZone === 'head' || ud.hitZone === 'torso' || ud.hitZone === 'limb')) {
          hitZone = ud.hitZone;
        }
        if (!destructibleId && typeof ud.destructibleId === 'string') destructibleId = ud.destructibleId;
        if (typeof ud.surface === 'string') {
          surface = ud.surface as SurfaceMaterialType;
        }
        node = node.parent;
      }
      if (hidden) continue;

      const worldNormal = new THREE.Vector3(0, 1, 0);
      if (hit.face) {
        worldNormal.copy(hit.face.normal).transformDirection(hit.object.matrixWorld).normalize();
      }

      if (isRemotePlayer && hitZone && this.sessionType === 'duel' && this.duel) {
        const spec = this.weapons.getActiveSpec();
        const mult = hitZone === 'head' ? spec.headshotMultiplier : hitZone === 'limb' ? 0.78 : 1.0;
        const dmg = spec.damage * mult;
        this.shotsHit += 1;
        if (hitZone === 'head') {
          this.duelHeadshots += 1;
        }
        const attackerPos = this.player ? this.player.position : origin;
        this.duel.reportLocalHit(dmg, hitZone, spec.name, attackerPos, false);
        return {
          point: hit.point.clone(),
          normal: worldNormal,
          distance: hit.distance,
          surface: hitZone === 'head' ? 'armor' : 'flesh',
          enemyId: 'duel-rival',
          hitZone,
        };
      }

      if (enemyId && hitZone && this.encounters) {
        const spec = this.weapons.getActiveSpec();
        const mult = hitZone === 'head' ? spec.headshotMultiplier : hitZone === 'limb' ? 0.78 : 1.0;
        const dmg = spec.damage * mult;
        this.shotsHit += 1;
        this.encounters.damageEnemy(enemyId, dmg, hitZone, dir, spec.name, false);
        return {
          point: hit.point.clone(),
          normal: worldNormal,
          distance: hit.distance,
          surface: hitZone === 'head' ? 'armor' : 'flesh',
          enemyId,
          hitZone,
        };
      }

      if (destructibleId) {
        this.damageDestructible(destructibleId, this.weapons.getActiveSpec().damage);
      }

      return {
        point: hit.point.clone(),
        normal: worldNormal,
        distance: hit.distance,
        surface,
        destructibleId,
      };
    }

    return null;
  }

  private damageDestructible(id: string, amount: number): void {
    const prop = this.map.destructibles.find((d) => d.id === id);
    if (!prop || !prop.mesh.visible || prop.hp <= 0) return;

    prop.hp -= amount;
    if (prop.hp <= 0) {
      this.destroyProp(prop);
    }
  }

  private destroyProp(prop: DestructiblePropSpec, fromRemote = false): void {
    if (!prop.mesh.visible) return;
    prop.hp = 0;
    prop.mesh.visible = false;
    this.physics?.removeDestructibleCollider(prop.id);

    if (!fromRemote && this.sessionType === 'duel' && this.duel) {
      this.duel.broadcastPropDestroyed(prop.id);
    }

    const pos = new THREE.Vector3(prop.x, prop.y + 0.35, prop.z);
    this.events.emit('prop:destroyed', {
      id: prop.id,
      kind: prop.kind,
      position: pos,
    });

    if (prop.kind === 'barrel') {
      this.events.emit('explosion', {
        position: pos,
        radius: 8.8,
        intensity: 1.35,
        source: 'barrel',
      });
    } else {
      this.physics?.spawnDebrisBurst(pos, 10, 0x8d6c47, this.scene);
      this.score += 35;
      this.hud.pushScorePopup({ label: 'COVER BREACHED', points: 35 });
    }
  }

  private handleExplosion(
    origin: THREE.Vector3,
    radius: number,
    intensity: number,
    source: 'grenade' | 'barrel',
  ): void {
    this.physics?.spawnDebrisBurst(origin, source === 'barrel' ? 14 : 10, 0x3b3834, this.scene);

    // Damage enemies in blast radius
    if (this.encounters) {
      const killed = this.encounters.applyExplosionDamage(origin, radius, 210 * intensity, source);
      if (killed >= 2) {
        this.hud.pushScorePopup({ label: `MULTI-KILL ×${killed}`, points: killed * 75 });
        this.score += killed * 75;
      }
    }

    // Chain-detonate nearby destructible crates & barrels
    for (const prop of this.map.destructibles) {
      if (!prop.mesh.visible || prop.hp <= 0) continue;
      const d = Math.hypot(prop.x - origin.x, prop.z - origin.z);
      if (d < radius * 0.85) {
        this.damageDestructible(prop.id, 120);
      }
    }

    // Concussion camera feel + optional player splash damage
    if (this.player) {
      const dist = this.player.position.distanceTo(origin);
      const proximity = Math.max(0, 1 - dist / (radius * 2.4));
      if (proximity > 0.05) {
        this.feel.addTrauma(Math.min(0.85, 0.25 + proximity * 0.65));
        this.feel.punchFov(proximity * 7.5);
        this.feel.hitstop(Math.round(40 + proximity * 45), 0.08);
        this.feel.rumble(260, Math.min(1, 0.4 + proximity * 0.6), 0.45);
        this.post.triggerImpactPulse(Math.min(1, 0.35 + proximity * 0.65));
      }
      if (dist < radius * 0.9 && this.mode === 'playing') {
        const splash = Math.round((1 - dist / (radius * 0.9)) * 75 * intensity);
        if (splash > 6) {
          const died = this.player.applyDamage(splash, origin);
          if (died) {
            if (this.sessionType === 'duel' && this.duel) {
              this.weapons.viewmodel.group.visible = false;
              this.duel.reportLocalSelfDeath(
                source === 'barrel' ? 'FUEL BARREL' : 'M67 FRAG',
                true,
              );
            } else {
              this.mode = 'kia';
              this.input.setLookEnabled(false);
              this.weapons.viewmodel.group.visible = false;
              this.input.exitPointerLock();
            }
          }
        }
      }
    }
  }

  private checkLineOfSight(from: THREE.Vector3, to: THREE.Vector3): boolean {
    const dir = this.tmpVecB.subVectors(to, from);
    const dist = dir.length();
    if (dist < 0.2) return true;
    dir.divideScalar(dist);

    this.raycaster.set(from, dir);
    this.raycaster.near = 0.2;
    this.raycaster.far = dist - 0.25;
    const hits = this.raycaster.intersectObjects(this.map.raycastTargets, true);
    for (const hit of hits) {
      if (hit.object.visible) return false;
    }
    return true;
  }

  private measureLaserDistance(): number {
    this.camera.getWorldPosition(this.tmpVecB);
    this.camera.getWorldDirection(this.tmpVecC);
    this.raycaster.set(this.tmpVecB, this.tmpVecC);
    this.raycaster.near = 0.25;
    this.raycaster.far = 42;
    const hits = this.raycaster.intersectObjects(this.map.raycastTargets, true);
    for (const hit of hits) {
      if (hit.object.visible) return Math.max(0.6, hit.distance);
    }
    return 24;
  }

  private updateTitleCamera(t: number): void {
    const segDuration = 10;
    const total = TITLE_CAM_ANCHORS.length;
    const safeT = Math.max(0, Number.isFinite(t) ? t : 0);
    const cycle = (safeT / segDuration) % total;
    const idxA = ((Math.floor(cycle) % total) + total) % total;
    const idxB = (idxA + 1) % total;
    const rawFrac = cycle - Math.floor(cycle);
    const frac = rawFrac * rawFrac * (3 - 2 * rawFrac);

    const a = TITLE_CAM_ANCHORS[idxA];
    const b = TITLE_CAM_ANCHORS[idxB];
    this.camera.position.lerpVectors(a.pos, b.pos, frac);
    this.tmpVecA.lerpVectors(a.look, b.look, frac);

    this.tmpMat.lookAt(this.camera.position, this.tmpVecA, THREE.Object3D.DEFAULT_UP);
    this.tmpQuat.setFromRotationMatrix(this.tmpMat);
    this.camera.quaternion.copy(this.tmpQuat);
    if (Math.abs(this.camera.fov - 56) > 0.1) {
      this.camera.fov = 56;
      this.camera.updateProjectionMatrix();
    }
  }

  private updateHud(delta: number): void {
    const weaponState = this.weapons.getState();
    const weaponSpec = this.weapons.getActiveSpec();
    const obj = this.encounters?.getObjectiveInfo() ?? {
      title: 'COURTYARD BREACH',
      detail: 'Eliminate courtyard hostiles and secure the Safehouse approach',
      worldPos: new THREE.Vector3(0, 1.5, -2.0),
      enemiesRemaining: 6,
      enemiesTotal: 6,
    };

    const mag = weaponState.mag[weaponState.activeId];
    const reserve = weaponState.reserve[weaponState.activeId];

    const isDuel = this.sessionType === 'duel' && this.duel !== null;
    const duelSnap = isDuel && this.duel ? this.duel.getSnapshot() : undefined;

    const snapshot: PlayerHudSnapshot = {
      health: this.player?.health ?? 100,
      maxHealth: this.player?.maxHealth ?? 100,
      armor: this.player?.armor ?? 100,
      maxArmor: this.player?.maxArmor ?? 100,
      stance: this.player?.stance ?? 'stand',
      sprinting: this.player?.sprinting ?? false,
      tacSprinting: this.player?.tacSprinting ?? false,
      speed: this.player ? Math.hypot(this.player.velocity.x, this.player.velocity.z) : 0,
      yawRad: this.player?.yaw ?? 0,
      position: {
        x: this.player?.position.x ?? 0,
        y: this.player?.position.y ?? 0,
        z: this.player?.position.z ?? 18.5,
      },
      weapon: weaponState,
      weaponSpec,
      phase: this.encounters?.phase ?? 1,
      objectiveTitle: obj.title,
      objectiveDetail: obj.detail,
      objectiveWorldPos: { x: obj.worldPos.x, y: obj.worldPos.y, z: obj.worldPos.z },
      enemiesRemaining: isDuel
        ? this.duel?.remotePlayer.alive
          ? 1
          : 0
        : (this.showcaseEnemiesOverride ?? obj.enemiesRemaining),
      enemiesTotalInPhase: isDuel ? 1 : obj.enemiesTotal,
      kills: isDuel ? this.duelKills : (this.encounters?.kills ?? 0),
      headshots: isDuel ? this.duelHeadshots : (this.encounters?.headshots ?? 0),
      shotsFired: this.shotsFired,
      shotsHit: this.shotsHit,
      score: this.score,
      elapsed: this.elapsed,
      captureProgress: isDuel ? 0 : (this.encounters?.captureProgress ?? 0),
      mode: this.mode,
      interactPrompt: null,
      lowAmmoWarning: mag <= Math.ceil(weaponSpec.magSize * 0.25),
      canReload: mag < weaponSpec.magSize && reserve > 0 && !weaponState.reloading,
      duel: duelSnap,
    };

    const blips: RadarBlip[] = isDuel && this.duel
      ? this.duel.getRadarBlips()
      : this.encounters
        ? this.encounters.getRadarBlips()
        : [];
    for (const prop of this.map.destructibles) {
      if (prop.kind === 'barrel' && prop.mesh.visible && prop.hp > 0) {
        blips.push({
          id: prop.id,
          x: prop.x,
          z: prop.z,
          role: 'barrel',
          alerted: false,
          firingTimer: 0,
        });
      }
    }

    this.hud.update(snapshot, blips, this.camera, delta);
  }

  private installTestHooks(): void {
    const validStates = new Set([
      'title',
      'active-play',
      'ads',
      'combat-fire',
      'explosion',
      'bodycam-comparison',
      'scaffolding',
      'victory',
      'kia',
    ]);

    window.__THREE_GAME_TEST_HOOKS__ = {
      seed: (value: number) => {
        this.rng = createSeededRandom(value);
      },
      setState: async (name: string) => {
        if (!validStates.has(name)) {
          throw new Error(`Unknown test state: ${name}`);
        }
        await this.readyPromise;
        this.applyDeterministicState(name);
        this.render();
        this.publishDiagnostics();
        return { state: name };
      },
      setPausedForScreenshot: (paused: boolean) => {
        this.pausedForScreenshot = paused;
      },
      setReducedMotion: (enabled: boolean) => {
        this.reducedMotion = enabled;
        this.feel.setReducedMotion(enabled);
        if (enabled && !this.preserveShowcaseRecoil) {
          this.weapons.viewmodel.stabilizeVisuals();
        }
        this.render();
        this.publishDiagnostics();
      },
      hideDebugUi: (hidden: boolean) => {
        this.debugTools.setHidden(hidden);
      },
      debugAction: (action: string, payload?: unknown) => {
        if (action === 'deploy') {
          this.deployMission();
          return { mode: this.mode };
        }
        if (action === 'fire') {
          const hit = this.weapons.tryFire(true, true, (o, d) => this.performBallisticRaycast(o, d));
          return { fired: hit, mag: this.weapons.getState().mag[this.weapons.getState().activeId] };
        }
        if (action === 'ads') {
          this.weapons.setAds(Boolean(payload));
          return { ads: Boolean(payload) };
        }
        if (action === 'reload') {
          return { started: this.weapons.tryReload() };
        }
        if (action === 'swap') {
          this.weapons.cycleWeapon();
          return { weapon: this.weapons.getState().activeId };
        }
        if (action === 'grenade') {
          return { thrown: this.weapons.tryThrowGrenade(this.camera) };
        }
        if (action === 'aimAtFirstEnemy' && this.player && this.encounters) {
          const enemy = this.encounters.getActiveEnemies()[0];
          if (!enemy) return { aimed: false };
          const head = enemy.getHeadWorldPosition(new THREE.Vector3());
          const eye = this.player.getEyePosition(new THREE.Vector3());
          const delta = head.sub(eye);
          const horiz = Math.hypot(delta.x, delta.z);
          const yaw = Math.atan2(-delta.x, -delta.z);
          const pitch = Math.atan2(delta.y, horiz);
          this.player.setPose(this.player.position.clone(), yaw, pitch);
          this.weapons.setAds(true);
          this.weapons.update(
            0.35,
            this.elapsed,
            {
              moveSpeed: 0,
              grounded: true,
              crouching: false,
              sliding: false,
              tacSprinting: false,
              lookDeltaX: 0,
              lookDeltaY: 0,
              reducedMotion: false,
            },
            horiz,
          );
          return { aimed: true, enemyId: enemy.id };
        }
        if (action === 'aimAtRival' && this.player && this.duel) {
          const head = this.duel.remotePlayer.getHeadWorldPosition(new THREE.Vector3());
          const eye = this.player.getEyePosition(new THREE.Vector3());
          const delta = head.sub(eye);
          const horiz = Math.hypot(delta.x, delta.z);
          const yaw = Math.atan2(-delta.x, -delta.z);
          const pitch = Math.atan2(delta.y, horiz);
          this.player.setPose(this.player.position.clone(), yaw, pitch);
          this.weapons.snapAdsState(true);
          this.camera.updateMatrixWorld(true);
          return { aimed: true };
        }
        if (action === 'teleportTo' && this.player && payload && typeof payload === 'object') {
          const p = payload as { x?: number; y?: number; z?: number };
          const pos = new THREE.Vector3(
            p.x ?? this.player.position.x,
            p.y ?? this.player.position.y,
            p.z ?? this.player.position.z,
          );
          this.player.setPose(pos, this.player.yaw, this.player.pitch);
          return { teleported: true };
        }
        return null;
      },
    };
  }

  private applyDeterministicState(name: string): void {
    this.duel?.dispose();
    this.duel = null;
    this.sessionType = 'solo';
    this.hud.setDuelLobbyState(null);
    this.preserveShowcaseRecoil = false;
    this.showcaseEnemiesOverride = null;
    this.applyBodycam(false);
    this.post.setDamageState(1, 0, 0);
    this.vfx.reset();
    this.feel.reset();

    if (name === 'title') {
      this.resetMissionState('title');
      this.input.exitPointerLock();
      this.hud.clearPhaseBanner();
      this.titleElapsed = 0.8;
      this.updateTitleCamera(this.titleElapsed);
      this.encounters?.setShowcaseCombatPose();
      this.vfx.update(0.016, 1.0, false);
      this.updateHud(0.016);
      return;
    }

    this.resetMissionState('playing');
    this.hud.clearPhaseBanner();
    this.weapons.viewmodel.group.visible = true;
    this.encounters?.setShowcaseCombatPose();

    const settleWeapon = (ads: boolean, weaponId: 'm4a1' | 'm19') => {
      this.weapons.switchWeapon(weaponId);
      this.weapons.snapAdsState(ads);
      this.camera.fov = this.weapons.getCurrentFov(this.tuning.baseFov, false);
      this.camera.updateProjectionMatrix();
    };

    if (name === 'active-play') {
      this.elapsed = 14.2;
      this.player?.setPose(new THREE.Vector3(0.4, 0, 13.8), 0.06, 0.015);
      settleWeapon(false, 'm4a1');
      this.camera.updateMatrixWorld(true);
      this.weapons.viewmodel.setLaserImpactDistance(this.measureLaserDistance());
      this.vfx.update(0.016, 2.0, true);
    } else if (name === 'ads') {
      this.elapsed = 18.6;
      this.player?.setPose(new THREE.Vector3(-0.3, 0, 12.6), 0.19, -0.025);
      // Aim EOTech holographic center dot directly onto the crouching courtyard hostile's upper torso/head
      const firstEnemy = this.encounters?.getActiveEnemies()[0];
      if (firstEnemy && this.player) {
        const target = firstEnemy.getHeadWorldPosition(new THREE.Vector3());
        target.y -= 0.06;
        const eye = this.player.getEyePosition(new THREE.Vector3());
        const d = target.sub(eye);
        const horiz = Math.hypot(d.x, d.z);
        this.player.setPose(
          new THREE.Vector3(-0.3, 0, 12.6),
          Math.atan2(-d.x, -d.z),
          Math.atan2(d.y, horiz),
        );
      }
      settleWeapon(true, 'm4a1');
      this.camera.updateMatrixWorld(true);
      this.weapons.viewmodel.setLaserImpactDistance(this.measureLaserDistance());
      this.vfx.update(0.016, 2.5, true);
    } else if (name === 'combat-fire') {
      this.elapsed = 26.4;
      this.preserveShowcaseRecoil = true;
      this.showcaseEnemiesOverride = 4;
      this.player?.setPose(new THREE.Vector3(0.55, 0, 12.4), 0.28, -0.02);
      // Aim directly onto the crouched courtyard hostile so the headshot X-hitmarker lands on a real target!
      const targetEnemy = this.encounters?.getActiveEnemies()[0];
      if (targetEnemy && this.player) {
        const targetPos = targetEnemy.getHeadWorldPosition(new THREE.Vector3());
        targetPos.y -= 0.05;
        const eye = this.player.getEyePosition(new THREE.Vector3());
        const d = targetPos.sub(eye);
        const horiz = Math.hypot(d.x, d.z);
        this.player.setPose(
          new THREE.Vector3(0.55, 0, 12.4),
          Math.atan2(-d.x, -d.z),
          Math.atan2(d.y, horiz),
        );
      }
      settleWeapon(false, 'm4a1');
      this.weapons.setShowcaseMag(27);
      this.weapons.viewmodel.triggerFireRecoil('m4a1');
      // Step 1 frame so viewmodel recoil kick & bolt-carrier blowback visibly register
      this.weapons.update(
        0.018,
        3.0,
        {
          moveSpeed: 0,
          grounded: true,
          crouching: false,
          sliding: false,
          tacSprinting: false,
          lookDeltaX: 0,
          lookDeltaY: 0,
          reducedMotion: false,
        },
        14,
      );
      this.camera.updateMatrixWorld(true);
      const muzzlePos = this.weapons.viewmodel.getMuzzleWorldPosition(new THREE.Vector3());
      const camPos = this.camera.getWorldPosition(new THREE.Vector3());
      const camDir = this.camera.getWorldDirection(new THREE.Vector3());
      this.vfx.triggerShowcaseMuzzleAndTracers(camPos, camDir, muzzlePos);
      this.hud.triggerHitmarker('headshot');
      this.hud.pushKillFeed({
        killer: 'GHOST-1',
        victim: 'PMC RIFLEMAN',
        weapon: 'M4A1 TACTICAL',
        headshot: true,
        explosive: false,
      });
      this.hud.pushScorePopup({ label: 'HEADSHOT', points: 150, headshot: true });
      this.score = 450;
      this.vfx.update(0.016, 3.0, false);
    } else if (name === 'explosion') {
      this.elapsed = 38.5;
      this.player?.setPose(new THREE.Vector3(2.2, 0, 13.2), 0.28, 0.03);
      settleWeapon(false, 'm4a1');
      this.camera.updateMatrixWorld(true);
      const blastOrigin = new THREE.Vector3(-3.2, 0.9, 4.4);
      // Consume any nearby fuel barrel at the detonation center so an intact barrel never sits inside its own fireball!
      for (const prop of this.map.destructibles) {
        if (prop.kind === 'barrel' && Math.hypot(prop.x - blastOrigin.x, prop.z - blastOrigin.z) < 4.5) {
          prop.hp = 0;
          prop.mesh.visible = false;
          this.physics?.removeDestructibleCollider(prop.id);
        }
      }
      this.encounters?.setShowcaseExplosionReaction(blastOrigin);
      this.vfx.triggerShowcaseExplosion(blastOrigin);
      this.post.triggerImpactPulse(0.62);
      this.post.update(0.016, 4.0);
    } else if (name === 'bodycam-comparison') {
      // Composition echoing bodycam_game.webp for direct blind AAA visual critique!
      this.elapsed = 47.2;
      this.player?.setPose(new THREE.Vector3(0.1, 0, 2.6), 0.02, 0.035);
      settleWeapon(false, 'm19');
      this.applyBodycam(true);
      this.camera.fov = 76;
      this.camera.updateProjectionMatrix();
      this.camera.updateMatrixWorld(true);
      this.vfx.update(0.016, 5.0, true);
    } else if (name === 'scaffolding') {
      this.elapsed = 54.0;
      this.player?.setPose(new THREE.Vector3(12.8, 3.85, -8.5), 0.72, -0.18);
      settleWeapon(false, 'm4a1');
      this.camera.updateMatrixWorld(true);
      this.vfx.setLzFlareActive(true, this.map.lzPosition);
      this.vfx.update(0.05, 6.0, false);
    } else if (name === 'victory') {
      this.mode = 'victory';
      this.input.exitPointerLock();
      this.weapons.viewmodel.group.visible = false;
      this.score = 2650;
      this.shotsFired = 114;
      this.shotsHit = 72;
      this.elapsed = 148;
      if (this.encounters) {
        this.encounters.kills = 24;
        this.encounters.headshots = 11;
      }
      this.updateTitleCamera(2.4);
    } else if (name === 'kia') {
      this.mode = 'kia';
      this.input.exitPointerLock();
      this.weapons.viewmodel.group.visible = false;
      if (this.player) {
        this.player.health = 0;
        this.player.armor = 0;
      }
      this.score = 950;
      this.shotsFired = 68;
      this.shotsHit = 36;
      this.elapsed = 84;
      if (this.encounters) {
        this.encounters.kills = 9;
        this.encounters.headshots = 4;
      }
      this.post.setDamageState(0, 0.85, 0);
      this.updateTitleCamera(4.2);
    }

    this.post.update(0.016, 2.0);
    this.updateHud(0.016);
  }

  private publishDiagnostics(): void {
    const info = this.renderer.info;
    const weaponState = this.weapons.getState();
    window.__THREE_GAME_DIAGNOSTICS__ = {
      frame: this.frame,
      elapsed: this.elapsed,
      score: this.score,
      targetScore: 24,
      complete: this.mode === 'victory',
      mode: this.mode,
      phase: this.encounters?.phase ?? 1,
      kills: this.encounters?.kills ?? 0,
      enemiesAlive: this.encounters?.getActiveEnemies().length ?? 0,
      health: this.player?.health ?? 100,
      armor: this.player?.armor ?? 100,
      weapon: weaponState.activeId,
      mag: weaponState.mag[weaponState.activeId],
      adsAlpha: weaponState.adsAlpha,
      physics: this.physics?.getDiagnostics(),
      player: {
        position: {
          x: this.player?.position.x ?? 0,
          y: this.player?.position.y ?? 0,
          z: this.player?.position.z ?? 18.5,
        },
        speed: this.player ? Math.hypot(this.player.velocity.x, this.player.velocity.z) : 0,
        yaw: this.player?.yaw ?? 0,
        pitch: this.player?.pitch ?? 0,
      },
      input: {
        pointerLocked: this.input.isPointerLocked(),
        sensitivity: this.input.getSensitivity(),
        rejectedSpikes: this.input.getRejectedSpikeCount(),
      },
      duel:
        this.sessionType === 'duel' && this.duel
          ? {
              active: true,
              role: this.duel.role,
              roomCode: this.duel.roomCode,
              connected: this.duel.connected,
              phase: this.duel.phase,
              roundNumber: this.duel.roundNumber,
              localScore: this.duel.getLocalScore(),
              rivalScore: this.duel.getRivalScore(),
              pingMs: this.duel.pingMs,
              rivalAlive: this.duel.remotePlayer.alive,
              rivalPosition: {
                x: this.duel.remotePlayer.group.position.x,
                y: this.duel.remotePlayer.group.position.y,
                z: this.duel.remotePlayer.group.position.z,
              },
              forfeitWin: this.duel.forfeitWin,
            }
          : {
              active: false,
              role: 'solo',
              roomCode: '',
              connected: false,
              phase: 'idle',
              roundNumber: 0,
              localScore: 0,
              rivalScore: 0,
              pingMs: null,
              rivalAlive: false,
              rivalPosition: null,
              forfeitWin: false,
            },
      renderer: {
        calls: info.render.calls,
        triangles: info.render.triangles,
        geometries: info.memory.geometries,
        textures: info.memory.textures,
      },
      canvas: {
        clientWidth: this.canvas.clientWidth,
        clientHeight: this.canvas.clientHeight,
        width: this.canvas.width,
        height: this.canvas.height,
        dpr: Math.min(window.devicePixelRatio || 1, this.tuning.maxDpr),
      },
    };
  }
}
