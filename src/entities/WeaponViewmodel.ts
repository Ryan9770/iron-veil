import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { WeaponId } from '../types/contracts';
import { disposeObject3D } from '../utils/dispose';

export interface ViewmodelUpdateState {
  adsAlpha: number;
  tacSprintAlpha: number;
  moveSpeed: number;
  grounded: boolean;
  crouching: boolean;
  sliding: boolean;
  lookDeltaX: number;
  lookDeltaY: number;
  reloading: boolean;
  reloadProgress: number;
  reducedMotion: boolean;
}

interface SpringState {
  value: number;
  velocity: number;
}

interface SpringVec3 {
  x: SpringState;
  y: SpringState;
  z: SpringState;
}

// -----------------------------------------------------------------------------
// Calibrated Optical Sight & Framing Coordinates
// When adsAlpha === 1.0, weaponPivot translates to (0, -OPTIC_Y, ADS_Z) with
// zero rotation so the holographic/RMR reticle center sits at EXACT camera-local
// (x = 0.0, y = 0.0) straight down the -Z center ray!
// -----------------------------------------------------------------------------
const M4_EOTECH_Y = 0.0735;
const M4_EOTECH_Z = 0.008;
const M4_HIP_POS = new THREE.Vector3(0.136, -0.140, -0.312);
const M4_HIP_ROT = new THREE.Euler(0.012, 0.028, -0.014, 'YXZ');
const M4_ADS_POS = new THREE.Vector3(0, -M4_EOTECH_Y, -0.245); // Optic sits at z = -0.237

const M19_RMR_Y = 0.0414;
const M19_RMR_Z = 0.028;
const M19_HIP_POS = new THREE.Vector3(0.094, -0.130, -0.325);
const M19_HIP_ROT = new THREE.Euler(0.010, 0.020, -0.012, 'YXZ');
const M19_ADS_POS = new THREE.Vector3(0, -M19_RMR_Y, -0.243); // RMR sits at z = -0.215 (dead-center x=0, y=0)

// Authentic centered bodycam retention framing directly matching bodycam_game.webp
// Both chunky stitched gloved hands fill bottom-center ~25-28% of frame height
const M19_BODYCAM_POS = new THREE.Vector3(-0.008, -0.096, -0.262);
const M19_BODYCAM_ROT = new THREE.Euler(0.036, -0.022, 0.048, 'YXZ');

const INSPECT_DURATION = 2.25;
const SWAP_DURATION = 0.28;
const GRENADE_THROW_DURATION = 0.62;

const UNIT_Y = new THREE.Vector3(0, 1, 0);

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function easeOutCubic(t: number): number {
  const u = 1 - clamp(t, 0, 1);
  return 1 - u * u * u;
}

function easeInOutCubic(t: number): number {
  const x = clamp(t, 0, 1);
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

function stepSpring(
  spring: SpringState,
  target: number,
  stiffness: number,
  damping: number,
  dt: number,
): number {
  const force = (target - spring.value) * stiffness;
  spring.velocity += force * dt;
  spring.velocity *= Math.exp(-damping * dt);
  spring.value += spring.velocity * dt;
  return spring.value;
}

function createSpringVec3(): SpringVec3 {
  return {
    x: { value: 0, velocity: 0 },
    y: { value: 0, velocity: 0 },
    z: { value: 0, velocity: 0 },
  };
}

function resetSpringVec3(s: SpringVec3): void {
  s.x.value = 0;
  s.x.velocity = 0;
  s.y.value = 0;
  s.y.velocity = 0;
  s.z.value = 0;
  s.z.velocity = 0;
}

// -----------------------------------------------------------------------------
// Geometry Authoring & Merge-Batching Helpers
// Keeps draw calls <= 12 active and total viewmodel geometries <= 24!
// -----------------------------------------------------------------------------

const BATCH_MATRIX = new THREE.Matrix4();
const BATCH_POS = new THREE.Vector3();
const BATCH_EULER = new THREE.Euler(0, 0, 0, 'XYZ');
const BATCH_QUAT = new THREE.Quaternion();
const BATCH_SCALE = new THREE.Vector3();
const BATCH_COLOR = new THREE.Color();

/**
 * Projects clean box-planar UVs in meters so ExtrudeGeometry & chamfered parts
 * sample micro-grain and anodized wear cleanly instead of tiny 0.02m UV slivers.
 */
function applyBoxPlanarUVs(geo: THREE.BufferGeometry, uvScale: number): void {
  const pos = geo.getAttribute('position');
  let norm = geo.getAttribute('normal');
  if (!norm) {
    geo.computeVertexNormals();
    norm = geo.getAttribute('normal');
  }
  const uvs = new Float32Array(pos.count * 2);
  for (let i = 0; i < pos.count; i += 1) {
    const px = pos.getX(i);
    const py = pos.getY(i);
    const pz = pos.getZ(i);
    const ax = Math.abs(norm.getX(i));
    const ay = Math.abs(norm.getY(i));
    const az = Math.abs(norm.getZ(i));

    if (ax >= ay && ax >= az) {
      uvs[i * 2] = pz * uvScale;
      uvs[i * 2 + 1] = py * uvScale;
    } else if (ay >= ax && ay >= az) {
      uvs[i * 2] = px * uvScale;
      uvs[i * 2 + 1] = pz * uvScale;
    } else {
      uvs[i * 2] = px * uvScale;
      uvs[i * 2 + 1] = py * uvScale;
    }
  }
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
}

function remapQuadAtlasUVs(
  geo: THREE.BufferGeometry,
  uMin: number,
  vMin: number,
  uMax: number,
  vMax: number,
): void {
  const uv = geo.getAttribute('uv');
  if (!uv) return;
  for (let i = 0; i < uv.count; i += 1) {
    const u = uv.getX(i);
    const v = uv.getY(i);
    uv.setXY(i, lerp(uMin, uMax, u), lerp(vMin, vMax, v));
  }
  uv.needsUpdate = true;
}

class GeometryBatcher {
  private readonly parts: THREE.BufferGeometry[] = [];

  add(
    source: THREE.BufferGeometry,
    colorHex: number,
    x = 0,
    y = 0,
    z = 0,
    rx = 0,
    ry = 0,
    rz = 0,
    sx = 1,
    sy = 1,
    sz = 1,
    planarUvScale = 0,
    disposeSource = true,
  ): void {
    const g = source.index ? source.toNonIndexed() : source.clone();
    if (disposeSource) {
      source.dispose();
    }

    // Strip non-standard attributes so mergeGeometries succeeds cleanly
    for (const key of Object.keys(g.attributes)) {
      if (key !== 'position' && key !== 'normal' && key !== 'uv') {
        g.deleteAttribute(key);
      }
    }

    BATCH_POS.set(x, y, z);
    BATCH_EULER.set(rx, ry, rz, 'XYZ');
    BATCH_QUAT.setFromEuler(BATCH_EULER);
    BATCH_SCALE.set(sx, sy, sz);
    BATCH_MATRIX.compose(BATCH_POS, BATCH_QUAT, BATCH_SCALE);
    g.applyMatrix4(BATCH_MATRIX);

    if (!g.getAttribute('normal')) {
      g.computeVertexNormals();
    }
    if (planarUvScale > 0 || !g.getAttribute('uv')) {
      applyBoxPlanarUVs(g, planarUvScale > 0 ? planarUvScale : 6.0);
    }

    const pos = g.getAttribute('position');
    const colors = new Float32Array(pos.count * 3);
    BATCH_COLOR.setHex(colorHex);
    for (let i = 0; i < pos.count; i += 1) {
      colors[i * 3] = BATCH_COLOR.r;
      colors[i * 3 + 1] = BATCH_COLOR.g;
      colors[i * 3 + 2] = BATCH_COLOR.b;
    }
    g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    this.parts.push(g);
  }

  addTransformed(
    source: THREE.BufferGeometry,
    colorHex: number,
    matrix: THREE.Matrix4,
    planarUvScale = 0,
    disposeSource = true,
    preserveVertexColors = false,
  ): void {
    const g = source.index ? source.toNonIndexed() : source.clone();
    if (disposeSource) {
      source.dispose();
    }

    const keepColor = preserveVertexColors && Boolean(g.getAttribute('color'));
    for (const key of Object.keys(g.attributes)) {
      if (key !== 'position' && key !== 'normal' && key !== 'uv' && !(keepColor && key === 'color')) {
        g.deleteAttribute(key);
      }
    }

    g.applyMatrix4(matrix);
    if (!g.getAttribute('normal')) {
      g.computeVertexNormals();
    }
    if (planarUvScale > 0 || !g.getAttribute('uv')) {
      applyBoxPlanarUVs(g, planarUvScale > 0 ? planarUvScale : 6.0);
    }

    if (!keepColor) {
      const pos = g.getAttribute('position');
      const colors = new Float32Array(pos.count * 3);
      BATCH_COLOR.setHex(colorHex);
      for (let i = 0; i < pos.count; i += 1) {
        colors[i * 3] = BATCH_COLOR.r;
        colors[i * 3 + 1] = BATCH_COLOR.g;
        colors[i * 3 + 2] = BATCH_COLOR.b;
      }
      g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    }
    this.parts.push(g);
  }

  build(): THREE.BufferGeometry {
    if (this.parts.length === 0) {
      return new THREE.BufferGeometry();
    }
    const merged = mergeGeometries(this.parts, false);
    for (const part of this.parts) {
      part.dispose();
    }
    this.parts.length = 0;
    if (!merged) {
      throw new Error('WeaponViewmodel: Failed to merge procedural weapon geometries.');
    }
    merged.computeBoundingSphere();
    return merged;
  }
}

/**
 * Builds a chamfered 3D box with crisp beveled specular edges centered at (0,0,0).
 */
function createChamferedBox(
  width: number,
  height: number,
  depth: number,
  bevel = 0.0018,
): THREE.ExtrudeGeometry {
  const b = Math.min(bevel, width * 0.28, height * 0.28, depth * 0.28);
  const hw = Math.max(0.0002, width * 0.5 - b);
  const hh = Math.max(0.0002, height * 0.5 - b);
  const shape = new THREE.Shape();
  shape.moveTo(-hw, -hh);
  shape.lineTo(hw, -hh);
  shape.lineTo(hw, hh);
  shape.lineTo(-hw, hh);
  shape.closePath();

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: Math.max(0.0004, depth - b * 2),
    bevelEnabled: b > 0,
    bevelThickness: b,
    bevelSize: b,
    bevelSegments: 2,
    curveSegments: 2,
  });
  geo.center();
  return geo;
}

/**
 * Extrudes an arbitrary 2D cross-section polygon along Z (centered on Z = 0).
 */
function createProfileExtrude(
  points: ReadonlyArray<readonly [number, number]>,
  depth: number,
  bevel = 0.0016,
): THREE.ExtrudeGeometry {
  const shape = new THREE.Shape();
  const [x0, y0] = points[0];
  shape.moveTo(x0, y0);
  for (let i = 1; i < points.length; i += 1) {
    shape.lineTo(points[i][0], points[i][1]);
  }
  shape.closePath();

  const b = Math.min(bevel, depth * 0.25);
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: Math.max(0.0004, depth - b * 2),
    bevelEnabled: b > 0,
    bevelThickness: b,
    bevelSize: b,
    bevelSegments: 2,
  });
  geo.translate(0, 0, -(depth - b * 2) * 0.5);
  return geo;
}

/**
 * Extrudes a chamfered hollow 2D frame (outer silhouette + inner aperture cutout)
 * along Z centered on Z = 0 — ideal for dual-shell EOTech EXPS3 & compact RMR hoods.
 */
function createHollowProfileExtrude(
  outerPts: ReadonlyArray<readonly [number, number]>,
  innerPts: ReadonlyArray<readonly [number, number]>,
  depth: number,
  bevel = 0.0006,
): THREE.ExtrudeGeometry {
  const shape = new THREE.Shape();
  shape.moveTo(outerPts[0][0], outerPts[0][1]);
  for (let i = 1; i < outerPts.length; i += 1) {
    shape.lineTo(outerPts[i][0], outerPts[i][1]);
  }
  shape.closePath();

  const hole = new THREE.Path();
  hole.moveTo(innerPts[0][0], innerPts[0][1]);
  for (let i = 1; i < innerPts.length; i += 1) {
    hole.lineTo(innerPts[i][0], innerPts[i][1]);
  }
  hole.closePath();
  shape.holes.push(hole);

  const b = Math.min(bevel, depth * 0.22);
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: Math.max(0.0004, depth - b * 2),
    bevelEnabled: b > 0,
    bevelThickness: b,
    bevelSize: b,
    bevelSegments: 2,
  });
  geo.translate(0, 0, -(depth - b * 2) * 0.5);
  return geo;
}

/**
 * Flat 2D polygon lens geometry matching a chamfered optic window aperture cleanly.
 */
function createChamferedLensGeo(
  pts: ReadonlyArray<readonly [number, number]>,
): THREE.ShapeGeometry {
  const shape = new THREE.Shape();
  shape.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i += 1) {
    shape.lineTo(pts[i][0], pts[i][1]);
  }
  shape.closePath();
  return new THREE.ShapeGeometry(shape);
}

/**
 * Sculpted smooth organic ellipsoid for joint domes & rounded knuckle caps.
 */
function createOrganicEllipsoid(
  rx: number,
  ry: number,
  rz: number,
  segW = 14,
  segH = 10,
  taperZ = 0,
): THREE.BufferGeometry {
  const geo = new THREE.SphereGeometry(1, segW, segH);
  const pos = geo.getAttribute('position');
  for (let i = 0; i < pos.count; i += 1) {
    const ux = pos.getX(i);
    const uy = pos.getY(i);
    const uz = pos.getZ(i);
    const taper = 1 + taperZ * uz;
    pos.setXYZ(i, ux * rx * taper, uy * ry * taper, uz * rz);
  }
  pos.needsUpdate = true;
  geo.computeVertexNormals();
  return geo;
}

/**
 * Flat-contoured anatomical superellipsoid shell for realistic metacarpal backs,
 * taut gloved palms, and sleek molded thermoplastic knuckle armor pads
 * (eliminates bulbous Mickey-Mouse spheres while staying 100% organic!).
 */
function createAnatomicalMetacarpalPad(
  rx: number,
  ry: number,
  rz: number,
  segW = 14,
  segH = 10,
  taperZ = 0,
  flatness = 0.76,
): THREE.BufferGeometry {
  const geo = new THREE.SphereGeometry(1, segW, segH);
  const pos = geo.getAttribute('position');
  const flatY = Math.min(0.94, flatness + 0.06);
  for (let i = 0; i < pos.count; i += 1) {
    const ux = pos.getX(i);
    const uy = pos.getY(i);
    const uz = pos.getZ(i);
    const sx = Math.sign(ux) * Math.pow(Math.abs(ux), flatness);
    const sy = Math.sign(uy) * Math.pow(Math.abs(uy), flatY);
    const sz = Math.sign(uz) * Math.pow(Math.abs(uz), flatness);
    const taper = 1 + taperZ * sz;
    pos.setXYZ(i, sx * rx * taper, sy * ry * taper, sz * rz);
  }
  pos.needsUpdate = true;
  geo.computeVertexNormals();
  return geo;
}

/**
 * Water-tight, outward-facing tapered combat-shirt forearm lathe with optional
 * asymmetric organic cloth-fold modulation and oval anatomical cross-section.
 * Points strictly ascend from bottom elbow (-Y, rElbow) to top wrist (+Y, rWrist)
 * so THREE.LatheGeometry generates outward CCW faces with CLOSED caps.
 */
function createSculptedSleeveLathe(
  rWrist: number,
  rElbow: number,
  length: number,
  folds = 3,
  radialSegs = 18,
  ovalScaleX = 1.0,
  ovalScaleZ = 1.0,
): THREE.BufferGeometry {
  const pts: THREE.Vector2[] = [];
  const steps = folds > 0 ? 26 : 12;
  const half = length * 0.5;
  const yElbow = -half;
  const yWrist = half;
  const endMargin = Math.min(0.006, length * 0.12);

  // Closed rounded cap at elbow end (-Y): strictly ascending Y -> outward CCW faces
  pts.push(new THREE.Vector2(0, yElbow));
  pts.push(new THREE.Vector2(rElbow * 0.62, yElbow + endMargin * 0.18));
  pts.push(new THREE.Vector2(rElbow * 0.94, yElbow + endMargin * 0.62));

  // Smooth anatomical taper from elbow (t = 0, -Y) up to tight wrist (t = 1, +Y)
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const y = lerp(yElbow + endMargin, yWrist - endMargin, t);
    const taperCurve = Math.pow(t, 0.86);
    const baseR = lerp(rElbow, rWrist, taperCurve);
    // Subtle sculpted base cuff hem lip right before watch/glove transition
    const hemLip =
      folds > 0 && t > 0.80 && t < 0.93
        ? Math.sin(((t - 0.80) / 0.13) * Math.PI) * 0.0018
        : 0;
    const r = Math.max(0.006, baseR + hemLip);
    pts.push(new THREE.Vector2(r, y));
  }

  // Closed rounded cap at wrist end (+Y): embeds flush inside watch strap & glove wrist
  pts.push(new THREE.Vector2(rWrist * 0.90, yWrist - endMargin * 0.50));
  pts.push(new THREE.Vector2(rWrist * 0.56, yWrist - endMargin * 0.14));
  pts.push(new THREE.Vector2(0, yWrist));

  const geo = new THREE.LatheGeometry(pts, radialSegs);

  // Apply anatomical oval cross-section & multi-ring asymmetric Crye G3 cloth folds
  if (folds > 0 || ovalScaleX !== 1.0 || ovalScaleZ !== 1.0) {
    const pos = geo.getAttribute('position');
    const uvs = geo.getAttribute('uv');
    for (let i = 0; i < pos.count; i += 1) {
      const px = pos.getX(i);
      const py = pos.getY(i);
      const pz = pos.getZ(i);
      const radial = Math.hypot(px, pz);
      if (radial < 0.0005) continue;

      const t = clamp((py - yElbow) / Math.max(0.001, length), 0, 1);
      const theta = Math.atan2(pz, px);
      const capEnv = smoothstep(0.04, 0.13, t) * (1 - smoothstep(0.88, 0.97, t));

      let dr = 0;
      if (folds > 0) {
        // Multi-ring asymmetric helical Crye G3 fabric gathers & pleats (ZERO smooth pipe!)
        const f1 = Math.sin(t * Math.PI * 2 * (folds + 1.2) + Math.cos(theta - 0.55) * 1.45) * 0.0022;
        const f2 = Math.sin(t * Math.PI * 2 * (folds * 2.1 + 0.7) - Math.sin(theta * 2.0 + 0.85) * 1.15) * 0.0013;
        const cuffBunch =
          Math.exp(-Math.pow((t - 0.83) / 0.07, 2)) *
          (0.0020 + 0.0011 * Math.sin(theta * 3.0 + 0.45));
        const underDrape = Math.max(0, -Math.sin(theta)) * Math.sin(t * Math.PI) * 0.0016;
        // Subtle sewn ripstop combat-shirt inner seam channel
        const seamDelta = Math.atan2(Math.sin(theta + 1.75), Math.cos(theta + 1.75));
        const seamCrease = -0.0011 * Math.exp(-Math.pow(seamDelta / 0.18, 2));
        dr = (f1 + f2 + cuffBunch + underDrape + seamCrease) * capEnv;
      }

      const scaleR = Math.max(0.45, (radial + dr) / radial);
      const ox = lerp(ovalScaleX, lerp(ovalScaleX, 1.0, 0.25), t);
      const oz = lerp(ovalScaleZ, lerp(ovalScaleZ, 1.0, 0.25), t);
      pos.setXYZ(i, px * scaleR * ox, py, pz * scaleR * oz);

      if (uvs) {
        // Preserve LatheGeometry's seam-free monotonic u (0..1): 2.0 x 2.5 yields 1:1 square
        // 3.5mm Crye G3 ripstop weave across the 0.226m circumference x 0.29m forearm length!
        uvs.setXY(i, uvs.getX(i) * 2.0, t * 2.5);
      }
    }
    pos.needsUpdate = true;
    if (uvs) uvs.needsUpdate = true;
  }

  geo.computeVertexNormals();
  return geo;
}

/**
 * Builds an organic Crye G3 combat-shirt forearm with baked per-vertex cloth-fold AO
 * shading calibrated against the neutral-luminance woven ripstop canvas texture so the
 * final albedo reads as muted Ranger Olive / Charcoal-Drab (#3e453b ridges, #2a3028 creases).
 */
function createSculptedCombatSleeveGeo(
  rWrist: number,
  rElbow: number,
  length: number,
  folds = 4,
  radialSegs = 22,
): THREE.BufferGeometry {
  const geo = createSculptedSleeveLathe(rWrist, rElbow, length, folds, radialSegs, 1.08, 0.90);
  const pos = geo.getAttribute('position');
  const colors = new Float32Array(pos.count * 3);
  const half = length * 0.5;
  const yElbow = -half;

  const ridgeCol = new THREE.Color(0x6c7766); // Highlighted Ranger Olive ripstop crests (~#474f43 final)
  const midCol = new THREE.Color(0x5e6959); // Base muted Ranger Olive-Drab (~#3e453b final)
  const creaseCol = new THREE.Color(0x434b3f); // Cloth-fold creases (~#2c322a final)
  const deepCol = new THREE.Color(0x32382f); // Deep crease pocket & cuff tuck shadow (~#21251f final)
  const tmpCol = new THREE.Color();

  for (let i = 0; i < pos.count; i += 1) {
    const px = pos.getX(i);
    const py = pos.getY(i);
    const pz = pos.getZ(i);
    const t = clamp((py - yElbow) / Math.max(0.001, length), 0, 1);
    const theta = Math.atan2(pz, px);

    // Recompute cloth-fold height signal for deterministic baked fold AO
    const f1 = Math.sin(t * Math.PI * 2 * (folds + 1.2) + Math.cos(theta - 0.55) * 1.45);
    const f2 = Math.sin(t * Math.PI * 2 * (folds * 2.1 + 0.7) - Math.sin(theta * 2.0 + 0.85) * 1.15);
    const seamDelta = Math.atan2(Math.sin(theta + 1.75), Math.cos(theta + 1.75));
    const seamAO = Math.exp(-Math.pow(seamDelta / 0.20, 2));
    const cuffShadow = smoothstep(0.90, 0.99, t);

    const foldSignal = clamp(0.54 + f1 * 0.30 + f2 * 0.18 - seamAO * 0.34 - cuffShadow * 0.28, 0, 1);
    if (foldSignal < 0.35) {
      tmpCol.lerpColors(deepCol, creaseCol, foldSignal / 0.35);
    } else if (foldSignal < 0.72) {
      tmpCol.lerpColors(creaseCol, midCol, (foldSignal - 0.35) / 0.37);
    } else {
      tmpCol.lerpColors(midCol, ridgeCol, (foldSignal - 0.72) / 0.28);
    }

    colors[i * 3] = tmpCol.r;
    colors[i * 3 + 1] = tmpCol.g;
    colors[i * 3 + 2] = tmpCol.b;
  }

  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return geo;
}

/**
 * Appends a dedicated Crye G3 folded Ranger Olive ripstop forearm + crisp folded cuff
 * hem seam & velcro cuff tab + matte rubber tactical watch strap & notched dark-titanium
 * watch bezel cleanly separating cuff from glove wrist.
 */
function appendCryeForearmAndWatch(
  sleeveBatch: GeometryBatcher,
  wristPos: readonly [number, number, number],
  elbowPos: readonly [number, number, number],
  rWrist: number,
  rElbow: number,
): void {
  const w = new THREE.Vector3(wristPos[0], wristPos[1], wristPos[2]);
  const e = new THREE.Vector3(elbowPos[0], elbowPos[1], elbowPos[2]);
  const axis = w.clone().sub(e); // Elbow (-Y) -> Wrist (+Y)
  const totalLen = Math.max(0.08, axis.length());
  const dir = axis.clone().normalize();
  const quat = new THREE.Quaternion().setFromUnitVectors(UNIT_Y, dir);
  const scaleOne = new THREE.Vector3(1, 1, 1);

  // 1. Crye G3 folded combat-shirt forearm running from elbow right up under the watch strap
  const cuffEnd = w.clone().addScaledVector(dir, -0.038);
  const sleeveLen = Math.max(0.06, cuffEnd.distanceTo(e));
  const sleeveMid = e.clone().add(cuffEnd).multiplyScalar(0.5);
  const sleeveMat = new THREE.Matrix4().compose(sleeveMid, quat, scaleOne);
  const cuffT = clamp(1 - 0.038 / totalLen, 0, 1);
  const rCuff = lerp(rElbow, rWrist, Math.pow(cuffT, 0.86));

  sleeveBatch.addTransformed(
    createSculptedCombatSleeveGeo(rCuff + 0.0014, rElbow, sleeveLen, 4, 22),
    0x5e6959,
    sleeveMat,
    0,
    true,
    true,
  );

  // Crisp folded double-thickness Crye G3 ripstop cuff hem + recessed stitched seam groove
  const hemCenter = w.clone().addScaledVector(dir, -0.058);
  const hemMat = new THREE.Matrix4().compose(hemCenter, quat, scaleOne);
  sleeveBatch.addTransformed(
    createSculptedSleeveLathe(rCuff + 0.0029, rCuff + 0.0033, 0.015, 0, 20, 1.07, 0.91),
    0x525c4e,
    hemMat,
    10.0,
  );
  // Dark folded hem shadow seam edging front & back of the turned cuff
  const hemSeamFront = w.clone().addScaledVector(dir, -0.0505);
  sleeveBatch.addTransformed(
    createSculptedSleeveLathe(rCuff + 0.0031, rCuff + 0.0028, 0.0024, 0, 20, 1.07, 0.91),
    0x2c322a,
    new THREE.Matrix4().compose(hemSeamFront, quat, scaleOne),
    12.0,
  );
  const hemSeamBack = w.clone().addScaledVector(dir, -0.0655);
  sleeveBatch.addTransformed(
    createSculptedSleeveLathe(rCuff + 0.0034, rCuff + 0.0035, 0.0024, 0, 20, 1.07, 0.91),
    0x333930,
    new THREE.Matrix4().compose(hemSeamBack, quat, scaleOne),
    12.0,
  );

  // Crye G3 angled ripstop velcro cuff adjustment tab across upper-outer cuff edge
  const watchUpBase = new THREE.Vector3(0.22, 0.96, -0.16).normalize();
  const watchNorm = watchUpBase.sub(dir.clone().multiplyScalar(watchUpBase.dot(dir))).normalize();
  const sideAxis = new THREE.Vector3().crossVectors(dir, watchNorm).normalize();
  const caseQuat = new THREE.Quaternion().setFromUnitVectors(UNIT_Y, watchNorm);

  const tabPos = hemCenter.clone().addScaledVector(watchNorm, rCuff + 0.0022).addScaledVector(sideAxis, -0.008);
  sleeveBatch.addTransformed(
    createChamferedBox(0.019, 0.0022, 0.0095, 0.0006),
    0x495245,
    new THREE.Matrix4().compose(tabPos, caseQuat, scaleOne),
    11.0,
  );

  // 2. Clean matte rubber tactical watch strap & dark-titanium notched bezel separating cuff from glove
  const watchDist = 0.043;
  const watchCenter = w.clone().addScaledVector(dir, -watchDist);
  const watchT = clamp(1 - watchDist / totalLen, 0, 1);
  const wristR = lerp(rElbow, rWrist, Math.pow(watchT, 0.86));

  // Matte-black ribbed rubber tactical watch band hugging oval wrist cleanly
  const strapMat = new THREE.Matrix4().compose(watchCenter, quat, scaleOne);
  sleeveBatch.addTransformed(
    createSculptedSleeveLathe(wristR + 0.0023, wristR + 0.0025, 0.0155, 0, 20, 1.06, 0.92),
    0x272b32,
    strapMat,
    11.0,
  );
  // Dual rubber strap keeper loops offset toward cuff
  const keeperPos = watchCenter.clone().addScaledVector(dir, -0.0058);
  sleeveBatch.addTransformed(
    createSculptedSleeveLathe(wristR + 0.0031, wristR + 0.0031, 0.0036, 0, 20, 1.06, 0.92),
    0x333841,
    new THREE.Matrix4().compose(keeperPos, quat, scaleOne),
    12.0,
  );

  // Lower dark-anodized watch housing lugs seated flush onto rubber band
  const lugPos = watchCenter.clone().addScaledVector(watchNorm, wristR + 0.0014);
  const lugMat = new THREE.Matrix4().compose(lugPos, caseQuat, scaleOne);
  sleeveBatch.addTransformed(
    createChamferedBox(0.0185, 0.0030, 0.0230, 0.0010),
    0x323740,
    lugMat,
    12.0,
  );

  // Sculpted 12-facet matte dark-titanium tactical watch bezel ring
  const bezelPos = watchCenter.clone().addScaledVector(watchNorm, wristR + 0.0027);
  const bezelMat = new THREE.Matrix4().compose(bezelPos, caseQuat, scaleOne);
  sleeveBatch.addTransformed(
    new THREE.CylinderGeometry(0.0102, 0.0112, 0.0030, 12),
    0x4c5460,
    bezelMat,
    12.0,
  );
  // Inner stepped bezel lip framing crystal
  const innerRimPos = watchCenter.clone().addScaledVector(watchNorm, wristR + 0.0038);
  sleeveBatch.addTransformed(
    new THREE.CylinderGeometry(0.0088, 0.0096, 0.0014, 12),
    0x39404b,
    new THREE.Matrix4().compose(innerRimPos, caseQuat, scaleOne),
    12.0,
  );

  // Subtle matte cardinal bezel index pips at 12/3/6/9 o'clock
  for (let i = 0; i < 4; i += 1) {
    const a = (i * Math.PI) / 2;
    const pipOffset = new THREE.Vector3()
      .addScaledVector(dir, Math.cos(a) * 0.0094)
      .addScaledVector(sideAxis, Math.sin(a) * 0.0094);
    const pipPos = bezelPos.clone().add(pipOffset).addScaledVector(watchNorm, 0.0015);
    sleeveBatch.addTransformed(
      createChamferedBox(0.0016, 0.0008, 0.0016, 0.0002),
      0x6d7785,
      new THREE.Matrix4().compose(pipPos, caseQuat, scaleOne),
      12.0,
    );
  }

  // Recessed matte dark non-reflective watch crystal/dial (ZERO bright grey disc, ZERO neon!)
  const dialPos = watchCenter.clone().addScaledVector(watchNorm, wristR + 0.0040);
  const dialMat = new THREE.Matrix4().compose(dialPos, caseQuat, scaleOne);
  sleeveBatch.addTransformed(
    new THREE.CylinderGeometry(0.0079, 0.0079, 0.0006, 16),
    0x181c22,
    dialMat,
    12.0,
  );

  // Dark-titanium knurled side crown & twin chronograph pushers
  const crownQuat = new THREE.Quaternion().setFromUnitVectors(UNIT_Y, sideAxis);
  for (const offsetAlong of [-0.0048, 0.0, 0.0048]) {
    const rBtn = offsetAlong === 0 ? 0.0016 : 0.0011;
    const pPos = bezelPos
      .clone()
      .addScaledVector(sideAxis, 0.0108)
      .addScaledVector(dir, offsetAlong);
    sleeveBatch.addTransformed(
      new THREE.CylinderGeometry(rBtn, rBtn, 0.0024, 8),
      0x5a6370,
      new THREE.Matrix4().compose(pPos, crownQuat, scaleOne),
      12.0,
    );
  }
}

/**
 * Appends ONE seamless continuous capped combat-shirt forearm running straight
 * from elbowPos (rElbow = 0.044m behind camera) into wristPos (rWrist = 0.028m
 * inside the palm), cleanly bridged by a closed overlapped velcro glove wrist collar.
 * When includeSleeve is false, appends only the velcro glove wrist collar (used when
 * the forearm sleeve is rendered on its dedicated Crye G3 combatSleeve mesh).
 */
function appendContinuousForearm(
  batcher: GeometryBatcher,
  wristPos: readonly [number, number, number],
  elbowPos: readonly [number, number, number],
  rWrist: number,
  rElbow: number,
  cuffColor: number,
  sleeveColor: number,
  folds = 3,
  radialSegs = 16,
  includeSleeve = true,
): void {
  const w = new THREE.Vector3(wristPos[0], wristPos[1], wristPos[2]);
  const e = new THREE.Vector3(elbowPos[0], elbowPos[1], elbowPos[2]);
  const axis = w.clone().sub(e); // Elbow (-Y) -> Wrist (+Y)
  const totalLen = Math.max(0.08, axis.length());
  const dir = axis.clone().normalize();
  const quat = new THREE.Quaternion().setFromUnitVectors(UNIT_Y, dir);
  const scaleOne = new THREE.Vector3(1, 1, 1);

  // 1. Optional continuous capped combat-shirt forearm with organic oval folds
  if (includeSleeve) {
    const sleeveMid = e.clone().add(w).multiplyScalar(0.5);
    const sleeveMat = new THREE.Matrix4().compose(sleeveMid, quat, scaleOne);
    batcher.addTransformed(
      createSculptedSleeveLathe(rWrist, rElbow, totalLen, folds, radialSegs, 1.07, 0.91),
      sleeveColor,
      sleeveMat,
      0,
    );
  }

  // 2. Closed overlapped velcro tactical glove wrist collar seated flush over wrist junction
  const collarLen = 0.048;
  const collarCenter = w.clone().addScaledVector(dir, -collarLen * 0.36);
  const collarMat = new THREE.Matrix4().compose(collarCenter, quat, scaleOne);
  batcher.addTransformed(
    createSculptedSleeveLathe(rWrist * 0.96, rWrist + 0.0022, collarLen, 0, radialSegs, 1.05, 0.92),
    cuffColor,
    collarMat,
    10.0,
  );

  // Low-profile velcro wrist closure strap molded flush onto outer collar
  const outerHint = new THREE.Vector3(0, 1, 0);
  const outerNormal = outerHint.sub(dir.clone().multiplyScalar(outerHint.dot(dir))).normalize();
  const tabPos = collarCenter.clone().addScaledVector(outerNormal, rWrist + 0.0014);
  const tabQuat = new THREE.Quaternion().setFromUnitVectors(UNIT_Y, outerNormal);
  const tabMat = new THREE.Matrix4().compose(tabPos, tabQuat, scaleOne);
  batcher.addTransformed(
    createChamferedBox(0.018, 0.0026, 0.013, 0.0007),
    cuffColor,
    tabMat,
    11.0,
  );
}

interface ArticulatedFingerSpec {
  origin: readonly [number, number, number];
  rot: readonly [number, number, number];
  radius: number;
  len1: number;
  len2: number;
  len3: number;
  curl1: number;
  curl2: number;
  baseColor: number;
  knuckleColor: number;
  tipColor: number;
}

/**
 * Appends a 3-phalanx articulated organic gloved finger directly into a batcher.
 * Uses smooth tapered capsules + rounded knuckle spheres + molded knuckle armor pads.
 */
function appendArticulatedFinger(batcher: GeometryBatcher, spec: ArticulatedFingerSpec): void {
  const rootMat = new THREE.Matrix4().compose(
    new THREE.Vector3(spec.origin[0], spec.origin[1], spec.origin[2]),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(spec.rot[0], spec.rot[1], spec.rot[2], 'YXZ')),
    new THREE.Vector3(1, 1, 1),
  );

  const localMat = new THREE.Matrix4();
  const worldMat = new THREE.Matrix4();
  const qRot = new THREE.Quaternion();
  const vPos = new THREE.Vector3();
  const vScale = new THREE.Vector3(1, 1, 1);

  const r1 = spec.radius;
  const r2 = spec.radius * 0.91;
  const r3 = spec.radius * 0.82;

  // Base MCP rounded knuckle dome
  worldMat.copy(rootMat);
  batcher.addTransformed(
    createOrganicEllipsoid(r1 * 1.12, r1 * 0.96, r1 * 1.08, 10, 8),
    spec.knuckleColor,
    worldMat,
    10,
  );

  // Phalanx 1 (proximal)
  const cap1 = new THREE.CapsuleGeometry(r1, Math.max(0.003, spec.len1 - r1 * 1.4), 5, 10);
  cap1.rotateX(Math.PI * 0.5);
  localMat.compose(vPos.set(0, 0, -spec.len1 * 0.5), qRot.identity(), vScale);
  worldMat.multiplyMatrices(rootMat, localMat);
  batcher.addTransformed(cap1, spec.baseColor, worldMat, 12);

  // PIP joint transform
  const pipMat = new THREE.Matrix4().multiplyMatrices(
    rootMat,
    localMat.compose(
      vPos.set(0, 0, -spec.len1),
      qRot.setFromEuler(new THREE.Euler(-spec.curl1, 0, 0, 'XYZ')),
      vScale,
    ),
  );

  // Rounded protective PIP knuckle bumper pad
  localMat.compose(vPos.set(0, r2 * 0.42, 0), qRot.identity(), vScale);
  worldMat.multiplyMatrices(pipMat, localMat);
  batcher.addTransformed(
    createOrganicEllipsoid(r2 * 1.08, r2 * 0.65, r2 * 1.05, 8, 6),
    spec.knuckleColor,
    worldMat,
    12,
  );

  // Phalanx 2 (middle)
  const cap2 = new THREE.CapsuleGeometry(r2, Math.max(0.003, spec.len2 - r2 * 1.3), 5, 10);
  cap2.rotateX(Math.PI * 0.5);
  localMat.compose(vPos.set(0, 0, -spec.len2 * 0.5), qRot.identity(), vScale);
  worldMat.multiplyMatrices(pipMat, localMat);
  batcher.addTransformed(cap2, spec.baseColor, worldMat, 12);

  // DIP joint + distal reinforced leather fingertip
  const dipMat = new THREE.Matrix4().multiplyMatrices(
    pipMat,
    localMat.compose(
      vPos.set(0, 0, -spec.len2),
      qRot.setFromEuler(new THREE.Euler(-spec.curl2, 0, 0, 'XYZ')),
      vScale,
    ),
  );
  const cap3 = new THREE.CapsuleGeometry(r3, Math.max(0.002, spec.len3 - r3 * 1.2), 5, 10);
  cap3.rotateX(Math.PI * 0.5);
  localMat.compose(vPos.set(0, 0, -spec.len3 * 0.5), qRot.identity(), vScale);
  worldMat.multiplyMatrices(dipMat, localMat);
  batcher.addTransformed(cap3, spec.tipColor, worldMat, 12);
}

interface WeaponMaterialPalette {
  gunmetal: THREE.MeshStandardMaterial;
  gunmetalSlide: THREE.MeshStandardMaterial;
  steel: THREE.MeshStandardMaterial;
  polymer: THREE.MeshStandardMaterial;
  gloveNylon: THREE.MeshStandardMaterial;
  combatSleeve: THREE.MeshStandardMaterial;
  opticGlass: THREE.MeshPhysicalMaterial;
  eotechReticle: THREE.MeshBasicMaterial;
  rmrReticle: THREE.MeshBasicMaterial;
  tritiumGreen: THREE.MeshStandardMaterial;
  laserBeam: THREE.MeshBasicMaterial;
  laserDot: THREE.MeshBasicMaterial;
}

export class WeaponViewmodel {
  readonly group: THREE.Group;

  private readonly rng: () => number;
  private readonly animRoot: THREE.Group;
  private readonly weaponPivot: THREE.Group;
  private readonly skyFillLight: THREE.PointLight;
  private readonly materials: WeaponMaterialPalette;
  private readonly ownedTextures: THREE.Texture[] = [];

  // Hero weapon roots
  private readonly m4Root: THREE.Group;
  private readonly m19Root: THREE.Group;
  private readonly grenadeRig: THREE.Group;

  // M4A1 animated sub-assemblies
  private readonly m4BoltCarrier: THREE.Object3D;
  private readonly m4Trigger: THREE.Object3D;
  private readonly m4MagGroup: THREE.Group;
  private readonly m4LeftArm: THREE.Group;
  private readonly m4MuzzleAnchor: THREE.Object3D;
  private readonly m4EjectionAnchor: THREE.Object3D;
  private readonly m4LaserPivot: THREE.Group;
  private readonly m4LaserBeamMesh: THREE.Mesh;
  private readonly m4LaserDotMesh: THREE.Mesh;

  // M19 animated sub-assemblies
  private readonly m19SlideGroup: THREE.Group;
  private readonly m19Trigger: THREE.Object3D;
  private readonly m19MagGroup: THREE.Group;
  private readonly m19LeftArm: THREE.Group;
  private readonly m19MuzzleAnchor: THREE.Object3D;
  private readonly m19EjectionAnchor: THREE.Object3D;

  // Stored rest transforms for articulated sub-parts
  private readonly m4BoltBaseZ: number;
  private readonly m4TriggerBaseRotX: number;
  private readonly m4MagRestPos = new THREE.Vector3();
  private readonly m4LeftArmRestPos = new THREE.Vector3();
  private readonly m4LeftArmRestRot = new THREE.Euler();

  private readonly m19SlideBaseZ: number;
  private readonly m19TriggerBaseRotX: number;
  private readonly m19MagRestPos = new THREE.Vector3();
  private readonly m19LeftArmRestPos = new THREE.Vector3();
  private readonly m19LeftArmRestRot = new THREE.Euler();

  // Active state, framing & springs
  private activeWeapon: WeaponId = 'm4a1';
  private currentAdsAlpha = 0;
  private bodycamFraming = false;
  private mobilePortrait = false;
  private mobilePortraitExplicit = false;

  private readonly recoilPos = createSpringVec3();
  private readonly recoilRot = createSpringVec3();
  private readonly swayRot = createSpringVec3();
  private readonly swayPos = createSpringVec3();

  private boltTravel = 0;
  private slideTravel = 0;
  private triggerPull = 0;
  private bobPhase = 0;
  private bobBlend = 0;
  private wasGrounded = true;
  private landDip = 0;
  private landDipVel = 0;

  private swapTimer = 0;
  private inspectTimer = 0;
  private grenadeTimer = 0;
  private laserDistance = 18;
  private smoothCrouch = 0;
  private smoothSlide = 0;

  // Scratch objects to avoid per-frame allocations
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpRot = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly tmpHipPos = new THREE.Vector3();
  private readonly tmpHipRot = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly tmpQuat = new THREE.Quaternion();

  constructor(rng: () => number) {
    this.rng = rng;
    this.group = new THREE.Group();
    this.group.name = 'WeaponViewmodelRoot';

    // Camera-anchored neutral warm-overcast skylight fill so anodized graphite chamfers,
    // M19 blued-steel slide top bevels, woven ripstop relief & stitched gloves read crisply
    this.skyFillLight = new THREE.PointLight(0xecebe6, 0.52, 1.45, 2);
    this.skyFillLight.name = 'ViewmodelOvercastSkyFill';
    this.skyFillLight.position.set(0.04, 0.34, 0.10);
    this.skyFillLight.castShadow = false;
    this.group.add(this.skyFillLight);

    this.animRoot = new THREE.Group();
    this.animRoot.name = 'WeaponAnimRoot';
    this.group.add(this.animRoot);

    this.weaponPivot = new THREE.Group();
    this.weaponPivot.name = 'WeaponPivot';
    this.animRoot.add(this.weaponPivot);

    this.materials = this.createMaterialPalette();

    // Build M4A1 Tactical Carbine (12 draw calls, 12 geometries)
    const m4 = this.buildM4A1();
    this.m4Root = m4.root;
    this.m4BoltCarrier = m4.boltCarrier;
    this.m4BoltBaseZ = m4.boltCarrier.position.z;
    this.m4Trigger = m4.trigger;
    this.m4TriggerBaseRotX = m4.trigger.rotation.x;
    this.m4MagGroup = m4.magGroup;
    this.m4MagRestPos.copy(m4.magGroup.position);
    this.m4LeftArm = m4.leftArm;
    this.m4LeftArmRestPos.copy(m4.leftArm.position);
    this.m4LeftArmRestRot.copy(m4.leftArm.rotation);
    this.m4MuzzleAnchor = m4.muzzleAnchor;
    this.m4EjectionAnchor = m4.ejectionAnchor;
    this.m4LaserPivot = m4.laserPivot;
    this.m4LaserBeamMesh = m4.laserBeamMesh;
    this.m4LaserDotMesh = m4.laserDotMesh;
    this.weaponPivot.add(this.m4Root);

    // Build M19 Tactical Sidearm (10 draw calls, 10 geometries)
    const m19 = this.buildM19();
    this.m19Root = m19.root;
    this.m19SlideGroup = m19.slideGroup;
    this.m19SlideBaseZ = m19.slideGroup.position.z;
    this.m19Trigger = m19.trigger;
    this.m19TriggerBaseRotX = m19.trigger.rotation.x;
    this.m19MagGroup = m19.magGroup;
    this.m19MagRestPos.copy(m19.magGroup.position);
    this.m19LeftArm = m19.leftArm;
    this.m19LeftArmRestPos.copy(m19.leftArm.position);
    this.m19LeftArmRestRot.copy(m19.leftArm.rotation);
    this.m19MuzzleAnchor = m19.muzzleAnchor;
    this.m19EjectionAnchor = m19.ejectionAnchor;
    this.weaponPivot.add(this.m19Root);

    // Build M67 Frag Grenade Throw Rig (2 draw calls when active, 2 geometries)
    this.grenadeRig = this.buildM67GrenadeRig();
    this.grenadeRig.visible = false;
    this.group.add(this.grenadeRig);

    // Avoid close-range shadow acne while keeping crisp overhead IBL & directional shading
    this.group.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        obj.castShadow = false;
        obj.receiveShadow = false;
        obj.frustumCulled = false;
      }
    });

    this.setWeapon('m4a1');
    this.stabilizeVisuals();
  }

  setWeapon(id: WeaponId): void {
    this.activeWeapon = id;
    this.m4Root.visible = id === 'm4a1';
    this.m19Root.visible = id === 'm19';
    this.inspectTimer = 0;
    this.boltTravel = 0;
    this.slideTravel = 0;
    this.triggerPull = 0;
    this.m4BoltCarrier.position.z = this.m4BoltBaseZ;
    this.m4Trigger.rotation.x = this.m4TriggerBaseRotX;
    this.m19SlideGroup.position.z = this.m19SlideBaseZ;
    this.m19Trigger.rotation.x = this.m19TriggerBaseRotX;
    this.m4MagGroup.position.copy(this.m4MagRestPos);
    this.m4MagGroup.rotation.set(0, 0, 0);
    this.m19MagGroup.position.copy(this.m19MagRestPos);
    this.m19MagGroup.rotation.set(0, 0, 0);
    this.applyCleanBasePose();
  }

  setBodycamFraming(enabled: boolean): void {
    this.bodycamFraming = enabled;
    this.applyCleanBasePose();
  }

  setMobilePortrait(enabled: boolean): void {
    this.mobilePortrait = enabled;
    this.mobilePortraitExplicit = true;
    this.applyCleanBasePose();
  }

  /**
   * Automatically adapts hipfire framing on narrow portrait mobile viewports
   * unless explicitly overridden via setMobilePortrait().
   */
  syncViewportAspect(aspect: number): void {
    if (this.mobilePortraitExplicit) return;
    const isPortrait = Number.isFinite(aspect) && aspect > 0 && aspect < 0.82;
    if (isPortrait !== this.mobilePortrait) {
      this.mobilePortrait = isPortrait;
      this.applyCleanBasePose();
    }
  }

  /**
   * Immediately snaps the viewmodel cleanly to hipfire (false) or dead-center ADS (true).
   */
  snapAdsState(ads: boolean): void {
    this.currentAdsAlpha = ads ? 1 : 0;
    this.swapTimer = 0;
    this.inspectTimer = 0;
    this.stabilizeVisuals();
  }

  triggerFireRecoil(id: WeaponId): void {
    this.inspectTimer = 0;
    this.triggerPull = 1.0;
    const yawSign = (this.rng() - 0.5) * 2;
    const rollSign = (this.rng() - 0.5) * 2;

    if (id === 'm4a1') {
      // Snappy, unmistakable Call of Duty recoil kick:
      // Immediate mechanical shoulder punch + spring velocity peaking ~0.026..0.034m rearward (+Z),
      // upward muzzle pitch kick +1.25 rad/s peaking ~+0.055..0.075 rad, crisp optic bounce & roll jitter
      this.recoilPos.z.value = Math.min(0.030, this.recoilPos.z.value + 0.013);
      this.recoilPos.z.velocity += 0.56 + this.rng() * 0.10;
      this.recoilPos.y.value = Math.min(0.012, this.recoilPos.y.value + 0.0036);
      this.recoilPos.y.velocity += 0.14 + this.rng() * 0.04;
      this.recoilPos.x.velocity += yawSign * 0.048;

      this.recoilRot.x.value = Math.min(0.065, this.recoilRot.x.value + 0.024);
      this.recoilRot.x.velocity += 1.25 + this.rng() * 0.20;
      this.recoilRot.y.velocity += yawSign * 0.30;
      this.recoilRot.z.value = clamp(this.recoilRot.z.value + rollSign * 0.011, -0.055, 0.055);
      this.recoilRot.z.velocity += rollSign * 0.58;
      this.boltTravel = 1.0;
    } else {
      this.recoilPos.z.value = Math.min(0.026, this.recoilPos.z.value + 0.010);
      this.recoilPos.z.velocity += 0.50 + this.rng() * 0.08;
      this.recoilPos.y.value = Math.min(0.012, this.recoilPos.y.value + 0.0042);
      this.recoilPos.y.velocity += 0.13 + this.rng() * 0.03;
      this.recoilPos.x.velocity += yawSign * 0.032;

      this.recoilRot.x.value = Math.min(0.085, this.recoilRot.x.value + 0.030);
      this.recoilRot.x.velocity += 1.38 + this.rng() * 0.22;
      this.recoilRot.y.velocity += yawSign * 0.22;
      this.recoilRot.z.velocity += rollSign * 0.42;
      this.slideTravel = 1.0;
    }
  }

  triggerReload(_duration: number): void {
    this.inspectTimer = 0;
  }

  triggerSwap(): void {
    this.swapTimer = SWAP_DURATION;
    this.inspectTimer = 0;
  }

  triggerInspect(): void {
    this.inspectTimer = INSPECT_DURATION;
  }

  triggerGrenadeThrow(): void {
    this.grenadeTimer = GRENADE_THROW_DURATION;
    this.inspectTimer = 0;
    this.grenadeRig.visible = true;
  }

  getMuzzleWorldPosition(out: THREE.Vector3): THREE.Vector3 {
    this.group.updateWorldMatrix(true, true);
    const anchor = this.activeWeapon === 'm4a1' ? this.m4MuzzleAnchor : this.m19MuzzleAnchor;
    return anchor.getWorldPosition(out);
  }

  getEjectionWorldPosition(out: THREE.Vector3): THREE.Vector3 {
    this.group.updateWorldMatrix(true, true);
    const anchor = this.activeWeapon === 'm4a1' ? this.m4EjectionAnchor : this.m19EjectionAnchor;
    return anchor.getWorldPosition(out);
  }

  getEjectionWorldDirection(out: THREE.Vector3): THREE.Vector3 {
    this.group.updateWorldMatrix(true, true);
    const root = this.activeWeapon === 'm4a1' ? this.m4Root : this.m19Root;
    root.getWorldQuaternion(this.tmpQuat);
    return out.set(0.86, 0.38, 0.24).normalize().applyQuaternion(this.tmpQuat).normalize();
  }

  setLaserImpactDistance(dist: number): void {
    this.laserDistance = clamp(Number.isFinite(dist) ? dist : 24, 0.35, 45);
  }

  update(delta: number, elapsed: number, state: ViewmodelUpdateState): void {
    const dt = clamp(delta, 0, 0.05);
    const motionScale = state.reducedMotion ? 0.22 : 1.0;
    this.currentAdsAlpha = clamp(state.adsAlpha, 0, 1);

    // 1. Action timers
    if (this.swapTimer > 0) {
      this.swapTimer = Math.max(0, this.swapTimer - dt);
    }
    if (this.inspectTimer > 0) {
      if (this.currentAdsAlpha > 0.1 || state.tacSprintAlpha > 0.15 || state.reloading) {
        this.inspectTimer = 0;
      } else {
        this.inspectTimer = Math.max(0, this.inspectTimer - dt);
      }
    }
    if (this.grenadeTimer > 0) {
      this.grenadeTimer = Math.max(0, this.grenadeTimer - dt);
      if (this.grenadeTimer <= 0) {
        this.grenadeRig.visible = false;
      }
    }

    // 2. Mechanical bolt / slide / trigger recovery
    this.boltTravel = Math.max(0, this.boltTravel - dt * 13.5);
    this.slideTravel = Math.max(0, this.slideTravel - dt * 14.0);
    this.triggerPull = Math.max(0, this.triggerPull - dt * 18.0);

    // 3. Landing impulse spring
    if (state.grounded && !this.wasGrounded) {
      this.landDipVel -= 0.19 * motionScale;
    }
    this.wasGrounded = state.grounded;
    const landSpring: SpringState = { value: this.landDip, velocity: this.landDipVel };
    stepSpring(landSpring, 0, 145, 16, dt);
    this.landDip = landSpring.value;
    this.landDipVel = landSpring.velocity;

    // 4. Smooth posture blends
    const crouchTarget = state.crouching ? 1 : 0;
    const slideTarget = state.sliding ? 1 : 0;
    const postureAlpha = 1 - Math.exp(-12 * dt);
    this.smoothCrouch = lerp(this.smoothCrouch, crouchTarget, postureAlpha);
    this.smoothSlide = lerp(this.smoothSlide, slideTarget, postureAlpha);

    // 5. Mouse-look rotational inertia (tightly damped in ADS)
    const adsDamp = lerp(1.0, 0.12, this.currentAdsAlpha);
    const swayTargetRotY = clamp(-state.lookDeltaX * 0.0019, -0.09, 0.09) * adsDamp * motionScale;
    const swayTargetRotX = clamp(-state.lookDeltaY * 0.0014, -0.065, 0.065) * adsDamp * motionScale;
    const swayTargetRotZ = clamp(state.lookDeltaX * 0.0024, -0.11, 0.11) * adsDamp * motionScale;
    const swayTargetPosX = clamp(-state.lookDeltaX * 0.00055, -0.022, 0.022) * adsDamp * motionScale;
    const swayTargetPosY = clamp(state.lookDeltaY * 0.00042, -0.016, 0.016) * adsDamp * motionScale;

    stepSpring(this.swayRot.x, swayTargetRotX, 130, 15, dt);
    stepSpring(this.swayRot.y, swayTargetRotY, 130, 15, dt);
    stepSpring(this.swayRot.z, swayTargetRotZ, 120, 14, dt);
    stepSpring(this.swayPos.x, swayTargetPosX, 140, 16, dt);
    stepSpring(this.swayPos.y, swayTargetPosY, 140, 16, dt);

    // 6. Crisp CoD recoil recovery springs
    stepSpring(this.recoilPos.x, 0, 220, 17, dt);
    stepSpring(this.recoilPos.y, 0, 215, 16.5, dt);
    stepSpring(this.recoilPos.z, 0, 200, 15.0, dt);
    stepSpring(this.recoilRot.x, 0, 195, 14.8, dt);
    stepSpring(this.recoilRot.y, 0, 205, 16.5, dt);
    stepSpring(this.recoilRot.z, 0, 195, 16.0, dt);

    const maxZKick = lerp(0.044, 0.032, this.currentAdsAlpha);
    const rPosX = clamp(this.recoilPos.x.value, -0.016, 0.016) * lerp(1, 0.45, this.currentAdsAlpha);
    const rPosY = clamp(this.recoilPos.y.value, -0.014, 0.020) * lerp(1, 0.52, this.currentAdsAlpha);
    const rPosZ = clamp(this.recoilPos.z.value, -0.012, maxZKick);
    const rRotX = clamp(this.recoilRot.x.value, -0.06, 0.14) * lerp(1, 0.62, this.currentAdsAlpha);
    const rRotY = clamp(this.recoilRot.y.value, -0.07, 0.07) * lerp(1, 0.42, this.currentAdsAlpha);
    const rRotZ = clamp(this.recoilRot.z.value, -0.10, 0.10) * lerp(1, 0.50, this.currentAdsAlpha);

    // 7. Breathing & figure-8 stride bob (near-zero when settled in ADS)
    const moveFactor = state.grounded ? clamp(state.moveSpeed / 5.4, 0, 1.35) : 0;
    this.bobBlend = lerp(this.bobBlend, moveFactor, 1 - Math.exp(-10 * dt));
    const bobFreq = 8.4 + clamp(state.moveSpeed * 0.55, 0, 4.2);
    this.bobPhase += dt * bobFreq * (0.25 + 0.75 * clamp(this.bobBlend, 0, 1));

    const breathScale = lerp(1.0, 0.05, this.currentAdsAlpha) * motionScale;
    const breathX = Math.sin(elapsed * 1.45) * 0.0013 * breathScale;
    const breathY = Math.sin(elapsed * 2.9) * 0.0010 * breathScale;
    const breathRotZ = Math.sin(elapsed * 1.45 + 0.6) * 0.0038 * breathScale;

    const bobScale = lerp(1.0, 0.09, this.currentAdsAlpha) * this.bobBlend * motionScale;
    const bobX = Math.cos(this.bobPhase) * 0.0065 * bobScale;
    const bobY = Math.sin(this.bobPhase * 2) * 0.0052 * bobScale;
    const bobRotZ = Math.cos(this.bobPhase) * 0.014 * bobScale;
    const bobRotX = Math.sin(this.bobPhase * 2 - 0.4) * 0.008 * bobScale;

    // 8. Hipfire / Bodycam / MobilePortrait -> Dead-Center ADS interpolation
    const isM4 = this.activeWeapon === 'm4a1';
    const adsEase = easeInOutCubic(this.currentAdsAlpha);
    this.computeBasePose(this.currentAdsAlpha, this.tmpPos, this.tmpRot);

    // 9. Call of Duty Tac-Sprint High-Port Cant
    const tac = easeInOutCubic(state.tacSprintAlpha) * (1 - adsEase);
    if (tac > 0.001) {
      const pump = Math.sin(elapsed * 11.5) * motionScale;
      const pump2 = Math.cos(elapsed * 11.5) * motionScale;
      if (isM4) {
        this.tmpPos.x += (-0.088 + pump2 * 0.014) * tac;
        this.tmpPos.y += (0.048 + Math.abs(pump) * 0.016) * tac;
        this.tmpPos.z += (0.022 + pump * 0.008) * tac;
        this.tmpRot.x += (0.48 + pump * 0.055) * tac;
        this.tmpRot.y += (0.62 + pump2 * 0.04) * tac;
        this.tmpRot.z += (0.34 + pump2 * 0.06) * tac;
      } else {
        this.tmpPos.x += (-0.055 + pump2 * 0.012) * tac;
        this.tmpPos.y += (0.054 + Math.abs(pump) * 0.018) * tac;
        this.tmpPos.z += (0.018 + pump * 0.007) * tac;
        this.tmpRot.x += (0.66 + pump * 0.06) * tac;
        this.tmpRot.y += (0.28 + pump2 * 0.03) * tac;
        this.tmpRot.z += (0.16 + pump2 * 0.045) * tac;
      }
    }

    // 10. Crouch & Tactical Slide Cant
    const stanceDamp = 1 - adsEase * 0.85;
    const crouchCant = this.smoothCrouch * (1 - this.smoothSlide) * 0.085 * stanceDamp;
    const slideCant = this.smoothSlide * 0.42 * stanceDamp;
    this.tmpPos.x -= this.smoothSlide * 0.032 * stanceDamp;
    this.tmpPos.y -= (this.smoothCrouch * 0.008 + this.smoothSlide * 0.024) * stanceDamp;
    this.tmpRot.z += crouchCant + slideCant;

    // 11. Airborne droop + landing dip
    const airDroop = state.grounded ? 0 : -0.012 * (1 - adsEase * 0.75) * motionScale;
    this.tmpPos.y += this.landDip * (1 - adsEase * 0.72) + airDroop;

    // 12. Weapon Swap Dip Arc
    if (this.swapTimer > 0) {
      const k = 1 - this.swapTimer / SWAP_DURATION;
      const dip = Math.sin(k * Math.PI);
      const lift = 1 - easeOutCubic(k);
      this.tmpPos.y -= dip * 0.13 + lift * 0.11;
      this.tmpPos.z += dip * 0.032;
      this.tmpRot.x -= dip * 0.44 + lift * 0.32;
      this.tmpRot.z -= dip * 0.22;
    }

    // 13. Tactical Weapon Inspect Animation ('I')
    if (this.inspectTimer > 0) {
      const p = 1 - this.inspectTimer / INSPECT_DURATION;
      const envelope = Math.sin(p * Math.PI);
      const leftShow = smoothstep(0.05, 0.32, p) * (1 - smoothstep(0.45, 0.62, p));
      const rightShow = smoothstep(0.48, 0.68, p) * (1 - smoothstep(0.82, 0.98, p));

      this.tmpPos.x += -0.065 * envelope + 0.025 * rightShow;
      this.tmpPos.y += 0.042 * envelope;
      this.tmpPos.z += 0.03 * envelope;

      this.tmpRot.y += 0.48 * leftShow - 0.56 * rightShow;
      this.tmpRot.z += -0.42 * leftShow + 0.52 * rightShow;
      this.tmpRot.x += 0.14 * envelope;
    }

    // 14. Grenade Throw Dip + Animated M67 Rig
    if (this.grenadeTimer > 0) {
      this.updateGrenadeThrow(1 - this.grenadeTimer / GRENADE_THROW_DURATION);
    }

    // 15. Choreographed 4-Stage Tactical Reload
    if (state.reloading) {
      if (isM4) {
        this.applyM4ReloadPose(clamp(state.reloadProgress, 0, 1));
      } else {
        this.applyM19ReloadPose(clamp(state.reloadProgress, 0, 1));
      }
    } else {
      const resetAlpha = 1 - Math.exp(-16 * dt);
      this.m4MagGroup.position.lerp(this.m4MagRestPos, resetAlpha);
      this.m4MagGroup.rotation.x = lerp(this.m4MagGroup.rotation.x, 0, resetAlpha);
      this.m4MagGroup.rotation.z = lerp(this.m4MagGroup.rotation.z, 0, resetAlpha);
      this.m4MagGroup.visible = true;

      this.m4LeftArm.position.lerp(this.m4LeftArmRestPos, resetAlpha);
      this.m4LeftArm.rotation.x = lerp(this.m4LeftArm.rotation.x, this.m4LeftArmRestRot.x, resetAlpha);
      this.m4LeftArm.rotation.y = lerp(this.m4LeftArm.rotation.y, this.m4LeftArmRestRot.y, resetAlpha);
      this.m4LeftArm.rotation.z = lerp(this.m4LeftArm.rotation.z, this.m4LeftArmRestRot.z, resetAlpha);

      this.m19MagGroup.position.lerp(this.m19MagRestPos, resetAlpha);
      this.m19MagGroup.visible = true;
      this.m19LeftArm.position.lerp(this.m19LeftArmRestPos, resetAlpha);
      this.m19LeftArm.rotation.x = lerp(this.m19LeftArm.rotation.x, this.m19LeftArmRestRot.x, resetAlpha);
      this.m19LeftArm.rotation.y = lerp(this.m19LeftArm.rotation.y, this.m19LeftArmRestRot.y, resetAlpha);
      this.m19LeftArm.rotation.z = lerp(this.m19LeftArm.rotation.z, this.m19LeftArmRestRot.z, resetAlpha);

      // Mechanical firing blowback (bold 0.055m M4A1 reciprocating bolt carrier) + trigger pull
      this.m4BoltCarrier.position.z = this.m4BoltBaseZ + this.boltTravel * 0.055;
      this.m4Trigger.rotation.x = this.m4TriggerBaseRotX + this.triggerPull * 0.24;
      this.m19SlideGroup.position.z = this.m19SlideBaseZ + this.slideTravel * 0.040;
      this.m19Trigger.rotation.x = this.m19TriggerBaseRotX + this.triggerPull * 0.24;
    }

    // 16. Combine final transform on weaponPivot
    this.weaponPivot.position.set(
      this.tmpPos.x + breathX + bobX + this.swayPos.x.value + rPosX,
      this.tmpPos.y + breathY + bobY + this.swayPos.y.value + rPosY,
      this.tmpPos.z + rPosZ,
    );
    this.weaponPivot.rotation.set(
      this.tmpRot.x + bobRotX + this.swayRot.x.value + rRotX,
      this.tmpRot.y + this.swayRot.y.value + rRotY,
      this.tmpRot.z + breathRotZ + bobRotZ + this.swayRot.z.value + rRotZ,
      'YXZ',
    );

    // 17. Update PEQ-15 delicate volumetric emerald laser beam & crisp impact dot
    this.updateTacticalLaser(state.reloading, state.tacSprintAlpha, adsEase);
  }

  /**
   * Zeroes transient recoil, sway, bob, and timers while PRESERVING active
   * ADS alignment, bodycam framing, and mobile portrait framing so deterministic
   * screenshot hooks (setState('ads') -> setReducedMotion(true)) stay dead-center!
   */
  stabilizeVisuals(): void {
    resetSpringVec3(this.recoilPos);
    resetSpringVec3(this.recoilRot);
    resetSpringVec3(this.swayRot);
    resetSpringVec3(this.swayPos);
    this.boltTravel = 0;
    this.slideTravel = 0;
    this.triggerPull = 0;
    this.bobPhase = 0;
    this.bobBlend = 0;
    this.landDip = 0;
    this.landDipVel = 0;
    this.swapTimer = 0;
    this.inspectTimer = 0;
    this.grenadeTimer = 0;
    this.smoothCrouch = 0;
    this.smoothSlide = 0;
    this.grenadeRig.visible = false;

    this.m4BoltCarrier.position.z = this.m4BoltBaseZ;
    this.m4Trigger.rotation.x = this.m4TriggerBaseRotX;
    this.m4MagGroup.position.copy(this.m4MagRestPos);
    this.m4MagGroup.rotation.set(0, 0, 0);
    this.m4MagGroup.visible = true;
    this.m4LeftArm.position.copy(this.m4LeftArmRestPos);
    this.m4LeftArm.rotation.copy(this.m4LeftArmRestRot);

    this.m19SlideGroup.position.z = this.m19SlideBaseZ;
    this.m19Trigger.rotation.x = this.m19TriggerBaseRotX;
    this.m19MagGroup.position.copy(this.m19MagRestPos);
    this.m19MagGroup.visible = true;
    this.m19LeftArm.position.copy(this.m19LeftArmRestPos);
    this.m19LeftArm.rotation.copy(this.m19LeftArmRestRot);

    this.applyCleanBasePose();
  }

  dispose(): void {
    this.skyFillLight.dispose();
    disposeObject3D(this.group);
    for (const tex of this.ownedTextures) {
      tex.dispose();
    }
    this.ownedTextures.length = 0;
  }

  // ---------------------------------------------------------------------------
  // Exact Pose Solver (Hipfire / Bodycam / MobilePortrait <-> Dead-Center ADS)
  // ---------------------------------------------------------------------------

  private computeBasePose(
    adsAlpha: number,
    outPos: THREE.Vector3,
    outRot: THREE.Euler,
  ): void {
    const isM4 = this.activeWeapon === 'm4a1';
    const adsEase = easeInOutCubic(clamp(adsAlpha, 0, 1));

    if (isM4) {
      this.tmpHipPos.copy(M4_HIP_POS);
      this.tmpHipRot.copy(M4_HIP_ROT);
      if (this.mobilePortrait) {
        // Nudge hipfire leftward and forward so EOTech never clips on 390px viewports
        this.tmpHipPos.x -= 0.055;
        this.tmpHipPos.z -= 0.040;
        this.tmpHipRot.y += 0.032;
      }
      outPos.lerpVectors(this.tmpHipPos, M4_ADS_POS, adsEase);
      outRot.set(
        lerp(this.tmpHipRot.x, 0, adsEase),
        lerp(this.tmpHipRot.y, 0, adsEase),
        lerp(this.tmpHipRot.z, 0, adsEase),
        'YXZ',
      );
    } else {
      if (this.bodycamFraming) {
        this.tmpHipPos.copy(M19_BODYCAM_POS);
        this.tmpHipRot.copy(M19_BODYCAM_ROT);
      } else {
        this.tmpHipPos.copy(M19_HIP_POS);
        this.tmpHipRot.copy(M19_HIP_ROT);
        if (this.mobilePortrait) {
          this.tmpHipPos.x -= 0.038;
          this.tmpHipPos.z -= 0.024;
          this.tmpHipRot.y += 0.022;
        }
      }
      outPos.lerpVectors(this.tmpHipPos, M19_ADS_POS, adsEase);
      outRot.set(
        lerp(this.tmpHipRot.x, 0, adsEase),
        lerp(this.tmpHipRot.y, 0, adsEase),
        lerp(this.tmpHipRot.z, 0, adsEase),
        'YXZ',
      );
    }
  }

  private applyCleanBasePose(): void {
    const adsEase = easeInOutCubic(this.currentAdsAlpha);
    this.computeBasePose(this.currentAdsAlpha, this.tmpPos, this.tmpRot);
    this.weaponPivot.position.copy(this.tmpPos);
    this.weaponPivot.rotation.copy(this.tmpRot);
    this.updateTacticalLaser(false, 0, adsEase);
  }

  // ---------------------------------------------------------------------------
  // Reload, Grenade & Laser Choreography
  // ---------------------------------------------------------------------------

  private applyM4ReloadPose(p: number): void {
    const tiltEnv = smoothstep(0.0, 0.14, p) * (1 - smoothstep(0.84, 1.0, p));
    const slapMagPulse = Math.sin(clamp((p - 0.71) / 0.08, 0, 1) * Math.PI);
    const slapBoltPulse = Math.sin(clamp((p - 0.84) / 0.07, 0, 1) * Math.PI);

    this.tmpPos.x += -0.042 * tiltEnv;
    this.tmpPos.y += -0.018 * tiltEnv + slapMagPulse * 0.015 + slapBoltPulse * 0.006;
    this.tmpPos.z += 0.022 * tiltEnv;
    this.tmpRot.x += 0.14 * tiltEnv + slapMagPulse * 0.055;
    this.tmpRot.y += 0.28 * tiltEnv;
    this.tmpRot.z += -0.42 * tiltEnv - slapBoltPulse * 0.05;

    const boltLocked = p < 0.85 ? 1 : 1 - easeOutCubic((p - 0.85) / 0.04);
    this.m4BoltCarrier.position.z = this.m4BoltBaseZ + boltLocked * 0.052;

    if (p < 0.14) {
      this.m4MagGroup.visible = true;
      this.m4MagGroup.position.copy(this.m4MagRestPos);
      this.m4MagGroup.rotation.set(0, 0, 0);
    } else if (p < 0.36) {
      const t = easeInOutCubic((p - 0.14) / 0.22);
      this.m4MagGroup.visible = true;
      this.m4MagGroup.position.set(
        this.m4MagRestPos.x - t * 0.03,
        this.m4MagRestPos.y - t * 0.28,
        this.m4MagRestPos.z + t * 0.05,
      );
      this.m4MagGroup.rotation.set(t * 0.35, 0, -t * 0.22);
    } else if (p < 0.54) {
      this.m4MagGroup.visible = false;
    } else if (p < 0.74) {
      const t = easeOutCubic((p - 0.54) / 0.2);
      this.m4MagGroup.visible = true;
      this.m4MagGroup.position.set(
        this.m4MagRestPos.x - (1 - t) * 0.035,
        this.m4MagRestPos.y - (1 - t) * 0.22 + slapMagPulse * 0.004,
        this.m4MagRestPos.z + (1 - t) * 0.045,
      );
      this.m4MagGroup.rotation.set((1 - t) * 0.28, 0, -(1 - t) * 0.14);
    } else {
      this.m4MagGroup.visible = true;
      this.m4MagGroup.position.copy(this.m4MagRestPos);
      this.m4MagGroup.rotation.set(0, 0, 0);
    }

    const toMag = smoothstep(0.04, 0.16, p);
    const dipPouch = smoothstep(0.24, 0.42, p) * (1 - smoothstep(0.48, 0.66, p));
    const slapBolt = smoothstep(0.76, 0.84, p) * (1 - smoothstep(0.88, 0.98, p));
    const backToGuard = smoothstep(0.88, 1.0, p);

    const magHandOffsetX = -0.015;
    const magHandOffsetY = -0.075 - dipPouch * 0.16 + slapMagPulse * 0.018;
    const magHandOffsetZ = 0.125 + dipPouch * 0.04;

    const boltHandOffsetX = -0.025 + slapBoltPulse * 0.016;
    const boltHandOffsetY = 0.018;
    const boltHandOffsetZ = 0.132;

    const handPhase = toMag * (1 - backToGuard);
    const ox = lerp(magHandOffsetX, boltHandOffsetX, slapBolt) * handPhase;
    const oy = lerp(magHandOffsetY, boltHandOffsetY, slapBolt) * handPhase;
    const oz = lerp(magHandOffsetZ, boltHandOffsetZ, slapBolt) * handPhase;

    this.m4LeftArm.position.set(
      this.m4LeftArmRestPos.x + ox,
      this.m4LeftArmRestPos.y + oy,
      this.m4LeftArmRestPos.z + oz,
    );
    this.m4LeftArm.rotation.set(
      this.m4LeftArmRestRot.x - 0.25 * handPhase + dipPouch * 0.3,
      this.m4LeftArmRestRot.y + 0.18 * handPhase,
      this.m4LeftArmRestRot.z + 0.35 * slapBolt,
    );
  }

  private applyM19ReloadPose(p: number): void {
    const tiltEnv = smoothstep(0.0, 0.14, p) * (1 - smoothstep(0.84, 1.0, p));
    const magSlap = Math.sin(clamp((p - 0.64) / 0.09, 0, 1) * Math.PI);
    const rackPull = smoothstep(0.74, 0.84, p) * (1 - smoothstep(0.85, 0.91, p));

    this.tmpPos.x += -0.032 * tiltEnv;
    this.tmpPos.y += -0.012 * tiltEnv + magSlap * 0.018;
    this.tmpPos.z += 0.024 * tiltEnv + rackPull * 0.012;
    this.tmpRot.x += 0.26 * tiltEnv + magSlap * 0.09;
    this.tmpRot.y += 0.34 * tiltEnv;
    this.tmpRot.z += -0.48 * tiltEnv;

    const slideBack = p < 0.74 ? 0.92 : Math.max(0, rackPull * 1.0);
    this.m19SlideGroup.position.z = this.m19SlideBaseZ + slideBack * 0.035;

    if (p < 0.12) {
      this.m19MagGroup.visible = true;
      this.m19MagGroup.position.copy(this.m19MagRestPos);
    } else if (p < 0.34) {
      const t = easeInOutCubic((p - 0.12) / 0.22);
      this.m19MagGroup.visible = true;
      this.m19MagGroup.position.set(
        this.m19MagRestPos.x,
        this.m19MagRestPos.y - t * 0.24,
        this.m19MagRestPos.z + t * 0.07,
      );
    } else if (p < 0.48) {
      this.m19MagGroup.visible = false;
    } else if (p < 0.68) {
      const t = easeOutCubic((p - 0.48) / 0.2);
      this.m19MagGroup.visible = true;
      this.m19MagGroup.position.set(
        this.m19MagRestPos.x,
        this.m19MagRestPos.y - (1 - t) * 0.2,
        this.m19MagRestPos.z + (1 - t) * 0.06,
      );
    } else {
      this.m19MagGroup.visible = true;
      this.m19MagGroup.position.copy(this.m19MagRestPos);
    }

    const leaveGrip = smoothstep(0.05, 0.18, p) * (1 - smoothstep(0.88, 1.0, p));
    const pouchDip = smoothstep(0.16, 0.42, p) * (1 - smoothstep(0.46, 0.64, p));
    const rackPhase = smoothstep(0.7, 0.8, p) * (1 - smoothstep(0.88, 0.98, p));

    const ox = lerp(-0.04, -0.01, rackPhase) * leaveGrip;
    const oy = lerp(-0.08 - pouchDip * 0.14 + magSlap * 0.02, 0.055, rackPhase) * leaveGrip;
    const oz = lerp(0.02 + pouchDip * 0.04, -0.02 + rackPull * 0.036, rackPhase) * leaveGrip;

    this.m19LeftArm.position.set(
      this.m19LeftArmRestPos.x + ox,
      this.m19LeftArmRestPos.y + oy,
      this.m19LeftArmRestPos.z + oz,
    );
    this.m19LeftArm.rotation.set(
      this.m19LeftArmRestRot.x - 0.18 * leaveGrip,
      this.m19LeftArmRestRot.y + 0.12 * rackPhase,
      this.m19LeftArmRestRot.z + 0.25 * rackPhase,
    );
  }

  private updateGrenadeThrow(p: number): void {
    const weaponDip = Math.sin(p * Math.PI);
    this.tmpPos.x += 0.065 * weaponDip;
    this.tmpPos.y -= 0.115 * weaponDip;
    this.tmpRot.x -= 0.28 * weaponDip;
    this.tmpRot.z -= 0.22 * weaponDip;

    const raise = smoothstep(0.0, 0.3, p);
    const cock = smoothstep(0.32, 0.54, p) * (1 - smoothstep(0.56, 0.72, p));
    const whip = easeOutCubic(clamp((p - 0.52) / 0.28, 0, 1));
    const exit = smoothstep(0.76, 1.0, p);

    const gx = lerp(-0.18, -0.04, raise) - cock * 0.05 + whip * 0.12;
    const gy = lerp(-0.24, -0.04, raise) + cock * 0.03 + whip * 0.11 - exit * 0.28;
    const gz = lerp(-0.22, -0.26, raise) + cock * 0.05 - whip * 0.24;

    this.grenadeRig.position.set(gx, gy, gz);
    this.grenadeRig.rotation.set(
      -0.25 + cock * 0.45 - whip * 1.1,
      0.35 - whip * 0.4,
      0.22 + cock * 0.25 - whip * 0.3,
    );
  }

  private updateTacticalLaser(reloading: boolean, tacSprintAlpha: number, adsEase: number): void {
    const showLaser =
      this.activeWeapon === 'm4a1' &&
      !reloading &&
      tacSprintAlpha < 0.35 &&
      this.swapTimer <= 0 &&
      this.grenadeTimer <= 0;

    this.m4LaserPivot.visible = showLaser;
    if (!showLaser) return;

    const beamLen = clamp(this.laserDistance, 0.35, 34);
    this.m4LaserBeamMesh.scale.set(1, 1, beamLen);
    this.m4LaserBeamMesh.position.z = -beamLen * 0.5;

    // Delicate translucent volumetric emerald shaft (opacity 0.14 hip -> 0.05 ADS)
    this.materials.laserBeam.opacity = lerp(0.14, 0.05, adsEase);

    const dotDist = Math.max(0.32, beamLen - 0.025);
    this.m4LaserDotMesh.position.set(0, 0, -dotDist);
    const dotSize = clamp(0.0085 + dotDist * 0.0014, 0.0085, 0.048);
    this.m4LaserDotMesh.scale.set(dotSize, dotSize, 1);
  }

  // ---------------------------------------------------------------------------
  // Compact 4-Texture PBR Palette (CoD MWIII Gunsmith + Woven Ripstop & Gloves)
  // Textures owned (strictly === 4 total, ZERO extra texture allocations):
  //   1. texMetalColor   (512x512 bead-blasted anodized grain, CNC brush & micro-wear)
  //   2. texMetalSurface (512x512 calibrated bump/roughness breakup 0.26-0.44 + stipple)
  //   3. texGloveColor   (512x512 neutral-luminance woven ballistic twill + Crye G3
  //                       ripstop grid + double-row stitching; shared map & bumpMap
  //                       across both gloveNylon AND combatSleeve!)
  //   4. texOpticAtlas   (512x512 2x2 atlas: EOTech reticle, RMR dot, laser dot & fade)
  // ---------------------------------------------------------------------------

  private createMaterialPalette(): WeaponMaterialPalette {
    const texMetalColor = this.createMetalColorTexture();
    const texMetalSurface = this.createMetalSurfaceTexture();
    const texGloveColor = this.createGloveFabricColorTexture();
    const texOpticAtlas = this.createOpticSpritesAtlasTexture();

    return {
      // Hard-anodized gunmetal forged receivers (#2f343c base + #444b55 chamfer bevels),
      // chamfered Picatinny rails, dual-hood EXPS3 optic, Radian Raptor charging handle
      // Effective roughness: 0.44 * [0.59..1.0] = 0.26..0.44 with oil & bead-blast breakup!
      gunmetal: new THREE.MeshStandardMaterial({
        color: 0xffffff,
        vertexColors: true,
        map: texMetalColor,
        bumpMap: texMetalSurface,
        bumpScale: 0.0018,
        roughnessMap: texMetalSurface,
        metalness: 0.80,
        roughness: 0.44,
        envMapIntensity: 1.78,
      }),
      // Machined blued-steel M19 slide (#3c424b) catching crisp overcast sky specular highlights
      gunmetalSlide: new THREE.MeshStandardMaterial({
        color: 0xffffff,
        vertexColors: true,
        map: texMetalColor,
        bumpMap: texMetalSurface,
        bumpScale: 0.0013,
        roughnessMap: texMetalSurface,
        metalness: 0.86,
        roughness: 0.24,
        envMapIntensity: 2.0,
      }),
      // Realistic brushed dark satin stainless steel (#7a828a, metalness 0.90, roughness 0.28)
      // for M19 exposed barrel hood & reciprocating M4A1 bolt carrier
      steel: new THREE.MeshStandardMaterial({
        color: 0xffffff,
        vertexColors: true,
        map: texMetalColor,
        bumpMap: texMetalSurface,
        bumpScale: 0.0009,
        roughnessMap: texMetalSurface,
        metalness: 0.90,
        roughness: 0.28,
        envMapIntensity: 1.68,
      }),
      // Stippled tactical polymer & matte FDE Flat Dark Earth (#6d614f / #5c5142) accents
      polymer: new THREE.MeshStandardMaterial({
        color: 0xffffff,
        vertexColors: true,
        bumpMap: texMetalSurface,
        bumpScale: 0.0028,
        roughnessMap: texMetalSurface,
        metalness: 0.07,
        roughness: 0.72,
        envMapIntensity: 0.95,
      }),
      // Authentic Mechanix/Oakley deep matte-charcoal woven ballistic-nylon tactical gloves
      // Reuses texGloveColor as pixel-aligned weave/stitch bumpMap (zero extra texture slot!)
      gloveNylon: new THREE.MeshStandardMaterial({
        color: 0xffffff,
        vertexColors: true,
        map: texGloveColor,
        bumpMap: texGloveColor,
        bumpScale: 0.0062,
        roughnessMap: texMetalSurface,
        metalness: 0.04,
        roughness: 0.88,
        envMapIntensity: 0.84,
      }),
      // Dedicated matte Ranger Olive-Drab (#3e453b) Crye G3 woven ripstop combat sleeve
      // Binds shared texGloveColor (map + bumpMap @ 0.011) & texMetalSurface (roughnessMap) — ZERO extra textures!
      combatSleeve: new THREE.MeshStandardMaterial({
        color: 0xffffff,
        vertexColors: true,
        map: texGloveColor,
        bumpMap: texGloveColor,
        bumpScale: 0.011,
        roughnessMap: texMetalSurface,
        metalness: 0.02,
        roughness: 0.88,
        envMapIntensity: 0.72,
      }),
      // Crystal-clear anti-reflective optical lens sheen (EOTech & RMR) preserving full ADS contrast
      opticGlass: new THREE.MeshPhysicalMaterial({
        color: 0xaad8d6,
        transparent: true,
        opacity: 0.11,
        roughness: 0.05,
        metalness: 0.1,
        reflectivity: 0.45,
        clearcoat: 0.25,
        clearcoatRoughness: 0.06,
        envMapIntensity: 0.55,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
      // Crisp HDR glowing crimson EOTech holographic ring + dead-center dot
      eotechReticle: new THREE.MeshBasicMaterial({
        map: texOpticAtlas,
        transparent: true,
        opacity: 0.98,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      }),
      // Crisp glowing crimson RMR micro red dot
      rmrReticle: new THREE.MeshBasicMaterial({
        map: texOpticAtlas,
        transparent: true,
        opacity: 0.98,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      }),
      // Muted realistic tritium iron-sight micro-dots (emissive 0.16, NOT glowing LEDs!)
      tritiumGreen: new THREE.MeshStandardMaterial({
        color: 0x629a74,
        emissive: 0x36aa5c,
        emissiveIntensity: 0.16,
        roughness: 0.32,
        metalness: 0.1,
      }),
      // Delicate translucent volumetric emerald PEQ-15 shaft
      laserBeam: new THREE.MeshBasicMaterial({
        color: 0x3bf08a,
        map: texOpticAtlas,
        transparent: true,
        opacity: 0.14,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      }),
      // Tiny crisp raycasted surface laser dot
      laserDot: new THREE.MeshBasicMaterial({
        map: texOpticAtlas,
        transparent: true,
        opacity: 0.92,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      }),
    };
  }

  private registerTexture(
    tex: THREE.CanvasTexture,
    srgb: boolean,
    repeat = 1,
    clampEdge = false,
  ): THREE.CanvasTexture {
    tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.LinearSRGBColorSpace;
    const wrap = clampEdge ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
    tex.wrapS = wrap;
    tex.wrapT = wrap;
    if (repeat !== 1) {
      tex.repeat.set(repeat, repeat);
    }
    tex.anisotropy = 4;
    tex.needsUpdate = true;
    this.ownedTextures.push(tex);
    return tex;
  }

  /**
   * Texture 1 (512x512): Bead-blasted hard-anodized aluminum / parkerized steel
   * micro-grain, directional CNC machining brush striations, subtle gun-oil patina,
   * and crisp bright micro-wear streaks (neutral luminance ~0.87 for vertex-color tinting).
   */
  private createMetalColorTexture(): THREE.CanvasTexture {
    const size = 512;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext('2d')!;

    const grad = ctx.createLinearGradient(0, 0, size, size);
    grad.addColorStop(0, '#dcdee0');
    grad.addColorStop(0.45, '#e8eaec');
    grad.addColorStop(1, '#d5d8dc');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);

    // Subtle broad gun-oil / anodized handling patina clouds (breaks up flat metal faces!)
    for (let i = 0; i < 42; i += 1) {
      const cx = this.rng() * size;
      const cy = this.rng() * size;
      const r = 24 + this.rng() * 72;
      const bright = this.rng() > 0.5;
      const cloud = ctx.createRadialGradient(cx, cy, 2, cx, cy, r);
      cloud.addColorStop(0, bright ? 'rgba(252, 254, 255, 0.11)' : 'rgba(52, 56, 62, 0.10)');
      cloud.addColorStop(1, 'rgba(180, 184, 188, 0.0)');
      ctx.fillStyle = cloud;
      ctx.fillRect(cx - r, cy - r, r * 2, r * 2);
    }

    // Fine directional CNC machined mill/lathe brush marks
    for (let i = 0; i < 2400; i += 1) {
      const y = Math.floor(this.rng() * size);
      const x = Math.floor(this.rng() * size);
      const len = 18 + this.rng() * 124;
      const bright = this.rng() > 0.45;
      ctx.fillStyle = bright ? 'rgba(255, 255, 255, 0.11)' : 'rgba(46, 50, 56, 0.095)';
      ctx.fillRect(x, y, len, 1);
    }

    // Dense bead-blasted hard-anodized / parkerized micro-grain pits
    for (let i = 0; i < 7200; i += 1) {
      const x = Math.floor(this.rng() * size);
      const y = Math.floor(this.rng() * size);
      const w = this.rng() > 0.72 ? 2 : 1;
      ctx.fillStyle = this.rng() > 0.48 ? 'rgba(255, 255, 255, 0.10)' : 'rgba(34, 38, 44, 0.105)';
      ctx.fillRect(x, y, w, w);
    }

    // Subtle bright metallic handling edge-wear hairlines & micro-scuffs
    for (let i = 0; i < 160; i += 1) {
      const x = this.rng() * size;
      const y = this.rng() * size;
      const len = 6 + this.rng() * 26;
      const ang = (this.rng() - 0.5) * 0.45;
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(ang);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.16)';
      ctx.fillRect(0, 0, len, 0.9);
      ctx.restore();
    }

    return this.registerTexture(new THREE.CanvasTexture(canvas), true);
  }

  /**
   * Texture 2 (512x512): High-resolution dual bump + calibrated roughnessMap texture.
   * Luminance spans 150..255 (0.59..1.0) so gunmetal (roughness 0.44) achieves genuine
   * 0.26..0.44 oil/anodized roughness breakup + crisp bead-blasted micro-relief & polymer stipple!
   */
  private createMetalSurfaceTexture(): THREE.CanvasTexture {
    const size = 512;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext('2d')!;

    // Neutral matte-anodized mid roughness (~0.84 -> 0.37 on gunmetal)
    ctx.fillStyle = 'rgb(214, 214, 214)';
    ctx.fillRect(0, 0, size, size);

    // Broad organic oil/burnished handling roughness patches (drops local roughness down to ~0.26!)
    for (let i = 0; i < 64; i += 1) {
      const cx = this.rng() * size;
      const cy = this.rng() * size;
      const r = 18 + this.rng() * 68;
      const glossyPatch = this.rng() > 0.44;
      const v = glossyPatch ? 152 : 248;
      const grad = ctx.createRadialGradient(cx, cy, 2, cx, cy, r);
      grad.addColorStop(0, `rgba(${v}, ${v}, ${v}, 0.58)`);
      grad.addColorStop(1, `rgba(${v}, ${v}, ${v}, 0.0)`);
      ctx.fillStyle = grad;
      ctx.fillRect(cx - r, cy - r, r * 2, r * 2);
    }

    // Crisp tactile bead-blasted anodized & polymer stipple micro-grain (every 3px)
    for (let y = 0; y < size; y += 3) {
      const ox = ((y / 3) % 2) * 1.5;
      for (let x = 0; x < size; x += 3) {
        const v = Math.floor(160 + this.rng() * 94);
        ctx.fillStyle = `rgba(${v}, ${v}, ${v}, 0.72)`;
        ctx.fillRect((x + ox) % size, y, 2, 2);
      }
    }

    // Fine directional CNC machining brush grooves (micro-bump + glossy metallic micro-streaks)
    for (let i = 0; i < 1800; i += 1) {
      const x = Math.floor(this.rng() * size);
      const y = Math.floor(this.rng() * size);
      const len = 14 + this.rng() * 78;
      const v = this.rng() > 0.52 ? 250 : 154;
      ctx.fillStyle = `rgba(${v}, ${v}, ${v}, 0.28)`;
      ctx.fillRect(x, y, len, 1);
    }

    // Subtle cross-machining scuff lines for believable wear under grazing skylight
    for (let i = 0; i < 190; i += 1) {
      const x = this.rng() * size;
      const y = this.rng() * size;
      const len = 8 + this.rng() * 34;
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate((this.rng() - 0.5) * 0.5);
      ctx.fillStyle = 'rgba(150, 150, 150, 0.36)';
      ctx.fillRect(0, 0, len, 1);
      ctx.restore();
    }

    return this.registerTexture(new THREE.CanvasTexture(canvas), false, 2);
  }

  /**
   * Texture 3 (512x512): High-contrast neutral-luminance woven textile atlas shared by
   * BOTH Mechanix/Oakley tactical gloves (map + bumpMap) AND Crye G3 ripstop forearm
   * sleeve (map + bumpMap @ 0.011) — ZERO extra texture allocations!
   * - Tight 4px ballistic Cordura twill micro-weave (high bump contrast!)
   * - Crisp 16px reinforced Crye G3 ripstop crosshatch grid threads + recessed furrows
   * - Refined double-row stitched tactical panel seams at tile midlines (y=256, x=256)
   * Mean weave luminance ~168/255 (0.66) so vertex colors calibrate cleanly into:
   *   - Matte-charcoal ballistic nylon gloves (#303339) & matte-black leather (#24262a)
   *   - Muted Ranger Olive-Drab Crye G3 ripstop forearm sleeve (#3e453b)
   */
  private createGloveFabricColorTexture(): THREE.CanvasTexture {
    const size = 512;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext('2d')!;

    // Neutral mid-bright textile base (~168 sRGB)
    ctx.fillStyle = 'rgb(168, 170, 173)';
    ctx.fillRect(0, 0, size, size);

    // 1. Tight interlocking 4px ballistic nylon / Cordura ripstop twill micro-weave
    const cell = 4;
    for (let y = 0; y < size; y += cell) {
      const row = Math.floor(y / cell);
      for (let x = 0; x < size; x += cell) {
        const col = Math.floor(x / cell);
        const warp = (row + col) % 2 === 0;
        const twill = (row - col + 1024) % 4 === 0;
        const jitter = Math.floor((this.rng() - 0.5) * 14);
        const lum = clamp(166 + (warp ? 20 : -20) + (twill ? 9 : -4) + jitter, 114, 214);
        ctx.fillStyle = `rgb(${lum}, ${lum + 1}, ${lum + 3})`;
        ctx.fillRect(x, y, cell, cell);

        // Micro thread crown highlight & recessed crossing shadow for razor-crisp bump relief
        if (warp) {
          ctx.fillStyle = 'rgba(232, 236, 240, 0.34)';
          ctx.fillRect(x, y + 1, cell - 1, 1);
          ctx.fillStyle = 'rgba(66, 70, 76, 0.32)';
          ctx.fillRect(x, y + 3, cell, 1);
        } else {
          ctx.fillStyle = 'rgba(224, 228, 232, 0.28)';
          ctx.fillRect(x + 1, y, 1, cell - 1);
          ctx.fillStyle = 'rgba(58, 62, 68, 0.34)';
          ctx.fillRect(x + 3, y, 1, cell);
        }
      }
    }

    // 2. Signature Crye G3 reinforced ripstop square grid (every 16px = crisp 3.5mm woven squares!)
    for (let p = 0; p < size; p += 16) {
      // Recessed shadow furrow directly beside each thick ripstop reinforcement yarn
      ctx.fillStyle = 'rgba(54, 58, 64, 0.42)';
      ctx.fillRect(0, (p + 2) % size, size, 1.5);
      ctx.fillRect((p + 2) % size, 0, 1.5, size);

      // Raised reinforced ripstop thread ridge
      ctx.fillStyle = 'rgba(236, 240, 244, 0.46)';
      ctx.fillRect(0, p, size, 1.8);
      ctx.fillRect(p, 0, 1.8, size);
    }

    // Subtle organic cloth-grain micro-variation so fabric feels genuinely tactile
    for (let i = 0; i < 1800; i += 1) {
      const x = Math.floor(this.rng() * size);
      const y = Math.floor(this.rng() * size);
      ctx.fillStyle = this.rng() > 0.5 ? 'rgba(244, 246, 250, 0.14)' : 'rgba(42, 46, 52, 0.15)';
      ctx.fillRect(x, y, 2, 1);
    }

    // 3. Refined longitudinal double-row flat-felled seams (authentic Crye G3 lengthwise
    // sleeve seams with ZERO horizontal banding + authentic stitched glove panel seams!)
    const drawDoubleStitchV = (xSeam: number) => {
      ctx.fillStyle = 'rgba(34, 38, 44, 0.64)';
      ctx.fillRect(xSeam - 1.4, 0, 2.8, size);

      for (const offset of [-4.5, 4.5]) {
        const xRow = xSeam + offset;
        ctx.save();
        ctx.strokeStyle = 'rgba(28, 32, 38, 0.62)';
        ctx.lineWidth = 2.1;
        ctx.setLineDash([7, 5]);
        ctx.beginPath();
        ctx.moveTo(xRow + 1.0, 0);
        ctx.lineTo(xRow + 1.0, size);
        ctx.stroke();

        ctx.strokeStyle = 'rgba(232, 236, 242, 0.72)';
        ctx.lineWidth = 1.5;
        ctx.lineCap = 'round';
        ctx.setLineDash([7, 5]);
        ctx.beginPath();
        ctx.moveTo(xRow, 0);
        ctx.lineTo(xRow, size);
        ctx.stroke();
        ctx.restore();
      }
    };

    drawDoubleStitchV(128);
    drawDoubleStitchV(384);

    return this.registerTexture(new THREE.CanvasTexture(canvas), true, 1);
  }

  /**
   * Texture 4: 2x2 Optical & Laser Sprite Atlas (keeps total viewmodel textures === 4!).
   *   - Top-Left     (u: 0.0..0.5, v: 0.5..1.0): EOTech EXPS3 65-MOA crimson ring + 1-MOA dot
   *   - Top-Right    (u: 0.5..1.0, v: 0.5..1.0): Trijicon RMR micro red dot
   *   - Bottom-Left  (u: 0.0..0.5, v: 0.0..0.5): PEQ-15 surface emerald laser impact dot
   *   - Bottom-Right (u: 0.5..1.0, v: 0.0..0.5): PEQ-15 soft axial volumetric beam gradient
   */
  private createOpticSpritesAtlasTexture(): THREE.CanvasTexture {
    const size = 512;
    const half = 256;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext('2d')!;
    ctx.clearRect(0, 0, size, size);

    // Quadrant 1 (canvas top-left -> UV v in 0.5..1.0): EOTech EXPS3 Holographic Reticle
    {
      const cx = 128;
      const cy = 128;
      ctx.save();
      ctx.shadowColor = '#ff1a24';
      ctx.shadowBlur = 9;
      ctx.strokeStyle = '#ff2834';
      ctx.lineWidth = 4.2;

      const ringR = 66;
      ctx.beginPath();
      ctx.arc(cx, cy, ringR, 0, Math.PI * 2);
      ctx.stroke();

      const tickIn = ringR - 13;
      const tickOut = ringR + 12;
      const dirs: ReadonlyArray<readonly [number, number]> = [
        [0, -1],
        [1, 0],
        [0, 1],
        [-1, 0],
      ];
      for (const [dx, dy] of dirs) {
        ctx.beginPath();
        ctx.moveTo(cx + dx * tickIn, cy + dy * tickIn);
        ctx.lineTo(cx + dx * tickOut, cy + dy * tickOut);
        ctx.stroke();
      }

      ctx.shadowBlur = 3;
      ctx.strokeStyle = '#ff9898';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(cx, cy, ringR, 0, Math.PI * 2);
      ctx.stroke();

      // Razor-sharp 1-MOA center aiming dot dead-center at (cx, cy)
      ctx.shadowColor = '#ff1420';
      ctx.shadowBlur = 10;
      ctx.fillStyle = '#ff2935';
      ctx.beginPath();
      ctx.arc(cx, cy, 6.2, 0, Math.PI * 2);
      ctx.fill();

      ctx.shadowBlur = 0;
      ctx.fillStyle = '#ffe0e0';
      ctx.beginPath();
      ctx.arc(cx, cy, 3.0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // Quadrant 2 (canvas top-right -> UV u in 0.5..1.0, v in 0.5..1.0): RMR Micro Red Dot
    {
      const cx = half + 128;
      const cy = 128;
      const halo = ctx.createRadialGradient(cx, cy, 2, cx, cy, 38);
      halo.addColorStop(0, 'rgba(255, 232, 232, 1.0)');
      halo.addColorStop(0.16, 'rgba(255, 42, 52, 0.96)');
      halo.addColorStop(0.42, 'rgba(255, 18, 28, 0.30)');
      halo.addColorStop(1, 'rgba(255, 0, 10, 0.0)');
      ctx.fillStyle = halo;
      ctx.fillRect(half, 0, half, half);
    }

    // Quadrant 3 (canvas bottom-left -> UV u in 0.0..0.5, v in 0.0..0.5): PEQ-15 Laser Impact Dot
    {
      const cx = 128;
      const cy = half + 128;
      const dot = ctx.createRadialGradient(cx, cy, 2, cx, cy, 68);
      dot.addColorStop(0, 'rgba(235, 255, 242, 1.0)');
      dot.addColorStop(0.18, 'rgba(72, 255, 148, 0.92)');
      dot.addColorStop(0.45, 'rgba(26, 224, 110, 0.30)');
      dot.addColorStop(1, 'rgba(0, 180, 80, 0.0)');
      ctx.fillStyle = dot;
      ctx.fillRect(0, half, half, half);
    }

    // Quadrant 4 (canvas bottom-right -> UV u in 0.5..1.0, v in 0.0..0.5): Laser Axial Fade
    {
      // Cylinder +Y maps to +Z (emitter end, v = vMax -> top of bottom-right quadrant y = half)
      const grad = ctx.createLinearGradient(half, half, half, size);
      grad.addColorStop(0, 'rgba(190, 255, 215, 0.90)');
      grad.addColorStop(0.12, 'rgba(110, 255, 175, 0.72)');
      grad.addColorStop(0.55, 'rgba(65, 240, 140, 0.36)');
      grad.addColorStop(1, 'rgba(40, 210, 110, 0.08)');
      ctx.fillStyle = grad;
      ctx.fillRect(half + 4, half + 4, half - 8, half - 8);
    }

    return this.registerTexture(new THREE.CanvasTexture(canvas), true, 1, true);
  }

  // ---------------------------------------------------------------------------
  // HERO MODEL 1: M4A1 TACTICAL CARBINE (CoD MWIII Two-Tone Gunsmith Blueprint)
  // Draw calls: 12 active | Geometries: 12
  // ---------------------------------------------------------------------------

  private buildM4A1(): {
    root: THREE.Group;
    boltCarrier: THREE.Object3D;
    trigger: THREE.Object3D;
    magGroup: THREE.Group;
    leftArm: THREE.Group;
    muzzleAnchor: THREE.Object3D;
    ejectionAnchor: THREE.Object3D;
    laserPivot: THREE.Group;
    laserBeamMesh: THREE.Mesh;
    laserDotMesh: THREE.Mesh;
  } {
    const m = this.materials;
    const root = new THREE.Group();
    root.name = 'M4A1TacticalCarbine';

    // CoD MWIII Gunsmith Two-Tone Palette calibrated against 512x512 CNC anodized metal texture (~0.87 mean)
    // Lifted anodized graphite receiver (#2f343c final) + lighter #444b55 chamfer bevels
    // + crisp worn silver-edge specular + matte FDE polymer accents (#6d614f / #5c5142)
    const C_REC = 0x363c46; // Hard-anodized forged gunmetal receiver (#2f343c final)
    const C_REC_DARK = 0x2b3038; // Recessed inner optic bezel, handguard core & lower flats (#252a31 final)
    const C_CHAMFER_BEVEL = 0x4f5763; // Lighter machined chamfered edge bevels (#444b55 final!)
    const C_RAIL_TOOTH = 0x464e5a; // Machined Picatinny rail teeth & beveled receiver flats
    const C_OPTIC_HOOD = 0x404753; // Outer EOTech EXPS3 armor hood (contrasts with dark inner bezel!)
    const C_CHARGING = 0x414750; // Radian Raptor dark-graphite anodized charging handle (#383d45 final)
    const C_EDGE_WEAR = 0x677281; // Crisp bright metallic edge-wear specular on bevels, pins & controls
    const C_PHOSPHATE = 0x3d434d; // Oiled dark phosphate steel controls, castle nut & turrets
    const C_BARREL = 0x2e333b; // Parkerized barrel & SOCOM suppressor body
    const C_HEAT = 0x7b644e; // Heat-blued bronze/titanium suppressor baffle collar (#6e5a46 final)
    const C_HEAT_RING = 0x60564e; // Subtle heat-tinted titanium baffle weld rings
    const C_FDE = 0x6d614f; // Crisp matte FDE polymer accents (PEQ-15, M-LOK panels, PMAG)
    const C_FDE_DARK = 0x5c5142; // Secondary matte FDE polymer (inlays, grip ribs, cheek accents)
    const C_POLY = 0x2a2e35; // Deep matte tactical polymer (SOPMOD stock, grip overmold)
    const C_RUBBER = 0x1f2329; // Textured rubber switches, NV button pad & buttpad
    const C_CAVITY = 0x111317; // Deep recessed ejection port, M-LOK vents & bore

    const metalBatch = new GeometryBatcher();
    const polyBatch = new GeometryBatcher();

    // 1. MACHINED FORGED AR-15 UPPER RECEIVER (beveled top spine, shoulder chamfers & forged bosses!)
    const upperProfile: ReadonlyArray<readonly [number, number]> = [
      [-0.0156, 0.004],
      [0.0156, 0.004],
      [0.0168, 0.016],
      [0.0154, 0.027],
      [0.0124, 0.0365],
      [0.0098, 0.0402],
      [-0.0098, 0.0402],
      [-0.0124, 0.0365],
      [-0.0154, 0.027],
      [-0.0168, 0.016],
    ];
    metalBatch.add(createProfileExtrude(upperProfile, 0.126, 0.0022), C_REC, 0, 0, 0.004, 0, 0, 0, 1, 1, 1, 7.5);
    // Beveled upper receiver Picatinny rail spine with T-slot side chamfer
    metalBatch.add(createChamferedBox(0.0196, 0.0038, 0.124, 0.0008), C_REC_DARK, 0, 0.0410, 0.004, 0, 0, 0, 1, 1, 1, 8.5);
    // Crisp angled chamfer bevel strips along upper receiver top spine & side shoulder edges (catches ADS sky highlight!)
    metalBatch.add(createChamferedBox(0.0024, 0.0042, 0.122, 0.0005), C_CHAMFER_BEVEL, -0.0114, 0.0382, 0.004, 0, 0, -0.62, 1, 1, 1, 9.5);
    metalBatch.add(createChamferedBox(0.0024, 0.0042, 0.122, 0.0005), C_CHAMFER_BEVEL, 0.0114, 0.0382, 0.004, 0, 0, 0.62, 1, 1, 1, 9.5);
    metalBatch.add(createChamferedBox(0.0020, 0.0048, 0.112, 0.0005), C_CHAMFER_BEVEL, -0.0160, 0.0268, 0.004, 0, 0, 0.28, 1, 1, 1, 9.5);
    metalBatch.add(createChamferedBox(0.0020, 0.0048, 0.112, 0.0005), C_CHAMFER_BEVEL, 0.0160, 0.0268, 0.004, 0, 0, -0.28, 1, 1, 1, 9.5);
    // Rear upper receiver charging-handle hood arch bevel (eliminates flat black step facing ADS camera!)
    metalBatch.add(createChamferedBox(0.0218, 0.0042, 0.008, 0.0010), C_CHAMFER_BEVEL, 0, 0.0358, 0.0642, -0.24, 0, 0, 1, 1, 1, 10);

    const upperToothGeo = createChamferedBox(0.0206, 0.0030, 0.0050, 0.0006);
    for (let z = -0.052; z <= 0.058; z += 0.01) {
      metalBatch.add(upperToothGeo, C_RAIL_TOOTH, 0, 0.0432, z, 0, 0, 0, 1, 1, 1, 9.5, false);
    }
    upperToothGeo.dispose();

    // Recessed ejection port cavity + beveled dust cover with stamped stiffener ribs, detent nub & hinge rod
    polyBatch.add(new THREE.BoxGeometry(0.0085, 0.0148, 0.054), C_CAVITY, 0.0138, 0.020, -0.004, 0, 0, 0, 1, 1, 1, 8);
    metalBatch.add(createChamferedBox(0.0030, 0.0144, 0.055, 0.0009), C_REC_DARK, 0.0198, 0.0074, -0.004, 0, 0, -0.44, 1, 1, 1, 9.5);
    // Beveled top & bottom stamped dust cover reinforcement ribs + central detent latch boss
    metalBatch.add(createChamferedBox(0.0016, 0.0020, 0.048, 0.0004), C_CHAMFER_BEVEL, 0.0216, 0.0110, -0.004, 0, 0, -0.44, 1, 1, 1, 10);
    metalBatch.add(createChamferedBox(0.0016, 0.0020, 0.048, 0.0004), C_CHAMFER_BEVEL, 0.0185, 0.0038, -0.004, 0, 0, -0.44, 1, 1, 1, 10);
    metalBatch.add(createChamferedBox(0.0022, 0.0044, 0.0082, 0.0006), C_EDGE_WEAR, 0.0219, 0.0054, -0.004, 0, 0, -0.44, 1, 1, 1, 10);
    metalBatch.add(new THREE.CylinderGeometry(0.0014, 0.0014, 0.060, 10), C_EDGE_WEAR, 0.0169, 0.0126, -0.004, Math.PI * 0.5, 0, 0, 1, 1, 1, 9.5);
    metalBatch.add(new THREE.CylinderGeometry(0.0021, 0.0021, 0.007, 10), C_PHOSPHATE, 0.0170, 0.0126, -0.004, Math.PI * 0.5, 0, 0, 1, 1, 1, 10);

    // Sculpted Triangular Brass Deflector (true AR-15 wedge profile + worn forward ramp edge!)
    const deflectorProfile: ReadonlyArray<readonly [number, number]> = [
      [0.0, -0.008],
      [0.0108, -0.002],
      [0.0108, 0.005],
      [0.0, 0.008],
    ];
    const deflectorGeo = createProfileExtrude(deflectorProfile, 0.0138, 0.0016);
    deflectorGeo.rotateX(Math.PI * 0.5);
    metalBatch.add(deflectorGeo, C_REC, 0.0158, 0.021, 0.029, 0, 0, 0, 1, 1, 1, 9);
    metalBatch.add(createChamferedBox(0.0088, 0.0128, 0.0022, 0.0006), C_EDGE_WEAR, 0.0205, 0.021, 0.0226, 0, -0.42, 0, 1, 1, 1, 10);

    // Sculpted Forged Forward Assist Housing, Angled Gusset Collar & Fluted Plunger Button (16 segs)
    metalBatch.add(new THREE.CylinderGeometry(0.0052, 0.0062, 0.025, 16), C_REC, 0.0196, 0.0145, 0.044, Math.PI * 0.48, 0, -0.24, 1, 1, 1, 9.5);
    metalBatch.add(new THREE.CylinderGeometry(0.0058, 0.0066, 0.0046, 16), C_CHAMFER_BEVEL, 0.0182, 0.0152, 0.036, Math.PI * 0.48, 0, -0.24, 1, 1, 1, 10);
    metalBatch.add(new THREE.CylinderGeometry(0.0041, 0.0043, 0.0078, 16), C_PHOSPHATE, 0.0225, 0.0135, 0.054, Math.PI * 0.48, 0, -0.24, 1, 1, 1, 10);
    metalBatch.add(new THREE.CylinderGeometry(0.0058, 0.0052, 0.0042, 16), C_EDGE_WEAR, 0.0241, 0.0129, 0.059, Math.PI * 0.48, 0, -0.24, 1, 1, 1, 10);
    metalBatch.add(new THREE.CylinderGeometry(0.0042, 0.0042, 0.0012, 16), C_PHOSPHATE, 0.0246, 0.0127, 0.0608, Math.PI * 0.48, 0, -0.24, 1, 1, 1, 11);

    // SLEEK CONTOURED AMBIDEXTROUS RADIAN RAPTOR CHARGING HANDLE (dark-graphite anodized #383d45,
    // swept beveled wings, central latch stem, height = 0.0064m <= 0.0085m — ZERO flat tan tabs!)
    metalBatch.add(createChamferedBox(0.0165, 0.0054, 0.0108, 0.0010), C_REC_DARK, 0, 0.0298, 0.0672, 0, 0, 0, 1, 1, 1, 10);
    const leftWingProfile: ReadonlyArray<readonly [number, number]> = [
      [0.0, -0.0030],
      [-0.0084, -0.0034],
      [-0.0228, 0.0020],
      [-0.0234, 0.0048],
      [-0.0190, 0.0066],
      [-0.0072, 0.0040],
      [0.0, 0.0034],
    ];
    const rightWingProfile: ReadonlyArray<readonly [number, number]> = [
      [0.0, -0.0030],
      [0.0, 0.0034],
      [0.0072, 0.0040],
      [0.0176, 0.0064],
      [0.0216, 0.0046],
      [0.0210, 0.0020],
      [0.0084, -0.0034],
    ];
    const leftWingGeo = createProfileExtrude(leftWingProfile, 0.0064, 0.0012);
    leftWingGeo.rotateX(Math.PI * 0.5);
    metalBatch.add(leftWingGeo, C_CHARGING, 0, 0.0298, 0.0684, 0, 0, 0, 1, 1, 1, 11);

    const rightWingGeo = createProfileExtrude(rightWingProfile, 0.0064, 0.0012);
    rightWingGeo.rotateX(Math.PI * 0.5);
    metalBatch.add(rightWingGeo, C_CHARGING, 0, 0.0298, 0.0684, 0, 0, 0, 1, 1, 1, 11);

    // Crisp upper edge-wear chamfer ridges & steel latch pivot roll pins on Raptor wings
    metalBatch.add(createChamferedBox(0.0128, 0.0012, 0.0022, 0.0003), C_EDGE_WEAR, -0.0144, 0.0328, 0.0718, 0, -0.26, 0, 1, 1, 1, 12);
    metalBatch.add(createChamferedBox(0.0116, 0.0012, 0.0022, 0.0003), C_EDGE_WEAR, 0.0138, 0.0328, 0.0716, 0, 0.26, 0, 1, 1, 1, 12);
    metalBatch.add(new THREE.CylinderGeometry(0.0012, 0.0012, 0.0070, 10), C_EDGE_WEAR, -0.0088, 0.0298, 0.0694, 0, 0, 0, 1, 1, 1, 12);
    metalBatch.add(new THREE.CylinderGeometry(0.0012, 0.0012, 0.0070, 10), C_EDGE_WEAR, 0.0088, 0.0298, 0.0694, 0, 0, 0, 1, 1, 1, 12);

    // 2. FORGED LOWER RECEIVER, BEVELED MAGWELL, TAKEDOWN PIN BOSSES & WORN-EDGE STEEL CONTROLS
    metalBatch.add(createChamferedBox(0.0305, 0.031, 0.120, 0.0024), C_REC, 0, -0.0115, 0.006, 0, 0, 0, 1, 1, 1, 7.5);
    metalBatch.add(createChamferedBox(0.0345, 0.025, 0.055, 0.0028), C_REC_DARK, 0, -0.0275, -0.026, 0.06, 0, 0, 1, 1, 1, 8.5);
    metalBatch.add(createChamferedBox(0.038, 0.0062, 0.059, 0.0018), C_RAIL_TOOTH, 0, -0.0395, -0.027, 0.06, 0, 0, 1, 1, 1, 9);
    // Machined magwell side bevel accents
    metalBatch.add(createChamferedBox(0.0355, 0.008, 0.034, 0.0012), C_CHAMFER_BEVEL, 0, -0.026, -0.028, 0.06, 0, 0, 1, 1, 1, 9);

    // Sculpted ping-pong bolt catch, ambidextrous safety levers, forged takedown pin bosses & domed pins
    metalBatch.add(createChamferedBox(0.0030, 0.014, 0.0085, 0.0009), C_EDGE_WEAR, -0.0168, -0.001, -0.014, 0, 0, 0, 1, 1, 1, 10);
    metalBatch.add(createChamferedBox(0.0032, 0.0044, 0.0145, 0.0008), C_EDGE_WEAR, -0.0168, -0.0135, 0.038, 0.65, 0, 0, 1, 1, 1, 10);
    metalBatch.add(createChamferedBox(0.0032, 0.0042, 0.0125, 0.0008), C_EDGE_WEAR, 0.0168, -0.0135, 0.038, 0.65, 0, 0, 1, 1, 1, 10);
    // Crisp forged cylindrical takedown pin bosses + recessed beveled pin heads (front & rear)
    metalBatch.add(new THREE.CylinderGeometry(0.0054, 0.0058, 0.0322, 14), C_CHAMFER_BEVEL, 0, -0.0035, -0.048, 0, 0, Math.PI * 0.5, 1, 1, 1, 10);
    metalBatch.add(new THREE.CylinderGeometry(0.0031, 0.0031, 0.0344, 12), C_EDGE_WEAR, 0, -0.0035, -0.048, 0, 0, Math.PI * 0.5, 1, 1, 1, 10);
    metalBatch.add(new THREE.CylinderGeometry(0.0054, 0.0058, 0.0322, 14), C_CHAMFER_BEVEL, 0, -0.0035, 0.056, 0, 0, Math.PI * 0.5, 1, 1, 1, 10);
    metalBatch.add(new THREE.CylinderGeometry(0.0031, 0.0031, 0.0344, 12), C_EDGE_WEAR, 0, -0.0035, 0.056, 0, 0, Math.PI * 0.5, 1, 1, 1, 10);
    metalBatch.add(createChamferedBox(0.0034, 0.0068, 0.0115, 0.0009), C_EDGE_WEAR, 0.0168, -0.0155, -0.015, 0, 0, 0, 1, 1, 1, 10);
    metalBatch.add(createChamferedBox(0.0105, 0.0038, 0.044, 0.0009), C_REC_DARK, 0, -0.0455, 0.021, -0.14, 0, 0, 1, 1, 1, 8.5);

    // 3. MAGPUL MOE-K2 PISTOL GRIP & SMOOTH 24-SEG BUFFER TUBE + NOTCHED CASTLE NUT + ENDPLATE SLING LOOP
    polyBatch.add(createChamferedBox(0.027, 0.088, 0.039, 0.0048), C_FDE_DARK, 0, -0.068, 0.058, -0.34, 0, 0, 1, 1, 1, 8.5);
    polyBatch.add(createChamferedBox(0.0282, 0.054, 0.024, 0.0035), C_POLY, 0, -0.068, 0.055, -0.34, 0, 0, 1, 1, 1, 9);
    polyBatch.add(createChamferedBox(0.025, 0.017, 0.035, 0.0032), C_RUBBER, 0, -0.032, 0.052, -0.18, 0, 0, 1, 1, 1, 8.5);
    metalBatch.add(createChamferedBox(0.028, 0.0068, 0.040, 0.0016), C_REC_DARK, 0, -0.11, 0.072, -0.34, 0, 0, 1, 1, 1, 8.5);

    // Beveled rear receiver endplate + low-profile ambidextrous tactical sling loop ring
    const endplateProfile: ReadonlyArray<readonly [number, number]> = [
      [-0.0145, -0.0135],
      [0.0145, -0.0135],
      [0.0168, 0.0060],
      [0.0130, 0.0210],
      [0.0068, 0.0245],
      [-0.0068, 0.0245],
      [-0.0130, 0.0210],
      [-0.0168, 0.0060],
    ];
    metalBatch.add(createProfileExtrude(endplateProfile, 0.0046, 0.0009), C_CHAMFER_BEVEL, 0, 0.001, 0.0660, 0, 0, 0, 1, 1, 1, 10);
    // Low-profile rear endplate tactical sling loop on left flank + QD boss
    metalBatch.add(new THREE.TorusGeometry(0.0056, 0.0015, 8, 16), C_EDGE_WEAR, -0.0166, 0.001, 0.0672, 0, Math.PI * 0.25, 0, 1, 1, 1, 11);
    metalBatch.add(new THREE.CylinderGeometry(0.0042, 0.0042, 0.0038, 14), C_PHOSPHATE, 0, -0.008, 0.0676, Math.PI * 0.5, 0, 0, 1, 1, 1, 11);

    // Smooth 24-segment machined castle nut with 4 distinct spanner-wrench notches
    metalBatch.add(new THREE.CylinderGeometry(0.0176, 0.0178, 0.0092, 24), C_PHOSPHATE, 0, 0.008, 0.0722, Math.PI * 0.5, 0, 0, 1, 1, 1, 10);
    metalBatch.add(new THREE.CylinderGeometry(0.0182, 0.0182, 0.0018, 24), C_EDGE_WEAR, 0, 0.008, 0.0762, Math.PI * 0.5, 0, 0, 1, 1, 1, 11);
    const castleNotchAngles = [0.46, 2.68, -0.82, -2.32];
    for (const ang of castleNotchAngles) {
      const nx = Math.cos(ang) * 0.0174;
      const ny = 0.008 + Math.sin(ang) * 0.0174;
      polyBatch.add(createChamferedBox(0.0028, 0.0044, 0.0050, 0.0004), C_CAVITY, nx, ny, 0.0738, 0, 0, ang, 1, 1, 1, 12);
      metalBatch.add(createChamferedBox(0.0022, 0.0014, 0.0062, 0.0003), C_EDGE_WEAR, Math.cos(ang + 0.17) * 0.0180, 0.008 + Math.sin(ang + 0.17) * 0.0180, 0.0732, 0, 0, ang + 0.17, 1, 1, 1, 12);
    }

    // Silky smooth 24-segment anodized buffer tube (zero faceted polygon edges in close-up ADS!)
    metalBatch.add(new THREE.CylinderGeometry(0.0146, 0.0146, 0.082, 24), C_REC, 0, 0.008, 0.106, Math.PI * 0.5, 0, 0, 1, 1, 1, 9);
    metalBatch.add(createChamferedBox(0.0068, 0.0052, 0.074, 0.0008), C_REC_DARK, 0, -0.0062, 0.106, 0, 0, 0, 1, 1, 1, 9);

    // Sculpted contoured SOPMOD buttstock top comb + beveled FDE cheek-weld storage saddle (zero flat slab in ADS!)
    const sopmodProfile: ReadonlyArray<readonly [number, number]> = [
      [-0.0182, -0.0095],
      [0.0182, -0.0095],
      [0.0196, 0.0020],
      [0.0156, 0.0142],
      [0.0086, 0.0205],
      [0.0, 0.0222],
      [-0.0086, 0.0205],
      [-0.0156, 0.0142],
      [-0.0196, 0.0020],
    ];
    polyBatch.add(createProfileExtrude(sopmodProfile, 0.058, 0.0032), C_POLY, 0, 0.003, 0.120, 0, 0, 0, 1, 1, 1, 8.5);
    polyBatch.add(createChamferedBox(0.0392, 0.0165, 0.044, 0.0036), C_FDE_DARK, 0, 0.005, 0.121, 0, 0, 0, 1, 1, 1, 9);
    polyBatch.add(createChamferedBox(0.029, 0.066, 0.043, 0.0042), C_POLY, 0, -0.022, 0.125, -0.12, 0, 0, 1, 1, 1, 8.5);
    polyBatch.add(createChamferedBox(0.031, 0.082, 0.010, 0.0022), C_RUBBER, 0, -0.018, 0.145, 0, 0, 0, 1, 1, 1, 8.5);

    // 4. SLIMMED FREE-FLOAT M-LOK HANDGUARD (URGI / GEISSELE MK16) + FDE RAIL GRIP PANELS + AFG-2
    const hgProfile: ReadonlyArray<readonly [number, number]> = [
      [-0.0108, -0.0205],
      [0.0108, -0.0205],
      [0.0188, -0.0108],
      [0.0188, 0.0108],
      [0.0108, 0.0205],
      [-0.0108, 0.0205],
      [-0.0188, 0.0108],
      [-0.0188, -0.0108],
    ];
    metalBatch.add(createProfileExtrude(hgProfile, 0.220, 0.0020), C_REC, 0, 0.018, -0.169, 0, 0, 0, 1, 1, 1, 8);
    // Crisp edge-wear bevel strips along handguard upper 45-deg chamfers
    metalBatch.add(createChamferedBox(0.0018, 0.0022, 0.214, 0.0004), C_CHAMFER_BEVEL, -0.0148, 0.0342, -0.169, 0, 0, 0.785, 1, 1, 1, 9.5);
    metalBatch.add(createChamferedBox(0.0018, 0.0022, 0.214, 0.0004), C_CHAMFER_BEVEL, 0.0148, 0.0342, -0.169, 0, 0, -0.785, 1, 1, 1, 9.5);
    // Anti-rotation barrel nut collar + twin cross-bolts bridging handguard cleanly to upper receiver
    metalBatch.add(new THREE.CylinderGeometry(0.0196, 0.0196, 0.014, 20), C_REC_DARK, 0, 0.018, -0.060, Math.PI * 0.5, 0, 0, 1, 1, 1, 8.5);
    metalBatch.add(new THREE.CylinderGeometry(0.0024, 0.0024, 0.039, 10), C_EDGE_WEAR, 0, 0.004, -0.068, 0, 0, Math.PI * 0.5, 1, 1, 1, 10);

    // Full-length chamfered top Picatinny rail + slim lower rail spine
    metalBatch.add(createChamferedBox(0.0196, 0.0046, 0.218, 0.0008), C_REC_DARK, 0, 0.0410, -0.169, 0, 0, 0, 1, 1, 1, 8.5);
    metalBatch.add(createChamferedBox(0.0175, 0.0042, 0.210, 0.0008), C_REC_DARK, 0, -0.0045, -0.169, 0, 0, 0, 1, 1, 1, 8.5);

    const railRibGeo = createChamferedBox(0.0206, 0.0030, 0.0050, 0.0006);
    const mlokSlotGeo = createChamferedBox(0.0024, 0.0052, 0.021, 0.0005);
    const mlokSideGeo = createChamferedBox(0.0022, 0.0068, 0.022, 0.0005);
    for (let z = -0.070; z >= -0.270; z -= 0.0110) {
      metalBatch.add(railRibGeo, C_RAIL_TOOTH, 0, 0.0434, z, 0, 0, 0, 1, 1, 1, 9.5, false);
    }
    // Crisp M-LOK ventilation slots along 45-deg diagonals and 3/9 o'clock flats
    for (let z = -0.088; z >= -0.262; z -= 0.029) {
      polyBatch.add(mlokSlotGeo, C_CAVITY, -0.0154, 0.0322, z, 0, 0, 0.785, 1, 1, 1, 9, false);
      polyBatch.add(mlokSlotGeo, C_CAVITY, 0.0154, 0.0322, z, 0, 0, -0.785, 1, 1, 1, 9, false);
      polyBatch.add(mlokSlotGeo, C_CAVITY, -0.0154, 0.0038, z, 0, 0, -0.785, 1, 1, 1, 9, false);
      polyBatch.add(mlokSlotGeo, C_CAVITY, 0.0154, 0.0038, z, 0, 0, 0.785, 1, 1, 1, 9, false);
      polyBatch.add(mlokSideGeo, C_CAVITY, -0.0186, 0.018, z, 0, 0, 0, 1, 1, 1, 9, false);
      polyBatch.add(mlokSideGeo, C_CAVITY, 0.0186, 0.018, z, 0, 0, 0, 1, 1, 1, 9, false);
    }
    railRibGeo.dispose();
    mlokSlotGeo.dispose();
    mlokSideGeo.dispose();

    // Iconic CoD MWIII Tactical FDE M-LOK Side Rail Grip Panels + Pressure Switch + Two-Tone AFG-2
    polyBatch.add(createChamferedBox(0.0046, 0.0155, 0.098, 0.0012), C_FDE, -0.0205, 0.018, -0.146, 0, 0, 0, 1, 1, 1, 9);
    polyBatch.add(createChamferedBox(0.0052, 0.0065, 0.088, 0.0008), C_FDE_DARK, -0.0208, 0.018, -0.146, 0, 0, 0, 1, 1, 1, 10);
    polyBatch.add(createChamferedBox(0.0046, 0.0155, 0.086, 0.0012), C_FDE, 0.0205, 0.018, -0.132, 0, 0, 0, 1, 1, 1, 9);
    polyBatch.add(createChamferedBox(0.0052, 0.0065, 0.076, 0.0008), C_FDE_DARK, 0.0208, 0.018, -0.132, 0, 0, 0, 1, 1, 1, 10);
    polyBatch.add(createChamferedBox(0.017, 0.0038, 0.040, 0.001), C_RUBBER, -0.003, 0.0452, -0.175, 0, 0, 0, 1, 1, 1, 9);

    const afgProfile: ReadonlyArray<readonly [number, number]> = [
      [-0.038, 0.004],
      [0.036, 0.004],
      [0.046, -0.015],
      [0.028, -0.026],
      [-0.022, -0.015],
      [-0.044, -0.007],
    ];
    const afgGeo = createProfileExtrude(afgProfile, 0.024, 0.0022);
    afgGeo.rotateY(Math.PI * 0.5);
    polyBatch.add(afgGeo, C_POLY, 0, -0.010, -0.164, 0, 0, 0, 1, 1, 1, 8.5);
    polyBatch.add(createChamferedBox(0.0252, 0.0085, 0.048, 0.0014), C_FDE_DARK, 0, -0.016, -0.160, 0.14, 0, 0, 1, 1, 1, 9);

    // Sculpted low-profile folded KAC micro-BUIS front & rear (chamfered ears & knurled elevation drum!)
    metalBatch.add(createChamferedBox(0.021, 0.0038, 0.020, 0.0009), C_REC_DARK, 0, 0.0458, -0.264, 0, 0, 0, 1, 1, 1, 9);
    metalBatch.add(createChamferedBox(0.014, 0.0024, 0.014, 0.0006), C_RAIL_TOOTH, 0, 0.0478, -0.262, 0, 0, 0, 1, 1, 1, 10);
    // Rear KAC micro-sight base with beveled side ears & cylindrical elevation turret
    metalBatch.add(createChamferedBox(0.0188, 0.0032, 0.016, 0.0009), C_REC, 0, 0.0454, 0.052, 0, 0, 0, 1, 1, 1, 10);
    metalBatch.add(new THREE.TorusGeometry(0.0044, 0.0012, 8, 14), C_CHAMFER_BEVEL, 0, 0.0476, 0.049, Math.PI * 0.5, 0, 0, 1, 1, 1, 11);
    metalBatch.add(new THREE.CylinderGeometry(0.0026, 0.0026, 0.0232, 12), C_EDGE_WEAR, 0, 0.0462, 0.056, 0, 0, Math.PI * 0.5, 1, 1, 1, 11);
    metalBatch.add(new THREE.CylinderGeometry(0.0032, 0.0032, 0.0042, 12), C_PHOSPHATE, 0.0124, 0.0462, 0.056, 0, 0, Math.PI * 0.5, 1, 1, 1, 12);

    // 5. FLUTED BARREL, LOW-PROFILE GAS BLOCK, HEAT-BLUED BRONZE/TITANIUM COLLAR & SOCOM SUPPRESSOR
    metalBatch.add(new THREE.CylinderGeometry(0.0090, 0.0098, 0.052, 16), C_BARREL, 0, 0.018, -0.298, Math.PI * 0.5, 0, 0, 1, 1, 1, 8.5);
    metalBatch.add(createChamferedBox(0.0155, 0.021, 0.019, 0.0018), C_REC_DARK, 0, 0.019, -0.285, 0, 0, 0, 1, 1, 1, 9);
    metalBatch.add(new THREE.CylinderGeometry(0.0022, 0.0022, 0.22, 8), C_EDGE_WEAR, 0, 0.031, -0.175, Math.PI * 0.5, 0, 0, 1, 1, 1, 9);

    // Subtle bronze/titanium heat-blued suppressor baffle locking collar (#6e5a46) & matte graphite tube
    metalBatch.add(new THREE.CylinderGeometry(0.0190, 0.0182, 0.020, 20), C_HEAT, 0, 0.018, -0.326, Math.PI * 0.5, 0, 0, 1, 1, 1, 8.5);
    metalBatch.add(new THREE.CylinderGeometry(0.0196, 0.0196, 0.0042, 20), C_HEAT_RING, 0, 0.018, -0.336, Math.PI * 0.5, 0, 0, 1, 1, 1, 9);
    metalBatch.add(new THREE.CylinderGeometry(0.0178, 0.0178, 0.104, 24), C_BARREL, 0, 0.018, -0.388, Math.PI * 0.5, 0, 0, 1, 1, 1, 8.5);
    const ringGeo = new THREE.CylinderGeometry(0.0185, 0.0185, 0.0038, 24);
    for (const ringZ of [-0.348, -0.370, -0.414, -0.432]) {
      metalBatch.add(ringGeo, ringZ === -0.348 ? C_HEAT_RING : C_RAIL_TOOTH, 0, 0.018, ringZ, Math.PI * 0.5, 0, 0, 1, 1, 1, 9, false);
    }
    ringGeo.dispose();
    polyBatch.add(new THREE.CylinderGeometry(0.0072, 0.0072, 0.006, 12), C_CAVITY, 0, 0.018, -0.439, Math.PI * 0.5, 0, 0, 1, 1, 1, 9);

    // 6. SIDE-MOUNTED FDE PEQ-15 TACTICAL LASER / ILLUMINATOR MODULE
    const peqX = 0.022;
    const peqY = 0.034;
    const peqZ = -0.218;
    polyBatch.add(createChamferedBox(0.024, 0.0155, 0.066, 0.0020), C_FDE, peqX, peqY, peqZ, 0, 0, 0, 1, 1, 1, 8.5);
    polyBatch.add(createChamferedBox(0.025, 0.0048, 0.050, 0.0010), C_FDE_DARK, peqX, peqY - 0.003, peqZ, 0, 0, 0, 1, 1, 1, 9);
    polyBatch.add(createChamferedBox(0.016, 0.0065, 0.028, 0.0012), C_RUBBER, peqX - 0.003, peqY + 0.0088, peqZ + 0.005, 0, 0, 0, 1, 1, 1, 9);
    polyBatch.add(new THREE.CylinderGeometry(0.0046, 0.0046, 0.0042, 10), C_RUBBER, peqX + 0.004, peqY + 0.0095, peqZ + 0.018, 0, 0, 0, 1, 1, 1, 9);
    metalBatch.add(new THREE.CylinderGeometry(0.0036, 0.0036, 0.012, 10), C_REC_DARK, peqX + 0.0055, peqY + 0.001, peqZ - 0.035, Math.PI * 0.5, 0, 0, 1, 1, 1, 10);
    metalBatch.add(new THREE.CylinderGeometry(0.0046, 0.0046, 0.010, 10), C_REC_DARK, peqX - 0.0055, peqY + 0.001, peqZ - 0.034, Math.PI * 0.5, 0, 0, 1, 1, 1, 10);

    // 7. CHAMFERED DUAL-HOOD EOTECH EXPS3 / UH-1 HOLOGRAPHIC SIGHT (DEAD-CENTER y = M4_EOTECH_Y)
    //    - 45-deg sloped top chamfers on outer aluminum armor hood
    //    - Recessed dark-anodized inner sight frame bezel (true dual-shell depth!)
    //    - Machined right-side windage dial + elevation turret cap
    //    - Rear NV / brightness tactile buttons facing ADS camera
    //    - Chamfered left-side QD rail throw-lever clamp
    const oz = M4_EOTECH_Z;

    // Beveled riser base with chamfered side flanks (zero boxy brick beneath optic window!)
    const opticBaseProfile: ReadonlyArray<readonly [number, number]> = [
      [-0.0145, 0.0434],
      [0.0145, 0.0434],
      [0.0176, 0.0472],
      [0.0176, 0.0532],
      [0.0148, 0.0566],
      [-0.0148, 0.0566],
      [-0.0176, 0.0532],
      [-0.0176, 0.0472],
    ];
    metalBatch.add(createProfileExtrude(opticBaseProfile, 0.048, 0.0014), C_REC, 0, 0, oz + 0.001, 0, 0, 0, 1, 1, 1, 9.5);
    // Chamfered upper deck trim plate bridging riser to outer armor hood
    metalBatch.add(createChamferedBox(0.034, 0.0022, 0.042, 0.0006), C_CHAMFER_BEVEL, 0, 0.0564, oz + 0.001, 0, 0, 0, 1, 1, 1, 10);

    // Chamfered Left-Side QD Rail Throw-Lever Clamp locking onto Picatinny rail
    metalBatch.add(createChamferedBox(0.0042, 0.0086, 0.036, 0.0008), C_REC_DARK, -0.0170, 0.0476, oz + 0.001, 0, 0, 0, 1, 1, 1, 10);
    metalBatch.add(new THREE.CylinderGeometry(0.0033, 0.0033, 0.0084, 14), C_EDGE_WEAR, -0.0196, 0.0478, oz - 0.009, 0, 0, 0, 1, 1, 1, 11);
    metalBatch.add(createChamferedBox(0.0032, 0.0056, 0.024, 0.0008), C_CHAMFER_BEVEL, -0.0206, 0.0478, oz + 0.004, 0, 0.09, 0, 1, 1, 1, 11);
    metalBatch.add(createChamferedBox(0.0042, 0.0068, 0.0068, 0.0008), C_EDGE_WEAR, -0.0218, 0.0478, oz + 0.015, 0, 0.14, 0, 1, 1, 1, 12);

    // Forward transverse CR123 battery compartment & knurled graphite cap
    metalBatch.add(createChamferedBox(0.029, 0.0125, 0.020, 0.0022), C_REC, 0, 0.052, oz - 0.033, 0, 0, 0, 1, 1, 1, 9.5);
    metalBatch.add(new THREE.CylinderGeometry(0.0068, 0.0068, 0.033, 16), C_REC_DARK, 0, 0.053, oz - 0.035, 0, 0, Math.PI * 0.5, 1, 1, 1, 10);
    metalBatch.add(new THREE.CylinderGeometry(0.0074, 0.0074, 0.0040, 16), C_EDGE_WEAR, 0.0178, 0.053, oz - 0.035, 0, 0, Math.PI * 0.5, 1, 1, 1, 11);

    // OUTER ALUMINUM ARMOR HOOD with unmistakable 45-degree sloped top chamfers
    const eotechOuterHood: ReadonlyArray<readonly [number, number]> = [
      [-0.0204, -0.0172],
      [0.0204, -0.0172],
      [0.0210, -0.0096],
      [0.0200, 0.0108],
      [0.0142, 0.0166],
      [-0.0142, 0.0166],
      [-0.0200, 0.0108],
      [-0.0210, -0.0096],
    ];
    const eotechOuterCutout: ReadonlyArray<readonly [number, number]> = [
      [-0.0184, -0.0154],
      [-0.0184, 0.0102],
      [-0.0134, 0.0150],
      [0.0134, 0.0150],
      [0.0184, 0.0102],
      [0.0184, -0.0154],
    ];
    metalBatch.add(
      createHollowProfileExtrude(eotechOuterHood, eotechOuterCutout, 0.033, 0.00055),
      C_OPTIC_HOOD,
      0,
      M4_EOTECH_Y,
      oz + 0.002,
      0,
      0,
      0,
      1,
      1,
      1,
      10.5,
    );
    // Crisp bright edge-wear specular strips riding along the 45-deg sloped outer top chamfers & hood crown!
    metalBatch.add(createChamferedBox(0.0014, 0.0076, 0.032, 0.0003), C_EDGE_WEAR, -0.0176, M4_EOTECH_Y + 0.0141, oz + 0.002, 0, 0, -0.785, 1, 1, 1, 11.5);
    metalBatch.add(createChamferedBox(0.0014, 0.0076, 0.032, 0.0003), C_EDGE_WEAR, 0.0176, M4_EOTECH_Y + 0.0141, oz + 0.002, 0, 0, 0.785, 1, 1, 1, 11.5);
    metalBatch.add(createChamferedBox(0.0268, 0.0010, 0.032, 0.00025), C_CHAMFER_BEVEL, 0, M4_EOTECH_Y + 0.0170, oz + 0.002, 0, 0, 0, 1, 1, 1, 11.5);

    // RECESSED INNER DARK-ANODIZED SIGHT FRAME BEZEL (real dual-shell depth inside outer armor hood!)
    const eotechInnerOuter: ReadonlyArray<readonly [number, number]> = [
      [-0.0175, -0.0150],
      [0.0175, -0.0150],
      [0.0175, 0.0098],
      [0.0130, 0.0143],
      [-0.0130, 0.0143],
      [-0.0175, 0.0098],
    ];
    const eotechInnerAperture: ReadonlyArray<readonly [number, number]> = [
      [-0.0161, -0.0136],
      [-0.0161, 0.0090],
      [-0.0122, 0.0129],
      [0.0122, 0.0129],
      [0.0161, 0.0090],
      [0.0161, -0.0136],
    ];
    metalBatch.add(
      createHollowProfileExtrude(eotechInnerOuter, eotechInnerAperture, 0.024, 0.00035),
      C_REC_DARK,
      0,
      M4_EOTECH_Y,
      oz + 0.001,
      0,
      0,
      0,
      1,
      1,
      1,
      11.5,
    );

    // Machined Right-Side Windage Dial + Elevation Turret Cap (knurled collars + coin-slots!)
    metalBatch.add(createChamferedBox(0.0022, 0.0195, 0.0215, 0.0005), C_REC, 0.0212, M4_EOTECH_Y - 0.003, oz + 0.002, 0, 0, 0, 1, 1, 1, 11);
    // Elevation dial (upper-forward right wall)
    metalBatch.add(new THREE.CylinderGeometry(0.0033, 0.0036, 0.0032, 14), C_PHOSPHATE, 0.0228, M4_EOTECH_Y + 0.0025, oz - 0.0032, 0, 0, Math.PI * 0.5, 1, 1, 1, 12);
    metalBatch.add(new THREE.CylinderGeometry(0.0037, 0.0037, 0.0012, 14), C_EDGE_WEAR, 0.0222, M4_EOTECH_Y + 0.0025, oz - 0.0032, 0, 0, Math.PI * 0.5, 1, 1, 1, 12);
    polyBatch.add(new THREE.BoxGeometry(0.0010, 0.0009, 0.0046), C_CAVITY, 0.0244, M4_EOTECH_Y + 0.0025, oz - 0.0032, 0, 0, 0, 1, 1, 1, 12);
    // Windage dial (lower-rear right wall)
    metalBatch.add(new THREE.CylinderGeometry(0.0033, 0.0036, 0.0032, 14), C_PHOSPHATE, 0.0228, M4_EOTECH_Y - 0.0072, oz + 0.0068, 0, 0, Math.PI * 0.5, 1, 1, 1, 12);
    metalBatch.add(new THREE.CylinderGeometry(0.0037, 0.0037, 0.0012, 14), C_EDGE_WEAR, 0.0222, M4_EOTECH_Y - 0.0072, oz + 0.0068, 0, 0, Math.PI * 0.5, 1, 1, 1, 12);
    polyBatch.add(new THREE.BoxGeometry(0.0010, 0.0046, 0.0009), C_CAVITY, 0.0244, M4_EOTECH_Y - 0.0072, oz + 0.0068, 0, 0, 0, 1, 1, 1, 12);

    // Side armor hood hex socket fasteners (both flanks)
    for (const sx of [-0.0213, 0.0213]) {
      metalBatch.add(new THREE.CylinderGeometry(0.0016, 0.0016, 0.0014, 10), C_EDGE_WEAR, sx, M4_EOTECH_Y - 0.0132, oz - 0.0085, 0, 0, Math.PI * 0.5, 1, 1, 1, 12);
      metalBatch.add(new THREE.CylinderGeometry(0.0016, 0.0016, 0.0014, 10), C_EDGE_WEAR, sx, M4_EOTECH_Y - 0.0132, oz + 0.0110, 0, 0, Math.PI * 0.5, 1, 1, 1, 12);
    }

    // Rear NV / Brightness Tactile Control Panel Facing Camera in Close-Up ADS!
    metalBatch.add(createChamferedBox(0.0282, 0.0102, 0.0032, 0.0009), C_CHAMFER_BEVEL, 0, 0.0518, oz + 0.0246, 0, 0, 0, 1, 1, 1, 11);
    polyBatch.add(createChamferedBox(0.0246, 0.0076, 0.0018, 0.0005), C_RUBBER, 0, 0.0518, oz + 0.0260, 0, 0, 0, 1, 1, 1, 12);
    // 3 tactile rear buttons: [▼ Down]  [NV]  [▲ Up]
    metalBatch.add(createChamferedBox(0.0052, 0.0046, 0.0018, 0.00045), C_EDGE_WEAR, -0.0074, 0.0518, oz + 0.0270, 0, 0, 0, 1, 1, 1, 12);
    metalBatch.add(createChamferedBox(0.0056, 0.0038, 0.0020, 0.00045), C_RAIL_TOOTH, 0.0, 0.0522, oz + 0.0272, 0, 0, 0, 1, 1, 1, 12);
    metalBatch.add(createChamferedBox(0.0052, 0.0046, 0.0018, 0.00045), C_EDGE_WEAR, 0.0074, 0.0518, oz + 0.0270, 0, 0, 0, 1, 1, 1, 12);
    // Secondary side NV button pad on left wall
    polyBatch.add(createChamferedBox(0.0018, 0.0076, 0.0125, 0.0005), C_RUBBER, -0.0212, M4_EOTECH_Y - 0.007, oz + 0.008, 0, 0, 0, 1, 1, 1, 11);

    // Finalize M4A1 Static Metal (Mesh #1) & Static Polymer (Mesh #2)
    const m4MetalMesh = new THREE.Mesh(metalBatch.build(), m.gunmetal);
    m4MetalMesh.name = 'M4MetalStatic';
    root.add(m4MetalMesh);

    const m4PolyMesh = new THREE.Mesh(polyBatch.build(), m.polymer);
    m4PolyMesh.name = 'M4PolymerStatic';
    root.add(m4PolyMesh);

    // Mesh #3: Animated Curved Tactical Trigger (oiled dark phosphate steel)
    const triggerGeo = createChamferedBox(0.004, 0.02, 0.005, 0.0008);
    applyBoxPlanarUVs(triggerGeo, 10);
    const triggerBatch = new GeometryBatcher();
    triggerBatch.add(triggerGeo, C_EDGE_WEAR, 0, -0.009, 0.001, 0.28, 0, 0, 1, 1, 1, 10);
    const trigger = new THREE.Mesh(triggerBatch.build(), m.gunmetal);
    trigger.name = 'M4Trigger';
    trigger.position.set(0, -0.025, 0.021);
    root.add(trigger);

    // Mesh #4: Animated Reciprocating Brushed Dark Satin Stainless Bolt Carrier (0.055m travel inside receiver!)
    const boltBatch = new GeometryBatcher();
    boltBatch.add(new THREE.CylinderGeometry(0.0070, 0.0070, 0.040, 14), 0x8e96a0, 0, 0, 0, Math.PI * 0.5, 0, 0, 1, 1, 1, 8.5);
    boltBatch.add(new THREE.BoxGeometry(0.0028, 0.0048, 0.011), 0x2a2e34, 0.0056, 0.001, -0.006, 0, 0, 0, 1, 1, 1, 10);
    boltBatch.add(new THREE.BoxGeometry(0.0024, 0.0034, 0.0038), 0x2a2e34, 0.0056, 0.001, 0.005, 0, 0, 0, 1, 1, 1, 10);
    boltBatch.add(new THREE.BoxGeometry(0.0024, 0.0034, 0.0038), 0x2a2e34, 0.0056, 0.001, 0.012, 0, 0, 0, 1, 1, 1, 10);
    const boltCarrier = new THREE.Mesh(boltBatch.build(), m.steel);
    boltCarrier.name = 'M4BoltCarrier';
    boltCarrier.position.set(0.0142, 0.02, -0.008);
    root.add(boltCarrier);

    // Mesh #5: Animated Curved 30-Round Tactical FDE Magpul PMAG with Brass Witness Window
    const magGroup = new THREE.Group();
    magGroup.name = 'M4Magazine';
    magGroup.position.set(0, -0.034, -0.026);
    const magBatch = new GeometryBatcher();
    magBatch.add(createChamferedBox(0.0235, 0.068, 0.049, 0.0026), C_FDE, 0, -0.032, 0, 0.06, 0, 0, 1, 1, 1, 8.5);
    magBatch.add(createChamferedBox(0.024, 0.076, 0.049, 0.0026), C_FDE, 0, -0.098, -0.011, 0.24, 0, 0, 1, 1, 1, 8.5);
    const ribGeo = createChamferedBox(0.0258, 0.0038, 0.045, 0.0008);
    for (let i = 0; i < 4; i += 1) {
      magBatch.add(ribGeo, C_FDE_DARK, 0, -0.062 - i * 0.017, -0.004 - i * 0.0038, 0.2, 0, 0, 1, 1, 1, 9, false);
    }
    ribGeo.dispose();
    magBatch.add(new THREE.BoxGeometry(0.0248, 0.034, 0.011), 0xb89648, 0, -0.088, -0.008, 0.22, 0, 0, 1, 1, 1, 10);
    magBatch.add(createChamferedBox(0.0275, 0.010, 0.055, 0.0020), C_POLY, 0, -0.136, -0.021, 0.24, 0, 0, 1, 1, 1, 8.5);
    const magMesh = new THREE.Mesh(magBatch.build(), m.polymer);
    magGroup.add(magMesh);
    root.add(magGroup);

    // Mesh #6: EOTech Crystal-Clear Chamfered Anti-Reflective Lens (matches inner octagonal aperture!)
    const opticGlass = new THREE.Mesh(
      createChamferedLensGeo([
        [-0.0163, -0.0138],
        [0.0163, -0.0138],
        [0.0163, 0.0091],
        [0.0123, 0.0131],
        [-0.0123, 0.0131],
        [-0.0163, 0.0091],
      ]),
      m.opticGlass,
    );
    opticGlass.position.set(0, M4_EOTECH_Y, oz + 0.001);
    root.add(opticGlass);

    // Mesh #7: EOTech Dead-Center Holographic Crimson Reticle (Atlas Q1: u 0..0.5, v 0.5..1.0)
    const eotechGeo = new THREE.PlaneGeometry(0.016, 0.016);
    remapQuadAtlasUVs(eotechGeo, 0.0, 0.5, 0.5, 1.0);
    const eotechReticleMesh = new THREE.Mesh(eotechGeo, m.eotechReticle);
    eotechReticleMesh.position.set(0, M4_EOTECH_Y, oz - 0.004);
    eotechReticleMesh.renderOrder = 20;
    root.add(eotechReticleMesh);

    // Meshes #8 & #9: Delicate Translucent Volumetric Emerald PEQ-15 Beam + Crisp Surface Dot
    const laserPivot = new THREE.Group();
    laserPivot.name = 'M4TacticalLaserPivot';
    laserPivot.position.set(peqX + 0.0055, peqY + 0.001, peqZ - 0.042);
    laserPivot.rotation.set(0.0011, 0.0014, 0);

    // Ultra-thin 0.0022m diameter core (radius 0.0011m) using Atlas Q4 axial gradient
    const laserBeamGeo = new THREE.CylinderGeometry(0.0011, 0.0011, 1, 8, 1, true);
    remapQuadAtlasUVs(laserBeamGeo, 0.52, 0.02, 0.98, 0.48);
    laserBeamGeo.rotateX(Math.PI * 0.5);
    const laserBeamMesh = new THREE.Mesh(laserBeamGeo, m.laserBeam);
    laserPivot.add(laserBeamMesh);

    const laserDotGeo = new THREE.PlaneGeometry(1, 1);
    remapQuadAtlasUVs(laserDotGeo, 0.0, 0.0, 0.5, 0.5);
    const laserDotMesh = new THREE.Mesh(laserDotGeo, m.laserDot);
    laserDotMesh.position.set(0, 0, -10);
    laserDotMesh.renderOrder = 18;
    laserPivot.add(laserDotMesh);
    root.add(laserPivot);

    // Mesh #10: Sculpted Anatomical Right Firing Hand & Continuous Capped Combat Forearm
    const rightHandMesh = this.buildRightRifleHandMesh();
    rightHandMesh.position.set(0.010, -0.066, 0.060);
    root.add(rightHandMesh);

    // Meshes #11 & #12: Animated Sculpted Left C-Clamp Gloved Hand + Dedicated Crye G3 Forearm & Matte Watch
    const leftArm = this.buildLeftRifleHand();
    leftArm.position.set(-0.020, -0.018, -0.156);
    leftArm.rotation.set(0.04, 0.14, -0.12);
    root.add(leftArm);

    // Ballistics & shell ejection world anchors
    const muzzleAnchor = new THREE.Object3D();
    muzzleAnchor.name = 'M4MuzzleAnchor';
    muzzleAnchor.position.set(0, 0.018, -0.442);
    root.add(muzzleAnchor);

    const ejectionAnchor = new THREE.Object3D();
    ejectionAnchor.name = 'M4EjectionAnchor';
    ejectionAnchor.position.set(0.024, 0.02, -0.002);
    root.add(ejectionAnchor);

    return {
      root,
      boltCarrier,
      trigger,
      magGroup,
      leftArm,
      muzzleAnchor,
      ejectionAnchor,
      laserPivot,
      laserBeamMesh,
      laserDotMesh,
    };
  }

  // ---------------------------------------------------------------------------
  // HERO MODEL 2: M19 COMPACT TACTICAL SIDEARM (Direct bodycam_game.webp Match)
  // Draw calls: 10 active | Geometries: 10
  // ---------------------------------------------------------------------------

  private buildM19(): {
    root: THREE.Group;
    slideGroup: THREE.Group;
    trigger: THREE.Object3D;
    magGroup: THREE.Group;
    leftArm: THREE.Group;
    muzzleAnchor: THREE.Object3D;
    ejectionAnchor: THREE.Object3D;
  } {
    const m = this.materials;
    const root = new THREE.Group();
    root.name = 'M19TacticalSidearm';

    // Machined blued-steel slide (#3c424b final catching overcast sky!) + brushed dark satin stainless barrel hood
    const C_SLIDE = 0x464d58; // Machined blued steel (#3c424b after neutral metal texture)
    const C_SLIDE_TOP = 0x525a67; // Crisp top-crown machined bevel catching cool overcast sky highlight
    const C_SLIDE_EDGE = 0x657080; // Bright metallic shoulder chamfer bevels & serration ridge highlights
    const C_SERR = 0x1e2228; // Deep recessed angled rear & front slide serration grooves
    const C_STAINLESS = 0x8e97a1; // Realistic brushed dark satin stainless barrel hood (#7a828a final!)
    const C_DARK_METAL = 0x323842; // Matte anodized X300 light body, levers, muzzle cap, RMR deck
    const C_POLY = 0x2a2e35; // Stippled matte tactical polymer frame & grip
    const C_RUBBER = 0x1a1d22; // Switches & bore interior

    // 1. COMPACT RECIPROCATING CHAMFERED SLIDE (~12% SHORTER: 0.174m) + SLEEK 20% SLIMMER CHAMFERED RMR
    const slideGroup = new THREE.Group();
    slideGroup.name = 'M19SlideGroup';
    slideGroup.position.set(0, 0, 0);

    const slideBatch = new GeometryBatcher();
    // Multi-faceted CNC machined tactical slide profile with crisp upper chamfers
    const slideProfile: ReadonlyArray<readonly [number, number]> = [
      [-0.0142, 0.0085],
      [0.0142, 0.0085],
      [0.0142, 0.0258],
      [0.0124, 0.0294],
      [0.0082, 0.0346],
      [-0.0082, 0.0346],
      [-0.0124, 0.0294],
      [-0.0142, 0.0258],
    ];
    // Compact front slide segment ahead of top ejection port (z in [-0.114, -0.044], len 0.070)
    slideBatch.add(createProfileExtrude(slideProfile, 0.070, 0.0018), C_SLIDE, 0, 0, -0.079, 0, 0, 0, 1, 1, 1, 9.5);
    // Mid-rear slide bridge directly behind ejection port (z in [-0.008, +0.015], len 0.023)
    slideBatch.add(createProfileExtrude(slideProfile, 0.023, 0.0016), C_SLIDE, 0, 0, 0.0035, 0, 0, 0, 1, 1, 1, 9.5);
    // Milled low-profile RMR optic cut pocket (z in [+0.015, +0.044], recessed deck at y = 0.0322)
    const opticCutProfile: ReadonlyArray<readonly [number, number]> = [
      [-0.0142, 0.0085],
      [0.0142, 0.0085],
      [0.0142, 0.0258],
      [0.0122, 0.0322],
      [-0.0122, 0.0322],
      [-0.0142, 0.0258],
    ];
    slideBatch.add(createProfileExtrude(opticCutProfile, 0.029, 0.0014), C_SLIDE, 0, 0, 0.0295, 0, 0, 0, 1, 1, 1, 9.5);
    // Compact rear slide tail behind RMR pocket (z in [+0.044, +0.060], len 0.016)
    slideBatch.add(createProfileExtrude(slideProfile, 0.016, 0.0015), C_SLIDE, 0, 0, 0.052, 0, 0, 0, 1, 1, 1, 9.5);

    // Left slide wall bridging ejection port + lower right lip below port (z in [-0.044, -0.008])
    slideBatch.add(createChamferedBox(0.0046, 0.0242, 0.038, 0.0009), C_SLIDE, -0.0119, 0.0208, -0.026, 0, 0, 0, 1, 1, 1, 9.5);
    slideBatch.add(createChamferedBox(0.0042, 0.0068, 0.038, 0.0008), C_SLIDE, 0.0121, 0.0118, -0.026, 0, 0, 0, 1, 1, 1, 9.5);

    // Machined blued-steel top crown flat & crisp chamfered shoulder bevel strips catching overcast sky!
    slideBatch.add(createChamferedBox(0.0152, 0.0012, 0.067, 0.0004), C_SLIDE_TOP, 0, 0.0346, -0.079, 0, 0, 0, 1, 1, 1, 10);
    slideBatch.add(createChamferedBox(0.0152, 0.0012, 0.021, 0.0004), C_SLIDE_TOP, 0, 0.0346, 0.0035, 0, 0, 0, 1, 1, 1, 10);
    slideBatch.add(createChamferedBox(0.0022, 0.0026, 0.068, 0.0005), C_SLIDE_EDGE, -0.0103, 0.0321, -0.079, 0, 0, 0.785, 1, 1, 1, 10.5);
    slideBatch.add(createChamferedBox(0.0022, 0.0026, 0.068, 0.0005), C_SLIDE_EDGE, 0.0103, 0.0321, -0.079, 0, 0, -0.785, 1, 1, 1, 10.5);
    slideBatch.add(createChamferedBox(0.0020, 0.0024, 0.022, 0.00045), C_SLIDE_EDGE, -0.0103, 0.0321, 0.0035, 0, 0, 0.785, 1, 1, 1, 10.5);
    slideBatch.add(createChamferedBox(0.0020, 0.0024, 0.022, 0.00045), C_SLIDE_EDGE, 0.0103, 0.0321, 0.0035, 0, 0, -0.785, 1, 1, 1, 10.5);
    slideBatch.add(createChamferedBox(0.0020, 0.0024, 0.014, 0.00045), C_SLIDE_EDGE, -0.0103, 0.0321, 0.052, 0, 0, 0.785, 1, 1, 1, 10.5);
    slideBatch.add(createChamferedBox(0.0020, 0.0024, 0.014, 0.00045), C_SLIDE_EDGE, 0.0103, 0.0321, 0.052, 0, 0, -0.785, 1, 1, 1, 10.5);

    // Machined beveled rear striker backplate cover with subtle horizontal flutes (zero crushed black block!)
    slideBatch.add(createChamferedBox(0.0210, 0.0198, 0.0032, 0.0009), C_SLIDE, 0, 0.0202, 0.0602, 0, 0, 0, 1, 1, 1, 10.5);
    slideBatch.add(createChamferedBox(0.0180, 0.0166, 0.0014, 0.0004), C_DARK_METAL, 0, 0.0202, 0.0616, 0, 0, 0, 1, 1, 1, 11);
    for (let i = -2; i <= 2; i += 1) {
      slideBatch.add(createChamferedBox(0.0142, 0.0012, 0.0012, 0.00025), C_SLIDE_EDGE, 0, 0.0202 + i * 0.0028, 0.0622, 0, 0, 0, 1, 1, 1, 12);
    }

    // Crisp recessed rear & front angled slide cocking serration grooves + machined ridge highlights
    const serrGrooveGeo = new THREE.BoxGeometry(0.0014, 0.0155, 0.0019);
    const serrLandGeo = new THREE.BoxGeometry(0.0010, 0.0150, 0.0012);
    for (let i = 0; i < 6; i += 1) {
      const sz = 0.018 + i * 0.0056;
      slideBatch.add(serrGrooveGeo, C_SERR, -0.0142, 0.0188, sz, -0.22, 0, 0, 1, 1, 1, 11, false);
      slideBatch.add(serrGrooveGeo, C_SERR, 0.0142, 0.0188, sz, -0.22, 0, 0, 1, 1, 1, 11, false);
      slideBatch.add(serrLandGeo, C_SLIDE_EDGE, -0.0145, 0.0188, sz + 0.0024, -0.22, 0, 0, 1, 1, 1, 11, false);
      slideBatch.add(serrLandGeo, C_SLIDE_EDGE, 0.0145, 0.0188, sz + 0.0024, -0.22, 0, 0, 1, 1, 1, 11, false);
    }
    for (let i = 0; i < 4; i += 1) {
      const sz = -0.101 + i * 0.0055;
      slideBatch.add(serrGrooveGeo, C_SERR, -0.0142, 0.0188, sz, -0.22, 0, 0, 1, 1, 1, 11, false);
      slideBatch.add(serrGrooveGeo, C_SERR, 0.0142, 0.0188, sz, -0.22, 0, 0, 1, 1, 1, 11, false);
      slideBatch.add(serrLandGeo, C_SLIDE_EDGE, -0.0145, 0.0188, sz + 0.0023, -0.22, 0, 0, 1, 1, 1, 11, false);
      slideBatch.add(serrLandGeo, C_SLIDE_EDGE, 0.0145, 0.0188, sz + 0.0023, -0.22, 0, 0, 1, 1, 1, 11, false);
    }
    serrGrooveGeo.dispose();
    serrLandGeo.dispose();

    // Low-profile suppressor-height iron sight blades (lower 1/3 co-witness beneath sleek RMR)
    slideBatch.add(createChamferedBox(0.0026, 0.0050, 0.0080, 0.0005), C_DARK_METAL, 0, 0.0362, -0.107, 0, 0, 0, 1, 1, 1, 12);
    slideBatch.add(createChamferedBox(0.0040, 0.0048, 0.0064, 0.0005), C_DARK_METAL, -0.0054, 0.0362, 0.052, 0, 0, 0, 1, 1, 1, 12);
    slideBatch.add(createChamferedBox(0.0040, 0.0048, 0.0064, 0.0005), C_DARK_METAL, 0.0054, 0.0362, 0.052, 0, 0, 0, 1, 1, 1, 12);

    // SLEEK COMPACT CHAMFERED TRIJICON RMR OPTIC (20% SLIMMER 0.00116m WALLS, OWL-EAR ARCH, y = M19_RMR_Y = 0.0414)
    const rz = M19_RMR_Z;
    // Ultra-slim milled mounting base deck seated flush in slide cut
    slideBatch.add(createChamferedBox(0.0216, 0.0028, 0.025, 0.0006), C_DARK_METAL, 0, 0.0338, rz + 0.0005, 0, 0, 0, 1, 1, 1, 11.5);
    const rmrOuterProfile: ReadonlyArray<readonly [number, number]> = [
      [-0.0108, -0.0060],
      [0.0108, -0.0060],
      [0.0106, 0.0020],
      [0.0074, 0.0056],
      [0.0036, 0.0050],
      [-0.0036, 0.0050],
      [-0.0074, 0.0056],
      [-0.0106, 0.0020],
    ];
    const rmrInnerAperture: ReadonlyArray<readonly [number, number]> = [
      [-0.0096, -0.0050],
      [-0.0095, 0.0017],
      [-0.0068, 0.0043],
      [0.0068, 0.0043],
      [0.0095, 0.0017],
      [0.0096, -0.0050],
    ];
    slideBatch.add(
      createHollowProfileExtrude(rmrOuterProfile, rmrInnerAperture, 0.0130, 0.00032),
      C_SLIDE,
      0,
      M19_RMR_Y,
      rz,
      0,
      0,
      0,
      1,
      1,
      1,
      12.5,
    );
    // Crisp specular highlights along sleek RMR chamfered owl-ear shoulders + tiny side +/- buttons
    slideBatch.add(createChamferedBox(0.0010, 0.0046, 0.0124, 0.0002), C_SLIDE_EDGE, -0.0092, M19_RMR_Y + 0.0040, rz, 0, 0, -0.785, 1, 1, 1, 13);
    slideBatch.add(createChamferedBox(0.0010, 0.0046, 0.0124, 0.0002), C_SLIDE_EDGE, 0.0092, M19_RMR_Y + 0.0040, rz, 0, 0, 0.785, 1, 1, 1, 13);
    slideBatch.add(createChamferedBox(0.0012, 0.0028, 0.0046, 0.00025), C_DARK_METAL, -0.0110, M19_RMR_Y - 0.0028, rz + 0.001, 0, 0, 0, 1, 1, 1, 13);
    slideBatch.add(createChamferedBox(0.0012, 0.0028, 0.0046, 0.00025), C_DARK_METAL, 0.0110, M19_RMR_Y - 0.0028, rz + 0.001, 0, 0, 0, 1, 1, 1, 13);

    // Mesh #13: Merged Compact Machined Blued-Steel Slide + Sleek Chamfered RMR Hood
    const slideMesh = new THREE.Mesh(slideBatch.build(), m.gunmetalSlide);
    slideMesh.name = 'M19SlideMesh';
    slideGroup.add(slideMesh);

    // Mesh #14: Subtle Realistic Tritium Iron-Sight Micro-Dots
    const pipBatch = new GeometryBatcher();
    const pipGeo = new THREE.SphereGeometry(0.00045, 8, 6);
    pipBatch.add(pipGeo, 0xffffff, 0, 0.0374, -0.1028, 0, 0, 0, 1, 1, 1, 0, false);
    pipBatch.add(pipGeo, 0xffffff, -0.0054, 0.0372, 0.0552, 0, 0, 0, 1, 1, 1, 0, false);
    pipBatch.add(pipGeo, 0xffffff, 0.0054, 0.0372, 0.0552, 0, 0, 0, 1, 1, 1, 0, false);
    pipGeo.dispose();
    const tritiumMesh = new THREE.Mesh(pipBatch.build(), m.tritiumGreen);
    tritiumMesh.name = 'M19TritiumPips';
    slideGroup.add(tritiumMesh);

    // Mesh #15: Compact RMR Crystal-Clear Chamfered Anti-Reflective Lens (matches sleek owl-ear aperture!)
    const rmrGlass = new THREE.Mesh(
      createChamferedLensGeo([
        [-0.0097, -0.0051],
        [0.0097, -0.0051],
        [0.0096, 0.0017],
        [0.0068, 0.0044],
        [-0.0068, 0.0044],
        [-0.0096, 0.0017],
      ]),
      m.opticGlass,
    );
    rmrGlass.position.set(0, M19_RMR_Y, rz + 0.001);
    slideGroup.add(rmrGlass);

    // Mesh #16: RMR Dead-Center Crimson Micro Red Dot (Atlas Q2: u 0.5..1.0, v 0.5..1.0)
    const rmrDotGeo = new THREE.PlaneGeometry(0.0078, 0.0078);
    remapQuadAtlasUVs(rmrDotGeo, 0.5, 0.5, 1.0, 1.0);
    const rmrDotMesh = new THREE.Mesh(rmrDotGeo, m.rmrReticle);
    rmrDotMesh.position.set(0, M19_RMR_Y, rz - 0.002);
    rmrDotMesh.renderOrder = 20;
    slideGroup.add(rmrDotMesh);

    root.add(slideGroup);

    // Mesh #17: Realistic Brushed Dark Satin Stainless Steel Barrel Hood (#7a828a) + Compact Hardware
    const steelBatch = new GeometryBatcher();
    // Brushed dark satin stainless steel barrel chamber hood in ejection port (NO glaring white slab!)
    steelBatch.add(createChamferedBox(0.0186, 0.0146, 0.034, 0.0020), C_STAINLESS, 0.0008, 0.0274, -0.026, 0, 0, 0, 1, 1, 1, 9.5);
    // Subtle dark machined breech seam + extractor claw step for true 3D chamber depth
    steelBatch.add(createChamferedBox(0.0168, 0.0024, 0.0022, 0.0005), C_DARK_METAL, 0.0008, 0.0338, -0.0094, 0, 0, 0, 1, 1, 1, 10);
    steelBatch.add(createChamferedBox(0.0028, 0.0032, 0.016, 0.0005), C_DARK_METAL, 0.0102, 0.0294, -0.015, 0, 0, 0, 1, 1, 1, 10);
    steelBatch.add(new THREE.CylinderGeometry(0.0066, 0.0068, 0.110, 14), C_STAINLESS, 0, 0.0215, -0.074, Math.PI * 0.5, 0, 0, 1, 1, 1, 9.5);
    steelBatch.add(new THREE.CylinderGeometry(0.0074, 0.0074, 0.009, 14), C_DARK_METAL, 0, 0.0215, -0.121, Math.PI * 0.5, 0, 0, 1, 1, 1, 10);
    steelBatch.add(new THREE.CylinderGeometry(0.0034, 0.0034, 0.074, 10), C_DARK_METAL, 0, 0.009, -0.080, Math.PI * 0.5, 0, 0, 1, 1, 1, 10);
    // Low-profile dark phosphate slide stop & takedown levers on left side
    steelBatch.add(createChamferedBox(0.0030, 0.0044, 0.022, 0.0006), C_DARK_METAL, -0.0144, 0.006, 0.000, 0, 0, 0, 1, 1, 1, 10);
    steelBatch.add(createChamferedBox(0.0032, 0.0052, 0.010, 0.0006), C_DARK_METAL, -0.0144, 0.004, -0.042, 0, 0, 0, 1, 1, 1, 10);
    // Compact underbarrel tactical weapon light tucked neatly under compact dustcover
    steelBatch.add(createChamferedBox(0.024, 0.016, 0.054, 0.0022), C_DARK_METAL, 0, -0.0135, -0.082, 0, 0, 0, 1, 1, 1, 9.5);
    steelBatch.add(new THREE.CylinderGeometry(0.0102, 0.0098, 0.026, 14), C_DARK_METAL, 0, -0.0145, -0.109, Math.PI * 0.5, 0, 0, 1, 1, 1, 9.5);
    const m19BarrelMesh = new THREE.Mesh(steelBatch.build(), m.steel);
    m19BarrelMesh.name = 'M19BarrelAndHardware';
    root.add(m19BarrelMesh);

    // Mesh #18: Compact Stippled Polymer Frame, Beavertail, Trigger Guard & Grip
    const frameBatch = new GeometryBatcher();
    frameBatch.add(createChamferedBox(0.0265, 0.0165, 0.168, 0.0022), C_POLY, 0, 0.001, -0.028, 0, 0, 0, 1, 1, 1, 9.5);
    frameBatch.add(createChamferedBox(0.0235, 0.0115, 0.024, 0.0024), C_POLY, 0, 0.003, 0.059, 0.16, 0, 0, 1, 1, 1, 9.5);
    frameBatch.add(createChamferedBox(0.0115, 0.004, 0.044, 0.0008), C_POLY, 0, -0.0285, -0.011, 0, 0, 0, 1, 1, 1, 9.5);
    frameBatch.add(createChamferedBox(0.0115, 0.023, 0.005, 0.0008), C_POLY, 0, -0.0175, -0.032, 0.12, 0, 0, 1, 1, 1, 9.5);
    frameBatch.add(createChamferedBox(0.028, 0.094, 0.042, 0.0048), C_POLY, 0, -0.050, 0.038, -0.28, 0, 0, 1, 1, 1, 9.5);
    frameBatch.add(createChamferedBox(0.0032, 0.0095, 0.011, 0.0006), C_RUBBER, -0.0134, -0.0145, -0.054, 0, 0, 0, 1, 1, 1, 10);
    frameBatch.add(createChamferedBox(0.0032, 0.0095, 0.011, 0.0006), C_RUBBER, 0.0134, -0.0145, -0.054, 0, 0, 0, 1, 1, 1, 10);
    frameBatch.add(new THREE.CylinderGeometry(0.0045, 0.0045, 0.004, 10), C_RUBBER, 0, 0.0215, -0.125, Math.PI * 0.5, 0, 0, 1, 1, 1, 10);
    const m19FrameMesh = new THREE.Mesh(frameBatch.build(), m.polymer);
    m19FrameMesh.name = 'M19FramePolymer';
    root.add(m19FrameMesh);

    // Mesh #19: Animated Flat Match Trigger
    const trigBatch = new GeometryBatcher();
    trigBatch.add(createChamferedBox(0.0042, 0.0195, 0.0042, 0.0006), C_SLIDE_EDGE, 0, -0.009, 0.001, 0.24, 0, 0, 1, 1, 1, 12);
    const trigger = new THREE.Mesh(trigBatch.build(), m.gunmetal);
    trigger.name = 'M19Trigger';
    trigger.position.set(0, -0.006, -0.007);
    root.add(trigger);

    // Mesh #20: Animated Ejecting Double-Stack Magazine + Extended Basepad
    const magGroup = new THREE.Group();
    magGroup.name = 'M19Magazine';
    magGroup.position.set(0, -0.050, 0.038);
    const magBatch = new GeometryBatcher();
    magBatch.add(createChamferedBox(0.0205, 0.086, 0.031, 0.0018), C_SLIDE, 0, -0.006, 0, -0.28, 0, 0, 1, 1, 1, 9.5);
    magBatch.add(createChamferedBox(0.0275, 0.0135, 0.043, 0.0020), C_DARK_METAL, 0, -0.053, 0.014, -0.28, 0, 0, 1, 1, 1, 9.5);
    const magMesh = new THREE.Mesh(magBatch.build(), m.gunmetal);
    magGroup.add(magMesh);
    root.add(magGroup);

    // Mesh #21: Chunky High-Tang Sculpted Right Tactical Gloved Hand (bodycam_game.webp silhouette!)
    const rightHandMesh = this.buildPistolRightHandMesh();
    rightHandMesh.position.set(0.008, -0.032, 0.038);
    root.add(rightHandMesh);

    // Mesh #22: Animated Chunky Left Support Gloved Hand (Thumbs-Forward Combat Grip!)
    const leftArm = new THREE.Group();
    leftArm.name = 'M19LeftGlovedHand';
    leftArm.position.set(-0.012, -0.030, 0.030);
    leftArm.add(this.buildPistolLeftHandMesh());
    root.add(leftArm);

    const muzzleAnchor = new THREE.Object3D();
    muzzleAnchor.name = 'M19MuzzleAnchor';
    muzzleAnchor.position.set(0, 0.0215, -0.128);
    root.add(muzzleAnchor);

    const ejectionAnchor = new THREE.Object3D();
    ejectionAnchor.name = 'M19EjectionAnchor';
    ejectionAnchor.position.set(0.018, 0.029, -0.026);
    root.add(ejectionAnchor);

    return {
      root,
      slideGroup,
      trigger,
      magGroup,
      leftArm,
      muzzleAnchor,
      ejectionAnchor,
    };
  }

  // ---------------------------------------------------------------------------
  // HERO PROP 3: M67 FRAG GRENADE + SCULPTED THROWING HAND
  // Draw calls when throwing: 2 | Geometries: 2
  // ---------------------------------------------------------------------------

  private buildM67GrenadeRig(): THREE.Group {
    const m = this.materials;
    const rig = new THREE.Group();
    rig.name = 'M67GrenadeRig';

    // Mesh #22: Merged M67 Olive Steel Body + Yellow HE Band + Fuse + Lever + Pull-Ring
    const gBatch = new GeometryBatcher();
    gBatch.add(new THREE.SphereGeometry(0.033, 18, 14), 0x566246, 0, 0, 0, 0, 0, 0, 1, 1, 1, 8);
    gBatch.add(new THREE.CylinderGeometry(0.0312, 0.0326, 0.007, 18), 0xd8b642, 0, 0.012, 0, 0, 0, 0, 1, 1, 1, 8);
    gBatch.add(new THREE.CylinderGeometry(0.01, 0.012, 0.016, 12), 0x747e8a, 0, 0.037, 0, 0, 0, 0, 1, 1, 1, 10);
    gBatch.add(createChamferedBox(0.018, 0.01, 0.022, 0.0014), 0x48525c, 0, 0.047, 0.002, 0, 0, 0, 1, 1, 1, 10);
    gBatch.add(createChamferedBox(0.013, 0.003, 0.028, 0.0006), 0x566246, 0, 0.052, 0.01, 0, 0, 0, 1, 1, 1, 10);
    gBatch.add(createChamferedBox(0.013, 0.056, 0.0035, 0.0006), 0x566246, 0, 0.024, 0.034, 0.18, 0, 0, 1, 1, 1, 10);
    gBatch.add(new THREE.TorusGeometry(0.013, 0.0018, 8, 18), 0x9aa4b0, -0.018, 0.045, -0.004, 0, 0.35, 0, 1, 1, 1, 10);
    const grenadeMesh = new THREE.Mesh(gBatch.build(), m.gunmetal);
    rig.add(grenadeMesh);

    // Mesh #24: Sculpted Gloved Left Hand Cradling M67 + Continuous Capped Forearm
    const hBatch = new GeometryBatcher();
    const C_NYLON = 0x484e56;
    const C_KNUCKLE = 0x31363d;
    const C_LEATHER = 0x383c43;
    const C_CUFF = 0x3d4249;
    const C_SLEEVE = 0x5c6757;

    hBatch.add(
      createAnatomicalMetacarpalPad(0.014, 0.028, 0.022, 12, 10, -0.08, 0.76),
      C_NYLON,
      -0.024,
      -0.018,
      0.024,
      0.15,
      0.55,
      0.1,
      1,
      1,
      1,
      10.5,
    );
    for (let i = 0; i < 4; i += 1) {
      appendArticulatedFinger(hBatch, {
        origin: [-0.010 + i * 0.010, -0.026 + i * 0.012, 0.014],
        rot: [0.22, 0.24, -0.35],
        radius: 0.0066 - i * 0.0003,
        len1: 0.024,
        len2: 0.019,
        len3: 0.014,
        curl1: 0.55,
        curl2: 0.45,
        baseColor: C_NYLON,
        knuckleColor: C_KNUCKLE,
        tipColor: C_LEATHER,
      });
    }
    appendContinuousForearm(
      hBatch,
      [-0.030, -0.028, 0.036],
      [-0.125, -0.170, 0.250],
      0.027,
      0.043,
      C_CUFF,
      C_SLEEVE,
      3,
      16,
      true,
    );
    const handMesh = new THREE.Mesh(hBatch.build(), m.gloveNylon);
    rig.add(handMesh);

    return rig;
  }

  // ---------------------------------------------------------------------------
  // AUTHENTIC MECHANIX/OAKLEY TACTICAL GLOVED HANDS & CRYE G3 COMBAT FOREARMS
  // Deep matte-charcoal woven ballistic nylon (#2f3338), matte-black synthetic
  // leather knuckle/palm armor (#23262a), refined dark-silver double stitching,
  // and organic folded Ranger Olive / Charcoal-Drab Crye G3 combat shirt sleeves.
  // ---------------------------------------------------------------------------

  private buildRightRifleHandMesh(): THREE.Mesh {
    const b = new GeometryBatcher();
    const C_NYLON = 0x484e56; // Deep matte-charcoal #303339 woven ballistic nylon + dark-silver stitches
    const C_KNUCKLE = 0x31363d; // Molded matte-black thermoplastic knuckle armor pods
    const C_LEATHER = 0x383c43; // Matte-black synthetic-leather palm & fingertip overlays (#24262a)
    const C_CUFF = 0x3d4249; // Overlapped velcro wrist collar
    const C_SLEEVE = 0x5c6757; // Muted Ranger Olive-Drab (#3e453b) secondary right forearm

    // Flat-contoured anatomical metacarpal back-of-hand & palm wrapping pistol grip
    b.add(
      createAnatomicalMetacarpalPad(0.0135, 0.034, 0.027, 14, 10, -0.10, 0.76),
      C_NYLON,
      0.009,
      -0.004,
      0.005,
      -0.28,
      0.14,
      0.06,
      1,
      1,
      1,
      10.5,
    );
    // Reinforced synthetic-leather palm heel & wrist bridge
    b.add(
      createAnatomicalMetacarpalPad(0.014, 0.022, 0.022, 12, 8, 0, 0.80),
      C_LEATHER,
      0.015,
      -0.024,
      0.022,
      -0.35,
      0.12,
      0.10,
      1,
      1,
      1,
      10.5,
    );
    // Sleek contoured thumb-web bridging smoothly over left-rear tang
    b.add(
      createAnatomicalMetacarpalPad(0.012, 0.016, 0.018, 12, 8, 0, 0.80),
      C_LEATHER,
      -0.005,
      0.014,
      0.015,
      -0.20,
      -0.18,
      0.16,
      1,
      1,
      1,
      11.0,
    );

    // Crisp molded thermoplastic knuckle guard ridge along outer metacarpal back
    for (let i = 0; i < 4; i += 1) {
      b.add(
        createAnatomicalMetacarpalPad(0.0054, 0.0074, 0.0086, 10, 8, 0, 0.68),
        C_KNUCKLE,
        0.0205 - i * 0.0008,
        0.016 - i * 0.0132,
        -0.010 + i * 0.0038,
        -0.26,
        0.14,
        0.06,
        1,
        1,
        1,
        12.0,
      );
    }

    // Index finger poised cleanly along trigger
    appendArticulatedFinger(b, {
      origin: [0.014, 0.022, -0.011],
      rot: [-0.08, 0.18, 0.04],
      radius: 0.0065,
      len1: 0.024,
      len2: 0.017,
      len3: 0.013,
      curl1: 0.28,
      curl2: 0.42,
      baseColor: C_NYLON,
      knuckleColor: C_KNUCKLE,
      tipColor: C_LEATHER,
    });

    // Middle, ring, pinky 3-phalanx fingers curling smoothly around pistol grip frontstrap
    for (let i = 0; i < 3; i += 1) {
      appendArticulatedFinger(b, {
        origin: [0.014, 0.004 - i * 0.0145, -0.012 + i * 0.0045],
        rot: [-0.04, 0.56 + i * 0.05, -0.14],
        radius: 0.0067 - i * 0.0005,
        len1: 0.023 - i * 0.002,
        len2: 0.018 - i * 0.0015,
        len3: 0.013 - i * 0.001,
        curl1: 0.72,
        curl2: 0.76,
        baseColor: C_NYLON,
        knuckleColor: C_KNUCKLE,
        tipColor: C_LEATHER,
      });
    }

    // Articulated gloved thumb curled cleanly over left tang near fire selector
    appendArticulatedFinger(b, {
      origin: [-0.013, 0.023, 0.008],
      rot: [-0.16, -0.34, 0.28],
      radius: 0.0076,
      len1: 0.021,
      len2: 0.016,
      len3: 0.011,
      curl1: 0.36,
      curl2: 0.28,
      baseColor: C_NYLON,
      knuckleColor: C_KNUCKLE,
      tipColor: C_LEATHER,
    });

    // Single seamless continuous capped combat-shirt forearm + closed velcro wrist collar
    appendContinuousForearm(
      b,
      [0.016, -0.024, 0.032],
      [0.098, -0.138, 0.288],
      0.028,
      0.044,
      C_CUFF,
      C_SLEEVE,
      4,
      18,
      true,
    );

    const mesh = new THREE.Mesh(b.build(), this.materials.gloveNylon);
    mesh.name = 'M4RightGlovedHand';
    return mesh;
  }

  private buildLeftRifleHand(): THREE.Group {
    const arm = new THREE.Group();
    arm.name = 'M4LeftGlovedHandGroup';

    const gloveBatch = new GeometryBatcher();
    const C_NYLON = 0x484e56;
    const C_KNUCKLE = 0x31363d;
    const C_LEATHER = 0x383c43;
    const C_CUFF = 0x3d4249;

    // Flat-contoured SpecOps C-clamp metacarpal palm cupping AFG-2 & slim M-LOK handguard
    gloveBatch.add(
      createAnatomicalMetacarpalPad(0.0135, 0.030, 0.031, 14, 10, -0.10, 0.75),
      C_NYLON,
      -0.007,
      0.001,
      0.003,
      0.16,
      -0.18,
      -0.22,
      1,
      1,
      1,
      10.5,
    );
    // Reinforced synthetic-leather wrist heel & sleek thenar thumb-base wrapping toward top rail
    gloveBatch.add(
      createAnatomicalMetacarpalPad(0.014, 0.020, 0.022, 12, 8, 0, 0.80),
      C_LEATHER,
      -0.014,
      -0.014,
      0.026,
      0.14,
      -0.22,
      -0.18,
      1,
      1,
      1,
      10.5,
    );
    gloveBatch.add(
      createAnatomicalMetacarpalPad(0.0115, 0.016, 0.019, 12, 8, 0, 0.78),
      C_NYLON,
      -0.004,
      0.022,
      0.007,
      0.06,
      -0.24,
      -0.34,
      1,
      1,
      1,
      11.0,
    );

    // Crisp molded thermoplastic knuckle guard ridge across outer-left metacarpal back
    for (let i = 0; i < 4; i += 1) {
      gloveBatch.add(
        createAnatomicalMetacarpalPad(0.0054, 0.0072, 0.0086, 10, 8, 0, 0.68),
        C_KNUCKLE,
        -0.0185,
        -0.009 + i * 0.0044,
        -0.020 + i * 0.0132,
        0.16,
        -0.16,
        -0.22,
        1,
        1,
        1,
        12.0,
      );
    }

    // 4 articulated curled fingers gripping firmly underneath angled foregrip
    for (let i = 0; i < 4; i += 1) {
      appendArticulatedFinger(gloveBatch, {
        origin: [-0.010, -0.016 + i * 0.004, -0.021 + i * 0.0145],
        rot: [0.34, -1.24, -0.20],
        radius: 0.0065 - i * 0.0004,
        len1: 0.024 - i * 0.0014,
        len2: 0.019 - i * 0.0012,
        len3: 0.013 - i * 0.0008,
        curl1: 0.58,
        curl2: 0.62,
        baseColor: C_NYLON,
        knuckleColor: C_KNUCKLE,
        tipColor: C_LEATHER,
      });
    }

    // Sculpted C-clamp left thumb resting along top-left rail pressure pad (clear of EOTech!)
    appendArticulatedFinger(gloveBatch, {
      origin: [0.001, 0.032, 0.004],
      rot: [-0.04, -0.32, -0.44],
      radius: 0.0076,
      len1: 0.025,
      len2: 0.018,
      len3: 0.012,
      curl1: 0.22,
      curl2: 0.16,
      baseColor: C_NYLON,
      knuckleColor: C_KNUCKLE,
      tipColor: C_LEATHER,
    });

    // Overlapped velcro glove wrist collar ONLY (sleeve & watch live on dedicated Crye G3 mesh!)
    const wristPos: readonly [number, number, number] = [-0.016, -0.016, 0.032];
    const elbowPos: readonly [number, number, number] = [-0.145, -0.158, 0.312];
    appendContinuousForearm(
      gloveBatch,
      wristPos,
      elbowPos,
      0.028,
      0.044,
      C_CUFF,
      C_CUFF,
      0,
      18,
      false,
    );

    // Mesh #11: Matte-charcoal stitched ballistic-nylon gloved hand + velcro wrist cuff
    const gloveMesh = new THREE.Mesh(gloveBatch.build(), this.materials.gloveNylon);
    gloveMesh.name = 'M4LeftGlovedHand';
    arm.add(gloveMesh);

    // Mesh #12: Organic Crye G3 Ranger Olive / Charcoal-Drab folded forearm + matte rubber watch
    const sleeveBatch = new GeometryBatcher();
    appendCryeForearmAndWatch(sleeveBatch, wristPos, elbowPos, 0.028, 0.044);
    const sleeveMesh = new THREE.Mesh(sleeveBatch.build(), this.materials.combatSleeve);
    sleeveMesh.name = 'M4LeftCombatSleeve';
    arm.add(sleeveMesh);

    return arm;
  }

  private buildPistolRightHandMesh(): THREE.Mesh {
    const b = new GeometryBatcher();
    const C_NYLON = 0x494f58; // Deep matte-charcoal #30343a woven nylon + refined dark-silver stitches
    const C_KNUCKLE = 0x30353c; // Chunky molded matte-black carbon/thermoplastic knuckle armor
    const C_LEATHER = 0x383d44; // Matte-black synthetic-leather palm, web & fingertip panels (#24272b)
    const C_CUFF = 0x3d424a; // Overlapped velcro tactical wrist collar
    const C_SLEEVE = 0x5c6757; // Muted Ranger Olive-Drab forearm anchoring off bottom edge

    // Chunky anatomical padded metacarpal back-of-hand & high-tang grip wrap (bodycam_game.webp!)
    b.add(
      createAnatomicalMetacarpalPad(0.0168, 0.036, 0.033, 16, 12, -0.09, 0.72),
      C_NYLON,
      0.013,
      -0.002,
      0.008,
      -0.22,
      0.16,
      0.06,
      1,
      1,
      1,
      9.5,
    );
    // Reinforced stitched dorsal leather knuckle-bridge panel across top back of hand
    b.add(
      createAnatomicalMetacarpalPad(0.0152, 0.016, 0.024, 14, 10, -0.06, 0.72),
      C_LEATHER,
      0.014,
      0.016,
      0.005,
      -0.20,
      0.16,
      0.08,
      1,
      1,
      1,
      10.0,
    );
    // Contoured leather thumb-web seated high & snug into pistol beavertail tang
    b.add(
      createAnatomicalMetacarpalPad(0.0145, 0.018, 0.020, 14, 10, 0, 0.76),
      C_LEATHER,
      -0.004,
      0.024,
      0.014,
      -0.18,
      0.06,
      0.10,
      1,
      1,
      1,
      10.0,
    );
    // Chunky synthetic-leather outer palm heel seamlessly meeting wrist cuff
    b.add(
      createAnatomicalMetacarpalPad(0.0165, 0.025, 0.025, 14, 10, 0, 0.78),
      C_LEATHER,
      0.017,
      -0.022,
      0.026,
      -0.32,
      0.14,
      0.12,
      1,
      1,
      1,
      10.0,
    );

    // Bold molded matte-black thermoplastic knuckle armor ridge along outer-right MCP arc
    for (let i = 0; i < 4; i += 1) {
      b.add(
        createAnatomicalMetacarpalPad(0.0068, 0.0088, 0.0102, 10, 8, 0, 0.64),
        C_KNUCKLE,
        0.026 - i * 0.0009,
        0.018 - i * 0.0132,
        -0.007 + i * 0.0040,
        -0.22,
        0.16,
        0.06,
        1,
        1,
        1,
        11.0,
      );
    }

    // Index finger naturally curved along frame & trigger shoe
    appendArticulatedFinger(b, {
      origin: [0.016, 0.024, -0.010],
      rot: [-0.06, 0.18, 0.02],
      radius: 0.0068,
      len1: 0.024,
      len2: 0.017,
      len3: 0.013,
      curl1: 0.30,
      curl2: 0.44,
      baseColor: C_NYLON,
      knuckleColor: C_KNUCKLE,
      tipColor: C_LEATHER,
    });

    // Middle, ring, pinky 3-phalanx fingers curling cleanly around frontstrap
    for (let i = 0; i < 3; i += 1) {
      appendArticulatedFinger(b, {
        origin: [0.015, 0.006 - i * 0.0145, -0.013 + i * 0.004],
        rot: [-0.02, 0.60 + i * 0.04, -0.12],
        radius: 0.0070 - i * 0.0004,
        len1: 0.022 - i * 0.0016,
        len2: 0.017 - i * 0.0012,
        len3: 0.012 - i * 0.0008,
        curl1: 0.74,
        curl2: 0.78,
        baseColor: C_NYLON,
        knuckleColor: C_KNUCKLE,
        tipColor: C_LEATHER,
      });
    }

    // Chunky overlapping thumbs-forward right thumb stacked cleanly above left thumb base
    appendArticulatedFinger(b, {
      origin: [-0.017, 0.028, 0.007],
      rot: [-0.04, 0.10, 0.18],
      radius: 0.0082,
      len1: 0.023,
      len2: 0.017,
      len3: 0.012,
      curl1: 0.16,
      curl2: 0.12,
      baseColor: C_NYLON,
      knuckleColor: C_KNUCKLE,
      tipColor: C_LEATHER,
    });

    // Seamless continuous capped right forearm + overlapped velcro wrist collar anchoring off bottom edge
    appendContinuousForearm(
      b,
      [0.020, -0.024, 0.038],
      [0.098, -0.140, 0.288],
      0.029,
      0.045,
      C_CUFF,
      C_SLEEVE,
      4,
      18,
      true,
    );

    const mesh = new THREE.Mesh(b.build(), this.materials.gloveNylon);
    mesh.name = 'M19RightGlovedHand';
    return mesh;
  }

  private buildPistolLeftHandMesh(): THREE.Mesh {
    const b = new GeometryBatcher();
    const C_NYLON = 0x494f58;
    const C_KNUCKLE = 0x30353c;
    const C_LEATHER = 0x383d44;
    const C_CUFF = 0x3d424a;
    const C_SLEEVE = 0x5c6757;

    // Chunky padded support metacarpal back canted forward into thumbs-forward combat lock
    // Echoes the iconic bold stitched matte-charcoal gloves filling bottom-center of bodycam_game.webp!
    b.add(
      createAnatomicalMetacarpalPad(0.0162, 0.035, 0.034, 16, 12, -0.10, 0.72),
      C_NYLON,
      -0.010,
      -0.002,
      0.004,
      -0.16,
      -0.20,
      -0.16,
      1,
      1,
      1,
      9.5,
    );
    // Chunky contoured upper-dorsum & thenar thumb-base sealing tightly onto left grip panel
    b.add(
      createAnatomicalMetacarpalPad(0.0145, 0.020, 0.024, 14, 10, -0.06, 0.74),
      C_NYLON,
      -0.010,
      0.016,
      0.010,
      -0.08,
      -0.16,
      -0.16,
      1,
      1,
      1,
      9.5,
    );
    // Matte-black synthetic-leather lower palm heel & wrist transition panel
    b.add(
      createAnatomicalMetacarpalPad(0.0162, 0.025, 0.025, 14, 10, 0, 0.78),
      C_LEATHER,
      -0.017,
      -0.022,
      0.026,
      -0.26,
      -0.18,
      -0.16,
      1,
      1,
      1,
      10.0,
    );

    // Bold molded matte-black thermoplastic knuckle armor ridge along outer-left metacarpal arc
    for (let i = 0; i < 4; i += 1) {
      b.add(
        createAnatomicalMetacarpalPad(0.0068, 0.0086, 0.0100, 10, 8, 0, 0.64),
        C_KNUCKLE,
        -0.0245 + i * 0.0009,
        0.014 - i * 0.0128,
        -0.011 + i * 0.0040,
        -0.16,
        -0.20,
        -0.16,
        1,
        1,
        1,
        11.0,
      );
    }

    // 4 articulated 3-phalanx fingers wrapping firmly across front of right fingers under trigger guard
    for (let i = 0; i < 4; i += 1) {
      appendArticulatedFinger(b, {
        origin: [-0.008, 0.008 - i * 0.0135, -0.021 + i * 0.0038],
        rot: [0.04, -0.94, 0.08],
        radius: 0.0068 - i * 0.0004,
        len1: 0.023 - i * 0.0014,
        len2: 0.018 - i * 0.0012,
        len3: 0.012 - i * 0.0008,
        curl1: 0.62,
        curl2: 0.64,
        baseColor: C_NYLON,
        knuckleColor: C_KNUCKLE,
        tipColor: C_LEATHER,
      });
    }

    // Iconic thumbs-forward gloved support thumb pressed cleanly forward along left polymer frame rail
    appendArticulatedFinger(b, {
      origin: [-0.005, 0.029, -0.007],
      rot: [0.02, -0.04, -0.14],
      radius: 0.0082,
      len1: 0.025,
      len2: 0.019,
      len3: 0.013,
      curl1: 0.09,
      curl2: 0.07,
      baseColor: C_NYLON,
      knuckleColor: C_KNUCKLE,
      tipColor: C_LEATHER,
    });

    // Seamless continuous capped left forearm + overlapped velcro wrist collar anchoring off bottom edge
    appendContinuousForearm(
      b,
      [-0.022, -0.026, 0.038],
      [-0.104, -0.142, 0.288],
      0.029,
      0.045,
      C_CUFF,
      C_SLEEVE,
      4,
      18,
      true,
    );

    const mesh = new THREE.Mesh(b.build(), this.materials.gloveNylon);
    mesh.name = 'M19LeftGlovedHandMesh';
    return mesh;
  }
}
