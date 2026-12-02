import * as THREE from 'three';

interface DerivedNormalOptions {
  normalStrength: number;
  clampEdge?: boolean;
  derivedSize?: number;
}

interface WetGroundShaderOptions {
  cacheKey: string;
  puddleBoost: number;
}

interface UpgradeTargetSet {
  primary: THREE.MeshStandardMaterial[];
  normalSharers?: THREE.MeshStandardMaterial[];
}

function resolvePublicAsset(path: string): string {
  const base = (import.meta.env.BASE_URL ?? '/').replace(/\/+$/, '');
  const clean = path.startsWith('/') ? path : `/${path}`;
  return `${base}${clean}`;
}

function configureTextureFiltering(
  tex: THREE.Texture,
  anisotropy: number,
  wrap: THREE.Wrapping,
  colorSpace: THREE.ColorSpace,
): void {
  tex.colorSpace = colorSpace;
  tex.wrapS = wrap;
  tex.wrapT = wrap;
  tex.anisotropy = anisotropy;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
}

/**
 * Generates a Sobel tangent-space normal map from any photographic or
 * procedural source image on an offscreen canvas.
 */
function deriveNormalMap(
  source: HTMLImageElement | HTMLCanvasElement,
  anisotropy: number,
  options: DerivedNormalOptions,
): THREE.CanvasTexture {
  const size = options.derivedSize ?? 512;
  const workCanvas = document.createElement('canvas');
  workCanvas.width = size;
  workCanvas.height = size;
  const workCtx = workCanvas.getContext('2d', { willReadFrequently: true });
  if (!workCtx) {
    throw new Error('Failed to create offscreen 2D canvas context for normal derivation.');
  }

  workCtx.drawImage(source, 0, 0, size, size);
  const srcData = workCtx.getImageData(0, 0, size, size).data;
  const count = size * size;
  const height = new Float32Array(count);

  for (let i = 0; i < count; i++) {
    const o = i * 4;
    height[i] = (srcData[o] * 0.299 + srcData[o + 1] * 0.587 + srcData[o + 2] * 0.114) / 255;
  }

  const clampEdge = options.clampEdge ?? false;
  const sampleIdx = (v: number): number => {
    if (clampEdge) {
      return v < 0 ? 0 : v >= size ? size - 1 : v;
    }
    return ((v % size) + size) % size;
  };

  const normalCanvas = document.createElement('canvas');
  normalCanvas.width = size;
  normalCanvas.height = size;
  const normalCtx = normalCanvas.getContext('2d');
  if (!normalCtx) throw new Error('Failed to create normal map context.');
  const normalImg = normalCtx.createImageData(size, size);
  const normalPixels = normalImg.data;
  const strength = options.normalStrength;

  for (let y = 0; y < size; y++) {
    const ym1 = sampleIdx(y - 1) * size;
    const y0 = y * size;
    const yp1 = sampleIdx(y + 1) * size;

    for (let x = 0; x < size; x++) {
      const outIdx = (y0 + x) * 4;
      const xm1 = sampleIdx(x - 1);
      const xp1 = sampleIdx(x + 1);

      const tl = height[ym1 + xm1];
      const tc = height[ym1 + x];
      const tr = height[ym1 + xp1];
      const ml = height[y0 + xm1];
      const mr = height[y0 + xp1];
      const bl = height[yp1 + xm1];
      const bc = height[yp1 + x];
      const br = height[yp1 + xp1];

      const gx = tr + 2 * mr + br - (tl + 2 * ml + bl);
      const gy = bl + 2 * bc + br - (tl + 2 * tc + tr);
      const nx = -gx * strength;
      const ny = gy * strength;
      const nz = 1.0;
      const invLen = 1.0 / Math.hypot(nx, ny, nz);

      normalPixels[outIdx] = Math.round((nx * invLen * 0.5 + 0.5) * 255);
      normalPixels[outIdx + 1] = Math.round((ny * invLen * 0.5 + 0.5) * 255);
      normalPixels[outIdx + 2] = Math.round((nz * invLen * 0.5 + 0.5) * 255);
      normalPixels[outIdx + 3] = 255;
    }
  }

  normalCtx.putImageData(normalImg, 0, 0);
  const wrap = clampEdge ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
  const normalMap = new THREE.CanvasTexture(normalCanvas);
  configureTextureFiltering(normalMap, anisotropy, wrap, THREE.LinearSRGBColorSpace);
  return normalMap;
}

/**
 * Injects HDR NaN-safe world-space wet-gravel & organic rain-slicked courtyard puddle shader
 * directly into MainGround (ZERO floating mirror discs, ZERO circular airbrush halos!).
 * Seamless 3-tier gradient with heavily 2-stage 3-octave FBM domain-warped basins:
 *   1. Neutral wet salt-and-pepper crushed gravel (roughness 0.88, macro anti-tiling breakup)
 *   2. Darkened capillary damp soak rim (roughness 0.46, albedo * 0.58)
 *   3. Ragged rain-rippled dark rainwater pool (roughness 0.09..0.13, albedo * 0.34,
 *      subdued dark-slate overcast sky reflection capped <= 0.36 with dark Fresnel tint
 *      vec3(0.76, 0.80, 0.84) + subtle rain-rippled warm 2700K safehouse window reflection)
 */
function injectWetGroundShader(
  material: THREE.MeshStandardMaterial,
  opts: WetGroundShaderOptions,
): void {
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = { value: 0 };
    shader.uniforms.uPuddleBoost = { value: opts.puddleBoost };
    material.userData.shader = shader;

    shader.vertexShader =
      `varying vec3 vGroundWorldPos;
varying vec3 vGroundViewRight;
varying vec3 vGroundViewForward;\n` +
      shader.vertexShader.replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vec4 ivGroundWp = vec4(transformed, 1.0);
        #ifdef USE_INSTANCING
          ivGroundWp = instanceMatrix * ivGroundWp;
        #endif
        ivGroundWp = modelMatrix * ivGroundWp;
        vGroundWorldPos = ivGroundWp.xyz;
        vGroundViewRight = normalize((viewMatrix * vec4(1.0, 0.0, 0.0, 0.0)).xyz + vec3(1e-5));
        vGroundViewForward = normalize((viewMatrix * vec4(0.0, 0.0, 1.0, 0.0)).xyz + vec3(1e-5));`,
      );

    const helperGlsl = `
varying vec3 vGroundWorldPos;
varying vec3 vGroundViewRight;
varying vec3 vGroundViewForward;
uniform float uTime;
uniform float uPuddleBoost;

float ivHash21(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

vec2 ivHash22(vec2 p) {
  float n = ivHash21(p);
  return vec2(n, ivHash21(p + vec2(17.3, 31.7)));
}

float ivNoise2(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = ivHash21(i);
  float b = ivHash21(i + vec2(1.0, 0.0));
  float c = ivHash21(i + vec2(0.0, 1.0));
  float d = ivHash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float ivFbm2(vec2 p) {
  float v = 0.0;
  v += 0.54 * ivNoise2(p);
  v += 0.28 * ivNoise2(p * 2.09 + vec2(11.3, 4.7));
  v += 0.18 * ivNoise2(p * 4.31 + vec2(-5.2, 9.1));
  return v;
}

vec2 ivRainRippleLayer(vec2 xz, float t, float scale) {
  vec2 p = xz * scale;
  vec2 cell = floor(p);
  vec2 f = fract(p);
  vec2 rnd = ivHash22(cell);
  vec2 dropCenter = vec2(0.22) + rnd * 0.56;
  vec2 diff = f - dropCenter;
  float dist = length(diff) + 1e-4;
  float phase = fract(t * 0.68 + rnd.x * 3.7 + rnd.y * 1.9);
  float waveRadius = phase * 0.46;
  float ivDelta = (dist - waveRadius) * 14.0;
  float ringEnv = exp(-(ivDelta * ivDelta)) * (1.0 - phase) * smoothstep(0.0, 0.08, phase);
  float dWave = cos((dist - waveRadius) * 42.0) * ringEnv;
  return (diff / dist) * dWave;
}

float ivWindowReflPatch(vec2 hitXY, vec2 center, vec2 spread) {
  vec2 d = (hitXY - center) / spread;
  return exp(-dot(d, d));
}
`;

    shader.fragmentShader =
      helperGlsl +
      shader.fragmentShader
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
          vec2 ivXZ = vGroundWorldPos.xz;

          // Multi-scale world-space dirt, moisture & mineral breakup (eliminates any far-field tile grid)
          float ivMacroDirt = ivFbm2(ivXZ * 0.062 + vec2(2.4, -3.1));
          float ivMedPatch = ivFbm2(ivXZ * 0.19 + vec2(-8.3, 5.7));
          float ivFineBreak = ivNoise2(ivXZ * 1.05 + vec2(4.1, -6.2));

          // 2-stage 3-octave FBM domain warp -> ragged, organic rainwater depressions (NEVER circular ovals!)
          vec2 ivWarp1 = vec2(
            ivFbm2(ivXZ * 0.25 + vec2(3.7, -7.1)),
            ivFbm2(ivXZ * 0.25 + vec2(-9.2, 5.4))
          ) - 0.5;
          vec2 ivWarp2 = vec2(
            ivFbm2(ivXZ * 0.68 + ivWarp1 * 2.25 + vec2(14.1, 2.3)),
            ivFbm2(ivXZ * 0.68 + ivWarp1 * 2.25 + vec2(-6.4, -11.8))
          ) - 0.5;
          vec2 ivWarpedXZ = ivXZ + ivWarp1 * 3.25 + ivWarp2 * 1.35;

          // 4 signature courtyard foreground/midground basins + west flank drain basin in heavily domain-warped space
          vec2 dG0 = ivWarpedXZ - vec2(2.45, -2.55);   // Right-midground courtyard pool (near drain grate 4.0, -2.2)
          vec2 dG1 = ivWarpedXZ - vec2(-2.65, -5.55);  // Front-porch pool catching warm 2700K lower-left window glow
          vec2 dG2 = ivWarpedXZ - vec2(-2.75, 7.95);   // Left-foreground courtyard pool (near drain grate -3.2, 7.6)
          vec2 dG3 = ivWarpedXZ - vec2(3.35, 10.65);   // South-east courtyard approach pool (visible on title & combat)
          vec2 dG4 = ivWarpedXZ - vec2(-12.6, -0.6);   // West flank drain grate depression

          vec2 e0 = vec2(dG0.x * 0.78 - dG0.y * 0.44,  dG0.x * 0.42 + dG0.y * 1.16);
          vec2 e1 = vec2(dG1.x * 0.68 + dG1.y * 0.36, -dG1.x * 0.34 + dG1.y * 1.24);
          vec2 e2 = vec2(dG2.x * 0.82 + dG2.y * 0.46, -dG2.x * 0.38 + dG2.y * 1.14);
          vec2 e3 = vec2(dG3.x * 0.92 - dG3.y * 0.38,  dG3.x * 0.44 + dG3.y * 0.96);
          vec2 e4 = vec2(dG4.x * 0.84 + dG4.y * 0.48, -dG4.x * 0.42 + dG4.y * 1.18);

          float ivBasin = 0.0;
          ivBasin = max(ivBasin, exp(-dot(e0, e0) / 4.4));
          ivBasin = max(ivBasin, exp(-dot(e1, e1) / 3.9));
          ivBasin = max(ivBasin, exp(-dot(e2, e2) / 4.6));
          ivBasin = max(ivBasin, exp(-dot(e3, e3) / 4.1));
          ivBasin = max(ivBasin, exp(-dot(e4, e4) / 3.6));

          // Mask out safehouse interior floor footprint & raised central entrance steps
          float ivInHouseX = step(-13.2, ivXZ.x) * step(ivXZ.x, 13.2);
          float ivInHouseZ = step(-24.2, ivXZ.y) * step(ivXZ.y, -8.8);
          float ivOnSteps = step(-2.25, ivXZ.x) * step(ivXZ.x, 2.25) * step(-9.0, ivXZ.y) * step(ivXZ.y, -7.55);
          float ivOutdoorMask = (1.0 - ivInHouseX * ivInHouseZ) * (1.0 - ivOnSteps);

          // Multi-scale FBM shoreline erosion + micro-pebble edge breakup
          float ivMacroPuddle = ivFbm2(ivWarpedXZ * 0.24 + vec2(-2.6, 4.8));
          float ivEdgeBreak = ivFbm2(ivXZ * 1.42 + ivWarp1 * 2.7 + vec2(7.1, -3.9));
          float ivPebbleMask = ivNoise2(ivXZ * 7.4 + vec2(-1.3, 4.5));

          float ivWetField = clamp(
            ivBasin * 0.78 +
            ivMacroPuddle * 0.34 +
            (ivEdgeBreak - 0.5) * 0.34 +
            (ivPebbleMask - 0.5) * 0.11 -
            0.29 + uPuddleBoost,
            0.0,
            1.0
          );
          float ivWetRim = smoothstep(0.30, 0.48, ivWetField) * ivOutdoorMask;
          float ivPuddlePool = smoothstep(0.49, 0.59, ivWetField) * ivOutdoorMask;
          float ivPuddleDepth = smoothstep(0.58, 0.80, ivWetField) * ivPuddlePool;

          // Neutral quarry tone breakup -> damp capillary soak rim (* 0.58) -> dark rainwater pool (* 0.34)
          float ivToneVar = mix(0.84, 1.14, ivMacroDirt) * mix(0.92, 1.08, ivMedPatch) * mix(0.95, 1.05, ivFineBreak);
          vec3 ivMineralShift = mix(vec3(0.99, 0.992, 0.994), vec3(1.014, 1.004, 0.986), ivMedPatch);
          diffuseColor.rgb *= ivToneVar * ivMineralShift;

          float ivAlbedoMult = mix(1.0, 0.58, ivWetRim);
          ivAlbedoMult = mix(ivAlbedoMult, 0.34, ivPuddlePool);
          diffuseColor.rgb *= ivAlbedoMult;`,
        )
        .replace(
          '#include <roughnessmap_fragment>',
          `#include <roughnessmap_fragment>
          // Wet crushed gravel (0.88) -> damp soak rim (0.46) -> true wet water pool (0.09..0.13)
          roughnessFactor = mix(0.88, 0.46, ivWetRim);
          float ivWaterRough = mix(0.13, 0.09, ivPuddleDepth);
          roughnessFactor = mix(roughnessFactor, ivWaterRough, ivPuddlePool);
          roughnessFactor = max(roughnessFactor, 0.09);`,
        )
        .replace(
          '#include <normal_fragment_maps>',
          `#include <normal_fragment_maps>
          vec3 ivFlatNormal = normalize(nonPerturbedNormal + vec3(1e-5));
          vec2 ivRippleGrad =
            ivRainRippleLayer(vGroundWorldPos.xz, uTime, 1.35) +
            ivRainRippleLayer(vGroundWorldPos.xz + vec2(3.17, 5.41), uTime * 1.13 + 0.42, 1.85) * 0.65;
          vec3 ivRipplePerturb =
            (vGroundViewRight * ivRippleGrad.x + vGroundViewForward * ivRippleGrad.y) *
            (0.082 * ivPuddlePool);
          normal = normalize(mix(normal, ivFlatNormal, ivPuddlePool * 0.92) + ivRipplePerturb + vec3(1e-5));`,
        )
        .replace(
          '#include <lights_fragment_end>',
          `#include <lights_fragment_end>
          // Physically grounded rain-slicked water reflections: subdued dark-slate overcast sky + warm 2700K window sheen
          float ivNoV = clamp(
            dot(normalize(geometryNormal + vec3(1e-5)), normalize(geometryViewDir + vec3(1e-5))),
            0.0,
            1.0
          );
          float ivWaterFresnel = 0.04 + 0.96 * pow(clamp(1.0 - ivNoV, 0.0, 1.0), 4.6);

          // World-space planar reflection ray for subtle safehouse occlusion + warm 2700K window sheen
          vec3 ivWorldView = normalize(cameraPosition - vGroundWorldPos + vec3(1e-5));
          vec3 ivWorldWaterN = normalize(vec3(ivRippleGrad.x * 0.14 * ivPuddlePool, 1.0, ivRippleGrad.y * 0.14 * ivPuddlePool) + vec3(1e-5));
          vec3 ivWorldRefl = reflect(-ivWorldView, ivWorldWaterN);
          float ivFacingHouse = step(0.08, -ivWorldRefl.z);
          float ivSafeDenom = min(ivWorldRefl.z, -0.08);
          float ivHitT = (-12.0 - vGroundWorldPos.z) / ivSafeDenom;
          float ivValidHit = ivFacingHouse * step(0.2, ivHitT) * smoothstep(32.0, 4.0, ivHitT);
          vec2 ivFacadeHit = vec2(
            vGroundWorldPos.x + ivWorldRefl.x * ivHitT,
            vGroundWorldPos.y + ivWorldRefl.y * ivHitT
          );

          // Subtle house silhouette darkening on puddle sky reflection where the safehouse blocks the sky
          float ivHouseOccX = smoothstep(-13.8, -12.4, ivFacadeHit.x) * (1.0 - smoothstep(12.4, 13.8, ivFacadeHit.x));
          float ivHouseOccY = smoothstep(-0.5, 0.6, ivFacadeHit.y) * (1.0 - smoothstep(8.2, 11.4, ivFacadeHit.y));
          float ivHouseShadow = ivHouseOccX * ivHouseOccY * ivValidHit;

          // Rain-rippled warm 2700K tungsten window reflections (lower-left, upper-left, left breach, right wing)
          float ivWarmWin = 0.0;
          ivWarmWin = max(ivWarmWin, ivWindowReflPatch(ivFacadeHit, vec2(-7.1, 2.0), vec2(2.3, 1.55)) * 1.0);
          ivWarmWin = max(ivWarmWin, ivWindowReflPatch(ivFacadeHit, vec2(-10.1, 5.55), vec2(1.85, 1.75)) * 0.82);
          ivWarmWin = max(ivWarmWin, ivWindowReflPatch(ivFacadeHit, vec2(-4.6, 5.1), vec2(1.7, 1.6)) * 0.45);
          ivWarmWin = max(ivWarmWin, ivWindowReflPatch(ivFacadeHit, vec2(9.6, 5.55), vec2(2.6, 1.65)) * 0.65);
          vec3 ivWarmWindowRefl =
            vec3(1.0, 0.64, 0.25) *
            (ivWarmWin * ivValidHit * ivPuddlePool * (0.12 + 0.34 * ivWaterFresnel));

          // Dry gravel stays matte (compensated for envMapIntensity=0.84), while pools gleam with dark-slate sky tint
          float ivSpecDamp = mix(0.42, 0.62, ivWetRim);
          ivSpecDamp = mix(ivSpecDamp, 1.02 * mix(1.0, 0.64, ivHouseShadow), ivPuddlePool);
          vec3 ivDarkFresnelTint = mix(vec3(1.0), vec3(0.76, 0.80, 0.84), ivPuddlePool);
          vec3 ivPuddleSkyRefl = reflectedLight.indirectSpecular * ivSpecDamp * ivDarkFresnelTint;
          // Gentle dark-slate overcast sky floor at realistic grazing angles so rain puddles read unmistakably wet
          float ivSlateSkyBoost = ivPuddlePool * (0.045 + 0.145 * ivWaterFresnel) * mix(1.0, 0.58, ivHouseShadow);
          ivPuddleSkyRefl += vec3(0.76, 0.80, 0.84) * ivSlateSkyBoost;

          reflectedLight.indirectSpecular = min(
            ivPuddleSkyRefl + ivWarmWindowRefl,
            vec3(0.36)
          );
          reflectedLight.directSpecular = min(
            reflectedLight.directSpecular * mix(0.62, 0.86, ivPuddlePool),
            vec3(0.24)
          );`,
        );
  };
  material.customProgramCacheKey = () => opts.cacheKey;
}

/**
 * Injects world-space rain streaks, chalky weathered paint variation, and damp bottom-edge grime
 * onto exterior architectural wood trim (ZERO extra textures!) so porch columns, balusters, and
 * window casings read as aged exterior paint rather than sterile glowing white plastic.
 */
function injectAgedTrimShader(material: THREE.MeshStandardMaterial): void {
  material.onBeforeCompile = (shader) => {
    shader.vertexShader =
      `varying vec3 vTrimWorldPos;
varying vec3 vTrimWorldNormal;\n` +
      shader.vertexShader.replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vec4 ivTrimWp = vec4(transformed, 1.0);
        vec3 ivTrimN = objectNormal;
        #ifdef USE_INSTANCING
          ivTrimWp = instanceMatrix * ivTrimWp;
          ivTrimN = mat3(instanceMatrix) * ivTrimN;
        #endif
        ivTrimWp = modelMatrix * ivTrimWp;
        vTrimWorldPos = ivTrimWp.xyz;
        vTrimWorldNormal = normalize(mat3(modelMatrix) * ivTrimN + vec3(1e-5));`,
      );

    const trimHelperGlsl = `
varying vec3 vTrimWorldPos;
varying vec3 vTrimWorldNormal;

float ivTrimHash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float ivTrimNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = ivTrimHash(i);
  float b = ivTrimHash(i + vec2(1.0, 0.0));
  float c = ivTrimHash(i + vec2(0.0, 1.0));
  float d = ivTrimHash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
`;

    shader.fragmentShader =
      trimHelperGlsl +
      shader.fragmentShader
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
          float ivHoriz = vTrimWorldPos.x * 0.83 + vTrimWorldPos.z * 0.56;
          float ivStreakCoarse = ivTrimNoise(vec2(ivHoriz * 4.8, vTrimWorldPos.y * 0.55));
          float ivStreakFine = ivTrimNoise(vec2(ivHoriz * 14.5 + 3.1, vTrimWorldPos.y * 1.45));
          float ivChalkPatch = ivTrimNoise(vec2(ivHoriz * 1.6 - 2.4, vTrimWorldPos.y * 1.8));
          float ivRainStreak = smoothstep(0.42, 0.86, ivStreakCoarse * 0.62 + ivStreakFine * 0.38);

          // Damp splashback grime near porch floor & ground base (y in [0.0, 1.25])
          float ivBottomGrime = (1.0 - smoothstep(0.12, 1.25, vTrimWorldPos.y)) * (0.45 + 0.55 * ivChalkPatch);
          // Subtle settled damp soot on horizontal window sills & fascia ledges
          float ivLedgeDust = smoothstep(0.55, 0.92, abs(vTrimWorldNormal.y)) * 0.07;

          vec3 ivAgedTone = mix(vec3(0.95, 0.955, 0.945), vec3(1.03, 1.025, 1.015), ivChalkPatch);
          ivAgedTone *= mix(vec3(1.0), vec3(0.84, 0.845, 0.83), ivRainStreak * 0.68);
          ivAgedTone *= mix(vec3(1.0), vec3(0.75, 0.74, 0.70), ivBottomGrime * 0.78);
          ivAgedTone *= (1.0 - ivLedgeDust);
          diffuseColor.rgb *= ivAgedTone;`,
        )
        .replace(
          '#include <roughnessmap_fragment>',
          `#include <roughnessmap_fragment>
          roughnessFactor = clamp(roughnessFactor + (ivChalkPatch - 0.5) * 0.12 + ivBottomGrime * 0.06, 0.80, 0.96);`,
        );
  };
  material.customProgramCacheKey = () => 'iron-veil-aged-trim-v1';
}

export class PBRMaterialLibrary {
  readonly readyPromise: Promise<void>;

  readonly ground: THREE.MeshStandardMaterial;
  readonly groundWet: THREE.MeshStandardMaterial;
  readonly clapboard: THREE.MeshStandardMaterial;
  readonly concrete: THREE.MeshStandardMaterial;
  readonly concreteDark: THREE.MeshStandardMaterial;
  readonly containerOlive: THREE.MeshStandardMaterial;
  readonly containerRust: THREE.MeshStandardMaterial;
  readonly sandbag: THREE.MeshStandardMaterial;
  readonly woodDark: THREE.MeshStandardMaterial;
  readonly woodCrate: THREE.MeshStandardMaterial;
  readonly metalScaffold: THREE.MeshStandardMaterial;
  readonly scaffoldPlank: THREE.MeshStandardMaterial;
  readonly metalDark: THREE.MeshStandardMaterial;
  readonly vehicleArmor: THREE.MeshStandardMaterial;
  readonly vehicleTire: THREE.MeshStandardMaterial;
  readonly fenceMesh: THREE.MeshStandardMaterial;
  readonly chainlinkWire: THREE.MeshStandardMaterial;
  readonly barrelRed: THREE.MeshStandardMaterial;
  readonly windowGlass: THREE.MeshPhysicalMaterial;
  readonly armoredGlass: THREE.MeshPhysicalMaterial;
  readonly interiorWall: THREE.MeshStandardMaterial;
  readonly warmLampEmissive: THREE.MeshStandardMaterial;
  readonly rubbleStone: THREE.MeshStandardMaterial;
  readonly treeBark: THREE.MeshStandardMaterial;
  readonly gunmetal: THREE.MeshStandardMaterial;
  readonly polymerBlack: THREE.MeshStandardMaterial;

  // Shared architectural & emissive materials tracked for disposal
  readonly roofShingle: THREE.MeshStandardMaterial;
  readonly porchTrim: THREE.MeshStandardMaterial;
  readonly porchSoffit: THREE.MeshStandardMaterial;
  readonly hazardAmberEmissive: THREE.MeshStandardMaterial;
  readonly headlightEmissive: THREE.MeshStandardMaterial;

  skyTexture: THREE.Texture | null = null;

  private readonly maxAnisotropy: number;
  private readonly rng: () => number;
  private readonly mobileMode: boolean;
  private readonly trackedTextures = new Set<THREE.Texture>();
  private readonly trackedMaterials: THREE.Material[] = [];
  private readonly skyListeners = new Set<(texture: THREE.Texture) => void>();
  private disposed = false;

  constructor(renderer: THREE.WebGLRenderer, rng: () => number, mobileMode = false) {
    this.rng = rng;
    this.mobileMode = mobileMode;
    this.maxAnisotropy = Math.min(mobileMode ? 4 : 16, Math.max(1, renderer.capabilities.getMaxAnisotropy()));

    const texSize = mobileMode ? 256 : 512;
    const derivedSize = mobileMode ? 256 : 512;

    // -------------------------------------------------------------------------
    // 1. Tightly Budgeted Frame-0 Texture Allocations:
    //    - Desktop (mobileMode=false): EXACTLY 16 textures (down from 31!)
    //    - Mobile  (mobileMode=true):  EXACTLY 11 textures (<= 256px, 2 shared normals!)
    //    ZERO redundant per-material roughnessMap / aoMap bloat.
    // -------------------------------------------------------------------------

    // [1] Luminous misty overcast sky panorama (Desktop 1024x512, Mobile 512x256)
    this.skyTexture = this.buildProceduralSkyTexture();

    // [2, 3] Neutral wet salt-and-pepper crushed gravel + derived Sobel normal
    const groundCanvas = this.buildProceduralGroundCanvas(texSize);
    const groundMap = this.createDiffuseTextureFromCanvas(groundCanvas, false);
    groundMap.repeat.set(2.1, 2.1);
    const groundNormal = this.trackTexture(
      deriveNormalMap(groundCanvas, this.maxAnisotropy, {
        normalStrength: 1.75,
        derivedSize,
      }),
    );
    groundNormal.repeat.set(2.1, 2.1);

    // [4] Weathered white clapboard diffuse (+ desktop [5] clapboardNormal)
    const clapboardCanvas = this.buildProceduralClapboardCanvas(texSize);
    const clapboardMap = this.createDiffuseTextureFromCanvas(clapboardCanvas, false);
    const clapboardNormal = mobileMode
      ? null
      : this.trackTexture(
          deriveNormalMap(clapboardCanvas, this.maxAnisotropy, {
            normalStrength: 2.3,
            derivedSize,
          }),
        );

    // [5 mobile / 6 desktop] Worn concrete diffuse + [6 mobile / 7 desktop] shared arch/concrete normal
    const concreteCanvas = this.buildProceduralConcreteCanvas(texSize);
    const concreteMap = this.createDiffuseTextureFromCanvas(concreteCanvas, false);
    const concreteNormal = this.trackTexture(
      deriveNormalMap(concreteCanvas, this.maxAnisotropy, {
        normalStrength: 1.75,
        derivedSize,
      }),
    );

    // [7 mobile / 8 desktop] Corrugated military shipping container diffuse
    const containerMap = this.createDiffuseTextureFromCanvas(
      this.buildProceduralContainerCanvas(texSize),
      false,
    );

    // [8 mobile / 9 desktop] Translucent sage-green woven porch netting + white "BRUK" tag (2-panel atlas)
    const fenceMap = this.createDiffuseTextureFromCanvas(
      this.buildSageFenceTarpCanvas(mobileMode ? 256 : 512, mobileMode ? 128 : 256, null),
      true,
    );

    // [9 mobile / 10 desktop] Neutral mid-light weathered splintered timber planks (also reused as bumpMap)
    const woodPlankMap = this.createDiffuseTextureFromCanvas(
      this.buildProceduralWoodPlanksCanvas(texSize),
      false,
    );

    // [10 mobile / 11 desktop] Weathered rusted crimson enamel fuel drum (#883026) + faded #bfa03b hazard band
    const barrelRedMap = this.createDiffuseTextureFromCanvas(
      this.buildProceduralBarrelRedCanvas(texSize),
      false,
    );

    // [11 mobile / 12 desktop] Bare galvanized diamond chain-link wire cutout
    const chainlinkMap = this.createDiffuseTextureFromCanvas(
      this.buildProceduralChainlinkCanvas(mobileMode ? 128 : 256),
      false,
    );

    // Desktop-only dedicated diffuse maps (+4 textures -> EXACTLY 16 desktop / 11 mobile!)
    const sandbagMap = mobileMode
      ? concreteMap
      : this.createDiffuseTextureFromCanvas(this.buildProceduralBurlapCanvas(256), false);
    const woodCrateMap = mobileMode
      ? woodPlankMap
      : this.createDiffuseTextureFromCanvas(this.buildProceduralAmmoCrateCanvas(512), true);
    const roofShingleMap = mobileMode
      ? concreteMap
      : this.createDiffuseTextureFromCanvas(this.buildProceduralRoofShingleCanvas(512), false);
    const gunmetalMap = mobileMode
      ? concreteMap
      : this.createDiffuseTextureFromCanvas(this.buildProceduralGunmetalCanvas(512), false);

    const archNormal = clapboardNormal ?? concreteNormal;

    // -------------------------------------------------------------------------
    // 2. Construct Typed PBR Materials (bodycam_game.webp overcast realism!)
    // -------------------------------------------------------------------------
    this.ground = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: '#969898',
        map: groundMap,
        normalMap: groundNormal,
        normalScale: new THREE.Vector2(0.72, 0.72),
        roughness: 0.88,
        metalness: 0.01,
        envMapIntensity: 0.84,
      }),
    );
    injectWetGroundShader(this.ground, {
      cacheKey: 'iron-veil-wet-ground-v5',
      puddleBoost: 0.0,
    });

    // Preserved for public API compatibility (uses same shared textures, 0 extra allocations)
    this.groundWet = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: '#7a7c7c',
        map: groundMap,
        normalMap: groundNormal,
        normalScale: new THREE.Vector2(0.45, 0.45),
        roughness: 0.56,
        metalness: 0.02,
        envMapIntensity: 0.84,
      }),
    );
    injectWetGroundShader(this.groundWet, {
      cacheKey: 'iron-veil-wet-ground-heavy-v5',
      puddleBoost: 0.22,
    });

    this.clapboard = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: '#d2d5d2',
        map: clapboardMap,
        normalMap: archNormal,
        normalScale: new THREE.Vector2(1.22, 1.22),
        roughness: 0.88,
        metalness: 0.01,
        envMapIntensity: 0.5,
      }),
    );

    this.concrete = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: '#c4c9ce',
        map: concreteMap,
        normalMap: concreteNormal,
        normalScale: new THREE.Vector2(0.9, 0.9),
        roughness: 0.88,
        metalness: 0.02,
        envMapIntensity: 0.58,
      }),
    );

    this.concreteDark = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: '#7a8086',
        map: concreteMap,
        normalMap: concreteNormal,
        normalScale: new THREE.Vector2(0.95, 0.95),
        roughness: 0.88,
        metalness: 0.02,
        envMapIntensity: 0.56,
      }),
    );

    this.containerOlive = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: '#b4bca9',
        map: containerMap,
        normalMap: concreteNormal,
        normalScale: new THREE.Vector2(0.7, 0.7),
        roughness: 0.72,
        metalness: 0.34,
        envMapIntensity: 0.72,
      }),
    );

    this.containerRust = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: '#8f624d',
        map: containerMap,
        normalMap: concreteNormal,
        normalScale: new THREE.Vector2(0.75, 0.75),
        roughness: 0.82,
        metalness: 0.26,
        envMapIntensity: 0.64,
      }),
    );

    // Dusty olive-tan woven burlap sandbag cloth (#7e7663 rendered sRGB)
    this.sandbag = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: mobileMode ? '#9c937c' : '#b2a890',
        map: sandbagMap,
        normalMap: concreteNormal,
        normalScale: new THREE.Vector2(0.72, 0.72),
        roughness: 0.94,
        metalness: 0.0,
        envMapIntensity: 0.42,
      }),
    );

    // Weathered dark timber interior floors & furniture (reuses woodPlankMap as bumpMap, 0 extra textures)
    this.woodDark = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: '#6e6256',
        map: woodPlankMap,
        bumpMap: woodPlankMap,
        bumpScale: 0.024,
        roughness: 0.88,
        metalness: 0.01,
        envMapIntensity: 0.46,
      }),
    );

    // Weathered damp brown-grey splintered scaffolding timber (#7b7267) with crisp wood-grain bump relief
    this.scaffoldPlank = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: '#7b7267',
        map: woodPlankMap,
        bumpMap: woodPlankMap,
        bumpScale: 0.036,
        roughness: 0.88,
        metalness: 0.0,
        envMapIntensity: 0.46,
      }),
    );

    // Weathered slatted pine military ordnance crate with corner steel brackets & 5.56 NATO stencil
    this.woodCrate = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: mobileMode ? '#a8967a' : '#ccbda4',
        map: woodCrateMap,
        bumpMap: woodCrateMap,
        bumpScale: 0.032,
        roughness: 0.86,
        metalness: 0.04,
        envMapIntensity: 0.48,
      }),
    );

    // Galvanized zinc steel scaffolding tubes & X-braces (#8e98a2, metalness 0.62, roughness 0.42)
    // NO dark gunmetal diffuse multiply so tubes read authentic luminous galvanized steel!
    this.metalScaffold = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: '#8e98a2',
        normalMap: concreteNormal,
        normalScale: new THREE.Vector2(0.28, 0.28),
        roughness: 0.42,
        metalness: 0.62,
        envMapIntensity: 1.05,
      }),
    );

    this.metalDark = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: mobileMode ? '#525a62' : '#7a838c',
        map: gunmetalMap,
        normalMap: concreteNormal,
        normalScale: new THREE.Vector2(0.45, 0.45),
        roughness: 0.56,
        metalness: 0.64,
        envMapIntensity: 0.82,
      }),
    );

    // Mud-splattered olive drab CARC armored JLTV hull (#525c49)
    this.vehicleArmor = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: '#738266',
        map: concreteMap,
        normalMap: concreteNormal,
        normalScale: new THREE.Vector2(0.42, 0.42),
        roughness: 0.72,
        metalness: 0.24,
        envMapIntensity: 0.68,
      }),
    );

    this.vehicleTire = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: '#222528',
        normalMap: groundNormal,
        normalScale: new THREE.Vector2(1.35, 1.35),
        roughness: 0.92,
        metalness: 0.0,
        envMapIntensity: 0.34,
      }),
    );

    // Muted weathered olive-green semi-translucent chain-link privacy netting (#3a4d3f, opacity 0.78)
    // matching bodycam_game.webp so white balusters show softly behind the tarp without crushing to black!
    this.fenceMesh = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: '#d2dfd4',
        map: fenceMap,
        normalMap: concreteNormal,
        normalScale: new THREE.Vector2(0.42, 0.42),
        transparent: true,
        opacity: 0.78,
        roughness: 0.92,
        metalness: 0.03,
        depthWrite: false,
        side: THREE.DoubleSide,
        envMapIntensity: 0.42,
      }),
    );

    // Bare galvanized diamond chain-link wire for flank dividers
    this.chainlinkWire = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: '#b6bec4',
        map: chainlinkMap,
        alphaTest: 0.36,
        roughness: 0.56,
        metalness: 0.66,
        side: THREE.DoubleSide,
        envMapIntensity: 0.85,
      }),
    );

    // Chipped, oil-stained, rusted military crimson enamel fuel drum (#883026, roughness 0.54, metalness 0.38)
    // with faded dirty ochre-yellow (#bfa03b) hazard stripes
    this.barrelRed = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: '#e8e4e0',
        map: barrelRedMap,
        normalMap: concreteNormal,
        normalScale: new THREE.Vector2(0.55, 0.55),
        roughness: 0.54,
        metalness: 0.38,
        envMapIntensity: 0.62,
      }),
    );

    // Clean neutral dark architectural glass (#26292c, opacity 0.24, roughness 0.10) — zero cold blue cast
    this.windowGlass = this.trackMaterial(
      new THREE.MeshPhysicalMaterial({
        color: '#26292c',
        metalness: 0.02,
        roughness: 0.1,
        clearcoat: 0.72,
        clearcoatRoughness: 0.12,
        transparent: true,
        opacity: 0.24,
        depthWrite: false,
        envMapIntensity: 0.95,
        side: THREE.DoubleSide,
      }),
    );

    // Recessed dark-tinted specular ballistic glass for Armored JLTV windshields
    this.armoredGlass = this.trackMaterial(
      new THREE.MeshPhysicalMaterial({
        color: '#0e171f',
        metalness: 0.18,
        roughness: 0.08,
        clearcoat: 1.0,
        clearcoatRoughness: 0.08,
        transparent: true,
        opacity: 0.82,
        envMapIntensity: 1.65,
      }),
    );

    // Pale weathered peeling interior plaster walls (#969894, NO flat brown cardboard!)
    this.interiorWall = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: '#b4b7b2',
        map: concreteMap,
        normalMap: concreteNormal,
        normalScale: new THREE.Vector2(0.32, 0.32),
        roughness: 0.94,
        metalness: 0.0,
        envMapIntensity: 0.5,
      }),
    );

    this.warmLampEmissive = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: '#342210',
        emissive: new THREE.Color('#ffd79a'),
        emissiveIntensity: 2.6,
        roughness: 0.25,
        metalness: 0.0,
      }),
    );

    // Darkened weathered wet concrete rubble (#808384) with per-vertex bottom-edge Contact-AO darkening
    this.rubbleStone = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: '#808384',
        map: concreteMap,
        normalMap: mobileMode ? groundNormal : concreteNormal,
        normalScale: new THREE.Vector2(0.85, 0.85),
        roughness: 0.92,
        metalness: 0.02,
        vertexColors: true,
        envMapIntensity: 0.44,
      }),
    );

    this.treeBark = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: '#3c4044',
        map: woodPlankMap,
        bumpMap: woodPlankMap,
        bumpScale: 0.034,
        roughness: 0.94,
        metalness: 0.0,
        envMapIntensity: 0.36,
      }),
    );

    this.gunmetal = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: '#c2c8d0',
        map: gunmetalMap,
        normalMap: concreteNormal,
        normalScale: new THREE.Vector2(0.6, 0.6),
        roughness: 0.48,
        metalness: 0.84,
        envMapIntensity: 1.2,
      }),
    );

    this.polymerBlack = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: '#252a2f',
        normalMap: concreteNormal,
        normalScale: new THREE.Vector2(0.35, 0.35),
        roughness: 0.72,
        metalness: 0.06,
        envMapIntensity: 0.54,
      }),
    );

    // Weathered pale wet-slate shingle roof (#858e97, roughness 0.78)
    this.roofShingle = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: mobileMode ? '#9ea8b2' : '#bcc6d0',
        map: roofShingleMap,
        normalMap: archNormal,
        normalScale: new THREE.Vector2(0.75, 0.75),
        roughness: 0.78,
        metalness: 0.03,
        envMapIntensity: 0.7,
      }),
    );

    // Rain-streaked aged off-white exterior wood trim (#b6b9b4) with world-space damp bottom-edge grime
    this.porchTrim = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: '#b6b9b4',
        normalMap: concreteNormal,
        normalScale: new THREE.Vector2(0.24, 0.24),
        roughness: 0.88,
        metalness: 0.0,
        envMapIntensity: 0.46,
      }),
    );
    injectAgedTrimShader(this.porchTrim);

    // Shadowed under-eave weathered paint 1st-floor porch ceiling soffit (#767b7e)
    this.porchSoffit = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: '#767b7e',
        map: woodPlankMap,
        bumpMap: woodPlankMap,
        bumpScale: 0.016,
        roughness: 0.88,
        metalness: 0.0,
        envMapIntensity: 0.44,
      }),
    );

    this.hazardAmberEmissive = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: '#241404',
        emissive: new THREE.Color('#e07c18'),
        emissiveIntensity: 2.1,
        roughness: 0.3,
        metalness: 0.1,
      }),
    );

    this.headlightEmissive = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: '#343028',
        emissive: new THREE.Color('#f2d7a4'),
        emissiveIntensity: 1.2,
        roughness: 0.24,
        metalness: 0.08,
      }),
    );

    // 3. Kick off asynchronous photographic PNG loads + Sobel normal upgrades (never rejects)
    this.readyPromise = this.loadAllPhotographicTextures();
  }

  get textureCount(): number {
    return this.trackedTextures.size;
  }

  update(elapsed: number): void {
    if (this.disposed) return;
    const groundShader = this.ground.userData.shader as
      | { uniforms: { uTime?: { value: number } } }
      | undefined;
    if (groundShader?.uniforms.uTime) {
      groundShader.uniforms.uTime.value = elapsed;
    }
    const wetShader = this.groundWet.userData.shader as
      | { uniforms: { uTime?: { value: number } } }
      | undefined;
    if (wetShader?.uniforms.uTime) {
      wetShader.uniforms.uTime.value = elapsed;
    }
  }

  onSkyReady(listener: (texture: THREE.Texture) => void): () => void {
    this.skyListeners.add(listener);
    return () => {
      this.skyListeners.delete(listener);
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.skyListeners.clear();

    for (const tex of this.trackedTextures) {
      tex.dispose();
    }
    this.trackedTextures.clear();

    for (const mat of this.trackedMaterials) {
      mat.dispose();
    }
    this.trackedMaterials.length = 0;
    this.skyTexture = null;
  }

  private trackTexture<T extends THREE.Texture>(tex: T): T {
    this.trackedTextures.add(tex);
    return tex;
  }

  private releaseTexture(tex: THREE.Texture | null | undefined): void {
    if (!tex) return;
    if (this.trackedTextures.has(tex)) {
      this.trackedTextures.delete(tex);
      tex.dispose();
    }
  }

  private trackMaterial<T extends THREE.Material>(mat: T): T {
    this.trackedMaterials.push(mat);
    return mat;
  }

  private createDiffuseTextureFromCanvas(
    canvas: HTMLCanvasElement,
    clampEdge: boolean,
  ): THREE.CanvasTexture {
    const wrap = clampEdge ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
    const map = this.trackTexture(new THREE.CanvasTexture(canvas));
    configureTextureFiltering(map, this.maxAnisotropy, wrap, THREE.SRGBColorSpace);
    return map;
  }

  private loadImage(path: string): Promise<HTMLImageElement | null> {
    return new Promise((resolve) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.decoding = 'async';
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = resolvePublicAsset(path);
    });
  }

  private resizeImageToCanvas(img: HTMLImageElement, maxSize: number): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.width = maxSize;
    canvas.height = maxSize;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(img, 0, 0, maxSize, maxSize);
    return canvas;
  }

  private upgradeMaterialsFromSource(
    source: HTMLImageElement | HTMLCanvasElement,
    targets: UpgradeTargetSet,
    normalOptions: DerivedNormalOptions | null,
    clampEdge = false,
  ): void {
    if (this.disposed) return;

    const wrap = clampEdge ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
    const prevMap = targets.primary[0]?.map;
    const prevNormal = targets.primary[0]?.normalMap;

    const diffuse = this.trackTexture(
      source instanceof HTMLCanvasElement
        ? new THREE.CanvasTexture(source)
        : new THREE.Texture(source),
    );
    configureTextureFiltering(diffuse, this.maxAnisotropy, wrap, THREE.SRGBColorSpace);
    if (prevMap && !clampEdge) {
      diffuse.repeat.copy(prevMap.repeat);
      diffuse.offset.copy(prevMap.offset);
    }

    const derivedNormal = normalOptions
      ? this.trackTexture(deriveNormalMap(source, this.maxAnisotropy, normalOptions))
      : null;
    if (derivedNormal && prevNormal && !clampEdge) {
      derivedNormal.repeat.copy(prevNormal.repeat);
      derivedNormal.offset.copy(prevNormal.offset);
    }

    const oldTextures = new Set<THREE.Texture>();
    for (const mat of targets.primary) {
      if (mat.map) oldTextures.add(mat.map);
      mat.map = diffuse;
      if (derivedNormal) {
        if (mat.normalMap) oldTextures.add(mat.normalMap);
        mat.normalMap = derivedNormal;
      }
      mat.needsUpdate = true;
    }

    if (derivedNormal && targets.normalSharers) {
      for (const mat of targets.normalSharers) {
        if (mat.normalMap) oldTextures.add(mat.normalMap);
        mat.normalMap = derivedNormal;
        mat.needsUpdate = true;
      }
    }

    // Release ONLY textures no longer referenced by ANY tracked material
    const stillReferenced = new Set<THREE.Texture>();
    for (const m of this.trackedMaterials) {
      const std = m as THREE.MeshStandardMaterial;
      if (std.map) stillReferenced.add(std.map);
      if (std.normalMap) stillReferenced.add(std.normalMap);
      if (std.bumpMap) stillReferenced.add(std.bumpMap);
      if (std.roughnessMap) stillReferenced.add(std.roughnessMap);
    }
    if (this.skyTexture) stillReferenced.add(this.skyTexture);
    for (const oldTex of oldTextures) {
      if (!stillReferenced.has(oldTex)) {
        this.releaseTexture(oldTex);
      }
    }
  }

  /**
   * Synthesizes seamless, zero-Voronoi, neutral wet salt-and-pepper crushed limestone/granite
   * gravel (2-6cm aggregate spanning pale wet ash to dark wet basalt) with uniform macro density
   * so world-space shader breakup produces zero visible tiling grid.
   */
  private paintSeamlessSaltAndPepperGravel(
    ctx: CanvasRenderingContext2D,
    size: number,
  ): void {
    // 1. Uniform neutral wet fine-grit bed (ZERO blue bias; avg sRGB ~142 pairs with #969898 ground tint)
    const imgData = ctx.createImageData(size, size);
    const data = imgData.data;
    for (let i = 0; i < data.length; i += 4) {
      const fine = (this.rng() - 0.5) * 34 + (this.rng() - 0.5) * 18;
      const mineral = (this.rng() - 0.5) * 4;
      const base = Math.max(82, Math.min(198, Math.round(142 + fine)));
      data[i] = Math.max(0, Math.min(255, Math.round(base + mineral)));
      data[i + 1] = base;
      data[i + 2] = Math.max(0, Math.min(255, Math.round(base - mineral * 0.7)));
      data[i + 3] = 255;
    }
    ctx.putImageData(imgData, 0, 0);

    const scale = size / 512;
    const areaScale = (size * size) / (512 * 512);

    const drawFacetedPebble = (
      cx: number,
      cy: number,
      rx: number,
      ry: number,
      angle: number,
      sides: number,
      tone: number,
      warm: number,
      withFacet: boolean,
    ): void => {
      const cosA = Math.cos(angle);
      const sinA = Math.sin(angle);
      const vx = new Float32Array(sides);
      const vy = new Float32Array(sides);
      for (let k = 0; k < sides; k++) {
        const a = (k / sides) * Math.PI * 2 + (this.rng() - 0.5) * 0.42;
        const radJitter = 0.72 + this.rng() * 0.42;
        const lx = Math.cos(a) * rx * radJitter;
        const ly = Math.sin(a) * ry * radJitter;
        vx[k] = lx * cosA - ly * sinA;
        vy[k] = lx * sinA + ly * cosA;
      }

      const margin = Math.max(rx, ry) * 1.4 + 2;
      const oxs = cx < margin ? [0, size] : cx > size - margin ? [0, -size] : [0];
      const oys = cy < margin ? [0, size] : cy > size - margin ? [0, -size] : [0];

      const rCol = Math.max(36, Math.min(238, Math.round(tone + warm)));
      const gCol = Math.max(36, Math.min(238, Math.round(tone)));
      const bCol = Math.max(36, Math.min(238, Math.round(tone - warm * 0.65)));
      const hi = Math.min(244, tone + 22);

      for (const ox of oxs) {
        for (const oy of oys) {
          const px = cx + ox;
          const py = cy + oy;

          // Subtle recessed ambient-occlusion crevice under each crushed stone for crisp Sobel normals
          ctx.fillStyle = 'rgba(26, 28, 29, 0.36)';
          ctx.beginPath();
          ctx.moveTo(px + vx[0] + 0.8 * scale, py + vy[0] + 1.0 * scale);
          for (let k = 1; k < sides; k++) {
            ctx.lineTo(px + vx[k] + 0.8 * scale, py + vy[k] + 1.0 * scale);
          }
          ctx.closePath();
          ctx.fill();

          // Fractured rock body
          ctx.fillStyle = `rgb(${rCol}, ${gCol}, ${bCol})`;
          ctx.beginPath();
          ctx.moveTo(px + vx[0], py + vy[0]);
          for (let k = 1; k < sides; k++) {
            ctx.lineTo(px + vx[k], py + vy[k]);
          }
          ctx.closePath();
          ctx.fill();

          // Upper fractured mineral facet highlight
          if (withFacet) {
            ctx.fillStyle = `rgba(${hi}, ${hi}, ${hi}, 0.36)`;
            ctx.beginPath();
            ctx.moveTo(px + vx[0] * 0.55 - 0.5 * scale, py + vy[0] * 0.55 - 0.5 * scale);
            for (let k = 1; k < Math.min(sides, 4); k++) {
              ctx.lineTo(px + vx[k] * 0.55 - 0.5 * scale, py + vy[k] * 0.55 - 0.5 * scale);
            }
            ctx.closePath();
            ctx.fill();
          }
        }
      }
    };

    const pickQuarryTone = (): { tone: number; warm: number } => {
      const roll = this.rng();
      if (roll < 0.32) {
        // Dark wet basalt / slate chips (maps to ~#34373a dark basalt in-engine)
        return { tone: 68 + this.rng() * 34, warm: (this.rng() - 0.5) * 3 };
      }
      if (roll < 0.70) {
        // Mid crushed granite / quarry screenings
        return { tone: 118 + this.rng() * 44, warm: (this.rng() - 0.42) * 5 };
      }
      // Pale crushed wet limestone / quartz ash "salt" aggregate (maps to ~#8e9194 pale wet ash)
      return { tone: 178 + this.rng() * 48, warm: (this.rng() - 0.45) * 4 };
    };

    // Tier A: Fine crushed screenings (1.0-2.0cm -> 2.8-5.6px at 512)
    const fineCount = Math.round(2500 * areaScale);
    for (let i = 0; i < fineCount; i++) {
      const { tone, warm } = pickQuarryTone();
      const rx = (1.4 + this.rng() * 1.5) * scale;
      const ry = rx * (0.62 + this.rng() * 0.48);
      drawFacetedPebble(
        this.rng() * size,
        this.rng() * size,
        rx,
        ry,
        this.rng() * Math.PI,
        5,
        tone,
        warm,
        false,
      );
    }

    // Tier B: Primary 2-4cm salt-and-pepper crushed limestone/granite pebbles (5.6-11.8px at 512)
    const medCount = Math.round(1220 * areaScale);
    for (let i = 0; i < medCount; i++) {
      const { tone, warm } = pickQuarryTone();
      const rx = (2.8 + this.rng() * 3.1) * scale;
      const ry = rx * (0.56 + this.rng() * 0.46);
      drawFacetedPebble(
        this.rng() * size,
        this.rng() * size,
        rx,
        ry,
        this.rng() * Math.PI,
        5 + (this.rng() > 0.5 ? 1 : 0),
        tone,
        warm,
        true,
      );
    }

    // Tier C: Occasional 4-6cm coarse angular crushed stones (12-17px at 512, low count to avoid tiling tells)
    const coarseCount = Math.round(135 * areaScale);
    for (let i = 0; i < coarseCount; i++) {
      const { tone, warm } = pickQuarryTone();
      const rx = (5.8 + this.rng() * 2.6) * scale;
      const ry = rx * (0.58 + this.rng() * 0.4);
      drawFacetedPebble(
        this.rng() * size,
        this.rng() * size,
        rx,
        ry,
        this.rng() * Math.PI,
        6,
        tone * 0.94,
        warm,
        true,
      );
    }

    // Tier D: Pinpoint pale limestone quartz & dark basalt CMOS salt-and-pepper micro-specks
    const speckCount = Math.round(2100 * areaScale);
    for (let i = 0; i < speckCount; i++) {
      const x = this.rng() * size;
      const y = this.rng() * size;
      const sw = (1.1 + this.rng() * 1.6) * scale;
      const sh = (1.0 + this.rng() * 1.5) * scale;
      const isSalt = this.rng() > 0.44;
      const v = isSalt
        ? 188 + Math.floor(this.rng() * 44)
        : 54 + Math.floor(this.rng() * 36);
      ctx.fillStyle = `rgba(${v}, ${v}, ${v}, ${(0.48 + this.rng() * 0.36).toFixed(2)})`;
      ctx.fillRect(x, y, sw, sh);
    }
  }

  /**
   * Fuses high-pass photographic stone micro-porosity from the fine-pebble quadrant of
   * ground_gravel_asphalt.png (zero giant Voronoi asphalt cracks!) onto our seamless neutral
   * wet salt-and-pepper crushed limestone/granite gravel bed.
   */
  private buildGradedGravelCanvas(img: HTMLImageElement, size: number): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;

    // 1. Base seamless crushed salt-and-pepper gravel aggregate (2-6cm neutral stones)
    this.paintSeamlessSaltAndPepperGravel(ctx, size);

    // 2. Extract mirrored seamless tile from ONLY the fine-pebble quadrant (no asphalt slabs!)
    const cropCanvas = document.createElement('canvas');
    cropCanvas.width = size;
    cropCanvas.height = size;
    const cropCtx = cropCanvas.getContext('2d', { willReadFrequently: true })!;
    const sx = Math.floor(img.naturalWidth * 0.56);
    const sy = Math.floor(img.naturalHeight * 0.56);
    const sw = Math.floor(img.naturalWidth * 0.36);
    const sh = Math.floor(img.naturalHeight * 0.36);
    const half = size * 0.5;
    for (let ty = 0; ty < 2; ty++) {
      for (let tx = 0; tx < 2; tx++) {
        cropCtx.save();
        cropCtx.translate(tx * half + (tx === 1 ? half : 0), ty * half + (ty === 1 ? half : 0));
        cropCtx.scale(tx === 1 ? -1 : 1, ty === 1 ? -1 : 1);
        cropCtx.drawImage(img, sx, sy, sw, sh, 0, 0, half, half);
        cropCtx.restore();
      }
    }

    // 3. High-pass filter (subtract low-freq blur) so ONLY crisp neutral rock micro-grit transfers
    const blurSmall = document.createElement('canvas');
    blurSmall.width = 24;
    blurSmall.height = 24;
    const blurSmallCtx = blurSmall.getContext('2d')!;
    blurSmallCtx.drawImage(cropCanvas, 0, 0, 24, 24);

    const blurFull = document.createElement('canvas');
    blurFull.width = size;
    blurFull.height = size;
    const blurFullCtx = blurFull.getContext('2d', { willReadFrequently: true })!;
    blurFullCtx.drawImage(blurSmall, 0, 0, size, size);

    const baseData = ctx.getImageData(0, 0, size, size);
    const cropData = cropCtx.getImageData(0, 0, size, size).data;
    const blurData = blurFullCtx.getImageData(0, 0, size, size).data;
    const out = baseData.data;

    for (let i = 0; i < out.length; i += 4) {
      const cLum = cropData[i] * 0.299 + cropData[i + 1] * 0.587 + cropData[i + 2] * 0.114;
      const bLum = blurData[i] * 0.299 + blurData[i + 1] * 0.587 + blurData[i + 2] * 0.114;
      const hp = (cLum - bLum) * 0.32;
      out[i] = Math.max(32, Math.min(242, Math.round(out[i] + hp)));
      out[i + 1] = Math.max(32, Math.min(242, Math.round(out[i + 1] + hp)));
      out[i + 2] = Math.max(32, Math.min(242, Math.round(out[i + 2] + hp)));
    }
    ctx.putImageData(baseData, 0, 0);

    return canvas;
  }

  /**
   * Sharpens photographic clapboard lap-siding shadow grooves, peeling-paint micro-grain,
   * and dark vertical rain-drip contrast so siding holds up cleanly at 1.5m close-up inspection.
   */
  private buildGradedClapboardCanvas(img: HTMLImageElement, size: number): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    ctx.drawImage(img, 0, 0, size, size);

    const imgData = ctx.getImageData(0, 0, size, size);
    const src = new Uint8ClampedArray(imgData.data);
    const out = imgData.data;

    // 1. Detect exact horizontal lap-siding groove rows from row-averaged luminance
    const rowLum = new Float32Array(size);
    for (let y = 0; y < size; y++) {
      let sum = 0;
      const rowOff = y * size * 4;
      for (let x = 0; x < size; x++) {
        const o = rowOff + x * 4;
        sum += src[o] * 0.299 + src[o + 1] * 0.587 + src[o + 2] * 0.114;
      }
      rowLum[y] = sum / size;
    }

    const grooveDarken = new Float32Array(size);
    const radius = Math.max(4, Math.round(size / 64));
    for (let y = 0; y < size; y++) {
      let localSum = 0;
      for (let dy = -radius; dy <= radius; dy++) {
        const sy = ((y + dy) % size + size) % size;
        localSum += rowLum[sy];
      }
      const localAvg = localSum / (radius * 2 + 1);
      const dip = localAvg - rowLum[y];
      grooveDarken[y] = dip > 8 ? Math.min(0.36, (dip - 8) * 0.011) : 0;
    }

    // 2. Apply 3x3 luminance unsharp mask + deepen exact lap-siding shadow grooves
    const sharpAmount = 0.54;
    for (let y = 0; y < size; y++) {
      const ym1 = ((y - 1 + size) % size) * size;
      const y0 = y * size;
      const yp1 = ((y + 1) % size) * size;
      const grooveMul = 1.0 - grooveDarken[y];

      for (let x = 0; x < size; x++) {
        const xm1 = (x - 1 + size) % size;
        const xp1 = (x + 1) % size;
        const idx = (y0 + x) * 4;

        const cR = src[idx];
        const cG = src[idx + 1];
        const cB = src[idx + 2];
        const cL = cR * 0.299 + cG * 0.587 + cB * 0.114;

        const nIdx = (ym1 + x) * 4;
        const sIdx = (yp1 + x) * 4;
        const wIdx = (y0 + xm1) * 4;
        const eIdx = (y0 + xp1) * 4;
        const avgL =
          ((src[nIdx] + src[sIdx] + src[wIdx] + src[eIdx]) * 0.299 +
            (src[nIdx + 1] + src[sIdx + 1] + src[wIdx + 1] + src[eIdx + 1]) * 0.587 +
            (src[nIdx + 2] + src[sIdx + 2] + src[wIdx + 2] + src[eIdx + 2]) * 0.114) *
          0.25;

        const detail = (cL - avgL) * sharpAmount;
        // Neutralize slight color casts while preserving weathered peeling-paint grain
        const r = (cR + detail) * grooveMul;
        const g = (cG + detail) * grooveMul;
        const b = (cB + detail) * grooveMul;
        const neutral = r * 0.299 + g * 0.587 + b * 0.114;
        out[idx] = Math.max(18, Math.min(242, Math.round(r * 0.78 + neutral * 0.22)));
        out[idx + 1] = Math.max(18, Math.min(242, Math.round(g * 0.78 + neutral * 0.22)));
        out[idx + 2] = Math.max(18, Math.min(240, Math.round(b * 0.76 + neutral * 0.24)));
      }
    }
    ctx.putImageData(imgData, 0, 0);

    // 3. Layer crisp dark vertical rainwater drip streaks & peeling-paint micro-flecks
    const scale = size / 512;
    ctx.save();
    ctx.globalCompositeOperation = 'multiply';
    const dripCount = Math.round(58 * scale);
    for (let i = 0; i < dripCount; i++) {
      const rx = this.rng() * size;
      const ry = this.rng() * size * 0.75;
      const rw = Math.max(1.2, (1.8 + this.rng() * 5.2) * scale);
      const rh = (44 + this.rng() * 190) * scale;
      const g = ctx.createLinearGradient(rx, ry, rx, ry + rh);
      const alpha = 0.08 + this.rng() * 0.15;
      g.addColorStop(0.0, `rgba(74, 78, 76, ${alpha.toFixed(2)})`);
      g.addColorStop(0.45, `rgba(88, 92, 90, ${(alpha * 0.72).toFixed(2)})`);
      g.addColorStop(1.0, 'rgba(255, 255, 255, 0.0)');
      ctx.fillStyle = g;
      ctx.fillRect(rx, ry, rw, rh);
    }
    ctx.restore();

    // Fine chipped / peeling exterior paint micro-grain specks
    const flakeCount = Math.round(240 * scale);
    for (let i = 0; i < flakeCount; i++) {
      const fx = this.rng() * size;
      const fy = this.rng() * size;
      const fw = (3 + this.rng() * 14) * scale;
      const fh = Math.max(1, (1.2 + this.rng() * 3.0) * scale);
      ctx.fillStyle = `rgba(82, 84, 80, ${(0.08 + this.rng() * 0.16).toFixed(2)})`;
      ctx.fillRect(fx, fy, fw, fh);
    }

    return canvas;
  }

  /**
   * Composites sky_overcast_combat.png with a luminous milky-white misty overcast
   * veil matching bodycam_game.webp's bright diffuse winter sky.
   */
  private buildMistyOvercastSkyCanvas(img: HTMLImageElement): HTMLCanvasElement {
    const w = this.mobileMode ? 512 : 1024;
    const h = this.mobileMode ? 256 : 512;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d')!;

    ctx.drawImage(img, 0, 0, w, h);

    // Luminous milky-white overcast sky veil lifting dark storm clouds smoothly
    const veil = ctx.createLinearGradient(0, 0, 0, h);
    veil.addColorStop(0.0, 'rgba(202, 212, 222, 0.56)');
    veil.addColorStop(0.28, 'rgba(218, 226, 234, 0.64)');
    veil.addColorStop(0.47, 'rgba(226, 233, 240, 0.72)');
    veil.addColorStop(0.52, 'rgba(182, 192, 200, 0.58)');
    veil.addColorStop(0.62, 'rgba(116, 124, 132, 0.36)');
    veil.addColorStop(1.0, 'rgba(84, 92, 100, 0.24)');
    ctx.fillStyle = veil;
    ctx.fillRect(0, 0, w, h);

    return canvas;
  }

  /**
   * Crops a single photographic woven burlap fabric patch from sandbag_burlap_tactical.png
   * so individual sculpted 3D sandbags show authentic dusty olive-tan burlap weave.
   */
  private extractSingleBagBurlapCanvas(img: HTMLImageElement): HTMLCanvasElement {
    const size = 256;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;

    const sx = Math.floor(img.naturalWidth * 0.36);
    const sy = Math.floor(img.naturalHeight * 0.275);
    const sw = Math.floor(img.naturalWidth * 0.27);
    const sh = Math.floor(img.naturalHeight * 0.085);

    const half = size * 0.5;
    for (let ty = 0; ty < 2; ty++) {
      for (let tx = 0; tx < 2; tx++) {
        ctx.save();
        ctx.translate(tx * half + (tx === 1 ? half : 0), ty * half + (ty === 1 ? half : 0));
        ctx.scale(tx === 1 ? -1 : 1, ty === 1 ? -1 : 1);
        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, half, half);
        ctx.restore();
      }
    }

    // Subtle olive-tan dust wash to match #7e7663 dusty burlap
    ctx.fillStyle = 'rgba(126, 118, 99, 0.22)';
    ctx.fillRect(0, 0, size, size);

    const edgeShade = ctx.createLinearGradient(0, 0, size, 0);
    edgeShade.addColorStop(0.0, 'rgba(38, 34, 24, 0.28)');
    edgeShade.addColorStop(0.14, 'rgba(38, 34, 24, 0.0)');
    edgeShade.addColorStop(0.86, 'rgba(38, 34, 24, 0.0)');
    edgeShade.addColorStop(1.0, 'rgba(38, 34, 24, 0.28)');
    ctx.fillStyle = edgeShade;
    ctx.fillRect(0, 0, size, size);

    return canvas;
  }

  private async loadAllPhotographicTextures(): Promise<void> {
    const derivedSize = this.mobileMode ? 256 : 512;

    const tasks: Array<Promise<void>> = [
      this.loadImage('/textures/ground_gravel_asphalt.png').then((img) => {
        if (!img) return;
        const graded = this.buildGradedGravelCanvas(img, derivedSize);
        this.upgradeMaterialsFromSource(
          graded,
          {
            primary: [this.ground, this.groundWet],
            normalSharers: this.mobileMode
              ? [this.rubbleStone, this.vehicleTire]
              : [this.vehicleTire],
          },
          { normalStrength: 1.75, derivedSize },
          false,
        );
      }),
      this.loadImage('/textures/house_clapboard_weathered.png').then((img) => {
        if (!img) return;
        const gradedClapboard = this.buildGradedClapboardCanvas(img, this.mobileMode ? 256 : 1024);
        this.upgradeMaterialsFromSource(
          gradedClapboard,
          {
            primary: [this.clapboard],
            normalSharers: this.mobileMode ? undefined : [this.roofShingle],
          },
          this.mobileMode ? null : { normalStrength: 2.3, derivedSize },
          false,
        );
      }),
      this.loadImage('/textures/concrete_barrier_worn.png').then((img) => {
        if (!img) return;
        const src = this.mobileMode ? this.resizeImageToCanvas(img, 256) : img;
        this.upgradeMaterialsFromSource(
          src,
          {
            primary: this.mobileMode
              ? [
                  this.concrete,
                  this.concreteDark,
                  this.rubbleStone,
                  this.sandbag,
                  this.interiorWall,
                  this.vehicleArmor,
                  this.roofShingle,
                  this.gunmetal,
                  this.metalDark,
                ]
              : [
                  this.concrete,
                  this.concreteDark,
                  this.rubbleStone,
                  this.interiorWall,
                  this.vehicleArmor,
                ],
            normalSharers: this.mobileMode
              ? [
                  this.clapboard,
                  this.roofShingle,
                  this.porchTrim,
                  this.metalScaffold,
                  this.metalDark,
                  this.gunmetal,
                  this.polymerBlack,
                  this.barrelRed,
                  this.containerOlive,
                  this.containerRust,
                  this.fenceMesh,
                ]
              : [
                  this.metalScaffold,
                  this.metalDark,
                  this.gunmetal,
                  this.polymerBlack,
                  this.barrelRed,
                  this.sandbag,
                  this.fenceMesh,
                  this.porchTrim,
                  this.containerOlive,
                  this.containerRust,
                ],
          },
          { normalStrength: 1.75, derivedSize },
          false,
        );
      }),
      this.loadImage('/textures/container_corrugated_olive.png').then((img) => {
        if (!img) return;
        const src = this.mobileMode ? this.resizeImageToCanvas(img, 256) : img;
        this.upgradeMaterialsFromSource(
          src,
          { primary: [this.containerOlive, this.containerRust] },
          null,
          false,
        );
      }),
      this.loadImage('/textures/tactical_fence_clean.png').then((img) => {
        if (!img) return;
        const sageCanvas = this.buildSageFenceTarpCanvas(
          this.mobileMode ? 256 : 512,
          this.mobileMode ? 128 : 256,
          img,
        );
        this.upgradeMaterialsFromSource(sageCanvas, { primary: [this.fenceMesh] }, null, true);
      }),
      this.loadImage('/textures/sky_overcast_combat.png').then((img) => {
        if (!img || this.disposed) return;
        const oldSky = this.skyTexture;
        const mistyCanvas = this.buildMistyOvercastSkyCanvas(img);
        const skyTex = this.trackTexture(new THREE.CanvasTexture(mistyCanvas));
        skyTex.colorSpace = THREE.SRGBColorSpace;
        skyTex.mapping = THREE.EquirectangularReflectionMapping;
        skyTex.generateMipmaps = true;
        skyTex.minFilter = THREE.LinearMipmapLinearFilter;
        skyTex.magFilter = THREE.LinearFilter;
        skyTex.needsUpdate = true;

        this.skyTexture = skyTex;
        this.releaseTexture(oldSky);

        for (const listener of this.skyListeners) {
          listener(skyTex);
        }
      }),
    ];

    // Desktop-only dedicated burlap + gunmetal photographic upgrades (keeps mobile strictly <= 11 textures)
    if (!this.mobileMode) {
      tasks.push(
        this.loadImage('/textures/sandbag_burlap_tactical.png').then((img) => {
          if (!img) return;
          const singleBurlap = this.extractSingleBagBurlapCanvas(img);
          this.upgradeMaterialsFromSource(singleBurlap, { primary: [this.sandbag] }, null, false);
        }),
        this.loadImage('/textures/weapon_gunmetal_receiver.png').then((img) => {
          if (!img) return;
          this.upgradeMaterialsFromSource(
            img,
            { primary: [this.gunmetal, this.metalDark] },
            null,
            false,
          );
        }),
      );
    }

    await Promise.allSettled(tasks);
  }

  // =========================================================================
  // Deterministic Procedural Canvas2D Texture Synthesizers (Seeded RNG Only)
  // =========================================================================

  private buildProceduralSkyTexture(): THREE.CanvasTexture {
    const w = this.mobileMode ? 512 : 1024;
    const h = this.mobileMode ? 256 : 512;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Sky canvas context failed.');

    // Luminous milky-white pale winter overcast sky matching bodycam_game.webp
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0.0, '#b4c0cc');
    grad.addColorStop(0.24, '#ccd6e0');
    grad.addColorStop(0.45, '#e2e9ef');
    grad.addColorStop(0.51, '#b8c2ca');
    grad.addColorStop(0.58, '#7c858d');
    grad.addColorStop(1.0, '#586068');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    for (let i = 0; i < 95; i++) {
      const cx = this.rng() * w;
      const cy = this.rng() * h * 0.46;
      const rx = (28 + this.rng() * 90) * (w / 1024);
      const ry = (12 + this.rng() * 32) * (h / 512);
      const shade = 165 + Math.floor(this.rng() * 58);
      const alpha = 0.08 + this.rng() * 0.14;
      ctx.fillStyle = `rgba(${shade}, ${shade + 5}, ${shade + 10}, ${alpha.toFixed(3)})`;
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      ctx.fill();
    }

    // Soft misty horizon woodland band
    ctx.fillStyle = 'rgba(118, 126, 134, 0.42)';
    const step = Math.max(4, Math.floor(6 * (w / 1024)));
    for (let x = 0; x < w; x += step) {
      const bh = (6 + Math.floor(this.rng() * 16)) * (h / 512);
      ctx.fillRect(x, h * 0.51 - bh, step + 1, bh + 14 * (h / 512));
    }

    const tex = this.trackTexture(new THREE.CanvasTexture(canvas));
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.mapping = THREE.EquirectangularReflectionMapping;
    tex.generateMipmaps = true;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.needsUpdate = true;
    return tex;
  }

  /**
   * Neutral wet crushed salt-and-pepper limestone/granite gravel matching bodycam_game.webp.
   */
  private buildProceduralGroundCanvas(size: number): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    this.paintSeamlessSaltAndPepperGravel(ctx, size);
    return canvas;
  }

  private buildProceduralClapboardCanvas(size: number): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;
    const scale = size / 512;

    const planks = 12;
    const plankH = size / planks;

    for (let p = 0; p < planks; p++) {
      const y = p * plankH;
      const base = 206 + Math.floor((this.rng() - 0.5) * 14);
      const grad = ctx.createLinearGradient(0, y, 0, y + plankH);
      grad.addColorStop(0.0, `rgb(${base - 38}, ${base - 38}, ${base - 40})`);
      grad.addColorStop(0.1, `rgb(${base - 4}, ${base - 4}, ${base - 6})`);
      grad.addColorStop(0.82, `rgb(${base - 8}, ${base - 8}, ${base - 10})`);
      grad.addColorStop(0.93, `rgb(${base + 6}, ${base + 6}, ${base + 4})`);
      grad.addColorStop(1.0, `rgb(${base - 86}, ${base - 86}, ${base - 88})`);
      ctx.fillStyle = grad;
      ctx.fillRect(0, y, size, plankH);

      // Sharp horizontal lap-siding shadow groove at board overlap
      ctx.fillStyle = 'rgba(38, 40, 42, 0.72)';
      ctx.fillRect(0, y + plankH - Math.max(2, 2.5 * scale), size, Math.max(2, 2.5 * scale));

      // Fine lengthwise peeling-paint micro-grain
      for (let s = 0; s < 20; s++) {
        const sx = this.rng() * size;
        const sw = (10 + this.rng() * 72) * scale;
        const sh = Math.max(1, (1.2 + this.rng() * 4.2) * scale);
        const dark = this.rng() > 0.25;
        ctx.fillStyle = dark
          ? `rgba(74, 76, 74, ${(0.09 + this.rng() * 0.2).toFixed(2)})`
          : `rgba(232, 234, 230, ${(0.12 + this.rng() * 0.18).toFixed(2)})`;
        ctx.fillRect(sx, y + this.rng() * Math.max(1, plankH - sh - 2), sw, sh);
      }
    }

    // Crisp dark vertical rainwater drip streaks
    for (let i = 0; i < 64; i++) {
      const rx = this.rng() * size;
      const ry = this.rng() * size * 0.7;
      const rw = Math.max(1, (1.6 + this.rng() * 5.8) * scale);
      const rh = (60 + this.rng() * 240) * scale;
      ctx.fillStyle = `rgba(52, 56, 56, ${(0.07 + this.rng() * 0.14).toFixed(2)})`;
      ctx.fillRect(rx, ry, rw, rh);
    }

    return canvas;
  }

  private buildProceduralConcreteCanvas(size: number): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;

    ctx.fillStyle = '#929699';
    ctx.fillRect(0, 0, size, size);

    const step = Math.max(32, Math.floor(size / 8));
    for (let y = 0; y < size; y += step) {
      ctx.fillStyle = 'rgba(48, 52, 56, 0.18)';
      ctx.fillRect(0, y, size, 2);
    }

    const grain = Math.floor((size * size) / 95);
    for (let i = 0; i < grain; i++) {
      const x = this.rng() * size;
      const y = this.rng() * size;
      const s = 1 + this.rng() * 4;
      const v = 104 + Math.floor(this.rng() * 72);
      ctx.fillStyle = `rgba(${v}, ${v + 1}, ${v + 3}, 0.28)`;
      ctx.fillRect(x, y, s, s);
    }

    for (let i = 0; i < 28; i++) {
      const x = this.rng() * size;
      const w = Math.max(2, (4 + this.rng() * 12) * (size / 512));
      ctx.fillStyle = `rgba(60, 64, 66, ${(0.07 + this.rng() * 0.12).toFixed(2)})`;
      ctx.fillRect(x, 0, w, size);
    }

    return canvas;
  }

  private buildProceduralContainerCanvas(size: number): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;

    const ribs = 8;
    const ribW = size / ribs;
    for (let i = 0; i < ribs; i++) {
      const x = i * ribW;
      const g = ctx.createLinearGradient(x, 0, x + ribW, 0);
      g.addColorStop(0.0, '#444c3d');
      g.addColorStop(0.22, '#69725d');
      g.addColorStop(0.45, '#59634f');
      g.addColorStop(0.65, '#3b4235');
      g.addColorStop(0.85, '#626b58');
      g.addColorStop(1.0, '#444c3d');
      ctx.fillStyle = g;
      ctx.fillRect(x, 0, ribW + 1, size);
    }

    for (let i = 0; i < 180; i++) {
      const x = this.rng() * size;
      const y = this.rng() * size;
      const w = (3 + this.rng() * 14) * (size / 512);
      const h = (4 + this.rng() * 26) * (size / 512);
      ctx.fillStyle = this.rng() > 0.35 ? 'rgba(42, 48, 52, 0.5)' : 'rgba(104, 68, 46, 0.42)';
      ctx.fillRect(x, y, w, h);
    }

    return canvas;
  }

  private buildProceduralBurlapCanvas(size: number): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;

    ctx.fillStyle = '#827a66';
    ctx.fillRect(0, 0, size, size);

    for (let i = 0; i < 55; i++) {
      const x = this.rng() * size;
      const y = this.rng() * size;
      const r = 8 + this.rng() * 28;
      const dark = this.rng() > 0.45;
      ctx.fillStyle = dark
        ? `rgba(60, 54, 42, ${(0.08 + this.rng() * 0.14).toFixed(2)})`
        : `rgba(154, 144, 120, ${(0.06 + this.rng() * 0.12).toFixed(2)})`;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
    }

    for (let y = 0; y < size; y += 3) {
      const tone = 114 + Math.floor((this.rng() - 0.5) * 28);
      ctx.fillStyle = `rgba(${tone + 10}, ${tone + 4}, ${tone - 12}, 0.34)`;
      ctx.fillRect(0, y, size, 1.4);
    }
    for (let x = 0; x < size; x += 3) {
      const tone = 106 + Math.floor((this.rng() - 0.5) * 26);
      ctx.fillStyle = `rgba(${tone + 8}, ${tone + 2}, ${tone - 14}, 0.32)`;
      ctx.fillRect(x, 0, 1.4, size);
    }

    return canvas;
  }

  /**
   * 2-panel translucent muted olive-green (#3a4d3f rendered) woven chain-link porch privacy netting atlas:
   * - Left half (u in [0, 0.5]): left porch span with smaller (~42% height, NO underline) faded dusty pale-grey "BRUK" tag
   * - Right half (u in [0.5, 1.0]): clean weathered olive-green chain-link netting with subtle dusty scuffs
   * Woven-mesh alpha pores let the white wooden porch balusters show softly behind the tarp!
   */
  private buildSageFenceTarpCanvas(
    w: number,
    h: number,
    sourceImg: HTMLImageElement | null,
  ): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    const halfW = Math.floor(w * 0.5);

    if (sourceImg) {
      // Draw photographic clean woven fence fabric across both spans (muted weathered olive-green)
      ctx.drawImage(sourceImg, 0, 0, halfW, h);
      ctx.save();
      ctx.translate(w, 0);
      ctx.scale(-1, 1);
      ctx.drawImage(sourceImg, 0, 0, halfW, h);
      ctx.restore();

      // Gentle weathered olive-sage wash so final rendered tarp reads #3a4d3f..#4c6252 (matching bodycam_game.webp!)
      ctx.fillStyle = 'rgba(74, 102, 84, 0.42)';
      ctx.fillRect(0, 0, w, h);
    } else {
      const grad = ctx.createLinearGradient(0, 0, 0, h);
      grad.addColorStop(0.0, '#445b49');
      grad.addColorStop(0.48, '#506a56');
      grad.addColorStop(0.86, '#465d4b');
      grad.addColorStop(1.0, '#3c5040');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);

      // Subtle diagonal tension folds & diamond wire shadow
      for (let i = 0; i < 18; i++) {
        const y = this.rng() * h;
        ctx.strokeStyle = `rgba(30, 42, 34, ${(0.08 + this.rng() * 0.11).toFixed(2)})`;
        ctx.lineWidth = Math.max(2, (4 + this.rng() * 10) * (h / 256));
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.quadraticCurveTo(w * 0.5, y + (this.rng() - 0.5) * 28, w, y + (this.rng() - 0.5) * 18);
        ctx.stroke();
      }
      ctx.strokeStyle = 'rgba(132, 148, 138, 0.30)';
      ctx.lineWidth = Math.max(1, 1.5 * (h / 256));
      const wireStep = Math.max(12, Math.floor(20 * (h / 256)));
      for (let i = -h; i < w + h; i += wireStep) {
        ctx.beginPath();
        ctx.moveTo(i, 0);
        ctx.lineTo(i + h, h);
        ctx.moveTo(i + h, 0);
        ctx.lineTo(i, h);
        ctx.stroke();
      }
    }

    // Subtle mud splatter along lower hem
    for (let i = 0; i < 160; i++) {
      const x = this.rng() * w;
      const y = h - Math.pow(this.rng(), 2.2) * h * 0.2;
      const r = (1.2 + this.rng() * 4.2) * (h / 256);
      ctx.fillStyle = `rgba(76, 72, 60, ${(0.15 + this.rng() * 0.24).toFixed(2)})`;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
    }

    // --- LEFT PANEL: Faded, weathered ~42% height dusty pale-grey aerosol "BRUK" (NO underline!) ---
    const s = h / 256;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    const drawBrukStrokes = (strokeStyle: string, widthMul: number, ox = 0, oy = 0): void => {
      ctx.strokeStyle = strokeStyle;
      ctx.lineWidth = 4.8 * s * widthMul;
      // Left-of-center at mid-lower height (~42% tarp height, NO white underline!)
      const bx = halfW * 0.26 + ox;
      const by = h * 0.33 + oy;
      const ls = 0.56 * s;

      // Crooked hand-sprayed B
      ctx.beginPath();
      ctx.moveTo(bx + 6 * ls, by + 178 * ls);
      ctx.lineTo(bx + 14 * ls, by + 16 * ls);
      ctx.bezierCurveTo(bx + 68 * ls, by + 10 * ls, bx + 66 * ls, by + 84 * ls, bx + 16 * ls, by + 94 * ls);
      ctx.bezierCurveTo(bx + 76 * ls, by + 92 * ls, bx + 72 * ls, by + 176 * ls, bx + 4 * ls, by + 178 * ls);
      ctx.stroke();

      // Crooked hand-sprayed R
      const rx = bx + 66 * ls;
      ctx.beginPath();
      ctx.moveTo(rx + 6 * ls, by + 174 * ls);
      ctx.lineTo(rx + 12 * ls, by + 22 * ls);
      ctx.bezierCurveTo(rx + 62 * ls, by + 14 * ls, rx + 62 * ls, by + 88 * ls, rx + 14 * ls, by + 98 * ls);
      ctx.lineTo(rx + 62 * ls, by + 176 * ls);
      ctx.stroke();

      // Crooked hand-sprayed U
      const ux = bx + 130 * ls;
      ctx.beginPath();
      ctx.moveTo(ux + 8 * ls, by + 36 * ls);
      ctx.lineTo(ux + 5 * ls, by + 148 * ls);
      ctx.quadraticCurveTo(ux + 30 * ls, by + 186 * ls, ux + 54 * ls, by + 140 * ls);
      ctx.lineTo(ux + 58 * ls, by + 28 * ls);
      ctx.stroke();

      // Crooked hand-sprayed K
      const kx = bx + 190 * ls;
      ctx.beginPath();
      ctx.moveTo(kx + 8 * ls, by + 20 * ls);
      ctx.lineTo(kx + 4 * ls, by + 178 * ls);
      ctx.moveTo(kx + 58 * ls, by + 28 * ls);
      ctx.lineTo(kx + 10 * ls, by + 102 * ls);
      ctx.lineTo(kx + 64 * ls, by + 180 * ls);
      ctx.stroke();
    };

    // Soft speckled dusty pale-grey aerosol overspray + weathered low-contrast core (ZERO bright white!)
    drawBrukStrokes('rgba(162, 170, 160, 0.16)', 2.1, 0, 0);
    drawBrukStrokes('rgba(176, 182, 174, 0.54)', 1.0, 0, 0);
    drawBrukStrokes('rgba(186, 192, 184, 0.28)', 0.52, 1.0 * s, -0.8 * s);

    // Fine dusty aerosol overspray speckles around BRUK
    for (let sp = 0; sp < 75; sp++) {
      ctx.fillStyle = `rgba(176, 182, 174, ${(0.1 + this.rng() * 0.22).toFixed(2)})`;
      ctx.fillRect(
        halfW * 0.24 + this.rng() * 148 * s,
        h * 0.3 + this.rng() * 112 * s,
        Math.max(1, 1.6 * s),
        Math.max(1, 1.6 * s),
      );
    }

    // --- RIGHT PANEL: Subtle weathered chalk scuffs (keeps clean netting behind overlaid decals) ---
    ctx.strokeStyle = 'rgba(170, 178, 168, 0.14)';
    ctx.lineWidth = 4.2 * s;
    for (let st = 0; st < 3; st++) {
      let px = halfW + halfW * (0.28 + st * 0.14);
      let py = h * (0.4 + this.rng() * 0.2);
      ctx.beginPath();
      ctx.moveTo(px, py);
      for (let k = 0; k < 3; k++) {
        px += (this.rng() - 0.38) * 28 * s;
        py += (this.rng() - 0.48) * 26 * s;
        ctx.lineTo(px, py);
      }
      ctx.stroke();
    }
    ctx.restore();

    // Reinforced stitched hem borders per panel
    ctx.strokeStyle = 'rgba(34, 48, 38, 0.56)';
    ctx.lineWidth = Math.max(3, 6 * s);
    ctx.strokeRect(3, 3, halfW - 6, h - 6);
    ctx.strokeRect(halfW + 3, 3, halfW - 6, h - 6);

    // Woven-mesh micro-alpha pores + subtle chain-link grain breakup so balusters bleed through naturally!
    const imgData = ctx.getImageData(0, 0, w, h);
    const data = imgData.data;
    for (let y = 0; y < h; y++) {
      const poreY = y % 3 === 0 ? 1 : 0;
      for (let x = 0; x < w; x++) {
        const poreX = x % 3 === 0 ? 1 : 0;
        const idx = (y * w + x) * 4;
        // Solid hem edges, fine woven transparency across interior mesh (alpha ~ 0.72..0.92)
        const nearBorder = x < 6 || x > w - 7 || Math.abs(x - halfW) < 4 || y < 6 || y > h - 7;
        if (nearBorder) {
          data[idx + 3] = 248;
        } else if (poreX && poreY) {
          data[idx + 3] = 164;
        } else {
          data[idx + 3] = 228;
        }
      }
    }
    ctx.putImageData(imgData, 0, 0);

    return canvas;
  }

  private buildProceduralChainlinkCanvas(size: number): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;
    ctx.clearRect(0, 0, size, size);

    const step = Math.max(16, Math.floor(size / 8));
    ctx.lineWidth = Math.max(2, 3.0 * (size / 256));
    ctx.strokeStyle = 'rgba(164, 172, 178, 0.95)';
    for (let i = -size; i < size * 2; i += step) {
      ctx.beginPath();
      ctx.moveTo(i, 0);
      ctx.lineTo(i + size, size);
      ctx.moveTo(i + size, 0);
      ctx.lineTo(i, size);
      ctx.stroke();
    }

    ctx.fillStyle = 'rgba(202, 210, 216, 0.95)';
    const halfStep = step * 0.5;
    for (let y = 0; y <= size; y += halfStep) {
      for (let x = 0; x <= size; x += halfStep) {
        if ((Math.round(x / halfStep) + Math.round(y / halfStep)) % 2 === 0) {
          ctx.fillRect(x - 1.5, y - 1.5, 3, 3);
        }
      }
    }

    return canvas;
  }

  private buildProceduralGunmetalCanvas(size: number): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;

    ctx.fillStyle = '#50565c';
    ctx.fillRect(0, 0, size, size);

    for (let i = 0; i < 650; i++) {
      const x = this.rng() * size;
      const y = this.rng() * size;
      const len = 10 + this.rng() * 48;
      const v = 64 + Math.floor(this.rng() * 52);
      ctx.fillStyle = `rgba(${v}, ${v + 2}, ${v + 5}, 0.26)`;
      ctx.fillRect(x, y, len, 1.5);
    }

    ctx.strokeStyle = 'rgba(168, 178, 188, 0.24)';
    ctx.lineWidth = 1;
    for (let i = 0; i < 36; i++) {
      const x = this.rng() * size;
      const y = this.rng() * size;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + (this.rng() - 0.5) * 28, y + (this.rng() - 0.5) * 14);
      ctx.stroke();
    }

    return canvas;
  }

  /**
   * Neutral mid-light weathered splintered timber planks (5 wide boards matching scaffold
   * plank V-pitch, seamless lengthwise wood grain fibers, knots, drying checks, and mud/sawdust
   * edge stains) — also reused as bumpMap for zero-cost crisp wood-grain relief!
   */
  private buildProceduralWoodPlanksCanvas(size: number): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;
    const scale = size / 512;

    const planks = 5;
    const ph = size / planks;
    const steps = 28;

    for (let p = 0; p < planks; p++) {
      const y = p * ph;
      const tone = 182 + Math.floor((this.rng() - 0.5) * 20);

      // Base board gradient with damp mud/water darkening near outer board edges
      const edgeGrad = ctx.createLinearGradient(0, y, 0, y + ph);
      edgeGrad.addColorStop(0.0, `rgb(${tone - 22}, ${tone - 24}, ${tone - 26})`);
      edgeGrad.addColorStop(0.12, `rgb(${tone + 2}, ${tone}, ${tone - 3})`);
      edgeGrad.addColorStop(0.52, `rgb(${tone + 6}, ${tone + 4}, ${tone + 1})`);
      edgeGrad.addColorStop(0.88, `rgb(${tone - 2}, ${tone - 4}, ${tone - 7})`);
      edgeGrad.addColorStop(1.0, `rgb(${tone - 26}, ${tone - 28}, ${tone - 30})`);
      ctx.fillStyle = edgeGrad;
      ctx.fillRect(0, y, size, ph);

      // Pick 2-3 realistic knot centers per plank so fibers subtly bend around knots
      const knotCount = 2 + (this.rng() > 0.5 ? 1 : 0);
      const knots: Array<{ kx: number; ky: number; krx: number; kry: number }> = [];
      for (let k = 0; k < knotCount; k++) {
        knots.push({
          kx: (0.12 + this.rng() * 0.76) * size,
          ky: y + (0.22 + this.rng() * 0.56) * ph,
          krx: (8 + this.rng() * 11) * scale,
          kry: (3.2 + this.rng() * 4.5) * scale,
        });
      }

      // 52 seamless periodic lengthwise cellulose wood-grain fibers per plank
      const fiberCount = Math.round(52 * scale);
      for (let f = 0; f < fiberCount; f++) {
        const baseY = y + 3 * scale + (f / Math.max(1, fiberCount)) * (ph - 6 * scale);
        const freq = 1 + Math.floor(this.rng() * 3);
        const phase = this.rng() * Math.PI * 2;
        const amp = (0.8 + this.rng() * 2.2) * scale;
        const dark = this.rng() > 0.34;
        ctx.strokeStyle = dark
          ? `rgba(74, 68, 62, ${(0.1 + this.rng() * 0.22).toFixed(2)})`
          : `rgba(228, 224, 216, ${(0.08 + this.rng() * 0.16).toFixed(2)})`;
        ctx.lineWidth = Math.max(0.8, (0.8 + this.rng() * 1.6) * scale);
        ctx.beginPath();
        for (let s = 0; s <= steps; s++) {
          const t = s / steps;
          const px = t * size;
          let py = baseY + Math.sin(t * Math.PI * 2 * freq + phase) * amp;
          // Deflect grain lines organically around wood knots
          for (const kn of knots) {
            const dx = px - kn.kx;
            const dy = py - kn.ky;
            const d2 = (dx * dx) / (kn.krx * kn.krx * 4.8) + (dy * dy) / (kn.kry * kn.kry * 6.5);
            if (d2 < 1.0) {
              const push = (1.0 - d2) * kn.kry * 0.95;
              py += dy >= 0 ? push : -push;
            }
          }
          py = Math.max(y + 1, Math.min(y + ph - 2.5, py));
          if (s === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.stroke();
      }

      // Draw elliptical dark heartwood knots + concentric annual rings
      for (const kn of knots) {
        for (let ring = 3; ring >= 1; ring--) {
          const rMul = 0.55 + ring * 0.34;
          ctx.strokeStyle = `rgba(72, 64, 56, ${(0.18 + (4 - ring) * 0.1).toFixed(2)})`;
          ctx.lineWidth = Math.max(1, 1.3 * scale);
          ctx.beginPath();
          ctx.ellipse(kn.kx, kn.ky, kn.krx * rMul, kn.kry * rMul, 0, 0, Math.PI * 2);
          ctx.stroke();
        }
        ctx.fillStyle = 'rgba(58, 50, 44, 0.72)';
        ctx.beginPath();
        ctx.ellipse(kn.kx, kn.ky, kn.krx * 0.48, kn.kry * 0.52, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = 'rgba(32, 28, 24, 0.82)';
        ctx.fillRect(kn.kx - kn.krx * 0.35, kn.ky - 0.8 * scale, kn.krx * 0.7, 1.5 * scale);
      }

      // Fine lengthwise splinter checks & drying cracks with bright splinter lip
      const checkCount = 4 + Math.floor(this.rng() * 4);
      for (let c = 0; c < checkCount; c++) {
        const cx = this.rng() * size;
        const cy = y + (0.1 + this.rng() * 0.8) * ph;
        const clen = (28 + this.rng() * 115) * scale;
        const ch = Math.max(1, (1.1 + this.rng() * 1.4) * scale);
        ctx.fillStyle = 'rgba(46, 42, 38, 0.64)';
        ctx.fillRect(cx, cy, clen, ch);
        ctx.fillStyle = 'rgba(224, 218, 208, 0.34)';
        ctx.fillRect(cx, cy - ch * 0.7, clen * 0.85, ch * 0.65);
      }

      // Mud, boot-scuff & sawdust weathering stains along board edges
      for (let st = 0; st < 16; st++) {
        const sx = this.rng() * size;
        const nearEdge = this.rng() > 0.35;
        const sy = nearEdge
          ? y + (this.rng() > 0.5 ? this.rng() * ph * 0.2 : ph - this.rng() * ph * 0.22)
          : y + this.rng() * ph;
        const sw = (14 + this.rng() * 46) * scale;
        const sh = (4 + this.rng() * 14) * scale;
        const isSawdust = this.rng() > 0.62;
        ctx.fillStyle = isSawdust
          ? `rgba(218, 210, 194, ${(0.08 + this.rng() * 0.14).toFixed(2)})`
          : `rgba(82, 74, 64, ${(0.1 + this.rng() * 0.18).toFixed(2)})`;
        ctx.fillRect(sx, sy, sw, sh);
      }

      // Crisp beveled board joint groove
      const seamH = Math.max(2, 2.5 * scale);
      ctx.fillStyle = 'rgba(214, 210, 204, 0.28)';
      ctx.fillRect(0, y + 1, size, Math.max(1, 1.4 * scale));
      ctx.fillStyle = 'rgba(42, 40, 38, 0.72)';
      ctx.fillRect(0, y + ph - seamH, size, seamH);
    }

    return canvas;
  }

  /**
   * Weathered slatted pine military supply crate with crisp plank seams, dark riveted corner
   * steel brackets, and bold olive/black "5.56 NATO" ordnance stencils (also reused as bumpMap!).
   */
  private buildProceduralAmmoCrateCanvas(size: number): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;
    const scale = size / 512;

    // 1. Slatted weathered pine planks with crisp bevel seams & fine grain fibers
    const planks = 6;
    const ph = size / planks;
    for (let p = 0; p < planks; p++) {
      const y = p * ph;
      const base = 160 + Math.floor((this.rng() - 0.5) * 18);
      const grad = ctx.createLinearGradient(0, y, 0, y + ph);
      grad.addColorStop(0.0, `rgb(${base + 18}, ${base + 6}, ${base - 18})`);
      grad.addColorStop(0.14, `rgb(${base + 14}, ${base + 2}, ${base - 22})`);
      grad.addColorStop(0.86, `rgb(${base + 6}, ${base - 6}, ${base - 28})`);
      grad.addColorStop(1.0, `rgb(${base - 24}, ${base - 32}, ${base - 48})`);
      ctx.fillStyle = grad;
      ctx.fillRect(0, y, size, ph);

      // Wavy pine wood grain fibers
      for (let g = 0; g < 18; g++) {
        const gy = y + 3 * scale + this.rng() * Math.max(2, ph - 8 * scale);
        ctx.strokeStyle =
          this.rng() > 0.3
            ? `rgba(88, 72, 50, ${(0.09 + this.rng() * 0.16).toFixed(2)})`
            : `rgba(218, 200, 168, ${(0.08 + this.rng() * 0.12).toFixed(2)})`;
        ctx.lineWidth = Math.max(1, (1.0 + this.rng() * 1.4) * scale);
        ctx.beginPath();
        ctx.moveTo(0, gy);
        ctx.quadraticCurveTo(size * 0.5, gy + (this.rng() - 0.5) * 6 * scale, size, gy);
        ctx.stroke();
      }

      // Crisp dark slat gap seam + upper bevel catchlight
      const gap = Math.max(2.5, 3.2 * scale);
      ctx.fillStyle = 'rgba(46, 38, 26, 0.82)';
      ctx.fillRect(0, y + ph - gap, size, gap);
      ctx.fillStyle = 'rgba(216, 198, 166, 0.34)';
      ctx.fillRect(0, y + 1, size, Math.max(1, 1.5 * scale));
    }

    // 2. Inset wooden frame battens + interior recess AO shadow
    const border = Math.floor(size * 0.082);
    ctx.strokeStyle = 'rgba(156, 136, 106, 0.92)';
    ctx.lineWidth = border;
    ctx.strokeRect(border * 0.5, border * 0.5, size - border, size - border);

    // Subtle batten wood grain & nail heads along perimeter frame
    ctx.strokeStyle = 'rgba(46, 38, 26, 0.72)';
    ctx.lineWidth = Math.max(2.5, 3.8 * scale);
    ctx.strokeRect(border, border, size - border * 2, size - border * 2);
    ctx.strokeStyle = 'rgba(210, 192, 160, 0.32)';
    ctx.lineWidth = Math.max(1.2, 1.8 * scale);
    ctx.strokeRect(border + 3 * scale, border + 3 * scale, size - (border + 3 * scale) * 2, size - (border + 3 * scale) * 2);

    // 3. Dark weathered corner steel bracket accents + rivets (all 4 corners)
    const armLen = Math.round(size * 0.19);
    const armW = Math.round(size * 0.068);
    const drawCornerBracket = (cx: number, cy: number, sx: number, sy: number): void => {
      ctx.save();
      ctx.translate(cx, cy);
      ctx.scale(sx, sy);

      // Subtle shadow beneath metal bracket
      ctx.fillStyle = 'rgba(22, 20, 16, 0.52)';
      ctx.fillRect(2 * scale, 2 * scale, armLen + 2 * scale, armW + 2 * scale);
      ctx.fillRect(2 * scale, 2 * scale, armW + 2 * scale, armLen + 2 * scale);

      // Weathered dark gunmetal steel L-bracket
      ctx.fillStyle = '#32373b';
      ctx.fillRect(0, 0, armLen, armW);
      ctx.fillRect(0, 0, armW, armLen);

      // Chipped worn metallic edge highlight + slight rust patina
      ctx.strokeStyle = 'rgba(154, 162, 168, 0.44)';
      ctx.lineWidth = Math.max(1.2, 1.8 * scale);
      ctx.beginPath();
      ctx.moveTo(armLen, armW);
      ctx.lineTo(armW, armW);
      ctx.lineTo(armW, armLen);
      ctx.stroke();

      ctx.fillStyle = 'rgba(104, 58, 32, 0.35)';
      ctx.fillRect(armW * 0.15, armW * 0.15, armLen * 0.42, armW * 0.55);

      // 3 raised steel rivets per bracket
      const rivets: Array<[number, number]> = [
        [armW * 0.5, armW * 0.5],
        [armLen - armW * 0.55, armW * 0.5],
        [armW * 0.5, armLen - armW * 0.55],
      ];
      for (const [rx, ry] of rivets) {
        ctx.fillStyle = 'rgba(20, 22, 24, 0.85)';
        ctx.beginPath();
        ctx.arc(rx + 1 * scale, ry + 1 * scale, 4.2 * scale, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#687076';
        ctx.beginPath();
        ctx.arc(rx, ry, 3.6 * scale, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    };
    drawCornerBracket(0, 0, 1, 1);
    drawCornerBracket(size, 0, -1, 1);
    drawCornerBracket(0, size, 1, -1);
    drawCornerBracket(size, size, -1, -1);

    // 4. Crisp stenciled olive/black military ordnance markings ("5.56 NATO")
    ctx.save();
    ctx.fillStyle = 'rgba(42, 50, 34, 0.22)';
    ctx.fillRect(size * 0.14, size * 0.25, size * 0.72, size * 0.032);
    ctx.fillRect(size * 0.14, size * 0.715, size * 0.72, size * 0.032);

    // Olive-black stencil border rules
    ctx.fillStyle = 'rgba(34, 42, 28, 0.82)';
    ctx.fillRect(size * 0.15, size * 0.288, size * 0.7, Math.max(2, 3.2 * scale));
    ctx.fillRect(size * 0.15, size * 0.702, size * 0.7, Math.max(2, 3.2 * scale));

    // Bold primary "5.56 NATO" stencil
    ctx.fillStyle = 'rgba(26, 30, 24, 0.9)';
    ctx.font = `bold ${Math.round(size * 0.116)}px monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('5.56 NATO', size * 0.5, size * 0.44);

    // Olive-drab secondary military ordnance stencil lines
    ctx.fillStyle = 'rgba(38, 46, 30, 0.86)';
    ctx.font = `bold ${Math.round(size * 0.052)}px monospace`;
    ctx.fillText('M855A1 // 1200 RDS', size * 0.5, size * 0.575);
    ctx.fillStyle = 'rgba(30, 34, 28, 0.8)';
    ctx.font = `bold ${Math.round(size * 0.044)}px monospace`;
    ctx.fillText('ORDNANCE LOT-04  WT 24KG', size * 0.5, size * 0.65);

    // NATO circle-cross ordnance mark at top-center of stencil panel
    const nx = size * 0.5;
    const ny = size * 0.335;
    const nr = 12 * scale;
    ctx.strokeStyle = 'rgba(34, 42, 28, 0.82)';
    ctx.lineWidth = Math.max(1.8, 2.6 * scale);
    ctx.beginPath();
    ctx.arc(nx, ny, nr, 0, Math.PI * 2);
    ctx.moveTo(nx - nr * 1.45, ny);
    ctx.lineTo(nx + nr * 1.45, ny);
    ctx.moveTo(nx, ny - nr * 1.45);
    ctx.lineTo(nx, ny + nr * 1.45);
    ctx.stroke();
    ctx.restore();

    // 5. Damp corner grime & field-deployment wood scuffs
    for (let i = 0; i < 420; i++) {
      ctx.fillStyle =
        this.rng() > 0.3
          ? `rgba(68, 56, 40, ${(0.06 + this.rng() * 0.14).toFixed(2)})`
          : `rgba(216, 202, 174, ${(0.05 + this.rng() * 0.1).toFixed(2)})`;
      ctx.fillRect(this.rng() * size, this.rng() * size, (2 + this.rng() * 5) * scale, (2 + this.rng() * 4) * scale);
    }

    return canvas;
  }

  /**
   * Chipped, oil-stained, rusted military crimson enamel fuel drum (#883026 core)
   * with faded dirty ochre-yellow (#bfa03b) hazard stripes & rolling-rib steel wear.
   */
  private buildProceduralBarrelRedCanvas(size: number): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;
    const scale = size / 512;

    // Oxidized weathered military crimson enamel body (#883026 core — ZERO candy-red gloss!)
    const grad = ctx.createLinearGradient(0, 0, 0, size);
    grad.addColorStop(0.0, '#4e1b16');
    grad.addColorStop(0.14, '#7c2a21');
    grad.addColorStop(0.5, '#883026');
    grad.addColorStop(0.86, '#72261e');
    grad.addColorStop(1.0, '#441612');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);

    // Subtle weathered enamel fade mottling across drum walls
    for (let i = 0; i < 48; i++) {
      const mx = this.rng() * size;
      const my = this.rng() * size;
      const mr = (18 + this.rng() * 56) * scale;
      ctx.fillStyle =
        this.rng() > 0.45
          ? `rgba(66, 26, 20, ${(0.1 + this.rng() * 0.18).toFixed(2)})`
          : `rgba(116, 56, 42, ${(0.08 + this.rng() * 0.14).toFixed(2)})`;
      ctx.beginPath();
      ctx.arc(mx, my, mr, 0, Math.PI * 2);
      ctx.fill();
    }

    // Faded dirty ochre-yellow (#bfa03b) & matte charcoal diagonal hazard chevron band
    const bandTop = Math.floor(size * 0.39);
    const bandH = Math.floor(size * 0.17);
    ctx.fillStyle = '#bfa03b';
    ctx.fillRect(0, bandTop, size, bandH);

    // Dirty grime mottling over ochre hazard stripe so it never reads neon yellow
    for (let i = 0; i < 28; i++) {
      ctx.fillStyle = `rgba(92, 74, 34, ${(0.12 + this.rng() * 0.18).toFixed(2)})`;
      ctx.fillRect(this.rng() * size, bandTop, (12 + this.rng() * 44) * scale, bandH);
    }

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, bandTop, size, bandH);
    ctx.clip();
    ctx.fillStyle = '#22201d';
    const stripeW = Math.max(16, Math.floor(34 * scale));
    for (let x = -bandH; x < size + bandH; x += stripeW * 2) {
      ctx.beginPath();
      ctx.moveTo(x, bandTop + bandH);
      ctx.lineTo(x + stripeW, bandTop + bandH);
      ctx.lineTo(x + stripeW + bandH, bandTop);
      ctx.lineTo(x + bandH, bandTop);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();

    ctx.fillStyle = '#221e1a';
    ctx.fillRect(0, bandTop - 3, size, 3);
    ctx.fillRect(0, bandTop + bandH, size, 3);

    // Rolling-rib scraped steel & rust oxidation rings aligned with LatheGeometry ribs
    const ribYs = [size * 0.035, size * 0.34, size * 0.66, size * 0.965];
    for (const ry of ribYs) {
      ctx.fillStyle = 'rgba(34, 18, 14, 0.48)';
      ctx.fillRect(0, ry - 5 * scale, size, 10 * scale);
      ctx.fillStyle = 'rgba(104, 52, 26, 0.44)';
      ctx.fillRect(0, ry - 3 * scale, size, 6 * scale);
      for (let s = 0; s < 26; s++) {
        const sx = this.rng() * size;
        const sw = (6 + this.rng() * 28) * scale;
        ctx.fillStyle =
          this.rng() > 0.4
            ? `rgba(112, 116, 120, ${(0.28 + this.rng() * 0.34).toFixed(2)})`
            : `rgba(92, 46, 22, ${(0.35 + this.rng() * 0.35).toFixed(2)})`;
        ctx.fillRect(sx, ry - 2 * scale, sw, (2.2 + this.rng() * 2.5) * scale);
      }
    }

    // Weathered cream military stencil lettering
    ctx.fillStyle = 'rgba(222, 212, 192, 0.72)';
    ctx.font = `bold ${Math.round(size * 0.056)}px monospace`;
    ctx.textAlign = 'center';
    ctx.fillText('FLAMMABLE', size * 0.5, bandTop - Math.round(size * 0.042));
    ctx.fillText('JP-8 FUEL', size * 0.5, bandTop + bandH + Math.round(size * 0.078));

    // Heavy dark oil-slick streaks pouring down from top bung chime & hazard seam
    for (let i = 0; i < 68; i++) {
      const dx = this.rng() * size;
      const dy = this.rng() < 0.65 ? this.rng() * size * 0.14 : this.rng() * size * 0.52;
      const dw = Math.max(1.5, (2 + this.rng() * 8.5) * scale);
      const dh = (28 + this.rng() * 175) * scale;
      const oilGrad = ctx.createLinearGradient(dx, dy, dx, dy + dh);
      const a = 0.2 + this.rng() * 0.3;
      oilGrad.addColorStop(0.0, `rgba(24, 18, 15, ${a.toFixed(2)})`);
      oilGrad.addColorStop(0.6, `rgba(34, 24, 18, ${(a * 0.65).toFixed(2)})`);
      oilGrad.addColorStop(1.0, 'rgba(34, 24, 18, 0.0)');
      ctx.fillStyle = oilGrad;
      ctx.fillRect(dx, dy, dw, dh);
    }

    // Oxidized iron-oxide rust blotches & chipped bare steel enamel dings (including across hazard band!)
    for (let i = 0; i < 95; i++) {
      const x = this.rng() * size;
      const y = this.rng() * size;
      const rx = (4 + this.rng() * 16) * scale;
      const ry = (3 + this.rng() * 12) * scale;
      ctx.fillStyle =
        this.rng() > 0.35
          ? `rgba(98, 48, 24, ${(0.24 + this.rng() * 0.34).toFixed(2)})`
          : `rgba(72, 34, 18, ${(0.26 + this.rng() * 0.32).toFixed(2)})`;
      ctx.beginPath();
      ctx.ellipse(x, y, rx, ry, this.rng() * Math.PI, 0, Math.PI * 2);
      ctx.fill();
    }

    for (let i = 0; i < 420; i++) {
      const x = this.rng() * size;
      const y = this.rng() * size;
      const w = (1.8 + this.rng() * 8.5) * scale;
      const h = (1.6 + this.rng() * 6.5) * scale;
      ctx.fillStyle =
        this.rng() < 0.48
          ? `rgba(116, 118, 120, ${(0.28 + this.rng() * 0.32).toFixed(2)})`
          : `rgba(74, 38, 22, ${(0.3 + this.rng() * 0.34).toFixed(2)})`;
      ctx.fillRect(x, y, w, h);
    }

    return canvas;
  }

  /**
   * Weathered pale wet-slate architectural roof shingles (#858e97 core) matching bodycam_game.webp.
   */
  private buildProceduralRoofShingleCanvas(size: number): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;

    ctx.fillStyle = '#7c858e';
    ctx.fillRect(0, 0, size, size);

    const rows = 16;
    const cols = 10;
    const rh = size / rows;
    const cw = size / cols;

    for (let r = 0; r < rows; r++) {
      const offset = (r % 2) * (cw * 0.5);
      for (let c = -1; c <= cols; c++) {
        const x = c * cw + offset;
        const y = r * rh;
        const tone = 128 + Math.floor((this.rng() - 0.5) * 24);
        ctx.fillStyle = `rgb(${tone - 3}, ${tone + 2}, ${tone + 8})`;
        ctx.fillRect(x + 1, y + 1, cw - 2, rh - 2.5);
        ctx.fillStyle = 'rgba(72, 78, 86, 0.45)';
        ctx.fillRect(x, y + rh - 2.5, cw, 2.5);
      }
    }

    for (let i = 0; i < 1400; i++) {
      const v = 108 + Math.floor(this.rng() * 68);
      ctx.fillStyle = `rgba(${v - 2}, ${v + 2}, ${v + 7}, 0.22)`;
      ctx.fillRect(this.rng() * size, this.rng() * size, 2, 2);
    }

    return canvas;
  }
}
