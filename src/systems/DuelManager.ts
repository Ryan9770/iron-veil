import * as THREE from 'three';
import type { EventBus } from '../core/EventBus';
import { RemotePlayer } from '../entities/RemotePlayer';
import {
  DUEL_COUNTDOWN_SECONDS,
  DUEL_ROUND_OVER_SECONDS,
  DUEL_STATE_SEND_HZ,
  DUEL_WIN_TARGET,
  type DuelEventMessage,
  type DuelPhase,
  type DuelPingPayload,
  type DuelRole,
  type DuelRoundSyncPayload,
  type DuelSpawnPoint,
  type DuelStance,
  type DuelStatePayload,
} from '../net/DuelProtocol';
import { createDuelTransport, type DuelTransport } from '../net/DuelTransport';
import type { DuelHudSnapshot, RadarBlip, WeaponId } from '../types/contracts';

export interface DuelLocalStateInput {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  stance: DuelStance;
  weaponId: WeaponId;
  adsAlpha: number;
  alive: boolean;
  hp: number;
  armor: number;
}

export interface DuelManagerCallbacks {
  onStartRound: (spawnPos: THREE.Vector3, spawnYaw: number, roundNumber: number) => void;
  onRoundEnded: (localWon: boolean, reason: string) => void;
  onMatchFinished: (localWon: boolean) => void;
  onApplyIncomingDamage: (
    damage: number,
    attackerPos: THREE.Vector3,
    hitZone: 'head' | 'torso' | 'limb',
    weaponName: string,
    explosive: boolean,
  ) => { hp: number; armor: number; killed: boolean; headshot: boolean };
  onRemoteGrenade: (origin: THREE.Vector3, velocity: THREE.Vector3) => void;
  onRemotePropDestroyed: (id: string) => void;
  onStatusChanged: (snapshot: DuelHudSnapshot) => void;
  resolveSafeSpawn?: (candidate: THREE.Vector3) => THREE.Vector3 | null;
}

const FALLBACK_SPAWNS: readonly [DuelSpawnPoint, DuelSpawnPoint] = [
  { x: 0, y: 0, z: 18.5, yaw: 0 },
  { x: 0, y: 0.28, z: -14.6, yaw: Math.PI },
];

const DUEL_SPAWN_CANDIDATES: ReadonlyArray<{ x: number; y: number; z: number; jitter: number }> = [
  { x: 0.0, y: 0.0, z: 18.5, jitter: 2.2 },
  { x: -8.5, y: 0.0, z: 18.0, jitter: 2.0 },
  { x: 8.5, y: 0.0, z: 18.0, jitter: 2.0 },
  { x: -16.5, y: 0.0, z: 16.5, jitter: 1.8 },
  { x: 16.5, y: 0.0, z: 16.5, jitter: 1.8 },
  { x: -9.5, y: 0.0, z: 11.5, jitter: 1.8 },
  { x: 9.5, y: 0.0, z: 11.5, jitter: 1.8 },
  { x: 0.0, y: 0.0, z: 12.0, jitter: 2.0 },
  { x: -15.4, y: 0.0, z: 7.1, jitter: 1.5 },
  { x: 18.6, y: 0.0, z: 10.3, jitter: 1.5 },
  { x: 12.2, y: 0.0, z: 3.2, jitter: 1.4 },
  { x: -5.3, y: 0.0, z: 0.5, jitter: 1.5 },
  { x: 5.8, y: 0.0, z: 1.1, jitter: 1.5 },
  { x: -15.0, y: 0.0, z: -2.0, jitter: 1.4 },
  { x: 19.6, y: 0.0, z: -3.5, jitter: 1.5 },
  { x: -10.4, y: 0.0, z: -6.8, jitter: 1.3 },
  { x: 8.3, y: 0.0, z: -4.8, jitter: 1.4 },
  { x: 17.8, y: 0.0, z: -10.5, jitter: 1.5 },
  { x: -21.0, y: 0.0, z: -15.2, jitter: 1.5 },
  { x: 0.0, y: 0.28, z: -14.6, jitter: 1.2 },
  { x: -8.2, y: 0.28, z: -15.0, jitter: 1.1 },
  { x: 8.5, y: 0.28, z: -15.2, jitter: 1.1 },
  { x: -9.5, y: 3.8, z: -14.0, jitter: 0.9 },
  { x: 12.6, y: 3.8, z: -8.8, jitter: 0.7 },
];

const STATE_SEND_INTERVAL_S = 1 / DUEL_STATE_SEND_HZ;
const PING_INTERVAL_S = 2.0;

export class DuelManager {
  readonly roomCode: string;
  role: DuelRole;
  phase: DuelPhase = 'waiting';
  roundNumber = 1;
  hostScore = 0;
  guestScore = 0;
  countdownRemaining = 0;
  roundOverTimer = 0;
  hostSpawnIndex = 0;
  pingMs: number | null = null;
  connected = false;
  localRematchReady = false;
  remoteRematchReady = false;
  forfeitWin = false;
  statusText = 'WAITING FOR RIVAL...';

  readonly remotePlayer: RemotePlayer;

  private readonly scene: THREE.Scene;
  private readonly events: EventBus;
  private readonly callbacks: DuelManagerCallbacks;
  private readonly transport: DuelTransport;

  private remotePeerId: string | null = null;
  private helloReceived = false;
  private disposed = false;

  private stateSendAccum = 0;
  private stateSeq = 0;
  private fireSeq = 0;
  private shotSeq = 0;
  private lastRemoteShotSeq = 0;
  private pingAccum = 0;
  private pingSeq = 0;
  private readonly pendingPings = new Map<number, number>();
  private roundResolved = false;
  private currentHostSpawn: DuelSpawnPoint = { ...FALLBACK_SPAWNS[0] };
  private currentGuestSpawn: DuelSpawnPoint = { ...FALLBACK_SPAWNS[1] };
  private lastHostSpawn: DuelSpawnPoint | null = null;
  private lastGuestSpawn: DuelSpawnPoint | null = null;
  private readonly beforeUnloadHandler: () => void;

  constructor(
    scene: THREE.Scene,
    events: EventBus,
    roomCode: string,
    initialRole: DuelRole,
    callbacks: DuelManagerCallbacks,
  ) {
    this.scene = scene;
    this.events = events;
    this.roomCode = roomCode;
    this.role = initialRole;
    this.callbacks = callbacks;
    this.statusText =
      initialRole === 'host'
        ? `ROOM ${roomCode} // WAITING FOR RIVAL`
        : `CONNECTING TO ${roomCode}...`;

    this.remotePlayer = new RemotePlayer();
    this.scene.add(this.remotePlayer.group);

    this.transport = createDuelTransport(roomCode, {
      onPeerConnected: (peerId) => this.handlePeerConnected(peerId),
      onPeerDisconnected: (peerId) => this.handlePeerDisconnected(peerId),
      onState: (payload) => this.handleRemoteState(payload),
      onEvent: (msg) => this.handleRemoteEvent(msg),
      onPing: (payload) => this.handlePing(payload),
      onRoomFull: () => this.handleRoomFull(),
      onError: (msg) => this.handleTransportError(msg),
    });

    this.beforeUnloadHandler = () => {
      if (!this.disposed && this.connected && this.isMatchInProgress()) {
        this.transport.sendEvent({ type: 'forfeit' });
      }
    };
    window.addEventListener('beforeunload', this.beforeUnloadHandler);

    this.notifyStatus();
  }

  getRemoteHitMeshes(): THREE.Object3D[] {
    return this.remotePlayer.getHitMeshes();
  }

  getRadarBlips(): RadarBlip[] {
    if (!this.connected || !this.remotePlayer.alive || this.remotePlayer.firingTimer <= 0) {
      return [];
    }
    const pos = this.remotePlayer.group.position;
    return [
      {
        id: 'duel-rival',
        x: pos.x,
        z: pos.z,
        role: 'rifleman',
        alerted: true,
        firingTimer: this.remotePlayer.firingTimer,
      },
    ];
  }

  getLocalScore(): number {
    return this.role === 'host' ? this.hostScore : this.guestScore;
  }

  getRivalScore(): number {
    return this.role === 'host' ? this.guestScore : this.hostScore;
  }

  getSpawnForRole(role: DuelRole, _hostSpawnIdx?: number): { pos: THREE.Vector3; yaw: number } {
    const s = role === 'host' ? this.currentHostSpawn : this.currentGuestSpawn;
    return { pos: new THREE.Vector3(s.x, s.y, s.z), yaw: s.yaw };
  }

  getSnapshot(): DuelHudSnapshot {
    return {
      active: !this.disposed,
      role: this.role,
      roomCode: this.roomCode,
      phase: this.phase,
      roundNumber: this.roundNumber,
      localScore: this.getLocalScore(),
      rivalScore: this.getRivalScore(),
      maxWins: DUEL_WIN_TARGET,
      countdownSeconds: Math.max(0, this.countdownRemaining),
      pingMs: this.pingMs,
      connected: this.connected,
      statusText: this.statusText,
      rematchPending: this.localRematchReady,
      forfeitWin: this.forfeitWin,
    };
  }

  update(delta: number, elapsed: number, localState: DuelLocalStateInput, reducedMotion: boolean): void {
    if (this.disposed) return;
    const dt = Math.min(Math.max(delta, 0), 0.05);

    this.remotePlayer.update(dt, elapsed, reducedMotion);

    if (!this.connected) return;

    // Periodic RTT Ping
    this.pingAccum += dt;
    if (this.pingAccum >= PING_INTERVAL_S) {
      this.pingAccum = 0;
      const id = ++this.pingSeq;
      this.pendingPings.set(id, performance.now());
      if (this.pendingPings.size > 16) {
        const firstKey = this.pendingPings.keys().next().value;
        if (firstKey !== undefined) this.pendingPings.delete(firstKey);
      }
      this.transport.sendPing({ id, sentAt: performance.now(), isPong: false });
    }

    // Host-authoritative round phase timers
    if (this.role === 'host') {
      if (this.phase === 'countdown') {
        this.countdownRemaining = Math.max(0, this.countdownRemaining - dt);
        if (this.countdownRemaining <= 0) {
          this.phase = 'live';
          this.statusText = `ROUND ${this.roundNumber} // FIGHT`;
          this.broadcastRoundSync('live', null);
          this.notifyStatus();
        }
      } else if (this.phase === 'round_over') {
        this.roundOverTimer = Math.max(0, this.roundOverTimer - dt);
        if (this.roundOverTimer <= 0) {
          this.hostStartNextRound();
        }
      }
    } else if (this.phase === 'countdown') {
      this.countdownRemaining = Math.max(0, this.countdownRemaining - dt);
    }

    // Stream local state at 25Hz during active rounds
    if (this.phase === 'countdown' || this.phase === 'live' || this.phase === 'round_over') {
      this.stateSendAccum += dt;
      if (this.stateSendAccum >= STATE_SEND_INTERVAL_S) {
        this.stateSendAccum = 0;
        this.transport.sendState({
          seq: ++this.stateSeq,
          t: performance.now(),
          x: localState.x,
          y: localState.y,
          z: localState.z,
          yaw: localState.yaw,
          pitch: localState.pitch,
          stance: localState.stance,
          weaponId: localState.weaponId,
          adsAlpha: localState.adsAlpha,
          alive: localState.alive,
          hp: Math.round(localState.hp),
          armor: Math.round(localState.armor),
        });
      }
    }
  }

  broadcastFire(
    origin: THREE.Vector3,
    dir: THREE.Vector3,
    muzzlePos: THREE.Vector3,
    weaponId: WeaponId,
  ): void {
    if (this.disposed || !this.connected || this.phase !== 'live') return;
    this.transport.sendEvent({
      type: 'fire',
      seq: ++this.fireSeq,
      ox: origin.x,
      oy: origin.y,
      oz: origin.z,
      dx: dir.x,
      dy: dir.y,
      dz: dir.z,
      mx: muzzlePos.x,
      my: muzzlePos.y,
      mz: muzzlePos.z,
      weaponId,
    });
  }

  reportLocalHit(
    damage: number,
    hitZone: 'head' | 'torso' | 'limb',
    weaponName: string,
    attackerPos: THREE.Vector3,
    explosive = false,
  ): void {
    if (this.disposed || !this.connected || this.phase !== 'live' || !this.remotePlayer.alive) return;

    const headshot = hitZone === 'head' && !explosive;
    this.remotePlayer.triggerHitFlinch(headshot);
    this.events.emit('hitmarker', { kind: headshot ? 'headshot' : 'hit' });

    this.transport.sendEvent({
      type: 'hit',
      shotSeq: ++this.shotSeq,
      damage,
      hitZone,
      weaponName,
      ax: attackerPos.x,
      ay: attackerPos.y,
      az: attackerPos.z,
      explosive,
    });
  }

  reportLocalSelfDeath(weaponName: string, explosive: boolean): void {
    if (this.disposed || !this.connected || this.phase !== 'live') return;

    if (this.role === 'host') {
      this.resolveRoundWin('guest', weaponName, false, explosive);
    } else {
      this.transport.sendEvent({
        type: 'selfDeath',
        weaponName,
        explosive,
      });
    }
  }

  broadcastGrenade(origin: THREE.Vector3, velocity: THREE.Vector3): void {
    if (this.disposed || !this.connected || this.phase !== 'live') return;
    this.transport.sendEvent({
      type: 'grenade',
      ox: origin.x,
      oy: origin.y,
      oz: origin.z,
      vx: velocity.x,
      vy: velocity.y,
      vz: velocity.z,
    });
  }

  broadcastPropDestroyed(id: string): void {
    if (this.disposed || !this.connected) return;
    this.transport.sendEvent({
      type: 'propDestroy',
      id,
    });
  }

  requestRematch(): void {
    if (this.disposed || !this.connected || this.phase !== 'match_over') return;
    this.localRematchReady = true;
    this.statusText = this.remoteRematchReady
      ? 'STARTING REMATCH...'
      : 'WAITING FOR RIVAL REMATCH...';
    this.transport.sendEvent({ type: 'rematch', ready: true });
    this.notifyStatus();

    if (this.role === 'host' && this.remoteRematchReady) {
      this.hostStartRematch();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    if (this.connected && this.isMatchInProgress()) {
      this.transport.sendEvent({ type: 'forfeit' });
    }
    this.disposed = true;
    window.removeEventListener('beforeunload', this.beforeUnloadHandler);
    this.pendingPings.clear();
    this.transport.dispose();
    this.scene.remove(this.remotePlayer.group);
    this.remotePlayer.dispose();
  }

  private isMatchInProgress(): boolean {
    return this.phase === 'countdown' || this.phase === 'live' || this.phase === 'round_over';
  }

  private awardForfeitVictory(): void {
    if (this.disposed || this.forfeitWin || !this.isMatchInProgress()) return;
    this.forfeitWin = true;
    this.connected = false;
    this.remotePeerId = null;
    this.phase = 'match_over';
    this.statusText = 'RIVAL FORFEITED // VICTORY';
    this.remotePlayer.setVisible(false);

    this.events.emit('killfeed:add', {
      killer: 'GHOST-1',
      victim: 'RIVAL',
      weapon: 'FORFEIT',
      headshot: false,
      explosive: false,
    });

    this.notifyStatus();
    this.callbacks.onMatchFinished(true);
  }

  private handlePeerConnected(peerId: string): void {
    if (this.disposed) return;
    this.remotePeerId = peerId;
    this.connected = true;
    this.statusText = 'PEER CONNECTED // HANDSHAKING';
    this.transport.sendEvent({
      type: 'hello',
      peerId: this.transport.localPeerId,
      roleHint: this.role,
      callsign: 'GHOST-1',
    });
    this.notifyStatus();
  }

  private handlePeerDisconnected(peerId: string): void {
    if (this.disposed || this.remotePeerId !== peerId) return;
    if (this.isMatchInProgress()) {
      this.awardForfeitVictory();
      return;
    }
    this.connected = false;
    this.remotePeerId = null;
    if (this.phase !== 'match_over') {
      this.phase = 'disconnected';
      this.statusText = 'RIVAL DISCONNECTED';
    }
    this.remotePlayer.setVisible(false);
    this.notifyStatus();
  }

  private handleTransportError(message: string): void {
    if (this.disposed || this.connected) return;
    this.statusText = `CONNECTION ISSUE: ${message}`;
    this.notifyStatus();
  }

  private handleRoomFull(): void {
    if (this.disposed || this.helloReceived) return;
    this.connected = false;
    this.remotePeerId = null;
    this.phase = 'room_full';
    this.statusText = 'ROOM FULL (2/2) // DUEL IN PROGRESS';
    this.transport.dispose();
    this.remotePlayer.setVisible(false);
    this.notifyStatus();
  }

  private handleRemoteState(payload: DuelStatePayload): void {
    if (this.disposed) return;
    this.remotePlayer.pushState(payload);
  }

  private handlePing(payload: DuelPingPayload): void {
    if (this.disposed) return;
    if (!payload.isPong) {
      this.transport.sendPing({ id: payload.id, sentAt: payload.sentAt, isPong: true });
      return;
    }
    const sent = this.pendingPings.get(payload.id);
    if (sent !== undefined) {
      this.pendingPings.delete(payload.id);
      const rtt = Math.max(1, Math.round(performance.now() - sent));
      this.pingMs = this.pingMs === null ? rtt : Math.round(this.pingMs * 0.6 + rtt * 0.4);
    }
  }

  private handleRemoteEvent(msg: DuelEventMessage): void {
    if (this.disposed) return;

    switch (msg.type) {
      case 'hello': {
        if (this.helloReceived) return;
        this.helloReceived = true;

        // Deterministic host tie-breaker if both sides joined with identical roleHint
        if (msg.roleHint === this.role) {
          this.role = this.transport.localPeerId < msg.peerId ? 'host' : 'guest';
        }

        if (this.role === 'host') {
          this.hostScore = 0;
          this.guestScore = 0;
          this.roundNumber = 1;
          this.hostStartRound(1);
        } else {
          this.statusText = 'CONNECTED // SYNCING MATCH';
          this.notifyStatus();
        }
        break;
      }

      case 'roundSync': {
        if (this.role === 'host') return;
        this.applyRemoteRoundSync(msg);
        break;
      }

      case 'fire': {
        if (this.phase !== 'live' || !this.remotePlayer.alive) break;
        this.remotePlayer.triggerFireFlash();
        const origin = new THREE.Vector3(msg.ox, msg.oy, msg.oz);
        const dir = new THREE.Vector3(msg.dx, msg.dy, msg.dz).normalize();
        const target = origin.clone().addScaledVector(dir, 46);
        const muzzleWorld = this.remotePlayer.getMuzzleWorldPosition(new THREE.Vector3());
        this.events.emit('enemy:fire', {
          origin: muzzleWorld,
          target,
          role: 'rifleman',
        });
        break;
      }

      case 'hit': {
        if (this.phase !== 'live') break;
        if (msg.shotSeq <= this.lastRemoteShotSeq) break;
        this.lastRemoteShotSeq = msg.shotSeq;

        const safeDamage = Math.min(120, Math.max(0, msg.damage));
        const attackerPos = new THREE.Vector3(msg.ax, msg.ay, msg.az);
        const res = this.callbacks.onApplyIncomingDamage(
          safeDamage,
          attackerPos,
          msg.hitZone,
          msg.weaponName,
          Boolean(msg.explosive),
        );

        this.transport.sendEvent({
          type: 'hitAck',
          shotSeq: msg.shotSeq,
          hp: res.hp,
          armor: res.armor,
          killed: res.killed,
          headshot: res.headshot,
          explosive: Boolean(msg.explosive),
          weaponName: msg.weaponName,
        });

        if (res.killed && this.role === 'host') {
          this.resolveRoundWin('guest', msg.weaponName, res.headshot, Boolean(msg.explosive));
        }
        break;
      }

      case 'hitAck': {
        this.remotePlayer.hp = msg.hp;
        this.remotePlayer.armor = msg.armor;
        if (msg.killed) {
          this.remotePlayer.triggerDeath();
          this.events.emit('hitmarker', { kind: 'kill' });
          if (this.role === 'host') {
            this.resolveRoundWin('host', msg.weaponName, msg.headshot, Boolean(msg.explosive));
          }
        }
        break;
      }

      case 'selfDeath': {
        if (this.role === 'host' && this.phase === 'live') {
          this.resolveRoundWin('host', msg.weaponName, false, msg.explosive);
        }
        break;
      }

      case 'grenade': {
        if (this.phase !== 'live') break;
        this.callbacks.onRemoteGrenade(
          new THREE.Vector3(msg.ox, msg.oy, msg.oz),
          new THREE.Vector3(msg.vx, msg.vy, msg.vz),
        );
        break;
      }

      case 'propDestroy': {
        this.callbacks.onRemotePropDestroyed(msg.id);
        break;
      }

      case 'rematch': {
        this.remoteRematchReady = msg.ready;
        if (this.role === 'host' && this.localRematchReady && this.remoteRematchReady) {
          this.hostStartRematch();
        } else {
          this.statusText = 'RIVAL WANTS REMATCH';
          this.notifyStatus();
        }
        break;
      }

      case 'forfeit': {
        this.awardForfeitVictory();
        break;
      }

      case 'roomFull': {
        this.handleRoomFull();
        break;
      }
    }
  }

  private hostStartRound(roundNum: number): void {
    this.roundNumber = roundNum;
    const { host, guest } = this.pickRandomRoundSpawns();
    this.currentHostSpawn = host;
    this.currentGuestSpawn = guest;
    this.lastHostSpawn = host;
    this.lastGuestSpawn = guest;
    this.hostSpawnIndex = Math.floor(Math.random() * DUEL_SPAWN_CANDIDATES.length);
    this.phase = 'countdown';
    this.countdownRemaining = DUEL_COUNTDOWN_SECONDS;
    this.roundResolved = false;
    this.localRematchReady = false;
    this.remoteRematchReady = false;
    this.statusText = `ROUND ${roundNum} // GET READY`;

    this.beginLocalRound(roundNum, host, guest);
    this.broadcastRoundSync('countdown', null);
    this.notifyStatus();
  }

  private hostStartNextRound(): void {
    this.hostStartRound(this.roundNumber + 1);
  }

  private hostStartRematch(): void {
    this.hostScore = 0;
    this.guestScore = 0;
    this.hostStartRound(1);
  }

  private pickRandomRoundSpawns(): { host: DuelSpawnPoint; guest: DuelSpawnPoint } {
    const validate =
      this.callbacks.resolveSafeSpawn ?? ((candidate: THREE.Vector3) => candidate.clone());

    const indices = DUEL_SPAWN_CANDIDATES.map((_, idx) => idx);
    for (let i = indices.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = indices[i];
      indices[i] = indices[j];
      indices[j] = tmp;
    }

    const horizDistSq = (a: { x: number; z: number }, b: { x: number; z: number }): number => {
      const dx = a.x - b.x;
      const dz = a.z - b.z;
      return dx * dx + dz * dz;
    };

    const safePool: THREE.Vector3[] = [];
    for (const idx of indices) {
      const cand = DUEL_SPAWN_CANDIDATES[idx];
      let picked: THREE.Vector3 | null = null;
      for (let attempt = 0; attempt < 2 && !picked; attempt += 1) {
        const jx = (Math.random() * 2 - 1) * cand.jitter;
        const jz = (Math.random() * 2 - 1) * cand.jitter;
        picked = validate(new THREE.Vector3(cand.x + jx, cand.y, cand.z + jz));
      }
      if (!picked) {
        picked = validate(new THREE.Vector3(cand.x, cand.y, cand.z));
      }
      if (!picked) continue;

      const tooClose = safePool.some((p) => horizDistSq(p, picked!) < 2.5 * 2.5);
      if (!tooClose) {
        safePool.push(picked);
      }
    }

    const farOrdered: Array<[THREE.Vector3, THREE.Vector3]> = [];
    const midOrdered: Array<[THREE.Vector3, THREE.Vector3]> = [];
    for (let i = 0; i < safePool.length; i += 1) {
      for (let j = i + 1; j < safePool.length; j += 1) {
        const dSq = horizDistSq(safePool[i], safePool[j]);
        if (dSq >= 16 * 16) {
          farOrdered.push([safePool[i], safePool[j]], [safePool[j], safePool[i]]);
        } else if (dSq >= 12 * 12) {
          midOrdered.push([safePool[i], safePool[j]], [safePool[j], safePool[i]]);
        }
      }
    }

    const candidatePairs = farOrdered.length > 0 ? farOrdered : midOrdered;
    if (candidatePairs.length === 0) {
      const flip = Math.random() < 0.5;
      return flip
        ? { host: { ...FALLBACK_SPAWNS[1] }, guest: { ...FALLBACK_SPAWNS[0] } }
        : { host: { ...FALLBACK_SPAWNS[0] }, guest: { ...FALLBACK_SPAWNS[1] } };
    }

    const freshPairs = candidatePairs.filter(
      ([h, g]) =>
        (!this.lastHostSpawn || horizDistSq(h, this.lastHostSpawn) >= 4.0 * 4.0) &&
        (!this.lastGuestSpawn || horizDistSq(g, this.lastGuestSpawn) >= 4.0 * 4.0),
    );
    const finalPairs = freshPairs.length > 0 ? freshPairs : candidatePairs;
    const [hostPos, guestPos] = finalPairs[Math.floor(Math.random() * finalPairs.length)];

    const toSpawnPoint = (pos: THREE.Vector3): DuelSpawnPoint => ({
      x: Number(pos.x.toFixed(3)),
      y: Number(pos.y.toFixed(3)),
      z: Number(pos.z.toFixed(3)),
      yaw: Number(Math.atan2(pos.x, pos.z + 2).toFixed(4)),
    });

    return {
      host: toSpawnPoint(hostPos),
      guest: toSpawnPoint(guestPos),
    };
  }

  private beginLocalRound(
    roundNum: number,
    hostSpawn: DuelSpawnPoint,
    guestSpawn: DuelSpawnPoint,
  ): void {
    const localSpawn = this.role === 'host' ? hostSpawn : guestSpawn;
    const rivalSpawn = this.role === 'host' ? guestSpawn : hostSpawn;

    this.remotePlayer.resetForRound(
      new THREE.Vector3(rivalSpawn.x, rivalSpawn.y, rivalSpawn.z),
      rivalSpawn.yaw,
    );
    this.callbacks.onStartRound(
      new THREE.Vector3(localSpawn.x, localSpawn.y, localSpawn.z),
      localSpawn.yaw,
      roundNum,
    );
  }

  private resolveRoundWin(
    winner: DuelRole,
    weaponName: string,
    headshot: boolean,
    explosive: boolean,
  ): void {
    if (this.roundResolved || this.phase !== 'live') return;
    this.roundResolved = true;

    if (winner === 'host') this.hostScore += 1;
    else this.guestScore += 1;

    const localWonRound = winner === this.role;
    const matchOver = this.hostScore >= DUEL_WIN_TARGET || this.guestScore >= DUEL_WIN_TARGET;

    this.events.emit('killfeed:add', {
      killer: localWonRound ? 'GHOST-1' : 'RIVAL',
      victim: localWonRound ? 'RIVAL' : 'GHOST-1',
      weapon: weaponName,
      headshot,
      explosive,
    });

    if (matchOver) {
      this.phase = 'match_over';
      this.statusText = localWonRound ? 'DUEL VICTORY' : 'DUEL DEFEAT';
      this.broadcastRoundSync('match_over', winner, weaponName);
      this.notifyStatus();
      this.callbacks.onMatchFinished(localWonRound);
    } else {
      this.phase = 'round_over';
      this.roundOverTimer = DUEL_ROUND_OVER_SECONDS;
      this.statusText = localWonRound ? 'ROUND WON' : 'ROUND LOST';
      this.broadcastRoundSync('round_over', winner, weaponName);
      this.notifyStatus();
      this.callbacks.onRoundEnded(localWonRound, weaponName);
    }
  }

  private broadcastRoundSync(
    phase: DuelRoundSyncPayload['phase'],
    winner: DuelRole | 'draw' | null,
    reason?: string,
  ): void {
    this.transport.sendEvent({
      type: 'roundSync',
      phase,
      roundNumber: this.roundNumber,
      hostScore: this.hostScore,
      guestScore: this.guestScore,
      countdownRemaining: this.countdownRemaining,
      winner,
      hostSpawnIndex: this.hostSpawnIndex,
      hostSpawn: this.currentHostSpawn,
      guestSpawn: this.currentGuestSpawn,
      reason,
    });
  }

  private applyRemoteRoundSync(sync: DuelRoundSyncPayload): void {
    const prevPhase = this.phase;
    this.phase = sync.phase;
    this.roundNumber = sync.roundNumber;
    this.hostScore = sync.hostScore;
    this.guestScore = sync.guestScore;
    this.countdownRemaining = sync.countdownRemaining;
    this.hostSpawnIndex = sync.hostSpawnIndex;
    if (sync.hostSpawn && sync.guestSpawn) {
      this.currentHostSpawn = sync.hostSpawn;
      this.currentGuestSpawn = sync.guestSpawn;
    }

    if (sync.phase === 'countdown' && prevPhase !== 'countdown') {
      this.localRematchReady = false;
      this.remoteRematchReady = false;
      this.statusText = `ROUND ${sync.roundNumber} // GET READY`;
      this.beginLocalRound(sync.roundNumber, this.currentHostSpawn, this.currentGuestSpawn);
    } else if (sync.phase === 'live') {
      this.statusText = `ROUND ${sync.roundNumber} // FIGHT`;
    } else if (sync.phase === 'round_over') {
      const localWon = sync.winner === this.role;
      this.statusText = localWon ? 'ROUND WON' : 'ROUND LOST';
      if (prevPhase !== 'round_over') {
        this.events.emit('killfeed:add', {
          killer: localWon ? 'GHOST-1' : 'RIVAL',
          victim: localWon ? 'RIVAL' : 'GHOST-1',
          weapon: sync.reason ?? 'M4A1 TACTICAL',
          headshot: false,
          explosive: false,
        });
        this.callbacks.onRoundEnded(localWon, sync.reason ?? '');
      }
    } else if (sync.phase === 'match_over') {
      const localWon = sync.winner === this.role;
      this.statusText = localWon ? 'DUEL VICTORY' : 'DUEL DEFEAT';
      if (prevPhase !== 'match_over') {
        this.callbacks.onMatchFinished(localWon);
      }
    }

    this.notifyStatus();
  }

  private notifyStatus(): void {
    this.callbacks.onStatusChanged(this.getSnapshot());
  }
}
