import * as THREE from 'three';
import type { EventBus } from '../core/EventBus';
import {
  COMPOUND_BOUNDS,
  type BulletFiredEvent,
  type BulletImpactEvent,
  type ExplosionEvent,
  type SurfaceMaterialType,
} from '../types/contracts';

// ---------------------------------------------------------------------------
// Deterministic Periodic Noise & Startup-Baked Procedural VFX Texture Suite
// (Strictly 4 shared DataTextures total to stay well under <= 60 scene budget)
// ---------------------------------------------------------------------------

function hash2(ix: number, iy: number, seed: number): number {
  let n = (ix * 374761393 + iy * 668265263 + seed * 1442695041) | 0;
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  n = n ^ (n >>> 16);
  return (n >>> 0) / 4294967295;
}

function periodicNoise(x: number, y: number, px: number, py: number, seed: number): number {
  const fx = Math.floor(x);
  const fy = Math.floor(y);
  const tx = x - fx;
  const ty = y - fy;
  const ux = tx * tx * (3 - 2 * tx);
  const uy = ty * ty * (3 - 2 * ty);

  const x0 = ((fx % px) + px) % px;
  const x1 = (x0 + 1) % px;
  const y0 = ((fy % py) + py) % py;
  const y1 = (y0 + 1) % py;

  const a = hash2(x0, y0, seed);
  const b = hash2(x1, y0, seed);
  const c = hash2(x0, y1, seed);
  const d = hash2(x1, y1, seed);

  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
}

function periodicFbm(
  u: number,
  v: number,
  basePx: number,
  basePy: number,
  octaves: number,
  seed: number,
): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let px = basePx;
  let py = basePy;
  for (let o = 0; o < octaves; o += 1) {
    sum += amp * periodicNoise(u * px, v * py, px, py, seed + o * 31);
    norm += amp;
    amp *= 0.5;
    px *= 2;
    py *= 2;
  }
  return sum / norm;
}

function periodicVoronoiEdge(u: number, v: number, px: number, py: number, seed: number): number {
  const x = u * px;
  const y = v * py;
  const ix = Math.floor(x);
  const iy = Math.floor(y);

  let d1 = 10;
  let d2 = 10;
  for (let oy = -1; oy <= 1; oy += 1) {
    for (let ox = -1; ox <= 1; ox += 1) {
      const cx = (((ix + ox) % px) + px) % px;
      const cy = (((iy + oy) % py) + py) % py;
      const rx = hash2(cx, cy, seed);
      const ry = hash2(cx, cy, seed + 17);
      const dx = ix + ox + rx - x;
      const dy = iy + oy + ry - y;
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist < d1) {
        d2 = d1;
        d1 = dist;
      } else if (dist < d2) {
        d2 = dist;
      }
    }
  }
  return Math.max(0, Math.min(1, 1.0 - (d2 - d1) * 2.5));
}

function makeDataTexture(
  data: Uint8Array,
  width: number,
  height: number,
  wrap: THREE.Wrapping,
): THREE.DataTexture {
  const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat);
  tex.wrapS = wrap;
  tex.wrapT = wrap;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Texture 1/4: 4-Channel Seamless VFX Noise Atlas
 * R: domain-warped FBM | G: 4:1 anisotropic gas streaks | B: 8:1 crisp flame shreds | A: Voronoi ridges
 */
function bakeNoiseAtlas(size = 256): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    const v = y / size;
    for (let x = 0; x < size; x += 1) {
      const u = x / size;
      const wx = periodicFbm(u, v, 4, 4, 3, 11) - 0.5;
      const wy = periodicFbm(u, v, 4, 4, 3, 29) - 0.5;

      const rVal = periodicFbm(u + wx * 0.25, v + wy * 0.25, 5, 5, 4, 47);
      const gWarp = (periodicFbm(u, v, 3, 8, 2, 71) - 0.5) * 0.14;
      const gVal = periodicFbm(u + gWarp * 0.4, v + gWarp * 0.15, 3, 14, 4, 103);
      const bRaw = periodicFbm(u, v + wy * 0.08, 6, 20, 3, 157);
      const bVal = Math.max(0, Math.min(1, (bRaw - 0.26) * 2.15));
      const aVal = periodicVoronoiEdge(u + wx * 0.08, v + wy * 0.08, 7, 7, 211);

      const idx = (y * size + x) * 4;
      data[idx] = Math.round(rVal * 255);
      data[idx + 1] = Math.round(gVal * 255);
      data[idx + 2] = Math.round(bVal * 255);
      data[idx + 3] = Math.round(aVal * 255);
    }
  }
  return makeDataTexture(data, size, size, THREE.RepeatWrapping);
}

/**
 * Texture 2/4: Divergence-Free 2D Curl-Noise Flowmap for boiling fire & smoke advection
 */
function bakeFlowmapTexture(size = 192): THREE.DataTexture {
  const psi = new Float32Array(size * size);
  for (let y = 0; y < size; y += 1) {
    const v = y / size;
    for (let x = 0; x < size; x += 1) {
      psi[y * size + x] = periodicFbm(x / size, v, 4, 4, 4, 521);
    }
  }

  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    const ym = (y - 1 + size) % size;
    const yp = (y + 1) % size;
    for (let x = 0; x < size; x += 1) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const dPsiDx = (psi[y * size + xp] - psi[y * size + xm]) * size * 0.14;
      const dPsiDy = (psi[yp * size + x] - psi[ym * size + x]) * size * 0.14;

      const vx = Math.max(-1, Math.min(1, dPsiDy));
      const vy = Math.max(-1, Math.min(1, -dPsiDx));
      const mag = Math.min(1, Math.sqrt(vx * vx + vy * vy));

      const idx = (y * size + x) * 4;
      data[idx] = Math.round((vx * 0.5 + 0.5) * 255);
      data[idx + 1] = Math.round((vy * 0.5 + 0.5) * 255);
      data[idx + 2] = Math.round(mag * 255);
      data[idx + 3] = Math.round(psi[y * size + x] * 255);
    }
  }
  return makeDataTexture(data, size, size, THREE.RepeatWrapping);
}

/**
 * Texture 3/4: Multi-Lobe Torn Cauliflower Military Smoke & Volumetric Fire Cloud
 * R: directional 3D top-lit overcast billow shading | G: deep fire-crevice fissures | B: high-freq wisps | A: ragged non-circular silhouette
 */
function bakeSmokePuffTexture(size = 256): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  // 8 asymmetric, staggered cauliflower sub-lobes + strong domain warp eliminate ANY circular silhouette
  const lobes: Array<[number, number, number]> = [
    [-0.04, 0.04, 0.46],
    [-0.36, -0.18, 0.34],
    [0.34, -0.22, 0.32],
    [-0.26, 0.34, 0.35],
    [0.29, 0.31, 0.31],
    [0.02, -0.36, 0.33],
    [-0.44, 0.12, 0.25],
    [0.42, 0.06, 0.24],
  ];

  for (let y = 0; y < size; y += 1) {
    const ny = ((y + 0.5) / size) * 2 - 1;
    const v = y / size;
    for (let x = 0; x < size; x += 1) {
      const nx = ((x + 0.5) / size) * 2 - 1;
      const u = x / size;

      // Strong domain warp tears every lobe edge into irregular swirling wisps & fiery tongues
      const wx = (periodicFbm(u, v, 4, 4, 3, 277) - 0.5) * 0.36;
      const wy = (periodicFbm(u, v, 4, 4, 3, 353) - 0.5) * 0.36;
      const wnx = nx + wx;
      const wny = ny + wy;
      const r = Math.sqrt(nx * nx + ny * ny);

      const fbmCoarse = periodicFbm(u + wx * 0.45, v + wy * 0.45, 5, 5, 4, 313);
      const fbmFine = periodicFbm(u - wx * 0.3, v + wy * 0.3, 10, 10, 3, 409);
      const vorCrevice = periodicVoronoiEdge(u + wx * 0.25, v + wy * 0.25, 6, 6, 461);

      // Union of warped irregular cauliflower lobes
      let lobeDensity = 0;
      let secondLobe = 0;
      for (const [lx, ly, lr] of lobes) {
        const dx = wnx - lx;
        const dy = wny - ly;
        const d = Math.sqrt(dx * dx + dy * dy) / lr;
        const contrib = Math.max(0, 1.0 - d * d);
        if (contrib > lobeDensity) {
          secondLobe = lobeDensity;
          lobeDensity = contrib;
        } else if (contrib > secondLobe) {
          secondLobe = contrib;
        }
      }

      const borderFade = Math.pow(Math.max(0, Math.min(1, (0.98 - r) * 1.85)), 1.32);
      const ragged =
        lobeDensity * 1.06 +
        secondLobe * 0.24 +
        (fbmCoarse - 0.48) * 0.54 +
        (fbmFine - 0.5) * 0.22;
      const shape = Math.max(0, Math.min(1, ragged * borderFade));

      // Sculpted overcast top-left volume shading + soft billow fold occlusion
      const foldPocket = Math.max(0, Math.min(1, (lobeDensity - secondLobe) * 1.35));
      const billowShade = Math.max(
        0,
        Math.min(
          1,
          0.24 +
            (0.5 - ny * 0.48 - nx * 0.26) * 0.48 +
            (fbmCoarse - 0.48) * 0.44 +
            (foldPocket - 0.35) * 0.24,
        ),
      );

      // High-contrast fissured fire-crevice channel (G) for inner blazing petrol flame pockets
      const crevices = Math.max(
        0,
        Math.min(1, fbmCoarse * 0.52 + vorCrevice * 0.42 + fbmFine * 0.24 - 0.1),
      );

      const idx = (y * size + x) * 4;
      data[idx] = Math.round(billowShade * 255);
      data[idx + 1] = Math.round(crevices * 255);
      data[idx + 2] = Math.round(fbmFine * 255);
      data[idx + 3] = Math.round(shape * 255);
    }
  }
  return makeDataTexture(data, size, size, THREE.ClampToEdgeWrapping);
}

/**
 * Texture 4/4: Combined 2-Tile Impact Decal Atlas (512x256)
 * Left half [0..255]: Concrete/metal bullet-hole crater + chipped spall collar + cracks
 * Right half [256..511]: Deep charred pitch-black radial blast crater scorch decal
 */
function bakeDecalAtlas(): THREE.DataTexture {
  const tile = 256;
  const width = tile * 2;
  const height = tile;
  const data = new Uint8Array(width * height * 4);

  for (let y = 0; y < tile; y += 1) {
    const ny = ((y + 0.5) / tile) * 2 - 1;
    const v = y / tile;
    for (let x = 0; x < tile; x += 1) {
      const nx = ((x + 0.5) / tile) * 2 - 1;
      const u = x / tile;
      const r = Math.sqrt(nx * nx + ny * ny);
      const angle = Math.atan2(ny, nx);

      // --- Left Tile: Bullet-hole crater ---
      {
        const fbm = periodicFbm(u, v, 6, 6, 3, 701);
        const angNoise = Math.sin(angle * 7 + fbm * 4.2) * 0.5 + 0.5;
        const crackSpike = Math.pow(Math.max(0.0001, Math.abs(Math.sin(angle * 5.0 + 1.3))), 6.0);

        const holeMask = Math.max(0, Math.min(1, 1.0 - (r + (fbm - 0.5) * 0.16) / 0.34));
        const spallRing =
          Math.exp(-Math.pow((r - 0.42 + (fbm - 0.5) * 0.12) / 0.14, 2)) * (0.45 + 0.55 * angNoise);
        const crackMask = crackSpike * Math.max(0, 1.0 - r * 1.18) * 0.72;
        const sootHalo = Math.exp(-r * r * 5.5) * (0.55 + 0.45 * fbm);

        const alpha = Math.max(
          0,
          Math.min(1, holeMask * 0.96 + spallRing * 0.55 + crackMask * 0.65 + sootHalo * 0.32),
        );
        // Clean transparent gutter before tile boundary to prevent mip bleed
        const edgeFade = Math.max(0, Math.min(1, (0.9 - r) * 5.5));
        const finalAlpha = alpha * edgeFade;

        const baseTone = 0.03 + spallRing * 0.36 - holeMask * 0.34 - crackMask * 0.22;
        const c = Math.max(0.015, Math.min(0.48, baseTone));

        const idx = (y * width + x) * 4;
        data[idx] = Math.round(c * 255);
        data[idx + 1] = Math.round(c * 0.97 * 255);
        data[idx + 2] = Math.round(c * 0.93 * 255);
        data[idx + 3] = Math.round(finalAlpha * 255);
      }

      // --- Right Tile: Deep charred black explosion crater scorch ---
      {
        const fbm = periodicFbm(u, v, 5, 5, 4, 863);
        const rays =
          0.5 +
          0.3 * Math.sin(angle * 13 + fbm * 4.2) +
          0.2 * Math.cos(angle * 21 - fbm * 2.8);
        const radialFalloff = Math.max(0, 1.0 - r * (1.08 + (fbm - 0.5) * 0.38));
        const coreChar = Math.exp(-r * r * 5.8);
        const rayStreaks = Math.max(0, radialFalloff) * (0.45 + 0.55 * Math.max(0, rays));
        const edgeFade = Math.max(0, Math.min(1, (0.9 - r) * 5.0));

        const alpha = Math.max(0, Math.min(1, (coreChar * 0.96 + rayStreaks * 0.74) * edgeFade));
        // Pitch-black carbonized center fading to dark charcoal soot
        const ashTone = 0.014 + (1.0 - coreChar) * fbm * 0.065;

        const idx = (y * width + (x + tile)) * 4;
        data[idx] = Math.round(ashTone * 255);
        data[idx + 1] = Math.round(ashTone * 0.94 * 255);
        data[idx + 2] = Math.round(ashTone * 0.88 * 255);
        data[idx + 3] = Math.round(alpha * 0.94 * 255);
      }
    }
  }
  return makeDataTexture(data, width, height, THREE.ClampToEdgeWrapping);
}

// ---------------------------------------------------------------------------
// Authored Anti-Circle 3D VFX Geometries
// ---------------------------------------------------------------------------

/**
 * Suppressed Tactical M4A1 Forward Directional Gas-Jet Lance Geometry:
 * 1. Sleek, sharp, asymmetric forward directional suppressed gas-jet lance (length 0.24–0.32m,
 *    slim radial width 0.036–0.052m with jagged shredded FBM flame tongues, ZERO blobby 4-petal daisy!).
 * 2. 3 subtle razor-thin forward-swept suppressor crown gas spikes (tight cone <= 16 deg off bore axis).
 * 3. Tight incandescent bore-exit knot (radius 0.028m) white-gold -> fiery amber.
 * Uses static vertex attribute `aPartType` (0 = forward-swept crown spikes, 1 = forward gas-jet lance, 2 = bore-exit knot).
 */
function buildMuzzleFlashGeometry(): THREE.BufferGeometry {
  const positions: number[] = [];
  const uvs: number[] = [];
  const partTypes: number[] = [];
  const indices: number[] = [];

  const pushQuad = (
    p0: [number, number, number],
    p1: [number, number, number],
    p2: [number, number, number],
    p3: [number, number, number],
    partType: number,
    u0 = 0,
    v0 = 0,
    u1 = 1,
    v1 = 1,
  ): void => {
    const base = positions.length / 3;
    positions.push(
      p0[0], p0[1], p0[2],
      p1[0], p1[1], p1[2],
      p2[0], p2[1], p2[2],
      p3[0], p3[1], p3[2],
    );
    uvs.push(u0, v0, u1, v0, u1, v1, u0, v1);
    partTypes.push(partType, partType, partType, partType);
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  };

  // 1. 3 subtle razor-slim asymmetric forward-swept suppressor bore-vent needles (NEVER wide perpendicular petals)
  const ventSpikes: Array<{ ang: number; zLen: number; rFlare: number; baseW: number; midW: number; tipW: number }> = [
    { ang: 0.58, zLen: 0.125, rFlare: 0.030, baseW: 0.0055, midW: 0.010, tipW: 0.0022 },
    { ang: 2.76, zLen: 0.105, rFlare: 0.024, baseW: 0.0050, midW: 0.009, tipW: 0.0020 },
    { ang: 4.84, zLen: 0.118, rFlare: 0.028, baseW: 0.0052, midW: 0.0095, tipW: 0.0020 },
  ];

  const crownZ = 0.016;
  for (const sp of ventSpikes) {
    const ca = Math.cos(sp.ang);
    const sa = Math.sin(sp.ang);
    const tx = -sa;
    const ty = ca;

    const r0 = 0.006;
    const rMid = sp.rFlare * 0.62;
    const r1 = sp.rFlare;
    const zMid = crownZ + sp.zLen * 0.48;
    const z1 = crownZ + sp.zLen;

    pushQuad(
      [ca * r0 - tx * sp.baseW, sa * r0 - ty * sp.baseW, crownZ],
      [ca * r0 + tx * sp.baseW, sa * r0 + ty * sp.baseW, crownZ],
      [ca * rMid + tx * sp.midW, sa * rMid + ty * sp.midW, zMid],
      [ca * rMid - tx * sp.midW, sa * rMid - ty * sp.midW, zMid],
      0.0,
      0.0, 0.0, 1.0, 0.48,
    );
    pushQuad(
      [ca * rMid - tx * sp.midW, sa * rMid - ty * sp.midW, zMid],
      [ca * rMid + tx * sp.midW, sa * rMid + ty * sp.midW, zMid],
      [ca * r1 + tx * sp.tipW, sa * r1 + ty * sp.tipW, z1],
      [ca * r1 - tx * sp.tipW, sa * r1 - ty * sp.tipW, z1],
      0.0,
      0.0, 0.48, 1.0, 1.0,
    );
  }

  // 2. Sleek asymmetric forward directional suppressed gas-jet lance (length 0.24–0.32m, radial width 0.036–0.052m)
  const fins: Array<{ ang: number; len: number; rootW: number; midW: number; tipW: number; zStart: number }> = [
    { ang: 0.12, len: 0.315, rootW: 0.011, midW: 0.025, tipW: 0.0040, zStart: 0.014 },
    { ang: 0.90, len: 0.285, rootW: 0.010, midW: 0.022, tipW: 0.0035, zStart: 0.016 },
    { ang: 1.72, len: 0.262, rootW: 0.010, midW: 0.020, tipW: 0.0032, zStart: 0.018 },
    { ang: 2.52, len: 0.242, rootW: 0.009, midW: 0.018, tipW: 0.0030, zStart: 0.019 },
  ];

  for (const fin of fins) {
    const ca = Math.cos(fin.ang);
    const sa = Math.sin(fin.ang);
    const z0 = fin.zStart;
    const zMid = fin.zStart + fin.len * 0.28;
    const z1 = fin.zStart + fin.len;
    pushQuad(
      [-fin.rootW * ca, -fin.rootW * sa, z0],
      [fin.rootW * ca, fin.rootW * sa, z0],
      [fin.midW * ca, fin.midW * sa, zMid],
      [-fin.midW * ca, -fin.midW * sa, zMid],
      1.0,
      0.0, 0.0, 1.0, 0.28,
    );
    pushQuad(
      [-fin.midW * ca, -fin.midW * sa, zMid],
      [fin.midW * ca, fin.midW * sa, zMid],
      [fin.tipW * ca, fin.tipW * sa, z1],
      [-fin.tipW * ca, -fin.tipW * sa, z1],
      1.0,
      0.0, 0.28, 1.0, 1.0,
    );
  }

  // Sleek 8-sided fluted forward supersonic gas-jet sheath (radial diameter 0.034–0.046m, length 0.29m)
  const segs = 8;
  const coneZ0 = 0.014;
  const coneZMid = 0.088;
  const coneZTip = 0.292;
  for (let i = 0; i < segs; i += 1) {
    const a0 = (i / segs) * Math.PI * 2;
    const a1 = ((i + 1) / segs) * Math.PI * 2;
    const r0 = i % 2 === 0 ? 0.023 : 0.016;
    const r1 = (i + 1) % 2 === 0 ? 0.023 : 0.016;
    const u0 = i / segs;
    const u1 = (i + 1) / segs;

    const base = positions.length / 3;
    positions.push(
      Math.cos(a0) * 0.009, Math.sin(a0) * 0.009, coneZ0,
      Math.cos(a1) * 0.009, Math.sin(a1) * 0.009, coneZ0,
      Math.cos(a0) * r0, Math.sin(a0) * r0, coneZMid,
      Math.cos(a1) * r1, Math.sin(a1) * r1, coneZMid,
      Math.cos(a0) * 0.0035, Math.sin(a0) * 0.0035, coneZTip,
      Math.cos(a1) * 0.0035, Math.sin(a1) * 0.0035, coneZTip,
    );
    uvs.push(u0, 0.0, u1, 0.0, u0, 0.28, u1, 0.28, u0, 1.0, u1, 1.0);
    partTypes.push(1.0, 1.0, 1.0, 1.0, 1.0, 1.0);
    indices.push(
      base, base + 1, base + 3,
      base, base + 3, base + 2,
      base + 2, base + 3, base + 5,
      base + 2, base + 5, base + 4,
    );
  }

  // 3. Tight incandescent bore-exit knot (radius 0.028m, blinding white-gold -> amber right at suppressor exit)
  const coreR = 0.028;
  pushQuad(
    [-coreR, -coreR, 0.018],
    [coreR, -coreR, 0.018],
    [coreR, coreR, 0.018],
    [-coreR, coreR, 0.018],
    2.0,
    0.0, 0.0, 1.0, 1.0,
  );
  // Secondary tighter forward knot layer for crisp 3D depth down the bore
  const coreR2 = 0.020;
  pushQuad(
    [-coreR2, -coreR2, 0.038],
    [coreR2, -coreR2, 0.038],
    [coreR2, coreR2, 0.038],
    [-coreR2, coreR2, 0.038],
    2.0,
    0.0, 0.0, 1.0, 1.0,
  );

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geom.setAttribute('aPartType', new THREE.Float32BufferAttribute(partTypes, 1));
  geom.setIndex(indices);
  geom.computeVertexNormals();
  return geom;
}

/**
 * Unmistakable 3-plane crossed supersonic tracer streak along -Z (headRadius = 0.015m at z=0, tailRadius = 0.005m at z=-1).
 * 3 evenly spaced 60-degree fins guarantee uniform razor-sharp visibility from every viewing angle!
 */
function buildTracerGeometry(): THREE.BufferGeometry {
  const hr = 0.015;
  const tr = 0.005;
  const c60 = 0.5;
  const s60 = 0.8660254;
  const positions = new Float32Array([
    // Plane 1 (0 deg: horizontal X-Z)
    -hr, 0, 0.0,
    hr, 0, 0.0,
    tr, 0, -1.0,
    -tr, 0, -1.0,
    // Plane 2 (60 deg)
    -hr * c60, -hr * s60, 0.0,
    hr * c60, hr * s60, 0.0,
    tr * c60, tr * s60, -1.0,
    -tr * c60, -tr * s60, -1.0,
    // Plane 3 (120 deg)
    hr * c60, -hr * s60, 0.0,
    -hr * c60, hr * s60, 0.0,
    -tr * c60, tr * s60, -1.0,
    tr * c60, -tr * s60, -1.0,
  ]);
  const uvs = new Float32Array([
    1.0, 0.0, 1.0, 1.0, 0.0, 1.0, 0.0, 0.0,
    1.0, 0.0, 1.0, 1.0, 0.0, 1.0, 0.0, 0.0,
    1.0, 0.0, 1.0, 1.0, 0.0, 1.0, 0.0, 0.0,
  ]);
  const indices = [
    0, 1, 2, 0, 2, 3,
    4, 5, 6, 4, 6, 7,
    8, 9, 10, 8, 10, 11,
  ];
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geom.setIndex(indices);
  return geom;
}

/**
 * Low cupped dusty ground shock-skirt hugging Y = 0.08..0.60 (seamless polar U, radial V).
 */
function buildDustSkirtGeometry(
  innerR: number,
  outerR: number,
  segments = 44,
  skirtHeight = 0.48,
): THREE.BufferGeometry {
  const rings = 3;
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  for (let r = 0; r <= rings; r += 1) {
    const v = r / rings;
    const rad = innerR + (outerR - innerR) * v;
    // Arches softly upward across kicked-up dust crest then settles down at leading tip
    const crest = Math.sin(v * Math.PI) * skirtHeight;
    const y = 0.06 + crest;
    for (let s = 0; s <= segments; s += 1) {
      const u = s / segments;
      const theta = u * Math.PI * 2;
      positions.push(Math.cos(theta) * rad, y, Math.sin(theta) * rad);
      uvs.push(u, v);
    }
  }

  const stride = segments + 1;
  for (let r = 0; r < rings; r += 1) {
    for (let s = 0; s < segments; s += 1) {
      const a = r * stride + s;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geom.setIndex(indices);
  geom.computeVertexNormals();
  return geom;
}

/**
 * Decal quad with UV remapped cleanly to a horizontal sub-tile of decalAtlas.
 */
function buildAtlasDecalQuad(uMin: number, uMax: number): THREE.BufferGeometry {
  const geom = new THREE.PlaneGeometry(1, 1);
  const uvAttr = geom.getAttribute('uv') as THREE.BufferAttribute;
  for (let i = 0; i < uvAttr.count; i += 1) {
    const u = uvAttr.getX(i);
    uvAttr.setX(i, uMin + u * (uMax - uMin));
  }
  uvAttr.needsUpdate = true;
  return geom;
}

/**
 * Realistic 5.56x45mm NATO bottleneck brass cartridge (radius 0.0044–0.0049m, length 0.042m).
 * ~78% visual shrink vs oversized Round 4 cylinder so casings read as crisp tiny spinning rifle brass.
 */
function buildBrassCasingGeometry(): THREE.BufferGeometry {
  const profile = [
    new THREE.Vector2(0.0001, -0.021),
    new THREE.Vector2(0.0049, -0.021), // extractor rim (radius 0.0049m)
    new THREE.Vector2(0.0049, -0.019),
    new THREE.Vector2(0.0042, -0.018), // extractor groove
    new THREE.Vector2(0.0048, -0.0165), // case base
    new THREE.Vector2(0.0044, 0.0085), // tapered case body (0.0048 -> 0.0044m)
    new THREE.Vector2(0.0031, 0.0138), // bottleneck shoulder
    new THREE.Vector2(0.0030, 0.021),  // 5.56mm neck mouth (total length = 0.042m)
    new THREE.Vector2(0.0024, 0.021),
    new THREE.Vector2(0.0024, 0.019),
    new THREE.Vector2(0.0001, 0.019),
  ];
  const geom = new THREE.LatheGeometry(profile, 8);
  geom.rotateX(Math.PI * 0.5);
  geom.computeVertexNormals();
  return geom;
}

/**
 * Modest irregular angular gravel / dirt / concrete debris chunk (base ~0.06m diameter, zero oversized boulders).
 */
function buildFacetedDebrisGeometry(rng: () => number): THREE.BufferGeometry {
  const base = new THREE.DodecahedronGeometry(0.032, 0).toNonIndexed();
  const pos = base.getAttribute('position') as THREE.BufferAttribute;
  const offsetMap = new Map<string, [number, number, number]>();
  for (let i = 0; i < pos.count; i += 1) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const key = `${Math.round(x * 1000)},${Math.round(y * 1000)},${Math.round(z * 1000)}`;
    let scale = offsetMap.get(key);
    if (!scale) {
      scale = [0.6 + rng() * 0.75, 0.45 + rng() * 0.62, 0.6 + rng() * 0.75];
      offsetMap.set(key, scale);
    }
    pos.setXYZ(i, x * scale[0], y * scale[1], z * scale[2]);
  }
  base.computeVertexNormals();
  return base;
}

/**
 * Elongated flat-shaded jagged wood splinter geometry.
 */
function buildWoodSplinterGeometry(): THREE.BufferGeometry {
  const base = new THREE.BoxGeometry(0.022, 0.012, 0.19).toNonIndexed();
  const pos = base.getAttribute('position') as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i += 1) {
    const z = pos.getZ(i);
    const taper = z > 0 ? 0.35 : 1.0;
    pos.setX(i, pos.getX(i) * taper + (z > 0 ? 0.004 : 0));
    pos.setY(i, pos.getY(i) * (z > 0 ? 0.45 : 1.0));
  }
  base.computeVertexNormals();
  return base;
}

/**
 * Merged volumetric diagonal storm-break light shafts across the compound courtyard.
 */
function buildLightShaftsGeometry(): THREE.BufferGeometry {
  const shafts: Array<{
    x: number;
    y: number;
    z: number;
    w: number;
    h: number;
    rotY: number;
    tiltZ: number;
    phase: number;
  }> = [
    { x: -11.5, y: 8.6, z: -6.5, w: 7.2, h: 19.5, rotY: 0.42, tiltZ: -0.44, phase: 0.1 },
    { x: -2.0, y: 9.2, z: -12.0, w: 8.4, h: 20.5, rotY: -0.28, tiltZ: -0.42, phase: 1.7 },
    { x: 9.5, y: 8.8, z: -4.0, w: 6.8, h: 19.0, rotY: 0.55, tiltZ: -0.45, phase: 3.1 },
    { x: 1.5, y: 8.4, z: 6.5, w: 7.6, h: 18.5, rotY: -0.52, tiltZ: -0.41, phase: 4.4 },
    { x: -7.5, y: 8.8, z: 10.5, w: 6.4, h: 18.0, rotY: 0.18, tiltZ: -0.43, phase: 5.5 },
  ];

  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const phases: number[] = [];
  const indices: number[] = [];

  const euler = new THREE.Euler();
  const quat = new THREE.Quaternion();
  const v = new THREE.Vector3();
  const n = new THREE.Vector3();

  for (const s of shafts) {
    for (let c = 0; c < 2; c += 1) {
      const baseIndex = positions.length / 3;
      euler.set(0, s.rotY + c * (Math.PI * 0.45), s.tiltZ, 'YXZ');
      quat.setFromEuler(euler);

      const hw = s.w * 0.5;
      const hh = s.h * 0.5;
      const corners: Array<[number, number, number, number]> = [
        [-hw, -hh, 0, 0],
        [hw, -hh, 1, 0],
        [hw, hh, 1, 1],
        [-hw, hh, 0, 1],
      ];

      n.set(0, 0, 1).applyQuaternion(quat).normalize();

      for (const [cx, cy, cu, cv] of corners) {
        v.set(cx, cy, 0).applyQuaternion(quat);
        positions.push(v.x + s.x, v.y + s.y, v.z + s.z);
        normals.push(n.x, n.y, n.z);
        uvs.push(cu, cv);
        phases.push(s.phase + c * 1.1);
      }

      indices.push(
        baseIndex,
        baseIndex + 1,
        baseIndex + 2,
        baseIndex,
        baseIndex + 2,
        baseIndex + 3,
      );
    }
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geom.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geom.setAttribute('aBeamPhase', new THREE.Float32BufferAttribute(phases, 1));
  geom.setIndex(indices);
  return geom;
}

// ---------------------------------------------------------------------------
// Pool Data Structures
// ---------------------------------------------------------------------------

interface SmokeParticle {
  active: boolean;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  drag: number;
  buoyancy: number;
  windFactor: number;
  age: number;
  life: number;
  startSize: number;
  endSize: number;
  rot: number;
  rotSpeed: number;
  r: number;
  g: number;
  b: number;
  opacity: number;
  hotGlow: number;
  hotGlowCutoff: number;
  softness: number;
}

interface FirePlumeParticle {
  active: boolean;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  drag: number;
  buoyancy: number;
  age: number;
  delay: number;
  life: number;
  startSize: number;
  endSize: number;
  rot: number;
  rotSpeed: number;
  heat: number;
  seed: number;
  aspectX: number;
  aspectY: number;
  coreBias: number;
  opacity: number;
}

interface SparkParticle {
  active: boolean;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  gravity: number;
  drag: number;
  bounce: number;
  age: number;
  life: number;
  width: number;
  baseLength: number;
  stretch: number;
  r: number;
  g: number;
  b: number;
  rEnd: number;
  gEnd: number;
  bEnd: number;
  alpha: number;
  expDecay: number;
}

interface MuzzleFlashSlot {
  active: boolean;
  age: number;
  life: number;
  mesh: THREE.Mesh;
  material: THREE.ShaderMaterial;
  baseScale: number;
}

interface TracerSlot {
  active: boolean;
  start: THREE.Vector3;
  end: THREE.Vector3;
  dir: THREE.Vector3;
  totalDist: number;
  traveled: number;
  speed: number;
  streakLength: number;
  width: number;
  r: number;
  g: number;
  b: number;
  isPlayer: boolean;
  spawnStamp: number;
}

interface ShellCasingSlot {
  active: boolean;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  rot: THREE.Euler;
  angVel: THREE.Vector3;
  age: number;
  life: number;
  bounces: number;
}

interface DebrisSlot {
  active: boolean;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  rot: THREE.Euler;
  angVel: THREE.Vector3;
  scale: number;
  age: number;
  life: number;
  gravity: number;
  bounces: number;
  r: number;
  g: number;
  b: number;
}

interface ExplosionRig {
  active: boolean;
  origin: THREE.Vector3;
  radius: number;
  intensity: number;
  age: number;
  duration: number;
  seed: number;
  smokeSpawned: number;
  smokeTarget: number;
  smokeTimer: number;
  wispSpawned: number;
  wispTarget: number;
  wispTimer: number;
  dustSkirt: THREE.Mesh;
  dustSkirtMat: THREE.ShaderMaterial;
}

// ---------------------------------------------------------------------------
// Pool Sizes & Constants
// ---------------------------------------------------------------------------

const MAX_SMOKE = 440;
const MAX_FIRE_SPRITES = 160;
const MAX_SPARKS = 480;
const MAX_FLASHES = 6;
const MAX_TRACERS = 28;
const MAX_CASINGS = 56;
const MAX_DEBRIS = 180;
const MAX_SPLINTERS = 72;
const MAX_BULLET_HOLES = 80;
const MAX_SCORCHES = 16;
const MAX_EXPLOSIONS = 4;
const DUST_MOTE_COUNT = 350;

const JLTV_HOOD_POS = new THREE.Vector3(-8.3, 1.45, 3.3);
const DEFAULT_LZ_POS = new THREE.Vector3(0, 0.05, -2.5);
const WORLD_X = new THREE.Vector3(1, 0, 0);
const WORLD_UP = new THREE.Vector3(0, 1, 0);
const LOCAL_Z = new THREE.Vector3(0, 0, 1);

// ---------------------------------------------------------------------------
// CombatVfxSystem
// ---------------------------------------------------------------------------

export class CombatVfxSystem {
  private readonly scene: THREE.Scene;
  private readonly rng: () => number;
  private readonly root = new THREE.Group();
  private readonly unsubscribers: Array<() => void> = [];

  // Shared startup-baked textures (strictly 4 textures total!)
  private readonly noiseAtlas: THREE.DataTexture;
  private readonly flowmapTex: THREE.DataTexture;
  private readonly smokePuffTex: THREE.DataTexture;
  private readonly decalAtlas: THREE.DataTexture;

  // Shared geometries & materials for clean disposal
  private readonly disposables: Array<{ dispose: () => void }> = [];

  // 1. Unified GPU-billboarded volumetric smoke & charcoal soot puff system
  private readonly smokePool: SmokeParticle[] = [];
  private readonly smokeMesh: THREE.Mesh;
  private readonly smokeCenterSizeAttr: THREE.InstancedBufferAttribute;
  private readonly smokeColorAlphaAttr: THREE.InstancedBufferAttribute;
  private readonly smokeParamsAttr: THREE.InstancedBufferAttribute;
  private readonly smokeMaterial: THREE.ShaderMaterial;
  private smokeCursor = 0;

  // 2. Unified GPU velocity-stretched sparks / embers / impact glints system
  private readonly sparkPool: SparkParticle[] = [];
  private readonly sparkMesh: THREE.Mesh;
  private readonly sparkOriginAttr: THREE.InstancedBufferAttribute;
  private readonly sparkVelAttr: THREE.InstancedBufferAttribute;
  private readonly sparkColorAttr: THREE.InstancedBufferAttribute;
  private readonly sparkDimsAttr: THREE.InstancedBufferAttribute;
  private readonly sparkMaterial: THREE.ShaderMaterial;
  private sparkCursor = 0;

  // 3. Crisp suppressed gas-port muzzle flashes
  private readonly flashPool: MuzzleFlashSlot[] = [];
  private flashCursor = 1; // Slot 0 reserved for player muzzle

  // 4. Razor-thin supersonic tracer streaks (InstancedMesh, 1 draw call)
  private readonly tracerPool: TracerSlot[] = [];
  private readonly tracerMesh: THREE.InstancedMesh;
  private readonly tracerColorAttr: THREE.InstancedBufferAttribute;
  private readonly tracerMaterial: THREE.ShaderMaterial;
  private tracerCursor = 0;
  private lastPlayerTracerIdx = -1;
  private vfxClock = 0;

  // 5. Tumbling metallic brass shell casings (InstancedMesh)
  private readonly casingPool: ShellCasingSlot[] = [];
  private readonly casingMesh: THREE.InstancedMesh;
  private casingCursor = 0;

  // 6. Modest angular gravel / dirt / concrete debris & wood splinters (2 InstancedMeshes)
  private readonly debrisPool: DebrisSlot[] = [];
  private readonly debrisMesh: THREE.InstancedMesh;
  private debrisCursor = 0;

  private readonly splinterPool: DebrisSlot[] = [];
  private readonly splinterMesh: THREE.InstancedMesh;
  private splinterCursor = 0;

  // 7. Persistent ring-buffer world decals (bullet holes + blast crater scorches)
  private readonly bulletHoleMesh: THREE.InstancedMesh;
  private bulletHoleCursor = 0;
  private readonly scorchMesh: THREE.InstancedMesh;
  private scorchCursor = 0;

  // 8. 5-Beat Volumetric Military Explosions (Instanced curl-eroded volumetric fire-core + ground dust skirt)
  private readonly explosionPool: ExplosionRig[] = [];
  private explosionCursor = 0;
  private readonly firePool: FirePlumeParticle[] = [];
  private readonly firePlumeMesh: THREE.Mesh;
  private readonly fireCenterSizeAttr: THREE.InstancedBufferAttribute;
  private readonly fireParamsAttr: THREE.InstancedBufferAttribute;
  private readonly fireShapeAttr: THREE.InstancedBufferAttribute;
  private readonly firePlumeMaterial: THREE.ShaderMaterial;
  private fireCursor = 0;

  // 9. Pooled dynamic VFX PointLights (max 3, all 0 at rest)
  private readonly muzzleLight: THREE.PointLight;
  private muzzleLightTimer = 0;
  private muzzleLightPeak = 0;

  private readonly explosionLight: THREE.PointLight;
  private explosionLightAge = 99;
  private explosionLightDuration = 0.88;
  private explosionLightPeak = 0;

  private readonly flareLight: THREE.PointLight;

  // 10. Atmospheric world VFX
  private readonly lightShaftsMat: THREE.ShaderMaterial;
  private readonly dustMat: THREE.ShaderMaterial;
  private dieselTimer = 0;

  // 11. Phase 3 Red Extraction LZ Smoke Flare
  private lzFlareActive = false;
  private readonly lzFlarePos = DEFAULT_LZ_POS.clone();
  private readonly lzFlareCoreMesh: THREE.Mesh;
  private readonly lzFlareCoreMat: THREE.ShaderMaterial;
  private lzSmokeTimer = 0;
  private lzSparkTimer = 0;

  // Zero-allocation scratch math objects
  private readonly tmpVecA = new THREE.Vector3();
  private readonly tmpVecB = new THREE.Vector3();
  private readonly tmpVecC = new THREE.Vector3();
  private readonly tmpVecD = new THREE.Vector3();
  private readonly tmpVecE = new THREE.Vector3();
  private readonly tmpVecF = new THREE.Vector3();
  private readonly tmpQuatA = new THREE.Quaternion();
  private readonly tmpQuatB = new THREE.Quaternion();
  private readonly tmpMat = new THREE.Matrix4();
  private readonly tmpScale = new THREE.Vector3();
  private readonly tmpColor = new THREE.Color();
  private readonly zeroMat = new THREE.Matrix4().makeScale(0, 0, 0);

  constructor(scene: THREE.Scene, events: EventBus, rng: () => number) {
    this.scene = scene;
    this.rng = rng;
    this.root.name = 'iron-veil-vfx-root';
    this.scene.add(this.root);

    // Bake 4 compact procedural textures once at startup (strict <= 4 DataTexture budget)
    this.noiseAtlas = bakeNoiseAtlas(256);
    this.flowmapTex = bakeFlowmapTexture(192);
    this.smokePuffTex = bakeSmokePuffTexture(256);
    this.decalAtlas = bakeDecalAtlas();
    this.disposables.push(this.noiseAtlas, this.flowmapTex, this.smokePuffTex, this.decalAtlas);

    // --- 1. Unified Curl-Advected Volumetric Smoke & Oily-Black Charcoal Soot System ---
    const smokeQuad = new THREE.PlaneGeometry(1, 1);
    const smokeGeom = new THREE.InstancedBufferGeometry();
    smokeGeom.index = smokeQuad.index;
    smokeGeom.setAttribute('position', smokeQuad.getAttribute('position'));
    smokeGeom.setAttribute('uv', smokeQuad.getAttribute('uv'));
    smokeQuad.dispose();

    this.smokeCenterSizeAttr = new THREE.InstancedBufferAttribute(new Float32Array(MAX_SMOKE * 4), 4);
    this.smokeColorAlphaAttr = new THREE.InstancedBufferAttribute(new Float32Array(MAX_SMOKE * 4), 4);
    this.smokeParamsAttr = new THREE.InstancedBufferAttribute(new Float32Array(MAX_SMOKE * 4), 4);
    this.smokeCenterSizeAttr.setUsage(THREE.DynamicDrawUsage);
    this.smokeColorAlphaAttr.setUsage(THREE.DynamicDrawUsage);
    this.smokeParamsAttr.setUsage(THREE.DynamicDrawUsage);
    smokeGeom.setAttribute('aCenterSize', this.smokeCenterSizeAttr);
    smokeGeom.setAttribute('aColorAlpha', this.smokeColorAlphaAttr);
    smokeGeom.setAttribute('aParams', this.smokeParamsAttr);
    smokeGeom.instanceCount = MAX_SMOKE;

    this.smokeMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uSmokeTex: { value: this.smokePuffTex },
        uNoiseTex: { value: this.noiseAtlas },
        uFlowTex: { value: this.flowmapTex },
        uTime: { value: 0 },
      },
      vertexShader: /* glsl */ `
        attribute vec4 aCenterSize;
        attribute vec4 aColorAlpha;
        attribute vec4 aParams;

        varying vec2 vUv;
        varying vec2 vScreenLocal;
        varying vec4 vColorAlpha;
        varying vec4 vParams;

        void main() {
          vUv = uv;
          vColorAlpha = aColorAlpha;
          vParams = aParams;

          float size = aCenterSize.w;
          if (size <= 0.0001 || aColorAlpha.a <= 0.001) {
            vScreenLocal = vec2(0.0);
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            return;
          }

          float rot = aParams.x;
          float c = cos(rot);
          float s = sin(rot);
          // Slight vertical curl elongation for high-softness wispy cordite gunsmoke
          float wispStretch = mix(1.0, 1.38, smoothstep(0.84, 0.96, aParams.w));
          vec2 localPos = vec2(position.x, position.y * wispStretch);
          vec2 unitRot = vec2(
            localPos.x * c - localPos.y * s,
            localPos.x * s + localPos.y * c
          );
          // Unrotated view-aligned local coordinate [-0.5..+0.5]: +Y always sky-up, -Y always ground/blast-down
          vScreenLocal = unitRot;

          vec4 mvCenter = modelViewMatrix * vec4(aCenterSize.xyz, 1.0);
          mvCenter.xy += unitRot * size;
          gl_Position = projectionMatrix * mvCenter;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D uSmokeTex;
        uniform sampler2D uNoiseTex;
        uniform sampler2D uFlowTex;
        uniform float uTime;

        varying vec2 vUv;
        varying vec2 vScreenLocal;
        varying vec4 vColorAlpha;
        varying vec4 vParams;

        void main() {
          float progress = clamp(vParams.y, 0.0, 1.0);
          float hotGlow = clamp(vParams.z, 0.0, 1.5);
          float softness = clamp(vParams.w, 0.05, 1.0);
          float seed = vParams.x;

          // Domain-warped curl-flowmap + smooth 2-octave scrolled FBM -> silky turbulent billows, ZERO cutout edges!
          vec2 curl = (texture2D(uFlowTex, vUv * 1.35 + vec2(seed * 0.13, -progress * 0.36)).rg * 2.0 - 1.0);
          vec2 oct1Uv = vUv * 1.45 + vec2(seed * 0.17, -progress * 0.28 - uTime * 0.045);
          vec2 oct2Uv = vUv * 2.65 + vec2(-seed * 0.23, -progress * 0.48 - uTime * 0.08);
          float n1 = texture2D(uNoiseTex, oct1Uv + curl * 0.09).r;
          float n2 = texture2D(uNoiseTex, oct2Uv + curl * 0.12).r;
          float nWisp = texture2D(uNoiseTex, oct2Uv + curl * 0.14).g;

          vec2 warpedUv = clamp(
            vUv + curl * (0.075 + progress * 0.065) + (vec2(n1, n2) - 0.5) * 0.10,
            vec2(0.01),
            vec2(0.99)
          );
          vec4 puff = texture2D(uSmokeTex, warpedUv);

          float fbmMix = n1 * 0.68 + n2 * 0.32;
          // Wispy filament mode for backlit cordite gunsmoke curls (softness > 0.88)
          float wispMode = smoothstep(0.87, 0.97, softness);
          float dissolve = mix(0.06, 0.12, wispMode) + smoothstep(0.36, 1.0, progress) * 0.58;
          float shape = puff.a * mix(0.76, 1.24, fbmMix) * mix(1.0, 0.68 + 0.58 * nWisp, wispMode);

          // Wide silky atmospheric feathering (NaN-safe: edgeHi strictly >= dissolve + 0.24!)
          float edgeSpan = mix(0.28 + softness * 0.56, 0.58, wispMode);
          float edgeHi = dissolve + max(0.24, edgeSpan);
          float rawMask = smoothstep(dissolve, edgeHi, shape);
          float mask = pow(max(0.0001, rawMask), mix(1.36, 1.12, wispMode));

          float fadeIn = smoothstep(0.0, 0.04, progress);
          float fadeOut = 1.0 - smoothstep(0.55, 1.0, progress);
          float alpha = clamp(mask * fadeIn * fadeOut * vColorAlpha.a, 0.0, 0.88);
          if (alpha < 0.004) discard;

          // True 3D volumetric overcast sky top-left hemisphere lighting + soft dark self-shadowed underside
          float hemiGrad = clamp(0.50 + vScreenLocal.y * 0.72 - vScreenLocal.x * 0.34, 0.0, 1.0);
          float lit = clamp(hemiGrad * 0.56 + puff.r * 0.44 + (n1 - 0.5) * 0.16, 0.0, 1.0);
          // Translucent sunlit cloud edge wrap for atmospheric realism
          float edgeRim = (1.0 - smoothstep(0.14, 0.78, rawMask)) * hemiGrad * 0.26;
          float litBlend = clamp(smoothstep(0.12, 0.88, lit) + edgeRim, 0.0, 1.0);

          // Preserve deep saturation on crimson LZ flare smoke & blood mist while giving charcoal smoke full overcast top-lighting
          float maxCh = max(vColorAlpha.r, max(vColorAlpha.g, vColorAlpha.b));
          float minCh = min(vColorAlpha.r, min(vColorAlpha.g, vColorAlpha.b));
          float chromaSat = (maxCh - minCh) / max(0.02, maxCh);
          float skyLiftWeight = mix(1.0, 0.18, smoothstep(0.35, 0.85, chromaSat));

          vec3 darkShadow = vColorAlpha.rgb * 0.34 + vec3(0.006, 0.006, 0.007) * skyLiftWeight;
          vec3 topHighlight = vColorAlpha.rgb * 1.85 + vec3(0.055, 0.058, 0.064) * skyLiftWeight;
          vec3 col = mix(darkShadow, topHighlight, litBlend);

          // Rich warm molten-orange underside scatter glowing through lower 40% of churning dark oil-soot billows
          if (hotGlow > 0.005) {
            float underSide = 1.0 - smoothstep(-0.48, 0.28, vScreenLocal.y);
            float billowFissure = smoothstep(0.16, 0.78, puff.g * 0.62 + n1 * 0.38);
            vec3 deepCrimson = vec3(0.95, 0.14, 0.015);
            vec3 moltenOrange = vec3(1.45, 0.42, 0.06);
            vec3 fireBounce = mix(
              deepCrimson,
              moltenOrange,
              smoothstep(0.18, 0.80, underSide * (0.45 + 0.55 * billowFissure))
            );
            float fireMask = underSide * (0.50 + 0.68 * billowFissure);
            col += fireBounce * hotGlow * fireMask;
          }

          col = clamp(max(col, vec3(0.0)), vec3(0.0), vec3(2.8));
          gl_FragColor = vec4(col, alpha);
        }
      `,
      transparent: true,
      depthWrite: false,
      blending: THREE.NormalBlending,
    });

    this.smokeMesh = new THREE.Mesh(smokeGeom, this.smokeMaterial);
    this.smokeMesh.frustumCulled = false;
    this.smokeMesh.renderOrder = 14;
    this.root.add(this.smokeMesh);
    this.disposables.push(smokeGeom, this.smokeMaterial);

    for (let i = 0; i < MAX_SMOKE; i += 1) {
      this.smokePool.push({
        active: false,
        pos: new THREE.Vector3(),
        vel: new THREE.Vector3(),
        drag: 1.5,
        buoyancy: 0.5,
        windFactor: 1.0,
        age: 0,
        life: 1,
        startSize: 0.4,
        endSize: 1.5,
        rot: 0,
        rotSpeed: 0,
        r: 0.02,
        g: 0.022,
        b: 0.025,
        opacity: 0,
        hotGlow: 0,
        hotGlowCutoff: 0.36,
        softness: 0.5,
      });
    }

    // --- 2. Unified Velocity-Stretched Sparks, Ember Streaks & Blast Flash System ---
    const sparkQuad = new THREE.PlaneGeometry(1, 1);
    const sparkGeom = new THREE.InstancedBufferGeometry();
    sparkGeom.index = sparkQuad.index;
    sparkGeom.setAttribute('position', sparkQuad.getAttribute('position'));
    sparkGeom.setAttribute('uv', sparkQuad.getAttribute('uv'));
    sparkQuad.dispose();

    this.sparkOriginAttr = new THREE.InstancedBufferAttribute(new Float32Array(MAX_SPARKS * 3), 3);
    this.sparkVelAttr = new THREE.InstancedBufferAttribute(new Float32Array(MAX_SPARKS * 3), 3);
    this.sparkColorAttr = new THREE.InstancedBufferAttribute(new Float32Array(MAX_SPARKS * 4), 4);
    this.sparkDimsAttr = new THREE.InstancedBufferAttribute(new Float32Array(MAX_SPARKS * 3), 3);
    this.sparkOriginAttr.setUsage(THREE.DynamicDrawUsage);
    this.sparkVelAttr.setUsage(THREE.DynamicDrawUsage);
    this.sparkColorAttr.setUsage(THREE.DynamicDrawUsage);
    this.sparkDimsAttr.setUsage(THREE.DynamicDrawUsage);
    sparkGeom.setAttribute('aOrigin', this.sparkOriginAttr);
    sparkGeom.setAttribute('aVelocity', this.sparkVelAttr);
    sparkGeom.setAttribute('aColorHdr', this.sparkColorAttr);
    sparkGeom.setAttribute('aDims', this.sparkDimsAttr);
    sparkGeom.instanceCount = MAX_SPARKS;

    this.sparkMaterial = new THREE.ShaderMaterial({
      vertexShader: /* glsl */ `
        attribute vec3 aOrigin;
        attribute vec3 aVelocity;
        attribute vec4 aColorHdr;
        attribute vec3 aDims;

        varying vec2 vUv;
        varying vec4 vColorHdr;
        varying float vStretched;

        void main() {
          vUv = uv;
          vColorHdr = aColorHdr;

          float width = aDims.x;
          float baseLen = aDims.y;
          float stretchFactor = aDims.z;

          if (width <= 0.0001 || aColorHdr.a <= 0.001) {
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            vStretched = 0.0;
            return;
          }

          vec4 mvCenter = modelViewMatrix * vec4(aOrigin, 1.0);
          vec3 viewVel = (modelViewMatrix * vec4(aVelocity, 0.0)).xyz;
          float velLen2D = length(viewVel.xy);

          vec2 axisLong = vec2(0.0, 1.0);
          float finalLen = baseLen;
          if (velLen2D > 0.05 && stretchFactor > 0.001) {
            axisLong = viewVel.xy / max(velLen2D, 0.0001);
            finalLen = min(2.2, baseLen + velLen2D * stretchFactor);
            vStretched = 1.0;
          } else {
            vStretched = 0.0;
          }
          vec2 axisWide = vec2(-axisLong.y, axisLong.x);

          vec2 offset = axisWide * (position.x * width) + axisLong * (position.y * finalLen);
          mvCenter.xy += offset;
          gl_Position = projectionMatrix * mvCenter;
        }
      `,
      fragmentShader: /* glsl */ `
        varying vec2 vUv;
        varying vec4 vColorHdr;
        varying float vStretched;

        void main() {
          vec2 p = vUv * 2.0 - 1.0;

          float intensity = 0.0;
          if (vStretched > 0.5) {
            float across = abs(p.x);
            float along = p.y;
            float taper = mix(0.16, 1.0, smoothstep(-1.0, 0.72, along));
            float coreAcross = exp(-((across / max(0.04, taper)) * (across / max(0.04, taper))) * 7.2);
            float lengthEnv = smoothstep(-1.0, -0.18, along) * (1.0 - smoothstep(0.66, 1.0, along));
            float headHot = exp(-dot(vec2(p.x * 1.8, (along - 0.58) * 2.6), vec2(p.x * 1.8, (along - 0.58) * 2.6)) * 6.2);
            intensity = coreAcross * lengthEnv + headHot * 0.68;
          } else {
            float r = length(p);
            float core = exp(-r * r * 14.0);
            float spikeX = exp(-abs(p.y) * 18.0) * max(0.0, 1.0 - abs(p.x));
            float spikeY = exp(-abs(p.x) * 18.0) * max(0.0, 1.0 - abs(p.y));
            float halo = exp(-r * r * 4.8) * 0.42 * max(0.0, 1.0 - r);
            float edgeFade = clamp((1.0 - r) * 4.2, 0.0, 1.0);
            intensity = (core * 1.25 + max(spikeX, spikeY) * 0.62 + halo) * edgeFade;
          }

          float alpha = clamp(intensity * vColorHdr.a, 0.0, 1.0);
          if (alpha < 0.004) discard;

          vec3 col = vColorHdr.rgb * (0.78 + intensity * 0.46);
          col = clamp(max(col, vec3(0.0)), vec3(0.0), vec3(6.5));
          gl_FragColor = vec4(col, alpha);
        }
      `,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });

    this.sparkMesh = new THREE.Mesh(sparkGeom, this.sparkMaterial);
    this.sparkMesh.frustumCulled = false;
    this.sparkMesh.renderOrder = 18;
    this.root.add(this.sparkMesh);
    this.disposables.push(sparkGeom, this.sparkMaterial);

    for (let i = 0; i < MAX_SPARKS; i += 1) {
      this.sparkPool.push({
        active: false,
        pos: new THREE.Vector3(),
        vel: new THREE.Vector3(),
        gravity: -15,
        drag: 1.4,
        bounce: 0.45,
        age: 0,
        life: 0.4,
        width: 0.014,
        baseLength: 0.24,
        stretch: 0.025,
        r: 2.4,
        g: 1.32,
        b: 0.26,
        rEnd: 1.5,
        gEnd: 0.3,
        bEnd: 0.03,
        alpha: 0,
        expDecay: 0,
      });
    }

    // --- 3. Suppressed Tactical M4A1 Gas-Jet Lance Pool (forward gas-jet lance + crown vent needles + bore knot) ---
    const flashGeom = buildMuzzleFlashGeometry();
    this.disposables.push(flashGeom);

    for (let i = 0; i < MAX_FLASHES; i += 1) {
      const mat = new THREE.ShaderMaterial({
        uniforms: {
          uNoise: { value: this.noiseAtlas },
          uProgress: { value: 1.0 },
          uHdrPeak: { value: 4.2 },
          uSeed: { value: i * 1.37 },
        },
        vertexShader: /* glsl */ `
          attribute float aPartType;
          varying vec2 vUv;
          varying float vPartType;
          void main() {
            vUv = uv;
            vPartType = aPartType;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }
        `,
        fragmentShader: /* glsl */ `
          uniform sampler2D uNoise;
          uniform float uProgress;
          uniform float uHdrPeak;
          uniform float uSeed;

          varying vec2 vUv;
          varying float vPartType;

          void main() {
            float t = clamp(uProgress, 0.0, 1.0);
            // Blazing instant ignition peak (t = 0.0..0.28) then fast supersonic gas-jet burn-down
            float env = 1.0 - smoothstep(0.24, 1.0, t);
            if (env <= 0.004) discard;

            vec4 nA = texture2D(uNoise, vec2(vUv.x * 2.4 + uSeed, vUv.y * 1.85 - t * 2.2));
            vec4 nB = texture2D(uNoise, vec2(vUv.x * 4.2 - uSeed * 0.6, vUv.y * 3.6 - t * 1.4));
            float fbm = clamp(nA.r * 0.52 + nB.g * 0.48, 0.0, 1.0);
            float shreds = clamp(nA.g * 0.48 + nB.b * 0.52, 0.0, 1.0);

            float mask = 0.0;
            float heat = 0.0;

            if (vPartType > 1.5) {
              // Part 2: Tight incandescent bore-exit knot (0.028m white-gold -> amber, ZERO puffy yellow blob)
              vec2 p = vUv * 2.0 - 1.0;
              float r = length(p);
              float warpedR = r + (fbm - 0.5) * 0.22;
              float hotCenter = exp(-warpedR * warpedR * 8.5);
              float corona = exp(-warpedR * warpedR * 3.2) * (0.55 + 0.55 * shreds);
              float edgeClip = 1.0 - smoothstep(0.64, 1.0, r);
              mask = clamp((hotCenter * 1.45 + corona * 0.62) * edgeClip, 0.0, 1.0);
              heat = clamp(hotCenter * 1.35 + corona * 0.42, 0.0, 1.0);
            } else if (vPartType > 0.5) {
              // Part 1: Sleek, jagged asymmetric forward suppressed gas-jet lance with shredded FBM flame tongues
              float across = abs(vUv.x * 2.0 - 1.0);
              float widthEnv = mix(0.84, 0.16, smoothstep(0.0, 0.92, vUv.y));
              float radial = 1.0 - smoothstep(0.0, max(0.06, widthEnv), across);
              float lengthTaper = (1.0 - smoothstep(0.14, 0.98, vUv.y)) * smoothstep(0.0, 0.05, vUv.y + 0.03);
              float md = (vUv.y - 0.24) * 5.2;
              float machDiamond = exp(-(md * md)) * radial * 0.42;
              float jetField =
                radial * lengthTaper * (0.36 + 1.18 * shreds) +
                exp(-vUv.y * 6.0) * radial * 0.54 +
                machDiamond;
              float dissolve = 0.18 + smoothstep(0.20, 1.0, t) * 0.66;
              mask = smoothstep(dissolve, dissolve + 0.20, jetField);
              heat = clamp(((1.0 - vUv.y * 0.78) * (0.52 + 0.58 * shreds) + machDiamond * 0.6) * radial, 0.0, 1.0);
            } else {
              // Part 0: Razor-slim forward-swept suppressor crown gas spikes
              float across = abs(vUv.x * 2.0 - 1.0);
              float spikeWidth = mix(0.62, 0.18, smoothstep(0.0, 0.95, vUv.y));
              float acrossMask = 1.0 - smoothstep(0.0, max(0.08, spikeWidth), across);
              float tipErode = (1.0 - smoothstep(0.22, 0.98, vUv.y)) * smoothstep(0.0, 0.05, vUv.y + 0.03);
              float spikeField = acrossMask * tipErode * (0.42 + 1.08 * shreds);
              float dissolve = 0.18 + smoothstep(0.20, 1.0, t) * 0.68;
              mask = smoothstep(dissolve, dissolve + 0.20, spikeField);
              heat = clamp((1.0 - vUv.y * 0.80) * (0.48 + 0.60 * shreds) * acrossMask, 0.0, 1.0);
            }

            float alpha = clamp(mask * env, 0.0, 0.98);
            if (alpha < 0.008) discard;

            // Burnt fiery orange tips -> molten amber-gold -> blinding white-gold incandescent bore knot
            vec3 fieryOuter = vec3(1.65, 0.42, 0.06);
            vec3 fieryAmber = vec3(3.05, 1.48, 0.30);
            vec3 whiteGold = vec3(1.0, 0.965, 0.85) * uHdrPeak;

            vec3 col = mix(fieryOuter, fieryAmber, smoothstep(0.16, 0.52, heat));
            col = mix(col, whiteGold, smoothstep(0.55, 0.90, heat));

            col = clamp(max(col * (0.38 + 0.62 * env), vec3(0.0)), vec3(0.0), vec3(4.8));
            gl_FragColor = vec4(col, alpha);
          }
        `,
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        blending: THREE.AdditiveBlending,
      });

      const mesh = new THREE.Mesh(flashGeom, mat);
      mesh.visible = false;
      mesh.frustumCulled = false;
      mesh.renderOrder = 22;
      this.root.add(mesh);
      this.disposables.push(mat);

      this.flashPool.push({
        active: false,
        age: 0,
        life: 0.088,
        mesh,
        material: mat,
        baseScale: 1.0,
      });
    }

    // --- 4. Unmistakable Supersonic Tracer Streaks (Single InstancedMesh) ---
    const tracerGeom = buildTracerGeometry();
    this.tracerColorAttr = new THREE.InstancedBufferAttribute(new Float32Array(MAX_TRACERS * 4), 4);
    this.tracerColorAttr.setUsage(THREE.DynamicDrawUsage);
    tracerGeom.setAttribute('aTracerColor', this.tracerColorAttr);

    this.tracerMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uNoise: { value: this.noiseAtlas },
        uTime: { value: 0 },
      },
      vertexShader: /* glsl */ `
        attribute vec4 aTracerColor;
        varying vec2 vUv;
        varying vec4 vColor;

        void main() {
          vUv = uv;
          vColor = aTracerColor;
          vec4 worldPos = modelMatrix * instanceMatrix * vec4(position, 1.0);
          gl_Position = projectionMatrix * viewMatrix * worldPos;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D uNoise;
        uniform float uTime;
        varying vec2 vUv;
        varying vec4 vColor;

        void main() {
          if (vColor.a <= 0.002) discard;

          float across = abs(vUv.y * 2.0 - 1.0);
          float outerJacket = exp(-(across * across) * 2.0);
          float hotCore = exp(-(across * across) * 7.2);
          float tailFade = pow(max(0.0001, vUv.x), 0.60);
          float headTip = 1.0 - smoothstep(0.95, 1.0, vUv.x);
          float streakNoise = texture2D(uNoise, vec2(vUv.x * 2.4 - uTime * 8.0, vUv.y * 0.5)).g;

          float mask = outerJacket * tailFade * headTip * (0.88 + 0.22 * streakNoise);
          float alpha = clamp(mask * vColor.a, 0.0, 1.0);
          if (alpha < 0.004) discard;

          float tipHot = smoothstep(0.50, 0.96, vUv.x) * hotCore;
          vec3 col = vColor.rgb * (0.82 + 0.56 * hotCore) + vec3(1.35, 1.08, 0.62) * tipHot;
          col = clamp(max(col, vec3(0.0)), vec3(0.0), vec3(5.6));
          gl_FragColor = vec4(col, alpha);
        }
      `,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });

    this.tracerMesh = new THREE.InstancedMesh(tracerGeom, this.tracerMaterial, MAX_TRACERS);
    this.tracerMesh.frustumCulled = false;
    this.tracerMesh.renderOrder = 21;
    for (let i = 0; i < MAX_TRACERS; i += 1) {
      this.tracerMesh.setMatrixAt(i, this.zeroMat);
      this.tracerPool.push({
        active: false,
        start: new THREE.Vector3(),
        end: new THREE.Vector3(),
        dir: new THREE.Vector3(0, 0, -1),
        totalDist: 1,
        traveled: 0,
        speed: 92,
        streakLength: 4.4,
        width: 1.0,
        r: 4.8,
        g: 3.3,
        b: 1.35,
        isPlayer: true,
        spawnStamp: -99,
      });
    }
    this.tracerMesh.instanceMatrix.needsUpdate = true;
    this.root.add(this.tracerMesh);
    this.disposables.push(tracerGeom, this.tracerMaterial);

    // --- 5. Realistic Tarnished 5.56mm Metallic Brass Shell Casings ---
    const casingGeom = buildBrassCasingGeometry();
    const casingMat = new THREE.MeshStandardMaterial({
      color: 0xa48844,
      metalness: 0.88,
      roughness: 0.34,
      emissive: 0x3b2c0c,
      emissiveIntensity: 0.08,
    });
    this.casingMesh = new THREE.InstancedMesh(casingGeom, casingMat, MAX_CASINGS);
    this.casingMesh.frustumCulled = false;
    for (let i = 0; i < MAX_CASINGS; i += 1) {
      this.casingMesh.setMatrixAt(i, this.zeroMat);
      this.casingPool.push({
        active: false,
        pos: new THREE.Vector3(),
        vel: new THREE.Vector3(),
        rot: new THREE.Euler(),
        angVel: new THREE.Vector3(),
        age: 0,
        life: 3.0,
        bounces: 0,
      });
    }
    this.casingMesh.instanceMatrix.needsUpdate = true;
    this.root.add(this.casingMesh);
    this.disposables.push(casingGeom, casingMat);

    // --- 6. Faceted Dirt / Concrete / Blast Shrapnel & Wood Splinters ---
    const debrisGeom = buildFacetedDebrisGeometry(this.rng);
    const debrisMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.88,
      metalness: 0.08,
    });
    this.debrisMesh = new THREE.InstancedMesh(debrisGeom, debrisMat, MAX_DEBRIS);
    this.debrisMesh.frustumCulled = false;
    this.tmpColor.setRGB(0.2, 0.2, 0.2);
    for (let i = 0; i < MAX_DEBRIS; i += 1) {
      this.debrisMesh.setMatrixAt(i, this.zeroMat);
      this.debrisMesh.setColorAt(i, this.tmpColor);
      this.debrisPool.push({
        active: false,
        pos: new THREE.Vector3(),
        vel: new THREE.Vector3(),
        rot: new THREE.Euler(),
        angVel: new THREE.Vector3(),
        scale: 1,
        age: 0,
        life: 1.4,
        gravity: -15.5,
        bounces: 0,
        r: 0.16,
        g: 0.15,
        b: 0.14,
      });
    }
    this.debrisMesh.instanceMatrix.needsUpdate = true;
    if (this.debrisMesh.instanceColor) this.debrisMesh.instanceColor.needsUpdate = true;
    this.root.add(this.debrisMesh);
    this.disposables.push(debrisGeom, debrisMat);

    const splinterGeom = buildWoodSplinterGeometry();
    const splinterMat = new THREE.MeshStandardMaterial({
      color: 0xa68052,
      roughness: 0.88,
      metalness: 0.02,
    });
    this.splinterMesh = new THREE.InstancedMesh(splinterGeom, splinterMat, MAX_SPLINTERS);
    this.splinterMesh.frustumCulled = false;
    for (let i = 0; i < MAX_SPLINTERS; i += 1) {
      this.splinterMesh.setMatrixAt(i, this.zeroMat);
      this.splinterPool.push({
        active: false,
        pos: new THREE.Vector3(),
        vel: new THREE.Vector3(),
        rot: new THREE.Euler(),
        angVel: new THREE.Vector3(),
        scale: 1,
        age: 0,
        life: 1.4,
        gravity: -14.5,
        bounces: 0,
        r: 0.65,
        g: 0.5,
        b: 0.32,
      });
    }
    this.splinterMesh.instanceMatrix.needsUpdate = true;
    this.root.add(this.splinterMesh);
    this.disposables.push(splinterGeom, splinterMat);

    // --- 7. Ring-Buffer Bullet-Hole Crater & Ground Blast Scorch Decals (1 shared atlas!) ---
    const bulletHoleQuad = buildAtlasDecalQuad(0.01, 0.49);
    const scorchQuad = buildAtlasDecalQuad(0.51, 0.99);
    const bulletHoleMat = new THREE.MeshBasicMaterial({
      map: this.decalAtlas,
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    this.bulletHoleMesh = new THREE.InstancedMesh(bulletHoleQuad, bulletHoleMat, MAX_BULLET_HOLES);
    this.bulletHoleMesh.frustumCulled = false;
    this.bulletHoleMesh.renderOrder = 4;
    for (let i = 0; i < MAX_BULLET_HOLES; i += 1) {
      this.bulletHoleMesh.setMatrixAt(i, this.zeroMat);
    }
    this.bulletHoleMesh.instanceMatrix.needsUpdate = true;
    this.root.add(this.bulletHoleMesh);

    const scorchMat = new THREE.MeshBasicMaterial({
      map: this.decalAtlas,
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -3,
      polygonOffsetUnits: -3,
    });
    this.scorchMesh = new THREE.InstancedMesh(scorchQuad, scorchMat, MAX_SCORCHES);
    this.scorchMesh.frustumCulled = false;
    this.scorchMesh.renderOrder = 3;
    for (let i = 0; i < MAX_SCORCHES; i += 1) {
      this.scorchMesh.setMatrixAt(i, this.zeroMat);
    }
    this.scorchMesh.instanceMatrix.needsUpdate = true;
    this.root.add(this.scorchMesh);
    this.disposables.push(bulletHoleQuad, scorchQuad, bulletHoleMat, scorchMat);

    // --- 8. 5-Beat Volumetric Military Explosions: Instanced Curl-Eroded Fire-Core + Ground Dust Skirt ---
    const fireQuad = new THREE.PlaneGeometry(1, 1);
    const fireGeom = new THREE.InstancedBufferGeometry();
    fireGeom.index = fireQuad.index;
    fireGeom.setAttribute('position', fireQuad.getAttribute('position'));
    fireGeom.setAttribute('uv', fireQuad.getAttribute('uv'));
    fireQuad.dispose();

    this.fireCenterSizeAttr = new THREE.InstancedBufferAttribute(
      new Float32Array(MAX_FIRE_SPRITES * 4),
      4,
    );
    this.fireParamsAttr = new THREE.InstancedBufferAttribute(
      new Float32Array(MAX_FIRE_SPRITES * 4),
      4,
    );
    this.fireShapeAttr = new THREE.InstancedBufferAttribute(
      new Float32Array(MAX_FIRE_SPRITES * 4),
      4,
    );
    this.fireCenterSizeAttr.setUsage(THREE.DynamicDrawUsage);
    this.fireParamsAttr.setUsage(THREE.DynamicDrawUsage);
    this.fireShapeAttr.setUsage(THREE.DynamicDrawUsage);
    fireGeom.setAttribute('aCenterSize', this.fireCenterSizeAttr);
    fireGeom.setAttribute('aFireParams', this.fireParamsAttr);
    fireGeom.setAttribute('aFireShape', this.fireShapeAttr);
    fireGeom.instanceCount = MAX_FIRE_SPRITES;

    this.firePlumeMaterial = this.createVolumetricFireMaterial();
    this.firePlumeMesh = new THREE.Mesh(fireGeom, this.firePlumeMaterial);
    this.firePlumeMesh.frustumCulled = false;
    this.firePlumeMesh.renderOrder = 15;
    this.root.add(this.firePlumeMesh);
    this.disposables.push(fireGeom, this.firePlumeMaterial);

    for (let i = 0; i < MAX_FIRE_SPRITES; i += 1) {
      this.firePool.push({
        active: false,
        pos: new THREE.Vector3(),
        vel: new THREE.Vector3(),
        drag: 3.6,
        buoyancy: 2.2,
        age: 0,
        delay: 0,
        life: 0.3,
        startSize: 0.7,
        endSize: 1.9,
        rot: 0,
        rotSpeed: 0,
        heat: 0.85,
        seed: i * 1.73,
        aspectX: 1.0,
        aspectY: 1.15,
        coreBias: 0.8,
        opacity: 0.94,
      });
    }

    const dustSkirtGeom = buildDustSkirtGeometry(0.42, 1.0, 44, 0.44);
    this.disposables.push(dustSkirtGeom);

    for (let i = 0; i < MAX_EXPLOSIONS; i += 1) {
      const dustSkirtMat = this.createDustShockSkirtMaterial();
      const dustSkirt = new THREE.Mesh(dustSkirtGeom, dustSkirtMat);
      dustSkirt.visible = false;
      dustSkirt.renderOrder = 12;
      this.root.add(dustSkirt);
      this.disposables.push(dustSkirtMat);

      this.explosionPool.push({
        active: false,
        origin: new THREE.Vector3(),
        radius: 6.0,
        intensity: 1.0,
        age: 0,
        duration: 1.6,
        seed: i * 3.17,
        smokeSpawned: 0,
        smokeTarget: 10,
        smokeTimer: 0,
        wispSpawned: 0,
        wispTarget: 6,
        wispTimer: 0,
        dustSkirt,
        dustSkirtMat,
      });
    }

    // --- 9. Pooled Dynamic VFX PointLights (Max 3, Intensity 0 at Rest) ---
    this.muzzleLight = new THREE.PointLight(0xffa64d, 0, 6.5, 1.65);
    this.explosionLight = new THREE.PointLight(0xff8b2b, 0, 24.0, 1.45);
    this.flareLight = new THREE.PointLight(0xff2238, 0, 11.5, 1.8);
    this.root.add(this.muzzleLight, this.explosionLight, this.flareLight);

    // --- 10. Atmospheric World VFX ---
    const shaftsGeom = buildLightShaftsGeometry();
    this.lightShaftsMat = new THREE.ShaderMaterial({
      uniforms: {
        uNoise: { value: this.noiseAtlas },
        uTime: { value: 0 },
      },
      vertexShader: /* glsl */ `
        attribute float aBeamPhase;
        varying vec2 vUv;
        varying vec3 vNormalView;
        varying vec3 vViewDir;
        varying float vPhase;

        void main() {
          vUv = uv;
          vPhase = aBeamPhase;
          vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
          vNormalView = normalize(normalMatrix * normal + vec3(0.0, 0.0, 1e-5));
          vViewDir = normalize(-mvPos.xyz + vec3(0.0, 0.0, 1e-5));
          gl_Position = projectionMatrix * mvPos;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D uNoise;
        uniform float uTime;

        varying vec2 vUv;
        varying vec3 vNormalView;
        varying vec3 vViewDir;
        varying float vPhase;

        void main() {
          float ndotv = abs(dot(normalize(vNormalView + vec3(1e-5)), normalize(vViewDir + vec3(1e-5))));
          float viewFade = pow(max(0.0001, ndotv), 1.55);

          float horiz = sin(clamp(vUv.x, 0.0, 1.0) * 3.14159265);
          horiz = horiz * horiz;
          float vert = smoothstep(0.0, 0.34, vUv.y) * (1.0 - smoothstep(0.68, 1.0, vUv.y));

          float drift = texture2D(uNoise, vec2(vUv.x * 1.4 + uTime * 0.015 + vPhase * 0.2, vUv.y * 0.45 - uTime * 0.01)).r;
          float shimmer = 0.62 + 0.38 * drift;

          vec3 col = vec3(0.68, 0.75, 0.84);
          float alpha = viewFade * horiz * vert * shimmer * 0.048;
          if (alpha < 0.002) discard;

          gl_FragColor = vec4(col, alpha);
        }
      `,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    const shaftsMesh = new THREE.Mesh(shaftsGeom, this.lightShaftsMat);
    shaftsMesh.renderOrder = 10;
    this.root.add(shaftsMesh);
    this.disposables.push(shaftsGeom, this.lightShaftsMat);

    // Backlit drifting battlefield dust & ash motes
    const dustGeom = new THREE.BufferGeometry();
    const dustPos = new Float32Array(DUST_MOTE_COUNT * 3);
    const dustSeed = new Float32Array(DUST_MOTE_COUNT * 3);
    const spanX = COMPOUND_BOUNDS.maxX - COMPOUND_BOUNDS.minX - 2.0;
    const spanZ = COMPOUND_BOUNDS.maxZ - COMPOUND_BOUNDS.minZ - 2.0;

    for (let i = 0; i < DUST_MOTE_COUNT; i += 1) {
      dustPos[i * 3] = COMPOUND_BOUNDS.minX + 1.0 + this.rng() * spanX;
      dustPos[i * 3 + 1] = 0.4 + this.rng() * 10.5;
      dustPos[i * 3 + 2] = COMPOUND_BOUNDS.minZ + 1.0 + this.rng() * spanZ;

      dustSeed[i * 3] = this.rng() * 6.283185;
      dustSeed[i * 3 + 1] = 0.45 + this.rng() * 1.15;
      dustSeed[i * 3 + 2] = this.rng();
    }
    dustGeom.setAttribute('position', new THREE.BufferAttribute(dustPos, 3));
    dustGeom.setAttribute('aSeed', new THREE.BufferAttribute(dustSeed, 3));

    this.dustMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uMotionScale: { value: 1.0 },
      },
      vertexShader: /* glsl */ `
        attribute vec3 aSeed;
        uniform float uTime;
        uniform float uMotionScale;

        varying float vTint;
        varying float vTwinkle;

        void main() {
          float phase = aSeed.x;
          float t = uTime * uMotionScale;

          vec3 p = position;
          p.x += sin(t * 0.28 + phase) * 1.35 + cos(t * 0.14 + phase * 1.7) * 0.65;
          p.y += sin(t * 0.22 + phase * 1.3) * 0.55;
          p.z += cos(t * 0.24 + phase * 0.9) * 1.25;

          vec4 mvPos = modelViewMatrix * vec4(p, 1.0);
          float dist = max(1.5, -mvPos.z);

          gl_PointSize = clamp((24.0 * aSeed.y) / dist, 1.5, 9.5);
          vTint = aSeed.z;
          vTwinkle = 0.62 + 0.38 * sin(t * 1.3 + phase * 2.1);
          gl_Position = projectionMatrix * mvPos;
        }
      `,
      fragmentShader: /* glsl */ `
        varying float vTint;
        varying float vTwinkle;

        void main() {
          vec2 c = gl_PointCoord * 2.0 - 1.0;
          float r2 = dot(c, c);
          if (r2 > 1.0) discard;

          float soft = exp(-r2 * 4.2) * (1.0 - r2);
          vec3 ashCol = vec3(0.42, 0.4, 0.38);
          vec3 litDust = vec3(0.76, 0.74, 0.68);
          vec3 col = mix(ashCol, litDust, vTint);

          float alpha = soft * vTwinkle * 0.38;
          if (alpha < 0.005) discard;
          gl_FragColor = vec4(col, alpha);
        }
      `,
      transparent: true,
      depthWrite: false,
      blending: THREE.NormalBlending,
    });
    const dustPoints = new THREE.Points(dustGeom, this.dustMat);
    dustPoints.frustumCulled = false;
    dustPoints.renderOrder = 11;
    this.root.add(dustPoints);
    this.disposables.push(dustGeom, this.dustMat);

    // --- 11. Phase 3 LZ Ground Smoke Flare Core ---
    const flareCoreGeom = new THREE.PlaneGeometry(0.62, 0.62);
    this.lzFlareCoreMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          vec4 mvCenter = modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0);
          mvCenter.xy += position.xy;
          gl_Position = projectionMatrix * mvCenter;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        varying vec2 vUv;
        void main() {
          vec2 p = vUv * 2.0 - 1.0;
          float r = length(p);
          if (r > 1.0) discard;

          float sizzle = 0.84 + 0.16 * sin(uTime * 38.0) * cos(uTime * 23.0);
          float core = exp(-r * r * 18.0);
          float spikeX = exp(-abs(p.y) * 14.0) * max(0.0, 1.0 - abs(p.x));
          float spikeY = exp(-abs(p.x) * 14.0) * max(0.0, 1.0 - abs(p.y));
          float halo = exp(-r * r * 4.8) * 0.5 * max(0.0, 1.0 - r);
          float mask = (core * 1.3 + max(spikeX, spikeY) * 0.68 + halo) * sizzle;

          vec3 col = mix(vec3(2.0, 0.12, 0.2), vec3(2.45, 1.35, 1.25), clamp(core * 1.2, 0.0, 1.0));
          col = clamp(max(col, vec3(0.0)), vec3(0.0), vec3(2.5));
          gl_FragColor = vec4(col, clamp(mask, 0.0, 1.0));
        }
      `,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.lzFlareCoreMesh = new THREE.Mesh(flareCoreGeom, this.lzFlareCoreMat);
    this.lzFlareCoreMesh.visible = false;
    this.lzFlareCoreMesh.renderOrder = 19;
    this.root.add(this.lzFlareCoreMesh);
    this.disposables.push(flareCoreGeom, this.lzFlareCoreMat);

    // --- EventBus Wiring ---
    this.unsubscribers.push(
      events.on('weapon:fire', (ev) => this.handleWeaponFire(ev)),
      events.on('weapon:impact', (ev) => this.handleWeaponImpact(ev)),
      events.on('enemy:fire', (ev) => this.handleEnemyFire(ev)),
      events.on('explosion', (ev) => this.handleExplosion(ev)),
      events.on('prop:destroyed', (ev) => this.handlePropDestroyed(ev)),
    );
  }

  // -------------------------------------------------------------------------
  // Public API Contract
  // -------------------------------------------------------------------------

  setLzFlareActive(active: boolean, position?: THREE.Vector3): void {
    this.lzFlareActive = active;
    if (position) {
      this.lzFlarePos.copy(position);
    }
    this.lzFlareCoreMesh.position.set(this.lzFlarePos.x, this.lzFlarePos.y + 0.14, this.lzFlarePos.z);
    this.lzFlareCoreMesh.visible = active;
    this.flareLight.position.set(this.lzFlarePos.x, this.lzFlarePos.y + 0.55, this.lzFlarePos.z);

    if (active) {
      for (let i = 0; i < 10; i += 1) {
        const h = i * 0.85;
        this.spawnSmoke({
          x: this.lzFlarePos.x + (this.rng() - 0.5) * 0.35 + h * 0.14,
          y: this.lzFlarePos.y + 0.3 + h,
          z: this.lzFlarePos.z + (this.rng() - 0.5) * 0.35 + h * 0.07,
          vx: 0.45 + (this.rng() - 0.5) * 0.4,
          vy: 2.8 + this.rng() * 0.9,
          vz: 0.2 + (this.rng() - 0.5) * 0.35,
          drag: 0.55,
          buoyancy: 0.45,
          windFactor: 1.5,
          life: 2.8 + this.rng() * 1.1,
          startSize: 0.55 + h * 0.14,
          endSize: 2.4 + h * 0.22,
          r: 0.65,
          g: 0.04,
          b: 0.06,
          opacity: 0.64,
          hotGlow: 0,
          softness: 0.55,
        });
      }
    } else {
      this.flareLight.intensity = 0;
    }
  }

  triggerShowcaseMuzzleAndTracers(
    origin: THREE.Vector3,
    dir: THREE.Vector3,
    muzzlePos: THREE.Vector3,
  ): void {
    this.tmpVecA.copy(dir).normalize();
    this.tmpVecD.crossVectors(this.tmpVecA, WORLD_UP);
    if (this.tmpVecD.lengthSq() < 1e-4) this.tmpVecD.set(1, 0, 0);
    else this.tmpVecD.normalize();
    this.tmpVecF.crossVectors(this.tmpVecD, this.tmpVecA).normalize();

    // Dead-center impact point strictly along origin + dir * hitDist (right at crosshair / crouched enemy target!)
    const hitDist = 6.25;
    this.tmpVecB.copy(origin).addScaledVector(this.tmpVecA, hitDist);
    // Exact coaxial ballistic shot direction from suppressor muzzle straight into dead-center target
    this.tmpVecE.subVectors(this.tmpVecB, muzzlePos).normalize();

    // 1. Sharp Suppressed Tactical M4A1 Forward Gas-Jet Lance + Tight 0.028m Incandescent Bore Knot
    this.spawnMuzzleFlash(muzzlePos, this.tmpVecE, true, 1.0);

    // 1b. 6 crisp forward-streaking golden suppressor bore sparks
    for (let i = 0; i < 6; i += 1) {
      const spd = 12.0 + this.rng() * 8.5;
      const spreadX = (this.rng() - 0.5) * 1.15;
      const spreadY = (this.rng() - 0.5) * 1.05;
      const sp = this.spawnSpark({
        x: muzzlePos.x + this.tmpVecE.x * 0.032,
        y: muzzlePos.y + this.tmpVecE.y * 0.032,
        z: muzzlePos.z + this.tmpVecE.z * 0.032,
        vx: this.tmpVecE.x * spd + this.tmpVecD.x * spreadX + this.tmpVecF.x * spreadY,
        vy: this.tmpVecE.y * spd + this.tmpVecD.y * spreadX + this.tmpVecF.y * spreadY,
        vz: this.tmpVecE.z * spd + this.tmpVecD.z * spreadX + this.tmpVecF.z * spreadY,
        gravity: -4.2,
        drag: 2.6,
        bounce: 0,
        life: 0.088 + this.rng() * 0.042,
        width: 0.0068 + this.rng() * 0.0028,
        baseLength: 0.068,
        stretch: 0.017,
        r: 4.6,
        g: 3.2,
        b: 1.25,
        rEnd: 2.6,
        gEnd: 0.95,
        bEnd: 0.14,
        alpha: 0.98,
      });
      const preStep = 0.006 + i * 0.0018;
      sp.pos.addScaledVector(sp.vel, preStep);
      sp.age = preStep;
    }

    // 2. Real warm muzzle light bounce (+0.25m forward of muzzle -> illuminates M4 handguard, receiver & sandbags)
    this.muzzleLight.position.copy(muzzlePos).addScaledVector(this.tmpVecE, 0.25);
    this.muzzleLightPeak = 7.4;
    this.muzzleLightTimer = 0.092;
    this.muzzleLight.intensity = this.muzzleLightPeak;

    // 3. Ultra-delicate cordite smoke wisps rising cleanly off suppressor crown & ejection port (never obscuring target!)
    for (let i = 0; i < 2; i += 1) {
      const preAge = 0.025 + i * 0.05;
      const slot = this.spawnSmoke({
        x:
          muzzlePos.x +
          this.tmpVecD.x * (0.014 + i * 0.016) +
          this.tmpVecF.x * (0.016 + i * 0.020) +
          this.tmpVecE.x * (0.020 + i * 0.018),
        y:
          muzzlePos.y +
          this.tmpVecD.y * (0.014 + i * 0.016) +
          this.tmpVecF.y * (0.016 + i * 0.020) +
          this.tmpVecE.y * (0.020 + i * 0.018),
        z:
          muzzlePos.z +
          this.tmpVecD.z * (0.014 + i * 0.016) +
          this.tmpVecF.z * (0.016 + i * 0.020) +
          this.tmpVecE.z * (0.020 + i * 0.018),
        vx: this.tmpVecD.x * 0.16 + this.tmpVecF.x * 0.36 + this.tmpVecE.x * 0.12,
        vy: this.tmpVecD.y * 0.16 + this.tmpVecF.y * 0.36 + this.tmpVecE.y * 0.12 + 0.14,
        vz: this.tmpVecD.z * 0.16 + this.tmpVecF.z * 0.36 + this.tmpVecE.z * 0.12,
        drag: 3.1,
        buoyancy: 0.38,
        windFactor: 0.35,
        life: 0.56 + this.rng() * 0.18,
        startSize: 0.024,
        endSize: 0.11,
        r: 0.24,
        g: 0.235,
        b: 0.225,
        opacity: 0.18,
        hotGlow: i === 0 ? 0.14 : 0.0,
        hotGlowCutoff: 0.10,
        softness: 0.94,
      });
      slot.age = preAge;
    }
    // Delicate cordite wisp drifting up from the rifle's ejection port
    const ejectWisp = this.spawnSmoke({
      x: origin.x + this.tmpVecA.x * 0.56 + this.tmpVecD.x * 0.165 + this.tmpVecF.x * -0.020,
      y: origin.y + this.tmpVecA.y * 0.56 + this.tmpVecD.y * 0.165 + this.tmpVecF.y * -0.020,
      z: origin.z + this.tmpVecA.z * 0.56 + this.tmpVecD.z * 0.165 + this.tmpVecF.z * -0.020,
      vx: this.tmpVecD.x * 0.22 + this.tmpVecF.x * 0.34,
      vy: this.tmpVecD.y * 0.22 + this.tmpVecF.y * 0.34 + 0.12,
      vz: this.tmpVecD.z * 0.22 + this.tmpVecF.z * 0.34,
      drag: 3.0,
      buoyancy: 0.34,
      windFactor: 0.32,
      life: 0.52,
      startSize: 0.024,
      endSize: 0.11,
      r: 0.23,
      g: 0.225,
      b: 0.215,
      opacity: 0.18,
      hotGlow: 0.0,
      softness: 0.94,
    });
    ejectWisp.age = 0.04;

    // 4. Crisp tiny spinning 5.56mm brass casings well clear of camera near-plane (>= 0.55m fwd, +0.16..0.28m right, -0.04..+0.05m up)
    const spawnShowcaseCasing = (
      camFwd: number,
      camRight: number,
      camUp: number,
      vRight: number,
      vUp: number,
      vFwd: number,
      rotX: number,
      rotY: number,
      rotZ: number,
      angX: number,
      angY: number,
      angZ: number,
    ): void => {
      const slot = this.casingPool[this.casingCursor];
      this.casingCursor = (this.casingCursor + 1) % MAX_CASINGS;
      slot.active = true;
      slot.pos
        .copy(origin)
        .addScaledVector(this.tmpVecA, camFwd)
        .addScaledVector(this.tmpVecD, camRight)
        .addScaledVector(this.tmpVecF, camUp);
      slot.vel
        .copy(this.tmpVecD)
        .multiplyScalar(vRight)
        .addScaledVector(this.tmpVecF, vUp)
        .addScaledVector(this.tmpVecA, vFwd);
      slot.rot.set(rotX, rotY, rotZ);
      slot.angVel.set(angX, angY, angZ);
      slot.age = 0;
      slot.life = 2.8;
      slot.bounces = 0;
    };
    // Casing #1: freshly ejected 5.56mm brass spinning out right of receiver (after 0.016s tick: fwd ~0.58m, right +0.215m, up -0.015m)
    spawnShowcaseCasing(0.57, 0.185, -0.032, 1.95, 1.15, 0.42, 0.48, 0.92, 0.36, 26.0, -32.0, 21.0);
    // Casing #2: previous burst round arcing higher/further right (after 0.016s tick: fwd ~0.64m, right +0.275m, up +0.026m)
    spawnShowcaseCasing(0.63, 0.242, 0.016, 2.15, 0.72, 0.48, 1.24, 0.52, -0.68, -22.0, 29.0, -25.0);

    // 5. Unmistakable supersonic incandescent white-gold HDR tracer streaking straight from muzzle to dead-center target
    const tracerIdx = this.spawnTracer(muzzlePos, this.tmpVecB, true, 92, 4.1, 1.0);
    if (tracerIdx >= 0) {
      // Positioned cleanly mid-flight (1.4m–5.5m ahead of muzzle after Game.ts's 0.016s tick) in open air right into target!
      const slot = this.tracerPool[tracerIdx];
      slot.traveled = Math.max(2.2, slot.totalDist - 1.54);
    }

    // 6. Dead-center concrete/armor impact spark cone (18 bright HDR amber-white streaks + glint + tight dust spray)
    this.tmpVecE.set(-this.tmpVecA.x, 0.28, -this.tmpVecA.z).normalize();
    this.placeBulletHoleDecal(this.tmpVecB, this.tmpVecE, 0.115);

    // Hot incandescent impact glint star dead-center on target
    this.spawnSpark({
      x: this.tmpVecB.x + this.tmpVecE.x * 0.04,
      y: this.tmpVecB.y + this.tmpVecE.y * 0.04,
      z: this.tmpVecB.z + this.tmpVecE.z * 0.04,
      vx: 0,
      vy: 0,
      vz: 0,
      gravity: 0,
      drag: 0,
      bounce: 0,
      life: 0.11,
      width: 0.38,
      baseLength: 0.38,
      stretch: 0,
      r: 4.8,
      g: 3.4,
      b: 1.5,
      rEnd: 2.8,
      gEnd: 1.0,
      bEnd: 0.16,
      alpha: 0.98,
    });

    // 18 bright HDR amber-white ricochet spark streaks fanning cleanly outward from dead-center crosshair impact
    for (let i = 0; i < 18; i += 1) {
      const ang = (i / 18) * Math.PI * 2 + (this.rng() - 0.5) * 0.24;
      const radialSpd = 6.4 + this.rng() * 6.8;
      const fwdSpd = 3.2 + this.rng() * 3.8;
      const sp = this.spawnSpark({
        x: this.tmpVecB.x + this.tmpVecE.x * 0.04,
        y: this.tmpVecB.y + this.tmpVecE.y * 0.04,
        z: this.tmpVecB.z + this.tmpVecE.z * 0.04,
        vx:
          this.tmpVecE.x * fwdSpd +
          this.tmpVecD.x * Math.cos(ang) * radialSpd +
          this.tmpVecF.x * Math.sin(ang) * radialSpd,
        vy:
          this.tmpVecE.y * fwdSpd +
          this.tmpVecD.y * Math.cos(ang) * radialSpd +
          this.tmpVecF.y * Math.sin(ang) * radialSpd +
          1.1,
        vz:
          this.tmpVecE.z * fwdSpd +
          this.tmpVecD.z * Math.cos(ang) * radialSpd +
          this.tmpVecF.z * Math.sin(ang) * radialSpd,
        gravity: -15.0,
        drag: 1.05,
        bounce: 0.45,
        life: 0.28 + this.rng() * 0.24,
        width: 0.018 + this.rng() * 0.010,
        baseLength: 0.22,
        stretch: 0.050,
        r: 4.6,
        g: 3.0,
        b: 1.15,
        rEnd: 2.6,
        gEnd: 0.82,
        bEnd: 0.10,
        alpha: 0.98,
      });
      sp.pos.addScaledVector(sp.vel, 0.028);
      sp.age = 0.028;
    }

    // Crisp angular concrete/armor chips flying off dead-center impact
    for (let i = 0; i < 8; i += 1) {
      const spd = 2.8 + this.rng() * 4.4;
      const tone = 0.22 + this.rng() * 0.14;
      this.spawnDebris(
        this.tmpVecB.x + this.tmpVecE.x * 0.04,
        this.tmpVecB.y + this.tmpVecE.y * 0.04,
        this.tmpVecB.z + this.tmpVecE.z * 0.04,
        this.tmpVecE.x * spd + (this.rng() - 0.5) * 3.8,
        this.tmpVecE.y * spd + 1.4 + this.rng() * 2.4,
        this.tmpVecE.z * spd + (this.rng() - 0.5) * 3.8,
        0.48 + this.rng() * 0.36,
        tone,
        tone * 0.98,
        tone * 0.95,
      );
    }
    this.updateDebris(0.032);

    // Tight crisp impact dust spray dead-center right behind the crosshair / target
    for (let i = 0; i < 4; i += 1) {
      const ang = (i / 4) * Math.PI * 2 + 0.4;
      const outSpd = 1.6 + i * 0.45 + this.rng() * 0.8;
      const puff = this.spawnSmoke({
        x: this.tmpVecB.x + this.tmpVecE.x * (0.06 + i * 0.04) + this.tmpVecD.x * Math.cos(ang) * 0.08,
        y: this.tmpVecB.y + 0.02 + this.tmpVecF.y * Math.sin(ang) * 0.08,
        z: this.tmpVecB.z + this.tmpVecE.z * (0.06 + i * 0.04) + this.tmpVecD.z * Math.cos(ang) * 0.08,
        vx: this.tmpVecE.x * outSpd + this.tmpVecD.x * Math.cos(ang) * 0.65,
        vy: 0.38 + this.rng() * 0.55,
        vz: this.tmpVecE.z * outSpd + this.tmpVecD.z * Math.cos(ang) * 0.65,
        drag: 3.1,
        buoyancy: 0.22,
        windFactor: 0.45,
        life: 0.55 + this.rng() * 0.26,
        startSize: 0.09 + i * 0.018,
        endSize: 0.36 + this.rng() * 0.16,
        r: 0.20,
        g: 0.195,
        b: 0.188,
        opacity: 0.34,
        hotGlow: 0.0,
        softness: 0.78,
      });
      puff.age = 0.035 + i * 0.012;
    }

    // Sync buffers immediately for deterministic frame capture
    this.updateShellCasings(0.001);
    this.syncTracerInstances();
    this.syncSmokeAttributes();
    this.updateSparks(0.001);
  }

  triggerShowcaseExplosion(position: THREE.Vector3): void {
    this.spawnExplosion(position, 7.5, 1.24);
    // Advance cleanly to t = 0.14s photographic Call of Duty climax beat:
    // blinding white-gold HDR core, torn petrol flames, volumetric top-lit charcoal billowing smoke,
    // expanding ground dust shockwave, 65+ soaring ember streaks, and warm orange world bounce light!
    for (let s = 0; s < 7; s += 1) {
      this.update(0.02, this.vfxClock + 0.02, false);
    }
  }

  update(delta: number, elapsed: number, reducedMotion: boolean): void {
    const dt = Math.min(Math.max(delta, 0), 0.05);
    this.vfxClock += dt;
    const motionScale = reducedMotion ? 0.25 : 1.0;

    this.smokeMaterial.uniforms.uTime.value = elapsed;
    this.tracerMaterial.uniforms.uTime.value = elapsed;
    this.firePlumeMaterial.uniforms.uTime.value = elapsed;
    this.lightShaftsMat.uniforms.uTime.value = elapsed * motionScale;
    this.dustMat.uniforms.uTime.value = elapsed;
    this.dustMat.uniforms.uMotionScale.value = motionScale;
    this.lzFlareCoreMat.uniforms.uTime.value = elapsed * motionScale;

    this.updateMuzzleFlashes(dt);
    this.updateTracers(dt);
    this.updateExplosions(dt, elapsed);
    this.updateFirePlumes(dt);
    this.updateSmoke(dt, elapsed);
    this.updateSparks(dt);
    this.updateShellCasings(dt);
    this.updateDebris(dt);
    this.updateSplinters(dt);
    this.updateLights(dt, elapsed, reducedMotion);
    this.updateAtmosphericEmitters(dt, reducedMotion);
  }

  reset(): void {
    for (let i = 0; i < MAX_SMOKE; i += 1) {
      this.smokePool[i].active = false;
      this.smokeCenterSizeAttr.setW(i, 0);
      this.smokeColorAlphaAttr.setW(i, 0);
    }
    this.smokeCenterSizeAttr.needsUpdate = true;
    this.smokeColorAlphaAttr.needsUpdate = true;

    for (let i = 0; i < MAX_FIRE_SPRITES; i += 1) {
      this.firePool[i].active = false;
      this.fireCenterSizeAttr.setW(i, 0);
      this.fireShapeAttr.setW(i, 0);
    }
    this.fireCenterSizeAttr.needsUpdate = true;
    this.fireShapeAttr.needsUpdate = true;

    for (let i = 0; i < MAX_SPARKS; i += 1) {
      this.sparkPool[i].active = false;
      this.sparkColorAttr.setW(i, 0);
      this.sparkDimsAttr.setX(i, 0);
    }
    this.sparkColorAttr.needsUpdate = true;
    this.sparkDimsAttr.needsUpdate = true;

    for (const f of this.flashPool) {
      f.active = false;
      f.mesh.visible = false;
    }

    for (let i = 0; i < MAX_TRACERS; i += 1) {
      this.tracerPool[i].active = false;
      this.tracerMesh.setMatrixAt(i, this.zeroMat);
      this.tracerColorAttr.setW(i, 0);
    }
    this.tracerMesh.instanceMatrix.needsUpdate = true;
    this.tracerColorAttr.needsUpdate = true;
    this.lastPlayerTracerIdx = -1;

    for (let i = 0; i < MAX_CASINGS; i += 1) {
      this.casingPool[i].active = false;
      this.casingMesh.setMatrixAt(i, this.zeroMat);
    }
    this.casingMesh.instanceMatrix.needsUpdate = true;

    for (let i = 0; i < MAX_DEBRIS; i += 1) {
      this.debrisPool[i].active = false;
      this.debrisMesh.setMatrixAt(i, this.zeroMat);
    }
    this.debrisMesh.instanceMatrix.needsUpdate = true;

    for (let i = 0; i < MAX_SPLINTERS; i += 1) {
      this.splinterPool[i].active = false;
      this.splinterMesh.setMatrixAt(i, this.zeroMat);
    }
    this.splinterMesh.instanceMatrix.needsUpdate = true;

    for (let i = 0; i < MAX_BULLET_HOLES; i += 1) {
      this.bulletHoleMesh.setMatrixAt(i, this.zeroMat);
    }
    this.bulletHoleMesh.instanceMatrix.needsUpdate = true;
    this.bulletHoleCursor = 0;

    for (let i = 0; i < MAX_SCORCHES; i += 1) {
      this.scorchMesh.setMatrixAt(i, this.zeroMat);
    }
    this.scorchMesh.instanceMatrix.needsUpdate = true;
    this.scorchCursor = 0;

    for (const ex of this.explosionPool) {
      ex.active = false;
      ex.dustSkirt.visible = false;
    }

    this.muzzleLightTimer = 0;
    this.muzzleLight.intensity = 0;
    this.explosionLightAge = 99;
    this.explosionLight.intensity = 0;

    this.setLzFlareActive(false);
    this.dieselTimer = 0;
    this.lzSmokeTimer = 0;
    this.lzSparkTimer = 0;
  }

  dispose(): void {
    for (const unsub of this.unsubscribers) {
      unsub();
    }
    this.unsubscribers.length = 0;

    this.scene.remove(this.root);
    for (const item of this.disposables) {
      item.dispose();
    }
    this.disposables.length = 0;
  }

  // -------------------------------------------------------------------------
  // EventBus Handlers
  // -------------------------------------------------------------------------

  private handleWeaponFire(ev: BulletFiredEvent): void {
    const scale = ev.weaponId === 'm4a1' ? 1.0 : 0.76;
    this.tmpVecA.copy(ev.direction).normalize();
    this.tmpVecD.crossVectors(this.tmpVecA, WORLD_UP);
    if (this.tmpVecD.lengthSq() < 1e-4) this.tmpVecD.set(1, 0, 0);
    else this.tmpVecD.normalize();
    this.tmpVecF.crossVectors(this.tmpVecD, this.tmpVecA).normalize();

    // 1. Sharp Suppressed Tactical Gas-Jet Lance (life = 0.088s so live bursts catch crisp flashes every frame!)
    this.spawnMuzzleFlash(ev.muzzleWorldPos, this.tmpVecA, ev.isPlayer, scale);

    // 1b. 6 crisp forward-streaking golden suppressor bore sparks (4 for M19)
    if (ev.isPlayer) {
      const boreSparks = ev.weaponId === 'm4a1' ? 6 : 4;
      for (let i = 0; i < boreSparks; i += 1) {
        const spd = 11.5 + this.rng() * 8.0;
        const spreadX = (this.rng() - 0.5) * 1.15;
        const spreadY = (this.rng() - 0.5) * 1.05;
        this.spawnSpark({
          x: ev.muzzleWorldPos.x + this.tmpVecA.x * 0.032,
          y: ev.muzzleWorldPos.y + this.tmpVecA.y * 0.032,
          z: ev.muzzleWorldPos.z + this.tmpVecA.z * 0.032,
          vx: this.tmpVecA.x * spd + this.tmpVecD.x * spreadX + this.tmpVecF.x * spreadY,
          vy: this.tmpVecA.y * spd + this.tmpVecD.y * spreadX + this.tmpVecF.y * spreadY,
          vz: this.tmpVecA.z * spd + this.tmpVecD.z * spreadX + this.tmpVecF.z * spreadY,
          gravity: -4.2,
          drag: 2.6,
          bounce: 0,
          life: 0.082 + this.rng() * 0.04,
          width: 0.0068 + this.rng() * 0.0028,
          baseLength: 0.064,
          stretch: 0.017,
          r: 4.6,
          g: 3.2,
          b: 1.25,
          rEnd: 2.6,
          gEnd: 0.92,
          bEnd: 0.14,
          alpha: 0.96,
        });
      }
    }

    // 2. Real warm muzzle light bounce (+0.25m forward of muzzle, intensity 7.4, distance 6.5, #ffa64d)
    if (ev.isPlayer) {
      this.muzzleLight.position.copy(ev.muzzleWorldPos).addScaledVector(this.tmpVecA, 0.25);
      this.muzzleLightPeak = ev.weaponId === 'm4a1' ? 7.4 : 5.4;
      this.muzzleLightTimer = 0.088;
      this.muzzleLight.intensity = this.muzzleLightPeak;
    }

    // 3. Ultra-delicate cordite smoke wisps rising cleanly from suppressor crown & ejection port
    const puffCount = ev.weaponId === 'm4a1' ? 2 : 1;
    for (let i = 0; i < puffCount; i += 1) {
      const offR = ev.isPlayer ? 0.014 + i * 0.016 : (this.rng() - 0.5) * 0.05;
      const offU = ev.isPlayer ? 0.016 + i * 0.020 : 0.03;
      this.spawnSmoke({
        x:
          ev.muzzleWorldPos.x +
          this.tmpVecD.x * offR +
          this.tmpVecF.x * offU +
          this.tmpVecA.x * (0.020 + i * 0.018),
        y:
          ev.muzzleWorldPos.y +
          this.tmpVecD.y * offR +
          this.tmpVecF.y * offU +
          this.tmpVecA.y * (0.020 + i * 0.018),
        z:
          ev.muzzleWorldPos.z +
          this.tmpVecD.z * offR +
          this.tmpVecF.z * offU +
          this.tmpVecA.z * (0.020 + i * 0.018),
        vx: this.tmpVecD.x * 0.18 + this.tmpVecF.x * 0.36 + this.tmpVecA.x * (0.12 + this.rng() * 0.10),
        vy: this.tmpVecD.y * 0.18 + this.tmpVecF.y * 0.36 + this.tmpVecA.y * (0.12 + this.rng() * 0.10) + 0.14,
        vz: this.tmpVecD.z * 0.18 + this.tmpVecF.z * 0.36 + this.tmpVecA.z * (0.12 + this.rng() * 0.10),
        drag: 3.0,
        buoyancy: 0.38,
        windFactor: 0.35,
        life: 0.54 + this.rng() * 0.22,
        startSize: ev.isPlayer ? 0.024 : 0.055,
        endSize: ev.isPlayer ? 0.11 : 0.24 + this.rng() * 0.06,
        r: 0.24,
        g: 0.235,
        b: 0.225,
        opacity: ev.isPlayer ? 0.18 : 0.22,
        hotGlow: ev.isPlayer && i === 0 ? 0.14 : 0.0,
        hotGlowCutoff: 0.10,
        softness: 0.94,
      });
    }

    // 4. Unmistakable supersonic incandescent white-gold HDR tracer (length 3.8–5.2m, headRadius 0.015m)
    this.tmpVecB.copy(ev.origin).addScaledVector(this.tmpVecA, 78.0);
    const idx = this.spawnTracer(
      ev.muzzleWorldPos,
      this.tmpVecB,
      ev.isPlayer,
      ev.isPlayer ? 92 : 84,
      ev.weaponId === 'm4a1' ? 4.4 : 3.8,
      ev.weaponId === 'm4a1' ? 1.0 : 0.9,
    );
    if (ev.isPlayer) {
      this.lastPlayerTracerIdx = idx;
    }

    // 5. Realistic tiny tumbling 5.56mm brass shell casing — strictly clear of camera near-plane (>= 0.56m fwd!)
    if (ev.isPlayer) {
      this.tmpVecE.subVectors(ev.ejectionWorldPos, ev.origin);
      const fwd = Math.max(0.56, this.tmpVecE.dot(this.tmpVecA) + 0.24) + this.rng() * 0.03;
      const right = Math.max(0.165, Math.min(0.24, this.tmpVecE.dot(this.tmpVecD) + 0.03)) + this.rng() * 0.025;
      const up = Math.max(-0.04, Math.min(0.04, this.tmpVecE.dot(this.tmpVecF) + 0.075));

      this.tmpVecB
        .copy(ev.origin)
        .addScaledVector(this.tmpVecA, fwd)
        .addScaledVector(this.tmpVecD, right)
        .addScaledVector(this.tmpVecF, up);
      // Fast outward right + upward + gently forward ejection so brass NEVER drifts back into the lens
      this.tmpVecE
        .copy(this.tmpVecD)
        .multiplyScalar(0.84)
        .addScaledVector(this.tmpVecF, 0.44)
        .addScaledVector(this.tmpVecA, 0.22)
        .normalize();
      this.spawnShellCasing(this.tmpVecB, this.tmpVecE);

      // Ultra-delicate cordite wisp off the ejection port
      this.spawnSmoke({
        x: this.tmpVecB.x,
        y: this.tmpVecB.y,
        z: this.tmpVecB.z,
        vx: this.tmpVecD.x * 0.22 + this.tmpVecF.x * 0.30,
        vy: this.tmpVecD.y * 0.22 + this.tmpVecF.y * 0.30 + 0.10,
        vz: this.tmpVecD.z * 0.22 + this.tmpVecF.z * 0.30,
        drag: 3.1,
        buoyancy: 0.32,
        windFactor: 0.30,
        life: 0.46 + this.rng() * 0.16,
        startSize: 0.024,
        endSize: 0.11,
        r: 0.23,
        g: 0.225,
        b: 0.215,
        opacity: 0.16,
        hotGlow: 0.0,
        softness: 0.94,
      });
    } else {
      this.spawnShellCasing(ev.ejectionWorldPos, ev.ejectionDir);
    }
  }

  private handleEnemyFire(ev: { origin: THREE.Vector3; target: THREE.Vector3; role: string }): void {
    this.tmpVecA.subVectors(ev.target, ev.origin);
    const dist = this.tmpVecA.length();
    if (dist < 0.05) return;
    this.tmpVecA.multiplyScalar(1 / dist);

    // Enemies are 10-25m away, so slightly larger world-space gas flash reads sharply downrange
    const flashScale = ev.role === 'breacher' ? 1.48 : ev.role === 'marksman' ? 1.38 : 1.18;
    this.spawnMuzzleFlash(ev.origin, this.tmpVecA, false, flashScale);

    // Sharp orange-red (#ff5e28) incoming enemy tracer
    this.spawnTracer(
      ev.origin,
      ev.target,
      false,
      ev.role === 'marksman' ? 122 : 84,
      ev.role === 'marksman' ? 5.0 : 3.8,
      ev.role === 'breacher' ? 1.15 : 1.0,
    );

    // Enemy barrel cordite smoke
    this.spawnSmoke({
      x: ev.origin.x + this.tmpVecA.x * 0.18,
      y: ev.origin.y + 0.05,
      z: ev.origin.z + this.tmpVecA.z * 0.18,
      vx: this.tmpVecA.x * 1.1 + (this.rng() - 0.5) * 0.32,
      vy: 0.48 + this.rng() * 0.25,
      vz: this.tmpVecA.z * 1.1 + (this.rng() - 0.5) * 0.32,
      drag: 2.3,
      buoyancy: 0.4,
      windFactor: 0.75,
      life: 0.65 + this.rng() * 0.3,
      startSize: 0.1,
      endSize: 0.42,
      r: 0.26,
      g: 0.29,
      b: 0.34,
      opacity: 0.22,
      hotGlow: 0.0,
      softness: 0.85,
    });
  }

  private handleWeaponImpact(ev: BulletImpactEvent): void {
    if (ev.isPlayerShot && this.lastPlayerTracerIdx >= 0) {
      const tr = this.tracerPool[this.lastPlayerTracerIdx];
      if (tr.active && Math.abs(this.vfxClock - tr.spawnStamp) < 0.04) {
        tr.end.copy(ev.point);
        tr.dir.subVectors(tr.end, tr.start);
        const d = tr.dir.length();
        if (d > 0.25) {
          tr.totalDist = d;
          tr.dir.multiplyScalar(1 / d);
          tr.streakLength = Math.min(tr.streakLength, Math.max(1.2, d * 0.80));
          tr.traveled = Math.min(tr.traveled, Math.max(1.8, d * 0.65));
        } else {
          tr.active = false;
        }
      }
      this.lastPlayerTracerIdx = -1;
    }

    this.spawnMaterialImpact(ev.point, ev.normal, ev.surface, Boolean(ev.isHeadshot));
  }

  private handleExplosion(ev: ExplosionEvent): void {
    this.spawnExplosion(ev.position, ev.radius, ev.intensity);
  }

  private handlePropDestroyed(ev: { id: string; kind: 'crate' | 'barrel'; position: THREE.Vector3 }): void {
    if (ev.kind === 'crate') {
      for (let i = 0; i < 22; i += 1) {
        const theta = this.rng() * Math.PI * 2;
        const speed = 2.8 + this.rng() * 5.6;
        this.spawnSplinter(
          ev.position.x + (this.rng() - 0.5) * 0.7,
          ev.position.y + 0.1 + this.rng() * 0.7,
          ev.position.z + (this.rng() - 0.5) * 0.7,
          Math.cos(theta) * speed,
          2.6 + this.rng() * 4.5,
          Math.sin(theta) * speed,
          0.95 + this.rng() * 0.85,
        );
      }
      for (let i = 0; i < 8; i += 1) {
        this.spawnSmoke({
          x: ev.position.x + (this.rng() - 0.5) * 0.65,
          y: ev.position.y + 0.3 + this.rng() * 0.55,
          z: ev.position.z + (this.rng() - 0.5) * 0.65,
          vx: (this.rng() - 0.5) * 2.2,
          vy: 0.9 + this.rng() * 1.4,
          vz: (this.rng() - 0.5) * 2.2,
          drag: 1.9,
          buoyancy: 0.25,
          windFactor: 0.9,
          life: 1.2 + this.rng() * 0.7,
          startSize: 0.5,
          endSize: 1.9,
          r: 0.36,
          g: 0.28,
          b: 0.18,
          opacity: 0.52,
          hotGlow: 0,
          softness: 0.6,
        });
      }
    } else {
      // Torn charred red fuel barrel steel shards (modest realistic fragment sizes)
      for (let i = 0; i < 14; i += 1) {
        const theta = this.rng() * Math.PI * 2;
        const speed = 4.5 + this.rng() * 6.5;
        this.spawnDebris(
          ev.position.x,
          ev.position.y + 0.5,
          ev.position.z,
          Math.cos(theta) * speed,
          4.5 + this.rng() * 6.0,
          Math.sin(theta) * speed,
          0.7 + this.rng() * 0.65,
          0.22,
          0.04,
          0.03,
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // Material-Aware Bullet Impact Choreography
  // -------------------------------------------------------------------------

  private spawnMaterialImpact(
    point: THREE.Vector3,
    normal: THREE.Vector3,
    surface: SurfaceMaterialType,
    isHeadshot: boolean,
  ): void {
    this.tmpVecB.copy(normal);
    if (this.tmpVecB.lengthSq() < 1e-4) this.tmpVecB.set(0, 1, 0);
    else this.tmpVecB.normalize();

    if (surface === 'concrete' || surface === 'gravel') {
      // Crisp bright HDR white-amber spark impact flash
      this.spawnSpark({
        x: point.x + this.tmpVecB.x * 0.03,
        y: point.y + this.tmpVecB.y * 0.03,
        z: point.z + this.tmpVecB.z * 0.03,
        vx: 0,
        vy: 0,
        vz: 0,
        gravity: 0,
        drag: 0,
        bounce: 0,
        life: 0.085,
        width: 0.28,
        baseLength: 0.28,
        stretch: 0,
        r: 4.2,
        g: 3.0,
        b: 1.35,
        rEnd: 2.4,
        gEnd: 0.85,
        bEnd: 0.14,
        alpha: 0.96,
      });

      // 16 bright HDR concrete/aggregate ricochet spark streaks
      for (let i = 0; i < 16; i += 1) {
        const spd = 4.6 + this.rng() * 7.0;
        this.spawnSpark({
          x: point.x + this.tmpVecB.x * 0.03,
          y: point.y + this.tmpVecB.y * 0.03,
          z: point.z + this.tmpVecB.z * 0.03,
          vx: this.tmpVecB.x * spd + (this.rng() - 0.5) * 6.0,
          vy: this.tmpVecB.y * spd + 1.3 + this.rng() * 4.0,
          vz: this.tmpVecB.z * spd + (this.rng() - 0.5) * 6.0,
          gravity: -16.0,
          drag: 1.15,
          bounce: 0.42,
          life: 0.22 + this.rng() * 0.24,
          width: 0.017 + this.rng() * 0.009,
          baseLength: 0.16,
          stretch: 0.048,
          r: 3.85,
          g: 2.45,
          b: 0.82,
          rEnd: 2.3,
          gEnd: 0.65,
          bEnd: 0.08,
          alpha: 0.98,
        });
      }

      // Fine directional gray-white concrete dust spray (NO opaque round beige blob!)
      const dustCount = 4;
      for (let i = 0; i < dustCount; i += 1) {
        const outSpd = 1.9 + i * 0.55 + this.rng() * 1.1;
        this.spawnSmoke({
          x: point.x + this.tmpVecB.x * (0.05 + i * 0.04),
          y: point.y + this.tmpVecB.y * (0.05 + i * 0.04),
          z: point.z + this.tmpVecB.z * (0.05 + i * 0.04),
          vx: this.tmpVecB.x * outSpd + (this.rng() - 0.5) * 0.85,
          vy: this.tmpVecB.y * outSpd + 0.35 + this.rng() * 0.75,
          vz: this.tmpVecB.z * outSpd + (this.rng() - 0.5) * 0.85,
          drag: 3.1,
          buoyancy: 0.28,
          windFactor: 0.6,
          life: 0.52 + this.rng() * 0.34,
          startSize: 0.065 + this.rng() * 0.03,
          endSize: 0.32 + this.rng() * 0.18,
          r: surface === 'gravel' ? 0.28 : 0.35,
          g: surface === 'gravel' ? 0.28 : 0.36,
          b: surface === 'gravel' ? 0.28 : 0.37,
          opacity: 0.34,
          hotGlow: 0,
          softness: 0.72,
        });
      }

      const chipCount = 7;
      for (let i = 0; i < chipCount; i += 1) {
        const spd = 2.6 + this.rng() * 4.4;
        const tone = 0.2 + this.rng() * 0.18;
        this.spawnDebris(
          point.x + this.tmpVecB.x * 0.04,
          point.y + this.tmpVecB.y * 0.04,
          point.z + this.tmpVecB.z * 0.04,
          this.tmpVecB.x * spd + (this.rng() - 0.5) * 3.4,
          this.tmpVecB.y * spd + 1.5 + this.rng() * 2.4,
          this.tmpVecB.z * spd + (this.rng() - 0.5) * 3.4,
          0.42 + this.rng() * 0.42,
          tone,
          tone * 0.98,
          tone * 0.95,
        );
      }

      this.placeBulletHoleDecal(point, this.tmpVecB, 0.095 + this.rng() * 0.045);
    } else if (surface === 'metal' || surface === 'armor') {
      this.spawnSpark({
        x: point.x + this.tmpVecB.x * 0.04,
        y: point.y + this.tmpVecB.y * 0.04,
        z: point.z + this.tmpVecB.z * 0.04,
        vx: 0,
        vy: 0,
        vz: 0,
        gravity: 0,
        drag: 0,
        bounce: 0,
        life: 0.058,
        width: surface === 'armor' ? 0.3 : 0.36,
        baseLength: surface === 'armor' ? 0.3 : 0.36,
        stretch: 0,
        r: 2.35,
        g: 1.65,
        b: 0.65,
        rEnd: 1.85,
        gEnd: 0.62,
        bEnd: 0.08,
        alpha: 0.96,
      });

      const sparkCount = surface === 'armor' ? 14 : 18;
      for (let i = 0; i < sparkCount; i += 1) {
        const spd = 4.2 + this.rng() * 7.8;
        this.spawnSpark({
          x: point.x + this.tmpVecB.x * 0.03,
          y: point.y + this.tmpVecB.y * 0.03,
          z: point.z + this.tmpVecB.z * 0.03,
          vx: this.tmpVecB.x * spd + (this.rng() - 0.5) * 6.2,
          vy: this.tmpVecB.y * spd + 1.4 + this.rng() * 4.2,
          vz: this.tmpVecB.z * spd + (this.rng() - 0.5) * 6.2,
          gravity: -17.5,
          drag: 1.25,
          bounce: 0.55,
          life: 0.22 + this.rng() * 0.34,
          width: 0.022 + this.rng() * 0.015,
          baseLength: 0.085,
          stretch: 0.036,
          r: 2.4,
          g: 1.45,
          b: 0.42,
          rEnd: 1.65,
          gEnd: 0.34,
          bEnd: 0.04,
          alpha: 0.96,
        });
      }

      this.spawnSmoke({
        x: point.x + this.tmpVecB.x * 0.05,
        y: point.y + this.tmpVecB.y * 0.05,
        z: point.z + this.tmpVecB.z * 0.05,
        vx: this.tmpVecB.x * 0.8,
        vy: 0.65,
        vz: this.tmpVecB.z * 0.8,
        drag: 2.2,
        buoyancy: 0.5,
        windFactor: 0.6,
        life: 0.55,
        startSize: 0.12,
        endSize: 0.48,
        r: 0.22,
        g: 0.24,
        b: 0.28,
        opacity: 0.32,
        hotGlow: 0.3,
        softness: 0.7,
      });

      if (surface === 'metal') {
        this.placeBulletHoleDecal(point, this.tmpVecB, 0.085 + this.rng() * 0.04);
      }
    } else if (surface === 'wood') {
      for (let i = 0; i < 9; i += 1) {
        const spd = 2.6 + this.rng() * 4.6;
        this.spawnSplinter(
          point.x + this.tmpVecB.x * 0.04,
          point.y + this.tmpVecB.y * 0.04,
          point.z + this.tmpVecB.z * 0.04,
          this.tmpVecB.x * spd + (this.rng() - 0.5) * 3.8,
          this.tmpVecB.y * spd + 1.4 + this.rng() * 2.6,
          this.tmpVecB.z * spd + (this.rng() - 0.5) * 3.8,
          0.55 + this.rng() * 0.55,
        );
      }

      for (let i = 0; i < 3; i += 1) {
        this.spawnSmoke({
          x: point.x + this.tmpVecB.x * 0.05,
          y: point.y + this.tmpVecB.y * 0.05,
          z: point.z + this.tmpVecB.z * 0.05,
          vx: this.tmpVecB.x * (0.9 + this.rng() * 1.2) + (this.rng() - 0.5) * 0.9,
          vy: 0.4 + this.rng() * 0.7,
          vz: this.tmpVecB.z * (0.9 + this.rng() * 1.2) + (this.rng() - 0.5) * 0.9,
          drag: 2.3,
          buoyancy: 0.25,
          windFactor: 0.7,
          life: 0.68 + this.rng() * 0.35,
          startSize: 0.14,
          endSize: 0.65,
          r: 0.38,
          g: 0.3,
          b: 0.2,
          opacity: 0.48,
          hotGlow: 0,
          softness: 0.65,
        });
      }

      this.placeBulletHoleDecal(point, this.tmpVecB, 0.095 + this.rng() * 0.045);
    } else if (surface === 'glass') {
      this.spawnSpark({
        x: point.x,
        y: point.y,
        z: point.z,
        vx: 0,
        vy: 0,
        vz: 0,
        gravity: 0,
        drag: 0,
        bounce: 0,
        life: 0.055,
        width: 0.3,
        baseLength: 0.3,
        stretch: 0,
        r: 1.8,
        g: 2.1,
        b: 2.35,
        rEnd: 0.9,
        gEnd: 1.1,
        bEnd: 1.25,
        alpha: 0.88,
      });
      for (let i = 0; i < 11; i += 1) {
        const spd = 2.4 + this.rng() * 4.2;
        this.spawnDebris(
          point.x,
          point.y,
          point.z,
          this.tmpVecB.x * spd + (this.rng() - 0.5) * 3.8,
          this.tmpVecB.y * spd + 1.0 + this.rng() * 2.2,
          this.tmpVecB.z * spd + (this.rng() - 0.5) * 3.8,
          0.26 + this.rng() * 0.26,
          0.62,
          0.74,
          0.82,
        );
      }
    } else {
      // Flesh impact: visceral crimson mist burst + headshot helmet spark
      const mistCount = isHeadshot ? 7 : 4;
      for (let i = 0; i < mistCount; i += 1) {
        const outSpd = 0.75 + this.rng() * 2.1;
        this.spawnSmoke({
          x: point.x + (this.rng() - 0.5) * 0.08,
          y: point.y + (this.rng() - 0.5) * 0.08,
          z: point.z + (this.rng() - 0.5) * 0.08,
          vx: this.tmpVecB.x * outSpd + (this.rng() - 0.5) * 1.5,
          vy: this.tmpVecB.y * outSpd + 0.35 + this.rng() * 1.1,
          vz: this.tmpVecB.z * outSpd + (this.rng() - 0.5) * 1.5,
          drag: 3.0,
          buoyancy: -0.35,
          windFactor: 0.4,
          life: 0.38 + this.rng() * 0.28,
          startSize: 0.14 + this.rng() * 0.08,
          endSize: isHeadshot ? 0.72 : 0.48,
          r: 0.32,
          g: 0.015,
          b: 0.015,
          opacity: isHeadshot ? 0.76 : 0.62,
          hotGlow: 0,
          softness: 0.45,
        });
      }

      for (let i = 0; i < (isHeadshot ? 12 : 6); i += 1) {
        const spd = 2.6 + this.rng() * 4.5;
        this.spawnSpark({
          x: point.x,
          y: point.y,
          z: point.z,
          vx: this.tmpVecB.x * spd + (this.rng() - 0.5) * 3.6,
          vy: this.tmpVecB.y * spd + 0.8 + this.rng() * 2.4,
          vz: this.tmpVecB.z * spd + (this.rng() - 0.5) * 3.6,
          gravity: -16.0,
          drag: 2.2,
          bounce: 0.15,
          life: 0.18 + this.rng() * 0.16,
          width: 0.022,
          baseLength: 0.08,
          stretch: 0.025,
          r: isHeadshot && i % 2 === 0 ? 2.35 : 0.95,
          g: isHeadshot && i % 2 === 0 ? 1.15 : 0.05,
          b: isHeadshot && i % 2 === 0 ? 0.18 : 0.04,
          rEnd: 0.45,
          gEnd: 0.015,
          bEnd: 0.015,
          alpha: 0.92,
        });
      }

      if (isHeadshot) {
        this.spawnSpark({
          x: point.x,
          y: point.y,
          z: point.z,
          vx: 0,
          vy: 0,
          vz: 0,
          gravity: 0,
          drag: 0,
          bounce: 0,
          life: 0.075,
          width: 0.42,
          baseLength: 0.42,
          stretch: 0,
          r: 2.4,
          g: 1.15,
          b: 0.25,
          rEnd: 1.6,
          gEnd: 0.18,
          bEnd: 0.06,
          alpha: 0.96,
        });
      }
    }
  }

  // -------------------------------------------------------------------------
  // 5-Beat Call of Duty Volumetric Military Detonation Choreography
  // (ZERO IcosahedronGeometry/SphereGeometry fireballs, ZERO orange jellyfish!)
  // -------------------------------------------------------------------------

  private spawnExplosion(position: THREE.Vector3, radius: number, intensity: number): void {
    const rig = this.explosionPool[this.explosionCursor];
    this.explosionCursor = (this.explosionCursor + 1) % MAX_EXPLOSIONS;

    const scaleBoost = Math.max(0.75, Math.min(1.45, intensity));
    rig.active = true;
    rig.origin.copy(position);
    rig.radius = Math.max(3.5, radius);
    rig.intensity = scaleBoost;
    rig.age = 0;
    rig.duration = 2.15 * Math.sqrt(scaleBoost);
    rig.seed = this.rng() * 100.0;
    rig.smokeSpawned = 0;
    rig.smokeTarget = 12;
    rig.smokeTimer = 0.14;
    rig.wispSpawned = 0;
    rig.wispTarget = 8;
    rig.wispTimer = 0.72;

    // --- BEAT 1 (0.00-0.26s): Blinding White-Gold HDR Ignition Core (rgb(5.8, 4.3, 2.0)) & Radial Concussive Shockring ---
    // Inner incandescent ignition flash nestled inside the petrol fireball -> drives genuine photographic UnrealBloomPass glow!
    this.spawnSpark({
      x: position.x,
      y: position.y + 0.72,
      z: position.z,
      vx: 0,
      vy: 1.4,
      vz: 0,
      gravity: 0,
      drag: 2.0,
      bounce: 0,
      life: 0.25,
      width: 2.8 * scaleBoost,
      baseLength: 2.8 * scaleBoost,
      stretch: 0,
      r: 5.8,
      g: 4.3,
      b: 2.0,
      rEnd: 3.1,
      gEnd: 1.45,
      bEnd: 0.35,
      alpha: 0.98,
      expDecay: 2.2,
    });
    // Secondary hot upper heart flash for vertical detonation bloom depth
    this.spawnSpark({
      x: position.x + (this.rng() - 0.5) * 0.28,
      y: position.y + 1.25 * scaleBoost,
      z: position.z + (this.rng() - 0.5) * 0.28,
      vx: 0,
      vy: 2.2,
      vz: 0,
      gravity: 0,
      drag: 2.2,
      bounce: 0,
      life: 0.21,
      width: 2.05 * scaleBoost,
      baseLength: 2.05 * scaleBoost,
      stretch: 0,
      r: 5.8,
      g: 4.3,
      b: 2.0,
      rEnd: 2.8,
      gEnd: 1.2,
      bEnd: 0.25,
      alpha: 0.94,
      expDecay: 2.5,
    });

    // Crisp expanding translucent radial concussive ground shockwave dust ring
    rig.dustSkirt.position.set(position.x, 0.03, position.z);
    rig.dustSkirt.rotation.y = this.rng() * Math.PI * 2;
    rig.dustSkirt.visible = true;
    rig.dustSkirtMat.uniforms.uSeed.value = rig.seed + 27.1;
    rig.dustSkirtMat.uniforms.uProgress.value = 0;

    // 14 fast-moving outward radial earthy damp-gravel shock-dust puffs kicking off sandbags & gravel (#5b544c, opacity 0.44)
    for (let i = 0; i < 14; i += 1) {
      const a = (i / 14) * Math.PI * 2 + (this.rng() - 0.5) * 0.28;
      const spd = (6.4 + this.rng() * 4.8) * Math.sqrt(scaleBoost);
      this.spawnSmoke({
        x: position.x + Math.cos(a) * (0.65 + this.rng() * 0.45),
        y: 0.22 + this.rng() * 0.24,
        z: position.z + Math.sin(a) * (0.65 + this.rng() * 0.45),
        vx: Math.cos(a) * spd,
        vy: 0.52 + this.rng() * 0.78,
        vz: Math.sin(a) * spd,
        drag: 2.35,
        buoyancy: 0.20,
        windFactor: 0.65,
        life: 1.35 + this.rng() * 0.65,
        startSize: (0.72 + this.rng() * 0.34) * scaleBoost,
        endSize: (2.25 + this.rng() * 0.80) * scaleBoost,
        r: 0.104,
        g: 0.087,
        b: 0.070,
        opacity: 0.44,
        hotGlow: i % 2 === 0 ? 0.34 : 0.0,
        hotGlowCutoff: 0.55,
        softness: 0.80,
      });
    }

    // --- BEAT 2 (0.00-0.95s): 40 Tightly Overlapping Curl-Eroded Volumetric Fire-Core & Ember Belly Sprites ---
    // Extended fire-core duration (0.62s) cooling organically: white-gold -> petrol orange -> crimson ember folds across frames 1-3!
    const rotAngle = this.rng() * Math.PI * 2;
    const ca = Math.cos(rotAngle);
    const sa = Math.sin(rotAngle);

    // 2A: 12 Inner blazing heart sprites (life ~0.62s, white-gold HDR heart -> roaring petrol orange -> crimson ember)
    for (let i = 0; i < 12; i += 1) {
      const a = (i / 12) * Math.PI * 2 + (this.rng() - 0.5) * 0.45;
      const rOff = (0.08 + this.rng() * 0.52) * scaleBoost;
      const ox = Math.cos(a) * rOff;
      const oz = Math.sin(a) * rOff;
      const rx = ox * ca - oz * sa;
      const rz = ox * sa + oz * ca;

      this.spawnFirePlume({
        x: position.x + rx,
        y: position.y + (0.16 + this.rng() * 1.05) * scaleBoost,
        z: position.z + rz,
        vx: Math.cos(a) * (1.0 + this.rng() * 1.5) * scaleBoost,
        vy: (3.0 + this.rng() * 2.8) * Math.sqrt(scaleBoost),
        vz: Math.sin(a) * (1.0 + this.rng() * 1.5) * scaleBoost,
        drag: 3.1,
        buoyancy: 2.1,
        delay: i < 5 ? 0.0 : 0.01 + this.rng() * 0.025,
        life: 0.56 + this.rng() * 0.12,
        startSize: (1.05 + this.rng() * 0.45) * scaleBoost,
        endSize: (2.45 + this.rng() * 0.80) * scaleBoost,
        heat: 0.92 + this.rng() * 0.08,
        aspectX: 0.86 + this.rng() * 0.28,
        aspectY: 1.06 + this.rng() * 0.34,
        coreBias: 0.9 + this.rng() * 0.1,
        opacity: 0.94,
      });
    }

    // 2B: 16 Rising asymmetric jagged flame-tongue sprites licking violently upward through the column (life ~0.62–0.74s)
    for (let i = 0; i < 16; i += 1) {
      const frac = i / 15;
      const a = i * 2.39996 + (this.rng() - 0.5) * 0.4;
      const rOff = (0.20 + (1.0 - frac * 0.42) * 0.85 * this.rng()) * scaleBoost;
      const ox = Math.cos(a) * rOff;
      const oz = Math.sin(a) * rOff;
      const rx = ox * ca - oz * sa;
      const rz = ox * sa + oz * ca;

      this.spawnFirePlume({
        x: position.x + rx,
        y: position.y + (0.45 + frac * 1.85 + this.rng() * 0.38) * scaleBoost,
        z: position.z + rz,
        vx: Math.cos(a) * (1.25 + this.rng() * 1.85) * scaleBoost,
        vy: (4.1 + frac * 2.6 + this.rng() * 2.2) * Math.sqrt(scaleBoost),
        vz: Math.sin(a) * (1.25 + this.rng() * 1.85) * scaleBoost,
        drag: 3.25,
        buoyancy: 2.35,
        delay: 0.012 + frac * 0.032,
        life: 0.58 + this.rng() * 0.16,
        startSize: (0.92 + this.rng() * 0.44) * scaleBoost,
        endSize: (2.25 + this.rng() * 0.82) * scaleBoost,
        heat: 0.74 + (1.0 - frac * 0.28) * 0.22,
        aspectX: 0.78 + this.rng() * 0.28,
        aspectY: 1.16 + this.rng() * 0.40,
        coreBias: 0.48 + (1.0 - frac) * 0.36,
        opacity: 0.90,
      });
    }

    // 2C: 12 Lingering molten-orange & crimson ember belly folds smoldering inside base of dark smoke column across frames 1-3!
    for (let i = 0; i < 12; i += 1) {
      const a = (i / 12) * Math.PI * 2 + 0.26 + (this.rng() - 0.5) * 0.42;
      const rOff = (0.42 + this.rng() * 0.78) * scaleBoost;
      this.spawnFirePlume({
        x: position.x + Math.cos(a) * rOff,
        y: position.y + (0.28 + this.rng() * 1.55) * scaleBoost,
        z: position.z + Math.sin(a) * rOff,
        vx: Math.cos(a) * (1.1 + this.rng() * 1.4) * scaleBoost,
        vy: (2.0 + this.rng() * 2.1) * Math.sqrt(scaleBoost),
        vz: Math.sin(a) * (1.1 + this.rng() * 1.4) * scaleBoost,
        drag: 2.9,
        buoyancy: 1.45,
        delay: 0.04 + this.rng() * 0.14,
        life: 0.74 + this.rng() * 0.34,
        startSize: (0.95 + this.rng() * 0.42) * scaleBoost,
        endSize: (2.35 + this.rng() * 0.78) * scaleBoost,
        heat: 0.54 + this.rng() * 0.20,
        aspectX: 0.92 + this.rng() * 0.26,
        aspectY: 0.96 + this.rng() * 0.32,
        coreBias: 0.12 + this.rng() * 0.18,
        opacity: 0.78,
      });
    }

    // --- BEAT 3 (0.10-2.4s): 40 Heavy Oily Military Charcoal-Black / Dark-Umber Oil-Soot Billows ---
    // Linear albedo strictly 0.032–0.072 warm-umber charcoal with rich molten-orange underside scatter through lower 40%!
    // 3A: 12 Lowest Blast-Core Collar Puffs (deep oily charcoal-umber 0.032–0.048 linear, glowing molten-orange underside!)
    for (let i = 0; i < 12; i += 1) {
      const a = (i / 12) * Math.PI * 2 + (this.rng() - 0.5) * 0.4;
      const rOff = (0.38 + this.rng() * 0.78) * scaleBoost;
      const soot = 0.032 + this.rng() * 0.016;
      this.spawnSmoke({
        x: position.x + Math.cos(a) * rOff,
        y: position.y + 0.18 + this.rng() * 0.65,
        z: position.z + Math.sin(a) * rOff,
        vx: Math.cos(a) * (1.6 + this.rng() * 1.6) * Math.sqrt(scaleBoost),
        vy: (1.7 + this.rng() * 1.5) * Math.sqrt(scaleBoost),
        vz: Math.sin(a) * (1.6 + this.rng() * 1.6) * Math.sqrt(scaleBoost),
        drag: 2.35,
        buoyancy: 0.72,
        windFactor: 0.74,
        life: 1.85 + this.rng() * 0.65,
        startSize: (1.2 + this.rng() * 0.45) * scaleBoost,
        endSize: (3.1 + this.rng() * 0.95) * scaleBoost,
        r: soot,
        g: soot * 0.93,
        b: soot * 0.86,
        opacity: 0.74 + this.rng() * 0.08,
        hotGlow: 1.05 + this.rng() * 0.35,
        hotGlowCutoff: 1.65,
        softness: 0.72 + this.rng() * 0.06,
      });
    }

    // 3B: 14 Cohesive Rising Central Charcoal-Umber Trunk Puffs (0.042–0.060 linear, heavy churning oil-soot billows)
    for (let i = 0; i < 14; i += 1) {
      const a = i * 2.39996 + (this.rng() - 0.5) * 0.4;
      const rOff = (0.16 + this.rng() * 0.70) * scaleBoost;
      const soot = 0.042 + this.rng() * 0.018;
      this.spawnSmoke({
        x: position.x + Math.cos(a) * rOff,
        y: position.y + (0.80 + this.rng() * 1.45) * scaleBoost,
        z: position.z + Math.sin(a) * rOff,
        vx: Math.cos(a) * (0.95 + this.rng() * 1.25) * Math.sqrt(scaleBoost),
        vy: (3.0 + this.rng() * 2.1) * Math.sqrt(scaleBoost),
        vz: Math.sin(a) * (0.95 + this.rng() * 1.25) * Math.sqrt(scaleBoost),
        drag: 1.85,
        buoyancy: 1.05,
        windFactor: 0.88,
        life: 2.0 + this.rng() * 0.75,
        startSize: (1.35 + this.rng() * 0.52) * scaleBoost,
        endSize: (3.55 + this.rng() * 1.05) * scaleBoost,
        r: soot,
        g: soot * 0.94,
        b: soot * 0.88,
        opacity: 0.70 + this.rng() * 0.08,
        hotGlow: i < 8 ? 0.78 - i * 0.06 : 0.0,
        hotGlowCutoff: 1.35,
        softness: 0.76 + this.rng() * 0.06,
      });
    }

    // 3C: 14 Billowing Upper Charcoal-Umber Mushroom Cap Puffs (0.054–0.072 linear, heavy military diesel-soot plume!)
    for (let i = 0; i < 14; i += 1) {
      const a = (i / 14) * Math.PI * 2 + (this.rng() - 0.5) * 0.45;
      const rOff = (0.28 + this.rng() * 1.0) * scaleBoost;
      const soot = 0.054 + this.rng() * 0.018;
      this.spawnSmoke({
        x: position.x + Math.cos(a) * rOff,
        y: position.y + (1.7 + this.rng() * 1.65) * scaleBoost,
        z: position.z + Math.sin(a) * rOff,
        vx: Math.cos(a) * (1.3 + this.rng() * 1.6) * Math.sqrt(scaleBoost),
        vy: (3.9 + this.rng() * 2.4) * Math.sqrt(scaleBoost),
        vz: Math.sin(a) * (1.3 + this.rng() * 1.6) * Math.sqrt(scaleBoost),
        drag: 1.7,
        buoyancy: 1.15,
        windFactor: 0.98,
        life: 2.15 + this.rng() * 0.82,
        startSize: (1.5 + this.rng() * 0.58) * scaleBoost,
        endSize: (3.95 + this.rng() * 1.2) * scaleBoost,
        r: soot,
        g: soot * 0.95,
        b: soot * 0.90,
        opacity: 0.66 + this.rng() * 0.08,
        hotGlow: i < 4 ? 0.28 : 0.0,
        hotGlowCutoff: 1.05,
        softness: 0.80 + this.rng() * 0.06,
      });
    }

    // --- BEAT 4 (0.02-1.90s): 64+ Velocity-Stretched Glowing Amber-Orange Ember Spark Trails (HDR 3.0, life 1.1–1.9s) ---
    const sparkCount = Math.min(80, Math.max(64, Math.round(64 * scaleBoost)));
    for (let i = 0; i < sparkCount; i += 1) {
      const theta = this.rng() * Math.PI * 2;
      const isSoaringEmber = i >= Math.floor(sparkCount * 0.62);
      const elev = isSoaringEmber ? 0.55 + this.rng() * 0.85 : 0.16 + this.rng() * 1.05;
      const speed = isSoaringEmber
        ? (6.5 + this.rng() * 7.5) * Math.sqrt(scaleBoost)
        : (11.5 + this.rng() * 12.8) * Math.sqrt(scaleBoost);
      const horiz = Math.cos(elev) * speed;

      this.spawnSpark({
        x: position.x + (this.rng() - 0.5) * 0.72,
        y: position.y + 0.35 + this.rng() * 0.95,
        z: position.z + (this.rng() - 0.5) * 0.72,
        vx: Math.cos(theta) * horiz,
        vy: Math.sin(elev) * speed + (isSoaringEmber ? 3.8 : 2.5),
        vz: Math.sin(theta) * horiz,
        gravity: isSoaringEmber ? -4.8 : -13.2,
        drag: isSoaringEmber ? 0.82 : 0.58,
        bounce: 0.48,
        life: 1.1 + this.rng() * 0.8,
        width: 0.020 + this.rng() * 0.012,
        baseLength: 0.32 + this.rng() * 0.18,
        stretch: 0.032,
        r: 3.05,
        g: 1.75,
        b: 0.42,
        rEnd: 2.25,
        gEnd: 0.58,
        bEnd: 0.06,
        alpha: 0.98,
      });
    }

    // Modest dark vertical gravel/dirt debris geyser (0.035-0.095m irregular chunks, ZERO oversized boulders!)
    const debrisCount = Math.min(40, Math.round(32 * scaleBoost));
    for (let i = 0; i < debrisCount; i += 1) {
      const theta = this.rng() * Math.PI * 2;
      const radialSpd = (1.8 + this.rng() * 4.2) * Math.sqrt(scaleBoost);
      const vy = (6.4 + this.rng() * 6.8) * Math.sqrt(scaleBoost);
      const kind = i % 3;
      const r = kind === 0 ? 0.055 : kind === 1 ? 0.11 : 0.18;
      const g = kind === 0 ? 0.052 : kind === 1 ? 0.105 : 0.17;
      const b = kind === 0 ? 0.048 : kind === 1 ? 0.098 : 0.155;

      this.spawnDebris(
        position.x + (this.rng() - 0.5) * 0.65,
        position.y + 0.22 + this.rng() * 0.55,
        position.z + (this.rng() - 0.5) * 0.65,
        Math.cos(theta) * radialSpd,
        vy,
        Math.sin(theta) * radialSpd,
        0.55 + this.rng() * 0.9,
        r,
        g,
        b,
      );
    }

    // --- BEAT 5 (Aftermath): Dramatic World Fire-Bounce Light (peak 54*scaleBoost, distance 24, decay 1.45, #ff8b2b, y+1.6) & Scorch Decal ---
    this.explosionLight.position.set(position.x, position.y + 1.6, position.z);
    this.explosionLightAge = 0;
    this.explosionLightDuration = 1.25 * scaleBoost;
    this.explosionLightPeak = 54.0 * scaleBoost;
    this.explosionLight.intensity = this.explosionLightPeak;

    this.placeGroundScorchDecal(position, (3.1 + this.rng() * 0.6) * scaleBoost);
  }

  // -------------------------------------------------------------------------
  // Custom NaN-Safe Shaders for Volumetric Military Explosions
  // -------------------------------------------------------------------------

  private createVolumetricFireMaterial(): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      uniforms: {
        uSmokeTex: { value: this.smokePuffTex },
        uNoiseTex: { value: this.noiseAtlas },
        uFlowTex: { value: this.flowmapTex },
        uTime: { value: 0 },
      },
      vertexShader: /* glsl */ `
        attribute vec4 aCenterSize; // xyz: world center, w: billboard scale
        attribute vec4 aFireParams; // x: rot, y: progress [0..1], z: heat [0..1], w: seed
        attribute vec4 aFireShape;  // x: aspectX, y: aspectY, z: coreBias, w: opacity

        varying vec2 vUv;
        varying vec2 vScreenLocal;
        varying vec4 vFireParams;
        varying vec4 vFireShape;

        void main() {
          vUv = uv;
          vFireParams = aFireParams;
          vFireShape = aFireShape;

          float size = aCenterSize.w;
          if (size <= 0.0001 || aFireShape.w <= 0.001 || aFireParams.y >= 0.998) {
            vScreenLocal = vec2(0.0);
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            return;
          }

          float rot = aFireParams.x;
          float c = cos(rot);
          float s = sin(rot);
          vec2 shaped = vec2(position.x * aFireShape.x, position.y * aFireShape.y);
          vec2 unitRot = vec2(
            shaped.x * c - shaped.y * s,
            shaped.x * s + shaped.y * c
          );
          vScreenLocal = unitRot;

          vec4 mvCenter = modelViewMatrix * vec4(aCenterSize.xyz, 1.0);
          mvCenter.xy += unitRot * size;
          gl_Position = projectionMatrix * mvCenter;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D uSmokeTex;
        uniform sampler2D uNoiseTex;
        uniform sampler2D uFlowTex;
        uniform float uTime;

        varying vec2 vUv;
        varying vec2 vScreenLocal;
        varying vec4 vFireParams;
        varying vec4 vFireShape;

        void main() {
          float t = clamp(vFireParams.y, 0.0, 1.0);
          if (t >= 0.998) discard;
          float heat = clamp(vFireParams.z, 0.1, 1.0);
          float seed = vFireParams.w;
          float coreBias = clamp(vFireShape.z, 0.0, 1.0);

          // 1. Divergence-free 2-phase curl-flowmap advection (violent boiling pyroclastic roll)
          vec2 flowUv = vUv * 1.45 + vec2(seed * 0.13, -t * 0.85);
          vec2 curl = texture2D(uFlowTex, flowUv).rg * 2.0 - 1.0;
          float fTime = uTime * 2.1 + seed * 0.37;
          float ph0 = fract(fTime);
          float ph1 = fract(fTime + 0.5);
          float phBlend = abs(ph0 * 2.0 - 1.0);

          // 2. 2-octave scrolled FBM + high-frequency flame-tongue shreds
          vec2 uvOct1 = vUv * 1.65 + vec2(seed * 0.19, -t * 1.35);
          vec2 uvOct2 = vUv * 3.45 + vec2(-seed * 0.27, -t * 2.55);
          vec4 n1 = mix(
            texture2D(uNoiseTex, uvOct1 + curl * (0.24 * ph0)),
            texture2D(uNoiseTex, uvOct1 + curl * (0.24 * ph1)),
            phBlend
          );
          vec4 n2 = mix(
            texture2D(uNoiseTex, uvOct2 + curl * (0.32 * ph0)),
            texture2D(uNoiseTex, uvOct2 + curl * (0.32 * ph1)),
            phBlend
          );

          float fbm2 = n1.r * 0.60 + n2.g * 0.25 + n2.b * 0.15;
          float shred = n2.b * 0.65 + n1.g * 0.35;

          // 3. Domain-warped sample of ragged multi-lobe cloud silhouette -> ZERO rounded balloon edges!
          vec2 warp = curl * (0.13 + t * 0.10) + (vec2(n1.r, n2.r) - 0.5) * 0.21;
          vec2 warpedUv = clamp(vUv + warp, vec2(0.01), vec2(0.99));
          vec4 puff = texture2D(uSmokeTex, warpedUv);

          vec2 warpedCentered = (warpedUv - 0.5) * 2.0;
          float rDist = length(warpedCentered);
          float radialCore = clamp(1.0 - rDist * 0.92, 0.0, 1.0);

          float field = puff.a * (0.62 + 0.84 * fbm2) + radialCore * shred * 0.34;
          float erode = 0.18 + smoothstep(0.18, 1.0, t) * 0.68;
          // Soft turbulent outer fire-to-smoke edge -> ZERO jagged hard-cutout ink borders!
          float mask = smoothstep(erode, erode + 0.25, field);

          float fadeIn = smoothstep(0.0, 0.045, t);
          float fadeOut = 1.0 - smoothstep(0.62, 1.0, t);
          float alpha = clamp(mask * fadeIn * fadeOut * vFireShape.w, 0.0, 0.95);
          if (alpha < 0.01) discard;

          // 4. Photographic Petrol Detonation Ramp:
          // Blinding HDR white-gold core rgb(5.8, 4.3, 2.0) -> roaring petrol orange -> crimson ember folds -> top-lit charcoal smoke!
          float coolCurve = smoothstep(0.10, 0.92, t);
          float flameFissure = n1.a * 0.28 + puff.g * 0.40 + shred * 0.22;
          float edgeCool = smoothstep(erode, erode + 0.36, field);
          float temp = clamp(
            (radialCore * 0.56 + flameFissure * 0.44) * edgeCool * heat * (1.42 - coolCurve * 1.10),
            0.0,
            1.0
          );

          // Volumetric top-left overcast lit dark-umber charcoal smoke collar (matches oil-soot smokeMaterial seamlessly!)
          float hemiLit = clamp(0.50 + vScreenLocal.y * 0.68 - vScreenLocal.x * 0.32, 0.0, 1.0);
          float skyLit = clamp(hemiLit * 0.56 + puff.r * 0.44, 0.0, 1.0);
          vec3 sootDark = vec3(0.022, 0.020, 0.019);
          vec3 sootTop = vec3(0.115, 0.110, 0.106);
          vec3 sootShell = mix(sootDark, sootTop, smoothstep(0.16, 0.86, skyLit));

          vec3 crimsonFold = vec3(1.25, 0.12, 0.014);    // Glowing crimson ember fold inside smoke base
          vec3 petrolOrange = vec3(3.15, 0.84, 0.075);   // Roaring petrol orange flame
          vec3 whiteGoldCore = vec3(5.8, 4.3, 2.0);      // Blinding white-gold HDR ignition core -> UnrealBloomPass!

          vec3 col = mix(sootShell, crimsonFold, smoothstep(0.16, 0.40, temp));
          col = mix(col, petrolOrange, smoothstep(0.40, 0.68, temp));
          float coreGate = smoothstep(0.66, 0.92, temp) * coreBias * (1.0 - smoothstep(0.22, 0.62, t));
          col = mix(col, whiteGoldCore, coreGate);

          col = clamp(max(col, vec3(0.0)), vec3(0.0), vec3(6.2));
          gl_FragColor = vec4(col, alpha);
        }
      `,
      transparent: true,
      depthWrite: false,
      blending: THREE.NormalBlending,
    });
  }

  private createDustShockSkirtMaterial(): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      uniforms: {
        uNoise: { value: this.noiseAtlas },
        uFlow: { value: this.flowmapTex },
        uProgress: { value: 0 },
        uSeed: { value: 0 },
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        varying float vLocalY;
        void main() {
          vUv = uv;
          vLocalY = position.y;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D uNoise;
        uniform sampler2D uFlow;
        uniform float uProgress;
        uniform float uSeed;
        varying vec2 vUv;
        varying float vLocalY;

        void main() {
          float t = clamp(uProgress, 0.0, 1.0);
          vec2 curl = (texture2D(uFlow, vec2(vUv.x * 3.0 + uSeed * 0.07, vUv.y * 1.4 - t * 0.6)).rg * 2.0 - 1.0) * 0.08;
          // Crisp radial concussive pressure front + billowing earthy damp-gravel dust streaks
          float radialStreak = texture2D(uNoise, vec2(vUv.x * 8.0 + uSeed * 0.11 + curl.x, vUv.y * 1.5 - t * 1.35 + curl.y)).g;
          float fbm = texture2D(uNoise, vec2(vUv.x * 4.0 - uSeed * 0.05 + curl.x, vUv.y * 2.0 - t * 0.85)).r;

          // Smooth radial + vertical alpha fade so shock skirt blends cleanly around sandbag base with zero harsh clipping!
          float innerFade = smoothstep(0.0, 0.30, vUv.y);
          float outerFade = 1.0 - smoothstep(0.58, 1.0, vUv.y);
          float vertFade = smoothstep(0.05, 0.22, vLocalY);
          float crestD = (vUv.y - 0.66) / 0.17;
          float shockCrest = exp(-(crestD * crestD)) * (0.64 + 0.42 * radialStreak);
          float wispyDensity =
            (innerFade * outerFade * (0.40 + 0.86 * radialStreak) * (0.62 + 0.48 * fbm) +
            shockCrest * 0.52) * vertFade;

          float env = smoothstep(0.0, 0.06, t) * (1.0 - smoothstep(0.32, 1.0, t));
          float alpha = clamp(wispyDensity * env * 0.44, 0.0, 0.44);
          if (alpha < 0.005) discard;

          // Earthy damp gravel grey-brown (#5b544c -> linear ~0.104, 0.087, 0.070) with warm blast bounce on inner lip
          vec3 dustEarth = vec3(0.135, 0.118, 0.100);
          vec3 dustShadow = vec3(0.056, 0.049, 0.042);
          vec3 col = mix(dustShadow, dustEarth, clamp(fbm * 0.52 + radialStreak * 0.34 + shockCrest * 0.28, 0.0, 1.0));
          float warmBounce = (1.0 - smoothstep(0.0, 0.48, vUv.y)) * (1.0 - smoothstep(0.05, 0.52, t));
          col += vec3(0.65, 0.22, 0.04) * warmBounce * 0.48;

          col = clamp(max(col, vec3(0.0)), vec3(0.0), vec3(0.95));
          gl_FragColor = vec4(col, alpha);
        }
      `,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.NormalBlending,
    });
  }

  // -------------------------------------------------------------------------
  // Spawn Helpers (Zero Allocation)
  // -------------------------------------------------------------------------

  private spawnFirePlume(cfg: {
    x: number;
    y: number;
    z: number;
    vx: number;
    vy: number;
    vz: number;
    drag: number;
    buoyancy: number;
    delay: number;
    life: number;
    startSize: number;
    endSize: number;
    heat: number;
    aspectX: number;
    aspectY: number;
    coreBias: number;
    opacity: number;
  }): FirePlumeParticle {
    const slot = this.firePool[this.fireCursor];
    this.fireCursor = (this.fireCursor + 1) % MAX_FIRE_SPRITES;

    slot.active = true;
    slot.pos.set(cfg.x, cfg.y, cfg.z);
    slot.vel.set(cfg.vx, cfg.vy, cfg.vz);
    slot.drag = cfg.drag;
    slot.buoyancy = cfg.buoyancy;
    slot.age = -cfg.delay;
    slot.delay = cfg.delay;
    slot.life = cfg.life;
    slot.startSize = cfg.startSize;
    slot.endSize = cfg.endSize;
    slot.rot = this.rng() * Math.PI * 2;
    slot.rotSpeed = (this.rng() - 0.5) * 2.2;
    slot.heat = cfg.heat;
    slot.seed = this.rng() * 47.0;
    slot.aspectX = cfg.aspectX;
    slot.aspectY = cfg.aspectY;
    slot.coreBias = cfg.coreBias;
    slot.opacity = cfg.opacity;
    return slot;
  }

  private spawnMuzzleFlash(
    pos: THREE.Vector3,
    dir: THREE.Vector3,
    isPlayer: boolean,
    scale: number,
  ): void {
    let slot: MuzzleFlashSlot;
    if (isPlayer) {
      slot = this.flashPool[0];
    } else {
      slot = this.flashPool[this.flashCursor];
      this.flashCursor = 1 + (this.flashCursor % (MAX_FLASHES - 1));
    }

    slot.active = true;
    slot.age = 0;
    slot.life = isPlayer ? 0.088 : 0.095;
    slot.baseScale = scale * (0.92 + this.rng() * 0.20);

    slot.mesh.position.copy(pos);
    if (dir.z < -0.999) {
      this.tmpQuatA.setFromAxisAngle(WORLD_UP, Math.PI);
    } else {
      this.tmpQuatA.setFromUnitVectors(LOCAL_Z, dir);
    }
    this.tmpQuatB.setFromAxisAngle(LOCAL_Z, this.rng() * Math.PI * 2);
    slot.mesh.quaternion.copy(this.tmpQuatA).multiply(this.tmpQuatB);
    slot.mesh.scale.setScalar(slot.baseScale);
    slot.mesh.visible = true;

    slot.material.uniforms.uProgress.value = 0.0;
    slot.material.uniforms.uHdrPeak.value = isPlayer ? 4.2 : 3.4;
    slot.material.uniforms.uSeed.value = this.rng() * 17.3;
  }

  private spawnTracer(
    start: THREE.Vector3,
    end: THREE.Vector3,
    isPlayer: boolean,
    speed: number,
    streakLength: number,
    width: number,
  ): number {
    this.tmpVecC.subVectors(end, start);
    const dist = this.tmpVecC.length();
    if (dist < 0.2) return -1;

    const idx = this.tracerCursor;
    this.tracerCursor = (this.tracerCursor + 1) % MAX_TRACERS;
    const slot = this.tracerPool[idx];

    slot.active = true;
    slot.start.copy(start);
    slot.end.copy(end);
    slot.dir.copy(this.tmpVecC).multiplyScalar(1 / dist);
    slot.totalDist = dist;
    slot.traveled = isPlayer ? Math.min(dist * 0.42, 3.2) : Math.min(dist * 0.24, 2.6);
    slot.speed = speed;
    slot.streakLength = Math.min(streakLength, Math.max(0.85, dist * 0.80));
    slot.width = width;
    slot.isPlayer = isPlayer;
    slot.spawnStamp = this.vfxClock;

    if (isPlayer) {
      // Unmistakable hot white-gold HDR supersonic player tracer rgb(4.8, 3.3, 1.35)
      slot.r = 4.8;
      slot.g = 3.3;
      slot.b = 1.35;
    } else {
      // Sharp blazing orange-red hostile tracer
      slot.r = 3.6;
      slot.g = 0.85;
      slot.b = 0.18;
    }

    return idx;
  }

  private spawnShellCasing(pos: THREE.Vector3, dir: THREE.Vector3): void {
    const slot = this.casingPool[this.casingCursor];
    this.casingCursor = (this.casingCursor + 1) % MAX_CASINGS;

    this.tmpVecC.copy(dir);
    if (this.tmpVecC.lengthSq() < 1e-4) this.tmpVecC.set(1, 0.4, 0);
    else this.tmpVecC.normalize();

    const ejectSpeed = 2.3 + this.rng() * 0.9;
    slot.active = true;
    slot.pos.copy(pos);
    slot.vel.set(
      this.tmpVecC.x * ejectSpeed + (this.rng() - 0.5) * 0.35,
      this.tmpVecC.y * ejectSpeed + 1.05 + this.rng() * 0.55,
      this.tmpVecC.z * ejectSpeed + (this.rng() - 0.5) * 0.35,
    );
    slot.rot.set(this.rng() * 6.28, this.rng() * 6.28, this.rng() * 6.28);
    const sgnX = this.rng() < 0.5 ? -1 : 1;
    const sgnY = this.rng() < 0.5 ? -1 : 1;
    const sgnZ = this.rng() < 0.5 ? -1 : 1;
    slot.angVel.set(
      sgnX * (20 + this.rng() * 14),
      sgnY * (22 + this.rng() * 14),
      sgnZ * (18 + this.rng() * 12),
    );
    slot.age = 0;
    slot.life = 2.6 + this.rng() * 0.6;
    slot.bounces = 0;
  }

  private spawnDebris(
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    scale: number,
    r: number,
    g: number,
    b: number,
  ): void {
    const idx = this.debrisCursor;
    this.debrisCursor = (this.debrisCursor + 1) % MAX_DEBRIS;
    const slot = this.debrisPool[idx];

    slot.active = true;
    slot.pos.set(x, y, z);
    slot.vel.set(vx, vy, vz);
    slot.rot.set(this.rng() * 6.28, this.rng() * 6.28, this.rng() * 6.28);
    slot.angVel.set(
      (this.rng() - 0.5) * 18,
      (this.rng() - 0.5) * 18,
      (this.rng() - 0.5) * 18,
    );
    slot.scale = scale;
    slot.age = 0;
    slot.life = 1.4 + this.rng() * 1.15;
    slot.gravity = -17.2;
    slot.bounces = 0;
    slot.r = r;
    slot.g = g;
    slot.b = b;

    this.tmpColor.setRGB(r, g, b);
    this.debrisMesh.setColorAt(idx, this.tmpColor);
    if (this.debrisMesh.instanceColor) this.debrisMesh.instanceColor.needsUpdate = true;
  }

  private spawnSplinter(
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    scale: number,
  ): void {
    const slot = this.splinterPool[this.splinterCursor];
    this.splinterCursor = (this.splinterCursor + 1) % MAX_SPLINTERS;

    slot.active = true;
    slot.pos.set(x, y, z);
    slot.vel.set(vx, vy, vz);
    slot.rot.set(this.rng() * 6.28, this.rng() * 6.28, this.rng() * 6.28);
    slot.angVel.set(
      (this.rng() - 0.5) * 20,
      (this.rng() - 0.5) * 20,
      (this.rng() - 0.5) * 20,
    );
    slot.scale = scale;
    slot.age = 0;
    slot.life = 1.3 + this.rng() * 1.0;
    slot.gravity = -14.8;
    slot.bounces = 0;
  }

  private spawnSmoke(cfg: {
    x: number;
    y: number;
    z: number;
    vx: number;
    vy: number;
    vz: number;
    drag: number;
    buoyancy: number;
    windFactor: number;
    life: number;
    startSize: number;
    endSize: number;
    r: number;
    g: number;
    b: number;
    opacity: number;
    hotGlow: number;
    hotGlowCutoff?: number;
    softness: number;
  }): SmokeParticle {
    const slot = this.smokePool[this.smokeCursor];
    this.smokeCursor = (this.smokeCursor + 1) % MAX_SMOKE;

    slot.active = true;
    slot.pos.set(cfg.x, cfg.y, cfg.z);
    slot.vel.set(cfg.vx, cfg.vy, cfg.vz);
    slot.drag = cfg.drag;
    slot.buoyancy = cfg.buoyancy;
    slot.windFactor = cfg.windFactor;
    slot.age = 0;
    slot.life = cfg.life;
    slot.startSize = cfg.startSize;
    slot.endSize = cfg.endSize;
    slot.rot = this.rng() * Math.PI * 2;
    slot.rotSpeed = (this.rng() - 0.5) * 1.1;
    slot.r = cfg.r;
    slot.g = cfg.g;
    slot.b = cfg.b;
    slot.opacity = cfg.opacity;
    slot.hotGlow = cfg.hotGlow;
    slot.hotGlowCutoff = cfg.hotGlowCutoff ?? 0.36;
    slot.softness = cfg.softness;
    return slot;
  }

  private spawnSpark(cfg: {
    x: number;
    y: number;
    z: number;
    vx: number;
    vy: number;
    vz: number;
    gravity: number;
    drag: number;
    bounce: number;
    life: number;
    width: number;
    baseLength: number;
    stretch: number;
    r: number;
    g: number;
    b: number;
    rEnd: number;
    gEnd: number;
    bEnd: number;
    alpha: number;
    expDecay?: number;
  }): SparkParticle {
    const slot = this.sparkPool[this.sparkCursor];
    this.sparkCursor = (this.sparkCursor + 1) % MAX_SPARKS;

    slot.active = true;
    slot.pos.set(cfg.x, cfg.y, cfg.z);
    slot.vel.set(cfg.vx, cfg.vy, cfg.vz);
    slot.gravity = cfg.gravity;
    slot.drag = cfg.drag;
    slot.bounce = cfg.bounce;
    slot.age = 0;
    slot.life = cfg.life;
    slot.width = cfg.width;
    slot.baseLength = cfg.baseLength;
    slot.stretch = cfg.stretch;
    slot.r = cfg.r;
    slot.g = cfg.g;
    slot.b = cfg.b;
    slot.rEnd = cfg.rEnd;
    slot.gEnd = cfg.gEnd;
    slot.bEnd = cfg.bEnd;
    slot.alpha = cfg.alpha;
    slot.expDecay = cfg.expDecay ?? 0;
    return slot;
  }

  private placeBulletHoleDecal(point: THREE.Vector3, normal: THREE.Vector3, radius: number): void {
    const idx = this.bulletHoleCursor;
    this.bulletHoleCursor = (this.bulletHoleCursor + 1) % MAX_BULLET_HOLES;

    this.tmpVecC.copy(point).addScaledVector(normal, 0.009);
    if (normal.z < -0.999) {
      this.tmpQuatA.setFromAxisAngle(WORLD_UP, Math.PI);
    } else {
      this.tmpQuatA.setFromUnitVectors(LOCAL_Z, normal);
    }
    this.tmpQuatB.setFromAxisAngle(LOCAL_Z, this.rng() * Math.PI * 2);
    this.tmpQuatA.multiply(this.tmpQuatB);

    const diameter = radius * 2.0;
    this.tmpScale.set(diameter, diameter, 1.0);
    this.tmpMat.compose(this.tmpVecC, this.tmpQuatA, this.tmpScale);
    this.bulletHoleMesh.setMatrixAt(idx, this.tmpMat);
    this.bulletHoleMesh.instanceMatrix.needsUpdate = true;
  }

  private placeGroundScorchDecal(position: THREE.Vector3, radius: number): void {
    const idx = this.scorchCursor;
    this.scorchCursor = (this.scorchCursor + 1) % MAX_SCORCHES;

    this.tmpVecC.set(position.x, 0.022, position.z);
    this.tmpQuatA.setFromAxisAngle(WORLD_X, -Math.PI * 0.5);
    this.tmpQuatB.setFromAxisAngle(LOCAL_Z, this.rng() * Math.PI * 2);
    this.tmpQuatA.multiply(this.tmpQuatB);

    const diameter = radius * 2.0;
    this.tmpScale.set(diameter, diameter, 1.0);
    this.tmpMat.compose(this.tmpVecC, this.tmpQuatA, this.tmpScale);
    this.scorchMesh.setMatrixAt(idx, this.tmpMat);
    this.scorchMesh.instanceMatrix.needsUpdate = true;
  }

  // -------------------------------------------------------------------------
  // Per-Frame Simulation Updates (Zero Allocation)
  // -------------------------------------------------------------------------

  private updateMuzzleFlashes(dt: number): void {
    for (const slot of this.flashPool) {
      if (!slot.active) continue;
      slot.age += dt;
      if (slot.age >= slot.life) {
        slot.active = false;
        slot.mesh.visible = false;
        continue;
      }
      const p = slot.age / slot.life;
      slot.material.uniforms.uProgress.value = p;
      const expand = 0.88 + 0.24 * (1 - Math.pow(1 - p, 3));
      slot.mesh.scale.setScalar(slot.baseScale * expand);
    }
  }

  private updateTracers(dt: number): void {
    let anyDirty = false;
    for (let i = 0; i < MAX_TRACERS; i += 1) {
      const slot = this.tracerPool[i];
      if (!slot.active) continue;
      anyDirty = true;

      slot.traveled += slot.speed * dt;
      if (slot.traveled - slot.streakLength > slot.totalDist) {
        slot.active = false;
        this.tracerMesh.setMatrixAt(i, this.zeroMat);
        this.tracerColorAttr.setW(i, 0);
      }
    }
    if (anyDirty) {
      this.syncTracerInstances();
    }
  }

  private syncTracerInstances(): void {
    for (let i = 0; i < MAX_TRACERS; i += 1) {
      const slot = this.tracerPool[i];
      if (!slot.active) continue;

      const headDist = Math.min(slot.traveled, slot.totalDist);
      const tailDist = Math.max(0, slot.traveled - slot.streakLength);
      const segLen = headDist - tailDist;
      if (segLen <= 0.04) {
        this.tracerMesh.setMatrixAt(i, this.zeroMat);
        this.tracerColorAttr.setW(i, 0);
        continue;
      }

      this.tmpVecC.copy(slot.start).addScaledVector(slot.dir, headDist);
      if (slot.dir.z < -0.999) {
        this.tmpQuatA.setFromAxisAngle(WORLD_UP, Math.PI);
      } else {
        this.tmpQuatA.setFromUnitVectors(LOCAL_Z, slot.dir);
      }
      this.tmpScale.set(slot.width, slot.width, segLen);
      this.tmpMat.compose(this.tmpVecC, this.tmpQuatA, this.tmpScale);
      this.tracerMesh.setMatrixAt(i, this.tmpMat);

      const alpha = Math.min(1.0, segLen / Math.max(0.35, slot.streakLength * 0.45));
      this.tracerColorAttr.setXYZW(i, slot.r, slot.g, slot.b, alpha);
    }
    this.tracerMesh.instanceMatrix.needsUpdate = true;
    this.tracerColorAttr.needsUpdate = true;
  }

  private updateExplosions(dt: number, _elapsed: number): void {
    for (let eIdx = 0; eIdx < MAX_EXPLOSIONS; eIdx += 1) {
      const rig = this.explosionPool[eIdx];
      if (!rig.active) continue;

      rig.age += dt;

      // Beat 1: Expanding translucent radial concussive ground shockwave dust skirt
      const tSkirt = rig.age / (0.78 * Math.sqrt(rig.intensity));
      if (tSkirt < 1.0) {
        const skirtEase = 1.0 - Math.pow(1.0 - tSkirt, 2.3);
        const skirtRadius = 0.85 + rig.radius * 0.96 * skirtEase;
        rig.dustSkirt.scale.set(skirtRadius, 0.85 + skirtEase * 0.52, skirtRadius);
        rig.dustSkirtMat.uniforms.uProgress.value = tSkirt;
        rig.dustSkirt.visible = true;
      } else {
        rig.dustSkirt.visible = false;
      }

      // Beat 3b: Cohesive heavy oily charcoal-umber stem feed puffs (0.038–0.064 linear, warm molten underside scatter)
      if (rig.smokeSpawned < rig.smokeTarget && rig.age < 0.95) {
        rig.smokeTimer -= dt;
        while (rig.smokeTimer <= 0 && rig.smokeSpawned < rig.smokeTarget) {
          rig.smokeTimer += 0.068;
          rig.smokeSpawned += 1;
          const frac = rig.smokeSpawned / rig.smokeTarget;
          const a = this.rng() * Math.PI * 2;
          const offsetR = (0.20 + this.rng() * 0.68) * rig.intensity;
          const soot = 0.038 + this.rng() * 0.026;

          this.spawnSmoke({
            x: rig.origin.x + Math.cos(a) * offsetR,
            y: rig.origin.y + 0.35 + frac * 1.25 * rig.intensity,
            z: rig.origin.z + Math.sin(a) * offsetR,
            vx: Math.cos(a) * (0.80 + this.rng() * 1.0) + 0.25,
            vy: (2.3 + this.rng() * 1.8) * Math.sqrt(rig.intensity),
            vz: Math.sin(a) * (0.80 + this.rng() * 1.0) + 0.1,
            drag: 1.45,
            buoyancy: 0.90,
            windFactor: 0.95,
            life: 1.95 + this.rng() * 0.72,
            startSize: (1.2 + this.rng() * 0.48) * rig.intensity,
            endSize: (3.5 + this.rng() * 1.15) * rig.intensity,
            r: soot,
            g: soot * 0.94,
            b: soot * 0.88,
            opacity: 0.66 + this.rng() * 0.08,
            hotGlow: frac < 0.55 ? 0.72 * (1.0 - frac * 0.7) : 0.0,
            hotGlowCutoff: 1.15,
            softness: 0.76 + this.rng() * 0.06,
          });
        }
      }

      // Beat 5: Dark charcoal-umber aftermath tendrils lazily rising from scorched crater (0.050–0.072 linear)
      if (rig.wispSpawned < rig.wispTarget && rig.age >= 0.72) {
        rig.wispTimer -= dt;
        while (rig.wispTimer <= 0 && rig.wispSpawned < rig.wispTarget) {
          rig.wispTimer += 0.14;
          rig.wispSpawned += 1;
          const a = this.rng() * Math.PI * 2;
          const offsetR = (0.28 + this.rng() * 0.90) * rig.intensity;
          const ash = 0.050 + this.rng() * 0.022;

          this.spawnSmoke({
            x: rig.origin.x + Math.cos(a) * offsetR,
            y: rig.origin.y + 0.28,
            z: rig.origin.z + Math.sin(a) * offsetR,
            vx: (this.rng() - 0.5) * 0.5 + 0.3,
            vy: 1.25 + this.rng() * 0.85,
            vz: (this.rng() - 0.5) * 0.5 + 0.15,
            drag: 0.95,
            buoyancy: 0.50,
            windFactor: 1.2,
            life: 1.65 + this.rng() * 0.72,
            startSize: (0.85 + this.rng() * 0.38) * rig.intensity,
            endSize: (2.6 + this.rng() * 0.85) * rig.intensity,
            r: ash,
            g: ash * 0.95,
            b: ash * 0.90,
            opacity: 0.46,
            hotGlow: 0.0,
            softness: 0.84,
          });
        }
      }

      if (tSkirt >= 1.0 && rig.smokeSpawned >= rig.smokeTarget && rig.wispSpawned >= rig.wispTarget) {
        rig.active = false;
      }
    }
  }

  private updateFirePlumes(dt: number): void {
    for (let i = 0; i < MAX_FIRE_SPRITES; i += 1) {
      const f = this.firePool[i];
      if (!f.active) {
        this.fireCenterSizeAttr.setW(i, 0);
        this.fireShapeAttr.setW(i, 0);
        continue;
      }

      f.age += dt;
      if (f.age < 0) {
        this.fireCenterSizeAttr.setW(i, 0);
        this.fireShapeAttr.setW(i, 0);
        continue;
      }
      if (f.age >= f.life) {
        f.active = false;
        this.fireCenterSizeAttr.setW(i, 0);
        this.fireShapeAttr.setW(i, 0);
        continue;
      }

      const damp = Math.exp(-f.drag * dt);
      f.vel.x *= damp;
      f.vel.z *= damp;
      f.vel.y = f.vel.y * damp + f.buoyancy * dt;
      f.pos.addScaledVector(f.vel, dt);
      if (f.pos.y < 0.22) {
        f.pos.y = 0.22;
      }
      f.rot += f.rotSpeed * dt;

      const prog = Math.min(1, f.age / f.life);
      // Fast explosive Sedov-Taylor puff-out then roiling buoyancy expansion
      const grow = 1.0 - Math.pow(1.0 - prog, 3.4);
      const size = f.startSize + (f.endSize - f.startSize) * grow;

      this.fireCenterSizeAttr.setXYZW(i, f.pos.x, f.pos.y, f.pos.z, size);
      this.fireParamsAttr.setXYZW(i, f.rot, prog, f.heat, f.seed);
      this.fireShapeAttr.setXYZW(i, f.aspectX, f.aspectY, f.coreBias, f.opacity);
    }

    this.fireCenterSizeAttr.needsUpdate = true;
    this.fireParamsAttr.needsUpdate = true;
    this.fireShapeAttr.needsUpdate = true;
  }

  private updateSmoke(dt: number, elapsed: number): void {
    const windX = 0.75 + Math.sin(elapsed * 0.35) * 0.25;
    const windZ = 0.32 + Math.cos(elapsed * 0.28) * 0.18;

    for (let i = 0; i < MAX_SMOKE; i += 1) {
      const p = this.smokePool[i];
      if (!p.active) continue;

      p.age += dt;
      if (p.age >= p.life) {
        p.active = false;
        continue;
      }

      const damp = Math.exp(-p.drag * dt);
      p.vel.x = p.vel.x * damp + windX * p.windFactor * dt * 0.55;
      p.vel.y = p.vel.y * damp + p.buoyancy * dt;
      p.vel.z = p.vel.z * damp + windZ * p.windFactor * dt * 0.55;

      p.pos.addScaledVector(p.vel, dt);
      if (p.pos.y < 0.14) {
        p.pos.y = 0.14;
        if (p.vel.y < 0) p.vel.y *= -0.15;
      }
      p.rot += p.rotSpeed * dt;
    }

    this.syncSmokeAttributes();
  }

  private syncSmokeAttributes(): void {
    for (let i = 0; i < MAX_SMOKE; i += 1) {
      const p = this.smokePool[i];
      if (!p.active) {
        this.smokeCenterSizeAttr.setW(i, 0);
        this.smokeColorAlphaAttr.setW(i, 0);
        continue;
      }
      const prog = Math.min(1, p.age / p.life);
      const grow = 1.0 - Math.pow(1.0 - prog, 2.0);
      const size = p.startSize + (p.endSize - p.startSize) * grow;

      // Organic physical ember-glow decay across base of rising smoke column
      const activeHotGlow =
        p.hotGlow > 0 && p.age < p.hotGlowCutoff
          ? p.hotGlow * Math.pow(1.0 - p.age / p.hotGlowCutoff, 1.5)
          : 0.0;

      this.smokeCenterSizeAttr.setXYZW(i, p.pos.x, p.pos.y, p.pos.z, size);
      this.smokeColorAlphaAttr.setXYZW(i, p.r, p.g, p.b, p.opacity);
      this.smokeParamsAttr.setXYZW(i, p.rot, prog, activeHotGlow, p.softness);
    }
    this.smokeCenterSizeAttr.needsUpdate = true;
    this.smokeColorAlphaAttr.needsUpdate = true;
    this.smokeParamsAttr.needsUpdate = true;
  }

  private updateSparks(dt: number): void {
    for (let i = 0; i < MAX_SPARKS; i += 1) {
      const s = this.sparkPool[i];
      if (!s.active) {
        this.sparkColorAttr.setW(i, 0);
        this.sparkDimsAttr.setX(i, 0);
        continue;
      }

      s.age += dt;
      if (s.age >= s.life) {
        s.active = false;
        this.sparkColorAttr.setW(i, 0);
        this.sparkDimsAttr.setX(i, 0);
        continue;
      }

      const damp = s.drag > 0 ? Math.exp(-s.drag * dt) : 1;
      s.vel.x *= damp;
      s.vel.z *= damp;
      s.vel.y = s.vel.y * damp + s.gravity * dt;
      s.pos.addScaledVector(s.vel, dt);

      if (s.bounce > 0 && s.pos.y < 0.03) {
        s.pos.y = 0.03;
        s.vel.y = Math.abs(s.vel.y) * s.bounce;
        s.vel.x *= 0.72;
        s.vel.z *= 0.72;
      }

      const prog = s.age / s.life;
      const fade = s.expDecay > 0 ? Math.exp(-prog * s.expDecay) * (1.0 - prog) : 1.0 - prog * prog;
      const r = s.r + (s.rEnd - s.r) * prog;
      const g = s.g + (s.gEnd - s.g) * prog;
      const b = s.b + (s.bEnd - s.b) * prog;

      this.sparkOriginAttr.setXYZ(i, s.pos.x, s.pos.y, s.pos.z);
      this.sparkVelAttr.setXYZ(i, s.vel.x, s.vel.y, s.vel.z);
      this.sparkColorAttr.setXYZW(i, r, g, b, s.alpha * fade);
      this.sparkDimsAttr.setXYZ(i, s.width * (0.65 + 0.35 * fade), s.baseLength, s.stretch);
    }

    this.sparkOriginAttr.needsUpdate = true;
    this.sparkVelAttr.needsUpdate = true;
    this.sparkColorAttr.needsUpdate = true;
    this.sparkDimsAttr.needsUpdate = true;
  }

  private updateShellCasings(dt: number): void {
    let anyActive = false;
    for (let i = 0; i < MAX_CASINGS; i += 1) {
      const c = this.casingPool[i];
      if (!c.active) continue;
      anyActive = true;

      c.age += dt;
      if (c.age >= c.life) {
        c.active = false;
        this.casingMesh.setMatrixAt(i, this.zeroMat);
        continue;
      }

      if (c.bounces < 4) {
        c.vel.y -= 14.5 * dt;
        c.pos.addScaledVector(c.vel, dt);
        c.rot.x += c.angVel.x * dt;
        c.rot.y += c.angVel.y * dt;
        c.rot.z += c.angVel.z * dt;

        if (c.pos.y < 0.014) {
          c.pos.y = 0.014;
          c.bounces += 1;
          c.vel.y = Math.abs(c.vel.y) * 0.42;
          c.vel.x *= 0.56;
          c.vel.z *= 0.56;
          c.angVel.multiplyScalar(0.55);
          if (c.bounces >= 3 && Math.abs(c.vel.y) < 0.35) {
            c.vel.set(0, 0, 0);
            c.angVel.set(0, 0, 0);
            c.rot.x = 0;
            c.rot.z = 0;
            c.bounces = 4;
          }
        }
      }

      const shrink = c.age > c.life - 0.35 ? Math.max(0.001, (c.life - c.age) / 0.35) : 1.0;
      this.tmpQuatA.setFromEuler(c.rot);
      this.tmpScale.setScalar(shrink);
      this.tmpMat.compose(c.pos, this.tmpQuatA, this.tmpScale);
      this.casingMesh.setMatrixAt(i, this.tmpMat);
    }

    if (anyActive) {
      this.casingMesh.instanceMatrix.needsUpdate = true;
    }
  }

  private updateDebris(dt: number): void {
    let anyActive = false;
    for (let i = 0; i < MAX_DEBRIS; i += 1) {
      const d = this.debrisPool[i];
      if (!d.active) continue;
      anyActive = true;

      d.age += dt;
      if (d.age >= d.life) {
        d.active = false;
        this.debrisMesh.setMatrixAt(i, this.zeroMat);
        continue;
      }

      d.vel.y += d.gravity * dt;
      d.pos.addScaledVector(d.vel, dt);
      d.rot.x += d.angVel.x * dt;
      d.rot.y += d.angVel.y * dt;
      d.rot.z += d.angVel.z * dt;

      if (d.pos.y < 0.03) {
        d.pos.y = 0.03;
        d.bounces += 1;
        d.vel.y = Math.abs(d.vel.y) * 0.36;
        d.vel.x *= 0.62;
        d.vel.z *= 0.62;
        d.angVel.multiplyScalar(0.6);
      }

      const fade = d.age > d.life - 0.3 ? Math.max(0.001, (d.life - d.age) / 0.3) : 1.0;
      this.tmpQuatA.setFromEuler(d.rot);
      this.tmpScale.setScalar(d.scale * fade);
      this.tmpMat.compose(d.pos, this.tmpQuatA, this.tmpScale);
      this.debrisMesh.setMatrixAt(i, this.tmpMat);
    }

    if (anyActive) {
      this.debrisMesh.instanceMatrix.needsUpdate = true;
    }
  }

  private updateSplinters(dt: number): void {
    let anyActive = false;
    for (let i = 0; i < MAX_SPLINTERS; i += 1) {
      const d = this.splinterPool[i];
      if (!d.active) continue;
      anyActive = true;

      d.age += dt;
      if (d.age >= d.life) {
        d.active = false;
        this.splinterMesh.setMatrixAt(i, this.zeroMat);
        continue;
      }

      d.vel.y += d.gravity * dt;
      d.pos.addScaledVector(d.vel, dt);
      d.rot.x += d.angVel.x * dt;
      d.rot.y += d.angVel.y * dt;
      d.rot.z += d.angVel.z * dt;

      if (d.pos.y < 0.025) {
        d.pos.y = 0.025;
        d.vel.y = Math.abs(d.vel.y) * 0.3;
        d.vel.x *= 0.58;
        d.vel.z *= 0.58;
        d.angVel.multiplyScalar(0.55);
      }

      const fade = d.age > d.life - 0.3 ? Math.max(0.001, (d.life - d.age) / 0.3) : 1.0;
      this.tmpQuatA.setFromEuler(d.rot);
      this.tmpScale.setScalar(d.scale * fade);
      this.tmpMat.compose(d.pos, this.tmpQuatA, this.tmpScale);
      this.splinterMesh.setMatrixAt(i, this.tmpMat);
    }

    if (anyActive) {
      this.splinterMesh.instanceMatrix.needsUpdate = true;
    }
  }

  private updateLights(dt: number, elapsed: number, reducedMotion: boolean): void {
    // 1. Warm muzzle flash firelight bounce (88ms burst-matched decay -> illuminates handguard, receiver, sandbags & ground)
    if (this.muzzleLightTimer > 0) {
      this.muzzleLightTimer = Math.max(0, this.muzzleLightTimer - dt);
      const frac = Math.min(1, this.muzzleLightTimer / 0.088);
      this.muzzleLight.intensity =
        this.muzzleLightPeak * Math.pow(frac, 1.35) * (reducedMotion ? 0.5 : 1.0);
    } else if (this.muzzleLight.intensity > 0) {
      this.muzzleLight.intensity = 0;
    }

    // 2. Explosion dramatic warm orange world bounce light across sandbags, JLTV, barriers, gravel, house & M4A1
    if (this.explosionLightAge < this.explosionLightDuration) {
      this.explosionLightAge += dt;
      const t = Math.min(1, this.explosionLightAge / this.explosionLightDuration);
      const decay = Math.pow(1 - t, 1.9);
      const flicker = reducedMotion
        ? 1.0
        : 0.90 + 0.10 * Math.sin(elapsed * 42.0) * Math.cos(elapsed * 27.0);
      this.explosionLight.intensity = this.explosionLightPeak * decay * flicker;
    } else if (this.explosionLight.intensity > 0) {
      this.explosionLight.intensity = 0;
    }

    // 3. Phase 3 Red LZ smoke flare light
    if (this.lzFlareActive) {
      const sizzle = reducedMotion
        ? 1.0
        : 0.84 + 0.16 * Math.sin(elapsed * 34.0 + 0.7) * Math.cos(elapsed * 19.0);
      this.flareLight.intensity = 4.2 * sizzle;
    } else if (this.flareLight.intensity > 0) {
      this.flareLight.intensity = 0;
    }
  }

  private updateAtmosphericEmitters(dt: number, reducedMotion: boolean): void {
    // Faint dark diesel smoke wisps curling off the wrecked armored JLTV hood
    this.dieselTimer -= dt;
    if (this.dieselTimer <= 0) {
      this.dieselTimer = reducedMotion ? 0.45 : 0.25 + this.rng() * 0.12;
      this.spawnSmoke({
        x: JLTV_HOOD_POS.x + (this.rng() - 0.5) * 0.32,
        y: JLTV_HOOD_POS.y + 0.05,
        z: JLTV_HOOD_POS.z + (this.rng() - 0.5) * 0.32,
        vx: 0.28 + (this.rng() - 0.5) * 0.25,
        vy: 0.95 + this.rng() * 0.45,
        vz: 0.14 + (this.rng() - 0.5) * 0.22,
        drag: 0.65,
        buoyancy: 0.38,
        windFactor: 1.25,
        life: 2.8 + this.rng() * 1.1,
        startSize: 0.28,
        endSize: 1.55,
        r: 0.055,
        g: 0.06,
        b: 0.068,
        opacity: 0.38,
        hotGlow: 0,
        softness: 0.72,
      });
    }

    // Phase 3 Red Extraction LZ Smoke Flare column & sizzling crimson ground sparks
    if (this.lzFlareActive) {
      this.lzSmokeTimer -= dt;
      if (this.lzSmokeTimer <= 0) {
        this.lzSmokeTimer = reducedMotion ? 0.18 : 0.095;
        this.spawnSmoke({
          x: this.lzFlarePos.x + (this.rng() - 0.5) * 0.22,
          y: this.lzFlarePos.y + 0.2,
          z: this.lzFlarePos.z + (this.rng() - 0.5) * 0.22,
          vx: 0.38 + (this.rng() - 0.5) * 0.38,
          vy: 3.1 + this.rng() * 0.95,
          vz: 0.18 + (this.rng() - 0.5) * 0.32,
          drag: 0.5,
          buoyancy: 0.52,
          windFactor: 1.45,
          life: 3.1 + this.rng() * 1.1,
          startSize: 0.42,
          endSize: 2.75,
          r: 0.68,
          g: 0.04,
          b: 0.06,
          opacity: 0.7,
          hotGlow: 0,
          softness: 0.52,
        });
      }

      this.lzSparkTimer -= dt;
      if (this.lzSparkTimer <= 0) {
        this.lzSparkTimer = reducedMotion ? 0.16 : 0.055;
        const a = this.rng() * Math.PI * 2;
        const spd = 0.8 + this.rng() * 1.6;
        this.spawnSpark({
          x: this.lzFlarePos.x + (this.rng() - 0.5) * 0.08,
          y: this.lzFlarePos.y + 0.16,
          z: this.lzFlarePos.z + (this.rng() - 0.5) * 0.08,
          vx: Math.cos(a) * spd,
          vy: 1.9 + this.rng() * 2.2,
          vz: Math.sin(a) * spd,
          gravity: -9.5,
          drag: 1.4,
          bounce: 0.3,
          life: 0.24 + this.rng() * 0.22,
          width: 0.025,
          baseLength: 0.09,
          stretch: 0.028,
          r: 2.35,
          g: 0.32,
          b: 0.4,
          rEnd: 1.5,
          gEnd: 0.06,
          bEnd: 0.09,
          alpha: 0.95,
        });
      }
    }
  }
}
