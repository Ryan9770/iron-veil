import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { EventBus } from '../core/EventBus';
import { EnemyUnit, type HitZone, type ShowcasePoseKind } from '../entities/EnemyUnit';
import type { PhysicsWorld } from './PhysicsWorld';
import type { CoverNode, EnemyRole, MissionPhase, RadarBlip } from '../types/contracts';
import { disposeObject3D } from '../utils/dispose';

interface SpawnEntry {
  role: EnemyRole;
  x: number;
  y: number;
  z: number;
}

interface PhaseDefinition {
  phase: MissionPhase;
  title: string;
  detail: string;
  objectivePos: THREE.Vector3;
  initialWave: SpawnEntry[];
  reinforcementWave: SpawnEntry[];
  reinforceThreshold: number;
}

interface SupplyPickup {
  id: string;
  kind: 'armor' | 'ammo';
  amount: number;
  group: THREE.Group;
  baseY: number;
  position: THREE.Vector3;
  collected: boolean;
  popElapsed: number;
}

interface SupplyAssetCache {
  armorBodyGeo: THREE.BufferGeometry;
  ammoBodyGeo: THREE.BufferGeometry;
  armorMat: THREE.MeshStandardMaterial;
  ammoMat: THREE.MeshStandardMaterial;
}

let supplyAssets: SupplyAssetCache | null = null;

class SupplyPropBuilder {
  private readonly parts: THREE.BufferGeometry[] = [];
  private readonly col = new THREE.Color();
  private readonly mat4 = new THREE.Matrix4();
  private readonly quat = new THREE.Quaternion();
  private readonly euler = new THREE.Euler();
  private readonly posV = new THREE.Vector3();
  private readonly scaleV = new THREE.Vector3(1, 1, 1);

  addGeo(
    raw: THREE.BufferGeometry,
    hexColor: number,
    pos: [number, number, number] = [0, 0, 0],
    rot: [number, number, number] = [0, 0, 0],
    aoBottom = 0.86,
    aoTop = 1.02,
  ): void {
    const g = raw.index ? raw.toNonIndexed() : raw.clone();
    raw.dispose();
    if (!g.attributes.normal) g.computeVertexNormals();

    this.euler.set(rot[0], rot[1], rot[2], 'YXZ');
    this.quat.setFromEuler(this.euler);
    this.posV.set(pos[0], pos[1], pos[2]);
    this.scaleV.set(1, 1, 1);
    this.mat4.compose(this.posV, this.quat, this.scaleV);
    g.applyMatrix4(this.mat4);

    const posAttr = g.attributes.position;
    const count = posAttr.count;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < count; i += 1) {
      const y = posAttr.getY(i);
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const spanY = Math.max(0.001, maxY - minY);

    this.col.setHex(hexColor);
    const colors = new Float32Array(count * 3);
    for (let i = 0; i < count; i += 1) {
      const t = (posAttr.getY(i) - minY) / spanY;
      const shade = aoBottom + (aoTop - aoBottom) * t;
      colors[i * 3] = Math.min(1, this.col.r * shade);
      colors[i * 3 + 1] = Math.min(1, this.col.g * shade);
      colors[i * 3 + 2] = Math.min(1, this.col.b * shade);
    }
    g.setAttribute('color', new THREE.BufferAttribute(colors, 3));

    for (const key of Object.keys(g.attributes)) {
      if (key !== 'position' && key !== 'normal' && key !== 'uv' && key !== 'color') {
        g.deleteAttribute(key);
      }
    }
    this.parts.push(g);
  }

  addBox(
    w: number,
    h: number,
    d: number,
    hexColor: number,
    pos: [number, number, number],
    rot: [number, number, number] = [0, 0, 0],
    aoBottom = 0.86,
    aoTop = 1.02,
  ): void {
    this.addGeo(new THREE.BoxGeometry(w, h, d), hexColor, pos, rot, aoBottom, aoTop);
  }

  build(): THREE.BufferGeometry {
    const merged = mergeGeometries(this.parts, false);
    for (const p of this.parts) p.dispose();
    this.parts.length = 0;
    if (!merged) {
      return new THREE.BoxGeometry(0.46, 0.2, 0.34);
    }
    merged.computeBoundingSphere();
    return merged;
  }
}

function buildPelicanArmorCaseGeo(): THREE.BufferGeometry {
  const b = new SupplyPropBuilder();

  const caseCharcoal = 0x2e353d;
  const caseRibDark = 0x242a31;
  const foamCharcoal = 0x1b2026;
  const latchSteel = 0x525b65;
  const sapiCeramic = 0x4a535c;
  const sapiTrim = 0x5c6670;
  const coyoteStrap = 0x726853;
  const bucklePolymer = 0x2b3138;

  // 1. Rugged matte charcoal Pelican lower hardshell tub resting FLUSH on y = 0.000
  b.addBox(0.54, 0.115, 0.40, caseCharcoal, [0, 0.0575, 0], [0, 0, 0], 0.82, 1.02);
  // Exterior structural reinforcing ribs & corner bumpers
  for (const rx of [-0.21, -0.07, 0.07, 0.21]) {
    b.addBox(0.032, 0.105, 0.418, caseRibDark, [rx, 0.054, 0], [0, 0, 0], 0.8, 1.0);
  }
  b.addBox(0.562, 0.026, 0.422, caseRibDark, [0, 0.106, 0], [0, 0, 0], 0.86, 1.02);
  // Dark acoustic interior foam tray bed
  b.addBox(0.47, 0.018, 0.33, foamCharcoal, [0, 0.116, 0], [0, 0, 0], 0.88, 0.96);

  // Dual heavy-duty front steel-pinned compression latches + molded carry handle
  for (const lx of [-0.15, 0.15]) {
    b.addBox(0.052, 0.068, 0.026, latchSteel, [lx, 0.072, 0.208], [0, 0, 0], 0.86, 1.04);
  }
  b.addBox(0.14, 0.022, 0.032, caseRibDark, [0, 0.056, 0.228]);
  b.addBox(0.024, 0.024, 0.034, caseRibDark, [-0.062, 0.056, 0.208]);
  b.addBox(0.024, 0.024, 0.034, caseRibDark, [0.062, 0.056, 0.208]);

  // 2. Open hinged Pelican lid tilted cleanly back behind case (y >= 0.11)
  b.addBox(0.54, 0.38, 0.052, caseCharcoal, [0, 0.30, -0.225], [-0.18, 0, 0], 0.86, 1.03);
  for (const rx of [-0.20, -0.065, 0.065, 0.20]) {
    b.addBox(0.032, 0.35, 0.02, caseRibDark, [rx, 0.30, -0.256], [-0.18, 0, 0], 0.84, 1.0);
  }
  // Convoluted dark foam liner inside open lid
  b.addBox(0.47, 0.31, 0.018, foamCharcoal, [0, 0.30, -0.194], [-0.18, 0, 0], 0.85, 0.98);
  // Rear metallic hinge barrels
  for (const hx of [-0.17, 0.17]) {
    b.addGeo(
      new THREE.CylinderGeometry(0.014, 0.014, 0.07, 8),
      latchSteel,
      [hx, 0.115, -0.204],
      [0, 0, Math.PI * 0.5],
    );
  }

  // 3. Beveled swimmer-cut ceramic Level-IV SAPI ballistic armor plate nestled inside open case
  const plateShape = new THREE.Shape();
  plateShape.moveTo(-0.145, -0.165);
  plateShape.lineTo(0.145, -0.165);
  plateShape.lineTo(0.145, 0.055);
  plateShape.lineTo(0.078, 0.165);
  plateShape.lineTo(-0.078, 0.165);
  plateShape.lineTo(-0.145, 0.055);
  plateShape.closePath();

  const sapiGeo = new THREE.ExtrudeGeometry(plateShape, {
    depth: 0.028,
    bevelEnabled: true,
    bevelThickness: 0.008,
    bevelSize: 0.009,
    bevelSegments: 2,
  });
  sapiGeo.center();
  // Tilted up slightly toward front so SAPI plate silhouette reads clearly from player eye height
  b.addGeo(sapiGeo, sapiCeramic, [0, 0.175, 0.012], [-1.18, 0.04, 0], 0.9, 1.06);
  // Subtle upper plate stencil rim strip
  b.addBox(0.14, 0.014, 0.046, sapiTrim, [0, 0.215, -0.028], [-1.18, 0.04, 0], 0.94, 1.06);

  // 4. Coyote-tan nylon plate carrier shoulder & retention straps draped cleanly over plate
  for (const sx of [-0.075, 0.075]) {
    b.addBox(0.044, 0.34, 0.012, coyoteStrap, [sx, 0.195, 0.012], [-1.18, 0.04, 0], 0.88, 1.05);
    b.addBox(0.048, 0.036, 0.02, bucklePolymer, [sx, 0.188, 0.045], [-1.18, 0.04, 0], 0.85, 1.0);
  }
  // Horizontal coyote-tan MOLLE carrier cummerbund strap tucked beside plate
  b.addBox(0.38, 0.052, 0.014, coyoteStrap, [0, 0.164, 0.072], [-1.18, 0.04, 0], 0.88, 1.05);
  b.addBox(0.075, 0.038, 0.024, coyoteStrap, [-0.185, 0.136, -0.03], [0, 0.25, 0], 0.88, 1.04);

  return b.build();
}

function buildNatoAmmoCanGeo(): THREE.BufferGeometry {
  const b = new SupplyPropBuilder();

  const oliveSteel = 0x4d5943;
  const oliveRecess = 0x404b37;
  const oliveLid = 0x55624a;
  const latchDark = 0x323a2c;
  const stencilKhaki = 0x9b925e;

  // 1. Stamped olive-drab steel M2A1 5.56 NATO ammo can body flush on y = 0.000
  b.addBox(0.38, 0.215, 0.19, oliveSteel, [0, 0.1075, 0], [0, 0, 0], 0.84, 1.03);
  // Stamped structural side embossing & subtle muted khaki NATO stencil bar (matte paint, zero glow!)
  b.addBox(0.30, 0.13, 0.198, oliveRecess, [0, 0.105, 0], [0, 0, 0], 0.86, 1.0);
  b.addBox(0.22, 0.026, 0.201, stencilKhaki, [0, 0.128, 0], [0, 0, 0], 0.92, 1.04);
  b.addBox(0.14, 0.014, 0.201, stencilKhaki, [-0.03, 0.092, 0], [0, 0, 0], 0.9, 1.02);

  // 2. Overhanging stamped steel gasketed lid
  b.addBox(0.405, 0.038, 0.21, oliveLid, [0, 0.226, 0], [0, 0, 0], 0.9, 1.05);
  b.addBox(0.385, 0.012, 0.19, oliveRecess, [0, 0.246, 0], [0, 0, 0], 0.88, 1.02);

  // 3. Front hinged cam-lever latch clasp & rear steel hinge block
  b.addBox(0.028, 0.115, 0.072, latchDark, [0.206, 0.172, 0], [0, 0, 0.06], 0.84, 1.02);
  b.addBox(0.038, 0.026, 0.058, oliveSteel, [0.212, 0.122, 0], [0, 0, 0], 0.88, 1.04);
  b.addBox(0.024, 0.052, 0.088, latchDark, [-0.202, 0.204, 0]);

  // 4. Top folding steel carrying handle arch + wire loops
  b.addGeo(
    new THREE.CylinderGeometry(0.008, 0.008, 0.15, 8),
    latchDark,
    [0, 0.286, 0],
    [0, 0, Math.PI * 0.5],
  );
  for (const hx of [-0.072, 0.072]) {
    b.addGeo(new THREE.CylinderGeometry(0.007, 0.007, 0.044, 6), latchDark, [hx, 0.265, 0]);
  }

  return b.build();
}

function getSupplyAssets(): SupplyAssetCache {
  if (supplyAssets) return supplyAssets;

  const armorBodyGeo = buildPelicanArmorCaseGeo();
  const ammoBodyGeo = buildNatoAmmoCanGeo();

  const armorMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    roughness: 0.72,
    metalness: 0.16,
  });

  const ammoMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    roughness: 0.62,
    metalness: 0.35,
  });

  supplyAssets = {
    armorBodyGeo,
    ammoBodyGeo,
    armorMat,
    ammoMat,
  };
  return supplyAssets;
}

const EXTRACTION_LZ_POS = new THREE.Vector3(0, 0, 4.0);
const EXTRACTION_LZ_RADIUS = 4.8;
const EXTRACTION_SENSOR_ID = 'extraction-lz';

const PICKUP_COLLECT_RADIUS = 1.8;
const PICKUP_POP_DURATION = 0.28;
const DROP_CHANCE_ON_KILL = 0.35;
const PHASE_CLEAR_BEAT_SECONDS = 3.2;

const PHASE_DEFINITIONS: Record<MissionPhase, PhaseDefinition> = {
  1: {
    phase: 1,
    title: 'COURTYARD BREACH',
    detail: 'Eliminate courtyard hostiles and secure the Safehouse approach',
    objectivePos: new THREE.Vector3(0, 1.5, -2.0),
    initialWave: [
      { role: 'rifleman', x: -1.8, y: 0, z: 4.95 },
      { role: 'rifleman', x: 4.8, y: 0, z: 1.15 },
      { role: 'rifleman', x: -8.6, y: 0, z: -1.8 },
      { role: 'rifleman', x: 1.9, y: 0.28, z: -9.85 },
      { role: 'marksman', x: -4.55, y: 3.8, z: -12.55 },
      { role: 'rifleman', x: -15.4, y: 0, z: -3.8 },
    ],
    reinforcementWave: [],
    reinforceThreshold: 0,
  },
  2: {
    phase: 2,
    title: 'SAFEHOUSE SWEEP',
    detail: 'Neutralize Heavy Breachers and Overwatch holding the Safehouse',
    objectivePos: new THREE.Vector3(0, 2.0, -14.0),
    initialWave: [
      { role: 'breacher', x: -0.4, y: 0.28, z: -11.4 },
      { role: 'breacher', x: -12.2, y: 0, z: -4.2 },
      { role: 'marksman', x: 4.2, y: 3.8, z: -10.3 },
      { role: 'rifleman', x: 12.1, y: 3.8, z: -8.2 },
      { role: 'rifleman', x: -5.2, y: 0.28, z: -10.5 },
    ],
    reinforcementWave: [
      { role: 'marksman', x: -4.55, y: 3.8, z: -12.55 },
      { role: 'rifleman', x: 13.8, y: 0, z: 2.2 },
      { role: 'rifleman', x: -15.2, y: 0, z: 2.6 },
    ],
    reinforceThreshold: 3,
  },
  3: {
    phase: 3,
    title: 'FINAL EXTRACTION',
    detail: 'Clear elite hostiles and hold the red flare Central LZ to extract',
    objectivePos: EXTRACTION_LZ_POS.clone(),
    initialWave: [
      { role: 'breacher', x: -10.8, y: 0, z: -6.2 },
      { role: 'breacher', x: 11.2, y: 0, z: -3.8 },
      { role: 'marksman', x: -4.55, y: 3.8, z: -12.55 },
      { role: 'marksman', x: 12.1, y: 3.8, z: -8.2 },
      { role: 'rifleman', x: 4.5, y: 0.28, z: -10.2 },
      { role: 'rifleman', x: -16.4, y: 0, z: 1.4 },
    ],
    reinforcementWave: [
      { role: 'breacher', x: 0.6, y: 0.28, z: -12.2 },
      { role: 'marksman', x: 4.4, y: 3.8, z: -10.3 },
      { role: 'rifleman', x: 14.8, y: 0, z: 4.0 },
      { role: 'rifleman', x: -13.8, y: 0, z: -11.4 },
    ],
    reinforceThreshold: 4,
  },
};

function roleDisplayName(role: EnemyRole): string {
  switch (role) {
    case 'breacher':
      return 'HEAVY BREACHER';
    case 'marksman':
      return 'RECON MARKSMAN';
    default:
      return 'PMC RIFLEMAN';
  }
}

export class EncounterManager {
  phase: MissionPhase = 1;
  captureProgress = 0;
  missionComplete = false;
  kills = 0;
  headshots = 0;

  private readonly scene: THREE.Scene;
  private readonly coverNodes: CoverNode[];
  private readonly events: EventBus;
  private readonly rng: () => number;
  private readonly physics: PhysicsWorld | null;

  private readonly enemies: EnemyUnit[] = [];
  private readonly pickups: SupplyPickup[] = [];
  private pendingReinforcements: SpawnEntry[] = [];
  private reinforceThreshold = 0;
  private phaseTotalEnemies = 6;
  private phaseTransitionTimer = 0;
  private missionActive = false;
  private showcaseMode = false;

  private enemySerial = 0;
  private pickupSerial = 0;

  // Phase 3 Extraction LZ flare & perimeter beacon visuals
  private lzBeaconGroup: THREE.Group | null = null;
  private lzRingMesh: THREE.Mesh | null = null;
  private lzSmokePuffs: THREE.Mesh[] = [];
  private lzFlareLightMat: THREE.MeshBasicMaterial | null = null;

  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpHead = new THREE.Vector3();
  private readonly tmpDir = new THREE.Vector3();

  constructor(
    scene: THREE.Scene,
    coverNodes: CoverNode[],
    events: EventBus,
    rng: () => number,
    physics?: PhysicsWorld,
  ) {
    this.scene = scene;
    this.coverNodes = coverNodes;
    this.events = events;
    this.rng = rng;
    this.physics = physics ?? null;
  }

  startMission(): void {
    this.reset();
    this.missionActive = true;
    this.showcaseMode = false;
    this.startPhase(1);
  }

  getActiveEnemies(): EnemyUnit[] {
    return this.enemies.filter((e) => e.alive);
  }

  getEnemyHitMeshes(): THREE.Object3D[] {
    const meshes: THREE.Object3D[] = [];
    for (const enemy of this.enemies) {
      if (!enemy.alive) continue;
      const parts = enemy.getHitMeshes();
      for (let i = 0; i < parts.length; i += 1) {
        meshes.push(parts[i]);
      }
    }
    return meshes;
  }

  getRadarBlips(): RadarBlip[] {
    const blips: RadarBlip[] = [];

    for (const enemy of this.enemies) {
      if (!enemy.alive) continue;
      blips.push({
        id: enemy.id,
        x: enemy.group.position.x,
        z: enemy.group.position.z,
        role: enemy.role,
        alerted: enemy.alerted,
        firingTimer: enemy.firingTimer,
      });
    }

    for (const pickup of this.pickups) {
      if (pickup.collected) continue;
      blips.push({
        id: pickup.id,
        x: pickup.position.x,
        z: pickup.position.z,
        role: 'pickup',
        alerted: false,
        firingTimer: 0,
      });
    }

    if (this.phase === 3 && this.missionActive && !this.missionComplete) {
      blips.push({
        id: 'lz-objective',
        x: EXTRACTION_LZ_POS.x,
        z: EXTRACTION_LZ_POS.z,
        role: 'objective',
        alerted: true,
        firingTimer: 0,
      });
    }

    return blips;
  }

  getObjectiveInfo(): {
    title: string;
    detail: string;
    worldPos: THREE.Vector3;
    enemiesRemaining: number;
    enemiesTotal: number;
  } {
    const def = PHASE_DEFINITIONS[this.phase];
    const aliveCount = this.countAliveEnemies();
    const remaining = aliveCount + this.pendingReinforcements.length;

    let detail = def.detail;
    if (this.missionComplete) {
      detail = 'ALPHA COMPOUND SECURED — EXTRACTION COMPLETE';
    } else if (this.phaseTransitionTimer > 0) {
      detail = `Sector clear — Resupply dropped! Next wave in ${Math.ceil(this.phaseTransitionTimer)}s`;
    } else if (this.phase === 3 && remaining === 0) {
      detail = 'All hostiles eliminated — Hold Central Red Flare LZ to extract!';
    }

    return {
      title: def.title,
      detail,
      worldPos: def.objectivePos.clone(),
      enemiesRemaining: remaining,
      enemiesTotal: this.phaseTotalEnemies,
    };
  }

  damageEnemy(
    enemyId: string,
    damage: number,
    hitZone: HitZone,
    impactDir: THREE.Vector3,
    weaponName: string,
    explosive = false,
  ): { killed: boolean; headshot: boolean; armorHit: boolean } | null {
    const enemy = this.enemies.find((e) => e.id === enemyId);
    if (!enemy || !enemy.alive) return null;

    const armorHit = !explosive && hitZone !== 'head' && enemy.armor > 0;
    const result = enemy.takeDamage(damage, hitZone, impactDir, weaponName, explosive);

    if (result.killed) {
      this.events.emit('hitmarker', { kind: 'kill' });
      this.handleEnemyEliminated(enemy, result.headshot, explosive, weaponName);
    } else if (result.headshot) {
      this.events.emit('hitmarker', { kind: 'headshot' });
    } else if (armorHit) {
      this.events.emit('hitmarker', { kind: 'armor' });
    } else {
      this.events.emit('hitmarker', { kind: 'hit' });
    }

    return {
      killed: result.killed,
      headshot: result.headshot,
      armorHit,
    };
  }

  applyExplosionDamage(
    origin: THREE.Vector3,
    radius: number,
    maxDamage: number,
    source: 'grenade' | 'barrel',
  ): number {
    let killedCount = 0;
    const weaponLabel = source === 'grenade' ? 'M67 FRAG' : 'FUEL BARREL';

    for (const enemy of this.enemies) {
      if (!enemy.alive) continue;
      enemy.getWorldPosition(this.tmpPos);
      this.tmpPos.y += 0.92;
      const dist = this.tmpPos.distanceTo(origin);
      if (dist > radius) continue;

      const falloff = Math.max(0.2, 1 - (dist / radius) * 0.85);
      const dmg = maxDamage * falloff;

      this.tmpDir.subVectors(this.tmpPos, origin);
      this.tmpDir.y = Math.max(0.45, this.tmpDir.y + 0.5);
      this.tmpDir.normalize();

      const res = this.damageEnemy(enemy.id, dmg, 'torso', this.tmpDir, weaponLabel, true);
      if (res?.killed) {
        killedCount += 1;
      } else if (enemy.alive && dist <= 5.5) {
        enemy.setBlastFlinch(origin, 1.25);
      }
    }

    return killedCount;
  }

  update(
    delta: number,
    elapsed: number,
    playerPos: THREE.Vector3,
    playerEyePos: THREE.Vector3,
    losCheck: (from: THREE.Vector3, to: THREE.Vector3) => boolean,
    onPlayerHit: (damage: number, origin: THREE.Vector3) => void,
    onPickupCollected: (kind: 'armor' | 'ammo', amount: number) => void,
    reducedMotion: boolean,
  ): void {
    const dt = Math.min(Math.max(delta, 0), 0.05);

    // 1. Update all enemies (living tactical AI + fallen collapse/fade cleanup)
    for (let i = this.enemies.length - 1; i >= 0; i -= 1) {
      const enemy = this.enemies[i];
      let hasLos = false;
      if (enemy.alive && !this.showcaseMode) {
        enemy.getHeadWorldPosition(this.tmpHead);
        this.tmpHead.y += 0.08;
        hasLos = losCheck(this.tmpHead, playerEyePos);
      }

      enemy.update(
        dt,
        elapsed,
        playerEyePos,
        hasLos,
        this.coverNodes,
        this.events,
        onPlayerHit,
        reducedMotion,
      );

      if (enemy.isReadyForRemoval()) {
        this.scene.remove(enemy.group);
        enemy.dispose();
        this.enemies.splice(i, 1);
      }
    }

    // 2. Update Tactical Supply Drops (bobbing glow + auto-collect + pop animation)
    this.updatePickups(dt, elapsed, playerPos, onPickupCollected, reducedMotion);

    // 3. Update Phase 3 Extraction LZ flare visuals & capture progress
    if (this.lzBeaconGroup) {
      this.updateExtractionVisuals(dt, elapsed, reducedMotion);
    }

    if (!this.missionActive || this.showcaseMode || this.missionComplete) {
      return;
    }

    // 4. Deploy staged reinforcements when active count dips
    const aliveCount = this.countAliveEnemies();
    if (
      this.pendingReinforcements.length > 0 &&
      aliveCount <= this.reinforceThreshold
    ) {
      const wave = this.pendingReinforcements;
      this.pendingReinforcements = [];
      for (const spec of wave) {
        const unit = this.spawnEnemy(spec.role, new THREE.Vector3(spec.x, spec.y, spec.z));
        unit.alertImmediate();
      }
    }

    const totalRemaining = this.countAliveEnemies() + this.pendingReinforcements.length;

    // 5. Handle Phase 1 -> 2 -> 3 progression & Phase 3 Extraction LZ hold
    if (this.phase < 3) {
      if (totalRemaining === 0) {
        if (this.phaseTransitionTimer <= 0) {
          this.phaseTransitionTimer = PHASE_CLEAR_BEAT_SECONDS;
          // Guaranteed tactical resupply drop between phases
          this.spawnSupplyDrop('armor', new THREE.Vector3(-2.1, 0, 7.2));
          this.spawnSupplyDrop('ammo', new THREE.Vector3(2.1, 0, 6.9));
          this.events.emit('score:popup', {
            label: `PHASE ${this.phase} CLEARED — RESUPPLY DROPPED`,
            points: 250,
          });
        } else {
          this.phaseTransitionTimer -= dt;
          if (this.phaseTransitionTimer <= 0) {
            this.phaseTransitionTimer = 0;
            this.startPhase((this.phase + 1) as MissionPhase);
          }
        }
      }
    } else {
      // Phase 3: Check player inside Central Extraction LZ
      const inLz = this.physics
        ? this.physics.isPointInsideSensor(EXTRACTION_SENSOR_ID, playerPos)
        : Math.hypot(
            playerPos.x - EXTRACTION_LZ_POS.x,
            playerPos.z - EXTRACTION_LZ_POS.z,
          ) <= EXTRACTION_LZ_RADIUS;

      if (inLz) {
        if (totalRemaining > 0) {
          // Allow bold early LZ progress up to 85% while fighting off hostiles
          this.captureProgress = Math.min(0.85, this.captureProgress + 0.095 * dt);
        } else {
          this.captureProgress = Math.min(1.0, this.captureProgress + 0.42 * dt);
        }
      } else if (totalRemaining > 0 && this.captureProgress > 0) {
        // Gentle decay only if hostiles remain and player leaves LZ
        this.captureProgress = Math.max(0, this.captureProgress - 0.03 * dt);
      }

      if (totalRemaining === 0 && this.captureProgress >= 1.0) {
        this.missionComplete = true;
        this.events.emit('score:popup', {
          label: 'ALPHA COMPOUND SECURED — EXTRACTION COMPLETE',
          points: 1000,
        });
      }
    }
  }

  setShowcaseCombatPose(): void {
    this.reset();
    this.showcaseMode = true;
    this.missionActive = true;
    this.phase = 1;
    this.phaseTotalEnemies = 5;

    // Exact courtyard player camera eye position so every combatant & Marksman laser aligns cleanly
    const showcaseAim = new THREE.Vector3(0.4, 1.62, 13.8);

    const placements: Array<{
      role: EnemyRole;
      pos: THREE.Vector3;
      pose: ShowcasePoseKind;
    }> = [
      {
        // Behind curved courtyard sandbag bunker (sb-courtyard)
        role: 'rifleman',
        pos: new THREE.Vector3(-1.8, 0, 4.95),
        pose: 'crouch_lean',
      },
      {
        // Behind east-center concrete Jersey barrier (jb-lz-e / cov-cy-5)
        role: 'rifleman',
        pos: new THREE.Vector3(4.8, 0, 1.15),
        pose: 'firing_cover',
      },
      {
        // Pushing forward around west-center Jersey barrier (jb-lz-w) & JLTV flank
        role: 'breacher',
        pos: new THREE.Vector3(-4.6, 0, -0.35),
        pose: 'breacher_advance',
      },
      {
        // Covering courtyard from the Safehouse front porch deck (Y = 0.28), tucked beside column
        role: 'rifleman',
        pos: new THREE.Vector3(2.45, 0.28, -9.65),
        pose: 'porch_aim',
      },
      {
        // Kneeling tightly behind 2nd-floor balcony sandbag sniper nest (sb-balcony-sniper / cov-su-2)
        role: 'marksman',
        pos: new THREE.Vector3(-4.55, 3.8, -12.55),
        pose: 'marksman_laser',
      },
    ];

    for (const item of placements) {
      const unit = this.spawnEnemy(item.role, item.pos);
      unit.setShowcasePose(item.pose, showcaseAim);
    }

    // Grounded matte charcoal Pelican ballistic plate case resting flush on y = 0 beside wooden crate
    this.spawnSupplyDrop('armor', new THREE.Vector3(3.55, 0, 10.2), -0.62);
  }

  /**
   * Puts any alive enemy within 5.5m of blastOrigin into a dramatic deep ducking /
   * blast-flinch cover reaction (crouchAlpha = 1.0, head tucked low, weapon lowered defensively)
   * so explosion showcase captures look immediately alive and responsive!
   */
  setShowcaseExplosionReaction(blastOrigin: THREE.Vector3): void {
    for (const enemy of this.enemies) {
      if (!enemy.alive) continue;
      enemy.getWorldPosition(this.tmpPos);
      const horizDist = Math.hypot(
        this.tmpPos.x - blastOrigin.x,
        this.tmpPos.z - blastOrigin.z,
      );
      const vertDist = Math.abs(this.tmpPos.y + 0.9 - blastOrigin.y);
      if (Math.hypot(horizDist, vertDist) <= 5.5) {
        enemy.setBlastFlinch(blastOrigin);
      }
    }
  }

  reset(): void {
    for (const enemy of this.enemies) {
      this.scene.remove(enemy.group);
      enemy.dispose();
    }
    this.enemies.length = 0;

    for (const pickup of this.pickups) {
      this.scene.remove(pickup.group);
      pickup.group.clear();
      this.physics?.removeSensorVolume(pickup.id);
    }
    this.pickups.length = 0;

    for (const node of this.coverNodes) {
      node.occupiedBy = null;
    }

    this.removeExtractionVisuals();
    this.physics?.removeSensorVolume(EXTRACTION_SENSOR_ID);

    this.pendingReinforcements = [];
    this.reinforceThreshold = 0;
    this.phase = 1;
    this.phaseTotalEnemies = PHASE_DEFINITIONS[1].initialWave.length;
    this.phaseTransitionTimer = 0;
    this.captureProgress = 0;
    this.missionComplete = false;
    this.missionActive = false;
    this.showcaseMode = false;
    this.kills = 0;
    this.headshots = 0;
  }

  dispose(): void {
    this.reset();
  }

  private startPhase(phase: MissionPhase): void {
    this.phase = phase;
    const def = PHASE_DEFINITIONS[phase];
    this.phaseTotalEnemies = def.initialWave.length + def.reinforcementWave.length;
    this.pendingReinforcements = [...def.reinforcementWave];
    this.reinforceThreshold = def.reinforceThreshold;
    this.captureProgress = 0;

    for (const spec of def.initialWave) {
      const unit = this.spawnEnemy(spec.role, new THREE.Vector3(spec.x, spec.y, spec.z));
      if (phase > 1) {
        unit.alertImmediate();
      }
    }

    if (phase === 3) {
      this.createExtractionVisuals();
      this.physics?.createSensorVolume(
        EXTRACTION_SENSOR_ID,
        new THREE.Vector3(EXTRACTION_LZ_POS.x, 0.5, EXTRACTION_LZ_POS.z),
        EXTRACTION_LZ_RADIUS,
      );
    }

    this.events.emit('phase:changed', {
      phase,
      title: def.title,
      detail: def.detail,
    });
  }

  private spawnEnemy(role: EnemyRole, pos: THREE.Vector3): EnemyUnit {
    this.enemySerial += 1;
    const id = `op_${this.enemySerial}`;
    const unit = new EnemyUnit(id, role, pos, this.rng);
    this.scene.add(unit.group);
    this.enemies.push(unit);
    return unit;
  }

  private handleEnemyEliminated(
    enemy: EnemyUnit,
    headshot: boolean,
    explosive: boolean,
    weaponName: string,
  ): void {
    this.kills += 1;
    if (headshot) {
      this.headshots += 1;
    }

    const basePoints =
      enemy.role === 'breacher' ? 175 : enemy.role === 'marksman' ? 140 : 100;
    const totalPoints =
      basePoints + (headshot ? 50 : 0) + (explosive ? 35 : 0);

    const pos = enemy.getWorldPosition(new THREE.Vector3());

    this.events.emit('enemy:killed', {
      enemyId: enemy.id,
      role: enemy.role,
      headshot,
      explosive,
      position: pos,
      weaponName,
    });

    this.events.emit('killfeed:add', {
      killer: 'VANGUARD-1',
      victim: roleDisplayName(enemy.role),
      weapon: weaponName,
      headshot,
      explosive,
    });

    const popupLabel = headshot
      ? 'HEADSHOT ELIMINATION'
      : explosive
        ? 'EXPLOSIVE KILL'
        : enemy.role === 'breacher'
          ? 'HEAVY BREACHER DOWN'
          : 'HOSTILE ELIMINATED';

    this.events.emit('score:popup', {
      label: popupLabel,
      points: totalPoints,
      headshot,
    });

    // 35% tactical supply drop chance on kill
    if (this.rng() < DROP_CHANCE_ON_KILL) {
      const kind: 'armor' | 'ammo' = this.rng() < 0.52 ? 'armor' : 'ammo';
      this.spawnSupplyDrop(kind, new THREE.Vector3(pos.x, pos.y, pos.z));
    }
  }

  private spawnSupplyDrop(kind: 'armor' | 'ammo', pos: THREE.Vector3, rotY?: number): void {
    this.pickupSerial += 1;
    const id = `supply_${this.pickupSerial}`;
    const amount = kind === 'armor' ? 50 : 60;
    const assets = getSupplyAssets();

    const group = new THREE.Group();
    group.position.set(pos.x, pos.y, pos.z);
    group.rotation.y = rotY ?? ((this.pickupSerial * 1.17) % (Math.PI * 2)) - Math.PI;

    // 1 single grounded realistic military supply prop mesh resting FLUSH on y = 0 (1 draw call, 0 textures!)
    const body = new THREE.Mesh(
      kind === 'armor' ? assets.armorBodyGeo : assets.ammoBodyGeo,
      kind === 'armor' ? assets.armorMat : assets.ammoMat,
    );
    body.castShadow = true;
    body.receiveShadow = true;
    group.add(body);

    this.scene.add(group);
    this.physics?.createSensorVolume(
      id,
      new THREE.Vector3(pos.x, pos.y + 0.5, pos.z),
      PICKUP_COLLECT_RADIUS,
    );

    this.pickups.push({
      id,
      kind,
      amount,
      group,
      baseY: pos.y,
      position: pos.clone(),
      collected: false,
      popElapsed: 0,
    });
  }

  private updatePickups(
    dt: number,
    _elapsed: number,
    playerPos: THREE.Vector3,
    onPickupCollected: (kind: 'armor' | 'ammo', amount: number) => void,
    _reducedMotion: boolean,
  ): void {
    for (let i = this.pickups.length - 1; i >= 0; i -= 1) {
      const p = this.pickups[i];

      if (p.collected) {
        p.popElapsed += dt;
        const t = Math.min(1, p.popElapsed / PICKUP_POP_DURATION);
        // Clean grounded stow shrink without arcade float-up
        const scale = Math.max(0.01, 1 - t * t);
        p.group.position.y = p.baseY;
        p.group.scale.setScalar(scale);
        if (t >= 1) {
          this.scene.remove(p.group);
          p.group.clear();
          this.pickups.splice(i, 1);
        }
        continue;
      }

      // Grounded military supply props remain completely flush on y = 0 (zero bobbing/spinning/halos!)
      // Auto-collect within 1.8m
      const dx = playerPos.x - p.position.x;
      const dz = playerPos.z - p.position.z;
      const dy = Math.abs(playerPos.y - p.position.y);
      const inRange =
        (dx * dx + dz * dz <= PICKUP_COLLECT_RADIUS * PICKUP_COLLECT_RADIUS && dy <= 1.9) ||
        (this.physics?.isPointInsideSensor(p.id, playerPos) ?? false);

      if (inRange) {
        p.collected = true;
        p.popElapsed = 0;
        this.physics?.removeSensorVolume(p.id);
        onPickupCollected(p.kind, p.amount);
        this.events.emit('pickup:collected', { kind: p.kind, amount: p.amount });
      }
    }
  }

  private createExtractionVisuals(): void {
    this.removeExtractionVisuals();

    const group = new THREE.Group();
    group.position.copy(EXTRACTION_LZ_POS);

    // Red tactical flare canister on ground
    const canisterMat = new THREE.MeshStandardMaterial({
      color: 0x7c1c18,
      roughness: 0.45,
      metalness: 0.4,
    });
    const canister = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.055, 0.22, 10), canisterMat);
    canister.position.y = 0.11;
    canister.rotation.z = 0.25;
    group.add(canister);

    // Bright crimson flare tip glow
    this.lzFlareLightMat = new THREE.MeshBasicMaterial({
      color: 0xff2820,
      transparent: true,
      opacity: 0.95,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const flareCore = new THREE.Mesh(new THREE.SphereGeometry(0.14, 10, 8), this.lzFlareLightMat);
    flareCore.position.set(-0.03, 0.24, 0);
    group.add(flareCore);

    // Pulsing LZ perimeter ring on courtyard ground
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0xff2c22,
      transparent: true,
      opacity: 0.5,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(EXTRACTION_LZ_RADIUS - 0.16, EXTRACTION_LZ_RADIUS, 48),
      ringMat,
    );
    ring.rotation.x = -Math.PI * 0.5;
    ring.position.y = 0.035;
    group.add(ring);
    this.lzRingMesh = ring;

    // Rising crimson signal smoke column puffs
    const smokeGeo = new THREE.DodecahedronGeometry(0.42, 1);
    this.lzSmokePuffs = [];
    for (let i = 0; i < 8; i += 1) {
      const smokeMat = new THREE.MeshStandardMaterial({
        color: 0xb8221e,
        emissive: 0x5c110e,
        emissiveIntensity: 0.6,
        transparent: true,
        opacity: 0.32,
        roughness: 0.95,
        depthWrite: false,
      });
      const puff = new THREE.Mesh(smokeGeo, smokeMat);
      puff.userData.phaseOffset = i / 8;
      group.add(puff);
      this.lzSmokePuffs.push(puff);
    }

    this.scene.add(group);
    this.lzBeaconGroup = group;
  }

  private updateExtractionVisuals(_dt: number, elapsed: number, reducedMotion: boolean): void {
    if (this.lzRingMesh) {
      const pulse = 1 + (reducedMotion ? 0 : Math.sin(elapsed * 3.8) * 0.035);
      this.lzRingMesh.scale.setScalar(pulse);
    }
    if (this.lzFlareLightMat) {
      this.lzFlareLightMat.opacity = reducedMotion
        ? 0.85
        : 0.72 + Math.abs(Math.sin(elapsed * 18)) * 0.28;
    }

    for (let i = 0; i < this.lzSmokePuffs.length; i += 1) {
      const puff = this.lzSmokePuffs[i];
      const offset = (puff.userData.phaseOffset as number) ?? 0;
      const cycle = (elapsed * (reducedMotion ? 0.16 : 0.32) + offset) % 1;
      const height = 0.25 + cycle * 6.5;
      const driftX = Math.sin(cycle * Math.PI * 2 + i) * (0.25 + cycle * 0.9);
      const driftZ = Math.cos(cycle * Math.PI * 1.6 + i) * (0.18 + cycle * 0.7);
      puff.position.set(driftX, height, driftZ);
      puff.scale.setScalar(0.5 + cycle * 2.4);
      const mat = puff.material as THREE.MeshStandardMaterial;
      mat.opacity = Math.sin(cycle * Math.PI) * 0.36;
    }
  }

  private removeExtractionVisuals(): void {
    if (!this.lzBeaconGroup) return;
    this.scene.remove(this.lzBeaconGroup);
    disposeObject3D(this.lzBeaconGroup);
    this.lzBeaconGroup = null;
    this.lzRingMesh = null;
    this.lzSmokePuffs = [];
    this.lzFlareLightMat = null;
  }

  private countAliveEnemies(): number {
    let count = 0;
    for (const enemy of this.enemies) {
      if (enemy.alive) count += 1;
    }
    return count;
  }
}
