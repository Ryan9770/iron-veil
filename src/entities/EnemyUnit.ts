import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { EventBus } from '../core/EventBus';
import {
  COMPOUND_BOUNDS,
  type CoverNode,
  type EnemyRole,
  type SurfaceMaterialType,
} from '../types/contracts';
import { createSeededRandom } from '../utils/random';

export type HitZone = 'head' | 'torso' | 'limb';

export type ShowcasePoseKind =
  | 'crouch_lean'
  | 'firing_cover'
  | 'breacher_advance'
  | 'porch_aim'
  | 'marksman_laser'
  | 'blast_flinch';

interface RoleConfig {
  maxHp: number;
  maxArmor: number;
  moveSpeed: number;
  burstCount: number;
  burstInterval: number;
  cooldownMin: number;
  cooldownMax: number;
  shotDamage: number;
  accuracyBase: number;
  preferredMinRange: number;
  preferredMaxRange: number;
  telegraphDuration: number;
  scaleX: number;
  scaleY: number;
  scaleZ: number;
}

const ROLE_CONFIGS: Record<EnemyRole, RoleConfig> = {
  rifleman: {
    maxHp: 90,
    maxArmor: 20,
    moveSpeed: 3.85,
    burstCount: 3,
    burstInterval: 0.125,
    cooldownMin: 1.35,
    cooldownMax: 2.05,
    shotDamage: 8,
    accuracyBase: 0.52,
    preferredMinRange: 10,
    preferredMaxRange: 23,
    telegraphDuration: 0,
    scaleX: 1.0,
    scaleY: 1.0,
    scaleZ: 1.0,
  },
  breacher: {
    maxHp: 185,
    maxArmor: 80,
    moveSpeed: 3.35,
    burstCount: 2,
    burstInterval: 0.24,
    cooldownMin: 1.2,
    cooldownMax: 1.75,
    shotDamage: 14,
    accuracyBase: 0.58,
    preferredMinRange: 4.5,
    preferredMaxRange: 11.5,
    telegraphDuration: 0,
    scaleX: 1.09,
    scaleY: 1.05,
    scaleZ: 1.08,
  },
  marksman: {
    maxHp: 75,
    maxArmor: 10,
    moveSpeed: 3.1,
    burstCount: 1,
    burstInterval: 0.1,
    cooldownMin: 2.25,
    cooldownMax: 3.1,
    shotDamage: 26,
    accuracyBase: 0.72,
    preferredMinRange: 16,
    preferredMaxRange: 38,
    telegraphDuration: 0.85,
    scaleX: 0.97,
    scaleY: 1.0,
    scaleZ: 0.97,
  },
};

type AiState =
  | 'patrol_ready'
  | 'advance_cover'
  | 'in_cover'
  | 'peek_fire'
  | 'flank_push'
  | 'marksman_lock';

type MaterialZone = 'fabric' | 'armor' | 'gunmetal' | 'goggles';

const ZONE_UV_BOUNDS: Record<MaterialZone, [number, number]> = {
  fabric: [0.02, 0.23],
  armor: [0.27, 0.48],
  gunmetal: [0.52, 0.73],
  goggles: [0.77, 0.98],
};

const CORPSE_PERSIST_SECONDS = 5.0;
const CORPSE_FADE_SECONDS = 0.85;
const MUZZLE_FLASH_SECONDS = 0.06;
const LASER_FORWARD_Z = new THREE.Vector3(0, 0, 1);
const UP_Y = new THREE.Vector3(0, 1, 0);

// ============================================================================
// Static Shared Tactical Soldier Asset Cache (5 Draw Calls per Operator!)
//   - Exactly 2 shared procedural Canvas2D textures (albedo + packed PBR ORM)
//   - Exactly 4 shared static MeshStandardMaterials (torso, head, weapon/arms, legs)
//   - 5 merged rigid-bone BufferGeometries built ONCE per role and shared across
//     every spawned soldier (0 extra geometry/texture allocations on spawn!)
// ============================================================================

interface RoleClusterGeometries {
  torso: THREE.BufferGeometry;
  head: THREE.BufferGeometry;
  armWeapon: THREE.BufferGeometry;
  legLeft: THREE.BufferGeometry;
  legRight: THREE.BufferGeometry;
  muzzleLocalPos: THREE.Vector3;
  scopeLocalPos: THREE.Vector3;
}

interface EnemyRigAssetCache {
  fabricAlbedoTex: THREE.CanvasTexture;
  tacticalPbrTex: THREE.CanvasTexture;
  torsoMat: THREE.MeshStandardMaterial;
  headMat: THREE.MeshStandardMaterial;
  armWeaponMat: THREE.MeshStandardMaterial;
  legMat: THREE.MeshStandardMaterial;
  muzzleFlashGeo: THREE.BufferGeometry;
  muzzleFlashMat: THREE.MeshBasicMaterial;
  laserBeamGeo: THREE.BufferGeometry;
  scopeGlintGeo: THREE.BufferGeometry;
  roles: Partial<Record<EnemyRole, RoleClusterGeometries>>;
}

let sharedAssetCache: EnemyRigAssetCache | null = null;

function createSharedTextures(): {
  fabricAlbedoTex: THREE.CanvasTexture;
  tacticalPbrTex: THREE.CanvasTexture;
} {
  const rng = createSeededRandom(14107);
  const size = 256;

  // --- 1. Shared 4-Zone Tactical Fabric / Camo / Armor Albedo Modulator ---
  const albedoCanvas = document.createElement('canvas');
  albedoCanvas.width = size;
  albedoCanvas.height = size;
  const aCtx = albedoCanvas.getContext('2d')!;

  // Zone 0 [0..64]: Crisp Multicam / Ranger-Green ripstop camo break-up & MOLLE stitch contrast
  // (Balanced luminance around ~0.92 so vertex colors retain exact military palette without muddying!)
  aCtx.fillStyle = '#eceee8';
  aCtx.fillRect(0, 0, 64, size);
  // Layer 1: Medium organic Multicam arid-sage / Ranger-Green blotches
  for (let i = 0; i < 48; i += 1) {
    const cx = rng() * 64;
    const cy = rng() * size;
    const rx = 5 + rng() * 13;
    const ry = 3 + rng() * 9;
    const tone =
      rng() > 0.5
        ? 'rgba(182, 192, 172, 0.54)'
        : 'rgba(255, 252, 240, 0.50)';
    aCtx.fillStyle = tone;
    aCtx.beginPath();
    aCtx.ellipse(cx, cy, rx, ry, rng() * Math.PI, 0, Math.PI * 2);
    aCtx.fill();
  }
  // Layer 2: Sharper darker Multicam bark-olive / shadowed drab micro-breakup flecks
  for (let i = 0; i < 44; i += 1) {
    const cx = rng() * 64;
    const cy = rng() * size;
    const rx = 2.5 + rng() * 6.5;
    const ry = 1.8 + rng() * 4.5;
    aCtx.fillStyle = rng() > 0.35 ? 'rgba(130, 138, 122, 0.44)' : 'rgba(246, 244, 232, 0.46)';
    aCtx.beginPath();
    aCtx.ellipse(cx, cy, rx, ry, rng() * Math.PI, 0, Math.PI * 2);
    aCtx.fill();
  }
  // Crisp ripstop nylon crosshatch weave (4px base + 12px reinforced grid)
  aCtx.strokeStyle = 'rgba(148, 154, 142, 0.24)';
  aCtx.lineWidth = 1;
  for (let p = 0; p < size; p += 4) {
    aCtx.beginPath();
    aCtx.moveTo(0, p + 0.5);
    aCtx.lineTo(64, p + 0.5);
    aCtx.stroke();
  }
  for (let x = 0; x < 64; x += 4) {
    aCtx.beginPath();
    aCtx.moveTo(x + 0.5, 0);
    aCtx.lineTo(x + 0.5, size);
    aCtx.stroke();
  }
  // Horizontal PALS / MOLLE webbing shadow channels & bar-tack seam accents
  for (let y = 0; y < size; y += 18) {
    aCtx.fillStyle = 'rgba(84, 90, 80, 0.26)';
    aCtx.fillRect(0, y, 64, 2);
    aCtx.fillStyle = 'rgba(255, 255, 250, 0.20)';
    aCtx.fillRect(0, y + 2, 64, 1);
    for (let tx = 8; tx < 64; tx += 16) {
      aCtx.fillStyle = 'rgba(66, 72, 64, 0.32)';
      aCtx.fillRect(tx, y + 3, 2, 12);
    }
  }

  // Zone 1 [64..128]: Matte Kevlar / Polymer / FAST Helmet anti-glare micro-stipple & tactical edge grain
  aCtx.fillStyle = '#eff1ef';
  aCtx.fillRect(64, 0, 64, size);
  for (let i = 0; i < 520; i += 1) {
    const x = 64 + rng() * 62;
    const y = rng() * size;
    const v = 208 + Math.floor(rng() * 44);
    aCtx.fillStyle = `rgba(${v},${v},${v},0.38)`;
    aCtx.fillRect(x, y, 2, 2);
  }
  // Subtle matte composite scuff micro-lines
  for (let i = 0; i < 28; i += 1) {
    const x = 66 + rng() * 54;
    const y = rng() * size;
    const len = 4 + rng() * 10;
    aCtx.fillStyle = 'rgba(255, 255, 255, 0.22)';
    aCtx.fillRect(x, y, len, 1);
  }

  // Zone 2 [128..192]: Crisp CNC-brushed parkerized gunmetal, Wilcox NVG shroud & ballistic steel
  aCtx.fillStyle = '#edf0f4';
  aCtx.fillRect(128, 0, 64, size);
  for (let i = 0; i < 210; i += 1) {
    const y = rng() * size;
    const bright = rng() > 0.45;
    aCtx.fillStyle = bright
      ? `rgba(255,255,255,${(0.24 + rng() * 0.22).toFixed(2)})`
      : `rgba(154,162,172,${(0.24 + rng() * 0.20).toFixed(2)})`;
    aCtx.fillRect(128, y, 64, 1 + (rng() > 0.78 ? 1 : 0));
  }

  // Zone 3 [192..256]: Glossy dark-tinted anti-reflective polycarbonate goggles & Altyn ballistic glass
  const goggleGrad = aCtx.createLinearGradient(192, 0, 192, size);
  goggleGrad.addColorStop(0.0, '#ffffff');
  goggleGrad.addColorStop(0.32, '#eef5ff');
  goggleGrad.addColorStop(0.68, '#d2e2f4');
  goggleGrad.addColorStop(1.0, '#ffffff');
  aCtx.fillStyle = goggleGrad;
  aCtx.fillRect(192, 0, 64, size);

  const fabricAlbedoTex = new THREE.CanvasTexture(albedoCanvas);
  fabricAlbedoTex.colorSpace = THREE.SRGBColorSpace;
  fabricAlbedoTex.wrapS = THREE.ClampToEdgeWrapping;
  fabricAlbedoTex.wrapT = THREE.RepeatWrapping;
  fabricAlbedoTex.generateMipmaps = false;
  fabricAlbedoTex.minFilter = THREE.LinearFilter;
  fabricAlbedoTex.magFilter = THREE.LinearFilter;
  fabricAlbedoTex.needsUpdate = true;

  // --- 2. Shared 4-Zone Packed PBR Texture (R=Bump, G=Roughness, B=Metalness) ---
  const pbrCanvas = document.createElement('canvas');
  pbrCanvas.width = size;
  pbrCanvas.height = size;
  const pCtx = pbrCanvas.getContext('2d')!;
  const img = pCtx.createImageData(size, size);
  const data = img.data;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const idx = (y * size + x) * 4;
      const n = (rng() - 0.5) * 2;
      let rBump = 128;
      let gRough = 220;
      let bMetal = 12;

      if (x < 64) {
        // Zone 0: Crisp ripstop fabric weave & deeper Cordura PALS/MOLLE webbing channels
        const weave = ((x % 4 === 0 ? 1 : 0) + (y % 4 === 0 ? 1 : 0)) * 16;
        const reinforce = x % 12 === 0 || y % 12 === 0 ? 10 : 0;
        const molleGroove = y % 18 < 3 ? -26 : y % 18 === 3 ? 14 : 0;
        rBump = THREE.MathUtils.clamp(Math.round(122 + weave + reinforce + molleGroove + n * 10), 34, 232);
        gRough = THREE.MathUtils.clamp(Math.round(228 + (molleGroove < 0 ? 12 : 0) + n * 10), 206, 248); // roughness ~0.89
        bMetal = 8; // metalness ~0.03
      } else if (x < 128) {
        // Zone 1: Matte ballistic composite helmet / polymer / hard knee pads
        rBump = THREE.MathUtils.clamp(Math.round(128 + n * 15), 90, 166);
        gRough = THREE.MathUtils.clamp(Math.round(128 + n * 10), 110, 148); // roughness ~0.50
        bMetal = 58; // metalness ~0.23
      } else if (x < 192) {
        // Zone 2: Crisp brushed parkerized gunmetal, Wilcox NVG shroud & ballistic steel
        const brush = Math.sin(y * 1.15) * 9 + Math.cos(y * 2.7) * 4;
        rBump = THREE.MathUtils.clamp(Math.round(128 + brush + n * 6), 100, 156);
        gRough = THREE.MathUtils.clamp(Math.round(76 + n * 9), 60, 96); // roughness ~0.30 (crisp metallic edge catch!)
        bMetal = 212; // metalness ~0.83
      } else {
        // Zone 3: High-contrast glossy dark ballistic goggles & Altyn visor laminated glass
        rBump = 128; // optically smooth
        gRough = 23; // roughness = 0.09 (sharp overcast sky specular glint in ADS!)
        bMetal = 178; // metalness ~0.70 for crisp coated-polycarbonate sky specular reflection
      }

      data[idx] = rBump;
      data[idx + 1] = gRough;
      data[idx + 2] = bMetal;
      data[idx + 3] = 255;
    }
  }

  pCtx.putImageData(img, 0, 0);

  const tacticalPbrTex = new THREE.CanvasTexture(pbrCanvas);
  tacticalPbrTex.colorSpace = THREE.NoColorSpace;
  tacticalPbrTex.wrapS = THREE.ClampToEdgeWrapping;
  tacticalPbrTex.wrapT = THREE.RepeatWrapping;
  tacticalPbrTex.generateMipmaps = false;
  tacticalPbrTex.minFilter = THREE.LinearFilter;
  tacticalPbrTex.magFilter = THREE.LinearFilter;
  tacticalPbrTex.needsUpdate = true;

  return { fabricAlbedoTex, tacticalPbrTex };
}

/**
 * Accumulates multiple sculpted anatomical & tactical gear sub-parts into
 * one single merged BufferGeometry with baked linear vertex colors, subtle
 * vertical ambient occlusion, and packed 4-zone PBR UVs.
 */
class RigClusterBuilder {
  private readonly parts: THREE.BufferGeometry[] = [];
  private readonly tmpMat = new THREE.Matrix4();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpEuler = new THREE.Euler();
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpScale = new THREE.Vector3(1, 1, 1);
  private readonly tmpColor = new THREE.Color();
  private readonly tmpDir = new THREE.Vector3();
  private readonly tmpMid = new THREE.Vector3();

  addPart(
    rawGeo: THREE.BufferGeometry,
    hexColor: number,
    zone: MaterialZone,
    pos?: [number, number, number],
    rot?: [number, number, number],
    scale?: [number, number, number],
    aoBottom = 0.88,
    aoTop = 1.02,
  ): void {
    const geo = rawGeo.index ? rawGeo.toNonIndexed() : rawGeo.clone();
    rawGeo.dispose();

    if (!geo.attributes.normal) {
      geo.computeVertexNormals();
    }

    const posAttr = geo.attributes.position;
    const count = posAttr.count;

    // Ensure clean UV attribute mapped strictly inside the chosen PBR material zone
    const [uMin, uMax] = ZONE_UV_BOUNDS[zone];
    const uvAttr = geo.attributes.uv;
    const cleanUv = new Float32Array(count * 2);
    if (uvAttr) {
      for (let i = 0; i < count; i += 1) {
        const u = THREE.MathUtils.clamp(uvAttr.getX(i), 0, 1);
        const v = THREE.MathUtils.clamp(uvAttr.getY(i), 0, 1);
        cleanUv[i * 2] = uMin + u * (uMax - uMin);
        cleanUv[i * 2 + 1] = 0.02 + v * 0.96;
      }
    } else {
      for (let i = 0; i < count; i += 1) {
        cleanUv[i * 2] = (uMin + uMax) * 0.5;
        cleanUv[i * 2 + 1] = 0.5;
      }
    }
    geo.setAttribute('uv', new THREE.BufferAttribute(cleanUv, 2));

    // Apply local transform BEFORE computing vertical AO so gradients sit naturally in bone space
    if (pos || rot || scale) {
      this.tmpPos.set(pos ? pos[0] : 0, pos ? pos[1] : 0, pos ? pos[2] : 0);
      this.tmpEuler.set(rot ? rot[0] : 0, rot ? rot[1] : 0, rot ? rot[2] : 0, 'YXZ');
      this.tmpQuat.setFromEuler(this.tmpEuler);
      this.tmpScale.set(scale ? scale[0] : 1, scale ? scale[1] : 1, scale ? scale[2] : 1);
      this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
      geo.applyMatrix4(this.tmpMat);
    }

    // Compute subtle baked vertical micro-AO for grounded photographic depth
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < count; i += 1) {
      const y = posAttr.getY(i);
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const spanY = Math.max(0.001, maxY - minY);

    this.tmpColor.setHex(hexColor);
    const colors = new Float32Array(count * 3);
    for (let i = 0; i < count; i += 1) {
      const t = (posAttr.getY(i) - minY) / spanY;
      const shade = aoBottom + (aoTop - aoBottom) * t;
      colors[i * 3] = Math.min(1, this.tmpColor.r * shade);
      colors[i * 3 + 1] = Math.min(1, this.tmpColor.g * shade);
      colors[i * 3 + 2] = Math.min(1, this.tmpColor.b * shade);
    }
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));

    // Keep strictly position, normal, uv, color so mergeGeometries never fails
    for (const key of Object.keys(geo.attributes)) {
      if (key !== 'position' && key !== 'normal' && key !== 'uv' && key !== 'color') {
        geo.deleteAttribute(key);
      }
    }

    this.parts.push(geo);
  }

  addBox(
    w: number,
    h: number,
    d: number,
    hexColor: number,
    zone: MaterialZone,
    pos?: [number, number, number],
    rot?: [number, number, number],
    aoBottom = 0.88,
    aoTop = 1.02,
  ): void {
    this.addPart(new THREE.BoxGeometry(w, h, d), hexColor, zone, pos, rot, undefined, aoBottom, aoTop);
  }

  addLimbSegment(
    p0: [number, number, number],
    p1: [number, number, number],
    radiusStart: number,
    radiusEnd: number,
    radialSegments: number,
    hexColor: number,
    zone: MaterialZone,
    aoBottom = 0.86,
    aoTop = 1.02,
  ): void {
    const start = new THREE.Vector3(p0[0], p0[1], p0[2]);
    const end = new THREE.Vector3(p1[0], p1[1], p1[2]);
    this.tmpDir.subVectors(end, start);
    const len = this.tmpDir.length();
    if (len < 1e-4) return;

    this.tmpMid.addVectors(start, end).multiplyScalar(0.5);
    const dir = this.tmpDir.divideScalar(len);
    this.tmpQuat.setFromUnitVectors(UP_Y, dir);
    this.tmpEuler.setFromQuaternion(this.tmpQuat, 'YXZ');

    // CylinderGeometry has +Y = top (radiusTop) -> maps to p1 (end)
    const cyl = new THREE.CylinderGeometry(radiusEnd, radiusStart, len, radialSegments);
    this.addPart(
      cyl,
      hexColor,
      zone,
      [this.tmpMid.x, this.tmpMid.y, this.tmpMid.z],
      [this.tmpEuler.x, this.tmpEuler.y, this.tmpEuler.z],
      undefined,
      aoBottom,
      aoTop,
    );
  }

  build(): THREE.BufferGeometry {
    const merged = mergeGeometries(this.parts, false);
    for (const p of this.parts) {
      p.dispose();
    }
    this.parts.length = 0;

    if (!merged) {
      throw new Error('EnemyUnit: Failed to merge tactical soldier cluster geometry');
    }
    merged.computeBoundingSphere();
    return merged;
  }
}

interface RolePalette {
  uniform: number;
  uniformDark: number;
  carrier: number;
  pouch: number;
  armor: number;
  armorEdge: number;
  helmet: number;
  balaclava: number;
  boot: number;
  gunmetal: number;
  gunPolymer: number;
  goggleLens: number;
  patch: number;
}

function getRolePalette(role: EnemyRole): RolePalette {
  if (role === 'breacher') {
    // Heavy Breacher: Lifted Urban Wolf-Grey / Olive-Charcoal SAPI armor + Coyote pouches (ZERO crushed black!)
    return {
      uniform: 0x515a60,
      uniformDark: 0x3f474d,
      carrier: 0x464e56,
      pouch: 0x766c57,
      armor: 0x3e464f,
      armorEdge: 0x8793a0,
      helmet: 0x535d66,
      balaclava: 0x2c3238,
      boot: 0x3c4044,
      gunmetal: 0x383f47,
      gunPolymer: 0x4a525a,
      goggleLens: 0x20354c,
      patch: 0x8e866d,
    };
  }
  if (role === 'marksman') {
    // Recon Marksman: Ranger Green fatigues + muted Coyote/Khaki sniper hood cloak + matte olive FAST helmet
    return {
      uniform: 0x55604d,
      uniformDark: 0x424c3b,
      carrier: 0x726954,
      pouch: 0x544d3b,
      armor: 0x444c49,
      armorEdge: 0x828e88,
      helmet: 0x5d6658,
      balaclava: 0x2e3336,
      boot: 0x484339,
      gunmetal: 0x363d43,
      gunPolymer: 0x485049,
      goggleLens: 0x1b2c40,
      patch: 0x8a8368,
    };
  }
  // Rifleman: Ranger Green / Multicam-drab combat shirt + Coyote Tan SAPI carrier + shaded mag pouches + olive FAST helmet
  return {
    uniform: 0x586250,
    uniformDark: 0x454f3f,
    carrier: 0x766d57,
    pouch: 0x5b513d,
    armor: 0x454d55,
    armorEdge: 0x85909b,
    helmet: 0x5d6658,
    balaclava: 0x2e3338,
    boot: 0x4c4438,
    gunmetal: 0x363c44,
    gunPolymer: 0x464d54,
    goggleLens: 0x1b2b3e,
    patch: 0x928768,
  };
}

function buildRoleClusterGeometries(role: EnemyRole): RoleClusterGeometries {
  const pal = getRolePalette(role);
  const isBreacher = role === 'breacher';
  const isMarksman = role === 'marksman';

  // =========================================================================
  // 1. TORSO CLUSTER (Pelvis + Battle Belt + Sculpted V-Torso + MOLLE Rig)
  // =========================================================================
  const torsoB = new RigClusterBuilder();

  // Contoured anatomical pelvis & hip junction (seamlessly meets legs at y = -0.06)
  torsoB.addPart(
    new THREE.CylinderGeometry(0.158, 0.148, 0.16, 12),
    pal.uniformDark,
    'fabric',
    [0, -0.02, 0],
    undefined,
    [1.12, 1.0, 0.76],
    0.82,
    0.96,
  );

  // Tactical Cobra Duty Belt + rear dump pouch + IFAK med pouch
  torsoB.addPart(
    new THREE.CylinderGeometry(0.168, 0.168, 0.052, 12),
    pal.armor,
    'armor',
    [0, 0.02, 0],
    undefined,
    [1.14, 1.0, 0.78],
  );
  torsoB.addBox(0.058, 0.044, 0.026, pal.gunmetal, 'gunmetal', [0, 0.02, 0.132]);
  torsoB.addBox(0.105, 0.125, 0.072, pal.pouch, 'fabric', [0.13, -0.015, -0.13]);
  torsoB.addBox(0.095, 0.11, 0.065, pal.carrier, 'fabric', [-0.115, -0.005, -0.132]);
  torsoB.addBox(0.045, 0.095, 0.055, pal.pouch, 'fabric', [0.185, 0.015, 0.025]);

  // Athletic sculpted human torso with sloped trapezius shoulders (LatheGeometry!)
  const torsoProfile: THREE.Vector2[] = [
    new THREE.Vector2(0.145, 0.01),
    new THREE.Vector2(0.152, 0.10),
    new THREE.Vector2(0.172, 0.22),
    new THREE.Vector2(0.194, 0.36),
    new THREE.Vector2(0.184, 0.42),
    new THREE.Vector2(0.128, 0.475),
    new THREE.Vector2(0.072, 0.505),
  ];
  torsoB.addPart(
    new THREE.LatheGeometry(torsoProfile, 14),
    pal.uniform,
    'fabric',
    [0, 0, 0],
    undefined,
    [1.08, 1.0, 0.72],
    0.84,
    1.03,
  );

  // Sculpted SAPI/JPC Ballistic Plate Carrier (chamfered upper chest + main front/back plates)
  torsoB.addBox(0.30, 0.235, 0.062, pal.carrier, 'fabric', [0, 0.215, 0.115], undefined, 0.88, 1.02);
  torsoB.addPart(
    new THREE.CylinderGeometry(0.108, 0.152, 0.115, 4),
    pal.carrier,
    'fabric',
    [0, 0.37, 0.108],
    [0, Math.PI * 0.25, 0],
    [1.36, 1.0, 0.38],
    0.92,
    1.04,
  );
  torsoB.addBox(0.29, 0.26, 0.058, pal.carrier, 'fabric', [0, 0.23, -0.112], undefined, 0.86, 1.0);
  torsoB.addPart(
    new THREE.CylinderGeometry(0.102, 0.146, 0.105, 4),
    pal.carrier,
    'fabric',
    [0, 0.385, -0.105],
    [0, Math.PI * 0.25, 0],
    [1.34, 1.0, 0.36],
  );

  // Side MOLLE cummerbund + ergonomic padded shoulder straps
  for (const side of [-1, 1]) {
    torsoB.addBox(0.055, 0.165, 0.225, pal.carrier, 'fabric', [side * 0.172, 0.155, 0], undefined, 0.84, 0.98);
    torsoB.addBox(0.074, 0.042, 0.22, pal.pouch, 'fabric', [side * 0.118, 0.445, -0.004], [0, 0, -side * 0.22]);
    // Shoulder buckle clip
    torsoB.addBox(0.044, 0.032, 0.036, pal.armor, 'armor', [side * 0.115, 0.415, 0.118]);
  }

  // 3 Front AR Magazine Pouches + crisp dark-outlined MOLLE recess + exposed matte polymer PMAG lips
  // Dark shadow backing placard creates razor-sharp pouch separation when zoomed in ADS
  torsoB.addBox(0.258, 0.146, 0.014, pal.balaclava, 'fabric', [0, 0.156, 0.144], undefined, 0.72, 0.88);
  for (let m = -1; m <= 1; m += 1) {
    // Crisp dark outline seam behind each mag pouch
    torsoB.addBox(0.074, 0.138, 0.044, pal.balaclava, 'fabric', [m * 0.084, 0.155, 0.156], undefined, 0.74, 0.90);
    // Raised Cordura mag pouch cell
    torsoB.addBox(0.066, 0.128, 0.052, pal.pouch, 'fabric', [m * 0.084, 0.156, 0.168], undefined, 0.80, 1.05);
    // Exposed matte polymer PMAG lip + subtle dark retention bungee tab
    torsoB.addBox(0.048, 0.036, 0.032, pal.gunPolymer, 'armor', [m * 0.084, 0.233, 0.168], [0.08, 0, 0]);
    torsoB.addBox(0.018, 0.016, 0.038, pal.balaclava, 'armor', [m * 0.084, 0.244, 0.169]);
    // High-contrast horizontal PALS MOLLE webbing straps across each pouch
    torsoB.addBox(0.070, 0.018, 0.056, pal.balaclava, 'fabric', [m * 0.084, 0.136, 0.170], undefined, 0.72, 0.88);
    torsoB.addBox(0.070, 0.017, 0.056, pal.carrier, 'fabric', [m * 0.084, 0.174, 0.170], undefined, 0.90, 1.06);
    torsoB.addBox(0.070, 0.014, 0.056, pal.balaclava, 'fabric', [m * 0.084, 0.204, 0.170], undefined, 0.74, 0.90);
  }
  // Upper chest horizontal PALS MOLLE webbing bands
  torsoB.addBox(0.245, 0.014, 0.016, pal.balaclava, 'fabric', [0, 0.272, 0.146], undefined, 0.74, 0.90);
  torsoB.addBox(0.215, 0.014, 0.016, pal.balaclava, 'fabric', [0, 0.302, 0.145], undefined, 0.74, 0.90);

  // Upper chest admin pouch + dark-framed subdued Velcro unit/flag patch + PTT radio switch
  torsoB.addBox(0.152, 0.072, 0.022, pal.pouch, 'fabric', [0, 0.326, 0.149], undefined, 0.84, 1.02);
  torsoB.addBox(0.082, 0.046, 0.014, pal.balaclava, 'fabric', [0.008, 0.332, 0.160], undefined, 0.78, 0.92);
  torsoB.addBox(0.072, 0.036, 0.014, pal.patch, 'fabric', [0.008, 0.332, 0.165], undefined, 0.94, 1.06);
  torsoB.addBox(0.028, 0.018, 0.014, pal.uniformDark, 'fabric', [-0.012, 0.339, 0.168], undefined, 0.86, 0.98);
  torsoB.addBox(0.034, 0.048, 0.030, pal.armor, 'armor', [0.106, 0.356, 0.134]);

  // Rear hydration pack + PRC-152 tactical radio + whip antenna
  torsoB.addBox(0.155, 0.255, 0.066, pal.pouch, 'fabric', [0.048, 0.23, -0.172], undefined, 0.86, 1.0);
  torsoB.addBox(0.078, 0.165, 0.062, pal.armor, 'armor', [-0.102, 0.25, -0.174]);
  torsoB.addPart(
    new THREE.CylinderGeometry(0.0038, 0.0055, 0.42, 6),
    pal.gunmetal,
    'gunmetal',
    [-0.112, 0.505, -0.184],
    [-0.12, 0, 0.05],
  );

  // Role-specific grounded military armor / recon cloak silhouettes
  if (isBreacher) {
    // Heavy ballistic throat gorget collar
    torsoB.addPart(
      new THREE.CylinderGeometry(0.118, 0.158, 0.095, 12),
      pal.armor,
      'armor',
      [0, 0.465, 0.008],
      undefined,
      [1.06, 1.0, 0.96],
    );
    // Heavy pelvic / groin ballistic protector flap
    torsoB.addBox(0.20, 0.145, 0.034, pal.armor, 'armor', [0, 0.025, 0.148], [0.12, 0, 0]);
    // Contoured rounded deltoid ballistic shoulder pauldrons (dark charcoal matte — NO neon stripes!)
    for (const side of [-1, 1]) {
      torsoB.addPart(
        new THREE.CylinderGeometry(0.098, 0.114, 0.185, 10, 1, false, -Math.PI * 0.46, Math.PI * 0.92),
        pal.armor,
        'armor',
        [side * 0.182, 0.37, 0.0],
        [-0.24, side > 0 ? Math.PI * 0.5 : -Math.PI * 0.5, 0],
        [1.04, 1.0, 0.92],
        0.84,
        1.04,
      );
      // Subtle matte steel retention strap & dark slate webbing (grounded military detail)
      torsoB.addBox(0.032, 0.135, 0.052, pal.pouch, 'fabric', [side * 0.262, 0.358, 0.0], [0, 0, -side * 0.22]);
      torsoB.addBox(0.024, 0.026, 0.06, pal.armorEdge, 'gunmetal', [side * 0.268, 0.388, 0.0], [0, 0, -side * 0.22]);
    }
  } else if (isMarksman) {
    // Draped reconnaissance sniper shoulder mantle & layered hood cape
    torsoB.addPart(
      new THREE.ConeGeometry(0.31, 0.26, 12, 1, false),
      pal.carrier,
      'fabric',
      [0, 0.38, -0.015],
      undefined,
      [1.02, 1.0, 0.84],
      0.84,
      1.02,
    );
    torsoB.addBox(0.34, 0.36, 0.028, pal.uniformDark, 'fabric', [0, 0.19, -0.195], [0.11, 0, 0], 0.82, 0.98);
    torsoB.addBox(0.27, 0.26, 0.024, pal.carrier, 'fabric', [0, 0.27, -0.212], [0.16, 0, 0], 0.86, 1.0);
  }

  const torso = torsoB.build();

  // =========================================================================
  // 2. HEAD CLUSTER (Balaclava + FAST/Altyn Helmet + Comms + Dark Glossy Goggles)
  // =========================================================================
  const headB = new RigClusterBuilder();

  // Neck + folded balaclava gaiter collar
  headB.addPart(new THREE.CylinderGeometry(0.056, 0.068, 0.095, 10), pal.balaclava, 'fabric', [0, 0.038, 0]);
  headB.addPart(new THREE.CylinderGeometry(0.072, 0.078, 0.038, 10), pal.uniformDark, 'fabric', [0, 0.012, 0]);

  // Anatomically proportioned balaclava-clad human skull + jawline + subtle nose ridge
  headB.addPart(
    new THREE.SphereGeometry(0.105, 14, 10),
    pal.balaclava,
    'fabric',
    [0, 0.15, 0],
    undefined,
    [0.92, 1.08, 1.02],
    0.85,
    1.0,
  );
  headB.addPart(
    new THREE.SphereGeometry(0.068, 10, 8),
    pal.balaclava,
    'fabric',
    [0, 0.092, 0.024],
    undefined,
    [0.86, 0.82, 0.92],
    0.82,
    0.96,
  );
  headB.addBox(0.024, 0.036, 0.026, pal.balaclava, 'fabric', [0, 0.136, 0.102], [-0.18, 0, 0]);

  if (isBreacher) {
    // Heavy Altyn / Rys-T full-cut ballistic titanium helmet
    headB.addPart(
      new THREE.SphereGeometry(0.135, 16, 12, 0, Math.PI * 2, 0, Math.PI * 0.66),
      pal.helmet,
      'armor',
      [0, 0.168, -0.008],
      undefined,
      [1.02, 1.04, 1.08],
      0.86,
      1.04,
    );
    // Helmet lower armored rim collar
    headB.addPart(
      new THREE.CylinderGeometry(0.134, 0.138, 0.055, 14),
      pal.helmet,
      'armor',
      [0, 0.128, -0.014],
      undefined,
      [1.0, 1.0, 1.04],
    );
    // Heavy matte dark steel Altyn face shield (curved armor plate + side hinges)
    headB.addPart(
      new THREE.CylinderGeometry(0.136, 0.130, 0.162, 14, 1, true, -Math.PI * 0.37, Math.PI * 0.74),
      pal.armor,
      'gunmetal',
      [0, 0.144, 0.012],
      undefined,
      [1.0, 1.0, 1.0],
      0.84,
      1.04,
    );
    // Subtle brushed steel visor slit housing + crisp dark shadow recess (ZERO glowing strips!)
    headB.addBox(0.154, 0.048, 0.018, pal.armorEdge, 'gunmetal', [0, 0.16, 0.142], undefined, 0.92, 1.08);
    headB.addBox(0.140, 0.034, 0.016, pal.balaclava, 'gunmetal', [0, 0.16, 0.145], undefined, 0.76, 0.90);
    // Recessed high-contrast glossy laminated ballistic glass viewing slit catching sky specular glint!
    headB.addBox(0.132, 0.026, 0.014, pal.goggleLens, 'goggles', [0, 0.16, 0.150], undefined, 0.96, 1.08);
    // Side visor hinge bolts + short helmet comms stub
    for (const side of [-1, 1]) {
      headB.addPart(
        new THREE.CylinderGeometry(0.022, 0.022, 0.024, 8),
        pal.armorEdge,
        'gunmetal',
        [side * 0.136, 0.172, 0.012],
        [0, 0, Math.PI * 0.5],
      );
    }
    headB.addPart(
      new THREE.CylinderGeometry(0.005, 0.006, 0.11, 6),
      pal.gunmetal,
      'gunmetal',
      [0.126, 0.22, -0.055],
      [-0.18, 0, -0.15],
    );
  } else {
    // Ops-Core FAST high-cut ballistic helmet dome
    headB.addPart(
      new THREE.SphereGeometry(0.126, 16, 12, 0, Math.PI * 2, 0, Math.PI * 0.58),
      pal.helmet,
      'armor',
      [0, 0.166, -0.008],
      undefined,
      [0.98, 1.02, 1.08],
      0.88,
      1.04,
    );
    // Flared rear helmet occiput shell & counterweight pouch
    headB.addPart(
      new THREE.CylinderGeometry(0.118, 0.125, 0.068, 12, 1, false, Math.PI * 0.62, Math.PI * 0.76),
      pal.helmet,
      'armor',
      [0, 0.132, -0.015],
    );
    headB.addBox(0.07, 0.044, 0.028, pal.pouch, 'fabric', [0, 0.152, -0.132]);

    // Crisp CNC brushed-metal Wilcox L4G24 NVG shroud mount & stowed dual PVS-31 night-vision tubes
    headB.addBox(0.056, 0.058, 0.026, pal.armorEdge, 'gunmetal', [0, 0.226, 0.125], [-0.14, 0, 0], 0.92, 1.08);
    headB.addBox(0.036, 0.038, 0.016, pal.balaclava, 'gunmetal', [0, 0.226, 0.135], [-0.14, 0, 0], 0.78, 0.92);
    headB.addBox(0.030, 0.024, 0.038, pal.armorEdge, 'gunmetal', [0, 0.246, 0.138], [-0.1, 0, 0], 0.92, 1.08);
    for (const side of [-1, 1]) {
      headB.addPart(
        new THREE.CylinderGeometry(0.015, 0.016, 0.064, 8),
        pal.gunmetal,
        'gunmetal',
        [side * 0.025, 0.268, 0.124],
        [Math.PI * 0.28, 0, 0],
      );
      headB.addPart(
        new THREE.CylinderGeometry(0.013, 0.013, 0.01, 8),
        pal.goggleLens,
        'goggles',
        [side * 0.025, 0.288, 0.148],
        [Math.PI * 0.28, 0, 0],
        undefined,
        0.96,
        1.08,
      );
      // Side ARC rails & Peltor ComTac active comms headset ear cups
      headB.addBox(0.018, 0.028, 0.108, pal.armor, 'armor', [side * 0.12, 0.184, 0.004]);
      headB.addPart(
        new THREE.CylinderGeometry(0.04, 0.04, 0.034, 10),
        pal.armor,
        'armor',
        [side * 0.115, 0.14, -0.004],
        [0, 0, Math.PI * 0.5],
      );
    }
    // Slim comms boom mic curving along left cheek
    headB.addLimbSegment([0.112, 0.128, 0.012], [0.056, 0.104, 0.095], 0.004, 0.006, 5, pal.gunmetal, 'gunmetal');

    if (isMarksman) {
      // Draped sniper recon hood cowl framing helmet
      headB.addPart(
        new THREE.SphereGeometry(0.142, 14, 10, 0, Math.PI * 2, 0, Math.PI * 0.68),
        pal.carrier,
        'fabric',
        [0, 0.168, -0.018],
        undefined,
        [1.02, 1.0, 1.12],
        0.84,
        1.02,
      );
      // Sleek matte-black ballistic shooting glasses (dark glossy tinted lens, ZERO glow!)
      headB.addBox(0.146, 0.012, 0.022, pal.armor, 'armor', [0, 0.174, 0.106]);
      headB.addPart(
        new THREE.CylinderGeometry(0.106, 0.106, 0.032, 12, 1, true, -Math.PI * 0.26, Math.PI * 0.52),
        pal.goggleLens,
        'goggles',
        [0, 0.158, 0.014],
        undefined,
        undefined,
        0.95,
        1.05,
      );
    } else {
      // Rifleman: Wraparound Oakley / ESS ballistic goggles catching realistic overcast sky reflections
      headB.addPart(
        new THREE.CylinderGeometry(0.112, 0.112, 0.056, 12, 1, true, -Math.PI * 0.3, Math.PI * 0.6),
        pal.armor,
        'armor',
        [0, 0.16, 0.012],
      );
      headB.addPart(
        new THREE.CylinderGeometry(0.115, 0.115, 0.04, 12, 1, true, -Math.PI * 0.27, Math.PI * 0.54),
        pal.goggleLens,
        'goggles',
        [0, 0.16, 0.014],
        undefined,
        undefined,
        0.95,
        1.05,
      );
      // Matte goggle retention strap wrapping helmet
      headB.addPart(
        new THREE.CylinderGeometry(0.129, 0.129, 0.026, 14, 1, true),
        pal.armor,
        'fabric',
        [0, 0.164, -0.008],
      );
    }
  }

  const head = headB.build();

  // =========================================================================
  // 3. ARM & WEAPON CLUSTER (Combat-Ready Shouldered Carbine + Articulated Arms)
  //    Coordinate frame: weaponArmPivot at torsoPivot + (0, 0.40, 0.04)
  // =========================================================================
  const armB = new RigClusterBuilder();

  // Anatomical joint coordinates: Right (-X) on trigger, Left (+X) cradling handguard
  // Raised into authentic shoulder cheek-weld pocket so optics align right under jawline!
  const rShoulder: [number, number, number] = [-0.205, -0.012, -0.02];
  const rElbow: [number, number, number] = [-0.228, -0.142, 0.095];
  const rWrist: [number, number, number] = [-0.102, -0.052, 0.236];

  const lShoulder: [number, number, number] = [0.205, -0.012, -0.02];
  const lElbow: [number, number, number] = [0.136, -0.128, 0.246];
  const lWrist: [number, number, number] = [-0.064, -0.016, 0.556];

  // Rounded deltoid shoulder caps
  armB.addPart(new THREE.SphereGeometry(0.066, 10, 8), pal.uniform, 'fabric', rShoulder);
  armB.addPart(new THREE.SphereGeometry(0.066, 10, 8), pal.uniform, 'fabric', lShoulder);

  // Upper arms (biceps)
  armB.addLimbSegment(rShoulder, rElbow, 0.06, 0.05, 8, pal.uniform, 'fabric');
  armB.addLimbSegment(lShoulder, lElbow, 0.06, 0.05, 8, pal.uniform, 'fabric');

  // Elbows + matte hard-shell elbow pads
  armB.addPart(new THREE.SphereGeometry(0.05, 8, 6), pal.uniformDark, 'fabric', rElbow);
  armB.addPart(new THREE.SphereGeometry(0.05, 8, 6), pal.uniformDark, 'fabric', lElbow);
  armB.addBox(0.056, 0.064, 0.036, pal.armor, 'armor', [rElbow[0] - 0.018, rElbow[1] - 0.02, rElbow[2] - 0.022]);
  armB.addBox(0.056, 0.064, 0.036, pal.armor, 'armor', [lElbow[0] + 0.018, lElbow[1] - 0.02, lElbow[2] - 0.022]);

  // Forearms (Breacher gets armored bracer cuff)
  const forearmZone: MaterialZone = isBreacher ? 'armor' : 'fabric';
  const forearmCol = isBreacher ? pal.armor : pal.uniform;
  armB.addLimbSegment(rElbow, rWrist, 0.048, 0.038, 8, forearmCol, forearmZone);
  armB.addLimbSegment(lElbow, lWrist, 0.048, 0.038, 8, forearmCol, forearmZone);

  // Gloved tactical hands (Mechanix-style dark charcoal gloves gripping pistol grip & handguard)
  armB.addBox(0.052, 0.062, 0.068, pal.boot, 'armor', [-0.098, -0.046, 0.246]);
  armB.addBox(0.056, 0.058, 0.072, pal.boot, 'armor', [-0.074, -0.008, 0.576]);

  // Subdued tactical upper-sleeve Velcro unit/flag patch accents (dark Velcro backing + muted flag canton/bars!)
  // Right deltoid sleeve patch (-X)
  armB.addBox(0.014, 0.056, 0.050, pal.balaclava, 'fabric', [-0.262, -0.062, 0.028], undefined, 0.78, 0.92);
  armB.addBox(0.014, 0.044, 0.040, pal.patch, 'fabric', [-0.266, -0.062, 0.028], undefined, 0.94, 1.06);
  armB.addBox(0.014, 0.020, 0.018, pal.uniformDark, 'fabric', [-0.269, -0.052, 0.037], undefined, 0.84, 0.96);
  armB.addBox(0.014, 0.008, 0.036, pal.uniformDark, 'fabric', [-0.269, -0.072, 0.028], undefined, 0.84, 0.96);
  // Left deltoid sleeve patch (+X)
  armB.addBox(0.014, 0.056, 0.050, pal.balaclava, 'fabric', [0.244, -0.058, 0.068], undefined, 0.78, 0.92);
  armB.addBox(0.014, 0.044, 0.040, pal.patch, 'fabric', [0.248, -0.058, 0.068], undefined, 0.94, 1.06);
  armB.addBox(0.014, 0.020, 0.018, pal.uniformDark, 'fabric', [0.251, -0.048, 0.077], undefined, 0.84, 0.96);
  armB.addBox(0.014, 0.008, 0.036, pal.uniformDark, 'fabric', [0.251, -0.068, 0.068], undefined, 0.84, 0.96);

  // --- Detailed Matte-Black Tactical Firearm Shouldered Firmly in Right Cheek-Weld Pocket ---
  // Rifle base origin: wx = -0.096, wy = +0.022, wz = 0.27, angled slightly inward (+0.05 rad yaw)
  const wx = -0.096;
  const wy = 0.022;
  const wz = 0.27;
  const gunYaw = 0.05;
  const sinY = Math.sin(gunYaw);
  const cosY = Math.cos(gunYaw);
  const gunPos = (lx: number, ly: number, lz: number): [number, number, number] => [
    wx + lx * cosY + lz * sinY,
    wy + ly,
    wz - lx * sinY + lz * cosY,
  ];

  // Upper & lower receiver
  armB.addBox(0.046, 0.078, 0.27, pal.gunmetal, 'gunmetal', gunPos(0, 0, 0.04), [0, gunYaw, 0]);
  // Buffer tube + Crane collapsible buttstock tucked snugly into right shoulder
  armB.addPart(
    new THREE.CylinderGeometry(0.017, 0.017, 0.16, 8),
    pal.gunmetal,
    'gunmetal',
    gunPos(0, 0.012, -0.155),
    [Math.PI * 0.5, gunYaw, 0],
  );
  armB.addBox(0.04, 0.096, 0.15, pal.gunPolymer, 'armor', gunPos(0, -0.01, -0.205), [0, gunYaw, 0]);
  // Pistol grip
  armB.addBox(0.034, 0.105, 0.046, pal.gunPolymer, 'armor', gunPos(0, -0.072, -0.03), [0.24, gunYaw, 0]);

  // Handguard rail
  const railLen = isMarksman ? 0.34 : isBreacher ? 0.20 : 0.26;
  armB.addBox(0.048, 0.056, railLen, pal.gunPolymer, 'gunmetal', gunPos(0, 0.008, 0.175 + railLen * 0.5), [
    0,
    gunYaw,
    0,
  ]);

  // Angled / vertical tactical foregrip where left hand sits
  armB.addBox(0.03, 0.072, 0.034, pal.gunPolymer, 'armor', gunPos(0, -0.046, 0.305), [-0.14, gunYaw, 0]);

  // Barrel & muzzle assembly
  const barrelLen = isMarksman ? 0.38 : isBreacher ? 0.18 : 0.26;
  const barrelRadius = isBreacher ? 0.016 : 0.011;
  const barrelCenterZ = 0.175 + railLen + barrelLen * 0.5 - 0.03;
  armB.addPart(
    new THREE.CylinderGeometry(barrelRadius, barrelRadius * 1.1, barrelLen, 8),
    pal.gunmetal,
    'gunmetal',
    gunPos(0, 0.012, barrelCenterZ),
    [Math.PI * 0.5, gunYaw, 0],
  );

  let muzzleLocalZ = 0.175 + railLen + barrelLen - 0.03;
  if (isMarksman) {
    // Full-length matte-black cylindrical suppressor
    armB.addPart(
      new THREE.CylinderGeometry(0.02, 0.02, 0.22, 10),
      pal.gunPolymer,
      'gunmetal',
      gunPos(0, 0.012, muzzleLocalZ + 0.095),
      [Math.PI * 0.5, gunYaw, 0],
    );
    // Folded under-barrel bipod legs
    for (const bSide of [-1, 1]) {
      armB.addPart(
        new THREE.CylinderGeometry(0.006, 0.006, 0.16, 6),
        pal.gunmetal,
        'gunmetal',
        gunPos(bSide * 0.026, -0.032, 0.42),
        [Math.PI * 0.5, gunYaw, 0],
      );
    }
    muzzleLocalZ += 0.21;
  } else if (isBreacher) {
    // Heavy slotted breacher muzzle brake
    armB.addPart(
      new THREE.CylinderGeometry(0.022, 0.02, 0.068, 8),
      pal.armorEdge,
      'gunmetal',
      gunPos(0, 0.012, muzzleLocalZ + 0.024),
      [Math.PI * 0.5, gunYaw, 0],
    );
    muzzleLocalZ += 0.06;
  } else {
    // Standard A2 birdcage flash hider
    armB.addPart(
      new THREE.CylinderGeometry(0.014, 0.013, 0.052, 8),
      pal.gunmetal,
      'gunmetal',
      gunPos(0, 0.012, muzzleLocalZ + 0.018),
      [Math.PI * 0.5, gunYaw, 0],
    );
    muzzleLocalZ += 0.048;
  }

  // Magazine
  if (isBreacher) {
    // Heavy drum magazine for breaching carbine
    armB.addPart(
      new THREE.CylinderGeometry(0.064, 0.064, 0.072, 12),
      pal.gunPolymer,
      'armor',
      gunPos(0, -0.078, 0.085),
      [Math.PI * 0.5, gunYaw, 0],
    );
  } else if (isMarksman) {
    // Straight 20-round 7.62 DMR box magazine
    armB.addBox(0.028, 0.115, 0.062, pal.gunPolymer, 'armor', gunPos(0, -0.088, 0.085), [-0.06, gunYaw, 0]);
  } else {
    // Curved 30-round 5.56 PMAG canted naturally forward
    armB.addBox(0.026, 0.145, 0.056, pal.gunPolymer, 'armor', gunPos(0, -0.098, 0.095), [-0.18, gunYaw, 0]);
  }

  // Top optics (realistic matte black housings + dark glossy glass lenses!)
  let scopeFrontZ = 0.20;
  if (isMarksman) {
    // Magnified sniper scope tube + objective bell + mounting rings
    armB.addPart(
      new THREE.CylinderGeometry(0.024, 0.019, 0.28, 10),
      pal.gunmetal,
      'gunmetal',
      gunPos(0, 0.068, 0.08),
      [Math.PI * 0.5, gunYaw, 0],
    );
    armB.addPart(
      new THREE.CylinderGeometry(0.022, 0.022, 0.012, 10),
      pal.goggleLens,
      'goggles',
      gunPos(0, 0.068, 0.222),
      [Math.PI * 0.5, gunYaw, 0],
    );
    scopeFrontZ = 0.23;
  } else {
    // Holographic / reflex combat optic + matte PEQ-15 box (dark charcoal/coyote, NOT bright neon!)
    armB.addBox(0.036, 0.044, 0.084, pal.gunmetal, 'gunmetal', gunPos(0, 0.06, 0.04), [0, gunYaw, 0]);
    armB.addBox(0.032, 0.024, 0.068, pal.carrier, 'armor', gunPos(0.022, 0.038, 0.30), [0, gunYaw, 0]);
  }

  const armWeapon = armB.build();

  const muzzleArr = gunPos(0, 0.012, muzzleLocalZ);
  const scopeArr = gunPos(0, 0.068, scopeFrontZ);

  // =========================================================================
  // 4 & 5. LEFT & RIGHT LEG CLUSTERS (Athletic Bent-Knee Thigh + Cargo Pocket + Knee Pad + Boot)
  //        Pivot at hip (Y = 0.90 standing), sole bottom flush at y = -0.880!
  // =========================================================================
  const buildLegCluster = (side: 1 | -1): THREE.BufferGeometry => {
    const legB = new RigClusterBuilder();
    const hip: [number, number, number] = [0, 0, 0];
    // Natural athletic combat knee bend (angled forward + subtly outward so legs NEVER read as stiff straight tubes!)
    const knee: [number, number, number] = [side * 0.044, -0.395, 0.128];
    const ankle: [number, number, number] = [side * 0.056, -0.755, -0.022];

    // Rounded hip cap & athletic tapered thigh angled into forward bent knee
    legB.addPart(new THREE.SphereGeometry(0.088, 10, 8), pal.uniformDark, 'fabric', hip);
    legB.addLimbSegment(hip, knee, 0.092, 0.073, 10, pal.uniform, 'fabric', 0.86, 1.0);

    // Outer-thigh tactical cargo pocket aligned flush along forward-bent thigh
    legB.addBox(
      0.034,
      0.145,
      0.105,
      pal.pouch,
      'fabric',
      [side * 0.096, -0.198, 0.066],
      [-0.29, 0, -side * 0.10],
    );

    // Right thigh (-1) drop-leg Kydex pistol holster & leg retention straps
    if (side === -1) {
      legB.addBox(0.056, 0.145, 0.088, pal.armor, 'armor', [-0.112, -0.175, 0.058], [-0.29, 0, 0.10]);
      legB.addPart(
        new THREE.CylinderGeometry(0.086, 0.084, 0.024, 10),
        pal.armor,
        'fabric',
        [-0.02, -0.17, 0.056],
        [-0.29, 0, 0.10],
      );
    }

    // Articulated knee cap + curved hard-shell tactical knee pad + rear elastic strap
    legB.addPart(new THREE.SphereGeometry(0.069, 10, 8), pal.uniformDark, 'fabric', knee);
    legB.addPart(
      new THREE.CylinderGeometry(0.067, 0.063, 0.115, 10, 1, false, -Math.PI * 0.36, Math.PI * 0.72),
      pal.armor,
      'armor',
      [knee[0], knee[1], knee[2] + 0.018],
      undefined,
      [1.0, 1.0, 1.16],
    );
    legB.addPart(
      new THREE.CylinderGeometry(0.070, 0.070, 0.026, 10),
      pal.armor,
      'fabric',
      [knee[0], knee[1], knee[2] - 0.002],
    );

    // Bloused combat trouser shin driving cleanly back from bent knee to planted boot
    legB.addLimbSegment(knee, ankle, 0.069, 0.054, 10, pal.uniform, 'fabric', 0.84, 0.98);

    // Rugged heavy tactical combat boot (grounded strictly at y = -0.880!)
    legB.addPart(
      new THREE.CylinderGeometry(0.056, 0.062, 0.115, 10),
      pal.boot,
      'armor',
      [ankle[0], -0.765, ankle[2] + 0.004],
    );
    legB.addBox(0.106, 0.092, 0.205, pal.boot, 'armor', [ankle[0], -0.822, ankle[2] + 0.052], undefined, 0.82, 0.98);
    // Rounded reinforced boot toe cap
    legB.addPart(
      new THREE.SphereGeometry(0.052, 10, 8),
      pal.boot,
      'armor',
      [ankle[0], -0.830, ankle[2] + 0.142],
      undefined,
      [0.98, 0.78, 1.05],
    );
    // Thick lugged rubber outsole flush at y = -0.880
    legB.addBox(0.116, 0.032, 0.245, pal.armor, 'armor', [ankle[0], -0.864, ankle[2] + 0.058], undefined, 0.76, 0.92);

    return legB.build();
  };

  return {
    torso,
    head,
    armWeapon,
    legLeft: buildLegCluster(1),
    legRight: buildLegCluster(-1),
    muzzleLocalPos: new THREE.Vector3(muzzleArr[0], muzzleArr[1], muzzleArr[2]),
    scopeLocalPos: new THREE.Vector3(scopeArr[0], scopeArr[1], scopeArr[2]),
  };
}

function buildSharedMuzzleFlashGeo(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const mat = new THREE.Matrix4();
  const quat = new THREE.Quaternion();
  const euler = new THREE.Euler();
  const pos = new THREE.Vector3();
  const scale = new THREE.Vector3(1, 1, 1);

  // Compact fiery 4-fin star spike right at barrel tip (NOT a big hovering hip ball!)
  for (let i = 0; i < 4; i += 1) {
    const raw = new THREE.ConeGeometry(0.022, 0.145, 4);
    const g = raw.index ? raw.toNonIndexed() : raw;
    if (!g.attributes.normal) g.computeVertexNormals();
    for (const k of Object.keys(g.attributes)) {
      if (k !== 'position' && k !== 'normal' && k !== 'uv') g.deleteAttribute(k);
    }
    euler.set(Math.PI * 0.5, 0, (i * Math.PI) / 4, 'YXZ');
    quat.setFromEuler(euler);
    pos.set(0, 0, 0.072);
    scale.set(1, 1, 1);
    mat.compose(pos, quat, scale);
    g.applyMatrix4(mat);
    parts.push(g);
  }

  // Tight forward flame core spike
  const coreRaw = new THREE.OctahedronGeometry(0.032, 0);
  const core = coreRaw.index ? coreRaw.toNonIndexed() : coreRaw;
  if (!core.attributes.normal) core.computeVertexNormals();
  for (const k of Object.keys(core.attributes)) {
    if (k !== 'position' && k !== 'normal' && k !== 'uv') core.deleteAttribute(k);
  }
  core.scale(0.85, 0.85, 1.85);
  core.translate(0, 0, 0.05);
  parts.push(core);

  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  if (!merged) {
    return new THREE.OctahedronGeometry(0.03, 0);
  }
  merged.computeBoundingSphere();
  return merged;
}

function createSniperScopeGlintMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uSizeX: { value: 1.04 },
      uSizeY: { value: 0.44 },
      uIntensity: { value: 1.0 },
      uPulse: { value: 1.0 },
    },
    vertexShader: /* glsl */ `
      uniform float uSizeX;
      uniform float uSizeY;
      varying vec2 vUv;
      void main() {
        vUv = uv;
        // View-space camera-aligned billboard anchored directly at the magnified scope objective lens
        vec4 mvCenter = modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0);
        float dist = max(1.0, -mvCenter.z);
        float distScale = clamp(dist / 21.0, 0.58, 1.48);
        mvCenter.z += 0.09;
        mvCenter.x += position.x * uSizeX * distScale;
        mvCenter.y += position.y * uSizeY * distScale;
        gl_Position = projectionMatrix * mvCenter;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uIntensity;
      uniform float uPulse;
      varying vec2 vUv;
      void main() {
        vec2 p = (vUv - 0.5) * 2.0;
        float r = length(p);
        float edgeMask = smoothstep(1.0, 0.08, r);

        float ax = abs(p.x);
        float ay = abs(p.y);

        // 1. Crisp warm-white #fff4dc anisotropic optical diamond flare core
        float diamondDist = ax * 2.55 + ay * 2.0;
        float coreDiamond = exp(-diamondDist * 4.5) * 1.72;
        float hotCenter = exp(-(ax * ax * 42.0 + ay * ay * 26.0)) * 2.15;

        // 2. Iconic Call of Duty MWIII thin horizontal anamorphic lens streak
        float hStreak = exp(-ay * 17.0) * exp(-ax * 1.95) * 1.24;
        float hStreakRazor = exp(-ay * 44.0) * exp(-ax * 1.38) * 1.08;

        // 3. Crisp vertical diamond cross-spike + subtle optical starburst facets
        float vSpike = exp(-ax * 22.0) * exp(-ay * 4.8) * 0.78;
        float diagA = exp(-abs(p.x * 1.15 - p.y * 0.85) * 19.0) * exp(-r * 4.2) * 0.30;
        float diagB = exp(-abs(p.x * 1.15 + p.y * 0.85) * 19.0) * exp(-r * 4.2) * 0.30;

        // 4. Restrained warm champagne optical outer scatter halo
        float halo = exp(-r * 3.6) * 0.30;

        float glint = (hotCenter + coreDiamond + hStreak + hStreakRazor + vSpike + diagA + diagB + halo) * edgeMask;
        glint = clamp(glint * uIntensity * uPulse, 0.0, 2.75);

        vec3 coreRgb = vec3(1.0, 0.957, 0.863);   // #fff4dc crisp warm-white optical flare
        vec3 streakRgb = vec3(1.0, 0.895, 0.715); // subtle warm-amber anamorphic edge
        vec3 rgb = mix(streakRgb, coreRgb, clamp(hotCenter + coreDiamond * 0.7, 0.0, 1.0)) * glint;
        rgb = clamp(max(rgb, vec3(0.0)), vec3(0.0), vec3(2.8));

        float alpha = clamp(glint, 0.0, 1.0);
        if (alpha < 0.004) discard;
        gl_FragColor = vec4(rgb, alpha);
      }
    `,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthTest: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
}

function getEnemyAssetCache(): EnemyRigAssetCache {
  if (sharedAssetCache) return sharedAssetCache;

  const { fabricAlbedoTex, tacticalPbrTex } = createSharedTextures();

  // EXACTLY 4 shared static procedural PBR materials across ALL enemies in the game!
  const torsoMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    map: fabricAlbedoTex,
    bumpMap: tacticalPbrTex,
    bumpScale: 0.013,
    roughnessMap: tacticalPbrTex,
    metalnessMap: tacticalPbrTex,
    roughness: 1.0,
    metalness: 1.0,
    envMapIntensity: 1.12,
    emissive: 0x000000,
    emissiveIntensity: 0,
  });

  const headMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    map: fabricAlbedoTex,
    bumpMap: tacticalPbrTex,
    bumpScale: 0.008,
    roughnessMap: tacticalPbrTex,
    metalnessMap: tacticalPbrTex,
    roughness: 1.0,
    metalness: 1.0,
    envMapIntensity: 2.1,
    emissive: 0x000000,
    emissiveIntensity: 0,
  });

  const armWeaponMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    map: fabricAlbedoTex,
    bumpMap: tacticalPbrTex,
    bumpScale: 0.009,
    roughnessMap: tacticalPbrTex,
    metalnessMap: tacticalPbrTex,
    roughness: 1.0,
    metalness: 1.0,
    envMapIntensity: 1.32,
    emissive: 0x000000,
    emissiveIntensity: 0,
  });

  const legMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    map: fabricAlbedoTex,
    bumpMap: tacticalPbrTex,
    bumpScale: 0.012,
    roughnessMap: tacticalPbrTex,
    metalnessMap: tacticalPbrTex,
    roughness: 1.0,
    metalness: 1.0,
    envMapIntensity: 1.08,
    emissive: 0x000000,
    emissiveIntensity: 0,
  });

  // Compact fiery amber barrel-tip muzzle flash (shared geometry & material, hidden except during 0.06s fire!)
  const muzzleFlashGeo = buildSharedMuzzleFlashGeo();
  const muzzleFlashMat = new THREE.MeshBasicMaterial({
    color: 0xffa63a,
    transparent: true,
    opacity: 0.9,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });

  // Ultra-fine 1.2mm tactical IR beam geometry extending +Z [0..1] (strictly clamped far short of player!)
  const laserBeamGeo = new THREE.CylinderGeometry(0.0012, 0.0012, 1.0, 5);
  laserBeamGeo.rotateX(Math.PI * 0.5);
  laserBeamGeo.translate(0, 0, 0.5);

  // Shared camera-aligned billboard quad for procedural GLSL CoD Sniper Scope Glint (ZERO extra textures!)
  const scopeGlintGeo = new THREE.PlaneGeometry(1, 1);

  sharedAssetCache = {
    fabricAlbedoTex,
    tacticalPbrTex,
    torsoMat,
    headMat,
    armWeaponMat,
    legMat,
    muzzleFlashGeo,
    muzzleFlashMat,
    laserBeamGeo,
    scopeGlintGeo,
    roles: {},
  };

  return sharedAssetCache;
}

function getRoleClusterGeometries(role: EnemyRole): RoleClusterGeometries {
  const cache = getEnemyAssetCache();
  let bundle = cache.roles[role];
  if (!bundle) {
    bundle = buildRoleClusterGeometries(role);
    cache.roles[role] = bundle;
  }
  return bundle;
}

export interface SharedOperatorRig {
  rigRoot: THREE.Group;
  pelvisGroup: THREE.Group;
  torsoPivot: THREE.Group;
  headPivot: THREE.Group;
  headCenterAnchor: THREE.Object3D;
  weaponArmPivot: THREE.Group;
  leftLegPivot: THREE.Group;
  rightLegPivot: THREE.Group;
  muzzleAnchor: THREE.Object3D;
  muzzleFlashMesh: THREE.Mesh;
  hitMeshes: THREE.Object3D[];
}

export function createSharedOperatorRig(
  role: EnemyRole,
  entityTag: Record<string, unknown>,
): SharedOperatorRig {
  const cfg = ROLE_CONFIGS[role];
  const cache = getEnemyAssetCache();
  const geos = getRoleClusterGeometries(role);

  const rigRoot = new THREE.Group();
  rigRoot.scale.set(cfg.scaleX, cfg.scaleY, cfg.scaleZ);

  const pelvisGroup = new THREE.Group();
  pelvisGroup.position.set(0, 0.885, 0);
  rigRoot.add(pelvisGroup);

  const hitMeshes: THREE.Object3D[] = [];
  const makeCluster = (
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    hitZone: HitZone,
    surface: SurfaceMaterialType,
  ): THREE.Mesh => {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.userData = {
      ...entityTag,
      hitZone,
      surface,
    };
    hitMeshes.push(mesh);
    return mesh;
  };

  const torsoPivot = new THREE.Group();
  torsoPivot.position.set(0, 0.04, 0);
  pelvisGroup.add(torsoPivot);
  torsoPivot.add(makeCluster(geos.torso, cache.torsoMat, 'torso', 'armor'));

  const headPivot = new THREE.Group();
  headPivot.position.set(0, 0.5, 0.01);
  torsoPivot.add(headPivot);
  headPivot.add(makeCluster(geos.head, cache.headMat, 'head', 'armor'));

  const headCenterAnchor = new THREE.Object3D();
  headCenterAnchor.position.set(0, 0.15, 0.01);
  headPivot.add(headCenterAnchor);

  const weaponArmPivot = new THREE.Group();
  weaponArmPivot.position.set(0, 0.4, 0.04);
  torsoPivot.add(weaponArmPivot);
  weaponArmPivot.add(
    makeCluster(
      geos.armWeapon,
      cache.armWeaponMat,
      'limb',
      role === 'breacher' ? 'armor' : 'flesh',
    ),
  );

  const muzzleAnchor = new THREE.Object3D();
  muzzleAnchor.position.copy(geos.muzzleLocalPos);
  weaponArmPivot.add(muzzleAnchor);

  const muzzleFlashMesh = new THREE.Mesh(cache.muzzleFlashGeo, cache.muzzleFlashMat);
  muzzleFlashMesh.visible = false;
  muzzleFlashMesh.castShadow = false;
  muzzleFlashMesh.receiveShadow = false;
  muzzleAnchor.add(muzzleFlashMesh);

  const leftLegPivot = new THREE.Group();
  leftLegPivot.position.set(0.11, -0.02, 0);
  leftLegPivot.add(makeCluster(geos.legLeft, cache.legMat, 'limb', 'flesh'));
  pelvisGroup.add(leftLegPivot);

  const rightLegPivot = new THREE.Group();
  rightLegPivot.position.set(-0.11, -0.02, 0);
  rightLegPivot.add(makeCluster(geos.legRight, cache.legMat, 'limb', 'flesh'));
  pelvisGroup.add(rightLegPivot);

  return {
    rigRoot,
    pelvisGroup,
    torsoPivot,
    headPivot,
    headCenterAnchor,
    weaponArmPivot,
    leftLegPivot,
    rightLegPivot,
    muzzleAnchor,
    muzzleFlashMesh,
    hitMeshes,
  };
}

// ============================================================================
// EnemyUnit — Grounded Tier-1 PMC Combatant (5 Draw Calls, Exact Hitboxes!)
// ============================================================================

export class EnemyUnit {
  readonly id: string;
  readonly role: EnemyRole;
  readonly group = new THREE.Group();

  hp: number;
  readonly maxHp: number;
  armor: number;
  readonly maxArmor: number;

  alive = true;
  alerted = false;
  firingTimer = 0;
  lastHitWeapon = '';

  private readonly cfg: RoleConfig;
  private readonly rng: () => number;
  private readonly baseElevation: number;

  // Articulated rig pivots (5 merged cluster meshes -> 5 draw calls per operator!)
  private readonly rigRoot = new THREE.Group();
  private readonly pelvisGroup = new THREE.Group();
  private readonly torsoPivot = new THREE.Group();
  private readonly headPivot = new THREE.Group();
  private readonly headCenterAnchor = new THREE.Object3D();
  private readonly weaponArmPivot = new THREE.Group();
  private readonly leftLegPivot = new THREE.Group();
  private readonly rightLegPivot = new THREE.Group();
  private readonly muzzleAnchor = new THREE.Object3D();
  private readonly scopeAnchor = new THREE.Object3D();
  private readonly muzzleFlashMesh: THREE.Mesh;

  // Marksman authentic CoD Sniper Scope Glint + strictly clamped faint distant IR beam
  private laserBeam: THREE.Mesh | null = null;
  private laserMat: THREE.MeshBasicMaterial | null = null;
  private scopeGlint: THREE.Mesh | null = null;
  private scopeGlintMat: THREE.ShaderMaterial | null = null;

  // Explicit raycast hit meshes (head / torso / limb)
  private readonly hitMeshes: THREE.Object3D[] = [];
  private muzzleFlashTimer = 0;

  // AI & tactical cover state
  private aiState: AiState = 'patrol_ready';
  private claimedCover: CoverNode | null = null;
  private awarenessDelay: number;
  private stateTimer = 0;
  private fireCooldown: number;
  private burstRemaining = 0;
  private burstShotTimer = 0;
  private burstIndex = 0;
  private marksmanLockTimer = 0;
  private repathCooldown = 0;

  // Locomotion & procedural pose state
  private currentYaw = 0;
  private moveSpeedCurrent = 0;
  private walkPhase = 0;
  private crouchAlpha = 0;
  private leanAlpha = 0;
  private leanSign = 1;
  private flinchTimer = 0;
  private flinchPitch = 0;
  private flinchRoll = 0;
  private recoilKick = 0;
  private blastFlinchActive = false;
  private blastFlinchTimer = 0;
  private blastFlinchSide = 1;

  // Death collapse & removal state
  private deathElapsed = 0;
  private readonly deathFallDir = new THREE.Vector3(0, 0, -1);
  private readonly deathVelocity = new THREE.Vector3();
  private deathFallSide = 1;
  private deathExplosive = false;
  private readyForRemoval = false;

  // Showcase mode lock
  private showcaseLocked = false;
  private showcasePose: ShowcasePoseKind | null = null;
  private readonly showcaseTarget = new THREE.Vector3(0.4, 1.62, 13.8);

  // Reusable scratch vectors (zero per-frame allocations)
  private readonly tmpA = new THREE.Vector3();
  private readonly tmpB = new THREE.Vector3();
  private readonly tmpC = new THREE.Vector3();
  private readonly tmpD = new THREE.Vector3();
  private readonly tmpE = new THREE.Vector3();

  constructor(id: string, role: EnemyRole, spawnPos: THREE.Vector3, rng: () => number) {
    this.id = id;
    this.role = role;
    this.rng = rng;
    this.cfg = ROLE_CONFIGS[role];

    this.maxHp = this.cfg.maxHp;
    this.hp = this.cfg.maxHp;
    this.maxArmor = this.cfg.maxArmor;
    this.armor = this.cfg.maxArmor;
    this.baseElevation = spawnPos.y;

    this.awarenessDelay = 0.85 + rng() * 0.95;
    this.fireCooldown = 0.55 + rng() * 0.7;
    this.leanSign = rng() > 0.5 ? 1 : -1;
    this.walkPhase = rng() * Math.PI * 2;

    this.group.name = `enemy_${id}_${role}`;
    this.group.position.copy(spawnPos);
    this.group.add(this.rigRoot);
    this.rigRoot.scale.set(this.cfg.scaleX, this.cfg.scaleY, this.cfg.scaleZ);

    const cache = getEnemyAssetCache();
    this.muzzleFlashMesh = new THREE.Mesh(cache.muzzleFlashGeo, cache.muzzleFlashMat);
    this.muzzleFlashMesh.visible = false;
    this.muzzleFlashMesh.castShadow = false;
    this.muzzleFlashMesh.receiveShadow = false;

    this.assembleOperatorRig(cache);

    // Face South (+Z) toward compound entry initially
    this.currentYaw = 0;
    this.group.rotation.y = this.currentYaw;
  }

  getHitMeshes(): THREE.Object3D[] {
    return this.alive ? this.hitMeshes : [];
  }

  getWorldPosition(out: THREE.Vector3): THREE.Vector3 {
    return out.copy(this.group.position);
  }

  getHeadWorldPosition(out: THREE.Vector3): THREE.Vector3 {
    this.group.updateMatrixWorld(true);
    return this.headCenterAnchor.getWorldPosition(out);
  }

  getMuzzleWorldPosition(out: THREE.Vector3): THREE.Vector3 {
    this.group.updateMatrixWorld(true);
    return this.muzzleAnchor.getWorldPosition(out);
  }

  isReadyForRemoval(): boolean {
    return this.readyForRemoval;
  }

  alertImmediate(): void {
    this.alerted = true;
    this.awarenessDelay = 0;
  }

  takeDamage(
    amount: number,
    hitZone: HitZone,
    impactDir: THREE.Vector3,
    weaponName: string,
    explosive = false,
  ): { killed: boolean; headshot: boolean } {
    if (!this.alive || amount <= 0) {
      return { killed: false, headshot: false };
    }

    this.alerted = true;
    this.awarenessDelay = 0;
    this.lastHitWeapon = weaponName;

    const headshot = hitZone === 'head' && !explosive;
    let finalDamage = amount;

    if (headshot) {
      // Headshots bypass chest plate armor cleanly
      finalDamage = amount < 55 ? amount * 2.2 : amount * 1.15;
      this.hp -= finalDamage;
    } else if (hitZone === 'limb') {
      finalDamage = amount * 0.85;
      this.hp -= finalDamage;
    } else {
      // Torso hit: plate carrier absorbs 45% while ballistic plates hold
      if (this.armor > 0) {
        const armorShare = Math.min(this.armor, finalDamage * 0.45);
        this.armor = Math.max(0, this.armor - armorShare);
        this.hp -= finalDamage - armorShare * 0.72;
      } else {
        this.hp -= finalDamage;
      }
    }

    // Crisp directional upper-body impact flinch (grounded kinetic feedback, no neon glow)
    this.flinchTimer = headshot ? 0.3 : 0.22;
    this.flinchPitch = headshot ? -0.46 : -0.28;
    this.flinchRoll = (this.rng() > 0.5 ? 1 : -1) * (headshot ? 0.26 : 0.16);
    this.recoilKick = Math.min(1.0, this.recoilKick + 0.45);

    // Interrupt marksman lock briefly on direct headshot
    if (this.aiState === 'marksman_lock' && headshot) {
      this.marksmanLockTimer = Math.max(0, this.marksmanLockTimer - 0.35);
    }

    if (this.hp <= 0) {
      this.hp = 0;
      this.alive = false;
      this.firingTimer = 0;
      this.muzzleFlashTimer = 0;
      this.releaseCover();
      this.setLaserVisible(false);
      this.muzzleFlashMesh.visible = false;

      // Setup weighted directional collapse
      this.deathElapsed = 0;
      this.deathExplosive = explosive;
      this.deathFallDir.copy(impactDir);
      if (this.deathFallDir.lengthSq() < 1e-4) {
        this.deathFallDir.set(0, 0, -1);
      } else {
        this.deathFallDir.normalize();
      }
      this.deathFallSide = this.rng() > 0.5 ? 1 : -1;

      const knockSpeed = explosive ? 5.6 + this.rng() * 2.4 : 1.6 + this.rng() * 0.9;
      this.deathVelocity.set(
        this.deathFallDir.x * knockSpeed,
        explosive ? 3.8 + this.rng() * 1.6 : 0.4,
        this.deathFallDir.z * knockSpeed,
      );

      return { killed: true, headshot };
    }

    return { killed: false, headshot };
  }

  update(
    delta: number,
    elapsed: number,
    playerEyePos: THREE.Vector3,
    hasLos: boolean,
    coverNodes: CoverNode[],
    events: EventBus,
    onShootPlayer: (damage: number, origin: THREE.Vector3) => void,
    reducedMotion: boolean,
  ): void {
    const dt = Math.min(Math.max(delta, 0), 0.05);

    this.updateMuzzleFlash(dt);

    if (!this.alive) {
      this.updateDeathCollapse(dt);
      return;
    }

    this.firingTimer = Math.max(0, this.firingTimer - dt);
    this.recoilKick = Math.max(0, this.recoilKick - dt * 6.5);
    this.flinchTimer = Math.max(0, this.flinchTimer - dt);
    if (this.blastFlinchActive && Number.isFinite(this.blastFlinchTimer)) {
      this.blastFlinchTimer = Math.max(0, this.blastFlinchTimer - dt);
      if (this.blastFlinchTimer <= 0) {
        this.blastFlinchActive = false;
      }
    }

    if (this.showcaseLocked) {
      this.updateShowcasePose(dt, elapsed, playerEyePos, reducedMotion);
      return;
    }

    if (this.blastFlinchActive) {
      this.setLaserVisible(false);
      this.crouchAlpha += (1.0 - this.crouchAlpha) * (1 - Math.exp(-16 * dt));
      this.applyProceduralRig(dt, elapsed, playerEyePos, false, reducedMotion);
      return;
    }

    this.fireCooldown = Math.max(0, this.fireCooldown - dt);
    this.repathCooldown = Math.max(0, this.repathCooldown - dt);

    const toPlayerX = playerEyePos.x - this.group.position.x;
    const toPlayerZ = playerEyePos.z - this.group.position.z;
    const horizDist = Math.hypot(toPlayerX, toPlayerZ);
    const angleToPlayer = Math.atan2(toPlayerX, toPlayerZ);

    // 1. Safe initial compound read beat before engaging
    if (!this.alerted) {
      this.awarenessDelay -= dt;
      if (this.awarenessDelay <= 0 || (hasLos && horizDist < 17) || horizDist < 12) {
        this.alerted = true;
        this.aiState = 'advance_cover';
      } else {
        this.smoothRotateToward(angleToPlayer, dt * 3.5);
        this.applyProceduralRig(dt, elapsed, playerEyePos, false, reducedMotion);
        return;
      }
    }

    // 2. Cover selection & role-specific tactical behavior
    if (!this.claimedCover && this.repathCooldown <= 0) {
      this.claimBestCoverNode(coverNodes, playerEyePos);
      this.repathCooldown = 1.6 + this.rng() * 1.1;
    }

    let moving = false;
    let targetCrouch = 0;
    let targetLean = 0;
    let aimYaw = angleToPlayer;

    switch (this.aiState) {
      case 'patrol_ready': {
        this.aiState = this.claimedCover ? 'advance_cover' : 'flank_push';
        break;
      }

      case 'advance_cover': {
        if (!this.claimedCover) {
          this.aiState = 'flank_push';
          break;
        }
        const dx = this.claimedCover.position.x - this.group.position.x;
        const dz = this.claimedCover.position.z - this.group.position.z;
        const distToCover = Math.hypot(dx, dz);

        if (distToCover <= 0.45) {
          this.aiState = 'in_cover';
          this.stateTimer = 0.65 + this.rng() * 0.75;
          this.moveSpeedCurrent = 0;
        } else {
          moving = true;
          const moveAngle = Math.atan2(dx, dz);
          aimYaw = hasLos && horizDist < 18 ? angleToPlayer : moveAngle;
          this.stepPositionToward(
            this.claimedCover.position.x,
            this.claimedCover.position.z,
            this.cfg.moveSpeed,
            dt,
          );
          // Breacher fires suppressive bursts even while advancing
          if (this.role === 'breacher' && hasLos && this.fireCooldown <= 0 && horizDist < 18) {
            this.startBurst();
          }
        }
        break;
      }

      case 'in_cover': {
        this.stateTimer -= dt;
        const isLowCover = this.claimedCover?.height === 'low';
        targetCrouch = isLowCover ? 0.94 : 0.34;
        this.moveSpeedCurrent *= Math.exp(-10 * dt);

        // Breachers aggressively leave distant cover to pressure the player
        if (this.role === 'breacher' && horizDist > this.cfg.preferredMaxRange + 2.5) {
          this.releaseCover();
          this.aiState = 'flank_push';
          break;
        }

        if (this.stateTimer <= 0 && this.fireCooldown <= 0) {
          if (hasLos) {
            if (this.role === 'marksman') {
              this.aiState = 'marksman_lock';
              this.marksmanLockTimer = 0;
            } else {
              this.aiState = 'peek_fire';
              this.startBurst();
            }
          } else if (this.repathCooldown <= 0 && this.baseElevation < 1.5) {
            this.releaseCover();
            this.claimBestCoverNode(coverNodes, playerEyePos);
            this.repathCooldown = 2.4;
            this.aiState = this.claimedCover ? 'advance_cover' : 'flank_push';
          } else {
            this.stateTimer = 0.55;
          }
        }
        break;
      }

      case 'peek_fire': {
        const isLowCover = this.claimedCover?.height === 'low';
        targetCrouch = isLowCover ? 0.68 : 0.28;
        targetLean = isLowCover ? this.leanSign * 0.16 : this.leanSign * 0.42;
        this.moveSpeedCurrent *= Math.exp(-10 * dt);

        if (!hasLos && this.burstRemaining > 0) {
          this.burstRemaining = 0;
        }

        if (this.burstRemaining > 0) {
          this.burstShotTimer -= dt;
          if (this.burstShotTimer <= 0) {
            this.fireSingleRound(playerEyePos, horizDist, events, onShootPlayer);
            this.burstRemaining -= 1;
            this.burstIndex += 1;
            this.burstShotTimer = this.cfg.burstInterval;
          }
        } else {
          this.fireCooldown =
            this.cfg.cooldownMin + this.rng() * (this.cfg.cooldownMax - this.cfg.cooldownMin);
          this.aiState = this.claimedCover ? 'in_cover' : 'flank_push';
          this.stateTimer = 0.85 + this.rng() * 0.8;
        }
        break;
      }

      case 'marksman_lock': {
        targetCrouch = this.claimedCover?.height === 'low' ? 0.92 : 0.56;
        this.moveSpeedCurrent *= Math.exp(-10 * dt);

        if (!hasLos) {
          this.setLaserVisible(false);
          this.aiState = this.claimedCover ? 'in_cover' : 'advance_cover';
          this.stateTimer = 0.6;
          break;
        }

        this.marksmanLockTimer += dt;
        const lockProgress = Math.min(1, this.marksmanLockTimer / this.cfg.telegraphDuration);
        this.updateMarksmanLaser(playerEyePos, lockProgress, elapsed);

        if (this.marksmanLockTimer >= this.cfg.telegraphDuration) {
          this.setLaserVisible(false);
          this.fireSingleRound(playerEyePos, horizDist, events, onShootPlayer);
          this.fireCooldown =
            this.cfg.cooldownMin + this.rng() * (this.cfg.cooldownMax - this.cfg.cooldownMin);
          this.aiState = 'in_cover';
          this.stateTimer = 1.15 + this.rng() * 0.85;
        }
        break;
      }

      case 'flank_push': {
        if (this.baseElevation > 1.5) {
          this.aiState = hasLos ? 'marksman_lock' : 'in_cover';
          if (this.role !== 'marksman' && hasLos && this.fireCooldown <= 0) {
            this.aiState = 'peek_fire';
            this.startBurst();
          }
          break;
        }

        const desiredDist = (this.cfg.preferredMinRange + this.cfg.preferredMaxRange) * 0.5;
        if (horizDist > desiredDist + 1.5 || !hasLos) {
          moving = true;
          const flankOffset = this.leanSign * 0.34;
          const pushAngle = angleToPlayer + flankOffset;
          const destX = this.group.position.x + Math.sin(pushAngle) * 3.0;
          const destZ = this.group.position.z + Math.cos(pushAngle) * 3.0;
          this.stepPositionToward(destX, destZ, this.cfg.moveSpeed * 0.92, dt);
        } else {
          this.moveSpeedCurrent *= Math.exp(-10 * dt);
        }

        if (hasLos && this.fireCooldown <= 0) {
          if (this.role === 'marksman') {
            this.aiState = 'marksman_lock';
            this.marksmanLockTimer = 0;
          } else {
            this.aiState = 'peek_fire';
            this.startBurst();
          }
        } else if (this.repathCooldown <= 0) {
          this.claimBestCoverNode(coverNodes, playerEyePos);
          this.repathCooldown = 2.0;
          if (this.claimedCover) {
            this.aiState = 'advance_cover';
          }
        }
        break;
      }
    }

    // Handle active Breacher advance bursts
    if (this.aiState === 'advance_cover' && this.burstRemaining > 0) {
      this.burstShotTimer -= dt;
      if (this.burstShotTimer <= 0 && hasLos) {
        this.fireSingleRound(playerEyePos, horizDist, events, onShootPlayer);
        this.burstRemaining -= 1;
        this.burstIndex += 1;
        this.burstShotTimer = this.cfg.burstInterval;
        if (this.burstRemaining <= 0) {
          this.fireCooldown =
            this.cfg.cooldownMin + this.rng() * (this.cfg.cooldownMax - this.cfg.cooldownMin);
        }
      }
    }

    if (this.aiState !== 'marksman_lock') {
      this.setLaserVisible(false);
    }

    this.smoothRotateToward(aimYaw, dt * (moving ? 7.5 : 10.5));
    this.crouchAlpha += (targetCrouch - this.crouchAlpha) * (1 - Math.exp(-11 * dt));
    this.leanAlpha += (targetLean - this.leanAlpha) * (1 - Math.exp(-10 * dt));

    this.applyProceduralRig(dt, elapsed, playerEyePos, moving, reducedMotion);
  }

  setShowcasePose(pose: ShowcasePoseKind, aimTarget: THREE.Vector3): void {
    this.showcaseLocked = true;
    this.showcasePose = pose;
    this.showcaseTarget.copy(aimTarget);
    this.alerted = true;
    this.alive = true;
    this.blastFlinchActive = pose === 'blast_flinch';
    this.blastFlinchTimer = pose === 'blast_flinch' ? Infinity : 0;

    // Never leave a permanently stuck muzzle flash orb on any showcase combatant!
    this.muzzleFlashTimer = 0;
    this.firingTimer = 0;
    this.muzzleFlashMesh.visible = false;
    this.setLaserVisible(false);

    const dx = aimTarget.x - this.group.position.x;
    const dz = aimTarget.z - this.group.position.z;
    this.currentYaw = Math.atan2(dx, dz);
    this.group.rotation.y = this.currentYaw;

    switch (pose) {
      case 'crouch_lean':
        this.crouchAlpha = 0.78;
        this.leanAlpha = 0.24;
        this.walkPhase = 0.35;
        this.moveSpeedCurrent = 0;
        break;
      case 'firing_cover':
        this.crouchAlpha = 0.72;
        this.leanAlpha = -0.34;
        this.walkPhase = 0.2;
        this.moveSpeedCurrent = 0;
        break;
      case 'breacher_advance':
        // Athletic wide-stance bent-knee tactical advance (-0.18m pelvis drop, ~16° forward lean, bladed shoulder!)
        this.crouchAlpha = 0.52;
        this.leanAlpha = 0.16;
        this.walkPhase = 0.42;
        this.moveSpeedCurrent = 1.45;
        break;
      case 'porch_aim':
        this.crouchAlpha = 0.58;
        this.leanAlpha = -0.38;
        this.walkPhase = 0.25;
        this.moveSpeedCurrent = 0;
        break;
      case 'marksman_laser':
        // Authentic crouched/kneeling sniper stance braced tightly over the 2nd-floor balcony sandbags!
        this.crouchAlpha = 0.76;
        this.leanAlpha = 0;
        this.moveSpeedCurrent = 0;
        break;
      case 'blast_flinch':
        this.crouchAlpha = 1.0;
        this.leanAlpha = -this.blastFlinchSide * 0.26;
        this.moveSpeedCurrent = 0;
        break;
    }

    this.applyProceduralRig(0.016, 0.5, aimTarget, false, false);
    this.group.updateMatrixWorld(true);
    if (pose === 'marksman_laser') {
      this.updateMarksmanLaser(aimTarget, 0.75, 0.5, true);
    }
  }

  /**
   * Dramatic deep ducking / blast-flinch cover reaction when an explosion detonates nearby.
   * Passing no duration locks into showcase blast-flinch; passing a finite duration recovers in live play.
   */
  setBlastFlinch(blastOrigin: THREE.Vector3, duration?: number): void {
    if (!this.alive) return;

    // Determine which lateral side of the soldier faces the blast so they shield & recoil AWAY from it
    const toBlastX = blastOrigin.x - this.group.position.x;
    const toBlastZ = blastOrigin.z - this.group.position.z;
    // Character local +X (left side) in world space for rotation.y = currentYaw is (cos(yaw), 0, -sin(yaw))
    const localBlastX = toBlastX * Math.cos(this.currentYaw) - toBlastZ * Math.sin(this.currentYaw);
    this.blastFlinchSide = localBlastX >= 0 ? 1 : -1;

    this.blastFlinchActive = true;
    this.blastFlinchTimer = duration !== undefined ? duration : Infinity;
    this.crouchAlpha = 1.0;
    this.leanAlpha = -this.blastFlinchSide * 0.28;
    this.moveSpeedCurrent = 0;
    this.muzzleFlashTimer = 0;
    this.firingTimer = 0;
    this.muzzleFlashMesh.visible = false;
    this.setLaserVisible(false);

    if (this.showcaseLocked || duration === undefined) {
      this.showcasePose = 'blast_flinch';
    }

    this.applyProceduralRig(0.016, 0.5, this.showcaseTarget, false, false);
    this.group.updateMatrixWorld(true);
  }

  dispose(): void {
    // IMPORTANT: Never dispose statically cached geometries/materials/textures!
    // Only clean up per-instance cover claims & lightweight per-marksman materials.
    this.releaseCover();
    this.laserMat?.dispose();
    this.laserMat = null;
    this.scopeGlintMat?.dispose();
    this.scopeGlintMat = null;
    this.group.clear();
    this.hitMeshes.length = 0;
  }

  private assembleOperatorRig(cache: EnemyRigAssetCache): void {
    const geos = getRoleClusterGeometries(this.role);
    const isBreacher = this.role === 'breacher';
    const isMarksman = this.role === 'marksman';

    // Pelvis root (hips at Y = 0.885 standing -> athletic bent-knee boots flush at Y = 0.000!)
    this.pelvisGroup.position.set(0, 0.885, 0);
    this.rigRoot.add(this.pelvisGroup);

    // 1. Torso & Plate Carrier Cluster (1 draw call)
    this.torsoPivot.position.set(0, 0.04, 0);
    this.pelvisGroup.add(this.torsoPivot);
    const torsoMesh = this.makeClusterMesh(geos.torso, cache.torsoMat, 'torso', 'armor');
    this.torsoPivot.add(torsoMesh);

    // 2. Head, Helmet & Dark Glossy Goggles Cluster (1 draw call)
    this.headPivot.position.set(0, 0.5, 0.01);
    this.torsoPivot.add(this.headPivot);
    const headMesh = this.makeClusterMesh(geos.head, cache.headMat, 'head', 'armor');
    this.headPivot.add(headMesh);
    this.headCenterAnchor.position.set(0, 0.15, 0.01);
    this.headPivot.add(this.headCenterAnchor);

    // 3. Shouldered Arms & Tactical Rifle Cluster (1 draw call)
    this.weaponArmPivot.position.set(0, 0.4, 0.04);
    this.torsoPivot.add(this.weaponArmPivot);
    const armWeaponMesh = this.makeClusterMesh(
      geos.armWeapon,
      cache.armWeaponMat,
      'limb',
      isBreacher ? 'armor' : 'flesh',
    );
    this.weaponArmPivot.add(armWeaponMesh);

    // Exact barrel-tip muzzle anchor & built-in hidden muzzle flash
    this.muzzleAnchor.position.copy(geos.muzzleLocalPos);
    this.weaponArmPivot.add(this.muzzleAnchor);
    this.muzzleAnchor.add(this.muzzleFlashMesh);

    // Scope front lens anchor for Marksman laser / subtle optic glint
    this.scopeAnchor.position.copy(geos.scopeLocalPos);
    this.weaponArmPivot.add(this.scopeAnchor);

    // 4 & 5. Left & Right Articulated Legs Clusters (2 draw calls)
    this.leftLegPivot.position.set(0.11, -0.02, 0);
    const legLeftMesh = this.makeClusterMesh(geos.legLeft, cache.legMat, 'limb', 'flesh');
    this.leftLegPivot.add(legLeftMesh);
    this.pelvisGroup.add(this.leftLegPivot);

    this.rightLegPivot.position.set(-0.11, -0.02, 0);
    const legRightMesh = this.makeClusterMesh(geos.legRight, cache.legMat, 'limb', 'flesh');
    this.rightLegPivot.add(legRightMesh);
    this.pelvisGroup.add(this.rightLegPivot);

    // Marksman-only authentic Call of Duty Sniper Scope Glint + ultra-subtle distant clamped IR beam
    if (isMarksman) {
      this.laserMat = new THREE.MeshBasicMaterial({
        color: 0xc9202a,
        transparent: true,
        opacity: 0.14,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      });
      this.laserBeam = new THREE.Mesh(cache.laserBeamGeo, this.laserMat);
      this.laserBeam.visible = false;
      this.laserBeam.frustumCulled = false;
      this.laserBeam.castShadow = false;
      this.laserBeam.receiveShadow = false;
      this.group.add(this.laserBeam);

      this.scopeGlintMat = createSniperScopeGlintMaterial();
      this.scopeGlint = new THREE.Mesh(cache.scopeGlintGeo, this.scopeGlintMat);
      this.scopeGlint.visible = false;
      this.scopeGlint.frustumCulled = false;
      this.scopeGlint.renderOrder = 6;
      this.scopeGlint.castShadow = false;
      this.scopeGlint.receiveShadow = false;
      this.scopeAnchor.add(this.scopeGlint);
    }
  }

  private makeClusterMesh(
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    hitZone: HitZone,
    surface: SurfaceMaterialType,
  ): THREE.Mesh {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.userData = {
      enemyId: this.id,
      hitZone,
      surface,
    };
    this.hitMeshes.push(mesh);
    return mesh;
  }

  private updateShowcasePose(
    dt: number,
    elapsed: number,
    playerEyePos: THREE.Vector3,
    reducedMotion: boolean,
  ): void {
    const target =
      this.showcaseTarget.distanceToSquared(playerEyePos) < 900
        ? playerEyePos
        : this.showcaseTarget;

    if (!this.blastFlinchActive) {
      const dx = target.x - this.group.position.x;
      const dz = target.z - this.group.position.z;
      this.smoothRotateToward(Math.atan2(dx, dz), dt * 6);
    }

    // Never keep muzzle flash lit in idle showcase poses
    this.muzzleFlashMesh.visible = false;

    this.applyProceduralRig(dt, elapsed, target, false, reducedMotion);

    if (this.showcasePose === 'marksman_laser' && !this.blastFlinchActive) {
      this.group.updateMatrixWorld(true);
      this.updateMarksmanLaser(target, 0.75, elapsed, true);
    }
  }

  private startBurst(): void {
    this.burstRemaining = this.cfg.burstCount;
    this.burstShotTimer = 0.06;
    this.burstIndex = 0;
  }

  private fireSingleRound(
    playerEyePos: THREE.Vector3,
    horizDist: number,
    events: EventBus,
    onShootPlayer: (damage: number, origin: THREE.Vector3) => void,
  ): void {
    this.group.updateMatrixWorld(true);
    const muzzleWorld = this.muzzleAnchor.getWorldPosition(this.tmpA).clone();

    // Brief crisp fiery amber burst at rifle barrel tip strictly for 0.06s
    this.muzzleFlashTimer = MUZZLE_FLASH_SECONDS;
    this.firingTimer = 0.75;
    this.muzzleFlashMesh.visible = true;
    this.muzzleFlashMesh.rotation.z = this.rng() * Math.PI * 2;
    this.recoilKick = 1.0;

    // Fair tactical accuracy: first burst shot acts as a readable warning tracer
    const distFactor = THREE.MathUtils.clamp(1.12 - horizDist / 44, 0.28, 1.0);
    const firstShotGrace = this.role === 'marksman' ? 1.0 : this.burstIndex === 0 ? 0.58 : 1.0;
    const hitChance = this.cfg.accuracyBase * distFactor * firstShotGrace;
    const didHit = this.rng() < hitChance;

    const tracerTarget = playerEyePos.clone();
    if (!didHit) {
      const missSpread = 0.45 + horizDist * 0.032;
      tracerTarget.x += (this.rng() - 0.5) * 2 * missSpread;
      tracerTarget.y += (this.rng() - 0.35) * missSpread * 0.9;
      tracerTarget.z += (this.rng() - 0.5) * 2 * missSpread;
    } else {
      tracerTarget.y -= 0.14;
    }

    events.emit('enemy:fire', {
      origin: muzzleWorld,
      target: tracerTarget,
      role: this.role,
    });

    if (didHit) {
      onShootPlayer(this.cfg.shotDamage, muzzleWorld);
    }
  }

  private claimBestCoverNode(coverNodes: CoverNode[], playerPos: THREE.Vector3): void {
    let best: CoverNode | null = null;
    let bestScore = -Infinity;

    for (const node of coverNodes) {
      if (node.occupiedBy !== null && node.occupiedBy !== this.id) continue;
      if (Math.abs(node.position.y - this.baseElevation) > 1.35) continue;

      const distToPlayer = Math.hypot(
        node.position.x - playerPos.x,
        node.position.z - playerPos.z,
      );
      const distFromSelf = Math.hypot(
        node.position.x - this.group.position.x,
        node.position.z - this.group.position.z,
      );

      let score = -distFromSelf * 0.55;
      const midRange = (this.cfg.preferredMinRange + this.cfg.preferredMaxRange) * 0.5;
      score -= Math.abs(distToPlayer - midRange) * 0.7;

      if (this.role === 'marksman') {
        if (node.zone === 'safehouse-upper' || node.zone === 'scaffolding' || node.zone === 'porch') {
          score += 9.5;
        }
        if (node.height === 'high') score += 2.5;
      } else if (this.role === 'breacher') {
        if (node.zone === 'courtyard' || node.zone === 'flank-west' || node.zone === 'flank-east') {
          score += 5.0;
        }
        if (distToPlayer < 13) score += 4.5;
      } else {
        if (node.height === 'low') score += 2.2;
      }

      score += this.rng() * 3.0;

      if (score > bestScore) {
        bestScore = score;
        best = node;
      }
    }

    if (best) {
      this.releaseCover();
      best.occupiedBy = this.id;
      this.claimedCover = best;
    }
  }

  private releaseCover(): void {
    if (this.claimedCover && this.claimedCover.occupiedBy === this.id) {
      this.claimedCover.occupiedBy = null;
    }
    this.claimedCover = null;
  }

  private stepPositionToward(targetX: number, targetZ: number, speed: number, dt: number): void {
    const dx = targetX - this.group.position.x;
    const dz = targetZ - this.group.position.z;
    const dist = Math.hypot(dx, dz);
    if (dist < 1e-4) return;

    const step = Math.min(dist, speed * dt);
    const nx = THREE.MathUtils.clamp(
      this.group.position.x + (dx / dist) * step,
      COMPOUND_BOUNDS.minX + 1.2,
      COMPOUND_BOUNDS.maxX - 1.2,
    );
    const nz = THREE.MathUtils.clamp(
      this.group.position.z + (dz / dist) * step,
      COMPOUND_BOUNDS.minZ + 1.2,
      COMPOUND_BOUNDS.maxZ - 1.2,
    );
    this.group.position.x = nx;
    this.group.position.z = nz;
    this.moveSpeedCurrent = step / Math.max(dt, 1e-4);
  }

  private smoothRotateToward(targetYaw: number, rate: number): void {
    let diff = targetYaw - this.currentYaw;
    while (diff > Math.PI) diff -= Math.PI * 2;
    while (diff < -Math.PI) diff += Math.PI * 2;
    this.currentYaw += diff * Math.min(1, rate);
    this.group.rotation.y = this.currentYaw;
  }

  private applyProceduralRig(
    dt: number,
    elapsed: number,
    playerEyePos: THREE.Vector3,
    moving: boolean,
    reducedMotion: boolean,
  ): void {
    const motionScale = reducedMotion ? 0.35 : 1.0;
    const isBlastFlinch = this.blastFlinchActive || this.showcasePose === 'blast_flinch';
    const isBreacherShowcase = this.showcasePose === 'breacher_advance';

    if (moving && this.moveSpeedCurrent > 0.25) {
      this.walkPhase += dt * (4.6 + this.moveSpeedCurrent * 1.45);
    } else if (!this.showcaseLocked) {
      this.walkPhase += dt * 0.5;
    }

    const strideAmp = moving
      ? Math.min(1, this.moveSpeedCurrent / this.cfg.moveSpeed) * 0.44 * motionScale
      : 0;
    const legSwing = Math.sin(this.walkPhase) * strideAmp;
    const bounce = moving ? Math.abs(Math.cos(this.walkPhase)) * 0.026 * motionScale : 0;

    // Grounded athletic combat stance:
    // - On breacher_advance (crouch = 0.52): pelvis drops EXACTLY -0.18m (0.52 * 0.346 = 0.180m)
    // - Wide staggered bent-knee tactical foot stance with boots planted flush at y = 0.000!
    const crouch = isBlastFlinch ? 1.0 : this.crouchAlpha;
    const blastExtraDrop = isBlastFlinch ? 0.06 : 0;
    const crouchDrop = crouch * 0.346 + blastExtraDrop;
    this.pelvisGroup.position.set(
      this.leanAlpha * 0.22,
      0.885 - crouchDrop + bounce,
      crouch * 0.05 + (isBlastFlinch ? -0.04 : 0),
    );
    this.pelvisGroup.rotation.z = -this.leanAlpha * 0.22;
    this.pelvisGroup.rotation.x = isBlastFlinch ? 0.18 : 0.03 + crouch * 0.10;

    // Wide staggered athletic combat stance (lead left foot forward + splayed out, rear right power foot braced back & bladed!)
    const stanceSpread = 0.036 + crouch * 0.072;
    const strideLeadBias = isBreacherShowcase ? 0.06 : 0;

    this.leftLegPivot.position.set(
      0.11 + stanceSpread,
      -0.02 + crouch * 0.112 + (isBlastFlinch ? 0.04 : 0),
      0.05 + crouch * 0.12 + strideLeadBias * 0.45,
    );
    this.leftLegPivot.rotation.x = legSwing - 0.12 - crouch * 0.50 - strideLeadBias;
    this.leftLegPivot.rotation.y = 0.12 + crouch * 0.08;
    this.leftLegPivot.rotation.z = 0.10 + crouch * 0.18;

    this.rightLegPivot.position.set(
      -0.11 - stanceSpread,
      -0.02 + crouch * 0.172 + (isBlastFlinch ? 0.05 : 0),
      -0.04 - crouch * 0.11 - strideLeadBias * 0.35,
    );
    this.rightLegPivot.rotation.x = -legSwing + 0.12 + crouch * 0.54 + strideLeadBias;
    this.rightLegPivot.rotation.y = -0.18 - crouch * 0.09;
    this.rightLegPivot.rotation.z = -0.11 - crouch * 0.18;

    // Torso breathing, aggressive ~16° forward combat cant, bladed tactical shoulder & impact/blast flinch
    const breath = Math.sin(elapsed * 2.4 + this.walkPhase * 0.2) * 0.012 * motionScale;
    const flinchK = this.flinchTimer > 0 ? this.flinchTimer / 0.24 : 0;
    const bladedYaw = -0.24 - crouch * 0.08 + (moving ? Math.sin(this.walkPhase) * 0.05 * motionScale : 0);

    if (isBlastFlinch) {
      // Dramatic deep cover duck & blast-flinch reaction: torso hunched low & rolled away from fireball,
      // head tucked down defensively behind cover, rifle dropped low out of aim!
      this.torsoPivot.rotation.x = 0.58 + breath * 0.5;
      this.torsoPivot.rotation.z = -this.blastFlinchSide * 0.24;
      this.torsoPivot.rotation.y = -this.blastFlinchSide * 0.40;

      this.headPivot.position.set(0, 0.48, 0.03);
      this.headPivot.rotation.x = 0.36;
      this.headPivot.rotation.y = -this.blastFlinchSide * 0.28;
      this.headPivot.rotation.z = -this.blastFlinchSide * 0.16;

      this.weaponArmPivot.position.set(0, 0.33, 0.08);
      this.weaponArmPivot.rotation.x = 0.32;
      this.weaponArmPivot.rotation.y = -this.blastFlinchSide * 0.32;
      this.weaponArmPivot.rotation.z = this.blastFlinchSide * 0.34;
      return;
    }

    this.torsoPivot.rotation.x =
      0.09 + crouch * 0.21 + breath + this.flinchPitch * flinchK;
    this.torsoPivot.rotation.z = -this.leanAlpha * 0.20 + this.flinchRoll * flinchK;
    this.torsoPivot.rotation.y = bladedYaw;

    // Head & shouldered carbine track player elevation cleanly from bladed shoulder with authentic cheek-weld!
    const dy = playerEyePos.y - (this.group.position.y + 1.44 - crouchDrop);
    const horiz = Math.max(
      1.0,
      Math.hypot(
        playerEyePos.x - this.group.position.x,
        playerEyePos.z - this.group.position.z,
      ),
    );
    const pitchToPlayer = THREE.MathUtils.clamp(Math.atan2(dy, horiz), -0.58, 0.58);
    const combinedBodyPitch = this.pelvisGroup.rotation.x + this.torsoPivot.rotation.x;

    // Subtle cheek-weld head tuck toward right stock comb while keeping goggles locked dead onto target
    this.headPivot.position.set(-0.014, 0.496, 0.028);
    this.headPivot.rotation.x = -pitchToPlayer * 0.84 - combinedBodyPitch * 0.88;
    this.headPivot.rotation.y = -bladedYaw * 0.94;
    this.headPivot.rotation.z = -0.09;

    const armBob = moving ? Math.sin(this.walkPhase * 2) * 0.02 * motionScale : 0;
    this.weaponArmPivot.position.set(0, 0.405, 0.05 + crouch * 0.035 - this.recoilKick * 0.04);
    this.weaponArmPivot.rotation.x =
      -pitchToPlayer - combinedBodyPitch - this.recoilKick * 0.12 + armBob;
    this.weaponArmPivot.rotation.y = -bladedYaw * 0.92;
    this.weaponArmPivot.rotation.z = 0.04;
  }

  private updateMarksmanLaser(
    targetWorld: THREE.Vector3,
    lockProgress: number,
    elapsed: number,
    fixedShowcaseOpacity = false,
  ): void {
    this.group.updateMatrixWorld(true);

    // 1. Primary Telegraph: Authentic Call of Duty Anisotropic Diamond Sniper Scope Glint
    if (this.scopeGlint && this.scopeGlintMat) {
      this.scopeGlint.visible = true;
      const intensity = fixedShowcaseOpacity ? 1.28 : 0.78 + lockProgress * 0.62;
      const pulse = fixedShowcaseOpacity
        ? 1.0
        : 0.88 + Math.sin(elapsed * (lockProgress > 0.7 ? 24 : 9)) * 0.14;
      this.scopeGlintMat.uniforms.uIntensity.value = intensity;
      this.scopeGlintMat.uniforms.uPulse.value = pulse;
    }

    // 2. Ultra-subtle 1.2mm distant tactical IR emitter trace — STRICTLY clamped >= 4.5m short of player
    //    and <= 5.5m (showcase) / 10.5m (live) max length so it NEVER crosses any camera near-plane!
    if (!this.laserBeam || !this.laserMat) return;

    const emitterWorld = this.muzzleAnchor.getWorldPosition(this.tmpA);
    const aimWorld = this.tmpD.copy(targetWorld);
    aimWorld.y = Math.max(0.45, targetWorld.y - 0.24);

    const localStart = this.group.worldToLocal(this.tmpB.copy(emitterWorld));
    const localEnd = this.group.worldToLocal(this.tmpC.copy(aimWorld));
    const localDelta = this.tmpE.subVectors(localEnd, localStart);
    const dist = localDelta.length();

    // Always terminate at least 4.5m (> 3.5m) short of target/camera and cap far short of foreground cameras
    const maxSafeBeam = fixedShowcaseOpacity ? 5.2 : 10.5;
    const clampedLen = Math.min(dist - 4.5, maxSafeBeam);
    if (clampedLen < 0.4) {
      this.laserBeam.visible = false;
      return;
    }

    localDelta.divideScalar(dist);

    this.laserBeam.visible = true;
    this.laserBeam.position.copy(localStart);
    this.laserBeam.quaternion.setFromUnitVectors(LASER_FORWARD_Z, localDelta);
    this.laserBeam.scale.set(1, 1, clampedLen);

    if (fixedShowcaseOpacity) {
      this.laserMat.opacity = 0.14;
    } else {
      const urgentPulse =
        lockProgress > 0.72 ? 0.82 + Math.abs(Math.sin(elapsed * 32)) * 0.18 : 1.0;
      this.laserMat.opacity = THREE.MathUtils.clamp(0.11 + lockProgress * 0.06, 0.1, 0.18) * urgentPulse;
    }
  }

  private setLaserVisible(visible: boolean): void {
    if (this.laserBeam) this.laserBeam.visible = visible;
    if (this.scopeGlint) this.scopeGlint.visible = visible;
  }

  private updateMuzzleFlash(dt: number): void {
    if (this.muzzleFlashTimer > 0 && this.firingTimer > 0) {
      this.muzzleFlashTimer = Math.max(0, this.muzzleFlashTimer - dt);
      this.muzzleFlashMesh.visible = this.muzzleFlashTimer > 0;
    } else if (this.muzzleFlashMesh.visible) {
      this.muzzleFlashMesh.visible = false;
    }
  }

  private updateDeathCollapse(dt: number): void {
    this.deathElapsed += dt;

    // 1. Weighted directional collapse onto ground over 0.62s
    const collapseDur = this.deathExplosive ? 0.78 : 0.62;
    const t = Math.min(1, this.deathElapsed / collapseDur);
    const ease = 1 - Math.pow(1 - t, 3);

    if (t < 1) {
      this.deathVelocity.y -= 16.5 * dt;
      this.group.position.x = THREE.MathUtils.clamp(
        this.group.position.x + this.deathVelocity.x * dt,
        COMPOUND_BOUNDS.minX + 1.0,
        COMPOUND_BOUNDS.maxX - 1.0,
      );
      this.group.position.z = THREE.MathUtils.clamp(
        this.group.position.z + this.deathVelocity.z * dt,
        COMPOUND_BOUNDS.minZ + 1.0,
        COMPOUND_BOUNDS.maxZ - 1.0,
      );
      this.group.position.y = Math.max(
        this.baseElevation,
        this.group.position.y + this.deathVelocity.y * dt,
      );
      this.deathVelocity.x *= Math.exp(-4.5 * dt);
      this.deathVelocity.z *= Math.exp(-4.5 * dt);
    }

    this.rigRoot.position.y = 0.14 * ease;
    this.rigRoot.rotation.x = -Math.PI * 0.48 * ease;
    this.rigRoot.rotation.z = this.deathFallSide * 0.3 * ease;

    this.pelvisGroup.position.set(0, 0.90 * (1 - ease * 0.14), 0);
    this.pelvisGroup.rotation.set(0, 0, 0);
    this.torsoPivot.rotation.set(0, 0, 0);
    this.leftLegPivot.position.set(0.11, -0.02, 0);
    this.rightLegPivot.position.set(-0.11, -0.02, 0);
    this.leftLegPivot.rotation.set(0.32 * ease, 0, 0.06 * ease);
    this.rightLegPivot.rotation.set(-0.22 * ease, 0, -0.06 * ease);
    this.weaponArmPivot.position.set(0, 0.40, 0.04);
    this.weaponArmPivot.rotation.set(-0.82 * ease, 0, this.deathFallSide * 0.4 * ease);
    this.headPivot.position.set(0, 0.5, 0.01);
    this.headPivot.rotation.set(-0.35 * ease, 0, 0);

    // 2. Persist on battlefield for 5s, then sink cleanly into terrain without mutating shared materials
    if (this.deathElapsed >= CORPSE_PERSIST_SECONDS) {
      const fadeT = Math.min(
        1,
        (this.deathElapsed - CORPSE_PERSIST_SECONDS) / CORPSE_FADE_SECONDS,
      );
      const sinkEase = fadeT * fadeT;
      this.rigRoot.position.y = 0.14 - sinkEase * 0.65;
      this.rigRoot.scale.set(
        this.cfg.scaleX * (1 - sinkEase * 0.15),
        this.cfg.scaleY * (1 - sinkEase * 0.55),
        this.cfg.scaleZ * (1 - sinkEase * 0.15),
      );

      if (fadeT >= 1) {
        this.readyForRemoval = true;
      }
    }
  }
}
