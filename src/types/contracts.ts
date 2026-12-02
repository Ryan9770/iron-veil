import * as THREE from 'three';

export type WeaponId = 'm4a1' | 'm19';

export type SurfaceMaterialType =
  | 'concrete'
  | 'wood'
  | 'metal'
  | 'gravel'
  | 'flesh'
  | 'armor'
  | 'glass';

export type EnemyRole = 'rifleman' | 'breacher' | 'marksman';

export type GameModeState = 'title' | 'playing' | 'paused' | 'victory' | 'kia';

export type MissionPhase = 1 | 2 | 3;

export interface WeaponSpec {
  id: WeaponId;
  name: string;
  caliber: string;
  fireMode: 'AUTO' | 'SEMI';
  magSize: number;
  maxReserve: number;
  rpm: number;
  damage: number;
  headshotMultiplier: number;
  reloadSeconds: number;
  hipSpreadRad: number;
  adsSpreadRad: number;
  recoilPitch: number;
  recoilYaw: number;
  recoilKickZ: number;
  adsFov: number;
  pelletCount: number;
}

export interface WeaponRuntimeState {
  activeId: WeaponId;
  mag: Record<WeaponId, number>;
  reserve: Record<WeaponId, number>;
  reloading: boolean;
  reloadProgress: number; // 0..1
  adsAlpha: number; // 0..1
  tacSprintAlpha: number; // 0..1
  inspectAlpha: number; // 0..1
  spreadRad: number;
  grenades: number;
  maxGrenades: number;
}

export interface DuelHudSnapshot {
  active: boolean;
  role: 'host' | 'guest';
  roomCode: string;
  phase: string;
  roundNumber: number;
  localScore: number;
  rivalScore: number;
  maxWins: number;
  countdownSeconds: number;
  pingMs: number | null;
  connected: boolean;
  statusText: string;
  rematchPending: boolean;
  forfeitWin?: boolean;
}

export interface PlayerHudSnapshot {
  health: number;
  maxHealth: number;
  armor: number;
  maxArmor: number;
  stance: 'stand' | 'crouch' | 'slide' | 'air';
  sprinting: boolean;
  tacSprinting: boolean;
  speed: number;
  yawRad: number;
  position: { x: number; y: number; z: number };
  weapon: WeaponRuntimeState;
  weaponSpec: WeaponSpec;
  phase: MissionPhase;
  objectiveTitle: string;
  objectiveDetail: string;
  objectiveWorldPos: { x: number; y: number; z: number };
  enemiesRemaining: number;
  enemiesTotalInPhase: number;
  kills: number;
  headshots: number;
  shotsFired: number;
  shotsHit: number;
  score: number;
  elapsed: number;
  captureProgress: number; // 0..1 during Phase 3 LZ hold
  mode: GameModeState;
  interactPrompt: string | null;
  lowAmmoWarning: boolean;
  canReload: boolean;
  duel?: DuelHudSnapshot;
}

export interface RadarBlip {
  id: string;
  x: number;
  z: number;
  role: EnemyRole | 'pickup' | 'objective' | 'barrel';
  alerted: boolean;
  firingTimer: number;
}

export interface RadarWallRect {
  x: number;
  z: number;
  w: number;
  d: number;
  rotY?: number;
  kind: 'building' | 'cover' | 'vehicle' | 'container';
}

export interface StaticColliderSpec {
  id: string;
  x: number;
  y: number;
  z: number;
  hx: number;
  hy: number;
  hz: number;
  rotY?: number;
  surface: SurfaceMaterialType;
  isRamp?: boolean;
}

export interface DestructiblePropSpec {
  id: string;
  kind: 'crate' | 'barrel';
  x: number;
  y: number;
  z: number;
  hx: number;
  hy: number;
  hz: number;
  hp: number;
  mesh: THREE.Object3D;
  surface: SurfaceMaterialType;
}

export interface CoverNode {
  id: string;
  position: THREE.Vector3;
  lookDir: THREE.Vector3;
  height: 'low' | 'high';
  zone: 'courtyard' | 'flank-west' | 'flank-east' | 'porch' | 'safehouse-lower' | 'safehouse-upper' | 'scaffolding';
  occupiedBy: string | null;
}

export interface KillFeedEntry {
  id: number;
  killer: string;
  victim: string;
  weapon: string;
  headshot: boolean;
  explosive: boolean;
  timestamp: number;
}

export interface ScorePopupEvent {
  label: string;
  points: number;
  headshot?: boolean;
}

export interface HitmarkerEvent {
  kind: 'hit' | 'headshot' | 'kill' | 'armor';
}

export interface DamageDirectionEvent {
  attackerPos: THREE.Vector3;
  amount: number;
}

export interface BulletFiredEvent {
  weaponId: WeaponId;
  origin: THREE.Vector3;
  direction: THREE.Vector3;
  muzzleWorldPos: THREE.Vector3;
  ejectionWorldPos: THREE.Vector3;
  ejectionDir: THREE.Vector3;
  isPlayer: boolean;
}

export interface BulletImpactEvent {
  point: THREE.Vector3;
  normal: THREE.Vector3;
  surface: SurfaceMaterialType;
  isPlayerShot: boolean;
  isHeadshot?: boolean;
}

export interface ExplosionEvent {
  position: THREE.Vector3;
  radius: number;
  intensity: number; // 1.0 = frag, 1.35 = fuel barrel
  source: 'grenade' | 'barrel';
}

export interface FootstepEvent {
  position: THREE.Vector3;
  surface: SurfaceMaterialType;
  sprinting: boolean;
  isPlayer: boolean;
}

export interface GameEventMap {
  'weapon:fire': BulletFiredEvent;
  'weapon:impact': BulletImpactEvent;
  'weapon:reload-start': { weaponId: WeaponId };
  'weapon:reload-complete': { weaponId: WeaponId };
  'weapon:swap': { weaponId: WeaponId };
  'weapon:dryfire': { weaponId: WeaponId };
  'grenade:throw': { origin: THREE.Vector3; velocity: THREE.Vector3 };
  'grenade:bounce': { position: THREE.Vector3; speed: number };
  'explosion': ExplosionEvent;
  'hitmarker': HitmarkerEvent;
  'player:damaged': DamageDirectionEvent;
  'player:footstep': FootstepEvent;
  'player:slide': { position: THREE.Vector3 };
  'player:land': { speed: number };
  'enemy:killed': {
    enemyId: string;
    role: EnemyRole;
    headshot: boolean;
    explosive: boolean;
    position: THREE.Vector3;
    weaponName: string;
  };
  'enemy:fire': {
    origin: THREE.Vector3;
    target: THREE.Vector3;
    role: EnemyRole;
  };
  'pickup:collected': {
    kind: 'armor' | 'ammo';
    amount: number;
  };
  'phase:changed': {
    phase: MissionPhase;
    title: string;
    detail: string;
  };
  'prop:destroyed': {
    id: string;
    kind: 'crate' | 'barrel';
    position: THREE.Vector3;
  };
  'score:popup': ScorePopupEvent;
  'killfeed:add': Omit<KillFeedEntry, 'id' | 'timestamp'>;
}

export const COMPOUND_BOUNDS = {
  minX: -27.2,
  maxX: 27.2,
  minZ: -31.0,
  maxZ: 25.0,
} as const;

export const WEAPON_SPECS: Record<WeaponId, WeaponSpec> = {
  m4a1: {
    id: 'm4a1',
    name: 'M4A1 TACTICAL',
    caliber: '5.56×45MM NATO',
    fireMode: 'AUTO',
    magSize: 30,
    maxReserve: 180,
    rpm: 750,
    damage: 34,
    headshotMultiplier: 2.4,
    reloadSeconds: 1.95,
    hipSpreadRad: 0.028,
    adsSpreadRad: 0.0032,
    recoilPitch: 0.0155,
    recoilYaw: 0.0065,
    recoilKickZ: 0.038,
    adsFov: 47,
    pelletCount: 1,
  },
  m19: {
    id: 'm19',
    name: 'M19 TACTICAL',
    caliber: '9×19MM +P',
    fireMode: 'SEMI',
    magSize: 17,
    maxReserve: 85,
    rpm: 460,
    damage: 30,
    headshotMultiplier: 2.3,
    reloadSeconds: 1.35,
    hipSpreadRad: 0.022,
    adsSpreadRad: 0.004,
    recoilPitch: 0.021,
    recoilYaw: 0.006,
    recoilKickZ: 0.032,
    adsFov: 54,
    pelletCount: 1,
  },
};
