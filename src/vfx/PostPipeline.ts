import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';

export type PostQualityTier = 'ultra' | 'high' | 'balanced';

const TACTICAL_OPTICS_SHADER = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uTime: { value: 0 },
    uAspect: { value: 16 / 9 },
    uTexelSize: { value: new THREE.Vector2(1 / 1280, 1 / 720) },
    uHealthRatio: { value: 1.0 },
    uDamageAlpha: { value: 0.0 },
    uImpactPulse: { value: 0.0 },
    uSprintAlpha: { value: 0.0 },
    uBodycam: { value: 0.0 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uTime;
    uniform float uAspect;
    uniform vec2 uTexelSize;
    uniform float uHealthRatio;
    uniform float uDamageAlpha;
    uniform float uImpactPulse;
    uniform float uSprintAlpha;
    uniform float uBodycam;

    varying vec2 vUv;

    // Ironclad NaN & Inf guard for HalfFloatType HDR pipelines across ANGLE / Metal / Vulkan
    float safeChannel(float v) {
      if (!(v >= 0.0) || !(v < 1e20)) return 0.0;
      return v;
    }

    vec3 sanitizeHdr(vec3 c) {
      vec3 safe = vec3(safeChannel(c.r), safeChannel(c.g), safeChannel(c.b));
      return clamp(max(safe, vec3(0.0)), vec3(0.0), vec3(16.0));
    }

    float hash12(vec2 p) {
      vec3 p3 = fract(vec3(p.xyx) * 0.1031);
      p3 += dot(p3, p3.yzx + 33.33);
      return fract((p3.x + p3.y) * p3.z);
    }

    float valueNoise(vec2 p) {
      vec2 i = floor(p);
      vec2 f = fract(p);
      vec2 u = f * f * (3.0 - 2.0 * f);
      float a = hash12(i);
      float b = hash12(i + vec2(1.0, 0.0));
      float c = hash12(i + vec2(0.0, 1.0));
      float d = hash12(i + vec2(1.0, 1.0));
      return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
    }

    // Organic arterial / vascular edge texture for Modern Warfare blood damage vignette
    float vascularPattern(vec2 p) {
      float n1 = valueNoise(p * 6.5);
      float n2 = valueNoise(p * 15.0 + vec2(n1 * 2.1, -n1 * 1.7));
      float ridge = 1.0 - abs(n2 * 2.0 - 1.0);
      float veins = pow(max(0.0001, ridge), 3.0);
      return clamp(n1 * 0.55 + veins * 0.65, 0.0, 1.0);
    }

    void main() {
      vec2 uv = vUv;
      vec2 screenCentered = vUv - 0.5;
      vec2 centered = screenCentered;
      float aspect = max(0.5, uAspect);
      vec2 screenAspectCoord = vec2(screenCentered.x * aspect, screenCentered.y);
      float screenR2 = dot(screenCentered, screenCentered);
      float screenR2a = dot(screenAspectCoord, screenAspectCoord);
      vec2 aspectCoord = screenAspectCoord;
      float r2 = screenR2;
      float r2a = screenR2a;
      float rAspect = sqrt(max(0.0, r2a));

      // 1. Authentic wide-angle Axon Bodycam barrel fisheye curvature (k1 = 0.20, k2 = 0.042, exact zoom compensation)
      float bodycam = clamp(uBodycam, 0.0, 1.0);
      if (bodycam > 0.005) {
        float k1 = 0.20 * bodycam;
        float k2 = 0.042 * bodycam;
        // Exact corner radius^2 guarantees zoom-compensated barrel curvature NEVER clamps corners
        float maxR2a = 0.25 * (aspect * aspect + 1.0);
        float zoom = 1.0 / max(1.0, 1.0 + k1 * maxR2a + k2 * maxR2a * maxR2a);
        float radialFactor = 1.0 + k1 * r2a + k2 * r2a * r2a;
        vec2 barrel = centered * zoom * radialFactor;
        uv = clamp(barrel + 0.5, vec2(0.001), vec2(0.999));
        centered = uv - 0.5;
        aspectCoord = vec2(centered.x * aspect, centered.y);
        r2 = dot(centered, centered);
        r2a = dot(aspectCoord, aspectCoord);
        rAspect = sqrt(max(0.0, r2a));
      }

      // 2. Concussion shockwave micro-ripple + radial kick on explosion / heavy impact
      float impact = clamp(uImpactPulse, 0.0, 1.5);
      if (impact > 0.004) {
        float ring = sin(rAspect * 24.0 - uTime * 28.0) * exp(-rAspect * 2.6);
        vec2 radialDir = centered / max(0.001, length(centered));
        uv = clamp(uv - radialDir * (impact * 0.007 * (0.35 + abs(ring))), vec2(0.001), vec2(0.999));
      }

      // 3. Subtle outer-edge radial chromatic aberration (explosions, tac-sprint, refined wide-angle bodycam optics)
      float sprint = clamp(uSprintAlpha, 0.0, 1.0);
      float edgeRadial = smoothstep(0.12, 0.98, screenR2a);
      float caAmount =
        impact * 0.0082 * (0.35 + r2 * 2.2) +
        sprint * 0.0028 * (0.3 + r2 * 2.2) +
        bodycam * 0.0028 * (0.12 + edgeRadial * 1.50);

      vec3 color;
      if (caAmount > 0.0002) {
        vec2 caOffset = centered * caAmount;
        vec2 uvR = clamp(uv + caOffset, vec2(0.001), vec2(0.999));
        vec2 uvB = clamp(uv - caOffset, vec2(0.001), vec2(0.999));

        float r = sanitizeHdr(texture2D(tDiffuse, uvR).rgb).r;
        float g = sanitizeHdr(texture2D(tDiffuse, uv).rgb).g;
        float b = sanitizeHdr(texture2D(tDiffuse, uvB).rgb).b;
        color = vec3(r, g, b);
      } else {
        color = sanitizeHdr(texture2D(tDiffuse, uv).rgb);
      }

      // 4. Crisp 4-tap Bodycam CMOS micro-sharpening (wet gravel pebbles, weathered siding & weapon edges)
      if (bodycam > 0.01) {
        vec2 ts = uTexelSize * 1.15;
        vec3 n = sanitizeHdr(texture2D(tDiffuse, clamp(uv + vec2(0.0, ts.y), vec2(0.001), vec2(0.999))).rgb);
        vec3 s = sanitizeHdr(texture2D(tDiffuse, clamp(uv - vec2(0.0, ts.y), vec2(0.001), vec2(0.999))).rgb);
        vec3 e = sanitizeHdr(texture2D(tDiffuse, clamp(uv + vec2(ts.x, 0.0), vec2(0.001), vec2(0.999))).rgb);
        vec3 w = sanitizeHdr(texture2D(tDiffuse, clamp(uv - vec2(ts.x, 0.0), vec2(0.001), vec2(0.999))).rgb);
        vec3 avg = (n + s + e + w) * 0.25;
        // Clamp unsharp delta so bright emissives never ring or spike into NaN
        vec3 sharpDelta = clamp(color - avg, vec3(-0.22), vec3(0.22));
        color = max(vec3(0.0), color + sharpDelta * (0.30 * bodycam));
      }

      // 5. Neutral-gritty overcast filmic color science with warm tungsten/fire preservation
      float luma = dot(color, vec3(0.2126, 0.7152, 0.0722));

      // Bodycam desaturated overcast look with warm hue preservation (2700K interior lamps & fireballs stay rich!)
      if (bodycam > 0.005) {
        float warmth = clamp((color.r - color.b) * 2.4, 0.0, 1.0);
        float desat = mix(0.28, 0.04, warmth) * bodycam;
        color = mix(color, vec3(luma), desat);
      }

      float shadowMask = 1.0 - smoothstep(0.012, 0.26, luma);
      float highlightMask = smoothstep(0.32, 1.35, luma);

      // Subtle neutral-cool charcoal shadows + neutral overcast highlights (zero cyan/blue washout)
      vec3 shadowTint = vec3(0.96, 0.98, 1.005);
      vec3 highlightTint = vec3(1.01, 1.005, 0.99);

      color *= mix(vec3(1.0), shadowTint, shadowMask * mix(0.68, 0.80, bodycam));
      color *= mix(vec3(1.0), highlightTint, highlightMask * mix(0.58, 0.72, bodycam));

      // Crisp filmic mid-pivot contrast (1.15 bodycam / 1.09 tactical; C1 power toe preserves shadow nuance)
      float pivot = mix(0.16, 0.155, bodycam);
      float contrast = mix(1.09, 1.15, bodycam);
      vec3 lowContrast = pow(max(color / pivot, vec3(0.0001)), vec3(contrast)) * pivot;
      vec3 highContrast = (color - vec3(pivot)) * contrast + vec3(pivot);
      color = max(vec3(0.0), mix(highContrast, lowContrast, step(color, vec3(pivot))));

      // Disciplined 0.002 filmic shadow toe in bodycam mode so porch overhangs & doorway stay deep and moody
      if (bodycam > 0.005) {
        vec3 shadowToe = max(color, vec3(0.002) + color * 0.22);
        color = mix(color, shadowToe, bodycam);
      }

      // 6. Dynamic crimson vascular blood-edge damage vignette & critical low-HP pulse
      float lowHp = clamp(1.0 - smoothstep(0.14, 0.62, uHealthRatio), 0.0, 1.0);
      float heartbeat = 0.74 + 0.26 * sin(uTime * 5.6);
      float bloodDrive = clamp(lowHp * heartbeat * 0.92 + uDamageAlpha * 1.12, 0.0, 1.25);

      if (bloodDrive > 0.005) {
        float desat = clamp(lowHp * 0.34 + uDamageAlpha * 0.14, 0.0, 0.42);
        float curLuma = dot(color, vec3(0.2126, 0.7152, 0.0722));
        color = mix(color, vec3(curLuma), desat);

        float edgeMask = smoothstep(0.26, 0.78, length(screenCentered * vec2(1.12, 1.0)));
        float vessels = vascularPattern(screenAspectCoord + vec2(0.0, uTime * 0.02));
        float bloodMask = clamp(edgeMask * (0.48 + 0.78 * vessels) * bloodDrive, 0.0, 0.92);

        vec3 crimsonLinear = vec3(0.42, 0.012, 0.014);
        color = mix(color, crimsonLinear, bloodMask * 0.72);
        color *= 1.0 - bloodMask * 0.28;
      }

      // 7. Highlight-only concussion optical punch (multiplicative -> NEVER lifts shadow blacks!)
      if (impact > 0.04) {
        float postLuma = dot(color, vec3(0.2126, 0.7152, 0.0722));
        float hlGate = smoothstep(0.06, 0.55, postLuma);
        color *= 1.0 + vec3(0.12, 0.085, 0.04) * (impact * impact * 0.38 * hlGate);
      }

      // 8. Sharp optical bodycam corner vignette (vigStrength = 0.54) with bottom-center glove/pistol protection (<= 14%)
      float vigStrength = mix(0.21, 0.54, bodycam) + sprint * 0.07;
      float vigRadial = mix(screenR2 * 1.98, screenR2a * 0.94 + screenR2 * 0.72, bodycam);
      float rawVignette = clamp(1.0 - vigRadial * vigStrength, mix(0.50, 0.32, bodycam), 1.0);

      // Protect bottom-center weapon & gloved hands zone (<= 14% attenuation so gloves stay crisp & readable)
      float weaponZoneY = 1.0 - smoothstep(0.28, 0.44, vUv.y);
      float weaponZoneX = 1.0 - smoothstep(0.24, 0.40, abs(vUv.x - 0.5));
      float weaponProtect = weaponZoneY * weaponZoneX;
      // Gently shield lower-right M4A1 receiver/handguard edge in standard FPS framing while keeping outer corners dark
      float rightRifleProtect =
        (1.0 - smoothstep(0.18, 0.36, vUv.y)) *
        smoothstep(0.50, 0.62, vUv.x) *
        (1.0 - smoothstep(0.78, 0.93, vUv.x)) *
        (1.0 - bodycam) *
        0.78;
      float totalWeaponProtect = clamp(max(weaponProtect, rightRifleProtect), 0.0, 1.0);
      float protectedFloor = mix(0.86, 0.88, bodycam);
      float vignette = mix(rawVignette, max(rawVignette, protectedFloor), totalWeaponProtect);
      color *= vignette;

      // 9. Fine shadow-weighted monochrome CMOS camera sensor grain (tapers cleanly in pure blacks & bright sky)
      vec2 frameJitter = fract(vec2(uTime * 61.7, uTime * 37.3)) * 256.0;
      float fineGrain = hash12(gl_FragCoord.xy + frameJitter) - 0.5;
      // Subtle 2px CMOS read-noise clumping in bodycam mode
      float cmosClump = hash12(floor(gl_FragCoord.xy * 0.5) + frameJitter * 0.5) - 0.5;
      float monoGrain = mix(fineGrain, fineGrain * 0.74 + cmosClump * 0.26, bodycam);

      float finalLuma = dot(color, vec3(0.2126, 0.7152, 0.0722));
      float grainAmp = 0.009 + bodycam * 0.022 + impact * 0.010;
      // Shadow-weighted envelope: strongest in mid-shadows, cleanly tapered to 0 in pure black & quiet in sky highlights
      float shadowGate = smoothstep(0.003, 0.032, finalLuma);
      float highlightTaper = 1.0 - smoothstep(0.35, 1.45, finalLuma) * mix(0.35, 0.52, bodycam);
      float grainWeight = shadowGate * highlightTaper * mix(0.68, 1.0, bodycam);
      color += vec3(monoGrain * grainAmp * grainWeight);

      // Final ironclad HDR ceiling before OutputPass (ACESFilmic + sRGB)
      color = clamp(max(color, vec3(0.0)), vec3(0.0), vec3(16.0));
      gl_FragColor = vec4(color, 1.0);
    }
  `,
};

export class PostPipeline {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly composer: EffectComposer;
  private readonly renderPass: RenderPass;
  private bloomPass: UnrealBloomPass | null = null;
  private readonly opticsPass: ShaderPass;
  private readonly outputPass: OutputPass;
  private readonly hdrTarget: THREE.WebGLRenderTarget;

  private viewportWidth = 1280;
  private viewportHeight = 720;
  private qualityTier: PostQualityTier = 'ultra';
  private mobileMode = false;
  private baseBloomStrength = 0.28;
  private impactPulse = 0;
  private targetHealthRatio = 1;
  private smoothHealthRatio = 1;
  private targetDamageAlpha = 0;
  private smoothDamageAlpha = 0;
  private targetSprintAlpha = 0;
  private smoothSprintAlpha = 0;
  private disposed = false;

  constructor(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    mobileMode = false,
  ) {
    this.renderer = renderer;
    this.mobileMode = mobileMode;

    const size = new THREE.Vector2();
    renderer.getSize(size);
    const width = Math.max(1, Math.floor(size.x || renderer.domElement.clientWidth || 1280));
    const height = Math.max(1, Math.floor(size.y || renderer.domElement.clientHeight || 720));
    const dpr = Math.max(0.5, Math.min(2, renderer.getPixelRatio() || 1));
    this.viewportWidth = width;
    this.viewportHeight = height;

    const maxSamples =
      !mobileMode && renderer.capabilities.isWebGL2
        ? Math.min(4, renderer.capabilities.maxSamples || 0)
        : 0;

    this.hdrTarget = new THREE.WebGLRenderTarget(Math.floor(width * dpr), Math.floor(height * dpr), {
      type: THREE.HalfFloatType,
      samples: maxSamples,
      depthBuffer: true,
      stencilBuffer: false,
    });

    this.composer = new EffectComposer(renderer, this.hdrTarget);
    this.composer.setPixelRatio(dpr);
    this.composer.setSize(width, height);

    this.renderPass = new RenderPass(scene, camera);
    this.composer.addPass(this.renderPass);

    // Desktop selective HDR bloom (threshold 1.38, strength 0.28, radius 0.42):
    // blooms white-hot explosion cores, muzzle flashes & 2700K interior tungsten lamps without lifting overcast sky/blacks.
    // On mobileMode = true, skip allocating the 5-mip ping-pong targets (saves 11 WebGL textures & 13 draw calls).
    if (!mobileMode) {
      this.bloomPass = new UnrealBloomPass(
        new THREE.Vector2(width, height),
        0.28, // strength
        0.42, // radius
        1.38, // threshold
      );
      this.composer.addPass(this.bloomPass);
    } else {
      this.baseBloomStrength = 0;
    }

    // Custom Tactical Combat & Bodycam Optics ShaderPass immediately before OutputPass
    this.opticsPass = new ShaderPass(TACTICAL_OPTICS_SHADER);
    this.opticsPass.uniforms.uAspect.value = width / Math.max(1, height);
    (this.opticsPass.uniforms.uTexelSize.value as THREE.Vector2).set(1 / width, 1 / height);
    this.composer.addPass(this.opticsPass);

    // ACES Filmic tone mapping + linear-to-sRGB output pass
    this.outputPass = new OutputPass();
    this.composer.addPass(this.outputPass);
  }

  private enableBloomPass(strength: number, radius: number, threshold: number): void {
    if (this.disposed) return;
    if (!this.bloomPass) {
      this.bloomPass = new UnrealBloomPass(
        new THREE.Vector2(this.viewportWidth, this.viewportHeight),
        strength,
        radius,
        threshold,
      );
      this.composer.insertPass(this.bloomPass, 1);
    }
    this.bloomPass.enabled = true;
    this.baseBloomStrength = strength;
    this.bloomPass.strength = strength;
    this.bloomPass.radius = radius;
    this.bloomPass.threshold = threshold;
  }

  private releaseBloomPass(): void {
    if (!this.bloomPass) {
      this.baseBloomStrength = 0;
      return;
    }
    this.bloomPass.enabled = false;
    this.composer.removePass(this.bloomPass);
    this.bloomPass.dispose();
    this.bloomPass = null;
    this.baseBloomStrength = 0;
  }

  resize(width: number, height: number, dpr: number): void {
    if (this.disposed) return;
    const safeW = Math.max(1, Math.floor(width));
    const safeH = Math.max(1, Math.floor(height));
    const safeDpr = Math.max(0.5, Math.min(2, dpr));
    this.viewportWidth = safeW;
    this.viewportHeight = safeH;

    this.composer.setPixelRatio(safeDpr);
    this.composer.setSize(safeW, safeH);
    if (this.bloomPass) {
      this.bloomPass.resolution.set(safeW, safeH);
    }
    this.opticsPass.uniforms.uAspect.value = safeW / safeH;
    (this.opticsPass.uniforms.uTexelSize.value as THREE.Vector2).set(1 / safeW, 1 / safeH);
  }

  setMobileMode(enabled: boolean): void {
    if (this.disposed) return;
    this.mobileMode = enabled;
    if (enabled) {
      this.releaseBloomPass();
    } else {
      this.setQuality(this.qualityTier);
    }
  }

  setQuality(tier: PostQualityTier): void {
    if (this.disposed) return;
    this.qualityTier = tier;
    if (this.mobileMode || tier === 'balanced') {
      // Mobile / 'balanced': free 5-mip Gaussian bloom targets (11 textures & 13 draw calls saved)
      this.releaseBloomPass();
    } else if (tier === 'ultra') {
      this.enableBloomPass(0.28, 0.42, 1.38);
    } else {
      this.enableBloomPass(0.23, 0.38, 1.40);
    }
  }

  setBodycamMode(enabled: boolean): void {
    this.opticsPass.uniforms.uBodycam.value = enabled ? 1.0 : 0.0;
  }

  triggerImpactPulse(strength: number): void {
    const clamped = Math.max(0, Math.min(1.35, strength));
    this.impactPulse = Math.max(this.impactPulse, clamped);
    this.opticsPass.uniforms.uImpactPulse.value = this.impactPulse;
  }

  setDamageState(healthRatio: number, recentHitAlpha: number, sprintAlpha: number): void {
    const nextHp = Math.max(0, Math.min(1, healthRatio));
    const nextHit = Math.max(0, Math.min(1, recentHitAlpha));
    const nextSprint = Math.max(0, Math.min(1, sprintAlpha));

    this.targetHealthRatio = nextHp;
    this.targetDamageAlpha = nextHit;
    this.targetSprintAlpha = nextSprint;

    // Immediate upward hit/damage response & instant snapshot readiness
    if (nextHit > this.smoothDamageAlpha) {
      this.smoothDamageAlpha = nextHit;
    }
    if (nextHp < this.smoothHealthRatio) {
      this.smoothHealthRatio = nextHp;
    }
    this.opticsPass.uniforms.uHealthRatio.value = this.smoothHealthRatio;
    this.opticsPass.uniforms.uDamageAlpha.value = this.smoothDamageAlpha;
  }

  update(delta: number, elapsed: number): void {
    if (this.disposed) return;
    const dt = Math.min(Math.max(delta, 0), 0.1);

    // Fast punch-in, expressive exponential settle on concussion impact pulse
    if (this.impactPulse > 0.0005) {
      this.impactPulse *= Math.exp(-dt * 4.4);
      if (this.impactPulse < 0.001) this.impactPulse = 0;
    }

    const lerpFast = 1 - Math.exp(-dt * 12.0);
    const lerpMed = 1 - Math.exp(-dt * 7.5);

    this.smoothHealthRatio += (this.targetHealthRatio - this.smoothHealthRatio) * lerpMed;
    this.smoothDamageAlpha += (this.targetDamageAlpha - this.smoothDamageAlpha) * lerpFast;
    this.smoothSprintAlpha += (this.targetSprintAlpha - this.smoothSprintAlpha) * lerpMed;

    const uniforms = this.opticsPass.uniforms;
    uniforms.uTime.value = elapsed;
    uniforms.uHealthRatio.value = this.smoothHealthRatio;
    uniforms.uDamageAlpha.value = this.smoothDamageAlpha;
    uniforms.uImpactPulse.value = this.impactPulse;
    uniforms.uSprintAlpha.value = this.smoothSprintAlpha;

    // Restrained dynamic bloom kiss during blasts (threshold 1.38 keeps overcast sky & dark shadows untouched)
    if (this.bloomPass && this.bloomPass.enabled) {
      this.bloomPass.strength = Math.min(0.35, this.baseBloomStrength + this.impactPulse * 0.06);
    }
  }

  render(): void {
    if (this.disposed) return;
    this.renderer.info.autoReset = false;
    this.renderer.info.reset();
    this.composer.render();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.renderPass.dispose();
    this.releaseBloomPass();
    this.opticsPass.material.dispose();
    this.opticsPass.fsQuad.dispose();
    this.outputPass.dispose();
    this.hdrTarget.dispose();
    this.composer.dispose();
    this.renderer.setRenderTarget(null);
  }
}
