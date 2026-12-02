import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import type { PBRMaterialLibrary } from '../assets/PBRMaterialLibrary';

export class LightingRig {
  readonly sunLight: THREE.DirectionalLight;
  readonly hemisphereLight: THREE.HemisphereLight;
  readonly rimLight: THREE.DirectionalLight;

  private readonly scene: THREE.Scene;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly materials: PBRMaterialLibrary;
  private readonly baseSunIntensity = 1.42;
  private readonly skyAzimuthRad = -0.45;

  private envRenderTarget: THREE.WebGLRenderTarget | null = null;
  private appliedSkySource: THREE.Texture | null = null;
  private unsubscribeSky: (() => void) | null = null;
  private disposed = false;

  constructor(
    scene: THREE.Scene,
    renderer: THREE.WebGLRenderer,
    materials: PBRMaterialLibrary,
  ) {
    this.scene = scene;
    this.renderer = renderer;
    this.materials = materials;

    // 1. Neutral overcast daylight directional key (tight shadow bias for deep porch & cover overhangs)
    this.sunLight = new THREE.DirectionalLight('#eceee9', this.baseSunIntensity);
    this.sunLight.position.set(-20, 39, 17);
    this.sunLight.target.position.set(0, 0, -4);
    this.sunLight.castShadow = true;
    this.sunLight.shadow.mapSize.set(2048, 2048);
    this.sunLight.shadow.camera.left = -32;
    this.sunLight.shadow.camera.right = 32;
    this.sunLight.shadow.camera.top = 32;
    this.sunLight.shadow.camera.bottom = -32;
    this.sunLight.shadow.camera.near = 4;
    this.sunLight.shadow.camera.far = 92;
    this.sunLight.shadow.bias = -0.0004;
    this.sunLight.shadow.normalBias = 0.02;
    this.sunLight.shadow.radius = 2.8;

    this.scene.add(this.sunLight);
    this.scene.add(this.sunLight.target);

    // 2. Neutral-cool overcast sky + dark wet-gravel ground bounce so porch overhang shadow
    //    troughs, soffit, doorway, and railings retain authentic moody depth without blue washout
    this.hemisphereLight = new THREE.HemisphereLight('#cfd5da', '#383b3e', 0.72);
    this.hemisphereLight.position.set(0, 32, 0);
    this.scene.add(this.hemisphereLight);

    // 3. Restrained neutral overcast back-rim for subtle silhouette separation without flooding shadows
    this.rimLight = new THREE.DirectionalLight('#c8ced4', 0.22);
    this.rimLight.position.set(20, 17, -28);
    this.rimLight.target.position.set(0, 1.5, 0);
    this.rimLight.castShadow = false;
    this.scene.add(this.rimLight);
    this.scene.add(this.rimLight.target);

    // Automatically upgrade PMREM + background when photographic sky finishes loading
    this.unsubscribeSky = this.materials.onSkyReady(() => {
      if (!this.disposed) {
        this.applyEnvironment();
      }
    });
  }

  applyEnvironment(): void {
    if (this.disposed) return;

    // Brooding neutral-grey misty overcast atmosphere matching bodycam_game.webp without cyan cast
    this.scene.fog = new THREE.FogExp2('#b4babf', 0.011);

    const skyTex = this.materials.skyTexture;

    if (skyTex && this.appliedSkySource === skyTex && this.envRenderTarget) {
      this.scene.environment = this.envRenderTarget.texture;
      this.scene.environmentIntensity = 0.78;
      this.scene.background = skyTex;
      this.scene.backgroundIntensity = 1.15;
      this.scene.backgroundBlurriness = 0.035;
      this.scene.backgroundRotation.set(0, this.skyAzimuthRad, 0);
      this.scene.environmentRotation.set(0, this.skyAzimuthRad, 0);
      return;
    }

    const pmrem = new THREE.PMREMGenerator(this.renderer);
    let nextRT: THREE.WebGLRenderTarget;

    if (skyTex) {
      skyTex.mapping = THREE.EquirectangularReflectionMapping;
      skyTex.colorSpace = THREE.SRGBColorSpace;
      pmrem.compileEquirectangularShader();
      nextRT = pmrem.fromEquirectangular(skyTex);

      this.scene.background = skyTex;
      this.scene.backgroundIntensity = 1.15;
      this.scene.backgroundBlurriness = 0.035;
      this.scene.backgroundRotation.set(0, this.skyAzimuthRad, 0);
      this.scene.environmentRotation.set(0, this.skyAzimuthRad, 0);
      this.appliedSkySource = skyTex;
    } else {
      const fallbackEnv = new RoomEnvironment();
      nextRT = pmrem.fromScene(fallbackEnv, 0.04);
      fallbackEnv.dispose();
      this.scene.background = new THREE.Color('#b4babf');
      this.appliedSkySource = null;
    }

    pmrem.dispose();

    const prevRT = this.envRenderTarget;
    this.envRenderTarget = nextRT;
    this.scene.environment = nextRT.texture;
    this.scene.environmentIntensity = 0.78;

    if (prevRT) {
      prevRT.dispose();
    }
  }

  update(delta: number, elapsed: number): void {
    if (this.disposed) return;

    // Subtle overcast cloud-deck drift modulating diffuse sunlight
    const cloudDrift =
      Math.sin(elapsed * 0.21) * 0.55 +
      Math.sin(elapsed * 0.09 + 1.4) * 0.45;
    const targetIntensity = this.baseSunIntensity + cloudDrift * 0.06;
    const blend = 1 - Math.exp(-Math.max(0, delta) * 3.0);
    this.sunLight.intensity += (targetIntensity - this.sunLight.intensity) * blend;
  }

  setExposure(exposure: number): void {
    const clamped = Math.min(2.5, Math.max(0.4, exposure));
    this.renderer.toneMappingExposure = clamped;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    if (this.unsubscribeSky) {
      this.unsubscribeSky();
      this.unsubscribeSky = null;
    }

    this.scene.remove(this.sunLight);
    this.scene.remove(this.sunLight.target);
    this.scene.remove(this.hemisphereLight);
    this.scene.remove(this.rimLight);
    this.scene.remove(this.rimLight.target);

    if (this.envRenderTarget) {
      if (this.scene.environment === this.envRenderTarget.texture) {
        this.scene.environment = null;
      }
      this.envRenderTarget.dispose();
      this.envRenderTarget = null;
    }

    this.appliedSkySource = null;
  }
}
