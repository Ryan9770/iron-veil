import type { WeaponId } from '../types/contracts';

export const DUEL_WIN_TARGET = 5;
export const DUEL_COUNTDOWN_SECONDS = 3.0;
export const DUEL_ROUND_OVER_SECONDS = 2.8;
export const DUEL_STATE_SEND_HZ = 25;

export type DuelRole = 'host' | 'guest';

export type DuelPhase =
  | 'idle'
  | 'waiting'
  | 'countdown'
  | 'live'
  | 'round_over'
  | 'match_over'
  | 'disconnected'
  | 'room_full';

export type DuelStance = 'stand' | 'crouch' | 'slide' | 'air';

export interface DuelStatePayload {
  seq: number;
  t: number;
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

export interface DuelHelloPayload {
  type: 'hello';
  peerId: string;
  roleHint: DuelRole;
  callsign: string;
}

export interface DuelFirePayload {
  type: 'fire';
  seq: number;
  ox: number;
  oy: number;
  oz: number;
  dx: number;
  dy: number;
  dz: number;
  mx: number;
  my: number;
  mz: number;
  weaponId: WeaponId;
}

export interface DuelHitPayload {
  type: 'hit';
  shotSeq: number;
  damage: number;
  hitZone: 'head' | 'torso' | 'limb';
  weaponName: string;
  ax: number;
  ay: number;
  az: number;
  explosive?: boolean;
}

export interface DuelHitAckPayload {
  type: 'hitAck';
  shotSeq: number;
  hp: number;
  armor: number;
  killed: boolean;
  headshot: boolean;
  explosive?: boolean;
  weaponName: string;
}

export interface DuelGrenadePayload {
  type: 'grenade';
  ox: number;
  oy: number;
  oz: number;
  vx: number;
  vy: number;
  vz: number;
}

export interface DuelPropDestroyPayload {
  type: 'propDestroy';
  id: string;
}

export interface DuelSpawnPoint {
  x: number;
  y: number;
  z: number;
  yaw: number;
}

export interface DuelRoundSyncPayload {
  type: 'roundSync';
  phase: 'countdown' | 'live' | 'round_over' | 'match_over';
  roundNumber: number;
  hostScore: number;
  guestScore: number;
  countdownRemaining: number;
  winner: DuelRole | 'draw' | null;
  hostSpawnIndex: number;
  hostSpawn?: DuelSpawnPoint;
  guestSpawn?: DuelSpawnPoint;
  reason?: string;
}

export interface DuelRematchPayload {
  type: 'rematch';
  ready: boolean;
}

export interface DuelSelfDeathPayload {
  type: 'selfDeath';
  weaponName: string;
  explosive: boolean;
}

export interface DuelForfeitPayload {
  type: 'forfeit';
}

export interface DuelRoomFullPayload {
  type: 'roomFull';
}

export type DuelEventMessage =
  | DuelHelloPayload
  | DuelFirePayload
  | DuelHitPayload
  | DuelHitAckPayload
  | DuelGrenadePayload
  | DuelPropDestroyPayload
  | DuelRoundSyncPayload
  | DuelRematchPayload
  | DuelSelfDeathPayload
  | DuelForfeitPayload
  | DuelRoomFullPayload;

export interface DuelPingPayload {
  id: number;
  sentAt: number;
  isPong: boolean;
}

const ROOM_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export function generateRoomCode(length = 6): string {
  const bytes = new Uint8Array(length);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += ROOM_ALPHABET[bytes[i] % ROOM_ALPHABET.length];
  }
  return out;
}

export function normalizeRoomCode(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 10);
}
