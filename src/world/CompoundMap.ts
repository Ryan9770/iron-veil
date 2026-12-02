import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { PBRMaterialLibrary } from '../assets/PBRMaterialLibrary';
import type {
  CoverNode,
  DestructiblePropSpec,
  RadarWallRect,
  StaticColliderSpec,
  SurfaceMaterialType,
} from '../types/contracts';

interface DestructibleInitialState {
  spec: DestructiblePropSpec;
  initialHp: number;
  initialPos: THREE.Vector3;
  initialRot: THREE.Euler;
}

interface BatchMeshOptions {
  name: string;
  surface: SurfaceMaterialType;
  castShadow?: boolean;
  receiveShadow?: boolean;
  raycast?: boolean;
}

interface ContactAoSpec {
  x: number;
  y: number;
  z: number;
  sx: number;
  sz: number;
  rotY: number;
}

/**
 * Custom parametric 3D helical curve for tight fine-gauge concertina razor wire coils.
 */
class HelicalWireCurve extends THREE.Curve<THREE.Vector3> {
  constructor(
    private readonly length: number,
    private readonly radius: number,
    private readonly turns: number,
    private readonly phaseOffset = 0,
    private readonly reverse = false,
  ) {
    super();
  }

  override getPoint(t: number, optionalTarget = new THREE.Vector3()): THREE.Vector3 {
    const dir = this.reverse ? -1 : 1;
    const angle = dir * t * Math.PI * 2 * this.turns + this.phaseOffset;
    const x = (t - 0.5) * this.length;
    const y = Math.sin(angle) * this.radius;
    const z = Math.cos(angle) * this.radius * 0.92;
    return optionalTarget.set(x, y, z);
  }
}

/**
 * Scales UVs of a BoxGeometry to true world-space tiling so walls, trim,
 * and barriers of vastly different sizes share one PBR material without stretching.
 */
function createWorldUvBox(w: number, h: number, d: number, tileSize = 2.4): THREE.BufferGeometry {
  const geo = new THREE.BoxGeometry(w, h, d);
  const uv = geo.attributes.uv;
  if (uv) {
    const faceScales: Array<[number, number]> = [
      [d / tileSize, h / tileSize], // +X
      [d / tileSize, h / tileSize], // -X
      [w / tileSize, d / tileSize], // +Y
      [w / tileSize, d / tileSize], // -Y
      [w / tileSize, h / tileSize], // +Z
      [w / tileSize, h / tileSize], // -Z
    ];
    for (let f = 0; f < 6; f++) {
      const [su, sv] = faceScales[f];
      const base = f * 4;
      for (let v = 0; v < 4; v++) {
        uv.setXY(base + v, uv.getX(base + v) * su, uv.getY(base + v) * sv);
      }
    }
    uv.needsUpdate = true;
  }
  return geo;
}

function normalizeForMerge(raw: THREE.BufferGeometry): THREE.BufferGeometry {
  const g = raw.index ? raw.toNonIndexed() : raw.clone();
  if (!g.attributes.normal) {
    g.computeVertexNormals();
  }
  if (!g.attributes.uv) {
    const count = g.attributes.position.count;
    g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(count * 2), 2));
  }
  for (const attrName of Object.keys(g.attributes)) {
    if (attrName !== 'position' && attrName !== 'normal' && attrName !== 'uv') {
      g.deleteAttribute(attrName);
    }
  }
  return g;
}

/**
 * Accumulates multiple authored geometries sharing one PBR material into a single
 * merged static draw call while preserving world-scale UVs and crisp shadows.
 */
class GeometryBatcher {
  private readonly parts: THREE.BufferGeometry[] = [];
  private readonly tmpMat = new THREE.Matrix4();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpEuler = new THREE.Euler();
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpScale = new THREE.Vector3(1, 1, 1);

  addGeo(geo: THREE.BufferGeometry, matrix?: THREE.Matrix4): void {
    const clean = normalizeForMerge(geo);
    if (matrix) {
      clean.applyMatrix4(matrix);
    }
    this.parts.push(clean);
  }

  addBox(
    w: number,
    h: number,
    d: number,
    cx: number,
    cy: number,
    cz: number,
    tileSize = 2.4,
    rotY = 0,
    rotX = 0,
    rotZ = 0,
  ): void {
    const box = createWorldUvBox(w, h, d, tileSize);
    this.tmpPos.set(cx, cy, cz);
    this.tmpEuler.set(rotX, rotY, rotZ, 'YXZ');
    this.tmpQuat.setFromEuler(this.tmpEuler);
    this.tmpScale.set(1, 1, 1);
    this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
    this.addGeo(box, this.tmpMat);
    box.dispose();
  }

  addCylinder(
    radiusTop: number,
    radiusBottom: number,
    height: number,
    radialSegments: number,
    cx: number,
    cy: number,
    cz: number,
    rotX = 0,
    rotY = 0,
    rotZ = 0,
  ): void {
    const cyl = new THREE.CylinderGeometry(radiusTop, radiusBottom, height, radialSegments);
    this.tmpPos.set(cx, cy, cz);
    this.tmpEuler.set(rotX, rotY, rotZ, 'YXZ');
    this.tmpQuat.setFromEuler(this.tmpEuler);
    this.tmpScale.set(1, 1, 1);
    this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
    this.addGeo(cyl, this.tmpMat);
    cyl.dispose();
  }

  addSegmentTube(
    p0: THREE.Vector3,
    p1: THREE.Vector3,
    radius: number,
    radialSegments = 8,
    openEnded = false,
  ): void {
    this.addTaperedBranch(p0, p1, radius, radius, radialSegments, openEnded);
  }

  addTaperedBranch(
    p0: THREE.Vector3,
    p1: THREE.Vector3,
    radiusBottom: number,
    radiusTop: number,
    radialSegments = 6,
    openEnded = false,
  ): void {
    const dir = new THREE.Vector3().subVectors(p1, p0);
    const len = dir.length();
    if (len < 1e-4) return;
    const mid = new THREE.Vector3().addVectors(p0, p1).multiplyScalar(0.5);
    const up = new THREE.Vector3(0, 1, 0);
    const quat = new THREE.Quaternion().setFromUnitVectors(up, dir.normalize());
    const mat = new THREE.Matrix4().compose(mid, quat, new THREE.Vector3(1, 1, 1));
    const cyl = new THREE.CylinderGeometry(radiusTop, radiusBottom, len, radialSegments, 1, openEnded);
    this.addGeo(cyl, mat);
    cyl.dispose();
  }

  mergeInto(target: GeometryBatcher, transform?: THREE.Matrix4): void {
    for (const part of this.parts) {
      if (transform) {
        part.applyMatrix4(transform);
      }
      target.parts.push(part);
    }
    this.parts.length = 0;
  }

  addUvSubRectPlane(
    w: number,
    h: number,
    cx: number,
    cy: number,
    cz: number,
    u0: number,
    v0: number,
    u1: number,
    v1: number,
    rotY = 0,
  ): void {
    const plane = new THREE.PlaneGeometry(w, h);
    const uv = plane.attributes.uv;
    // PlaneGeometry vertex UVs: [0]=(0,1), [1]=(1,1), [2]=(0,0), [3]=(1,0)
    uv.setXY(0, u0, v1);
    uv.setXY(1, u1, v1);
    uv.setXY(2, u0, v0);
    uv.setXY(3, u1, v0);
    uv.needsUpdate = true;
    const m = new THREE.Matrix4().makeRotationY(rotY).setPosition(cx, cy, cz);
    this.addGeo(plane, m);
    plane.dispose();
  }

  flush(
    material: THREE.Material,
    opts: BatchMeshOptions,
    ownedGeometries: THREE.BufferGeometry[],
    raycastTargets: THREE.Object3D[],
    parent: THREE.Object3D,
  ): THREE.Mesh | null {
    if (this.parts.length === 0) return null;
    const merged = mergeGeometries(this.parts, false);
    for (const p of this.parts) p.dispose();
    this.parts.length = 0;

    if (!merged) return null;
    merged.computeBoundingSphere();
    ownedGeometries.push(merged);

    const mesh = new THREE.Mesh(merged, material);
    mesh.name = opts.name;
    mesh.castShadow = opts.castShadow ?? true;
    mesh.receiveShadow = opts.receiveShadow ?? true;
    mesh.userData.surface = opts.surface;
    parent.add(mesh);

    if (opts.raycast !== false) {
      raycastTargets.push(mesh);
    }
    return mesh;
  }
}

export class CompoundMap {
  readonly group = new THREE.Group();
  readonly colliders: StaticColliderSpec[] = [];
  readonly destructibles: DestructiblePropSpec[] = [];
  readonly coverNodes: CoverNode[] = [];
  readonly radarWalls: RadarWallRect[] = [];
  readonly raycastTargets: THREE.Object3D[] = [];
  readonly pickupSpawnPoints: THREE.Vector3[] = [];
  readonly lzPosition = new THREE.Vector3(0, 0, 4.0);
  readonly interiorLights: THREE.PointLight[] = [];

  private readonly materials: PBRMaterialLibrary;
  private readonly rng: () => number;
  private readonly mobileMode: boolean;
  private readonly ownedGeometries: THREE.BufferGeometry[] = [];
  private readonly ownedMaterials: THREE.Material[] = [];
  private readonly ownedTextures: THREE.Texture[] = [];
  private readonly destructibleInit: DestructibleInitialState[] = [];
  private readonly baseLightIntensities: number[] = [];
  private readonly contactAoQueue: ContactAoSpec[] = [];

  // Shared static world batchers to aggressively minimize draw calls on both desktop & mobile
  private readonly sharedConcreteBatch = new GeometryBatcher();
  private readonly sharedConcreteDarkBatch = new GeometryBatcher();
  private readonly sharedMetalDarkBatch = new GeometryBatcher();
  private readonly sharedMetalScaffoldBatch = new GeometryBatcher();
  private readonly sharedWoodDarkBatch = new GeometryBatcher();

  private hazardEmissiveMat: THREE.MeshStandardMaterial | null = null;
  private weedMaterial: THREE.MeshStandardMaterial | null = null;
  private facadeDecalMaterial: THREE.MeshStandardMaterial | null = null;
  private disposed = false;

  constructor(materials: PBRMaterialLibrary, rng: () => number, mobileMode = false) {
    this.materials = materials;
    this.rng = rng;
    this.mobileMode = mobileMode;
    this.group.name = 'AlphaCompoundMap';

    // Build all environment layers
    this.buildCourtyardGroundAndDebris();
    this.buildSafehouse();
    this.buildScaffolding();
    this.buildArmoredJLTV();
    this.buildShippingContainers();
    this.buildTacticalFortifications();
    this.buildDestructibleProps();
    this.buildPerimeterAndHorizon();
    this.flushSharedStaticBatches();
    this.flushContactAoDecals();
    this.populateCoverNodes();
    this.populatePickupSpawns();
  }

  private flushSharedStaticBatches(): void {
    this.sharedConcreteBatch.flush(
      this.materials.concrete,
      { name: 'CompoundConcreteWallsAndBarriers', surface: 'concrete', castShadow: true, receiveShadow: true, raycast: true },
      this.ownedGeometries,
      this.raycastTargets,
      this.group,
    );
    this.sharedConcreteDarkBatch.flush(
      this.materials.concreteDark,
      { name: 'CompoundFoundationsCurbsAndCaps', surface: 'concrete', castShadow: true, receiveShadow: true, raycast: true },
      this.ownedGeometries,
      this.raycastTargets,
      this.group,
    );
    this.sharedMetalDarkBatch.flush(
      this.materials.metalDark,
      { name: 'CompoundDarkSteelHardware', surface: 'metal', castShadow: true, receiveShadow: true, raycast: true },
      this.ownedGeometries,
      this.raycastTargets,
      this.group,
    );
    this.sharedMetalScaffoldBatch.flush(
      this.materials.metalScaffold,
      { name: 'CompoundGalvanizedScaffoldingAndPosts', surface: 'metal', castShadow: true, receiveShadow: true, raycast: true },
      this.ownedGeometries,
      this.raycastTargets,
      this.group,
    );
    this.sharedWoodDarkBatch.flush(
      this.materials.woodDark,
      { name: 'CompoundTimberFloorsAndPallets', surface: 'wood', castShadow: !this.mobileMode, receiveShadow: true, raycast: true },
      this.ownedGeometries,
      this.raycastTargets,
      this.group,
    );
  }

  get geometryCount(): number {
    return this.ownedGeometries.length;
  }

  update(_delta: number, elapsed: number): void {
    if (this.disposed) return;

    // 0. Animate subtle rainwater puddle ripples on MainGround wet-ground shader
    this.materials.update(elapsed);

    // 1. Subtle electrical wiring flicker on one damaged safehouse interior tungsten lamp
    for (let i = 0; i < this.interiorLights.length; i++) {
      const light = this.interiorLights[i];
      const base = this.baseLightIntensities[i] ?? 10;
      if (i === 2) {
        const hum = Math.sin(elapsed * 19.3) * 0.025 + Math.sin(elapsed * 43.1) * 0.015;
        const dipWave = Math.sin(elapsed * 2.1) * Math.sin(elapsed * 5.7 + 0.8);
        const dip = dipWave > 0.9 ? -0.22 : 0;
        light.intensity = base * (1.0 + hum + dip);
      } else {
        light.intensity = base * (1.0 + Math.sin(elapsed * 3.2 + i * 2.1) * 0.02);
      }
    }

    // 2. Rhythmic emergency amber hazard blinkers on the Armored Tactical JLTV
    if (this.hazardEmissiveMat) {
      const blink = Math.sin(elapsed * Math.PI * 2.3) > 0.15 ? 2.15 : 0.14;
      this.hazardEmissiveMat.emissiveIntensity = blink;
    }

    // 3. Subtle wind sway on sparse perimeter winter weeds
    const weedShader = this.weedMaterial?.userData.shader as
      | { uniforms: { uTime?: { value: number } } }
      | undefined;
    if (weedShader?.uniforms.uTime) {
      weedShader.uniforms.uTime.value = elapsed;
    }
  }

  resetDestructibles(): void {
    for (const entry of this.destructibleInit) {
      entry.spec.hp = entry.initialHp;
      entry.spec.mesh.visible = true;
      entry.spec.mesh.position.copy(entry.initialPos);
      entry.spec.mesh.rotation.copy(entry.initialRot);
      entry.spec.mesh.scale.set(1, 1, 1);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    for (const geo of this.ownedGeometries) {
      geo.dispose();
    }
    this.ownedGeometries.length = 0;

    for (const tex of this.ownedTextures) {
      tex.dispose();
    }
    this.ownedTextures.length = 0;

    for (const mat of this.ownedMaterials) {
      mat.dispose();
    }
    this.ownedMaterials.length = 0;

    this.group.clear();
  }

  private trackGeo<T extends THREE.BufferGeometry>(geo: T): T {
    this.ownedGeometries.push(geo);
    return geo;
  }

  private trackMat<T extends THREE.Material>(mat: T): T {
    this.ownedMaterials.push(mat);
    return mat;
  }

  private trackTex<T extends THREE.Texture>(tex: T): T {
    this.ownedTextures.push(tex);
    return tex;
  }

  private addCollider(spec: StaticColliderSpec): void {
    this.colliders.push(spec);
  }

  private addRadarRect(rect: RadarWallRect): void {
    this.radarWalls.push(rect);
  }

  private queueContactAo(x: number, y: number, z: number, sx: number, sz: number, rotY = 0): void {
    this.contactAoQueue.push({ x, y, z, sx, sz, rotY });
  }

  // =========================================================================
  // 1. Courtyard Ground, Floor Collider, Curbs, Grates, LZ Stencil & Angular Rubble
  // =========================================================================
  private buildCourtyardGroundAndDebris(): void {
    const groundGroup = new THREE.Group();
    groundGroup.name = 'CourtyardGround';
    this.group.add(groundGroup);

    // [P0 CRITICAL] Solid static Rapier courtyard ground slab (exact top plane y = 0.000!)
    this.addCollider({
      id: 'courtyard-ground-slab',
      x: 0,
      y: -0.5,
      z: 0,
      hx: 65,
      hy: 0.5,
      hz: 65,
      surface: 'gravel',
    });

    const size = 156;
    const segs = this.mobileMode ? 32 : 36;
    const groundGeo = this.trackGeo(new THREE.PlaneGeometry(size, size, segs, segs));
    groundGeo.rotateX(-Math.PI / 2);

    const pos = groundGeo.attributes.position;
    const uv = groundGeo.attributes.uv;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const z = pos.getZ(i);
      uv.setXY(i, x / 3.4, z / 3.4);

      const outsideX = Math.max(0, Math.abs(x) - 29.5);
      const outsideZ = Math.max(0, z > 27.5 ? z - 27.5 : z < -33.5 ? -33.5 - z : 0);
      const outsideDist = Math.hypot(outsideX, outsideZ);
      if (outsideDist > 0) {
        const berm =
          Math.min(2.6, outsideDist * 0.085) +
          Math.sin(x * 0.14 + z * 0.11) * 0.48 * Math.min(1, outsideDist * 0.12);
        pos.setY(i, berm);
      }
    }
    groundGeo.computeVertexNormals();

    // Rainwater puddles are rendered directly in MainGround's onBeforeCompile wet-ground shader!
    const groundMesh = new THREE.Mesh(groundGeo, this.materials.ground);
    groundMesh.name = 'MainGround';
    groundMesh.receiveShadow = true;
    groundMesh.castShadow = false;
    groundMesh.userData.surface = 'gravel';
    groundGroup.add(groundMesh);
    this.raycastTargets.push(groundMesh);

    // Concrete curbs, foundation aprons, and loading pads (batched globally into concreteDark)
    this.sharedConcreteDarkBatch.addBox(22.0, 0.11, 1.4, -2.5, 0.055, -8.3, 2.5);
    this.sharedConcreteDarkBatch.addBox(6.2, 0.08, 12.4, -18.5, 0.04, -5.5, 2.5);
    this.sharedConcreteDarkBatch.addBox(5.2, 0.14, 4.0, 14.0, 0.07, -1.8, 2.2);
    this.sharedConcreteDarkBatch.addBox(12.0, 0.07, 4.8, 0, 0.035, 23.0, 2.5);
    this.sharedConcreteDarkBatch.addBox(0.32, 0.14, 8.5, -12.6, 0.07, 13.5, 2.0);
    this.sharedConcreteDarkBatch.addBox(0.32, 0.14, 8.5, 11.4, 0.07, 13.5, 2.0);

    // Recessed cast-iron drainage grates (matching MainGround wet-shader puddle basins!)
    const gratePositions: Array<[number, number]> = [
      [-3.2, 7.6],
      [4.0, -2.2],
      [-13.0, -0.5],
    ];
    for (const [gx, gz] of gratePositions) {
      this.sharedMetalDarkBatch.addBox(0.86, 0.03, 0.86, gx, 0.015, gz, 1.0);
      for (let b = -3; b <= 3; b++) {
        this.sharedMetalDarkBatch.addBox(0.76, 0.04, 0.045, gx, 0.024, gz + b * 0.1, 1.0);
      }
    }

    // Worn military LZ ALPHA stencil decal at (0, 0, 4.0)
    const lzTex = this.buildLzDecalTexture();
    const lzMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        map: lzTex,
        transparent: true,
        opacity: 0.8,
        roughness: 0.9,
        metalness: 0.02,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      }),
    );
    const lzGeo = this.trackGeo(new THREE.PlaneGeometry(5.2, 5.2));
    lzGeo.rotateX(-Math.PI / 2);
    const lzMesh = new THREE.Mesh(lzGeo, lzMat);
    lzMesh.name = 'LzAlphaStencil';
    lzMesh.position.set(this.lzPosition.x, 0.018, this.lzPosition.z);
    lzMesh.receiveShadow = true;
    groundGroup.add(lzMesh);

    // --- InstancedMesh 1: Naturally Embedded Flat Broken Concrete Rubble Slabs (bodycam_game.webp!) ---
    // Darkened weathered wet concrete (#808384) + baked vertex-color bottom-edge Contact-AO skirts (0.58 -> 0.94)
    this.materials.rubbleStone.color.set('#808384');
    this.materials.rubbleStone.roughness = 0.92;
    this.materials.rubbleStone.normalScale.set(0.82, 0.82);
    this.materials.rubbleStone.envMapIntensity = 0.42;
    this.materials.rubbleStone.vertexColors = true;
    this.materials.rubbleStone.needsUpdate = true;

    const rubbleChunkGeo = this.trackGeo(this.buildEmbeddedConcreteSlabGeometry());

    const slabCount = this.mobileMode ? 55 : 110;
    const slabs = new THREE.InstancedMesh(rubbleChunkGeo, this.materials.rubbleStone, slabCount);
    slabs.name = 'InstancedRubbleSlabs';
    slabs.castShadow = !this.mobileMode;
    slabs.receiveShadow = true;

    // Organically clustered near foreground-left & porch foundation matching bodycam_game.webp!
    const rubbleHotspots: Array<[number, number, number]> = [
      [-4.2, -0.4, 2.6],   // foreground-left signature broken concrete slabs (bodycam_game.webp!)
      [-2.5, -2.0, 2.4],   // foreground-left secondary concrete slabs
      [-5.6, -7.1, 3.0],   // west porch base rubble cluster
      [-2.4, -7.0, 2.0],   // left-of-steps porch base rubble
      [3.8, -7.0, 3.0],    // east porch base rubble cluster
      [7.4, -6.6, 2.8],    // scaffolding base rubble
      [-2.2, 14.8, 3.6],
      [2.8, 12.6, 3.8],
      [-5.4, 9.6, 3.8],
      [4.8, 8.6, 4.0],
      [-14.8, 3.2, 4.2],
      [12.4, -1.6, 4.2],
    ];

    const slabFootprints: Array<{ x: number; z: number; rx: number; rz: number; hero: boolean }> = [];
    const dummy = new THREE.Object3D();
    const stoneTint = new THREE.Color();
    for (let i = 0; i < slabCount; i++) {
      let x = 0;
      let z = 0;
      // Bias first half toward hero porch-base & foreground-left clusters
      const spotIndex =
        i < Math.floor(slabCount * 0.56)
          ? i % 6
          : i % rubbleHotspots.length;
      const spot = rubbleHotspots[spotIndex];
      for (let tries = 0; tries < 8; tries++) {
        const ang = this.rng() * Math.PI * 2;
        const rad = Math.sqrt(this.rng()) * spot[2];
        x = THREE.MathUtils.clamp(spot[0] + Math.cos(ang) * rad, -26.2, 26.2);
        z = THREE.MathUtils.clamp(spot[1] + Math.sin(ang) * rad, -29.5, 23.5);
        const insideHouse = x > -13.4 && x < 13.4 && z > -24.4 && z < -8.6;
        const onCenterSteps = Math.abs(x) < 2.25 && z > -9.2 && z < -7.2;
        const nearSpawn = Math.hypot(x, z - 18.5) < 1.8;
        if (!insideHouse && !onCenterSteps && !nearSpawn) break;
      }

      const sx = 0.64 + this.rng() * 1.12;
      const sz = 0.56 + this.rng() * 1.02;
      // Firmly sunken into wet gravel (bottom skirt at y ~ -0.028m, protruding 0.028..0.056m — ZERO floating rim!)
      const sy = 0.56 + this.rng() * 0.58;
      dummy.position.set(x, -0.008, z);
      dummy.rotation.set(
        (this.rng() - 0.5) * 0.075,
        this.rng() * Math.PI * 2,
        (this.rng() - 0.5) * 0.075,
      );
      dummy.scale.set(sx, sy, sz);
      dummy.updateMatrix();
      slabs.setMatrixAt(i, dummy.matrix);

      // Subtle weathered damp concrete tonal variation across individual slabs
      const shade = 0.84 + this.rng() * 0.16;
      const warm = (this.rng() - 0.5) * 0.03;
      stoneTint.setRGB(shade + warm, shade, shade - warm * 0.7);
      slabs.setColorAt(i, stoneTint);

      const isForegroundHero = z > -9.0 && z < 16.5 && x > -10.5 && x < 10.5;
      slabFootprints.push({ x, z, rx: sx * 0.37, rz: sz * 0.29, hero: isForegroundHero });
    }
    slabs.instanceMatrix.needsUpdate = true;
    if (slabs.instanceColor) slabs.instanceColor.needsUpdate = true;
    groundGroup.add(slabs);

    // --- InstancedMesh 2: Grounded Angular Gravel Pebbles Clustered Tightly Around Concrete Slabs ---
    const chunkGeo = this.trackGeo(this.buildAngularGravelPebbleGeometry());
    const chunkCount = this.mobileMode ? 125 : 265;
    const chunks = new THREE.InstancedMesh(chunkGeo, this.materials.rubbleStone, chunkCount);
    chunks.name = 'InstancedGravelChunks';
    chunks.castShadow = false;
    chunks.receiveShadow = true;

    const heroSlabs = slabFootprints.filter((s) => s.hero);
    const collarCount = Math.floor(chunkCount * 0.58);

    for (let i = 0; i < chunkCount; i++) {
      let x = 0;
      let z = 0;
      let isCollarPebble = false;

      if (i < collarCount && heroSlabs.length > 0) {
        // Cluster small angular gravel pebbles tightly around the base rim of foreground concrete slabs!
        const slab = heroSlabs[i % heroSlabs.length];
        const ang = this.rng() * Math.PI * 2;
        const rimDist = 0.78 + this.rng() * 0.62;
        const baseR = Math.max(slab.rx, slab.rz);
        x = THREE.MathUtils.clamp(slab.x + Math.cos(ang) * baseR * rimDist, -26.8, 26.8);
        z = THREE.MathUtils.clamp(slab.z + Math.sin(ang) * baseR * rimDist, -30.0, 24.0);
        isCollarPebble = true;
      } else {
        const spot = rubbleHotspots[Math.floor(this.rng() * rubbleHotspots.length)];
        const ang = this.rng() * Math.PI * 2;
        const rad = Math.sqrt(this.rng()) * (spot[2] + 2.2);
        x = THREE.MathUtils.clamp(spot[0] + Math.cos(ang) * rad, -26.8, 26.8);
        z = THREE.MathUtils.clamp(spot[1] + Math.sin(ang) * rad, -30.0, 24.0);
      }

      if (x > -13.2 && x < 13.2 && z > -24.2 && z < -8.8) {
        z = -7.6 + this.rng() * 3.0;
      }
      const s = isCollarPebble ? 0.36 + this.rng() * 0.78 : 0.45 + this.rng() * 1.1;
      dummy.position.set(x, 0.004 * s, z);
      dummy.rotation.set((this.rng() - 0.5) * 0.32, this.rng() * 6.28, (this.rng() - 0.5) * 0.32);
      dummy.scale.set(s * (0.82 + this.rng() * 0.58), s * 0.28, s * (0.72 + this.rng() * 0.54));
      dummy.updateMatrix();
      chunks.setMatrixAt(i, dummy.matrix);

      // Salt-and-pepper crushed limestone / dark wet basalt pebble tone breakup
      const pShade = 0.72 + this.rng() * 0.28;
      stoneTint.setRGB(pShade, pShade, pShade * 0.99);
      chunks.setColorAt(i, stoneTint);
    }
    chunks.instanceMatrix.needsUpdate = true;
    if (chunks.instanceColor) chunks.instanceColor.needsUpdate = true;
    groundGroup.add(chunks);

    // --- InstancedMesh 3: Sparse Dry Winter Weed Tufts ---
    const weedBatch = new GeometryBatcher();
    const bladeCount = this.mobileMode ? 4 : 5;
    for (let b = 0; b < bladeCount; b++) {
      const a = (b / bladeCount) * Math.PI * 2;
      const tilt = 0.22 + (b % 2) * 0.14;
      const bladeH = 0.32 + (b % 3) * 0.08;
      const blade = new THREE.PlaneGeometry(0.065, bladeH);
      blade.translate(0, bladeH * 0.5, 0);
      const m = new THREE.Matrix4()
        .makeRotationY(a)
        .multiply(new THREE.Matrix4().makeRotationX(tilt));
      weedBatch.addGeo(blade, m);
      blade.dispose();
    }
    const weedMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#525444',
        roughness: 0.95,
        metalness: 0.0,
        side: THREE.DoubleSide,
      }),
    );
    weedMat.onBeforeCompile = (shader) => {
      shader.uniforms.uTime = { value: 0 };
      weedMat.userData.shader = shader;
      shader.vertexShader =
        'uniform float uTime;\n' +
        shader.vertexShader.replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
          #ifdef USE_INSTANCING
            float wPhase = instanceMatrix[3].x * 0.7 + instanceMatrix[3].z * 0.9;
          #else
            float wPhase = 0.0;
          #endif
          float wH = max(position.y, 0.0);
          transformed.x += sin(uTime * 1.6 + wPhase) * 0.045 * wH;
          transformed.z += cos(uTime * 1.2 + wPhase) * 0.032 * wH;`,
        );
    };
    weedMat.customProgramCacheKey = () => 'iron-veil-weed-sway-v1';
    this.weedMaterial = weedMat;

    const tmpHolder = new THREE.Group();
    const tuftMesh = weedBatch.flush(
      weedMat,
      { name: 'WeedTemplate', surface: 'gravel', castShadow: false, receiveShadow: true, raycast: false },
      this.ownedGeometries,
      this.raycastTargets,
      tmpHolder,
    );
    if (tuftMesh) {
      const weedCount = this.mobileMode ? 50 : 110;
      const weeds = new THREE.InstancedMesh(tuftMesh.geometry, weedMat, weedCount);
      weeds.name = 'InstancedWinterWeeds';
      weeds.castShadow = false;
      weeds.receiveShadow = true;

      for (let i = 0; i < weedCount; i++) {
        let x = 0;
        let z = 0;
        const edgePick = i % 5;
        if (edgePick === 0) {
          x = -27.2 + this.rng() * 3.0;
          z = -29 + this.rng() * 52;
        } else if (edgePick === 1) {
          x = 24.2 + this.rng() * 3.0;
          z = -29 + this.rng() * 52;
        } else if (edgePick === 2) {
          x = -26 + this.rng() * 52;
          z = -31.2 + this.rng() * 3.2;
        } else if (edgePick === 3) {
          x = -26 + this.rng() * 52;
          z = 22.0 + this.rng() * 3.0;
        } else {
          x = (this.rng() > 0.5 ? 1 : -1) * (12.5 + this.rng() * 11.5);
          z = -20 + this.rng() * 34;
        }
        const scale = 0.65 + this.rng() * 0.95;
        dummy.position.set(x, 0, z);
        dummy.rotation.set(0, this.rng() * Math.PI * 2, 0);
        dummy.scale.set(scale, scale * (0.75 + this.rng() * 0.5), scale);
        dummy.updateMatrix();
        weeds.setMatrixAt(i, dummy.matrix);
      }
      weeds.instanceMatrix.needsUpdate = true;
      groundGroup.add(weeds);
    }
  }

  /**
   * Naturally embedded broken concrete pavement slab geometry with rougher chipped fracture
   * edges and baked bottom-edge vertex-color Contact-AO darkening (0.58 at buried base rim ->
   * 0.94 on weathered top face) so every concrete slab sinks seamlessly into the wet gravel!
   */
  private buildEmbeddedConcreteSlabGeometry(): THREE.BufferGeometry {
    const slabShape = new THREE.Shape();
    // 11-vertex ragged fractured concrete outline (chipped notches — ZERO clean pancake polygon!)
    const pts: Array<[number, number]> = [
      [-0.37, -0.11],
      [-0.26, -0.22],
      [-0.09, -0.27],
      [0.08, -0.22],
      [0.25, -0.25],
      [0.39, -0.07],
      [0.34, 0.09],
      [0.24, 0.22],
      [0.03, 0.26],
      [-0.17, 0.28],
      [-0.34, 0.11],
    ];
    slabShape.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) {
      slabShape.lineTo(pts[i][0], pts[i][1]);
    }
    slabShape.closePath();

    const raw = new THREE.ExtrudeGeometry(slabShape, {
      depth: 0.054,
      bevelEnabled: true,
      bevelThickness: 0.013,
      bevelSize: 0.018,
      bevelSegments: this.mobileMode ? 1 : 2,
    });
    // Rotate flat onto XZ plane so Y is vertical thickness, with bottom deeply seated at y ~ -0.028m!
    raw.rotateX(-Math.PI / 2);
    raw.translate(0, -0.015, 0);

    const pos = raw.attributes.position;
    const uv = raw.attributes.uv;
    let yMin = Infinity;
    let yMax = -Infinity;
    for (let i = 0; i < pos.count; i++) {
      const y = pos.getY(i);
      if (y < yMin) yMin = y;
      if (y > yMax) yMax = y;
    }
    const ySpan = Math.max(1e-4, yMax - yMin);

    const colors = new Float32Array(pos.count * 3);
    for (let i = 0; i < pos.count; i++) {
      let x = pos.getX(i);
      let y = pos.getY(i);
      let z = pos.getZ(i);
      const hNorm = THREE.MathUtils.clamp((y - yMin) / ySpan, 0, 1);
      const rDist = Math.hypot(x, z);
      const rNorm = THREE.MathUtils.clamp(rDist / 0.36, 0, 1);

      // Rough chipped fracture edge perturbation + subtle outward-flared buried base skirt
      const chipWave =
        Math.sin(x * 19.3 + z * 14.7) * 0.55 +
        Math.cos(z * 23.1 - x * 16.4) * 0.45;
      if (rDist > 0.16) {
        const edgeChip = chipWave * 0.015 * rNorm;
        const skirtFlare = (1.0 - THREE.MathUtils.smoothstep(hNorm, 0.0, 0.52)) * 0.022;
        const radialScale = 1.0 + (edgeChip + skirtFlare) / Math.max(0.15, rDist);
        x *= radialScale;
        z *= radialScale;
      }

      // Weathered fractured undulation on top face + chipped top-rim micro-steps
      if (hNorm > 0.55) {
        y +=
          0.0085 * Math.sin(x * 9.2 + z * 6.8) +
          0.0055 * Math.cos(z * 12.7 - x * 7.1) +
          chipWave * 0.004 * rNorm;
      }

      pos.setXYZ(i, x, y, z);
      if (uv) {
        uv.setXY(i, x * 1.48 + 0.5, z * 1.48 + 0.5);
      }

      // Bake bottom-edge Contact-AO darkening (0.58 at bottom rim -> 0.94 on weathered top face)
      const aoRamp = THREE.MathUtils.smoothstep(hNorm, 0.24, 0.86);
      const topMottle = 0.04 * Math.sin(x * 11.4 - z * 9.6) * aoRamp;
      const rimChafe = rNorm * 0.06 * (1.0 - aoRamp * 0.45);
      const baseAo = THREE.MathUtils.clamp(
        THREE.MathUtils.lerp(0.58, 0.94, aoRamp) + topMottle - rimChafe,
        0.54,
        0.96,
      );
      // Slight damp gravel earth undertone on bottom contact skirt so rim blends cleanly into ground
      const mudT = 1.0 - aoRamp;
      colors[i * 3] = baseAo * (1.0 - mudT * 0.02);
      colors[i * 3 + 1] = baseAo * (1.0 - mudT * 0.015);
      colors[i * 3 + 2] = baseAo * (1.0 - mudT * 0.03);
    }

    pos.needsUpdate = true;
    if (uv) uv.needsUpdate = true;
    raw.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    raw.computeVertexNormals();
    return raw;
  }

  /**
   * Angular crushed limestone/concrete gravel pebble geometry with matching bottom-edge
   * Contact-AO vertex colors (0.58 base -> 0.94 weathered crown) for shared rubbleStone material.
   */
  private buildAngularGravelPebbleGeometry(): THREE.BufferGeometry {
    const raw = this.mobileMode
      ? new THREE.IcosahedronGeometry(0.092, 0)
      : new THREE.DodecahedronGeometry(0.092, 0);

    const pos = raw.attributes.position;
    let yMin = Infinity;
    let yMax = -Infinity;
    for (let i = 0; i < pos.count; i++) {
      let x = pos.getX(i);
      let y = pos.getY(i);
      let z = pos.getZ(i);
      const chip = 0.86 + 0.22 * (0.5 + 0.5 * Math.sin(x * 41.0 + y * 29.0 + z * 37.0));
      x *= chip;
      z *= chip;
      if (y < 0) y *= 0.65;
      pos.setXYZ(i, x, y, z);
      if (y < yMin) yMin = y;
      if (y > yMax) yMax = y;
    }

    const ySpan = Math.max(1e-4, yMax - yMin);
    const colors = new Float32Array(pos.count * 3);
    for (let i = 0; i < pos.count; i++) {
      const hNorm = THREE.MathUtils.clamp((pos.getY(i) - yMin) / ySpan, 0, 1);
      const ao = THREE.MathUtils.lerp(0.58, 0.94, THREE.MathUtils.smoothstep(hNorm, 0.15, 0.85));
      colors[i * 3] = ao;
      colors[i * 3 + 1] = ao;
      colors[i * 3 + 2] = ao * 0.99;
    }
    pos.needsUpdate = true;
    raw.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    raw.computeVertexNormals();
    return raw;
  }

  // =========================================================================
  // 2. Hero Landmark 1 — Two-Story Breached Clapboard Safehouse (bodycam_game.webp!)
  //    - 1st-floor wrap-around white balustrade railings + central steps & sidelights
  //    - ZERO 2nd-floor picket railing — pure weathered clapboard + dark graffiti!
  //    - EVERY window framed with full interior reveal box, protruding white casing,
  //      6-over-6 muntin sash grids, and furnished matte dark interiors behind glass!
  // =========================================================================
  private buildSafehouse(): void {
    const houseGroup = new THREE.Group();
    houseGroup.name = 'BreachedSafehouse';
    this.group.add(houseGroup);

    const clapBatch = new GeometryBatcher();
    const trimBatch = new GeometryBatcher();
    const soffitBatch = new GeometryBatcher();
    const interiorBatch = new GeometryBatcher();
    const woodBatch = this.sharedWoodDarkBatch;
    const roofBatch = new GeometryBatcher();
    const foundBatch = this.sharedConcreteDarkBatch;
    const glassBatch = new GeometryBatcher();
    const metalBatch = this.sharedMetalDarkBatch;
    const bulbBatch = new GeometryBatcher();
    const decalBatch = new GeometryBatcher();
    const warmHeroBatch = new GeometryBatcher();
    const moodyHallBatch = new GeometryBatcher();
    const scaffPlasterBatch = new GeometryBatcher();

    const floorY = 0.28;
    const upperY = 3.8;
    const topY = 7.3;
    const wallT = 0.32;

    // --- Concrete Foundation Plinth + Grounding Contact-AO Decals ---
    foundBatch.addBox(20.0, floorY + 0.08, 12.4, -3.25, floorY * 0.5, -18.0, 2.4);
    foundBatch.addBox(6.8, floorY + 0.08, 13.2, 9.75, floorY * 0.5, -17.6, 2.4);
    foundBatch.addBox(19.7, floorY, 3.2, -3.25, floorY * 0.5, -10.5, 2.4);
    // Soft foundation Contact-AO strips along porch edge & wing perimeter
    this.queueContactAo(-7.5, 0.015, -8.85, 11.2, 1.45, 0);
    this.queueContactAo(4.4, 0.015, -8.85, 5.2, 1.45, 0);
    this.queueContactAo(9.8, 0.015, -11.05, 7.6, 1.4, 0);
    this.queueContactAo(13.25, 0.015, -17.6, 1.4, 14.2, 0);
    this.queueContactAo(-13.25, 0.015, -16.4, 1.4, 16.0, 0);
    this.queueContactAo(0.0, 0.015, -7.85, 4.8, 1.25, 0);

    // --- Walkable Dark Matte Wood Floors (overlapping cleanly into walls — ZERO seam gaps!) ---
    woodBatch.addBox(26.0, 0.16, 12.1, 0.0, floorY - 0.08, -18.0, 2.4);
    woodBatch.addBox(6.6, 0.16, 1.2, 9.75, floorY - 0.08, -11.6, 2.4);
    // Front covered porch deck
    woodBatch.addBox(19.7, 0.14, 3.25, -3.25, floorY - 0.07, -10.45, 2.4);
    // Crisp central entrance steps (3 wide steps)
    woodBatch.addBox(4.0, 0.1, 0.44, 0, 0.23, -8.72, 2.0);
    woodBatch.addBox(4.0, 0.1, 0.44, 0, 0.14, -8.32, 2.0);
    woodBatch.addBox(4.0, 0.08, 0.44, 0, 0.05, -7.92, 2.0);
    // Step side stringer cheeks + low entry newel posts
    trimBatch.addBox(0.14, 0.36, 1.38, -2.04, 0.18, -8.32, 1.6);
    trimBatch.addBox(0.14, 0.36, 1.38, 2.04, 0.18, -8.32, 1.6);
    trimBatch.addBox(0.18, 1.14, 0.18, -2.04, 0.57, -7.78, 1.5);
    trimBatch.addBox(0.18, 1.14, 0.18, 2.04, 0.57, -7.78, 1.5);
    trimBatch.addBox(0.24, 0.07, 0.24, -2.04, 1.16, -7.78, 1.5);
    trimBatch.addBox(0.24, 0.07, 0.24, 2.04, 0.0 + 1.16, -7.78, 1.5);
    // Sloped step handrails connecting step newels up to porch columns
    trimBatch.addSegmentTube(new THREE.Vector3(-2.04, 1.06, -7.78), new THREE.Vector3(-2.1, floorY + 0.92, -8.95), 0.042, 6);
    trimBatch.addSegmentTube(new THREE.Vector3(2.04, 1.06, -7.78), new THREE.Vector3(2.1, floorY + 0.92, -8.95), 0.042, 6);

    // Porch & ground floor colliders
    this.addCollider({
      id: 'house-porch-step-1',
      x: 0,
      y: 0.07,
      z: -8.1,
      hx: 2.0,
      hy: 0.07,
      hz: 0.38,
      surface: 'wood',
      isRamp: true,
    });
    this.addCollider({
      id: 'house-porch-step-2',
      x: 0,
      y: 0.14,
      z: -8.62,
      hx: 2.0,
      hy: 0.14,
      hz: 0.34,
      surface: 'wood',
      isRamp: true,
    });
    this.addCollider({
      id: 'house-ground-floor-main',
      x: -3.25,
      y: 0.14,
      z: -16.425,
      hx: 9.75,
      hy: 0.14,
      hz: 7.575,
      surface: 'wood',
    });
    this.addCollider({
      id: 'house-ground-floor-wing',
      x: 9.75,
      y: 0.14,
      z: -17.55,
      hx: 3.25,
      hy: 0.14,
      hz: 6.45,
      surface: 'wood',
    });

    // Second Floor Deck (overlapping cleanly into wall cores — ZERO thin white edge gaps!)
    woodBatch.addBox(23.0, 0.24, 12.1, 1.6, upperY - 0.12, -18.0, 2.4);
    woodBatch.addBox(3.3, 0.24, 5.9, -11.35, upperY - 0.12, -14.85, 2.4);
    woodBatch.addBox(6.6, 0.24, 1.25, 9.75, upperY - 0.12, -11.6, 2.4);
    // Second-floor interior ceiling enclosure for warm tungsten bounce
    interiorBatch.addBox(26.0, 0.16, 12.1, 0.0, topY - 0.08, -18.0, 2.4);
    interiorBatch.addBox(6.6, 0.16, 1.2, 9.75, topY - 0.08, -11.6, 2.4);

    // 1st-Floor Porch Overhang Roof (pale wet-slate shingle top + pale weathered white-gray painted
    // wooden porch soffit ceiling + visible white ceiling rafter beams — ZERO crushed black bar!)
    roofBatch.addBox(20.0, 0.14, 3.48, -3.25, upperY - 0.07, -10.3, 2.2, 0, 0.045, 0);
    // Pale weathered white-gray painted wood porch ceiling soffit (#9ea6ae)
    soffitBatch.addBox(19.65, 0.08, 3.22, -3.25, upperY - 0.19, -10.42, 2.2);
    // Porch roof front & west white fascia gutter trim + front white header beam
    trimBatch.addBox(20.1, 0.22, 0.14, -3.25, upperY - 0.14, -8.62, 2.0);
    trimBatch.addBox(0.14, 0.22, 3.45, -13.18, upperY - 0.14, -10.35, 2.0);
    trimBatch.addBox(19.6, 0.15, 0.18, -3.25, upperY - 0.27, -8.95, 2.0);
    // Visible white painted transverse porch ceiling rafter beams beneath soffit
    for (const rx of [-12.65, -11.0, -9.4, -7.8, -6.2, -4.15, -2.1, 0.0, 2.1, 3.75, 5.4, 6.42]) {
      trimBatch.addBox(0.11, 0.12, 2.96, rx, upperY - 0.25, -10.44, 1.8);
    }
    // Crisp recessed under-porch & fascia Contact-AO shadow trim strips so white overhang feels deeply grounded!
    moodyHallBatch.addBox(19.72, 0.055, 0.14, -3.25, upperY - 0.245, -8.76, 2.0);
    moodyHallBatch.addBox(19.55, 0.06, 0.12, -3.25, upperY - 0.225, -9.08, 2.0);
    moodyHallBatch.addBox(19.55, 0.075, 0.14, -3.25, upperY - 0.23, -11.78, 2.0);
    moodyHallBatch.addBox(0.12, 0.06, 3.18, -13.06, upperY - 0.23, -10.38, 2.0);

    // Second-floor & walkable porch overhang roof colliders (keeps scaffolding -> 2nd floor gameplay intact!)
    this.addCollider({
      id: 'house-upper-floor-main',
      x: 1.5,
      y: upperY - 0.12,
      z: -18.0,
      hx: 11.3,
      hy: 0.12,
      hz: 5.9,
      surface: 'wood',
    });
    this.addCollider({
      id: 'house-upper-floor-wing',
      x: 9.75,
      y: upperY - 0.12,
      z: -11.6,
      hx: 3.15,
      hy: 0.12,
      hz: 0.48,
      surface: 'wood',
    });
    this.addCollider({
      id: 'house-upper-floor-sw',
      x: -11.35,
      y: upperY - 0.12,
      z: -14.85,
      hx: 1.55,
      hy: 0.12,
      hz: 2.85,
      surface: 'wood',
    });
    this.addCollider({
      id: 'house-upper-balcony',
      x: -3.25,
      y: upperY - 0.1,
      z: -10.35,
      hx: 9.85,
      hy: 0.1,
      hz: 1.65,
      surface: 'wood',
    });

    // Helper: adds exterior clapboard wall + interior plaster backing + optional collider
    const addWallSegment = (
      x0: number,
      x1: number,
      y0: number,
      y1: number,
      zCenter: number,
      id?: string,
      withInterior = true,
    ): void => {
      const w = x1 - x0;
      const h = y1 - y0;
      if (w <= 0.02 || h <= 0.02) return;
      const cx = (x0 + x1) * 0.5;
      const cy = (y0 + y1) * 0.5;
      clapBatch.addBox(w, h, wallT * 0.54, cx, cy, zCenter + wallT * 0.23, 2.2);
      if (withInterior) {
        interiorBatch.addBox(w, h, wallT * 0.46, cx, cy, zCenter - wallT * 0.23, 2.4);
      }
      if (id) {
        this.addCollider({
          id,
          x: cx,
          y: cy,
          z: zCenter,
          hx: w * 0.5,
          hy: h * 0.5,
          hz: wallT * 0.5,
          surface: 'wood',
        });
      }
    };

    // Helper: frames EVERY front/wing window with full interior reveal box liner (ZERO raw clapboard
    // inside cut-through!), protruding weathered white wood casing/sill/header, crisp 6-over-6 muntin
    // sash grid, dirty tinted glass, and subtle rainwater grime streak under the sill!
    const addWindowFrame = (
      x0: number,
      x1: number,
      y0: number,
      y1: number,
      zCenter: number,
      cols: number,
      rowsPerSash: number,
      broken: boolean,
      addSillGrime = true,
    ): void => {
      const w = x1 - x0;
      const h = y1 - y0;
      const cx = (x0 + x1) * 0.5;
      const cy = (y0 + y1) * 0.5;
      const casing = 0.115;
      const linerT = 0.042;
      const revealDepth = wallT + 0.06;

      // 1. Full-depth interior reveal box liner (covers raw horizontal clapboard edges 100%!)
      trimBatch.addBox(w, linerT, revealDepth, cx, y0 + linerT * 0.5, zCenter, 1.4); // bottom stool
      trimBatch.addBox(w, linerT, revealDepth, cx, y1 - linerT * 0.5, zCenter, 1.4); // top head jamb
      trimBatch.addBox(linerT, h, revealDepth, x0 + linerT * 0.5, cy, zCenter, 1.4); // left jamb liner
      trimBatch.addBox(linerT, h, revealDepth, x1 - linerT * 0.5, cy, zCenter, 1.4); // right jamb liner

      // 2. Protruding exterior weathered white wood casing, header cap, sloped sill & lower apron
      const outerZ = zCenter + wallT * 0.5 + 0.025;
      // Protruding lower sill + apron strip beneath
      trimBatch.addBox(w + casing * 2.5, 0.075, 0.18, cx, y0 - 0.02, outerZ + 0.045, 1.4);
      trimBatch.addBox(w + casing * 1.9, 0.065, 0.05, cx, y0 - 0.085, outerZ, 1.4);
      // Side flat vertical casing boards
      trimBatch.addBox(casing, h + 0.06, 0.065, x0 - casing * 0.45, cy + 0.02, outerZ, 1.4);
      trimBatch.addBox(casing, h + 0.06, 0.065, x1 + casing * 0.45, cy + 0.02, outerZ, 1.4);
      // Top header casing + protruding crown lintel molding
      trimBatch.addBox(w + casing * 2.1, casing * 1.08, 0.07, cx, y1 + casing * 0.48, outerZ, 1.4);
      trimBatch.addBox(w + casing * 2.55, 0.06, 0.115, cx, y1 + casing * 1.15, outerZ + 0.022, 1.4);

      // 3. Recessed inner wooden sash frame + horizontal center meeting rail + crisp 6-over-6 muntins
      const innerW = w - linerT * 2;
      const innerH = h - linerT * 2;
      const sashZ = zCenter - 0.02;
      const sashBorder = 0.048;

      // Upper sash outer stiles & top rail
      trimBatch.addBox(innerW, sashBorder, 0.046, cx, y1 - linerT - sashBorder * 0.5, sashZ, 1.0);
      trimBatch.addBox(sashBorder, innerH * 0.5, 0.046, x0 + linerT + sashBorder * 0.5, cy + innerH * 0.25, sashZ, 1.0);
      trimBatch.addBox(sashBorder, innerH * 0.5, 0.046, x1 - linerT - sashBorder * 0.5, cy + innerH * 0.25, sashZ, 1.0);
      // Thicker horizontal center meeting rail separating upper & lower sash
      trimBatch.addBox(innerW, 0.062, 0.056, cx, cy, sashZ + 0.01, 1.0);

      // Upper sash muntin grid (e.g. 3 cols x 2 rows = 6 panes!)
      const upperTop = y1 - linerT - sashBorder;
      const upperBot = cy + 0.031;
      const upperH = Math.max(0.08, upperTop - upperBot);
      const upperCy = (upperTop + upperBot) * 0.5;
      for (let c = 1; c < cols; c++) {
        const mx = x0 + linerT + (innerW * c) / cols;
        trimBatch.addBox(0.026, upperH, 0.036, mx, upperCy, sashZ, 1.0);
      }
      for (let r = 1; r < rowsPerSash; r++) {
        const my = upperBot + (upperH * r) / rowsPerSash;
        trimBatch.addBox(innerW - sashBorder * 1.6, 0.026, 0.036, cx, my, sashZ, 1.0);
      }

      if (!broken) {
        // Intact lower sash frame + 6-pane muntin grid
        trimBatch.addBox(innerW, sashBorder, 0.046, cx, y0 + linerT + sashBorder * 0.5, sashZ + 0.02, 1.0);
        trimBatch.addBox(sashBorder, innerH * 0.5, 0.046, x0 + linerT + sashBorder * 0.5, cy - innerH * 0.25, sashZ + 0.02, 1.0);
        trimBatch.addBox(sashBorder, innerH * 0.5, 0.046, x1 - linerT - sashBorder * 0.5, cy - innerH * 0.25, sashZ + 0.02, 1.0);

        const lowerTop = cy - 0.031;
        const lowerBot = y0 + linerT + sashBorder;
        const lowerH = Math.max(0.08, lowerTop - lowerBot);
        const lowerCy = (lowerTop + lowerBot) * 0.5;
        for (let c = 1; c < cols; c++) {
          const mx = x0 + linerT + (innerW * c) / cols;
          trimBatch.addBox(0.026, lowerH, 0.036, mx, lowerCy, sashZ + 0.02, 1.0);
        }
        for (let r = 1; r < rowsPerSash; r++) {
          const my = lowerBot + (lowerH * r) / rowsPerSash;
          trimBatch.addBox(innerW - sashBorder * 1.6, 0.026, 0.036, cx, my, sashZ + 0.02, 1.0);
        }

        glassBatch.addBox(innerW - 0.04, innerH - 0.04, 0.016, cx, cy, sashZ, 1.0);
      } else {
        // Combat window: upper sash glazed & intact, lower sash breached open for clear sightlines!
        glassBatch.addBox(innerW - 0.04, upperH + 0.02, 0.016, cx, upperCy, sashZ, 1.0);
      }

      // Subtle dark rainwater grime streak decal beneath window sill
      if (addSillGrime) {
        decalBatch.addUvSubRectPlane(
          w + 0.24,
          0.56,
          cx,
          y0 - 0.36,
          zCenter + wallT * 0.5 + 0.022,
          0.01,
          0.01,
          0.99,
          0.22,
          0,
        );
      }
    };

    // Helper: framed side-wall window (West X = -13.0 or East X = 13.0) with full reveal box & muntins
    const addSideWindowFrame = (
      xCenter: number,
      z0: number,
      z1: number,
      y0: number,
      y1: number,
      facingSign: 1 | -1,
    ): void => {
      const w = z1 - z0;
      const h = y1 - y0;
      const cz = (z0 + z1) * 0.5;
      const cy = (y0 + y1) * 0.5;
      const casing = 0.11;
      const linerT = 0.04;
      const revealDepth = wallT + 0.06;

      // Full reveal liner box
      trimBatch.addBox(revealDepth, linerT, w, xCenter, y0 + linerT * 0.5, cz, 1.4);
      trimBatch.addBox(revealDepth, linerT, w, xCenter, y1 - linerT * 0.5, cz, 1.4);
      trimBatch.addBox(revealDepth, h, linerT, xCenter, cy, z0 + linerT * 0.5, 1.4);
      trimBatch.addBox(revealDepth, h, linerT, xCenter, cy, z1 - linerT * 0.5, 1.4);

      const outerX = xCenter + facingSign * (wallT * 0.5 + 0.025);
      trimBatch.addBox(0.16, 0.075, w + casing * 2.4, outerX + facingSign * 0.04, y0 - 0.02, cz, 1.4);
      trimBatch.addBox(0.065, h + 0.06, casing, outerX, cy + 0.02, z0 - casing * 0.45, 1.4);
      trimBatch.addBox(0.065, h + 0.06, casing, outerX, cy + 0.02, z1 + casing * 0.45, 1.4);
      trimBatch.addBox(0.08, casing * 1.1, w + casing * 2.2, outerX, y1 + casing * 0.5, cz, 1.4);

      // 6-over-6 muntins & center meeting rail
      const innerW = w - linerT * 2;
      const innerH = h - linerT * 2;
      trimBatch.addBox(0.054, 0.06, innerW, xCenter, cy, cz, 1.0);
      for (const frac of [1 / 3, 2 / 3]) {
        trimBatch.addBox(0.034, innerH, 0.026, xCenter, cy, z0 + linerT + innerW * frac, 1.0);
      }
      for (const frac of [0.25, 0.75]) {
        trimBatch.addBox(0.034, 0.026, innerW, xCenter, y0 + linerT + innerH * frac, cz, 1.0);
      }
      glassBatch.addBox(0.016, innerH - 0.04, innerW - 0.04, xCenter, cy, cz, 1.0);
    };

    // --- MAIN HOUSE FRONT FACADE (Z = -12.0, X in [-13.0, 6.5]) ---
    const zFront = -12.0;
    addWallSegment(-13.0, -11.8, floorY, upperY, zFront, 'house-gf-w0');
    addWallSegment(-11.8, -10.1, floorY, 1.15, zFront, 'house-gf-sill1');
    addWallSegment(-11.8, -10.1, 2.85, upperY, zFront);
    addWallSegment(-10.1, -8.6, floorY, upperY, zFront, 'house-gf-w1');
    addWallSegment(-8.6, -5.6, floorY, 1.15, zFront, 'house-gf-sill2');
    addWallSegment(-8.6, -5.6, 2.85, upperY, zFront);
    addWallSegment(-5.6, -2.25, floorY, upperY, zFront, 'house-gf-w2');
    // Flanking doorway sidelights + open central breach doorway X[-1.6, 1.6]
    addWallSegment(-2.25, -1.6, floorY, 1.05, zFront);
    addWallSegment(-2.25, -1.6, 2.9, upperY, zFront);
    addWallSegment(-1.6, 1.6, 3.05, upperY, zFront);
    addWallSegment(1.6, 2.25, floorY, 1.05, zFront);
    addWallSegment(1.6, 2.25, 2.9, upperY, zFront);
    addWallSegment(2.25, 3.0, floorY, upperY, zFront, 'house-gf-w3');
    addWallSegment(3.0, 5.2, floorY, 1.15, zFront, 'house-gf-sill3');
    addWallSegment(3.0, 5.2, 2.85, upperY, zFront);
    addWallSegment(5.2, 6.5, floorY, upperY, zFront, 'house-gf-w4');

    // Ground floor front 6-over-6 windows & sidelights
    addWindowFrame(-11.8, -10.1, 1.15, 2.85, zFront, 2, 2, false);
    addWindowFrame(-8.6, -5.6, 1.15, 2.85, zFront, 3, 2, true);
    addWindowFrame(3.0, 5.2, 1.15, 2.85, zFront, 3, 2, false);
    addWindowFrame(-2.25, -1.65, 1.05, 2.9, zFront, 1, 2, false, false);
    addWindowFrame(1.65, 2.25, 1.05, 2.9, zFront, 1, 2, false, false);

    // Central breached doorway full reveal liner + heavy white casing + ajar battered wooden door
    trimBatch.addBox(0.12, 2.82, wallT + 0.08, -1.6, 1.69, zFront, 1.5);
    trimBatch.addBox(0.12, 2.82, wallT + 0.08, 1.6, 1.69, zFront, 1.5);
    trimBatch.addBox(3.45, 0.14, wallT + 0.1, 0, 3.06, zFront, 1.5);
    trimBatch.addBox(4.75, 0.16, 0.11, 0, 3.16, zFront + wallT * 0.5 + 0.03, 1.5);
    woodBatch.addBox(1.15, 2.68, 0.08, -1.32, 1.64, -12.68, 1.5, 1.18);

    // Second floor front facade (Z = -12.0, Y in [3.8, 7.3]) — PURE WEATHERED CLAPBOARD, NO RAILING!
    //   Window UL1 (warm tungsten interior): X[-11.2, -9.2], Y[4.65, 6.45]
    //   Left Breached Balcony Double Doorway: X[-5.8, -3.4], Y[3.8, 6.45]
    //   Center 6-over-6 Muntin Window: X[-1.05, 0.95], Y[4.75, 6.45]
    //   Right Breached Balcony Double Doorway (scaffold breach): X[3.0, 5.4], Y[3.8, 6.45]
    addWallSegment(-13.0, -11.2, upperY, topY, zFront, 'house-uf-w0');
    addWallSegment(-11.2, -9.2, upperY, 4.65, zFront, 'house-uf-sill1');
    addWallSegment(-11.2, -9.2, 6.45, topY, zFront);
    addWallSegment(-9.2, -5.8, upperY, topY, zFront, 'house-uf-w1');
    addWallSegment(-5.8, -3.4, 6.45, topY, zFront);
    addWallSegment(-3.4, -1.05, upperY, topY, zFront, 'house-uf-w2');
    addWallSegment(-1.05, 0.95, upperY, 4.75, zFront, 'house-uf-sill2');
    addWallSegment(-1.05, 0.95, 6.45, topY, zFront);
    addWallSegment(0.95, 3.0, upperY, topY, zFront, 'house-uf-w3');
    addWallSegment(3.0, 5.4, 6.45, topY, zFront);
    addWallSegment(5.4, 6.5, upperY, topY, zFront, 'house-uf-w4');

    addWindowFrame(-11.2, -9.2, 4.65, 6.45, zFront, 3, 2, true);
    addWindowFrame(-1.05, 0.95, 4.75, 6.45, zFront, 3, 2, false);

    // 2nd-floor breached double-doorway full reveal liners + outer header/jamb casings + open folded panels
    for (const [bx0, bx1] of [
      [-5.8, -3.4],
      [3.0, 5.4],
    ]) {
      const bw = bx1 - bx0;
      const bcx = (bx0 + bx1) * 0.5;
      // Full depth interior jamb liners so clapboard never peeks inside opening
      trimBatch.addBox(0.08, 2.66, wallT + 0.08, bx0 + 0.04, 5.13, zFront, 1.5);
      trimBatch.addBox(0.08, 2.66, wallT + 0.08, bx1 - 0.04, 5.13, zFront, 1.5);
      trimBatch.addBox(bw, 0.08, wallT + 0.08, bcx, 6.43, zFront, 1.5);
      // Outer protruding white casing + lintel cap
      trimBatch.addBox(0.14, 2.72, 0.08, bx0 - 0.06, 5.16, zFront + wallT * 0.5 + 0.025, 1.5);
      trimBatch.addBox(0.14, 2.72, 0.08, bx1 + 0.06, 5.16, zFront + wallT * 0.5 + 0.025, 1.5);
      trimBatch.addBox(bw + 0.36, 0.14, 0.11, bcx, 6.54, zFront + wallT * 0.5 + 0.035, 1.5);
      // Folded-back white side door leaves flanking the breached opening (signature bodycam_game.webp cue!)
      trimBatch.addBox(0.56, 2.58, 0.055, bx0 - 0.36, 5.12, zFront + 0.21, 1.5);
      trimBatch.addBox(0.56, 2.58, 0.055, bx1 + 0.36, 5.12, zFront + 0.21, 1.5);
    }

    // --- RIGHT CROSS-GABLE WING FRONT FACADE (Z = -11.2, X in [6.5, 13.0]) ---
    const zWing = -11.2;
    clapBatch.addBox(wallT, topY - floorY, 1.0, 6.5, (floorY + topY) * 0.5, -11.6, 2.2);
    // Wing ground floor (wide framed window X[8.0, 11.4], Y[1.15, 2.85])
    addWallSegment(6.5, 8.0, floorY, upperY, zWing, 'house-wg-w0');
    addWallSegment(8.0, 11.4, floorY, 1.15, zWing, 'house-wg-sill');
    addWallSegment(8.0, 11.4, 2.85, upperY, zWing);
    addWallSegment(11.4, 13.0, floorY, upperY, zWing, 'house-wg-w1');
    addWindowFrame(8.0, 11.4, 1.15, 2.85, zWing, 4, 2, false);

    // Wing second floor (classic trio of 6-over-6 framed windows with clean white mullions!)
    addWallSegment(6.5, 7.5, upperY, topY, zWing, 'house-wu-w0');
    addWallSegment(7.5, 11.9, upperY, 4.75, zWing, 'house-wu-sill');
    addWallSegment(7.5, 11.9, 6.35, topY, zWing);
    addWallSegment(11.9, 13.0, upperY, topY, zWing, 'house-wu-w1');
    addWindowFrame(7.5, 8.7, 4.75, 6.35, zWing, 3, 2, false);
    addWindowFrame(9.0, 10.4, 4.75, 6.35, zWing, 3, 2, true);
    addWindowFrame(10.7, 11.9, 4.75, 6.35, zWing, 3, 2, false);
    // Clean painted white mullion divider posts between the trio windows (ZERO clapboard stripes!)
    trimBatch.addBox(0.28, 1.82, wallT + 0.08, 8.85, 5.55, zWing, 1.5);
    trimBatch.addBox(0.28, 1.82, wallT + 0.08, 10.55, 5.55, zWing, 1.5);

    // --- REAR WALL (Z = -24.0, X in [-13.0, 13.0]) ---
    clapBatch.addBox(26.0, topY - floorY, wallT * 0.54, 0, (floorY + topY) * 0.5, -24.0 - wallT * 0.23, 2.2);
    interiorBatch.addBox(25.8, topY - floorY, wallT * 0.46, 0, (floorY + topY) * 0.5, -24.0 + wallT * 0.23, 2.4);
    this.addCollider({
      id: 'house-rear-wall',
      x: 0,
      y: topY * 0.5,
      z: -24.0,
      hx: 13.0,
      hy: topY * 0.5,
      hz: wallT * 0.5,
      surface: 'wood',
    });

    // --- WEST & EAST SIDE WALLS WITH FRAMED 2ND-FLOOR WINDOWS + GROUND BREACH DOORWAYS ---
    const addSideWall = (
      xCenter: number,
      z0: number,
      z1: number,
      y0: number,
      y1: number,
      facingSign: 1 | -1,
      id?: string,
    ): void => {
      const len = z1 - z0;
      const h = y1 - y0;
      const cz = (z0 + z1) * 0.5;
      const cy = (y0 + y1) * 0.5;
      clapBatch.addBox(wallT * 0.54, h, len, xCenter + facingSign * wallT * 0.23, cy, cz, 2.2);
      interiorBatch.addBox(wallT * 0.46, h, len, xCenter - facingSign * wallT * 0.23, cy, cz, 2.4);
      if (id) {
        this.addCollider({
          id,
          x: xCenter,
          y: cy,
          z: cz,
          hx: wallT * 0.5,
          hy: h * 0.5,
          hz: len * 0.5,
          surface: 'wood',
        });
      }
    };

    // West wall ground floor (breach doorway Z[-17.6, -14.8])
    addSideWall(-13.0, -24.0, -17.6, floorY, upperY, -1, 'house-west-back');
    addSideWall(-13.0, -17.6, -14.8, 3.05, upperY, -1);
    addSideWall(-13.0, -14.8, -12.0, floorY, upperY, -1, 'house-west-front');
    // West wall upper floor (2 framed 6-over-6 windows: Z[-21.8, -20.0] and Z[-15.6, -13.8])
    addSideWall(-13.0, -24.0, -21.8, upperY, topY, -1, 'house-west-up-0');
    addSideWall(-13.0, -21.8, -20.0, upperY, 4.75, -1);
    addSideWall(-13.0, -21.8, -20.0, 6.35, topY, -1);
    addSideWall(-13.0, -20.0, -15.6, upperY, topY, -1, 'house-west-up-1');
    addSideWall(-13.0, -15.6, -13.8, upperY, 4.75, -1);
    addSideWall(-13.0, -15.6, -13.8, 6.35, topY, -1);
    addSideWall(-13.0, -13.8, -12.0, upperY, topY, -1, 'house-west-up-2');
    addSideWindowFrame(-13.0, -21.8, -20.0, 4.75, 6.35, -1);
    addSideWindowFrame(-13.0, -15.6, -13.8, 4.75, 6.35, -1);
    // West breach door frame liner + casing
    trimBatch.addBox(wallT + 0.1, 2.8, 0.12, -13.0, 1.68, -17.64, 1.5);
    trimBatch.addBox(wallT + 0.1, 2.8, 0.12, -13.0, 1.68, -14.76, 1.5);
    trimBatch.addBox(wallT + 0.12, 0.16, 3.04, -13.0, 3.1, -16.2, 1.5);

    // East wall ground floor (breach doorway Z[-18.8, -16.0])
    addSideWall(13.0, -24.0, -18.8, floorY, upperY, 1, 'house-east-back');
    addSideWall(13.0, -18.8, -16.0, 3.05, upperY, 1);
    addSideWall(13.0, -16.0, -11.2, floorY, upperY, 1, 'house-east-front');
    // East wall upper floor (2 framed 6-over-6 windows: Z[-21.8, -20.0] and Z[-14.8, -13.0])
    addSideWall(13.0, -24.0, -21.8, upperY, topY, 1, 'house-east-up-0');
    addSideWall(13.0, -21.8, -20.0, upperY, 4.75, 1);
    addSideWall(13.0, -21.8, -20.0, 6.35, topY, 1);
    addSideWall(13.0, -20.0, -14.8, upperY, topY, 1, 'house-east-up-1');
    addSideWall(13.0, -14.8, -13.0, upperY, 4.75, 1);
    addSideWall(13.0, -14.8, -13.0, 6.35, topY, 1);
    addSideWall(13.0, -13.0, -11.2, upperY, topY, 1, 'house-east-up-2');
    addSideWindowFrame(13.0, -21.8, -20.0, 4.75, 6.35, 1);
    addSideWindowFrame(13.0, -14.8, -13.0, 4.75, 6.35, 1);
    // East breach door frame liner + casing
    trimBatch.addBox(wallT + 0.1, 2.8, 0.12, 13.0, 1.68, -18.84, 1.5);
    trimBatch.addBox(wallT + 0.1, 2.8, 0.12, 13.0, 1.68, -15.96, 1.5);
    trimBatch.addBox(wallT + 0.12, 0.16, 3.04, 13.0, 3.1, -17.4, 1.5);

    // --- Architectural Vertical Corner Trim Boards & Horizontal Eave Frieze ---
    const cornerXs: Array<[number, number]> = [
      [-13.08, -12.0],
      [-13.08, -24.0],
      [6.5, -11.96],
      [6.5, -11.15],
      [13.08, -11.15],
      [13.08, -24.0],
    ];
    for (const [cx, cz] of cornerXs) {
      trimBatch.addBox(0.24, topY - floorY + 0.12, 0.24, cx, (floorY + topY) * 0.5, cz, 1.8);
    }
    trimBatch.addBox(19.9, 0.18, 0.12, -3.25, topY - 0.08, zFront + 0.16, 2.0);
    trimBatch.addBox(6.8, 0.18, 0.12, 9.75, topY - 0.08, zWing + 0.16, 2.0);
    trimBatch.addBox(6.8, 0.14, 0.1, 9.75, upperY, zWing + 0.16, 2.0);
    // Crisp recessed dark Contact-AO cornice shadow strips tucked directly beneath upper roof eaves
    moodyHallBatch.addBox(19.95, 0.085, 0.42, -3.25, topY - 0.01, zFront + 0.34, 2.0);
    moodyHallBatch.addBox(6.82, 0.085, 0.42, 9.75, topY - 0.01, zWing + 0.34, 2.0);
    moodyHallBatch.addBox(19.8, 0.065, 0.08, -3.25, topY - 0.18, zFront + 0.18, 2.0);
    moodyHallBatch.addBox(6.72, 0.065, 0.08, 9.75, topY - 0.18, zWing + 0.18, 2.0);

    // --- PITCHED PALE-SLATE GABLED ROOF + RIGHT CROSS-GABLE ROOF (+1.15m ridge pitch!) ---
    const mainRidgeY = 11.45;
    const roofRise = mainRidgeY - topY;
    const halfSpanZ = 6.72;
    const mainSlopeLen = Math.hypot(halfSpanZ, roofRise);
    const mainSlopeAng = Math.atan2(roofRise, halfSpanZ);

    const mainRoofW = 22.35;
    const mainRoofCx = -2.58;
    const midSlopeY = topY + roofRise * 0.5;
    roofBatch.addBox(mainRoofW, 0.22, mainSlopeLen, mainRoofCx, midSlopeY, -18.0 + halfSpanZ * 0.5, 2.2, 0, mainSlopeAng, 0);
    roofBatch.addBox(mainRoofW, 0.22, mainSlopeLen, mainRoofCx, midSlopeY, -18.0 - halfSpanZ * 0.5, 2.2, 0, -mainSlopeAng, 0);
    trimBatch.addBox(mainRoofW + 0.12, 0.2, 0.26, mainRoofCx, mainRidgeY + 0.06, -18.0, 2.0);
    trimBatch.addBox(mainRoofW + 0.12, 0.22, 0.14, mainRoofCx, topY - 0.08, -11.3, 2.0);
    trimBatch.addBox(mainRoofW + 0.12, 0.22, 0.14, mainRoofCx, topY - 0.08, -24.7, 2.0);

    const addGableTriangle = (
      baseW: number,
      peakH: number,
      cx: number,
      baseY: number,
      cz: number,
      rotY: number,
    ): void => {
      const shape = new THREE.Shape();
      shape.moveTo(-baseW * 0.5, 0);
      shape.lineTo(baseW * 0.5, 0);
      shape.lineTo(0, peakH);
      shape.closePath();
      const gGeo = new THREE.ExtrudeGeometry(shape, { depth: wallT, bevelEnabled: false });
      gGeo.translate(0, 0, -wallT * 0.5);
      const uv = gGeo.attributes.uv;
      for (let i = 0; i < uv.count; i++) {
        uv.setXY(i, uv.getX(i) / 2.2, uv.getY(i) / 2.2);
      }
      const m = new THREE.Matrix4().makeRotationY(rotY).setPosition(cx, baseY, cz);
      clapBatch.addGeo(gGeo, m);
      gGeo.dispose();
    };
    addGableTriangle(12.2, roofRise, -13.0, topY, -18.0, Math.PI / 2);

    // Cross-gable wing perpendicular roof meeting raised main ridge cleanly
    const wingRidgeY = 11.6;
    const wingRise = wingRidgeY - topY;
    const wingHalfX = 3.92;
    const wingSlopeLen = Math.hypot(wingHalfX, wingRise);
    const wingSlopeAng = Math.atan2(wingRise, wingHalfX);
    const wingDepthZ = 14.2;
    const wingCz = -17.55;
    const wingCx = 9.75;
    roofBatch.addBox(wingSlopeLen, 0.22, wingDepthZ, wingCx - wingHalfX * 0.5, topY + wingRise * 0.5, wingCz, 2.2, 0, 0, wingSlopeAng);
    roofBatch.addBox(wingSlopeLen, 0.22, wingDepthZ, wingCx + wingHalfX * 0.5, topY + wingRise * 0.5, wingCz, 2.2, 0, 0, -wingSlopeAng);
    trimBatch.addBox(0.26, 0.2, wingDepthZ + 0.1, wingCx, wingRidgeY + 0.06, wingCz, 2.0);
    addGableTriangle(6.6, wingRise, wingCx, topY, zWing, 0);
    addGableTriangle(6.6, wingRise, wingCx, topY, -24.0, 0);
    trimBatch.addBox(wingSlopeLen + 0.24, 0.2, 0.18, wingCx - wingHalfX * 0.5, topY + wingRise * 0.5 - 0.04, -10.48, 2.0, 0, 0, wingSlopeAng);
    trimBatch.addBox(wingSlopeLen + 0.24, 0.2, 0.18, wingCx + wingHalfX * 0.5, topY + wingRise * 0.5 - 0.04, -10.48, 2.0, 0, 0, -wingSlopeAng);

    // --- 1ST-FLOOR WRAP-AROUND FRONT PORCH COLUMNS & BALUSTRADE RAILINGS (ONLY on 1st floor!) ---
    const porchColXs = [-12.65, -9.4, -6.2, -2.1, 2.1, 5.4, 6.42];
    for (const px of porchColXs) {
      trimBatch.addBox(0.2, 3.32, 0.2, px, floorY + 1.66, -8.95, 1.5);
      trimBatch.addBox(0.28, 0.16, 0.28, px, floorY + 0.08, -8.95, 1.5);
      trimBatch.addBox(0.28, 0.14, 0.28, px, upperY - 0.26, -8.95, 1.5);
    }
    // Additional west wrap-around porch column at wall junction
    trimBatch.addBox(0.2, 3.32, 0.2, -12.65, floorY + 1.66, -11.75, 1.5);

    // 1st-floor horizontal railing top cap & bottom rail bars (front spans + west wrap-around return)
    const railSpans: Array<[number, number]> = [
      [-12.6, -2.15],
      [2.15, 6.38],
    ];
    for (const [rx0, rx1] of railSpans) {
      const rw = rx1 - rx0;
      const rcx = (rx0 + rx1) * 0.5;
      trimBatch.addBox(rw, 0.085, 0.11, rcx, floorY + 0.94, -8.95, 1.5);
      trimBatch.addBox(rw, 0.075, 0.095, rcx, floorY + 0.14, -8.95, 1.5);
      this.addCollider({
        id: `porch-rail-${rx0 < 0 ? 'west' : 'east'}`,
        x: rcx,
        y: floorY + 0.5,
        z: -8.95,
        hx: rw * 0.5,
        hy: 0.5,
        hz: 0.14,
        surface: 'wood',
      });
    }
    // West wrap-around porch side railing (X = -12.65, Z in [-11.7, -9.0])
    trimBatch.addBox(0.11, 0.085, 2.7, -12.65, floorY + 0.94, -10.35, 1.5);
    trimBatch.addBox(0.095, 0.075, 2.7, -12.65, floorY + 0.14, -10.35, 1.5);
    this.addCollider({
      id: 'porch-rail-west-side',
      x: -12.65,
      y: floorY + 0.5,
      z: -10.35,
      hx: 0.14,
      hy: 0.5,
      hz: 1.35,
      surface: 'wood',
    });

    // Vertical white wooden balusters merged directly into SafehouseTrimAndPorch (saves 2 draw calls!)
    // Clearly visible through the translucent sage-green porch netting!
    const picketStep = this.mobileMode ? 0.22 : 0.175;
    for (const [rx0, rx1] of railSpans) {
      for (let x = rx0 + 0.18; x <= rx1 - 0.16; x += picketStep) {
        trimBatch.addBox(0.046, 0.78, 0.046, x, floorY + 0.54, -8.95, 1.0);
      }
    }
    for (let z = -11.55; z <= -9.15; z += picketStep) {
      trimBatch.addBox(0.046, 0.78, 0.046, -12.65, floorY + 0.54, z, 1.0);
    }

    // --- INTERIOR CQB PARTITION WALLS, RECESSED FRONT HALLWAY & STAIRCASE DEPTH ---
    // 1st-floor interior partitions
    interiorBatch.addBox(0.24, upperY - floorY, 4.6, -4.2, (floorY + upperY) * 0.5, -21.5, 2.4);
    interiorBatch.addBox(0.24, upperY - floorY, 3.8, -4.2, (floorY + upperY) * 0.5, -14.1, 2.4);
    interiorBatch.addBox(0.24, 0.85, 3.2, -4.2, upperY - 0.42, -17.6, 2.4);
    this.addCollider({ id: 'house-int-w1', x: -4.2, y: 2.0, z: -21.5, hx: 0.14, hy: 1.8, hz: 2.3, surface: 'wood' });
    this.addCollider({ id: 'house-int-w2', x: -4.2, y: 2.0, z: -14.1, hx: 0.14, hy: 1.8, hz: 1.9, surface: 'wood' });

    interiorBatch.addBox(0.24, upperY - floorY, 5.2, 4.8, (floorY + upperY) * 0.5, -21.2, 2.4);
    interiorBatch.addBox(0.24, upperY - floorY, 3.2, 4.8, (floorY + upperY) * 0.5, -13.8, 2.4);
    interiorBatch.addBox(0.24, 0.85, 3.2, 4.8, upperY - 0.42, -17.0, 2.4);
    this.addCollider({ id: 'house-int-e1', x: 4.8, y: 2.0, z: -21.2, hx: 0.14, hy: 1.8, hz: 2.6, surface: 'wood' });
    this.addCollider({ id: 'house-int-e2', x: 4.8, y: 2.0, z: -13.8, hx: 0.14, hy: 1.8, hz: 1.6, surface: 'wood' });

    // Recessed front entry hallway architectural archway, moody dark plaster walls & visible rear staircase!
    // Darker moody hallway walls (#4e5256) give authentic bodycam_game.webp shadowed interior depth!
    moodyHallBatch.addBox(0.06, upperY - floorY, 4.5, -4.05, (floorY + upperY) * 0.5, -21.5, 2.0);
    moodyHallBatch.addBox(0.06, upperY - floorY, 3.7, -4.05, (floorY + upperY) * 0.5, -14.1, 2.0);
    moodyHallBatch.addBox(0.06, 0.85, 3.2, -4.05, upperY - 0.42, -17.6, 2.0);
    moodyHallBatch.addBox(0.06, upperY - floorY, 5.1, 4.65, (floorY + upperY) * 0.5, -21.2, 2.0);
    moodyHallBatch.addBox(0.06, upperY - floorY, 3.1, 4.65, (floorY + upperY) * 0.5, -13.8, 2.0);
    moodyHallBatch.addBox(0.06, 0.85, 3.2, 4.65, upperY - 0.42, -17.0, 2.0);
    moodyHallBatch.addBox(8.75, upperY - floorY, 0.08, 0.3, (floorY + upperY) * 0.5, -23.74, 2.0);
    moodyHallBatch.addBox(8.75, 0.08, 11.6, 0.3, upperY - 0.16, -18.0, 2.0);
    // Subtle dark hallway archway framing & ceiling beams
    moodyHallBatch.addBox(0.22, upperY - floorY, 0.26, -2.35, (floorY + upperY) * 0.5, -15.6, 1.6);
    moodyHallBatch.addBox(0.22, upperY - floorY, 0.26, 2.35, (floorY + upperY) * 0.5, -15.6, 1.6);
    moodyHallBatch.addBox(4.9, 0.34, 0.28, 0, upperY - 0.32, -15.6, 1.6);
    for (const hz of [-13.6, -17.4, -19.2]) {
      woodBatch.addBox(8.6, 0.18, 0.16, 0.2, upperY - 0.24, hz, 1.8);
    }
    // Recessed central hall rear wooden staircase & balustrade receding into moody shadow
    const hallSteps = 11;
    for (let s = 1; s <= hallSteps; s++) {
      const t = s / hallSteps;
      const sy = floorY + t * 2.85;
      const sz = THREE.MathUtils.lerp(-18.9, -23.4, (s - 0.5) / hallSteps);
      woodBatch.addBox(1.95, 0.12, 0.46, 0.0, sy - 0.06, sz, 1.5);
    }
    // Dark weathered wood stair newel posts & handrails + subtle recessed rear doorway frames (NO glaring white boxes!)
    woodBatch.addBox(0.14, 1.05, 0.14, 1.04, floorY + 0.52, -18.85, 1.4);
    woodBatch.addBox(0.14, 1.05, 0.14, -1.04, floorY + 0.52, -18.85, 1.4);
    woodBatch.addSegmentTube(new THREE.Vector3(1.04, floorY + 0.98, -18.85), new THREE.Vector3(1.04, floorY + 3.45, -23.3), 0.04, 6);
    woodBatch.addSegmentTube(new THREE.Vector3(-1.04, floorY + 0.98, -18.85), new THREE.Vector3(-1.04, floorY + 3.45, -23.3), 0.04, 6);
    woodBatch.addBox(0.14, 0.18, 11.4, -4.02, floorY + 0.09, -18.0, 1.8);
    woodBatch.addBox(0.14, 0.18, 11.4, 4.62, floorY + 0.09, -18.0, 1.8);
    // Recessed dark timber rear corridor doors flanking staircase (replaces stark white walls!)
    woodBatch.addBox(1.45, 2.35, 0.12, -2.55, floorY + 1.18, -23.68, 1.6);
    woodBatch.addBox(1.45, 2.35, 0.12, 2.55, floorY + 1.18, -23.68, 1.6);

    // --- 1st-Floor Lower-Left Warm 2700K Tungsten Living Room (bodycam_game.webp hero glow!) ---
    interiorBatch.addBox(4.6, upperY - floorY, 0.2, -7.45, (floorY + upperY) * 0.5, -17.6, 2.4);
    trimBatch.addBox(4.6, 0.18, 0.06, -7.45, floorY + 0.09, -17.44, 1.6);
    // Warm tungsten-lit plaster wall bounce panels visible right through lower-left & far-left muntin windows!
    warmHeroBatch.addBox(4.7, upperY - floorY - 0.14, 0.06, -7.45, (floorY + upperY) * 0.5, -17.46, 2.2);
    warmHeroBatch.addBox(0.06, upperY - floorY - 0.14, 5.1, -4.35, (floorY + upperY) * 0.5, -14.8, 2.2);
    warmHeroBatch.addBox(0.06, upperY - floorY - 0.14, 2.55, -12.78, (floorY + upperY) * 0.5, -13.48, 2.2);
    warmHeroBatch.addBox(0.06, upperY - floorY - 0.14, 3.9, -12.78, (floorY + upperY) * 0.5, -19.6, 2.2);
    warmHeroBatch.addBox(8.3, 0.06, 5.2, -8.55, upperY - 0.17, -14.8, 2.2);

    // 2nd-floor interior partition walls
    interiorBatch.addBox(0.24, topY - upperY, 4.8, -6.8, (upperY + topY) * 0.5, -21.4, 2.4);
    interiorBatch.addBox(0.24, topY - upperY, 3.6, -6.8, (upperY + topY) * 0.5, -13.9, 2.4);
    interiorBatch.addBox(0.24, 0.85, 3.4, -6.8, topY - 0.42, -17.4, 2.4);
    this.addCollider({ id: 'house-up-int-w1', x: -6.8, y: 5.5, z: -21.4, hx: 0.14, hy: 1.75, hz: 2.4, surface: 'wood' });
    this.addCollider({ id: 'house-up-int-w2', x: -6.8, y: 5.5, z: -13.9, hx: 0.14, hy: 1.75, hz: 1.8, surface: 'wood' });

    // --- 2nd-Floor Upper-Left Warm 2700K Tungsten Room (bodycam_game.webp hero glow!) ---
    interiorBatch.addBox(4.5, topY - upperY, 0.2, -10.45, (upperY + topY) * 0.5, -16.8, 2.4);
    trimBatch.addBox(4.5, 0.18, 0.06, -10.45, upperY + 0.09, -16.64, 1.6);
    // Warm tungsten-lit interior plaster bounce walls (west wall + back wall + east wall + ceiling)
    // so looking UP from the courtyard through the UL 6-over-6 window radiates golden-amber warmth!
    warmHeroBatch.addBox(0.06, topY - upperY - 0.14, 4.6, -12.78, (upperY + topY) * 0.5, -14.48, 2.2);
    warmHeroBatch.addBox(4.65, topY - upperY - 0.14, 0.06, -10.42, (upperY + topY) * 0.5, -16.66, 2.2);
    warmHeroBatch.addBox(0.06, topY - upperY - 0.14, 3.5, -6.95, (upperY + topY) * 0.5, -13.9, 2.2);
    warmHeroBatch.addBox(5.85, 0.06, 4.6, -9.85, topY - 0.17, -14.48, 2.2);

    // Subtle warm golden lower wall spill inside the left 2nd-floor breached double-doorway (bodycam_game.webp!)
    warmHeroBatch.addBox(0.05, 1.95, 3.5, -6.65, upperY + 1.02, -13.9, 2.0);
    scaffPlasterBatch.addBox(0.05, 1.4, 3.5, -6.65, upperY + 2.68, -13.9, 2.0);
    // Darker moody upper rear wall behind center 2nd-floor hallway for deep window contrast
    moodyHallBatch.addBox(12.8, topY - upperY - 0.14, 0.08, -0.2, (upperY + topY) * 0.5, -23.72, 2.2);

    interiorBatch.addBox(0.24, topY - upperY, 5.2, 6.4, (upperY + topY) * 0.5, -21.2, 2.4);
    interiorBatch.addBox(0.24, topY - upperY, 3.0, 6.4, (upperY + topY) * 0.5, -13.6, 2.4);
    interiorBatch.addBox(0.24, 0.85, 3.4, 6.4, topY - 0.42, -16.9, 2.4);
    this.addCollider({ id: 'house-up-int-e1', x: 6.4, y: 5.5, z: -21.2, hx: 0.14, hy: 1.75, hz: 2.6, surface: 'wood' });
    this.addCollider({ id: 'house-up-int-e2', x: 6.4, y: 5.5, z: -13.6, hx: 0.14, hy: 1.75, hz: 1.5, surface: 'wood' });

    // --- 2nd-Floor Wing Scaffolding Room: Weathered Pale-Grey Plaster + Window Blinds & Wainscot Trim! ---
    // Replaces raw concrete_barrier_worn tie-hole wall behind middle scaffolding window with clean pale-grey plaster!
    scaffPlasterBatch.addBox(0.05, topY - upperY - 0.12, 3.04, 6.55, (upperY + topY) * 0.5, -13.6, 2.0);
    scaffPlasterBatch.addBox(0.05, topY - upperY - 0.12, 5.2, 6.55, (upperY + topY) * 0.5, -21.2, 2.0);
    scaffPlasterBatch.addBox(0.05, 0.88, 3.45, 6.55, topY - 0.44, -16.9, 2.0);
    scaffPlasterBatch.addBox(0.05, topY - upperY - 0.12, 12.2, 12.8, (upperY + topY) * 0.5, -17.6, 2.0);
    scaffPlasterBatch.addBox(6.28, topY - upperY - 0.12, 0.06, 9.68, (upperY + topY) * 0.5, -23.72, 2.0);
    scaffPlasterBatch.addBox(6.28, 0.06, 12.2, 9.68, topY - 0.17, -17.6, 2.0);

    // Baseboard, chair-rail wainscot molding & interior window sills inside 2nd-floor wing room
    trimBatch.addBox(0.08, 0.18, 12.2, 6.6, upperY + 0.09, -17.6, 1.8);
    trimBatch.addBox(0.06, 0.08, 3.02, 6.59, upperY + 1.02, -13.6, 1.6); // Chair-rail directly visible through middle window!
    trimBatch.addBox(0.06, 0.08, 5.1, 6.59, upperY + 1.02, -21.2, 1.6);
    trimBatch.addBox(0.08, 0.18, 12.2, 12.76, upperY + 0.09, -17.6, 1.8);
    trimBatch.addBox(6.2, 0.18, 0.08, 9.7, upperY + 0.09, -23.66, 1.8);
    trimBatch.addBox(6.2, 0.18, 0.08, 9.7, upperY + 0.09, -11.42, 1.8);
    // Recessed painted interior window stool ledges & partially drawn crooked Venetian blind slats!
    trimBatch.addBox(4.65, 0.065, 0.14, 9.7, 4.74, -11.42, 1.4);
    for (const [bx0, bx1, tilt] of [
      [7.58, 8.62, 0.04],
      [9.08, 10.32, -0.055],
    ] as Array<[number, number, number]>) {
      const bw = bx1 - bx0;
      const bcx = (bx0 + bx1) * 0.5;
      // Top blind headrail
      trimBatch.addBox(bw, 0.05, 0.05, bcx, 6.26, -11.35, 1.0);
      // 4 weathered slightly askew horizontal blind slats hanging in upper window reveal
      for (let sl = 0; sl < 4; sl++) {
        trimBatch.addBox(bw - 0.04, 0.032, 0.018, bcx, 6.16 - sl * 0.078, -11.35, 1.0, 0, 0.28, tilt * (sl + 1) * 0.35);
      }
    }
    // Framed interior doorway trim on wing west partition (visible through scaffolding windows!)
    trimBatch.addBox(0.28, 2.65, 0.12, 6.4, upperY + 1.32, -15.16, 1.4);
    trimBatch.addBox(0.28, 2.65, 0.12, 6.4, upperY + 1.32, -18.56, 1.4);
    trimBatch.addBox(0.28, 0.14, 3.52, 6.4, upperY + 2.68, -16.86, 1.4);

    // --- Dark Interior Furniture, Shelving, Tables, Crates & Ceiling Beams (visible through windows!) ---
    const addInteriorTable = (tx: number, ty: number, tz: number, tw: number, td: number, rotY = 0): void => {
      const m = new THREE.Matrix4().makeRotationY(rotY).setPosition(tx, ty, tz);
      const push = (bw: number, bh: number, bd: number, lx: number, ly: number, lz: number): void => {
        const g = createWorldUvBox(bw, bh, bd, 1.4);
        g.applyMatrix4(new THREE.Matrix4().makeTranslation(lx, ly, lz).premultiply(m));
        woodBatch.addGeo(g);
        g.dispose();
      };
      push(tw, 0.07, td, 0, 0.78, 0);
      for (const sx of [-tw * 0.44, tw * 0.44]) {
        for (const sz of [-td * 0.42, td * 0.42]) {
          push(0.07, 0.76, 0.07, sx, 0.38, sz);
        }
      }
    };
    const addInteriorShelf = (sx: number, sy: number, sz: number, sw: number, sh: number, rotY = 0): void => {
      const m = new THREE.Matrix4().makeRotationY(rotY).setPosition(sx, sy, sz);
      const push = (bw: number, bh: number, bd: number, lx: number, ly: number, lz: number): void => {
        const g = createWorldUvBox(bw, bh, bd, 1.4);
        g.applyMatrix4(new THREE.Matrix4().makeTranslation(lx, ly, lz).premultiply(m));
        woodBatch.addGeo(g);
        g.dispose();
      };
      push(0.06, sh, 0.48, -sw * 0.48, sh * 0.5, 0);
      push(0.06, sh, 0.48, sw * 0.48, sh * 0.5, 0);
      for (let l = 0; l < 4; l++) {
        push(sw, 0.05, 0.46, 0, 0.25 + (l * (sh - 0.35)) / 3, 0);
      }
    };

    // Ground floor furnished rooms (visible behind ground front & wing windows)
    addInteriorTable(-7.2, floorY, -14.8, 1.9, 0.92, 0.14);
    addInteriorShelf(-8.2, floorY, -17.1, 2.2, 2.05, 0);
    woodBatch.addBox(0.74, 0.72, 0.74, -6.2, floorY + 0.36, -15.6, 1.2, 0.32);
    addInteriorTable(9.2, floorY, -14.4, 2.1, 0.95, -0.08);
    addInteriorShelf(11.4, floorY, -18.2, 2.1, 2.1, Math.PI * 0.5);
    woodBatch.addBox(0.8, 0.75, 0.8, 7.6, floorY + 0.38, -14.8, 1.2, -0.2);

    // Second floor furnished rooms (clearly visible through upper front & scaffolding trio windows!)
    addInteriorTable(-10.1, upperY, -14.5, 1.65, 0.85, 0.1);
    addInteriorShelf(-10.4, upperY, -16.3, 1.9, 2.0, 0);
    addInteriorTable(0.2, upperY, -15.6, 1.85, 0.9, -0.18);
    // Wing upper room directly behind the 3 scaffolding windows (pale peeling plaster + shelving/crates!)
    addInteriorTable(9.8, upperY, -14.1, 2.1, 0.95, 0.12);
    addInteriorShelf(9.4, upperY, -17.2, 2.7, 2.2, 0);
    addInteriorShelf(12.2, upperY, -14.8, 2.1, 2.1, Math.PI * 0.5);
    woodBatch.addBox(0.76, 0.72, 0.76, 7.8, upperY + 0.36, -14.9, 1.2, 0.28);
    woodBatch.addBox(0.64, 0.62, 0.64, 8.1, upperY + 1.03, -14.8, 1.2, -0.18);
    woodBatch.addBox(0.78, 0.74, 0.78, 11.2, upperY + 0.37, -14.7, 1.2, -0.35);
    woodBatch.addBox(0.54, 0.42, 0.44, 9.6, upperY + 1.02, -14.1, 1.0, 0.24);
    // Interior cast-iron wall radiators beneath upper wing windows
    metalBatch.addBox(1.2, 0.55, 0.14, 9.7, upperY + 0.32, -11.55, 1.0);
    metalBatch.addBox(1.1, 0.55, 0.14, 0.0, upperY + 0.32, -12.32, 1.0);
    // Exposed dark timber ceiling rafters inside upper rooms
    for (const rx of [-9.5, -3.5, 1.8, 8.4, 11.0]) {
      woodBatch.addBox(0.16, 0.22, 11.4, rx, topY - 0.22, -18.0, 2.0);
    }

    // Interior wooden staircase (West-Rear corner X in [-12.4, -10.1], ascending Z = -17.8 -> -23.0)
    const intSteps = 14;
    const intStartZ = -17.8;
    const intEndZ = -23.0;
    const intRiseTotal = upperY - floorY;
    for (let s = 1; s <= intSteps; s++) {
      const t = s / intSteps;
      const stepYTop = floorY + t * intRiseTotal;
      const stepZ = THREE.MathUtils.lerp(intStartZ, intEndZ, (s - 0.5) / intSteps);
      const stepDepth = Math.abs(intEndZ - intStartZ) / intSteps + 0.08;
      woodBatch.addBox(2.2, 0.14, stepDepth, -11.25, stepYTop - 0.07, stepZ, 1.6);
      this.addCollider({
        id: `house-int-stair-${s}`,
        x: -11.25,
        y: stepYTop * 0.5,
        z: stepZ,
        hx: 1.1,
        hy: stepYTop * 0.5,
        hz: stepDepth * 0.55,
        surface: 'wood',
        isRamp: true,
      });
    }
    trimBatch.addBox(0.1, 0.95, 5.4, -9.85, upperY + 0.48, -20.6, 1.5);
    this.addCollider({
      id: 'house-stairwell-rail',
      x: -9.85,
      y: upperY + 0.48,
      z: -20.6,
      hx: 0.1,
      hy: 0.48,
      hz: 2.7,
      surface: 'wood',
    });

    // --- ICONIC WARM 2700K TUNGSTEN INTERIOR PENDANTS (#ffae48) ---
    // Rich golden-amber interior glow shining unmistakably inside upper-left & lower-left multi-pane
    // windows (and softly inside the right scaffolding room & left breach bay) matching bodycam_game.webp!
    const lampSpecs: Array<{
      pos: [number, number, number];
      color: string;
      intensity: number;
      distance: number;
      decay: number;
      showBulb: boolean;
    }> = [
      { pos: [-7.1, 2.85, -13.5], color: '#ffae48', intensity: 40.0, distance: 11.5, decay: 1.4, showBulb: true },   // 1st-floor lower-left hero tungsten glow
      { pos: [-10.1, 6.25, -13.5], color: '#ffae48', intensity: 44.0, distance: 11.5, decay: 1.4, showBulb: true },  // 2nd-floor upper-left hero tungsten glow
      { pos: [0.0, 3.22, -19.2], color: '#ffbe6e', intensity: 10.5, distance: 9.0, decay: 1.6, showBulb: false },    // Moody recessed rear stair lamp (NO stark doorway white dot!)
      { pos: [9.6, 6.68, -14.8], color: '#ffb55a', intensity: 26.0, distance: 10.5, decay: 1.45, showBulb: false },  // 2nd-floor scaffolding room warm tungsten glow (shaded hood)
    ];
    if (!this.mobileMode) {
      lampSpecs.push({
        pos: [-4.6, 6.25, -14.6],
        color: '#ffae48',
        intensity: 24.0,
        distance: 9.8,
        decay: 1.5,
        showBulb: false,
      });
    }
    for (let i = 0; i < lampSpecs.length; i++) {
      const spec = lampSpecs[i];
      const [lx, ly, lz] = spec.pos;
      const ceilY = ly < 4.5 ? upperY - 0.18 : topY - 0.16;
      metalBatch.addCylinder(0.016, 0.016, Math.max(0.15, ceilY - ly), 6, lx, (ceilY + ly) * 0.5, lz);
      metalBatch.addCylinder(0.06, 0.19, 0.13, 10, lx, ly + 0.1, lz);
      if (spec.showBulb) {
        const bulbGeo = new THREE.SphereGeometry(0.075, 8, 6);
        bulbBatch.addGeo(bulbGeo, new THREE.Matrix4().makeTranslation(lx, ly + 0.01, lz));
        bulbGeo.dispose();
      }

      const pt = new THREE.PointLight(spec.color, spec.intensity, spec.distance, spec.decay);
      pt.position.set(lx, ly - 0.16, lz);
      pt.castShadow = false;
      houseGroup.add(pt);
      this.interiorLights.push(pt);
      this.baseLightIntensities.push(spec.intensity);
    }

    // --- 5 Completely Distinct, Non-Repeating Dark Charcoal 2nd-Floor Graffiti Sections + Rain Drips (1 atlas!) ---
    const facadeDecalTex = this.buildFacadeWeatheringAndGraffitiAtlas();
    const facadeDecalMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        map: facadeDecalTex,
        transparent: true,
        opacity: 0.94,
        roughness: 0.92,
        metalness: 0.0,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      }),
    );
    this.facadeDecalMaterial = facadeDecalMat;

    // 5 strictly unique non-overlapping UV sub-rects (ZERO repeated tags anywhere on the facade!)
    const decalZ = zFront + wallT * 0.5 + 0.025;
    decalBatch.addUvSubRectPlane(1.58, 1.78, -12.1, 5.48, decalZ, 0.005, 0.52, 0.175, 0.995);  // Panel 0: Left of UL window
    decalBatch.addUvSubRectPlane(3.36, 2.04, -7.5, 5.48, decalZ, 0.185, 0.52, 0.435, 0.995);   // Panel 1: Between UL & left breach
    decalBatch.addUvSubRectPlane(2.3, 1.92, -2.22, 5.45, decalZ, 0.445, 0.52, 0.645, 0.995);   // Panel 2: Left of center window
    decalBatch.addUvSubRectPlane(2.04, 1.88, 1.98, 5.44, decalZ, 0.655, 0.52, 0.845, 0.995);   // Panel 3: Right of center window
    decalBatch.addUvSubRectPlane(1.08, 1.68, 5.95, 5.46, decalZ, 0.855, 0.52, 0.995, 0.995);   // Panel 4: Far right near cross-gable

    // Crisp under-eave & under-porch Contact-AO rainwater grime streaks across front & wing clapboard
    decalBatch.addUvSubRectPlane(19.2, 0.86, -3.25, topY - 0.52, zFront + wallT * 0.5 + 0.02, 0.005, 0.24, 0.56, 0.50);
    decalBatch.addUvSubRectPlane(6.3, 0.8, 9.75, topY - 0.48, zWing + wallT * 0.5 + 0.02, 0.005, 0.24, 0.56, 0.50);
    // Soft under-porch ceiling Contact-AO wall shadow right beneath 1st-floor porch overhang!
    decalBatch.addUvSubRectPlane(19.2, 0.62, -3.25, upperY - 0.48, zFront + wallT * 0.5 + 0.02, 0.005, 0.24, 0.56, 0.50);

    decalBatch.flush(
      facadeDecalMat,
      { name: 'SafehouseGraffitiAndGrimeDecals', surface: 'wood', castShadow: false, receiveShadow: true, raycast: false },
      this.ownedGeometries,
      this.raycastTargets,
      houseGroup,
    );

    // Flush warm 2700K tungsten interior bounce panels, moody hallway walls & pale-grey scaffolding plaster
    // (0 extra textures — untextured matte PBR plaster never risks stale disposed procedural map refs!)
    const warmHeroMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#b8844c',
        emissive: new THREE.Color('#e8993c'),
        emissiveIntensity: 0.54,
        roughness: 0.94,
        metalness: 0.0,
        envMapIntensity: 0.25,
      }),
    );
    const moodyHallMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#4e5256',
        roughness: 0.95,
        metalness: 0.0,
        envMapIntensity: 0.22,
      }),
    );
    const scaffPlasterMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#888c8e',
        emissive: new THREE.Color('#df9440'),
        emissiveIntensity: 0.24,
        roughness: 0.94,
        metalness: 0.0,
        envMapIntensity: 0.3,
      }),
    );

    warmHeroBatch.flush(
      warmHeroMat,
      { name: 'SafehouseWarmInteriorBounce', surface: 'concrete', castShadow: false, receiveShadow: true, raycast: false },
      this.ownedGeometries,
      this.raycastTargets,
      houseGroup,
    );
    moodyHallBatch.flush(
      moodyHallMat,
      { name: 'SafehouseMoodyHallwayAndEaveAo', surface: 'concrete', castShadow: false, receiveShadow: true, raycast: false },
      this.ownedGeometries,
      this.raycastTargets,
      houseGroup,
    );
    scaffPlasterBatch.flush(
      scaffPlasterMat,
      { name: 'SafehouseScaffoldingPlaster', surface: 'concrete', castShadow: false, receiveShadow: true, raycast: false },
      this.ownedGeometries,
      this.raycastTargets,
      houseGroup,
    );

    // Flush merged safehouse material batches (foundBatch, woodBatch, metalBatch flush via global shared batches!)
    clapBatch.flush(
      this.materials.clapboard,
      { name: 'SafehouseClapboardWalls', surface: 'wood', castShadow: true, receiveShadow: true, raycast: true },
      this.ownedGeometries,
      this.raycastTargets,
      houseGroup,
    );
    trimBatch.flush(
      this.materials.porchTrim,
      { name: 'SafehouseTrimAndPorch', surface: 'wood', castShadow: true, receiveShadow: true, raycast: true },
      this.ownedGeometries,
      this.raycastTargets,
      houseGroup,
    );
    soffitBatch.flush(
      this.materials.porchSoffit,
      { name: 'SafehousePorchSoffit', surface: 'wood', castShadow: false, receiveShadow: true, raycast: false },
      this.ownedGeometries,
      this.raycastTargets,
      houseGroup,
    );
    interiorBatch.flush(
      this.materials.interiorWall,
      { name: 'SafehouseInteriorWalls', surface: 'concrete', castShadow: !this.mobileMode, receiveShadow: true, raycast: true },
      this.ownedGeometries,
      this.raycastTargets,
      houseGroup,
    );
    roofBatch.flush(
      this.materials.roofShingle,
      { name: 'SafehouseShingleRoof', surface: 'wood', castShadow: true, receiveShadow: true, raycast: true },
      this.ownedGeometries,
      this.raycastTargets,
      houseGroup,
    );
    bulbBatch.flush(
      this.materials.warmLampEmissive,
      { name: 'SafehouseTungstenBulbs', surface: 'glass', castShadow: false, receiveShadow: false, raycast: false },
      this.ownedGeometries,
      this.raycastTargets,
      houseGroup,
    );
    glassBatch.flush(
      this.materials.windowGlass,
      { name: 'SafehouseWindowGlass', surface: 'glass', castShadow: false, receiveShadow: false, raycast: true },
      this.ownedGeometries,
      this.raycastTargets,
      houseGroup,
    );

    this.addRadarRect({ x: -3.25, z: -18.0, w: 19.5, d: 12.0, kind: 'building' });
    this.addRadarRect({ x: 9.75, z: -17.6, w: 6.5, d: 12.8, kind: 'building' });
  }

  // =========================================================================
  // 3. Hero Landmark 2 — Climbable Exterior Galvanized Steel Scaffolding
  //    - Matte dusty weathered deck boards (NO pitch-black shiny licorice!)
  //    - ZERO vertical poles stabbing through the middle of the walking deck!
  //    - Crisp diagonal X-braces, ledgers, clamp couplers & rubble stair plinth
  // =========================================================================
  private buildScaffolding(): void {
    const scaffGroup = new THREE.Group();
    scaffGroup.name = 'ExteriorScaffolding';
    this.group.add(scaffGroup);

    const steelBatch = this.sharedMetalScaffoldBatch;
    const darkBatch = this.sharedMetalDarkBatch;
    const plankBatch = new GeometryBatcher();

    const deckY = 3.8;
    const poleR = 0.036;
    const braceR = 0.024;
    const tubeSegs = this.mobileMode ? 5 : 7;

    // Full-height vertical standards strictly along OUTER perimeter corners (NEVER inside walking deck!)
    const outerPoles: Array<[number, number, number]> = [
      [6.55, -10.95, 5.4],
      [6.55, -8.85, 5.4],
      [10.5, -6.7, 6.55],
      [12.75, -6.7, 5.05],
      [14.7, -10.95, 6.55],
      [14.7, -8.8, 5.05],
      [14.7, -6.7, 6.55],
    ];
    for (const [px, pz, h] of outerPoles) {
      steelBatch.addCylinder(poleR, poleR, h, tubeSegs, px, h * 0.5, pz);
      darkBatch.addBox(0.24, 0.04, 0.24, px, 0.02, pz, 0.5);
      darkBatch.addCylinder(0.064, 0.064, 0.095, tubeSegs, px, deckY - 0.06, pz);
      darkBatch.addCylinder(0.064, 0.064, 0.095, tubeSegs, px, deckY + 1.05, pz);
    }

    // Under-deck intermediate structural legs stopping cleanly beneath deck transoms (Y = 3.68)
    const underDeckLegs: Array<[number, number]> = [
      [10.5, -10.95],
      [10.5, -8.85],
    ];
    for (const [px, pz] of underDeckLegs) {
      steelBatch.addCylinder(poleR, poleR, 3.68, tubeSegs, px, 1.84, pz);
      darkBatch.addBox(0.24, 0.04, 0.24, px, 0.02, pz, 0.5);
      darkBatch.addCylinder(0.064, 0.064, 0.095, tubeSegs, px, 1.95, pz);
      darkBatch.addCylinder(0.064, 0.064, 0.095, tubeSegs, px, 3.66, pz);
    }

    // Horizontal ledgers, transoms, overhead wall beam & exterior diagonal galvanized steel X-braces
    const tubes: Array<[THREE.Vector3, THREE.Vector3, number]> = [
      // Mid-height framing Y = 1.95
      [new THREE.Vector3(6.55, 1.95, -8.85), new THREE.Vector3(10.5, 1.95, -8.85), 0.03],
      [new THREE.Vector3(10.5, 1.95, -10.95), new THREE.Vector3(14.7, 1.95, -10.95), 0.03],
      [new THREE.Vector3(10.5, 1.95, -6.7), new THREE.Vector3(14.7, 1.95, -6.7), 0.03],
      [new THREE.Vector3(10.5, 1.95, -10.95), new THREE.Vector3(10.5, 1.95, -6.7), 0.03],
      [new THREE.Vector3(14.7, 1.95, -10.95), new THREE.Vector3(14.7, 1.95, -6.7), 0.03],
      // Under-deck support transoms Y = 3.68
      [new THREE.Vector3(6.55, 3.68, -10.95), new THREE.Vector3(14.7, 3.68, -10.95), 0.036],
      [new THREE.Vector3(6.55, 3.68, -8.85), new THREE.Vector3(14.7, 3.68, -8.85), 0.036],
      [new THREE.Vector3(10.5, 3.68, -6.7), new THREE.Vector3(14.7, 3.68, -6.7), 0.036],
      [new THREE.Vector3(10.5, 3.68, -10.95), new THREE.Vector3(10.5, 3.68, -6.7), 0.036],
      [new THREE.Vector3(14.7, 3.68, -10.95), new THREE.Vector3(14.7, 3.68, -6.7), 0.036],
      // Outer safety guardrails Y = 4.85 & mid rail Y = 4.35
      [new THREE.Vector3(14.7, 4.85, -10.95), new THREE.Vector3(14.7, 4.85, -6.7), 0.03],
      [new THREE.Vector3(14.7, 4.35, -10.95), new THREE.Vector3(14.7, 4.35, -6.7), 0.024],
      [new THREE.Vector3(10.5, 4.85, -6.7), new THREE.Vector3(12.75, 4.85, -6.7), 0.03],
      [new THREE.Vector3(10.5, 4.35, -6.7), new THREE.Vector3(12.75, 4.35, -6.7), 0.024],
      [new THREE.Vector3(10.5, 4.85, -8.85), new THREE.Vector3(10.5, 4.85, -6.7), 0.03],
      [new THREE.Vector3(6.55, 4.85, -8.85), new THREE.Vector3(10.5, 4.85, -8.85), 0.03],
      [new THREE.Vector3(6.55, 4.35, -8.85), new THREE.Vector3(10.5, 4.35, -8.85), 0.024],
      // Overhead steel tie beams at Y = 6.35
      [new THREE.Vector3(10.5, 6.35, -6.7), new THREE.Vector3(14.7, 6.35, -6.7), 0.028],
      [new THREE.Vector3(14.7, 6.35, -10.95), new THREE.Vector3(14.7, 6.35, -6.7), 0.028],
      // Crisp diagonal steel X-bracing tubes strictly on exterior vertical planes
      [new THREE.Vector3(14.7, 0.25, -10.95), new THREE.Vector3(14.7, 3.65, -6.7), braceR],
      [new THREE.Vector3(14.7, 0.25, -6.7), new THREE.Vector3(14.7, 3.65, -10.95), braceR],
      [new THREE.Vector3(10.5, 0.25, -6.7), new THREE.Vector3(12.75, 3.65, -6.7), braceR],
      [new THREE.Vector3(12.75, 0.25, -6.7), new THREE.Vector3(10.5, 3.65, -6.7), braceR],
      [new THREE.Vector3(6.55, 0.25, -8.85), new THREE.Vector3(10.5, 3.65, -8.85), braceR],
      [new THREE.Vector3(10.5, 0.25, -8.85), new THREE.Vector3(6.55, 3.65, -8.85), braceR],
      [new THREE.Vector3(14.7, 3.85, -10.95), new THREE.Vector3(14.7, 6.3, -6.7), braceR],
    ];
    for (const [p0, p1, r] of tubes) {
      steelBatch.addSegmentTube(p0, p1, r, tubeSegs, true);
    }

    // Cleanly aligned weathered wet-gray scaffolding timber planks (#6e747a) at flush Y = 3.8
    // ZERO overlapping board corners & ZERO z-fighting! Main deck [10.53..14.67] butts cleanly
    // against Bridge deck [6.58..10.46] directly over the X = 10.50 steel transom with aligned Z pitch!
    const plankPitchZ = 0.465;
    const plankStartZ = -10.72;
    for (let i = 0; i < 9; i++) {
      const pz = plankStartZ + i * plankPitchZ;
      plankBatch.addBox(4.14, 0.075, 0.425, 12.6, deckY - 0.038, pz, 2.2);
    }
    for (let i = 0; i < 4; i++) {
      const pz = plankStartZ + i * plankPitchZ;
      plankBatch.addBox(3.88, 0.075, 0.425, 8.52, deckY - 0.038, pz, 2.2);
    }
    // Cleanly offset timber toe-boards along outer guardrails (clear of deck tops)
    plankBatch.addBox(0.05, 0.17, 4.18, 14.65, deckY + 0.088, -8.84, 1.4);
    plankBatch.addBox(2.22, 0.17, 0.05, 11.64, deckY + 0.088, -6.74, 1.4);
    plankBatch.addBox(3.86, 0.17, 0.05, 8.52, deckY + 0.088, -8.88, 1.4);

    // Upper platform & bridge colliders
    this.addCollider({
      id: 'scaffold-deck-main',
      x: 12.6,
      y: deckY - 0.08,
      z: -8.78,
      hx: 2.25,
      hy: 0.08,
      hz: 2.15,
      surface: 'wood',
    });
    this.addCollider({
      id: 'scaffold-deck-bridge',
      x: 8.5,
      y: deckY - 0.08,
      z: -9.85,
      hx: 2.15,
      hy: 0.08,
      hz: 1.1,
      surface: 'wood',
    });
    this.addCollider({
      id: 'scaffold-rail-east',
      x: 14.72,
      y: deckY + 0.55,
      z: -8.78,
      hx: 0.08,
      hy: 0.55,
      hz: 2.1,
      surface: 'metal',
    });
    this.addCollider({
      id: 'scaffold-rail-bridge',
      x: 8.5,
      y: deckY + 0.55,
      z: -8.84,
      hx: 2.0,
      hy: 0.55,
      hz: 0.08,
      surface: 'metal',
    });

    // --- Climbable Angled Galvanized Steel Stairway (X in [13.0, 14.7], ascending Z = -0.8 -> -6.75) ---
    const stairX = 13.85;
    const stairW = 1.65;
    const zStart = -0.8;
    const zEnd = -6.75;
    const stepCount = 15;

    for (const sx of [stairX - stairW * 0.5, stairX + stairW * 0.5]) {
      darkBatch.addSegmentTube(
        new THREE.Vector3(sx, 0.08, zStart),
        new THREE.Vector3(sx, deckY - 0.06, zEnd),
        0.058,
        tubeSegs,
        true,
      );
      steelBatch.addSegmentTube(
        new THREE.Vector3(sx, 1.05, zStart),
        new THREE.Vector3(sx, deckY + 1.02, zEnd),
        0.026,
        tubeSegs,
        true,
      );
      for (const t of [0.02, 0.35, 0.68, 0.98]) {
        const py = t * deckY;
        const pz = THREE.MathUtils.lerp(zStart, zEnd, t);
        steelBatch.addCylinder(0.022, 0.022, 1.02, tubeSegs, sx, py + 0.51, pz);
      }
    }

    const treadDepth = Math.abs(zEnd - zStart) / stepCount + 0.08;
    for (let s = 1; s <= stepCount; s++) {
      const t = s / stepCount;
      const yTop = t * deckY;
      const pz = THREE.MathUtils.lerp(zStart, zEnd, (s - 0.5) / stepCount);
      plankBatch.addBox(stairW - 0.1, 0.055, treadDepth, stairX, yTop - 0.028, pz, 1.4);
      this.addCollider({
        id: `scaffold-stair-${s}`,
        x: stairX,
        y: yTop * 0.5,
        z: pz,
        hx: stairW * 0.5,
        hy: yTop * 0.5,
        hz: treadDepth * 0.56,
        surface: 'metal',
        isRamp: true,
      });
    }

    this.queueContactAo(12.6, 0.015, -8.8, 5.0, 4.8, 0);
    this.queueContactAo(13.85, 0.015, -3.5, 2.3, 6.4, 0);

    // Note: steelBatch & darkBatch flush via global shared batches; flush planks here
    plankBatch.flush(
      this.materials.scaffoldPlank,
      { name: 'ScaffoldingWeatheredPlanks', surface: 'wood', castShadow: true, receiveShadow: true, raycast: true },
      this.ownedGeometries,
      this.raycastTargets,
      scaffGroup,
    );

    this.addRadarRect({ x: 12.6, z: -8.78, w: 4.4, d: 4.2, kind: 'cover' });
  }

  // =========================================================================
  // 4. Hero Landmark 3 — Multi-Part Armored Tactical JLTV / MRAP
  //    Position: (-9.5, 0, 2.0), rotY = 0.35
  //    Upgraded chamfered glacis, deep recessed radiator grille & recessed warm
  //    headlight housings, beveled turret shield, matte mud-dusted armor & AO!
  // =========================================================================
  private buildArmoredJLTV(): void {
    const jltv = new THREE.Group();
    jltv.name = 'ArmoredJLTV';
    jltv.position.set(-9.5, 0, 2.0);
    jltv.rotation.y = 0.35;
    this.group.add(jltv);

    const armorBatch = new GeometryBatcher();
    const darkMetalBatch = new GeometryBatcher();
    const rimMetalBatch = new GeometryBatcher();
    const mudSkirtBatch = new GeometryBatcher();
    const tireBatch = new GeometryBatcher();
    const glassBatch = new GeometryBatcher();
    const headlightBatch = new GeometryBatcher();
    const hazardBatch = new GeometryBatcher();

    // Refine ballistic glass speculars: crisp dark slate tint catching overcast sky reflections!
    this.materials.armoredGlass.color.set('#0c151d');
    this.materials.armoredGlass.roughness = 0.08;
    this.materials.armoredGlass.metalness = 0.22;
    this.materials.armoredGlass.clearcoat = 1.0;
    this.materials.armoredGlass.clearcoatRoughness = 0.06;
    this.materials.armoredGlass.envMapIntensity = 2.0;
    this.materials.armoredGlass.needsUpdate = true;

    const bevelSegs = this.mobileMode ? 1 : 2;
    const wheelSegs = this.mobileMode ? 12 : 18;
    const turretSegs = this.mobileMode ? 12 : 16;

    // Heavy V-Hull Armored Undercarriage, Skid-Plate, Wheel-Well Liners & Axles
    darkMetalBatch.addBox(1.88, 0.36, 4.78, 0, 0.66, 0, 2.0);
    darkMetalBatch.addBox(1.62, 0.14, 0.72, 0, 0.68, 2.52, 1.2, 0, -0.48); // Angled front armor skid-plate
    darkMetalBatch.addCylinder(0.09, 0.09, 2.24, 8, 0, 0.52, 1.62, 0, 0, Math.PI / 2);
    darkMetalBatch.addCylinder(0.09, 0.09, 2.24, 8, 0, 0.52, -1.62, 0, 0, Math.PI / 2);
    darkMetalBatch.addCylinder(0.18, 0.18, 0.32, 8, 0, 0.52, 1.62);
    darkMetalBatch.addCylinder(0.18, 0.18, 0.32, 8, 0, 0.52, -1.62);
    // Recessed dark wheel-well inner shrouds & armored running boards
    for (const side of [-1, 1]) {
      darkMetalBatch.addBox(0.38, 0.62, 1.32, side * 0.92, 0.94, 1.62, 1.0);
      darkMetalBatch.addBox(0.38, 0.62, 1.32, side * 0.92, 0.94, -1.62, 1.0);
      darkMetalBatch.addBox(0.28, 0.09, 2.15, side * 1.15, 0.56, -0.06, 1.2);
    }

    // Chamfered Sculpted Armored Hood & Glacis Plate
    const hoodShape = new THREE.Shape();
    hoodShape.moveTo(0.8, 0.82);
    hoodShape.lineTo(2.42, 0.82);
    hoodShape.lineTo(2.56, 1.04);
    hoodShape.lineTo(2.45, 1.33);
    hoodShape.lineTo(2.08, 1.49);
    hoodShape.lineTo(0.8, 1.59);
    hoodShape.closePath();
    const hoodGeo = new THREE.ExtrudeGeometry(hoodShape, {
      depth: 1.68,
      bevelEnabled: true,
      bevelThickness: 0.075,
      bevelSize: 0.06,
      bevelSegments: bevelSegs,
    });
    hoodGeo.translate(0, 0, -0.84);
    hoodGeo.rotateY(-Math.PI / 2);
    armorBatch.addGeo(hoodGeo);
    hoodGeo.dispose();

    // Angled side hood armored cheek skirts + side engine-bay gill louvers & hood latches
    for (const side of [-1, 1]) {
      armorBatch.addBox(0.18, 0.44, 1.56, side * 0.96, 1.16, 1.66, 1.5, 0, 0, side * 0.16);
      // Side engine cooling louvers
      for (let g = 0; g < 4; g++) {
        darkMetalBatch.addBox(0.05, 0.16, 0.06, side * 0.96, 1.36, 1.22 + g * 0.18, 0.8);
      }
      // Armored hood hold-down latches & top grab handles
      darkMetalBatch.addBox(0.06, 0.12, 0.06, side * 0.94, 1.32, 2.18, 0.8);
      darkMetalBatch.addBox(0.04, 0.04, 0.28, side * 0.72, 1.56, 1.88, 0.8);
    }

    // Deep Recessed Dark Radiator Grille Cavity + Inset Horizontal Armored Louvers
    darkMetalBatch.addBox(1.22, 0.4, 0.16, 0, 1.14, 2.48, 1.0);
    armorBatch.addBox(1.3, 0.075, 0.12, 0, 1.37, 2.54, 1.0);
    armorBatch.addBox(1.3, 0.075, 0.12, 0, 0.92, 2.54, 1.0);
    armorBatch.addBox(0.085, 0.5, 0.12, -0.63, 1.14, 2.54, 1.0);
    armorBatch.addBox(0.085, 0.5, 0.12, 0.63, 1.14, 2.54, 1.0);
    for (let l = 0; l < 6; l++) {
      darkMetalBatch.addBox(1.12, 0.026, 0.12, 0, 0.98 + l * 0.064, 2.53, 1.0, 0, 0.18);
    }
    // Raised top armored hood cooling louvers (sloped heat extraction slats)
    darkMetalBatch.addBox(1.18, 0.045, 0.98, 0, 1.54, 1.58, 1.0, 0, 0.08);
    for (let l = 0; l < 6; l++) {
      armorBatch.addBox(1.1, 0.032, 0.095, 0, 1.59 - l * 0.013, 1.18 + l * 0.16, 1.0, 0, 0.34);
    }

    // Sculpted 3-Segment Angled Wheel-Arch Fender Flares (front & rear, left & right!)
    for (const side of [-1, 1]) {
      for (const wz of [1.62, -1.62]) {
        // Horizontal crown arch
        armorBatch.addBox(0.36, 0.11, 0.78, side * 1.1, 1.24, wz, 1.4);
        // Angled front wheel-arch slope
        armorBatch.addBox(0.35, 0.11, 0.52, side * 1.1, 1.07, wz + 0.56, 1.4, 0, 0.62);
        // Angled rear wheel-arch slope
        armorBatch.addBox(0.35, 0.11, 0.52, side * 1.1, 1.07, wz - 0.56, 1.4, 0, -0.62);
        // Outer reinforcement lip along fender edge
        darkMetalBatch.addBox(0.06, 0.09, 0.76, side * 1.27, 1.22, wz, 1.0);
      }
      // Heavy rubber mud-flaps behind tires
      darkMetalBatch.addBox(0.28, 0.42, 0.06, side * 1.12, 0.68, 2.28, 1.0);
      darkMetalBatch.addBox(0.28, 0.42, 0.06, side * 1.12, 0.68, -2.28, 1.0);
    }

    // Heavy Bull-Bar Bumper, Winch Fairlead, Wrap-Around Tubular Steel Brush Guard & Tow Shackles
    darkMetalBatch.addBox(2.44, 0.27, 0.3, 0, 0.84, 2.66, 1.2);
    darkMetalBatch.addBox(0.6, 0.22, 0.26, 0, 0.88, 2.79, 1.0);
    // Recovery tow D-shackle mounts on bumper front
    for (const tx of [-0.58, 0.58]) {
      darkMetalBatch.addBox(0.11, 0.15, 0.16, tx, 0.84, 2.86, 0.8);
    }
    // Wrap-around tubular steel brush guard protecting grille AND headlight pods!
    const bgSeg = this.mobileMode ? 5 : 7;
    darkMetalBatch.addSegmentTube(new THREE.Vector3(-1.08, 1.42, 2.66), new THREE.Vector3(1.08, 1.42, 2.66), 0.032, bgSeg);
    darkMetalBatch.addSegmentTube(new THREE.Vector3(-1.12, 1.16, 2.72), new THREE.Vector3(1.12, 1.16, 2.72), 0.032, bgSeg);
    darkMetalBatch.addSegmentTube(new THREE.Vector3(-1.08, 1.42, 2.66), new THREE.Vector3(-1.16, 1.38, 2.38), 0.028, bgSeg);
    darkMetalBatch.addSegmentTube(new THREE.Vector3(1.08, 1.42, 2.66), new THREE.Vector3(1.16, 1.38, 2.38), 0.028, bgSeg);
    darkMetalBatch.addSegmentTube(new THREE.Vector3(-1.12, 1.16, 2.72), new THREE.Vector3(-1.18, 1.12, 2.38), 0.028, bgSeg);
    darkMetalBatch.addSegmentTube(new THREE.Vector3(1.12, 1.16, 2.72), new THREE.Vector3(1.18, 1.12, 2.38), 0.028, bgSeg);
    for (const bx of [-1.08, -0.58, 0.58, 1.08]) {
      darkMetalBatch.addSegmentTube(new THREE.Vector3(bx, 0.86, 2.72), new THREE.Vector3(bx * 0.98, 1.42, 2.66), 0.03, bgSeg);
    }
    darkMetalBatch.addBox(2.38, 0.25, 0.26, 0, 0.84, -2.54, 1.2);

    // Sculpted Armored Crew Cab (ExtrudeGeometry chamfered profile)
    const cabShape = new THREE.Shape();
    cabShape.moveTo(-2.35, 0.82);
    cabShape.lineTo(0.95, 0.82);
    cabShape.lineTo(0.95, 1.54);
    cabShape.lineTo(0.54, 2.2);
    cabShape.lineTo(-1.35, 2.24);
    cabShape.lineTo(-2.35, 1.66);
    cabShape.closePath();
    const cabGeo = new THREE.ExtrudeGeometry(cabShape, {
      depth: 2.02,
      bevelEnabled: true,
      bevelThickness: 0.065,
      bevelSize: 0.055,
      bevelSegments: bevelSegs,
    });
    cabGeo.translate(0, 0, -1.01);
    cabGeo.rotateY(-Math.PI / 2);
    armorBatch.addGeo(cabGeo);
    cabGeo.dispose();

    // Recessed Dark-Tinted Specular Armored Windshields (deep recessed bezel + heavy center armor mullion)
    const wsAngle = -0.58;
    darkMetalBatch.addBox(1.94, 0.6, 0.14, 0, 1.87, 0.74, 1.2, 0, wsAngle);
    armorBatch.addBox(0.14, 0.62, 0.18, 0, 1.87, 0.77, 1.2, 0, wsAngle);
    armorBatch.addBox(1.98, 0.09, 0.18, 0, 2.14, 0.6, 1.2, 0, wsAngle);
    armorBatch.addBox(1.98, 0.08, 0.18, 0, 1.6, 0.92, 1.2, 0, wsAngle);
    glassBatch.addBox(0.77, 0.44, 0.035, -0.47, 1.87, 0.8, 1.0, 0, wsAngle);
    glassBatch.addBox(0.77, 0.44, 0.035, 0.47, 1.87, 0.8, 1.0, 0, wsAngle);

    // Side Armored Doors, Beveled Armor Door Seams, Appliqué Plates, Recessed Ballistic Windows & Mirrors
    for (const side of [-1, 1]) {
      const sx = side * 1.07;
      // Recessed dark beveled door-seam channels (A-pillar, B-pillar, C-pillar, sill & upper drip rail)
      darkMetalBatch.addBox(0.04, 1.18, 0.028, sx + side * 0.015, 1.46, 0.5, 1.0);
      darkMetalBatch.addBox(0.04, 1.26, 0.032, sx + side * 0.015, 1.48, -0.38, 1.0);
      darkMetalBatch.addBox(0.04, 1.16, 0.028, sx + side * 0.015, 1.45, -1.24, 1.0);
      darkMetalBatch.addBox(0.04, 0.03, 1.76, sx + side * 0.015, 0.89, -0.37, 1.0);
      darkMetalBatch.addBox(0.04, 0.032, 1.76, sx + side * 0.015, 2.09, -0.37, 1.0);
      // Stepped beveled lower door armor appliqué panels
      armorBatch.addBox(0.045, 0.56, 0.78, sx + side * 0.012, 1.24, 0.06, 1.2);
      armorBatch.addBox(0.045, 0.56, 0.76, sx + side * 0.012, 1.24, -0.81, 1.2);
      // Dusty mud-splattered lower armored rocker skirt & wheel-arch splash lip
      mudSkirtBatch.addBox(0.14, 0.22, 2.18, sx + side * 0.04, 0.74, -0.06, 1.4);
      mudSkirtBatch.addBox(0.32, 0.16, 0.08, side * 1.12, 0.54, 2.29, 1.0);
      mudSkirtBatch.addBox(0.32, 0.16, 0.08, side * 1.12, 0.54, -2.29, 1.0);
      // Recessed ballistic door windows + armored surrounds
      darkMetalBatch.addBox(0.11, 0.46, 0.76, sx, 1.84, 0.05, 1.0);
      darkMetalBatch.addBox(0.11, 0.46, 0.74, sx, 1.84, -0.82, 1.0);
      glassBatch.addBox(0.03, 0.36, 0.64, sx + side * 0.045, 1.84, 0.05, 1.0);
      glassBatch.addBox(0.03, 0.36, 0.62, sx + side * 0.045, 1.84, -0.82, 1.0);
      // Heavy external ballistic armor door hinges & recessed handles
      for (const hz of [0.46, -0.4]) {
        darkMetalBatch.addBox(0.1, 0.14, 0.07, sx + side * 0.035, 1.48, hz, 1.0);
        darkMetalBatch.addBox(0.1, 0.14, 0.07, sx + side * 0.035, 1.06, hz, 1.0);
      }
      darkMetalBatch.addBox(0.09, 0.055, 0.19, sx + side * 0.035, 1.4, -0.22, 1.0);
      darkMetalBatch.addBox(0.09, 0.055, 0.19, sx + side * 0.035, 1.4, -1.08, 1.0);
      // Dual-arm tactical wing mirrors
      darkMetalBatch.addBox(0.28, 0.032, 0.032, sx + side * 0.14, 1.66, 0.56, 1.0);
      darkMetalBatch.addBox(0.28, 0.032, 0.032, sx + side * 0.14, 1.9, 0.56, 1.0);
      darkMetalBatch.addBox(0.08, 0.3, 0.16, sx + side * 0.28, 1.78, 0.56, 1.0);
    }
    // Dusty mud front lower valence strip beneath front bumper
    mudSkirtBatch.addBox(2.26, 0.14, 0.24, 0, 0.66, 2.58, 1.4);

    // Air-intake Snorkel Pipe, Roof Stowage Rack & Rear Whip Antenna
    darkMetalBatch.addCylinder(0.065, 0.065, 1.12, 8, -1.1, 1.66, 0.85);
    darkMetalBatch.addBox(0.18, 0.18, 0.24, -1.1, 2.24, 0.82, 1.0);
    darkMetalBatch.addCylinder(0.012, 0.024, 2.5, 5, 0.82, 3.15, -2.15, -0.08, 0, -0.04);

    // Rear Mounted Spare Tire Carrier & Dual Fuel Jerrycans
    tireBatch.addCylinder(0.47, 0.47, 0.3, wheelSegs, 0.0, 1.4, -2.54, Math.PI / 2);
    darkMetalBatch.addCylinder(0.24, 0.24, 0.34, 10, 0.0, 1.4, -2.54, Math.PI / 2);
    darkMetalBatch.addBox(0.62, 0.12, 0.24, 0.0, 1.04, -2.44, 1.0);
    armorBatch.addBox(0.18, 0.44, 0.34, -0.78, 1.32, -2.48, 1.0);
    armorBatch.addBox(0.18, 0.44, 0.34, 0.78, 1.32, -2.48, 1.0);

    // Detailed OGPK 5-Panel Roof Gunner Turret Shield + Vision Ports + M2HB .50-cal HMG!
    darkMetalBatch.addCylinder(0.6, 0.66, 0.17, turretSegs, 0, 2.33, -0.35);
    // Front split armor gun-shield with embrasure cutout + ballistic viewport strips
    armorBatch.addBox(0.36, 0.68, 0.08, -0.34, 2.68, 0.15, 1.2);
    armorBatch.addBox(0.36, 0.68, 0.08, 0.34, 2.68, 0.15, 1.2);
    armorBatch.addBox(1.04, 0.24, 0.08, 0, 2.45, 0.15, 1.2);
    glassBatch.addBox(0.22, 0.16, 0.04, -0.34, 2.8, 0.19, 1.0);
    glassBatch.addBox(0.22, 0.16, 0.04, 0.34, 2.8, 0.19, 1.0);
    // Beveled angled overhead turret brow visor + side & rear ballistic shield wings
    armorBatch.addBox(1.06, 0.15, 0.28, 0, 3.01, 0.05, 1.2, 0, -0.36);
    armorBatch.addBox(0.62, 0.66, 0.08, -0.66, 2.67, -0.1, 1.2, 0.76);
    armorBatch.addBox(0.62, 0.66, 0.08, 0.66, 2.67, -0.1, 1.2, -0.76);
    armorBatch.addBox(0.56, 0.62, 0.08, -0.62, 2.65, -0.62, 1.2, 2.35);
    armorBatch.addBox(0.56, 0.62, 0.08, 0.62, 2.65, -0.62, 1.2, -2.35);
    // Pintle cradle + M2HB .50-cal Heavy Machine Gun + ammo box
    darkMetalBatch.addCylinder(0.042, 0.052, 0.36, 7, 0, 2.58, -0.02);
    darkMetalBatch.addBox(0.14, 0.16, 0.56, 0, 2.8, 0.02, 1.0); // Receiver block
    darkMetalBatch.addCylinder(0.042, 0.044, 0.38, 7, 0, 2.81, 0.48, Math.PI / 2); // Perforated barrel jacket
    darkMetalBatch.addCylinder(0.022, 0.026, 0.72, 7, 0, 2.81, 0.94, Math.PI / 2); // Heavy .50-cal barrel
    darkMetalBatch.addBox(0.16, 0.14, 0.04, 0, 2.78, -0.28, 1.0); // Rear spade grips
    armorBatch.addBox(0.24, 0.22, 0.32, -0.24, 2.72, -0.04, 1.0); // .50-cal ammo can

    // 4 Massive Off-Road Tires with Chunky Tread Lugs, Metallic Beadlock Rims & Lug Bolts
    const wheelCoords: Array<[number, number]> = [
      [-1.12, 1.62],
      [1.12, 1.62],
      [-1.12, -1.62],
      [1.12, -1.62],
    ];
    const treadCount = this.mobileMode ? 8 : 12;
    for (const [wx, wz] of wheelCoords) {
      const sideSign = Math.sign(wx);
      tireBatch.addCylinder(0.515, 0.515, 0.38, wheelSegs, wx, 0.52, wz, 0, 0, Math.PI / 2);
      tireBatch.addCylinder(0.465, 0.515, 0.06, wheelSegs, wx + sideSign * 0.19, 0.52, wz, 0, 0, Math.PI / 2);
      // Chunky radial mud-terrain off-road tread lugs around tire circumference
      for (let t = 0; t < treadCount; t++) {
        const ta = (t / treadCount) * Math.PI * 2;
        tireBatch.addBox(
          0.37,
          0.034,
          0.075,
          wx,
          0.52 + Math.sin(ta) * 0.515,
          wz + Math.cos(ta) * 0.515,
          1.0,
          0,
          -ta,
          0,
        );
      }
      // Recessed dark steel rim dish + brushed galvanized outer beadlock ring + central portal hub
      darkMetalBatch.addCylinder(0.285, 0.285, 0.4, 10, wx, 0.52, wz, 0, 0, Math.PI / 2);
      rimMetalBatch.addCylinder(0.255, 0.255, 0.045, 10, wx + sideSign * 0.195, 0.52, wz, 0, 0, Math.PI / 2);
      darkMetalBatch.addCylinder(0.115, 0.135, 0.44, 8, wx, 0.52, wz, 0, 0, Math.PI / 2);
      if (!this.mobileMode) {
        for (let b = 0; b < 6; b++) {
          const ba = (b / 6) * Math.PI * 2;
          rimMetalBatch.addCylinder(
            0.02,
            0.02,
            0.04,
            5,
            wx + sideSign * 0.22,
            0.52 + Math.sin(ba) * 0.21,
            wz + Math.cos(ba) * 0.21,
            0,
            0,
            Math.PI / 2,
          );
        }
      }
    }

    // Inset Recessed Warm Headlight Housings
    for (const hx of [-0.79, 0.79]) {
      darkMetalBatch.addBox(0.28, 0.04, 0.14, hx, 1.24, 2.54, 1.0);
      darkMetalBatch.addBox(0.28, 0.04, 0.14, hx, 1.1, 2.54, 1.0);
      darkMetalBatch.addBox(0.04, 0.18, 0.14, hx - 0.12, 1.17, 2.54, 1.0);
      darkMetalBatch.addBox(0.04, 0.18, 0.14, hx + 0.12, 1.17, 2.54, 1.0);
      headlightBatch.addBox(0.18, 0.095, 0.03, hx, 1.17, 2.5, 1.0);
    }

    // 4 Corner recessed amber hazard lights
    hazardBatch.addBox(0.12, 0.085, 0.06, -1.04, 1.16, 2.48, 1.0);
    hazardBatch.addBox(0.12, 0.085, 0.06, 1.04, 1.16, 2.48, 1.0);
    hazardBatch.addBox(0.14, 0.095, 0.06, -0.96, 1.1, -2.42, 1.0);
    hazardBatch.addBox(0.14, 0.095, 0.06, 0.96, 1.1, -2.42, 1.0);
    this.hazardEmissiveMat = this.materials.hazardAmberEmissive;

    // Gentle short-range warm headlight spill
    if (!this.mobileMode) {
      const jltvHeadlightSpill = new THREE.PointLight('#f2d7a4', 2.0, 5.5, 2.0);
      jltvHeadlightSpill.position.set(0, 1.15, 3.1);
      jltv.add(jltvHeadlightSpill);
    }

    // Undercarriage & 4-wheel Contact-AO shadow decals
    this.queueContactAo(-9.5, 0.015, 2.0, 3.25, 6.0, 0.35);
    const cosR = Math.cos(0.35);
    const sinR = Math.sin(0.35);
    for (const [wx, wz] of wheelCoords) {
      const worldX = -9.5 + wx * cosR + wz * sinR;
      const worldZ = 2.0 - wx * sinR + wz * cosR;
      this.queueContactAo(worldX, 0.017, worldZ, 0.92, 1.35, 0.35);
    }

    // Merge JLTV dark steel trim, metallic beadlock rims & dusty mud skirts into global shared batches (0 extra draw calls!)
    const jltvWorldMat = new THREE.Matrix4().makeRotationY(0.35).setPosition(-9.5, 0, 2.0);
    darkMetalBatch.mergeInto(this.sharedMetalDarkBatch, jltvWorldMat);
    rimMetalBatch.mergeInto(this.sharedMetalScaffoldBatch, jltvWorldMat);
    mudSkirtBatch.mergeInto(this.sharedConcreteDarkBatch, jltvWorldMat);

    armorBatch.flush(
      this.materials.vehicleArmor,
      { name: 'JltvArmorHull', surface: 'armor', castShadow: true, receiveShadow: true, raycast: true },
      this.ownedGeometries,
      this.raycastTargets,
      jltv,
    );
    tireBatch.flush(
      this.materials.vehicleTire,
      { name: 'JltvTires', surface: 'armor', castShadow: !this.mobileMode, receiveShadow: true, raycast: true },
      this.ownedGeometries,
      this.raycastTargets,
      jltv,
    );
    glassBatch.flush(
      this.materials.armoredGlass,
      { name: 'JltvBallisticGlass', surface: 'glass', castShadow: false, receiveShadow: false, raycast: true },
      this.ownedGeometries,
      this.raycastTargets,
      jltv,
    );
    headlightBatch.flush(
      this.materials.headlightEmissive,
      { name: 'JltvHeadlights', surface: 'glass', castShadow: false, receiveShadow: false, raycast: false },
      this.ownedGeometries,
      this.raycastTargets,
      jltv,
    );
    hazardBatch.flush(
      this.materials.hazardAmberEmissive,
      { name: 'JltvHazardBlinkers', surface: 'glass', castShadow: false, receiveShadow: false, raycast: false },
      this.ownedGeometries,
      this.raycastTargets,
      jltv,
    );

    this.addCollider({
      id: 'hero-jltv',
      x: -9.5,
      y: 1.15,
      z: 2.0,
      hx: 1.28,
      hy: 1.15,
      hz: 2.6,
      rotY: 0.35,
      surface: 'armor',
    });
    this.addRadarRect({ x: -9.5, z: 2.0, w: 2.55, d: 5.2, rotY: 0.35, kind: 'vehicle' });
  }

  // =========================================================================
  // 5. Hero Landmark 4 — Corrugated Military Shipping Containers
  // =========================================================================
  private buildShippingContainers(): void {
    const contGroup = new THREE.Group();
    contGroup.name = 'MilitaryShippingContainers';
    this.group.add(contGroup);

    const oliveBatch = new GeometryBatcher();
    const rustBatch = new GeometryBatcher();
    const frameBatch = this.sharedMetalDarkBatch;

    const addContainerUnit = (
      targetBatch: GeometryBatcher,
      cx: number,
      baseY: number,
      cz: number,
      w: number,
      h: number,
      len: number,
      rotY: number,
      openBothEnds: boolean,
    ): void => {
      const m = new THREE.Matrix4().makeRotationY(rotY).setPosition(cx, baseY, cz);
      const wallT = 0.14;
      const pushBox = (
        batch: GeometryBatcher,
        bw: number,
        bh: number,
        bd: number,
        lx: number,
        ly: number,
        lz: number,
        localRotY = 0,
      ): void => {
        const g = createWorldUvBox(bw, bh, bd, 2.4);
        const lm = new THREE.Matrix4().makeRotationY(localRotY).setPosition(lx, ly, lz);
        lm.premultiply(m);
        batch.addGeo(g, lm);
        g.dispose();
      };

      pushBox(targetBatch, wallT, h - 0.18, len - 0.24, -w * 0.5 + wallT * 0.5, h * 0.5, 0);
      pushBox(targetBatch, wallT, h - 0.18, len - 0.24, w * 0.5 - wallT * 0.5, h * 0.5, 0);
      pushBox(targetBatch, w - 0.12, 0.14, len - 0.12, 0, h - 0.07, 0);
      pushBox(frameBatch, w - 0.12, 0.12, len - 0.12, 0, 0.06, 0);

      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          pushBox(frameBatch, 0.18, h, 0.18, sx * (w * 0.5 - 0.09), h * 0.5, sz * (len * 0.5 - 0.09));
          pushBox(frameBatch, 0.23, 0.23, 0.23, sx * (w * 0.5 - 0.09), h - 0.11, sz * (len * 0.5 - 0.09));
          pushBox(frameBatch, 0.23, 0.23, 0.23, sx * (w * 0.5 - 0.09), 0.11, sz * (len * 0.5 - 0.09));
        }
        pushBox(frameBatch, 0.16, 0.16, len, sx * (w * 0.5 - 0.08), h - 0.08, 0);
        pushBox(frameBatch, 0.16, 0.16, len, sx * (w * 0.5 - 0.08), 0.08, 0);
      }
      for (const sz of [-1, 1]) {
        pushBox(frameBatch, w, 0.18, 0.18, 0, h - 0.09, sz * (len * 0.5 - 0.09));
        pushBox(frameBatch, w, 0.14, 0.18, 0, 0.07, sz * (len * 0.5 - 0.09));
      }

      if (openBothEnds) {
        const doorW = w * 0.46;
        for (const endZ of [-1, 1]) {
          for (const sideX of [-1, 1]) {
            const hingeX = sideX * (w * 0.5 - 0.06);
            const hingeZ = endZ * (len * 0.5);
            const swingAngle = sideX * endZ * 2.18;
            const dx = -sideX * doorW * 0.5;
            const rotX = dx * Math.cos(swingAngle);
            const rotZ = -dx * Math.sin(swingAngle);
            pushBox(
              targetBatch,
              doorW,
              h - 0.34,
              0.09,
              hingeX + rotX,
              h * 0.5,
              hingeZ + rotZ,
              swingAngle,
            );
            pushBox(
              frameBatch,
              0.04,
              h - 0.44,
              0.14,
              hingeX + rotX * 1.15,
              h * 0.5,
              hingeZ + rotZ * 1.15,
              swingAngle,
            );
          }
        }
      } else {
        pushBox(targetBatch, w - 0.24, h - 0.24, wallT, 0, h * 0.5, -len * 0.5 + 0.08);
        pushBox(targetBatch, w - 0.24, h - 0.24, wallT, 0, h * 0.5, len * 0.5 - 0.08);
        for (const barX of [-0.62, -0.22, 0.22, 0.62]) {
          pushBox(frameBatch, 0.045, h - 0.36, 0.06, barX, h * 0.5, len * 0.5 + 0.02);
        }
      }
    };

    // 1. West Walk-Through Tunnel Container (-18.5, 0, -5.5)
    addContainerUnit(oliveBatch, -18.5, 0, -5.5, 2.7, 2.7, 7.2, 0, true);
    this.queueContactAo(-18.5, 0.016, -5.5, 3.6, 8.2, 0);
    this.addCollider({ id: 'cont-west-left-wall', x: -19.77, y: 1.35, z: -5.5, hx: 0.12, hy: 1.35, hz: 3.6, surface: 'metal' });
    this.addCollider({ id: 'cont-west-right-wall', x: -17.23, y: 1.35, z: -5.5, hx: 0.12, hy: 1.35, hz: 3.6, surface: 'metal' });
    this.addCollider({ id: 'cont-west-roof', x: -18.5, y: 2.63, z: -5.5, hx: 1.35, hy: 0.1, hz: 3.6, surface: 'metal' });
    this.addCollider({ id: 'cont-west-floor', x: -18.5, y: 0.06, z: -5.5, hx: 1.25, hy: 0.06, hz: 3.6, surface: 'metal', isRamp: true });
    this.addRadarRect({ x: -18.5, z: -5.5, w: 2.7, d: 7.2, kind: 'container' });

    // 2. Stacked Upper West Overlook Container
    addContainerUnit(rustBatch, -19.2, 2.7, -6.2, 2.6, 2.65, 6.8, 0.08, false);
    this.addCollider({ id: 'cont-west-upper', x: -19.2, y: 4.02, z: -6.2, hx: 1.3, hy: 1.32, hz: 3.4, rotY: 0.08, surface: 'metal' });

    // 3. East Courtyard Angled Container
    addContainerUnit(oliveBatch, 14.5, 0, 4.5, 2.55, 2.7, 6.6, -0.35, false);
    this.queueContactAo(14.5, 0.015, 4.5, 3.4, 7.6, -0.35);
    this.addCollider({ id: 'cont-east-main', x: 14.5, y: 1.35, z: 4.5, hx: 1.28, hy: 1.35, hz: 3.3, rotY: -0.35, surface: 'metal' });
    this.addRadarRect({ x: 14.5, z: 4.5, w: 2.55, d: 6.6, rotY: -0.35, kind: 'container' });

    oliveBatch.flush(
      this.materials.containerOlive,
      { name: 'ContainersOliveCorrugated', surface: 'metal', castShadow: true, receiveShadow: true, raycast: true },
      this.ownedGeometries,
      this.raycastTargets,
      contGroup,
    );
    rustBatch.flush(
      this.materials.containerRust,
      { name: 'ContainersRustCorrugated', surface: 'metal', castShadow: true, receiveShadow: true, raycast: true },
      this.ownedGeometries,
      this.raycastTargets,
      contGroup,
    );
  }

  // =========================================================================
  // 6. Tactical Cover & Fortifications
  //    - 14 Beveled Highway Jersey Barriers (clear central porch approach!)
  //    - Tightly Overlapping Staggered Brick-Bond Burlap Sandbags (ZERO vertical gaps!)
  //    - 2 Translucent Sage-Green Porch Netting Spans with Faded White "BRUK" Tag
  //    - Bare Galvanized Chain-Link Flank Fences
  //    - Fine-Gauge Helical Concertina Razor Wire Coils
  // =========================================================================
  private buildTacticalFortifications(): void {
    const coverGroup = new THREE.Group();
    coverGroup.name = 'TacticalCoverAndFences';
    this.group.add(coverGroup);

    // --- 14 Trapezoidal Highway Jersey Barriers ---
    const barrierProfile = new THREE.Shape();
    barrierProfile.moveTo(-0.34, 0.0);
    barrierProfile.lineTo(0.34, 0.0);
    barrierProfile.lineTo(0.34, 0.14);
    barrierProfile.lineTo(0.22, 0.34);
    barrierProfile.lineTo(0.14, 1.04);
    barrierProfile.lineTo(0.1, 1.1);
    barrierProfile.lineTo(-0.1, 1.1);
    barrierProfile.lineTo(-0.14, 1.04);
    barrierProfile.lineTo(-0.22, 0.34);
    barrierProfile.lineTo(-0.34, 0.14);
    barrierProfile.closePath();

    const barrierLen = 2.65;
    const jerseyTemplate = new THREE.ExtrudeGeometry(barrierProfile, {
      depth: barrierLen,
      bevelEnabled: true,
      bevelThickness: 0.03,
      bevelSize: 0.025,
      bevelSegments: this.mobileMode ? 1 : 2,
    });
    jerseyTemplate.translate(0, 0, -barrierLen * 0.5);
    jerseyTemplate.rotateY(Math.PI / 2);
    const jUv = jerseyTemplate.attributes.uv;
    for (let i = 0; i < jUv.count; i++) {
      jUv.setXY(i, jUv.getX(i) / 1.8, jUv.getY(i) / 1.8);
    }

    // Widen nearest courtyard/approach barriers cleanly outward so the iconic central porch steps,
    // white railings, and left "BRUK" weathered green porch tarp showcase unobstructed in bodycam-comparison!
    const jerseyPlacements: Array<[string, number, number, number]> = [
      ['jb-spawn', 0.0, 14.2, 0.0],
      ['jb-south-w', -7.6, 17.0, 0.14],
      ['jb-south-e', 7.8, 16.5, -0.14],
      ['jb-mid-w', -4.2, 9.6, 0.24],
      ['jb-mid-e', 5.0, 8.9, -0.26],
      ['jb-lz-w', -5.3, 1.6, -0.18],
      ['jb-lz-e', 5.75, 2.2, 0.28],
      ['jb-center-n', -6.8, -2.9, 0.28],
      ['jb-approach-w', -10.4, -5.8, 0.22],
      ['jb-approach-e', 8.3, -3.8, -0.26],
      ['jb-west-south', -15.2, 8.2, 0.45],
      ['jb-west-north', -21.0, -14.2, 0.16],
      ['jb-east-mid', 19.6, -2.4, -0.35],
      ['jb-east-south', 18.6, 11.4, 0.28],
    ];

    const barrierBatch = this.sharedConcreteBatch;
    for (const [id, bx, bz, rotY] of jerseyPlacements) {
      const mat = new THREE.Matrix4().makeRotationY(rotY).setPosition(bx, 0, bz);
      barrierBatch.addGeo(jerseyTemplate, mat);
      this.queueContactAo(bx, 0.015, bz, barrierLen + 0.65, 1.32, rotY);
      this.addCollider({
        id,
        x: bx,
        y: 0.56,
        z: bz,
        hx: barrierLen * 0.5 + 0.04,
        hy: 0.56,
        hz: 0.36,
        rotY,
        surface: 'concrete',
      });
      this.addRadarRect({ x: bx, z: bz, w: barrierLen, d: 0.72, rotY, kind: 'cover' });
    }
    jerseyTemplate.dispose();

    // --- Interlocking Brick-Bond Wide Flattened Burlap Sandbags (15% overlap, ZERO vertical gaps!) ---
    const bagGeo = this.trackGeo(this.buildOrganicSandbagGeometry());

    interface SandbagNestDef {
      id: string;
      cx: number;
      baseY: number;
      cz: number;
      radius: number;
      arcStart: number;
      arcEnd: number;
      courses: number;
    }

    const sandbagNests: SandbagNestDef[] = [
      { id: 'sb-spawn-e', cx: 4.3, baseY: 0, cz: 15.6, radius: 1.55, arcStart: -2.4, arcEnd: -0.7, courses: 6 },
      { id: 'sb-courtyard', cx: -1.6, baseY: 0, cz: 7.4, radius: 1.65, arcStart: -2.5, arcEnd: -0.65, courses: 6 },
      { id: 'sb-porch-e', cx: 8.8, baseY: 0, cz: -6.8, radius: 1.5, arcStart: 0.75, arcEnd: 2.35, courses: 6 },
      { id: 'sb-west-flank', cx: -14.8, baseY: 0, cz: -13.2, radius: 1.5, arcStart: 0.65, arcEnd: 2.4, courses: 6 },
      { id: 'sb-east-flank', cx: 17.8, baseY: 0, cz: -9.8, radius: 1.55, arcStart: 0.7, arcEnd: 2.45, courses: 6 },
      { id: 'sb-balcony-sniper', cx: -4.6, baseY: 3.8, cz: -13.15, radius: 1.15, arcStart: 0.95, arcEnd: 2.2, courses: 4 },
    ];

    const bagTransforms: THREE.Matrix4[] = [];
    const bagTints: THREE.Color[] = [];
    const bagDummy = new THREE.Object3D();
    // Richer dusty earth-tan & rain-dampened burlap color variation so walls feel hand-stacked in combat!
    const upperTintPalette = [
      new THREE.Color('#e2dac6'),
      new THREE.Color('#d2c8b2'),
      new THREE.Color('#c3b89e'),
      new THREE.Color('#d7cfb9'),
      new THREE.Color('#b8ad94'),
      new THREE.Color('#cabfa7'),
    ];
    const lowerDampTintPalette = [
      new THREE.Color('#b6ab93'),
      new THREE.Color('#a69b84'),
      new THREE.Color('#9c9079'),
      new THREE.Color('#bdb199'),
    ];

    // Tight 18% brick-bond overlap keeps ZERO gaps even with authentic hand-stacked combat jitter!
    const bagOverlapPitch = 0.54 * 0.82;
    const coursePitchY = 0.138;

    for (const nest of sandbagNests) {
      const arcSpan = Math.abs(nest.arcEnd - nest.arcStart);
      const arcLen = nest.radius * arcSpan;
      const baseBags = Math.max(4, Math.ceil(arcLen / bagOverlapPitch) + 1);
      const stepAng = arcSpan / Math.max(1, baseBags - 1);

      for (let c = 0; c < nest.courses; c++) {
        const y = nest.baseY + 0.072 + c * coursePitchY;
        const isOdd = c % 2 === 1;
        // Stagger odd courses by 0.5 bag pitch inside arc span for tight brick-bond overlap
        const count = isOdd ? Math.max(3, baseBags - 1) : baseBags;
        const startAng = isOdd ? nest.arcStart + stepAng * 0.5 : nest.arcStart;
        const endAng = isOdd ? nest.arcEnd - stepAng * 0.5 : nest.arcEnd;

        for (let b = 0; b < count; b++) {
          const t = count > 1 ? b / (count - 1) : 0.5;
          const jitterAng = (this.rng() - 0.5) * 0.032;
          const ang = THREE.MathUtils.lerp(startAng, endAng, t) + jitterAng;
          const r = nest.radius + (this.rng() - 0.5) * 0.052;
          const px = nest.cx + Math.cos(ang) * r;
          const pz = nest.cz + Math.sin(ang) * r;

          // Deterministic per-bag micro-variation: ±10% scale, natural gravity sag pitch/roll, ±0.09 rad yaw jitter!
          bagDummy.position.set(px, y + (this.rng() - 0.5) * 0.014, pz);
          bagDummy.rotation.set(
            (this.rng() - 0.5) * 0.13,
            -ang + Math.PI * 0.5 + (this.rng() - 0.5) * 0.18,
            (this.rng() - 0.5) * 0.11,
          );
          bagDummy.scale.set(
            0.91 + this.rng() * 0.19,
            0.9 + this.rng() * 0.2,
            0.91 + this.rng() * 0.19,
          );
          bagDummy.updateMatrix();
          bagTransforms.push(bagDummy.matrix.clone());
          const palette = c <= 1 && nest.baseY < 0.5 ? lowerDampTintPalette : upperTintPalette;
          bagTints.push(palette[Math.floor(this.rng() * palette.length)]);
        }
      }

      const hTotal = nest.courses * coursePitchY + 0.04;
      const midAng = (nest.arcStart + nest.arcEnd) * 0.5;
      const colX = nest.cx + Math.cos(midAng) * nest.radius;
      const colZ = nest.cz + Math.sin(midAng) * nest.radius;
      const chordW = Math.max(1.5, nest.radius * arcSpan * 0.84);
      const rotY = -midAng + Math.PI * 0.5;
      if (nest.baseY < 0.5) {
        this.queueContactAo(colX, 0.015, colZ, chordW + 0.9, 1.45, rotY);
      }
      this.addCollider({
        id: nest.id,
        x: colX,
        y: nest.baseY + hTotal * 0.5,
        z: colZ,
        hx: chordW * 0.5,
        hy: hTotal * 0.5,
        hz: 0.34,
        rotY,
        surface: 'gravel',
      });
      if (nest.baseY < 1.0) {
        this.addRadarRect({ x: colX, z: colZ, w: chordW, d: 0.68, rotY, kind: 'cover' });
      }
    }

    const sandbagInst = new THREE.InstancedMesh(bagGeo, this.materials.sandbag, bagTransforms.length);
    sandbagInst.name = 'InstancedSandbags';
    sandbagInst.castShadow = true;
    sandbagInst.receiveShadow = true;
    sandbagInst.userData.surface = 'gravel';
    for (let i = 0; i < bagTransforms.length; i++) {
      sandbagInst.setMatrixAt(i, bagTransforms[i]);
      sandbagInst.setColorAt(i, bagTints[i]);
    }
    sandbagInst.instanceMatrix.needsUpdate = true;
    if (sandbagInst.instanceColor) {
      sandbagInst.instanceColor.needsUpdate = true;
    }
    coverGroup.add(sandbagInst);
    this.raycastTargets.push(sandbagInst);

    // --- Fences: 2 Translucent Sage-Green Porch Netting Spans ("BRUK") + Bare Galvanized Chain-Link ---
    const fencePostBatch = this.sharedMetalScaffoldBatch;
    const fenceTarpBatch = new GeometryBatcher();
    const bareChainlinkBatch = new GeometryBatcher();

    const addFenceRun = (
      id: string,
      x0: number,
      z0: number,
      x1: number,
      z1: number,
      height: number,
      withCollider: boolean,
      kind: 'privacy-tarp' | 'bare-chainlink',
      panelHalf: 0 | 1 = 0,
    ): void => {
      const dx = x1 - x0;
      const dz = z1 - z0;
      const len = Math.hypot(dx, dz);
      const rotY = Math.atan2(-dz, dx);
      const cx = (x0 + x1) * 0.5;
      const cz = (z0 + z1) * 0.5;
      const postSegs = this.mobileMode ? 5 : 7;

      const postCount = Math.max(2, Math.round(len / 2.6));
      for (let i = 0; i <= postCount; i++) {
        const t = i / postCount;
        const px = THREE.MathUtils.lerp(x0, x1, t);
        const pz = THREE.MathUtils.lerp(z0, z1, t);
        fencePostBatch.addCylinder(0.028, 0.028, height + 0.14, postSegs, px, (height + 0.14) * 0.5, pz);
      }
      fencePostBatch.addSegmentTube(
        new THREE.Vector3(x0, height + 0.05, z0),
        new THREE.Vector3(x1, height + 0.05, z1),
        0.024,
        postSegs,
        true,
      );
      fencePostBatch.addSegmentTube(
        new THREE.Vector3(x0, 0.06, z0),
        new THREE.Vector3(x1, 0.06, z1),
        0.018,
        postSegs,
        true,
      );

      if (kind === 'privacy-tarp') {
        // Both spans sample clean dark weathered military green mesh (mirrored on left for zero repetition),
        // while bold crisp off-white "BRUK" graffiti renders cleanly via the dedicated overlay quad!
        const panel = new THREE.PlaneGeometry(len - 0.06, height - 0.04);
        const uv = panel.attributes.uv;
        const uMin = panelHalf === 0 ? 1.0 : 0.5;
        const uMax = panelHalf === 0 ? 0.5 : 1.0;
        for (let i = 0; i < uv.count; i++) {
          uv.setX(i, THREE.MathUtils.lerp(uMin, uMax, uv.getX(i)));
        }
        uv.needsUpdate = true;
        const m = new THREE.Matrix4().makeRotationY(rotY).setPosition(cx, height * 0.5 + 0.04, cz);
        fenceTarpBatch.addGeo(panel, m);
        panel.dispose();
      } else {
        const panel = new THREE.PlaneGeometry(len - 0.04, height - 0.04);
        const uv = panel.attributes.uv;
        for (let i = 0; i < uv.count; i++) {
          uv.setXY(i, uv.getX(i) * (len / 0.85), uv.getY(i) * (height / 0.85));
        }
        uv.needsUpdate = true;
        const m = new THREE.Matrix4().makeRotationY(rotY).setPosition(cx, height * 0.5 + 0.04, cz);
        bareChainlinkBatch.addGeo(panel, m);
        panel.dispose();
      }

      if (withCollider) {
        this.addCollider({
          id,
          x: cx,
          y: height * 0.5,
          z: cz,
          hx: len * 0.5,
          hy: height * 0.5,
          hz: 0.12,
          rotY,
          surface: 'metal',
        });
      }
    };

    // Muted weathered olive-green semi-translucent chain-link privacy netting (#3a4d3f, opacity 0.78)
    // matching bodycam_game.webp without crushing the olive tarp to dark charcoal!
    this.materials.fenceMesh.color.set('#d2dfd4');
    this.materials.fenceMesh.opacity = 0.78;
    this.materials.fenceMesh.roughness = 0.92;
    this.materials.fenceMesh.envMapIntensity = 0.42;
    this.materials.fenceMesh.needsUpdate = true;

    // 2 Prominent weathered olive-green porch netting spans matching bodycam_game.webp!
    addFenceRun('fence-porch-w', -9.15, -8.68, -2.22, -8.68, 1.24, false, 'privacy-tarp', 0);
    addFenceRun('fence-porch-e', 6.65, -8.68, 11.4, -8.68, 1.24, false, 'privacy-tarp', 1);

    // Flank tactical divider fences use clean bare galvanized diamond chain-link wire
    addFenceRun('fence-west-div', -14.2, 2.8, -14.2, 7.6, 2.15, true, 'bare-chainlink');
    addFenceRun('fence-east-div', 11.4, 11.2, 16.0, 13.0, 2.15, true, 'bare-chainlink');

    // Translucent mesh: castShadow=false so white wooden balusters subtly bleed behind weathered olive-green tarp!
    const tarpMesh = fenceTarpBatch.flush(
      this.materials.fenceMesh,
      { name: 'PrivacyTarpSpans', surface: 'metal', castShadow: false, receiveShadow: true, raycast: true },
      this.ownedGeometries,
      this.raycastTargets,
      coverGroup,
    );
    if (tarpMesh) {
      tarpMesh.renderOrder = 1;
    }

    // Faded weathered dusty pale-grey "BRUK" aerosol graffiti (~42% tarp height, NO underline,
    // left-of-center at mid-height so it matches bodycam_game.webp & sits cleanly below enemy head in ADS!)
    if (this.facadeDecalMaterial) {
      const brukBatch = new GeometryBatcher();
      brukBatch.addUvSubRectPlane(2.38, 0.60, -6.18, 0.56, -8.655, 0.585, 0.245, 0.992, 0.495, 0);
      const brukMesh = brukBatch.flush(
        this.facadeDecalMaterial,
        { name: 'PorchTarpBrukGraffiti', surface: 'metal', castShadow: false, receiveShadow: true, raycast: false },
        this.ownedGeometries,
        this.raycastTargets,
        coverGroup,
      );
      if (brukMesh) {
        brukMesh.renderOrder = 2;
      }
    }
    bareChainlinkBatch.flush(
      this.materials.chainlinkWire,
      { name: 'BareChainlinkFences', surface: 'metal', castShadow: false, receiveShadow: true, raycast: false },
      this.ownedGeometries,
      this.raycastTargets,
      coverGroup,
    );

    // --- Stacked Wooden Shipping Pallets (merged into sharedWoodDarkBatch) ---
    const palletBatch = this.sharedWoodDarkBatch;
    const addPalletStack = (px: number, pz: number, layers: number, rotY: number): void => {
      const m = new THREE.Matrix4().makeRotationY(rotY).setPosition(px, 0, pz);
      for (let l = 0; l < layers; l++) {
        const ly = l * 0.16;
        for (const sx of [-0.52, 0, 0.52]) {
          const g = createWorldUvBox(0.11, 0.11, 1.16, 1.2);
          g.applyMatrix4(new THREE.Matrix4().makeTranslation(sx, ly + 0.055, 0).premultiply(m));
          palletBatch.addGeo(g);
          g.dispose();
        }
        for (let sl = 0; sl < 6; sl++) {
          const sz = -0.5 + sl * 0.2;
          const g = createWorldUvBox(1.22, 0.036, 0.14, 1.2);
          g.applyMatrix4(new THREE.Matrix4().makeTranslation(0, ly + 0.13, sz).premultiply(m));
          palletBatch.addGeo(g);
          g.dispose();
        }
      }
      this.queueContactAo(px, 0.015, pz, 1.65, 1.6, rotY);
      this.addCollider({
        id: `pallet-${Math.round(px)}-${Math.round(pz)}`,
        x: px,
        y: layers * 0.08,
        z: pz,
        hx: 0.64,
        hy: layers * 0.08,
        hz: 0.62,
        rotY,
        surface: 'wood',
      });
    };
    addPalletStack(15.6, -1.6, 3, 0.18);
    addPalletStack(-16.0, 2.2, 4, -0.22);
    addPalletStack(11.6, 7.6, 2, 0.42);
    addPalletStack(-21.8, -9.8, 3, 0.1);

    // --- Tight Fine-Gauge Helical Concertina Razor Wire Coils + Angled Wall Brackets (1 InstancedMesh!) ---
    const wireSpanLen = 2.6;
    const wireGeo = this.trackGeo(this.buildHelicalRazorWireSegment(wireSpanLen));
    const wireMatrices: THREE.Matrix4[] = [];
    const wDummy = new THREE.Object3D();

    const pushHelicalLine = (x0: number, z0: number, x1: number, z1: number, y: number): void => {
      const dist = Math.hypot(x1 - x0, z1 - z0);
      const count = Math.max(1, Math.round(dist / wireSpanLen));
      const rotY = Math.atan2(-(z1 - z0), x1 - x0);
      const segScale = dist / (count * wireSpanLen);
      for (let i = 0; i < count; i++) {
        const t = (i + 0.5) / count;
        wDummy.position.set(THREE.MathUtils.lerp(x0, x1, t), y, THREE.MathUtils.lerp(z0, z1, t));
        wDummy.rotation.set(0, rotY, 0);
        wDummy.scale.set(segScale, 1, 1);
        wDummy.updateMatrix();
        wireMatrices.push(wDummy.matrix.clone());
      }
    };
    pushHelicalLine(-27.6, -31.82, 27.6, -31.82, 3.84);
    pushHelicalLine(-27.82, -31.4, -27.82, 25.4, 3.84);
    pushHelicalLine(27.82, -31.4, 27.82, 25.4, 3.84);

    const wireCoils = new THREE.InstancedMesh(wireGeo, this.materials.metalScaffold, wireMatrices.length);
    wireCoils.name = 'InstancedConcertinaWire';
    wireCoils.castShadow = false;
    wireCoils.receiveShadow = false;
    for (let i = 0; i < wireMatrices.length; i++) {
      wireCoils.setMatrixAt(i, wireMatrices[i]);
    }
    wireCoils.instanceMatrix.needsUpdate = true;
    coverGroup.add(wireCoils);
  }

  /**
   * Wide, flattened organic burlap pillow sandbag geometry:
   * width 0.54m, height 0.17m, depth 0.30m (mobile: 8x5 segments, desktop: 11x7).
   */
  private buildOrganicSandbagGeometry(): THREE.BufferGeometry {
    const segW = this.mobileMode ? 8 : 11;
    const segH = this.mobileMode ? 5 : 7;
    const geo = new THREE.SphereGeometry(1, segW, segH);
    const pos = geo.attributes.position;
    const uv = geo.attributes.uv;

    const halfLen = 0.27;     // width: 0.54m
    const halfHeight = 0.085; // height: 0.17m
    const halfDepth = 0.15;   // depth: 0.30m

    for (let i = 0; i < pos.count; i++) {
      const nx = pos.getX(i);
      const ny = pos.getY(i);
      const nz = pos.getZ(i);

      const ax = Math.abs(nx);
      // Fuller slumped shoulders, pinched corner ears & subtle central gravity sag so sacks read cloth-filled!
      const endPinch = 1.0 - 0.34 * Math.pow(ax, 2.6);
      const endFlareZ = 1.0 - 0.16 * ax * ax + 0.11 * Math.pow(ax, 4.0);
      const centerSag = ny > 0 ? -0.009 * (1.0 - ax * ax) * (1.0 - nz * nz * 0.5) : 0;
      const lump =
        0.008 * Math.sin(nx * 5.2 + nz * 3.1) +
        0.005 * Math.cos(nx * 9.4 - ny * 4.2) +
        centerSag;

      // Gently flattened top & bottom gravity-settled pillow faces
      const flatNy = Math.sign(ny) * Math.pow(Math.abs(ny), 0.78);
      let y = flatNy * halfHeight * endPinch;
      if (y < 0) {
        y *= 0.86;
      }
      y += lump;

      const x = nx * halfLen;
      const z = nz * halfDepth * endFlareZ + lump * 0.4;

      pos.setXYZ(i, x, y, z);
      uv.setXY(i, nx * 0.5 + 0.5, (nz * 0.5 + 0.5) * 0.7 + (ny * 0.5 + 0.5) * 0.3);
    }
    pos.needsUpdate = true;
    uv.needsUpdate = true;
    geo.computeVertexNormals();
    return geo;
  }

  /**
   * Builds a fine-gauge multi-turn helical concertina razor wire coil segment
   * (optimized tubular & radial segments for crisp silhouette & mobile triangle budget).
   */
  private buildHelicalRazorWireSegment(spanLen: number): THREE.BufferGeometry {
    const batch = new GeometryBatcher();
    const radSeg = this.mobileMode ? 3 : 4;
    const tubA = this.mobileMode ? 30 : 52;
    const tubB = this.mobileMode ? 22 : 40;

    const coilA = new HelicalWireCurve(spanLen, 0.21, 6.0, 0, false);
    const tubeA = new THREE.TubeGeometry(coilA, tubA, 0.0085, radSeg, false);
    batch.addGeo(tubeA);
    tubeA.dispose();

    const coilB = new HelicalWireCurve(spanLen, 0.195, 5.0, 1.8, true);
    const tubeB = new THREE.TubeGeometry(coilB, tubB, 0.0075, radSeg, false);
    batch.addGeo(tubeB);
    tubeB.dispose();

    // Twin horizontal tension strand wires (open-ended for zero wasted cap triangles)
    batch.addSegmentTube(
      new THREE.Vector3(-spanLen * 0.5, 0.17, 0.09),
      new THREE.Vector3(spanLen * 0.5, 0.17, 0.09),
      0.007,
      radSeg,
      true,
    );
    batch.addSegmentTube(
      new THREE.Vector3(-spanLen * 0.5, -0.14, -0.1),
      new THREE.Vector3(spanLen * 0.5, -0.14, -0.1),
      0.007,
      radSeg,
      true,
    );

    // Angled Y-shaped wall support bracket mounted at segment end
    batch.addSegmentTube(new THREE.Vector3(0, -0.34, 0), new THREE.Vector3(0, 0.18, 0.22), 0.018, 4, true);
    batch.addSegmentTube(new THREE.Vector3(0, -0.34, 0), new THREE.Vector3(0, 0.18, -0.22), 0.018, 4, true);

    const tmpParent = new THREE.Group();
    const merged = batch.flush(
      this.materials.metalScaffold,
      { name: 'RazorWireTemplate', surface: 'metal', castShadow: false, receiveShadow: false, raycast: false },
      this.ownedGeometries,
      this.raycastTargets,
      tmpParent,
    );
    if (!merged) {
      return this.trackGeo(new THREE.TorusGeometry(0.21, 0.0085, 4, 12));
    }
    this.ownedGeometries.pop();
    return merged.geometry;
  }

  // =========================================================================
  // 7. Destructibles: 6 Weathered Slatted Pine Crates + 5 Crimson Fuel Barrels
  // =========================================================================
  private buildDestructibleProps(): void {
    const destGroup = new THREE.Group();
    destGroup.name = 'DestructibleProps';
    this.group.add(destGroup);

    // Merged single-mesh slatted weathered pine supply crate (NO thick pitch-black Minecraft borders,
    // 1 draw call per crate instead of 2 -> saves 12 draw calls!)
    const crateBatch = new GeometryBatcher();
    const coreBox = new THREE.BoxGeometry(0.92, 0.92, 0.92);
    crateBatch.addGeo(coreBox);
    coreBox.dispose();

    const s = 0.475;
    const f = 0.044;
    for (const sy of [-s + f * 0.5, s - f * 0.5]) {
      crateBatch.addBox(0.96, f, f, 0, sy, s - f * 0.35, 1.0);
      crateBatch.addBox(0.96, f, f, 0, sy, -s + f * 0.35, 1.0);
      crateBatch.addBox(f, f, 0.96, s - f * 0.35, sy, 0, 1.0);
      crateBatch.addBox(f, f, 0.96, -s + f * 0.35, sy, 0, 1.0);
    }
    for (const sx of [-s + f * 0.35, s - f * 0.35]) {
      for (const sz of [-s + f * 0.35, s - f * 0.35]) {
        crateBatch.addBox(f, 0.95, f, sx, 0, sz, 1.0);
      }
    }
    const tmpCrateParent = new THREE.Group();
    const crateTemplate = crateBatch.flush(
      this.materials.woodCrate,
      { name: 'CrateMergedGeo', surface: 'wood', castShadow: true, receiveShadow: true, raycast: false },
      this.ownedGeometries,
      this.raycastTargets,
      tmpCrateParent,
    );
    const crateGeo = crateTemplate ? crateTemplate.geometry : this.trackGeo(new THREE.BoxGeometry(0.94, 0.94, 0.94));

    // Authored ribbed 55-gallon crimson fuel drum with merged top bung cap (1 mesh / 1 draw call per barrel!)
    const barrelPts: THREE.Vector2[] = [
      new THREE.Vector2(0.0, -0.53),
      new THREE.Vector2(0.32, -0.53),
      new THREE.Vector2(0.34, -0.49),
      new THREE.Vector2(0.33, -0.2),
      new THREE.Vector2(0.358, -0.17),
      new THREE.Vector2(0.33, -0.14),
      new THREE.Vector2(0.33, 0.14),
      new THREE.Vector2(0.358, 0.17),
      new THREE.Vector2(0.33, 0.2),
      new THREE.Vector2(0.345, 0.51),
      new THREE.Vector2(0.31, 0.53),
      new THREE.Vector2(0.3, 0.49),
      new THREE.Vector2(0.0, 0.49),
    ];
    const barrelSegs = this.mobileMode ? 12 : 18;
    const rawBarrelLathe = new THREE.LatheGeometry(barrelPts, barrelSegs);
    const barrelPos = rawBarrelLathe.attributes.position;
    const barrelUv = rawBarrelLathe.attributes.uv;
    for (let i = 0; i < barrelPos.count; i++) {
      const vHeight = THREE.MathUtils.clamp((barrelPos.getY(i) + 0.53) / 1.06, 0, 1);
      barrelUv.setY(i, vHeight);
    }
    barrelUv.needsUpdate = true;

    const bungCapRaw = new THREE.CylinderGeometry(0.042, 0.042, 0.048, 7);
    bungCapRaw.translate(0.14, 0.512, 0.08);
    const capUv = bungCapRaw.attributes.uv;
    for (let i = 0; i < capUv.count; i++) {
      capUv.setXY(i, 0.08, 0.96);
    }

    const mergedBarrel = mergeGeometries(
      [normalizeForMerge(rawBarrelLathe), normalizeForMerge(bungCapRaw)],
      false,
    );
    rawBarrelLathe.dispose();
    bungCapRaw.dispose();
    const barrelGeo = this.trackGeo(mergedBarrel ?? new THREE.CylinderGeometry(0.33, 0.33, 1.06, barrelSegs));

    // 6 Tactical Weathered Pine Supply Crates (hp = 45)
    const cratePlacements: Array<[string, number, number, number, number]> = [
      ['crate-1', 2.8, 0.48, 9.6, 0.16],
      ['crate-2', -7.8, 0.48, 8.2, -0.28],
      ['crate-3', -16.2, 0.48, -10.8, 0.35],
      ['crate-4', 10.4, 0.48, 6.2, -0.2],
      ['crate-5', -5.6, 0.76, -15.4, 0.12],
      ['crate-6', 16.9, 0.48, -4.8, 0.44],
    ];

    const propCastShadow = !this.mobileMode;
    for (const [id, x, y, z, rotY] of cratePlacements) {
      const crateGroup = new THREE.Group();
      crateGroup.name = id;
      crateGroup.position.set(x, y, z);
      crateGroup.rotation.y = rotY;
      crateGroup.userData.surface = 'wood';
      crateGroup.userData.destructibleId = id;

      const crateMesh = new THREE.Mesh(crateGeo, this.materials.woodCrate);
      crateMesh.castShadow = propCastShadow;
      crateMesh.receiveShadow = true;
      crateMesh.userData.surface = 'wood';
      crateMesh.userData.destructibleId = id;
      crateGroup.add(crateMesh);
      this.raycastTargets.push(crateMesh);

      if (y < 0.6) {
        this.queueContactAo(x, 0.015, z, 1.46, 1.46, rotY);
      }

      destGroup.add(crateGroup);

      const spec: DestructiblePropSpec = {
        id,
        kind: 'crate',
        x,
        y,
        z,
        hx: 0.49,
        hy: 0.49,
        hz: 0.49,
        hp: 45,
        mesh: crateGroup,
        surface: 'wood',
      };
      this.destructibles.push(spec);
      this.destructibleInit.push({
        spec,
        initialHp: 45,
        initialPos: crateGroup.position.clone(),
        initialRot: crateGroup.rotation.clone(),
      });
    }

    // 5 Weathered Chipped Crimson Enamel Explosive Fuel Barrels (hp = 40)
    // Shifted clear of central porch steps & left "BRUK" green tarp for iconic bodycam-comparison sightline!
    const barrelPlacements: Array<[string, number, number, number]> = [
      ['barrel-1', -6.4, 0.53, 2.8],
      ['barrel-2', 9.6, 0.53, -2.4],
      ['barrel-3', -16.1, 0.53, -1.2],
      ['barrel-4', 12.4, 0.53, 0.2],
      ['barrel-5', -11.2, 0.53, -6.9],
    ];

    for (const [id, x, y, z] of barrelPlacements) {
      const barrelGroup = new THREE.Group();
      barrelGroup.name = id;
      barrelGroup.position.set(x, y, z);
      barrelGroup.rotation.y = this.rng() * Math.PI * 2;
      barrelGroup.userData.surface = 'metal';
      barrelGroup.userData.destructibleId = id;

      const drum = new THREE.Mesh(barrelGeo, this.materials.barrelRed);
      drum.castShadow = propCastShadow;
      drum.receiveShadow = true;
      drum.userData.surface = 'metal';
      drum.userData.destructibleId = id;
      barrelGroup.add(drum);
      this.raycastTargets.push(drum);

      this.queueContactAo(x, 0.015, z, 1.18, 1.18, 0);

      destGroup.add(barrelGroup);

      const spec: DestructiblePropSpec = {
        id,
        kind: 'barrel',
        x,
        y,
        z,
        hx: 0.36,
        hy: 0.53,
        hz: 0.36,
        hp: 40,
        mesh: barrelGroup,
        surface: 'metal',
      };
      this.destructibles.push(spec);
      this.destructibleInit.push({
        spec,
        initialHp: 40,
        initialPos: barrelGroup.position.clone(),
        initialRot: barrelGroup.rotation.clone(),
      });
    }
  }

  // =========================================================================
  // 8. Perimeter Concrete Blast Walls, South Gate, NW Guard Tower,
  //    Dense Multi-Tier Leafless Winter Treeline (bodycam_game.webp!) &
  //    Luminous Atmospheric Misty Horizon Silhouette
  // =========================================================================
  private buildPerimeterAndHorizon(): void {
    const perimGroup = new THREE.Group();
    perimGroup.name = 'PerimeterAndHorizon';
    this.group.add(perimGroup);

    const wallBatch = this.sharedConcreteBatch;
    const darkBatch = this.sharedConcreteDarkBatch;
    const steelBatch = this.sharedMetalDarkBatch;

    const wallH = 3.55;
    const wallT = 0.58;

    wallBatch.addBox(56.6, wallH, wallT, 0, wallH * 0.5, -32.0, 2.8);
    darkBatch.addBox(56.8, 0.42, 0.92, 0, 0.21, -32.0, 2.6);
    this.addCollider({ id: 'perim-north', x: 0, y: 2.2, z: -32.0, hx: 28.4, hy: 2.2, hz: 0.45, surface: 'concrete' });

    wallBatch.addBox(wallT, wallH, 58.6, -28.0, wallH * 0.5, -3.0, 2.8);
    darkBatch.addBox(0.92, 0.42, 58.8, -28.0, 0.21, -3.0, 2.6);
    this.addCollider({ id: 'perim-west', x: -28.0, y: 2.2, z: -3.0, hx: 0.45, hy: 2.2, hz: 29.4, surface: 'concrete' });

    wallBatch.addBox(wallT, wallH, 58.6, 28.0, wallH * 0.5, -3.0, 2.8);
    darkBatch.addBox(0.92, 0.42, 58.8, 28.0, 0.21, -3.0, 2.6);
    this.addCollider({ id: 'perim-east', x: 28.0, y: 2.2, z: -3.0, hx: 0.45, hy: 2.2, hz: 29.4, surface: 'concrete' });

    wallBatch.addBox(23.2, wallH, wallT, -16.5, wallH * 0.5, 26.0, 2.8);
    wallBatch.addBox(23.2, wallH, wallT, 16.5, wallH * 0.5, 26.0, 2.8);
    darkBatch.addBox(23.4, 0.42, 0.92, -16.5, 0.21, 26.0, 2.6);
    darkBatch.addBox(23.4, 0.42, 0.92, 16.5, 0.21, 26.0, 2.6);
    this.addCollider({ id: 'perim-south', x: 0, y: 2.2, z: 26.0, hx: 28.4, hy: 2.2, hz: 0.45, surface: 'concrete' });

    // South Armored Entry Gate
    steelBatch.addBox(0.45, 4.9, 0.45, -5.0, 2.45, 26.0, 1.5);
    steelBatch.addBox(0.45, 4.9, 0.45, 5.0, 2.45, 26.0, 1.5);
    steelBatch.addBox(10.6, 0.48, 0.52, 0, 4.75, 26.0, 1.8);
    steelBatch.addBox(4.75, 3.6, 0.24, -2.4, 1.8, 26.05, 1.8, 0.04);
    steelBatch.addBox(4.75, 3.6, 0.24, 2.4, 1.8, 26.05, 1.8, -0.04);

    // Precast Concrete Buttress Ribs
    for (let x = -24; x <= 24; x += 6) {
      darkBatch.addBox(0.46, 3.45, 0.85, x, 1.72, -31.55, 2.0);
      if (Math.abs(x) > 5) {
        darkBatch.addBox(0.46, 3.45, 0.85, x, 1.72, 25.55, 2.0);
      }
    }
    for (let z = -26; z <= 20; z += 6) {
      darkBatch.addBox(0.85, 3.45, 0.46, -27.55, 1.72, z, 2.0);
      darkBatch.addBox(0.85, 3.45, 0.46, 27.55, 1.72, z, 2.0);
    }

    // Northwest Guard Tower Silhouette (-26.0, 0, -30.2)
    const tx = -26.0;
    const tz = -30.2;
    const deckH = 6.8;
    for (const ox of [-1.45, 1.45]) {
      for (const oz of [-1.45, 1.45]) {
        steelBatch.addBox(0.28, deckH, 0.28, tx + ox, deckH * 0.5, tz + oz, 1.5);
      }
    }
    steelBatch.addSegmentTube(new THREE.Vector3(tx - 1.45, 0.5, tz + 1.45), new THREE.Vector3(tx + 1.45, deckH - 0.3, tz + 1.45), 0.055, 5, true);
    steelBatch.addSegmentTube(new THREE.Vector3(tx + 1.45, 0.5, tz + 1.45), new THREE.Vector3(tx - 1.45, deckH - 0.3, tz + 1.45), 0.055, 5, true);
    steelBatch.addSegmentTube(new THREE.Vector3(tx + 1.45, 0.5, tz - 1.45), new THREE.Vector3(tx + 1.45, deckH - 0.3, tz + 1.45), 0.055, 5, true);
    wallBatch.addBox(3.8, 0.28, 3.8, tx, deckH, tz, 2.0);
    wallBatch.addBox(3.4, 1.25, 3.4, tx, deckH + 0.72, tz, 2.0);
    wallBatch.addBox(3.4, 0.65, 3.4, tx, deckH + 2.38, tz, 2.0);
    for (const ox of [-1.58, 1.58]) {
      for (const oz of [-1.58, 1.58]) {
        steelBatch.addBox(0.24, 0.78, 0.24, tx + ox, deckH + 1.72, tz + oz, 1.0);
      }
    }
    darkBatch.addBox(4.4, 0.26, 4.4, tx, deckH + 2.82, tz, 2.0, 0, 0.08);
    steelBatch.addCylinder(0.032, 0.052, 3.8, 5, tx + 1.2, deckH + 4.8, tz - 1.0);
    this.addCollider({ id: 'nw-guard-tower', x: tx, y: 3.4, z: tz, hx: 1.7, hy: 3.4, hz: 1.7, surface: 'concrete' });

    // --- Dense Gnarled Dark Winter Woods Framing Left & Right House Flanks (bodycam_game.webp!) ---
    // Darken bark to crooked dark-charcoal winter timber (#2a2d30) against the misty overcast sky
    this.materials.treeBark.color.set('#2a2d30');
    this.materials.treeBark.roughness = 0.96;
    this.materials.treeBark.envMapIntensity = 0.18;
    this.materials.treeBark.needsUpdate = true;

    const treeGeoA = this.buildOrganicWinterTreeGeometry(0);
    const treeGeoB = this.mobileMode ? null : this.buildOrganicWinterTreeGeometry(1);
    const matsA: THREE.Matrix4[] = [];
    const matsB: THREE.Matrix4[] = [];
    const tDummy = new THREE.Object3D();

    const totalTrees = this.mobileMode ? 76 : 114;
    const westHeroCount = Math.floor(totalTrees * 0.34);
    const eastHeroCount = Math.floor(totalTrees * 0.68);
    const northCount = Math.floor(totalTrees * 0.82);
    const westSideCount = Math.floor(totalTrees * 0.91);

    for (let i = 0; i < totalTrees; i++) {
      let x = 0;
      let z = 0;
      if (i < westHeroCount) {
        // Dense gnarled leafless winter woodland wall crowding the LEFT flank of the safehouse (bodycam_game.webp!)
        const frontTier = i % 3 === 0;
        x = frontTier ? -13.8 - this.rng() * 11.2 : -14.0 - this.rng() * 26.5;
        z = frontTier ? -25.2 - this.rng() * 5.6 : -32.8 - this.rng() * 17.5;
        // Keep clear of perimeter wall footprint (x ~ -28, z ~ -32) & NW guard tower
        if (Math.abs(x + 28.0) < 1.35) {
          x = x < -28.0 ? -29.6 - this.rng() * 6.0 : -26.2 + this.rng() * 4.5;
        }
        if (x > -28.8 && z > -32.8 && z < -27.2 && x < -23.0) {
          x = -29.8 - this.rng() * 10.5;
        }
      } else if (i < eastHeroCount) {
        // Dense gnarled leafless winter woodland wall crowding the RIGHT flank of the safehouse (bodycam_game.webp!)
        const frontTier = i % 3 === 0;
        x = frontTier ? 13.8 + this.rng() * 11.8 : 14.0 + this.rng() * 26.5;
        z = frontTier ? -25.2 - this.rng() * 5.6 : -32.8 - this.rng() * 17.5;
        if (Math.abs(x - 28.0) < 1.35) {
          x = x > 28.0 ? 29.6 + this.rng() * 6.0 : 26.2 - this.rng() * 4.5;
        }
      } else if (i < northCount) {
        // Outer North dense winter treeline rising behind house flanks & subtly peeking above roof ridge
        const frac = (i - eastHeroCount) / Math.max(1, northCount - eastHeroCount - 1);
        x = -44 + frac * 88 + (this.rng() - 0.5) * 3.5;
        z = -34.2 - this.rng() * 16.0;
      } else if (i < westSideCount) {
        // West compound outer flank dense winter woods (replaces removed far-left monolith!)
        const frac = (i - northCount) / Math.max(1, westSideCount - northCount - 1);
        x = -29.6 - this.rng() * 18.0;
        z = -28 + frac * 54 + (this.rng() - 0.5) * 3.5;
      } else {
        // East compound outer flank dense winter woods
        const frac = (i - westSideCount) / Math.max(1, totalTrees - westSideCount - 1);
        x = 29.6 + this.rng() * 18.0;
        z = -28 + frac * 54 + (this.rng() - 0.5) * 3.5;
      }

      const scale = 0.86 + this.rng() * 0.72;
      tDummy.position.set(x, -0.25, z);
      tDummy.rotation.set(
        (this.rng() - 0.5) * 0.1,
        this.rng() * Math.PI * 2,
        (this.rng() - 0.5) * 0.1,
      );
      tDummy.scale.set(
        scale * (0.88 + this.rng() * 0.36),
        scale * (0.96 + this.rng() * 0.32),
        scale * (0.88 + this.rng() * 0.36),
      );
      tDummy.updateMatrix();
      if (!treeGeoB || i % 2 === 0) {
        matsA.push(tDummy.matrix.clone());
      } else {
        matsB.push(tDummy.matrix.clone());
      }
    }

    const treesA = new THREE.InstancedMesh(treeGeoA, this.materials.treeBark, matsA.length);
    treesA.name = 'InstancedWinterTreesA';
    treesA.castShadow = false;
    treesA.receiveShadow = false;
    for (let i = 0; i < matsA.length; i++) treesA.setMatrixAt(i, matsA[i]);
    treesA.instanceMatrix.needsUpdate = true;
    perimGroup.add(treesA);

    if (treeGeoB && matsB.length > 0) {
      const treesB = new THREE.InstancedMesh(treeGeoB, this.materials.treeBark, matsB.length);
      treesB.name = 'InstancedWinterTreesB';
      treesB.castShadow = false;
      treesB.receiveShadow = false;
      for (let i = 0; i < matsB.length; i++) treesB.setMatrixAt(i, matsB[i]);
      treesB.instanceMatrix.needsUpdate = true;
      perimGroup.add(treesB);
    }

    // --- Softened Atmospheric Misty Distant Woodland Horizon (ZERO floating west monoliths or pyramids!) ---
    const horizonMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#88929a',
        roughness: 0.96,
        metalness: 0.02,
        envMapIntensity: 0.3,
      }),
    );
    const horizonBatch = new GeometryBatcher();

    // Soft low rolling misty woodland mounds around distant perimeter (grounded cleanly below horizon!)
    const ridgeCount = this.mobileMode ? 24 : 34;
    for (let i = 0; i < ridgeCount; i++) {
      const ang = (i / ridgeCount) * Math.PI * 2;
      const dist = 94 + (i % 3) * 14 + this.rng() * 10;
      const rx = Math.sin(ang) * dist;
      const rz = Math.cos(ang) * dist;
      const crownR = 14.0 + this.rng() * 8.0;
      const crownH = 5.4 + this.rng() * 3.4;
      const dome = new THREE.SphereGeometry(crownR, 7, 4, 0, Math.PI * 2, 0, Math.PI * 0.52);
      dome.scale(1.0, crownH / crownR, 1.0);
      const m = new THREE.Matrix4().makeRotationY(this.rng() * Math.PI).setPosition(rx, -1.4, rz);
      horizonBatch.addGeo(dome, m);
      dome.dispose();
    }

    // Low, grounded distant horizon outbuildings strictly away from the far-left west sightline (x < -28 clear!)
    const sheds: Array<[number, number, number, number, number, number]> = [
      [74, -88, 22, 6.2, 13, -0.18],
      [92, -16, 15, 6.4, 22, -0.12],
      [-52, 84, 24, 6.0, 14, -0.05],
      [48, 86, 22, 6.4, 14, 0.1],
    ];
    for (const [sx, sz, sw, sh, sd, rotY] of sheds) {
      horizonBatch.addBox(sw, sh, sd, sx, sh * 0.5 - 1.4, sz, 10, rotY);
      // Flat flush grounded roof parapet (ZERO tilted floating wedge slabs!)
      horizonBatch.addBox(sw * 1.01, 0.55, sd * 1.01, sx, sh - 1.2, sz, 10, rotY);
    }

    // Elevated Steel Water Tower Silhouette (far NE horizon: X = 58, Z = -98)
    const wtx = 58;
    const wtz = -98;
    for (const [lx, lz] of [
      [-2.6, -2.6],
      [2.6, -2.6],
      [-2.6, 2.6],
      [2.6, 2.6],
    ]) {
      horizonBatch.addTaperedBranch(
        new THREE.Vector3(wtx + lx * 1.35, -1, wtz + lz * 1.35),
        new THREE.Vector3(wtx + lx * 0.78, 14.5, wtz + lz * 0.78),
        0.36,
        0.22,
        4,
        true,
      );
    }
    horizonBatch.addCylinder(0.65, 0.8, 14.8, 7, wtx, 6.8, wtz);
    horizonBatch.addCylinder(4.3, 4.1, 5.8, 10, wtx, 17.2, wtz);
    const wtRoof = new THREE.ConeGeometry(4.6, 2.5, 10);
    horizonBatch.addGeo(wtRoof, new THREE.Matrix4().makeTranslation(wtx, 21.3, wtz));
    wtRoof.dispose();

    // Distant High-Voltage Utility Lattice Pylon (far ENE horizon only — keeps west treeline pure!)
    for (const [px, pz, rot] of [[82, -72, -0.4]] as Array<[number, number, number]>) {
      const m = new THREE.Matrix4().makeRotationY(rot).setPosition(px, 0, pz);
      const addPylonBeam = (a: THREE.Vector3, b: THREE.Vector3, r0: number, r1: number): void => {
        const wa = a.clone().applyMatrix4(m);
        const wb = b.clone().applyMatrix4(m);
        horizonBatch.addTaperedBranch(wa, wb, r0, r1, 4, true);
      };
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          addPylonBeam(new THREE.Vector3(sx * 2.5, -1, sz * 2.5), new THREE.Vector3(sx * 0.55, 21.5, sz * 0.55), 0.22, 0.11);
        }
      }
      addPylonBeam(new THREE.Vector3(-5.8, 15.8, 0), new THREE.Vector3(5.8, 15.8, 0), 0.18, 0.18);
      addPylonBeam(new THREE.Vector3(-4.5, 19.6, 0), new THREE.Vector3(4.5, 19.6, 0), 0.16, 0.16);
      addPylonBeam(new THREE.Vector3(-2.0, 8.2, 2.0), new THREE.Vector3(2.0, 14.8, 2.0), 0.11, 0.11);
      addPylonBeam(new THREE.Vector3(2.0, 8.2, 2.0), new THREE.Vector3(-2.0, 14.8, 2.0), 0.11, 0.11);
    }

    horizonBatch.flush(
      horizonMat,
      { name: 'DistantMistyHorizon', surface: 'concrete', castShadow: false, receiveShadow: false, raycast: false },
      this.ownedGeometries,
      this.raycastTargets,
      perimGroup,
    );
  }

  /**
   * Builds a dense gnarled dark winter woodland thicket silhouette using open-ended
   * crooked dark-charcoal trunks, overlapping upward limbs, multi-forked secondary boughs,
   * and fine crisscrossing winter twig crowns (tightly segment-budgeted for <= 230k mobile tris!).
   */
  private buildOrganicWinterTreeGeometry(variant: 0 | 1): THREE.BufferGeometry {
    const batch = new GeometryBatcher();
    const seedPhase = variant === 0 ? 0.0 : 2.35;
    const trunkRad = this.mobileMode ? 4 : 5;
    const limbRad = this.mobileMode ? 3 : 4;
    const twigRad = 3;

    const addCrookedTrunk = (
      baseOffset: THREE.Vector3,
      heightScale: number,
      radScale: number,
      limbs: number,
      phase: number,
      leanX = 0,
      leanZ = 0,
    ): void => {
      // Distinct gnarled lateral bends + organic winter trunk lean
      const trunkPts: THREE.Vector3[] = [
        baseOffset.clone(),
        baseOffset.clone().add(new THREE.Vector3(0.24 * Math.cos(phase) + leanX * 0.25, 2.8 * heightScale, -0.2 * Math.sin(phase) + leanZ * 0.25)),
        baseOffset.clone().add(new THREE.Vector3(-0.22 * Math.cos(phase + 0.8) + leanX * 0.55, 5.9 * heightScale, 0.25 * Math.sin(phase + 0.6) + leanZ * 0.55)),
        baseOffset.clone().add(new THREE.Vector3(0.26 * Math.cos(phase + 1.4) + leanX * 0.82, 9.2 * heightScale, -0.18 * Math.sin(phase + 1.2) + leanZ * 0.82)),
        baseOffset.clone().add(new THREE.Vector3(-0.14 * Math.cos(phase + 2.1) + leanX, 12.6 * heightScale, 0.2 * Math.sin(phase + 1.9) + leanZ)),
      ];
      const trunkRadii = [0.24, 0.165, 0.105, 0.056, 0.017].map((r) => r * radScale);

      for (let s = 0; s < trunkPts.length - 1; s++) {
        batch.addTaperedBranch(trunkPts[s], trunkPts[s + 1], trunkRadii[s], trunkRadii[s + 1], trunkRad, true);
      }

      for (let i = 0; i < limbs; i++) {
        const t = 0.18 + (i / Math.max(1, limbs - 1)) * 0.78;
        const segF = t * (trunkPts.length - 1);
        const segIdx = Math.min(trunkPts.length - 2, Math.floor(segF));
        const localT = segF - segIdx;
        const start = new THREE.Vector3().lerpVectors(trunkPts[segIdx], trunkPts[segIdx + 1], localT);

        const az = i * 2.39996 + phase;
        const spread = (1.75 + (1.0 - t) * 1.45) * (0.85 + ((i * 7) % 3) * 0.13) * radScale;
        const rise = (2.75 + (1.0 - t) * 1.35) * heightScale;

        const mid = start.clone().add(
          new THREE.Vector3(Math.cos(az) * spread * 0.52, rise * 0.46, Math.sin(az) * spread * 0.52),
        );
        const end = start.clone().add(
          new THREE.Vector3(
            Math.cos(az + 0.26 * (i % 2 === 0 ? 1 : -1)) * spread,
            rise,
            Math.sin(az + 0.26 * (i % 2 === 0 ? 1 : -1)) * spread,
          ),
        );

        const r0 = THREE.MathUtils.lerp(0.082, 0.032, t) * radScale;
        const rMid = r0 * 0.58;
        const rEnd = r0 * 0.28;
        batch.addTaperedBranch(start, mid, r0, rMid, limbRad, true);
        batch.addTaperedBranch(mid, end, rMid, rEnd, twigRad, true);

        // Multi-forked crooked winter boughs + dense crisscrossing fine terminal twig spray
        for (const side of [-1, 1]) {
          const bOrigin = side < 0 ? mid : new THREE.Vector3().lerpVectors(mid, end, 0.56);
          const bAz = az + side * (0.58 + (i % 2) * 0.2);
          const bLen = (1.3 + (1.0 - t) * 0.62) * radScale;
          const bEnd = bOrigin.clone().add(
            new THREE.Vector3(Math.cos(bAz) * bLen, (1.55 + (side > 0 ? 0.45 : 0.18)) * heightScale, Math.sin(bAz) * bLen),
          );
          const br0 = rMid * 0.68;
          const br1 = Math.max(0.008, br0 * 0.34);
          batch.addTaperedBranch(bOrigin, bEnd, br0, br1, twigRad, true);

          if (!this.mobileMode || (i + (side > 0 ? 1 : 0)) % 2 === 0) {
            const twigEnd = bEnd.clone().add(
              new THREE.Vector3(Math.cos(bAz + 0.4 * side) * 0.82, 1.25 * heightScale, Math.sin(bAz + 0.4 * side) * 0.82),
            );
            batch.addTaperedBranch(bEnd, twigEnd, br1, 0.005, twigRad, true);
          }
        }

        // Crown fine forked tip off primary limb end
        const tipEnd = end.clone().add(
          new THREE.Vector3(Math.cos(az - 0.22) * 0.85, 1.42 * heightScale, Math.sin(az - 0.22) * 0.85),
        );
        batch.addTaperedBranch(end, tipEnd, rEnd, 0.005, twigRad, true);
      }

      // Vertical multi-forked crown leader twigs
      const apex = trunkPts[trunkPts.length - 1];
      const leaderCount = this.mobileMode ? 3 : 4;
      for (let k = 0; k < leaderCount; k++) {
        const ka = k * 1.75 + phase;
        const kEnd = apex.clone().add(new THREE.Vector3(Math.cos(ka) * 0.85, 1.85 * heightScale, Math.sin(ka) * 0.85));
        batch.addTaperedBranch(apex, kEnd, 0.022 * radScale, 0.005, twigRad, true);
      }
    };

    if (variant === 0) {
      // Multi-stem gnarled dark winter woodland clump (mobile: tight 3-stem clump ~410 tris; desktop: fuller ~540 tris!)
      addCrookedTrunk(new THREE.Vector3(0, 0, 0), 1.08, 1.0, this.mobileMode ? 5 : 8, seedPhase, 0.35, -0.2);
      addCrookedTrunk(new THREE.Vector3(0.82, 0, -0.45), 0.86, 0.72, this.mobileMode ? 3 : 5, seedPhase + 1.85, 0.48, 0.25);
      addCrookedTrunk(new THREE.Vector3(-0.74, 0, -0.35), 0.72, 0.58, this.mobileMode ? 2 : 4, seedPhase + 3.9, -0.42, -0.28);
    } else {
      // Dense 3-trunk tangled winter alder/birch thicket clump matching bodycam_game.webp dense dark treeline!
      addCrookedTrunk(new THREE.Vector3(-0.48, 0, 0.28), 1.04, 0.9, 7, seedPhase, -0.45, 0.2);
      addCrookedTrunk(new THREE.Vector3(0.62, 0, -0.38), 0.92, 0.78, 6, seedPhase + 2.4, 0.52, -0.25);
      addCrookedTrunk(new THREE.Vector3(-0.08, 0, -0.78), 0.76, 0.62, 5, seedPhase + 4.2, 0.15, -0.48);
    }

    const tmpParent = new THREE.Group();
    const merged = batch.flush(
      this.materials.treeBark,
      { name: `TreeTemplate${variant}`, surface: 'wood', castShadow: false, receiveShadow: false, raycast: false },
      this.ownedGeometries,
      this.raycastTargets,
      tmpParent,
    );
    if (!merged) {
      return this.trackGeo(new THREE.CylinderGeometry(0.06, 0.22, 10, 4, 1, true));
    }
    return merged.geometry;
  }

  // =========================================================================
  // Soft Dark Grounding Contact-AO Shadow Decals (1 texture, 1 geo, 1 draw call!)
  // =========================================================================
  private flushContactAoDecals(): void {
    if (this.contactAoQueue.length === 0) return;

    const aoTex = this.buildContactAoTexture();
    const aoMat = this.trackMat(
      new THREE.MeshBasicMaterial({
        color: '#090b0d',
        map: aoTex,
        transparent: true,
        opacity: 0.48,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
      }),
    );

    const aoGeo = this.trackGeo(new THREE.PlaneGeometry(1, 1));
    aoGeo.rotateX(-Math.PI / 2);

    const inst = new THREE.InstancedMesh(aoGeo, aoMat, this.contactAoQueue.length);
    inst.name = 'InstancedContactAoDecals';
    inst.castShadow = false;
    inst.receiveShadow = false;

    const dummy = new THREE.Object3D();
    for (let i = 0; i < this.contactAoQueue.length; i++) {
      const spec = this.contactAoQueue[i];
      dummy.position.set(spec.x, spec.y, spec.z);
      dummy.rotation.set(0, spec.rotY, 0);
      dummy.scale.set(spec.sx, 1, spec.sz);
      dummy.updateMatrix();
      inst.setMatrixAt(i, dummy.matrix);
    }
    inst.instanceMatrix.needsUpdate = true;
    this.group.add(inst);
  }

  // =========================================================================
  // 9. Cover Nodes (24 Tactical Nodes across all 7 Zones) & Supply Spawns
  // =========================================================================
  private populateCoverNodes(): void {
    const pushNode = (
      id: string,
      x: number,
      y: number,
      z: number,
      lookX: number,
      lookZ: number,
      height: 'low' | 'high',
      zone: CoverNode['zone'],
    ): void => {
      const lookDir = new THREE.Vector3(lookX, 0, lookZ).normalize();
      this.coverNodes.push({
        id,
        position: new THREE.Vector3(x, y, z),
        lookDir,
        height,
        zone,
        occupiedBy: null,
      });
    };

    // Courtyard (7 nodes — synced to widened central sightline Jersey barriers!)
    pushNode('cov-cy-1', -4.2, 0, 8.6, 0.15, 0.98, 'low', 'courtyard');
    pushNode('cov-cy-2', 5.0, 0, 7.9, -0.2, 0.98, 'low', 'courtyard');
    pushNode('cov-cy-3', -1.6, 0, 6.2, 0.05, 1.0, 'low', 'courtyard');
    pushNode('cov-cy-4', -5.3, 0, 0.5, 0.14, 0.99, 'low', 'courtyard');
    pushNode('cov-cy-5', 5.75, 0, 1.1, -0.24, 0.97, 'low', 'courtyard');
    pushNode('cov-cy-6', -6.8, 0, -4.0, 0.22, 0.98, 'low', 'courtyard');
    pushNode('cov-cy-7', -10.8, 0, 0.0, 0.35, 0.94, 'high', 'courtyard');

    // West Flank (4 nodes)
    pushNode('cov-fw-1', -15.4, 0, 7.1, 0.35, 0.94, 'low', 'flank-west');
    pushNode('cov-fw-2', -18.5, 0, -2.8, 0.15, 0.99, 'high', 'flank-west');
    pushNode('cov-fw-3', -14.8, 0, -13.9, 0.25, 0.97, 'low', 'flank-west');
    pushNode('cov-fw-4', -21.0, 0, -15.2, 0.3, 0.95, 'low', 'flank-west');

    // East Flank (4 nodes)
    pushNode('cov-fe-1', 18.6, 0, 10.3, -0.35, 0.94, 'low', 'flank-east');
    pushNode('cov-fe-2', 12.2, 0, 3.2, -0.5, 0.86, 'high', 'flank-east');
    pushNode('cov-fe-3', 19.6, 0, -3.5, -0.35, 0.94, 'low', 'flank-east');
    pushNode('cov-fe-4', 17.8, 0, -10.5, -0.3, 0.95, 'low', 'flank-east');

    // Safehouse Porch & Front Approach (3 nodes — synced to widened approach barriers!)
    pushNode('cov-po-1', -10.4, 0, -6.8, 0.2, 0.98, 'low', 'porch');
    pushNode('cov-po-2', 8.3, 0, -4.8, -0.24, 0.97, 'low', 'porch');
    pushNode('cov-po-3', -4.2, 0.28, -10.3, 0.05, 1.0, 'low', 'porch');

    // Safehouse Ground Floor Interior (2 nodes)
    pushNode('cov-sl-1', -2.4, 0.28, -14.4, 0.18, 0.98, 'high', 'safehouse-lower');
    pushNode('cov-sl-2', 3.4, 0.28, -14.2, -0.15, 0.99, 'high', 'safehouse-lower');

    // Safehouse Upper Floor Overwatch (2 nodes — inside upper breached window & doorway!)
    pushNode('cov-su-1', -10.0, 3.8, -13.3, 0.15, 0.99, 'low', 'safehouse-upper');
    pushNode('cov-su-2', -4.6, 3.8, -13.1, 0.08, 0.99, 'low', 'safehouse-upper');

    // Exterior Steel Scaffolding Overwatch (2 nodes)
    pushNode('cov-sc-1', 12.1, 3.8, -8.2, -0.25, 0.97, 'low', 'scaffolding');
    pushNode('cov-sc-2', 8.5, 3.8, -9.8, -0.1, 0.99, 'low', 'scaffolding');
  }

  private populatePickupSpawns(): void {
    this.pickupSpawnPoints.push(
      new THREE.Vector3(0.0, 0.0, 12.2),
      new THREE.Vector3(-5.0, 0.0, 5.4),
      new THREE.Vector3(6.6, 0.0, 5.2),
      new THREE.Vector3(-15.0, 0.0, -4.6),
      new THREE.Vector3(10.6, 0.0, -4.0),
      new THREE.Vector3(0.0, 0.28, -14.4),
    );
  }

  // =========================================================================
  // Procedural World Decal Textures (3 lightweight textures total!)
  // =========================================================================
  private buildLzDecalTexture(): THREE.CanvasTexture {
    const size = this.mobileMode ? 256 : 512;
    const s = size / 512;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;
    ctx.clearRect(0, 0, size, size);

    const cx = size * 0.5;
    const cy = size * 0.5;

    ctx.strokeStyle = 'rgba(208, 184, 112, 0.68)';
    ctx.lineWidth = 14 * s;
    ctx.setLineDash([42 * s, 22 * s]);
    ctx.beginPath();
    ctx.arc(cx, cy, 212 * s, 0, Math.PI * 2);
    ctx.stroke();

    ctx.setLineDash([]);
    ctx.strokeStyle = 'rgba(206, 202, 188, 0.48)';
    ctx.lineWidth = 5 * s;
    ctx.beginPath();
    ctx.arc(cx, cy, 178 * s, 0, Math.PI * 2);
    ctx.stroke();

    ctx.fillStyle = 'rgba(218, 210, 184, 0.74)';
    ctx.font = `bold ${Math.round(74 * s)}px monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('LZ', cx, cy - 42 * s);
    ctx.font = `bold ${Math.round(58 * s)}px monospace`;
    ctx.fillText('ALPHA', cx, cy + 28 * s);
    ctx.font = `bold ${Math.round(26 * s)}px monospace`;
    ctx.fillStyle = 'rgba(202, 160, 74, 0.72)';
    ctx.fillText('EXTRACT ZONE 01', cx, cy + 92 * s);

    ctx.strokeStyle = 'rgba(214, 192, 126, 0.62)';
    ctx.lineWidth = 8 * s;
    for (const dir of [-1, 1]) {
      const y = cy + dir * 138 * s;
      ctx.beginPath();
      ctx.moveTo(cx - 28 * s, y + dir * 10 * s);
      ctx.lineTo(cx, y - dir * 12 * s);
      ctx.lineTo(cx + 28 * s, y + dir * 10 * s);
      ctx.stroke();
    }

    ctx.globalCompositeOperation = 'destination-out';
    for (let i = 0; i < 420; i++) {
      const rx = this.rng() * size;
      const ry = this.rng() * size;
      const rr = (3 + this.rng() * 14) * s;
      ctx.fillStyle = `rgba(0, 0, 0, ${(0.22 + this.rng() * 0.55).toFixed(2)})`;
      ctx.beginPath();
      ctx.arc(rx, ry, rr, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalCompositeOperation = 'source-over';

    const tex = this.trackTex(new THREE.CanvasTexture(canvas));
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.generateMipmaps = true;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.needsUpdate = true;
    return tex;
  }

  /**
   * Combined RGBA weathering, 5 COMPLETELY DISTINCT organic 2nd-floor graffiti sections,
   * and bold crisp hand-sprayed white "BRUK" porch tarp tag (1 single texture slot — 0 extra textures!):
   * - Top band (v in [0.52, 1.00]): 5 completely non-repeating street-art sections (ZERO "ZRK" clones!)
   * - Mid-left band (u in [0.005, 0.56], v in [0.24, 0.50]): Under-eave & under-porch Contact-AO rainwater grime
   * - Mid-right band (u in [0.58, 0.995], v in [0.24, 0.50]): Bold faded-white hand-sprayed "BRUK" tarp graffiti
   * - Bottom band (v in [0.01, 0.22]): Window-sill vertical rainwater drip stains
   */
  private buildFacadeWeatheringAndGraffitiAtlas(): THREE.CanvasTexture {
    const w = this.mobileMode ? 512 : 1024;
    const h = this.mobileMode ? 256 : 512;
    const sx = w / 1024;
    const sy = h / 512;
    const sc = sy;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d')!;
    ctx.clearRect(0, 0, w, h);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    const sprayHalo = (x0: number, x1: number, y0: number, y1: number, count: number, alpha: number): void => {
      for (let m = 0; m < count; m++) {
        const mx = x0 + this.rng() * (x1 - x0);
        const my = y0 + this.rng() * (y1 - y0);
        const rad = (16 + this.rng() * 34) * sc;
        const g = ctx.createRadialGradient(mx, my, 2 * sc, mx, my, rad);
        g.addColorStop(0, `rgba(16, 20, 24, ${alpha.toFixed(2)})`);
        g.addColorStop(1, 'rgba(16, 20, 24, 0.0)');
        ctx.fillStyle = g;
        ctx.fillRect(mx - rad, my - rad, rad * 2, rad * 2);
      }
    };

    const sprayDripsAndMist = (
      x0: number,
      x1: number,
      y0: number,
      y1: number,
      drips: number,
      specks: number,
      alphaMul = 1.0,
    ): void => {
      for (let d = 0; d < drips; d++) {
        const dx = x0 + 8 * sx + this.rng() * Math.max(4, x1 - x0 - 16 * sx);
        const dy = y0 + 28 * sy + this.rng() * Math.max(10, (y1 - y0) * 0.62);
        ctx.fillStyle = `rgba(18, 22, 26, ${(0.42 * alphaMul).toFixed(2)})`;
        ctx.fillRect(dx, dy, Math.max(1, 2.0 * sx), (14 + this.rng() * 44) * sy);
      }
      for (let i = 0; i < specks; i++) {
        ctx.fillStyle = `rgba(20, 24, 28, ${((0.16 + this.rng() * 0.28) * alphaMul).toFixed(2)})`;
        ctx.fillRect(
          x0 + this.rng() * (x1 - x0),
          y0 + this.rng() * (y1 - y0),
          Math.max(1, 2 * sx),
          Math.max(1, 2 * sy),
        );
      }
    };

    const strokeLayered = (
      drawFn: () => void,
      coreWidth: number,
      haloAlpha: number,
      coreAlpha: number,
      rgb = '15, 18, 22',
    ): void => {
      ctx.strokeStyle = `rgba(${rgb}, ${haloAlpha.toFixed(2)})`;
      ctx.lineWidth = coreWidth * 2.2 * sc;
      drawFn();
      ctx.stroke();
      ctx.strokeStyle = `rgba(${rgb}, ${coreAlpha.toFixed(2)})`;
      ctx.lineWidth = coreWidth * sc;
      drawFn();
      ctx.stroke();
    };

    // =========================================================================
    // 1. TOP BAND (y = 0..244*sy -> v = 0.52..1.00): 5 COMPLETELY UNIQUE SECTIONS
    // =========================================================================

    // --- PANEL 0 (u: 0.005..0.175 -> x: 6..178*sx): Left of UL window — dense tangled bubble/wildstyle scrawl ---
    {
      const x0 = 10 * sx;
      const x1 = 172 * sx;
      sprayHalo(x0 + 10 * sx, x1 - 10 * sx, 34 * sy, 210 * sy, 14, 0.34);

      // Tangled dark-charcoal overlapping bubble loops & vertical slash web
      strokeLayered(
        () => {
          ctx.beginPath();
          ctx.moveTo(x0 + 14 * sx, 168 * sy);
          ctx.bezierCurveTo(x0 + 4 * sx, 64 * sy, x0 + 82 * sx, 46 * sy, x0 + 68 * sx, 134 * sy);
          ctx.bezierCurveTo(x0 + 52 * sx, 206 * sy, x0 + 132 * sx, 198 * sy, x0 + 116 * sx, 98 * sy);
          ctx.bezierCurveTo(x0 + 104 * sx, 44 * sy, x0 + 158 * sx, 72 * sy, x1 - 12 * sx, 152 * sy);
          ctx.moveTo(x0 + 20 * sx, 94 * sy);
          ctx.quadraticCurveTo(x0 + 96 * sx, 126 * sy, x1 - 8 * sx, 82 * sy);
          ctx.moveTo(x0 + 12 * sx, 196 * sy);
          ctx.quadraticCurveTo(x0 + 84 * sx, 178 * sy, x1 - 14 * sx, 208 * sy);
        },
        5.2,
        0.32,
        0.86,
      );
      // Secondary jagged scratch web & dark spray scribbles
      for (let s = 0; s < 14; s++) {
        ctx.strokeStyle = `rgba(18, 22, 26, ${(0.45 + this.rng() * 0.42).toFixed(2)})`;
        ctx.lineWidth = (2.0 + this.rng() * 3.2) * sc;
        let px = x0 + 10 * sx + this.rng() * (x1 - x0 - 20 * sx);
        let py = 28 * sy + this.rng() * 180 * sy;
        ctx.beginPath();
        ctx.moveTo(px, py);
        for (let k = 0; k < 5; k++) {
          px = THREE.MathUtils.clamp(px + (this.rng() - 0.48) * 58 * sx, x0 + 4 * sx, x1 - 4 * sx);
          py = THREE.MathUtils.clamp(py + (this.rng() - 0.5) * 48 * sy, 18 * sy, 228 * sy);
          ctx.lineTo(px, py);
        }
        ctx.stroke();
      }
      sprayDripsAndMist(x0, x1, 20 * sy, 234 * sy, 14, 95, 1.0);
    }

    // --- PANEL 1 (u: 0.185..0.435 -> x: 190..445*sx): Wide wall between UL & breach — dense chaotic layered black/grey street tags ---
    {
      const x0 = 196 * sx;
      const x1 = 440 * sx;
      sprayHalo(x0 + 14 * sx, x1 - 14 * sx, 26 * sy, 212 * sy, 22, 0.34);

      // Faded older mid-grey hollow throw-up underneath
      strokeLayered(
        () => {
          ctx.beginPath();
          ctx.moveTo(x0 + 16 * sx, 152 * sy);
          ctx.bezierCurveTo(x0 + 14 * sx, 46 * sy, x0 + 96 * sx, 38 * sy, x0 + 88 * sx, 146 * sy);
          ctx.quadraticCurveTo(x0 + 52 * sx, 182 * sy, x0 + 16 * sx, 152 * sy);
          ctx.moveTo(x0 + 92 * sx, 162 * sy);
          ctx.bezierCurveTo(x0 + 98 * sx, 56 * sy, x0 + 178 * sx, 54 * sy, x0 + 166 * sx, 158 * sy);
          ctx.moveTo(x0 + 168 * sx, 156 * sy);
          ctx.bezierCurveTo(x0 + 178 * sx, 44 * sy, x1 - 16 * sx, 52 * sy, x1 - 24 * sx, 166 * sy);
        },
        6.2,
        0.22,
        0.54,
        '36, 40, 44',
      );

      // Bold aggressive jagged black wildstyle calligraphy slashes layered on top
      strokeLayered(
        () => {
          ctx.beginPath();
          // Tall crooked angular M/W/A jagged street piece
          ctx.moveTo(x0 + 12 * sx, 182 * sy);
          ctx.lineTo(x0 + 38 * sx, 44 * sy);
          ctx.lineTo(x0 + 62 * sx, 134 * sy);
          ctx.lineTo(x0 + 96 * sx, 38 * sy);
          ctx.lineTo(x0 + 114 * sx, 174 * sy);
          // Sharp crossing crown lightning & hooked tail
          ctx.moveTo(x0 + 104 * sx, 94 * sy);
          ctx.lineTo(x0 + 166 * sx, 62 * sy);
          ctx.lineTo(x0 + 132 * sx, 148 * sy);
          ctx.lineTo(x0 + 194 * sx, 124 * sy);
          // Far-right tall spiked hand-tag
          ctx.moveTo(x0 + 174 * sx, 184 * sy);
          ctx.lineTo(x0 + 192 * sx, 48 * sy);
          ctx.quadraticCurveTo(x1 - 12 * sx, 68 * sy, x0 + 190 * sx, 118 * sy);
          ctx.lineTo(x1 - 10 * sx, 178 * sy);
          // Sweeping double-slash underline
          ctx.moveTo(x0 + 16 * sx, 200 * sy);
          ctx.quadraticCurveTo(x0 + 122 * sx, 176 * sy, x1 - 14 * sx, 198 * sy);
        },
        4.6,
        0.34,
        0.9,
      );

      // Dense chaotic crisscrossing fine marker/aerosol street webbing (bodycam_game.webp!)
      for (let s = 0; s < 20; s++) {
        ctx.strokeStyle = `rgba(16, 20, 24, ${(0.42 + this.rng() * 0.46).toFixed(2)})`;
        ctx.lineWidth = (1.8 + this.rng() * 3.4) * sc;
        let px = x0 + 12 * sx + this.rng() * (x1 - x0 - 24 * sx);
        let py = 22 * sy + this.rng() * 190 * sy;
        ctx.beginPath();
        ctx.moveTo(px, py);
        const segs = 4 + Math.floor(this.rng() * 4);
        for (let k = 0; k < segs; k++) {
          px = THREE.MathUtils.clamp(px + (this.rng() - 0.46) * 74 * sx, x0 + 6 * sx, x1 - 6 * sx);
          py = THREE.MathUtils.clamp(py + (this.rng() - 0.5) * 54 * sy, 16 * sy, 232 * sy);
          ctx.lineTo(px, py);
        }
        ctx.stroke();
      }
      sprayDripsAndMist(x0, x1, 20 * sy, 236 * sy, 24, 150, 1.0);
    }

    // --- PANEL 2 (u: 0.445..0.645 -> x: 456..660*sx): Left of center window — organic dark aerosol calligraphy ---
    {
      const x0 = 462 * sx;
      const x1 = 654 * sx;
      sprayHalo(x0 + 14 * sx, x1 - 14 * sx, 26 * sy, 208 * sy, 16, 0.3);

      // Tall dramatic diagonal street calligraphy strokes & hooked arrows (matching bodycam_game.webp center-left!)
      strokeLayered(
        () => {
          ctx.beginPath();
          // Sweeping tall arched V/N slash
          ctx.moveTo(x0 + 14 * sx, 46 * sy);
          ctx.lineTo(x0 + 48 * sx, 184 * sy);
          ctx.lineTo(x0 + 82 * sx, 54 * sy);
          ctx.bezierCurveTo(x0 + 128 * sx, 34 * sy, x0 + 122 * sx, 134 * sy, x0 + 76 * sx, 128 * sy);
          ctx.lineTo(x0 + 136 * sx, 192 * sy);
          // Spiraling organic script loop on right
          ctx.moveTo(x0 + 114 * sx, 68 * sy);
          ctx.bezierCurveTo(x1 - 12 * sx, 38 * sy, x1 - 8 * sx, 142 * sy, x0 + 126 * sx, 148 * sy);
          ctx.quadraticCurveTo(x1 - 18 * sx, 158 * sy, x1 - 14 * sx, 204 * sy);
          // Expressive arrow flick crossing upper-left
          ctx.moveTo(x0 + 8 * sx, 118 * sy);
          ctx.lineTo(x1 - 18 * sx, 84 * sy);
          ctx.lineTo(x1 - 36 * sx, 72 * sy);
          ctx.moveTo(x1 - 18 * sx, 84 * sy);
          ctx.lineTo(x1 - 34 * sx, 102 * sy);
        },
        4.4,
        0.3,
        0.86,
      );

      for (let s = 0; s < 14; s++) {
        ctx.strokeStyle = `rgba(18, 22, 26, ${(0.38 + this.rng() * 0.44).toFixed(2)})`;
        ctx.lineWidth = (1.6 + this.rng() * 2.8) * sc;
        let px = x0 + 12 * sx + this.rng() * (x1 - x0 - 24 * sx);
        let py = 24 * sy + this.rng() * 185 * sy;
        ctx.beginPath();
        ctx.moveTo(px, py);
        for (let k = 0; k < 4; k++) {
          const cx = THREE.MathUtils.clamp(px + (this.rng() - 0.5) * 62 * sx, x0 + 6 * sx, x1 - 6 * sx);
          const cy = THREE.MathUtils.clamp(py + (this.rng() - 0.5) * 52 * sy, 18 * sy, 230 * sy);
          px = THREE.MathUtils.clamp(px + (this.rng() - 0.45) * 68 * sx, x0 + 6 * sx, x1 - 6 * sx);
          py = THREE.MathUtils.clamp(py + (this.rng() - 0.5) * 54 * sy, 18 * sy, 230 * sy);
          ctx.quadraticCurveTo(cx, cy, px, py);
        }
        ctx.stroke();
      }
      sprayDripsAndMist(x0, x1, 20 * sy, 234 * sy, 18, 120, 0.95);
    }

    // --- PANEL 3 (u: 0.655..0.845 -> x: 670..865*sx): Right of center window — looser, weathered drippy hand-style tag ---
    {
      const x0 = 678 * sx;
      const x1 = 858 * sx;
      sprayHalo(x0 + 12 * sx, x1 - 12 * sx, 38 * sy, 210 * sy, 12, 0.22);

      // Distinctly softer, more weathered cursive/hand-style tag cluster (matches bodycam_game.webp center-right!)
      strokeLayered(
        () => {
          ctx.beginPath();
          // Loose looping upper cursive scrawl
          ctx.moveTo(x0 + 14 * sx, 118 * sy);
          ctx.bezierCurveTo(x0 + 28 * sx, 54 * sy, x0 + 64 * sx, 62 * sy, x0 + 52 * sx, 122 * sy);
          ctx.bezierCurveTo(x0 + 44 * sx, 152 * sy, x0 + 96 * sx, 72 * sy, x0 + 104 * sx, 114 * sy);
          ctx.bezierCurveTo(x0 + 114 * sx, 154 * sy, x0 + 146 * sx, 68 * sy, x1 - 16 * sx, 108 * sy);
          // Lower looser stacked hand-tag signature
          ctx.moveTo(x0 + 24 * sx, 178 * sy);
          ctx.quadraticCurveTo(x0 + 58 * sx, 144 * sy, x0 + 78 * sx, 188 * sy);
          ctx.quadraticCurveTo(x0 + 118 * sx, 148 * sy, x0 + 142 * sx, 194 * sy);
          ctx.lineTo(x1 - 12 * sx, 168 * sy);
        },
        3.8,
        0.22,
        0.64,
        '24, 28, 32',
      );

      for (let s = 0; s < 11; s++) {
        ctx.strokeStyle = `rgba(26, 30, 34, ${(0.28 + this.rng() * 0.36).toFixed(2)})`;
        ctx.lineWidth = (1.6 + this.rng() * 2.5) * sc;
        let px = x0 + 14 * sx + this.rng() * (x1 - x0 - 28 * sx);
        let py = 36 * sy + this.rng() * 170 * sy;
        ctx.beginPath();
        ctx.moveTo(px, py);
        for (let k = 0; k < 4; k++) {
          px = THREE.MathUtils.clamp(px + (this.rng() - 0.42) * 54 * sx, x0 + 6 * sx, x1 - 6 * sx);
          py = THREE.MathUtils.clamp(py + (this.rng() - 0.48) * 44 * sy, 22 * sy, 232 * sy);
          ctx.lineTo(px, py);
        }
        ctx.stroke();
      }
      sprayDripsAndMist(x0, x1, 24 * sy, 236 * sy, 22, 95, 0.72);
    }

    // --- PANEL 4 (u: 0.855..0.995 -> x: 876..1018*sx): Far right near gable — subtle weathered rain streaks & faded ghost tag ---
    {
      const x0 = 882 * sx;
      const x1 = 1014 * sx;
      sprayHalo(x0 + 10 * sx, x1 - 10 * sx, 48 * sy, 200 * sy, 8, 0.16);

      // Subtle faded ghost tag remnant + vertical rainwater weathering streaks
      strokeLayered(
        () => {
          ctx.beginPath();
          ctx.moveTo(x0 + 22 * sx, 152 * sy);
          ctx.quadraticCurveTo(x0 + 52 * sx, 74 * sy, x0 + 78 * sx, 144 * sy);
          ctx.quadraticCurveTo(x0 + 102 * sx, 108 * sy, x1 - 14 * sx, 168 * sy);
          ctx.moveTo(x0 + 18 * sx, 184 * sy);
          ctx.quadraticCurveTo(x0 + 68 * sx, 174 * sy, x1 - 18 * sx, 192 * sy);
        },
        3.4,
        0.16,
        0.46,
        '32, 36, 40',
      );
      for (let i = 0; i < 24; i++) {
        const rx = x0 + 6 * sx + this.rng() * (x1 - x0 - 12 * sx);
        const ry = 10 * sy + this.rng() * 70 * sy;
        const rh = (48 + this.rng() * 140) * sy;
        const rg = ctx.createLinearGradient(0, ry, 0, ry + rh);
        rg.addColorStop(0.0, `rgba(28, 32, 36, ${(0.22 + this.rng() * 0.24).toFixed(2)})`);
        rg.addColorStop(1.0, 'rgba(28, 32, 36, 0.0)');
        ctx.fillStyle = rg;
        ctx.fillRect(rx, ry, (2.2 + this.rng() * 6.5) * sx, rh);
      }
      sprayDripsAndMist(x0, x1, 24 * sy, 234 * sy, 10, 55, 0.52);
    }

    // =========================================================================
    // 2. MID-LEFT BAND (u: 0.005..0.56, y = 256..389*sy -> v = 0.24..0.50):
    //    Strong under-eave & under-porch Contact-AO rainwater grime streaks
    // =========================================================================
    const eaveTop = 256 * sy;
    const eaveH = 133 * sy;
    const eaveW = 574 * sx;
    const eaveBaseGrad = ctx.createLinearGradient(0, eaveTop, 0, eaveTop + eaveH);
    eaveBaseGrad.addColorStop(0.0, 'rgba(22, 26, 30, 0.66)');
    eaveBaseGrad.addColorStop(0.28, 'rgba(30, 34, 38, 0.34)');
    eaveBaseGrad.addColorStop(0.65, 'rgba(36, 40, 44, 0.12)');
    eaveBaseGrad.addColorStop(1.0, 'rgba(36, 40, 44, 0.0)');
    ctx.fillStyle = eaveBaseGrad;
    ctx.fillRect(4 * sx, eaveTop, eaveW, eaveH);

    for (let i = 0; i < 105; i++) {
      const gx = 6 * sx + this.rng() * (eaveW - 12 * sx);
      const gw = (2.5 + this.rng() * 9.5) * sx;
      const gh = (28 + this.rng() * 102) * sy;
      const sg = ctx.createLinearGradient(0, eaveTop, 0, eaveTop + gh);
      sg.addColorStop(0.0, `rgba(24, 28, 32, ${(0.3 + this.rng() * 0.34).toFixed(2)})`);
      sg.addColorStop(1.0, 'rgba(24, 28, 32, 0.0)');
      ctx.fillStyle = sg;
      ctx.fillRect(gx, eaveTop, gw, gh);
    }

    // =========================================================================
    // 3. MID-RIGHT BAND (u: 0.58..0.995, y = 256..389*sy -> v = 0.24..0.50):
    //    FADED WEATHERED DUSTY PALE-GREY AEROSOL "BRUK" GRAFFITI (NO UNDERLINE! bodycam_game.webp!)
    // =========================================================================
    {
      const bx0 = 602 * sx;
      const by0 = 264 * sy;

      const drawBrukPath = (ox = 0, oy = 0): void => {
        const bx = bx0 + 42 * sx + ox;
        const by = by0 + 10 * sy + oy;

        // Crooked hand-sprayed B (loose, slightly tilted street-tag cadence)
        ctx.beginPath();
        ctx.moveTo(bx + 10 * sx, by + 98 * sy);
        ctx.lineTo(bx + 18 * sx, by + 8 * sy);
        ctx.bezierCurveTo(bx + 72 * sx, by + 4 * sy, bx + 70 * sx, by + 48 * sy, bx + 20 * sx, by + 53 * sy);
        ctx.bezierCurveTo(bx + 82 * sx, by + 52 * sy, bx + 78 * sx, by + 96 * sy, bx + 6 * sx, by + 98 * sy);
        ctx.stroke();

        // Crooked hand-sprayed R
        const rx = bx + 84 * sx;
        ctx.beginPath();
        ctx.moveTo(rx + 6 * sx, by + 95 * sy);
        ctx.lineTo(rx + 14 * sx, by + 12 * sy);
        ctx.bezierCurveTo(rx + 66 * sx, by + 6 * sy, rx + 64 * sx, by + 49 * sy, rx + 16 * sx, by + 55 * sy);
        ctx.lineTo(rx + 68 * sx, by + 98 * sy);
        ctx.stroke();

        // Crooked hand-sprayed U
        const ux = bx + 160 * sx;
        ctx.beginPath();
        ctx.moveTo(ux + 12 * sx, by + 18 * sy);
        ctx.lineTo(ux + 7 * sx, by + 78 * sy);
        ctx.quadraticCurveTo(ux + 34 * sx, by + 104 * sy, ux + 60 * sx, by + 76 * sy);
        ctx.lineTo(ux + 66 * sx, by + 14 * sy);
        ctx.stroke();

        // Crooked hand-sprayed K (NO thick underline!)
        const kx = bx + 236 * sx;
        ctx.beginPath();
        ctx.moveTo(kx + 10 * sx, by + 10 * sy);
        ctx.lineTo(kx + 6 * sx, by + 98 * sy);
        ctx.moveTo(kx + 68 * sx, by + 16 * sy);
        ctx.lineTo(kx + 12 * sx, by + 56 * sy);
        ctx.lineTo(kx + 74 * sx, by + 102 * sy);
        ctx.stroke();
      };

      // Soft dusty aerosol overspray mist + faded pale-grey weathered core (ZERO pure white glow!)
      ctx.strokeStyle = 'rgba(162, 170, 160, 0.16)';
      ctx.lineWidth = 11.5 * sc;
      drawBrukPath(0, 0);

      ctx.strokeStyle = 'rgba(176, 182, 174, 0.54)';
      ctx.lineWidth = 5.8 * sc;
      drawBrukPath(0, 0);

      ctx.strokeStyle = 'rgba(186, 192, 184, 0.24)';
      ctx.lineWidth = 2.6 * sc;
      drawBrukPath(1.4 * sx, -1.0 * sy);

      // Soft speckled aerosol overspray along stroke edges & faint weathered paint drips
      for (let d = 0; d < 6; d++) {
        const dx = bx0 + 48 * sx + this.rng() * 305 * sx;
        const dy = by0 + 58 * sy + this.rng() * 38 * sy;
        ctx.fillStyle = `rgba(170, 176, 168, ${(0.14 + this.rng() * 0.16).toFixed(2)})`;
        ctx.fillRect(dx, dy, Math.max(1, 1.8 * sx), (8 + this.rng() * 20) * sy);
      }
      for (let sp = 0; sp < 190; sp++) {
        const sxOff = bx0 + 28 * sx + this.rng() * 348 * sx;
        const syOff = by0 + 4 * sy + this.rng() * 116 * sy;
        ctx.fillStyle = `rgba(174, 180, 172, ${(0.1 + this.rng() * 0.22).toFixed(2)})`;
        ctx.fillRect(sxOff, syOff, Math.max(1, 1.8 * sx), Math.max(1, 1.8 * sy));
      }

      // Subtle chain-link mesh grain breakup & rain-fade scuffs clipped strictly to BRUK sub-rect
      ctx.save();
      ctx.beginPath();
      ctx.rect(596 * sx, 256 * sy, 424 * sx, 134 * sy);
      ctx.clip();
      ctx.globalCompositeOperation = 'destination-out';

      // Fine diagonal chain-link diamond mesh pores breaking up the spray-paint coat
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.26)';
      ctx.lineWidth = Math.max(1, 1.4 * sc);
      const meshStep = Math.max(6, 10 * sc);
      for (let mx = 540 * sx; mx < 1080 * sx; mx += meshStep) {
        ctx.beginPath();
        ctx.moveTo(mx, 256 * sy);
        ctx.lineTo(mx + 134 * sx, 390 * sy);
        ctx.moveTo(mx + 134 * sx, 256 * sy);
        ctx.lineTo(mx, 390 * sy);
        ctx.stroke();
      }
      // Subtle woven fabric micro-grain horizontal lines
      ctx.fillStyle = 'rgba(0, 0, 0, 0.16)';
      for (let my = 258 * sy; my < 389 * sy; my += Math.max(2, 4 * sy)) {
        ctx.fillRect(596 * sx, my, 424 * sx, Math.max(1, 1.1 * sy));
      }
      // Weathered rain-fade & scuff abrasion spots so paint integrates naturally into the tarp
      for (let scf = 0; scf < 26; scf++) {
        const fx = bx0 + 34 * sx + this.rng() * 336 * sx;
        const fy = by0 + 8 * sy + this.rng() * 108 * sy;
        const fr = (6 + this.rng() * 18) * sc;
        const fg = ctx.createRadialGradient(fx, fy, 1 * sc, fx, fy, fr);
        fg.addColorStop(0, `rgba(0, 0, 0, ${(0.16 + this.rng() * 0.24).toFixed(2)})`);
        fg.addColorStop(1, 'rgba(0, 0, 0, 0.0)');
        ctx.fillStyle = fg;
        ctx.fillRect(fx - fr, fy - fr, fr * 2, fr * 2);
      }
      ctx.restore();
    }

    // =========================================================================
    // 4. BOTTOM BAND (y = 400..507*sy -> v = 0.01..0.22): Window-sill vertical rainwater drip stains
    // =========================================================================
    const sillTop = 400 * sy;
    for (let i = 0; i < 86; i++) {
      const cornerBias = this.rng();
      let gx: number;
      if (cornerBias < 0.36) {
        gx = (16 + this.rng() * 185) * sx;
      } else if (cornerBias < 0.72) {
        gx = w - (201 - this.rng() * 185) * sx;
      } else {
        gx = (32 + this.rng() * 960) * sx;
      }
      const gw = (5 + this.rng() * 16) * sx;
      const gh = (22 + this.rng() * 84) * sy;
      const sg = ctx.createLinearGradient(0, sillTop, 0, sillTop + gh);
      sg.addColorStop(0.0, `rgba(28, 32, 36, ${(0.28 + this.rng() * 0.34).toFixed(2)})`);
      sg.addColorStop(1.0, 'rgba(28, 32, 36, 0.0)');
      ctx.fillStyle = sg;
      ctx.fillRect(gx, sillTop, gw, gh);
    }

    const tex = this.trackTex(new THREE.CanvasTexture(canvas));
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.generateMipmaps = true;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.needsUpdate = true;
    return tex;
  }

  /**
   * Soft dark rounded-radial Contact-AO shadow decal texture (128x128)
   * shared by ALL ground barriers, sandbag nests, crates, barrels, JLTV & foundation!
   */
  private buildContactAoTexture(): THREE.CanvasTexture {
    const size = 128;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;
    const img = ctx.createImageData(size, size);
    const data = img.data;

    for (let y = 0; y < size; y++) {
      const ny = (y / (size - 1)) * 2 - 1;
      for (let x = 0; x < size; x++) {
        const nx = (x / (size - 1)) * 2 - 1;
        // Super-ellipse distance (p = 2.6) gives crisp grounding for both boxes & round drums/wheels!
        const d = Math.pow(Math.pow(Math.abs(nx), 2.6) + Math.pow(Math.abs(ny), 2.6), 1 / 2.6);
        const alpha = THREE.MathUtils.clamp(1.0 - THREE.MathUtils.smoothstep(d, 0.32, 0.98), 0, 1);
        const o = (y * size + x) * 4;
        data[o] = 255;
        data[o + 1] = 255;
        data[o + 2] = 255;
        data[o + 3] = Math.round(alpha * alpha * 255);
      }
    }
    ctx.putImageData(img, 0, 0);

    const tex = this.trackTex(new THREE.CanvasTexture(canvas));
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.generateMipmaps = true;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.needsUpdate = true;
    return tex;
  }
}
