import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { EventBus } from '../core/EventBus';
import {
  COMPOUND_BOUNDS,
  type DestructiblePropSpec,
  type StaticColliderSpec,
  type SurfaceMaterialType,
} from '../types/contracts';
import { disposeObject3D } from '../utils/dispose';

const FIXED_TIMESTEP = 1 / 60;
const MAX_FRAME_DELTA = 0.05;
const GRAVITY_Y = -18.5;

const PLAYER_RADIUS = 0.36;
const PLAYER_HALF_HEIGHT_STAND = 0.52;
const PLAYER_HALF_HEIGHT_CROUCH = 0.26;
const CONTROLLER_OFFSET = 0.04;

const GRENADE_RADIUS = 0.1;
const GRENADE_FUSE_SECONDS = 2.2;
const GRENADE_EXPLOSION_RADIUS = 7.5;
const DEBRIS_LIFETIME_SECONDS = 4.5;
const MAX_ACTIVE_DEBRIS = 48;

// 16-bit membership / filter collision groups for Rapier InteractionGroups
const GROUP_STATIC = 0x0001;
const GROUP_PLAYER = 0x0002;
const GROUP_GRENADE = 0x0004;
const GROUP_DEBRIS = 0x0008;
const GROUP_SENSOR = 0x0010;

function makeInteractionGroups(membership: number, filter: number): number {
  return ((membership & 0xffff) << 16) | (filter & 0xffff);
}

interface ActiveGrenade {
  body: RAPIER.RigidBody;
  collider: RAPIER.Collider;
  mesh: THREE.Group;
  ledMat: THREE.MeshBasicMaterial;
  scene: THREE.Scene;
  fuseElapsed: number;
  bounceCooldown: number;
  prevVel: THREE.Vector3;
}

interface ActiveDebris {
  body: RAPIER.RigidBody;
  mesh: THREE.Mesh;
  scene: THREE.Scene;
  baseScale: THREE.Vector3;
  age: number;
  maxAge: number;
}

interface SensorEntry {
  id: string;
  collider: RAPIER.Collider;
  position: THREE.Vector3;
  radius: number;
  playerOverlapping: boolean;
}

export interface PhysicsDiagnostics {
  engine: string;
  timestep: number;
  bodies: number;
  colliders: number;
  dynamicBodies: number;
  sensors: number;
}

export class PhysicsWorld {
  private readonly world: RAPIER.World;
  private readonly eventQueue: RAPIER.EventQueue;
  private readonly events: EventBus;
  private readonly rng: () => number;

  private readonly characterController: RAPIER.KinematicCharacterController;
  private readonly playerBody: RAPIER.RigidBody;
  private readonly playerCollider: RAPIER.Collider;
  private playerCrouching = false;
  private lastGroundSurface: SurfaceMaterialType = 'gravel';

  private readonly colliderSurfaces = new Map<number, SurfaceMaterialType>();
  private readonly staticColliders = new Map<string, RAPIER.Collider>();
  private readonly destructibleColliders = new Map<string, RAPIER.Collider>();
  private readonly sensors = new Map<string, SensorEntry>();
  private readonly sensorHandleToId = new Map<number, string>();

  private readonly activeGrenades: ActiveGrenade[] = [];
  private readonly activeDebris: ActiveDebris[] = [];

  private readonly sharedDebrisGeo: THREE.BoxGeometry;
  private readonly debrisMaterials = new Map<number, THREE.MeshStandardMaterial>();

  private accumulator = 0;
  private disposed = false;

  private readonly tmpVecA = new THREE.Vector3();
  private readonly tmpVecB = new THREE.Vector3();

  private constructor(events: EventBus, rng: () => number) {
    this.events = events;
    this.rng = rng;

    this.world = new RAPIER.World({ x: 0, y: GRAVITY_Y, z: 0 });
    this.world.timestep = FIXED_TIMESTEP;
    this.world.maxCcdSubsteps = 2;
    this.eventQueue = new RAPIER.EventQueue(true);

    // Kinematic character controller tuned for snappy Call of Duty traversal
    this.characterController = this.world.createCharacterController(CONTROLLER_OFFSET);
    this.characterController.setUp({ x: 0, y: 1, z: 0 });
    this.characterController.setSlideEnabled(true);
    this.characterController.enableAutostep(0.55, 0.22, true);
    this.characterController.enableSnapToGround(0.35);
    this.characterController.setMaxSlopeClimbAngle((50 * Math.PI) / 180);
    this.characterController.setMinSlopeSlideAngle((58 * Math.PI) / 180);
    this.characterController.setNormalNudgeFactor(0.002);

    const initialCenterY = PLAYER_HALF_HEIGHT_STAND + PLAYER_RADIUS + CONTROLLER_OFFSET;
    const playerBodyDesc = RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(
      0,
      initialCenterY,
      18.5,
    );
    this.playerBody = this.world.createRigidBody(playerBodyDesc);

    const playerColliderDesc = RAPIER.ColliderDesc.capsule(
      PLAYER_HALF_HEIGHT_STAND,
      PLAYER_RADIUS,
    )
      .setFriction(0.0)
      .setRestitution(0.0)
      .setCollisionGroups(makeInteractionGroups(GROUP_PLAYER, GROUP_STATIC | GROUP_SENSOR))
      .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS)
      .setActiveCollisionTypes(RAPIER.ActiveCollisionTypes.ALL);
    this.playerCollider = this.world.createCollider(playerColliderDesc, this.playerBody);

    this.sharedDebrisGeo = new THREE.BoxGeometry(1, 1, 1);
  }

  static async create(events: EventBus, rng: () => number): Promise<PhysicsWorld> {
    await RAPIER.init();
    return new PhysicsWorld(events, rng);
  }

  addStaticColliders(specs: StaticColliderSpec[]): void {
    if (this.disposed) return;

    const staticGroups = makeInteractionGroups(
      GROUP_STATIC,
      GROUP_STATIC | GROUP_PLAYER | GROUP_GRENADE | GROUP_DEBRIS,
    );

    for (const spec of specs) {
      if (this.staticColliders.has(spec.id)) {
        const existing = this.staticColliders.get(spec.id);
        if (existing && existing.isValid()) {
          this.colliderSurfaces.delete(existing.handle);
          this.world.removeCollider(existing, false);
        }
      }

      const desc = RAPIER.ColliderDesc.cuboid(
        Math.max(0.01, spec.hx),
        Math.max(0.01, spec.hy),
        Math.max(0.01, spec.hz),
      )
        .setTranslation(spec.x, spec.y, spec.z)
        .setFriction(spec.isRamp ? 0.45 : 0.72)
        .setRestitution(0.18)
        .setCollisionGroups(staticGroups);

      if (spec.rotY && Math.abs(spec.rotY) > 1e-5) {
        const half = spec.rotY * 0.5;
        desc.setRotation({ x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) });
      }

      const collider = this.world.createCollider(desc);
      this.staticColliders.set(spec.id, collider);
      this.colliderSurfaces.set(collider.handle, spec.surface);
    }

    this.syncBroadphase();
  }

  registerDestructible(spec: DestructiblePropSpec): void {
    if (this.disposed) return;
    this.removeDestructibleCollider(spec.id);

    const desc = RAPIER.ColliderDesc.cuboid(
      Math.max(0.05, spec.hx),
      Math.max(0.05, spec.hy),
      Math.max(0.05, spec.hz),
    )
      .setTranslation(spec.x, spec.y, spec.z)
      .setFriction(0.65)
      .setRestitution(0.22)
      .setCollisionGroups(
        makeInteractionGroups(
          GROUP_STATIC,
          GROUP_STATIC | GROUP_PLAYER | GROUP_GRENADE | GROUP_DEBRIS,
        ),
      );

    const collider = this.world.createCollider(desc);
    this.destructibleColliders.set(spec.id, collider);
    this.colliderSurfaces.set(collider.handle, spec.surface);
    this.syncBroadphase();
  }

  removeDestructibleCollider(id: string): void {
    if (this.disposed) return;
    const collider = this.destructibleColliders.get(id);
    if (!collider) return;
    this.destructibleColliders.delete(id);
    this.colliderSurfaces.delete(collider.handle);
    if (collider.isValid()) {
      this.world.removeCollider(collider, true);
      this.syncBroadphase();
    }
  }

  spawnFragGrenade(origin: THREE.Vector3, velocity: THREE.Vector3, scene: THREE.Scene): void {
    if (this.disposed) return;

    const bodyDesc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(origin.x, origin.y, origin.z)
      .setLinvel(velocity.x, velocity.y, velocity.z)
      .setAngvel({
        x: (this.rng() - 0.5) * 14,
        y: (this.rng() - 0.5) * 10,
        z: (this.rng() - 0.5) * 14,
      })
      .setCcdEnabled(true)
      .setLinearDamping(0.16)
      .setAngularDamping(0.32);

    const body = this.world.createRigidBody(bodyDesc);
    const colliderDesc = RAPIER.ColliderDesc.ball(GRENADE_RADIUS)
      .setRestitution(0.36)
      .setFriction(0.55)
      .setDensity(2.4)
      .setCollisionGroups(makeInteractionGroups(GROUP_GRENADE, GROUP_STATIC | GROUP_GRENADE))
      .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS);
    const collider = this.world.createCollider(colliderDesc, body);

    const { group, ledMat } = this.buildFragGrenadeMesh();
    group.position.copy(origin);
    scene.add(group);

    this.activeGrenades.push({
      body,
      collider,
      mesh: group,
      ledMat,
      scene,
      fuseElapsed: 0,
      bounceCooldown: 0.04,
      prevVel: velocity.clone(),
    });
  }

  spawnDebrisBurst(
    origin: THREE.Vector3,
    count: number,
    colorHex: number,
    scene: THREE.Scene,
  ): void {
    if (this.disposed) return;

    const safeCount = Math.min(Math.max(1, Math.floor(count)), 24);
    const material = this.getDebrisMaterial(colorHex);
    const debrisGroups = makeInteractionGroups(GROUP_DEBRIS, GROUP_STATIC | GROUP_DEBRIS);

    for (let i = 0; i < safeCount; i += 1) {
      if (this.activeDebris.length >= MAX_ACTIVE_DEBRIS) {
        this.removeDebrisAt(0);
      }

      const sx = 0.09 + this.rng() * 0.19;
      const sy = 0.03 + this.rng() * 0.065;
      const sz = 0.05 + this.rng() * 0.11;

      const angle = this.rng() * Math.PI * 2;
      const radialDist = 0.08 + this.rng() * 0.35;
      const spawnX = origin.x + Math.cos(angle) * radialDist;
      const spawnY = origin.y + 0.08 + this.rng() * 0.36;
      const spawnZ = origin.z + Math.sin(angle) * radialDist;

      const horizSpeed = 2.4 + this.rng() * 6.8;
      const upSpeed = 2.6 + this.rng() * 6.4;

      const bodyDesc = RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(spawnX, spawnY, spawnZ)
        .setLinvel(Math.cos(angle) * horizSpeed, upSpeed, Math.sin(angle) * horizSpeed)
        .setAngvel({
          x: (this.rng() - 0.5) * 18,
          y: (this.rng() - 0.5) * 18,
          z: (this.rng() - 0.5) * 18,
        })
        .setLinearDamping(0.22)
        .setAngularDamping(0.35);

      const body = this.world.createRigidBody(bodyDesc);
      const colliderDesc = RAPIER.ColliderDesc.cuboid(sx * 0.5, sy * 0.5, sz * 0.5)
        .setRestitution(0.32)
        .setFriction(0.62)
        .setDensity(1.4)
        .setCollisionGroups(debrisGroups);
      this.world.createCollider(colliderDesc, body);

      const mesh = new THREE.Mesh(this.sharedDebrisGeo, material);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.scale.set(sx, sy, sz);
      mesh.position.set(spawnX, spawnY, spawnZ);
      scene.add(mesh);

      this.activeDebris.push({
        body,
        mesh,
        scene,
        baseScale: new THREE.Vector3(sx, sy, sz),
        age: 0,
        maxAge: DEBRIS_LIFETIME_SECONDS + (this.rng() - 0.5) * 0.8,
      });
    }
  }

  moveCharacter(
    currentPos: THREE.Vector3,
    desiredDelta: THREE.Vector3,
    crouching: boolean,
  ): { position: THREE.Vector3; grounded: boolean } {
    if (this.disposed) {
      return { position: currentPos.clone().add(desiredDelta), grounded: true };
    }

    // Prevent standing up directly into low ceilings/overhangs
    let effectiveCrouch = crouching;
    if (!crouching && this.playerCrouching && !this.hasStandingHeadroom(currentPos)) {
      effectiveCrouch = true;
    }

    if (effectiveCrouch !== this.playerCrouching) {
      this.playerCrouching = effectiveCrouch;
      const nextHalf = effectiveCrouch ? PLAYER_HALF_HEIGHT_CROUCH : PLAYER_HALF_HEIGHT_STAND;
      this.playerCollider.setHalfHeight(nextHalf);
    }

    const halfHeight = this.playerCrouching
      ? PLAYER_HALF_HEIGHT_CROUCH
      : PLAYER_HALF_HEIGHT_STAND;
    const feetToCenter = halfHeight + PLAYER_RADIUS + CONTROLLER_OFFSET;
    const safeStartFeetY = currentPos.y < -0.05 ? 0 : currentPos.y;
    const startCenterY = safeStartFeetY + feetToCenter;

    // Anchor capsule at current player feet before computing swept movement
    this.playerBody.setTranslation({ x: currentPos.x, y: startCenterY, z: currentPos.z }, true);
    this.world.propagateModifiedBodyPositionsToColliders();

    this.characterController.computeColliderMovement(
      this.playerCollider,
      { x: desiredDelta.x, y: desiredDelta.y, z: desiredDelta.z },
      RAPIER.QueryFilterFlags.EXCLUDE_SENSORS,
      makeInteractionGroups(GROUP_PLAYER, GROUP_STATIC),
    );

    const corrected = this.characterController.computedMovement();
    const grounded = this.characterController.computedGrounded();

    // Inspect contact normals to identify ground material for footsteps
    const collisionCount = this.characterController.numComputedCollisions();
    for (let i = 0; i < collisionCount; i += 1) {
      const col = this.characterController.computedCollision(i);
      if (col && col.collider && col.normal1.y > 0.55) {
        const surf = this.colliderSurfaces.get(col.collider.handle);
        if (surf) {
          this.lastGroundSurface = surf;
        }
      }
    }

    let nextX = currentPos.x + corrected.x;
    let nextCenterY = startCenterY + corrected.y;
    let nextZ = currentPos.z + corrected.z;

    // Perimeter safety bounds so the operator can never escape the compound
    const minX = COMPOUND_BOUNDS.minX + PLAYER_RADIUS;
    const maxX = COMPOUND_BOUNDS.maxX - PLAYER_RADIUS;
    const minZ = COMPOUND_BOUNDS.minZ + PLAYER_RADIUS;
    const maxZ = COMPOUND_BOUNDS.maxZ - PLAYER_RADIUS;
    nextX = THREE.MathUtils.clamp(nextX, minX, maxX);
    nextZ = THREE.MathUtils.clamp(nextZ, minZ, maxZ);

    let nextFeetY = nextCenterY - feetToCenter;
    let finalGrounded = grounded;

    // Unconditional courtyard floor safety clamp so the player can NEVER fall under y = 0
    // even on frame 1 or during instant state teleports.
    if (nextFeetY < -0.05) {
      nextFeetY = 0;
      nextCenterY = feetToCenter;
      finalGrounded = true;
      this.lastGroundSurface = 'gravel';
    }

    this.playerBody.setNextKinematicTranslation({ x: nextX, y: nextCenterY, z: nextZ });
    this.playerBody.setTranslation({ x: nextX, y: nextCenterY, z: nextZ }, true);
    this.world.propagateModifiedBodyPositionsToColliders();

    return {
      position: new THREE.Vector3(nextX, nextFeetY, nextZ),
      grounded: finalGrounded,
    };
  }

  teleportCharacter(feetPos: THREE.Vector3, crouching: boolean): void {
    if (this.disposed) return;
    if (crouching !== this.playerCrouching) {
      this.playerCrouching = crouching;
      this.playerCollider.setHalfHeight(
        crouching ? PLAYER_HALF_HEIGHT_CROUCH : PLAYER_HALF_HEIGHT_STAND,
      );
    }
    const halfHeight = this.playerCrouching
      ? PLAYER_HALF_HEIGHT_CROUCH
      : PLAYER_HALF_HEIGHT_STAND;
    const safeFeetY = Math.max(0, feetPos.y);
    const centerY = safeFeetY + halfHeight + PLAYER_RADIUS + CONTROLLER_OFFSET;
    const target = { x: feetPos.x, y: centerY, z: feetPos.z };
    this.playerBody.setTranslation(target, true);
    this.playerBody.setNextKinematicTranslation(target);
    this.world.propagateModifiedBodyPositionsToColliders();
  }

  resolveSafeSpawn(candidate: THREE.Vector3, extraClearance = 0.24): THREE.Vector3 | null {
    if (this.disposed) return null;

    if (
      candidate.x < COMPOUND_BOUNDS.minX + 1.4 ||
      candidate.x > COMPOUND_BOUNDS.maxX - 1.4 ||
      candidate.z < COMPOUND_BOUNDS.minZ + 1.4 ||
      candidate.z > COMPOUND_BOUNDS.maxZ - 1.4
    ) {
      return null;
    }

    const staticGroupFilter = makeInteractionGroups(GROUP_PLAYER, GROUP_STATIC);
    const groundRay = new RAPIER.Ray(
      { x: candidate.x, y: candidate.y + 1.1, z: candidate.z },
      { x: 0, y: -1, z: 0 },
    );
    const hit = this.world.castRayAndGetNormal(
      groundRay,
      2.0,
      true,
      RAPIER.QueryFilterFlags.EXCLUDE_SENSORS,
      staticGroupFilter,
    );
    if (!hit || hit.timeOfImpact <= 0.05 || hit.normal.y < 0.85) {
      return null;
    }

    const groundY = candidate.y + 1.1 - hit.timeOfImpact;
    if (Math.abs(groundY - candidate.y) > 0.65 || groundY < -0.05) {
      return null;
    }

    // Require 4-corner foot support so players never spawn dangling off edges or railings
    const cornerOffsets: ReadonlyArray<[number, number]> = [
      [-0.32, -0.32],
      [0.32, -0.32],
      [-0.32, 0.32],
      [0.32, 0.32],
    ];
    for (const [ox, oz] of cornerOffsets) {
      const cornerHit = this.world.castRayAndGetNormal(
        new RAPIER.Ray({ x: candidate.x + ox, y: groundY + 0.35, z: candidate.z + oz }, { x: 0, y: -1, z: 0 }),
        0.65,
        true,
        RAPIER.QueryFilterFlags.EXCLUDE_SENSORS,
        staticGroupFilter,
      );
      if (!cornerHit || cornerHit.timeOfImpact <= 0.01 || cornerHit.normal.y < 0.75) {
        return null;
      }
    }

    // Check padded standing capsule clearance against walls, barriers, vehicles, containers
    const checkRadius = PLAYER_RADIUS + extraClearance;
    const bottomY = groundY + 0.22;
    const topY = groundY + 1.92;
    const capsuleHalfHeight = Math.max(0.05, (topY - bottomY) * 0.5 - checkRadius);
    const centerY = (bottomY + topY) * 0.5;
    const overlap = this.world.intersectionWithShape(
      { x: candidate.x, y: centerY, z: candidate.z },
      { x: 0, y: 0, z: 0, w: 1 },
      new RAPIER.Capsule(capsuleHalfHeight, checkRadius),
      RAPIER.QueryFilterFlags.EXCLUDE_SENSORS,
      staticGroupFilter,
    );
    if (overlap !== null) {
      return null;
    }

    const snappedPos = new THREE.Vector3(candidate.x, groundY, candidate.z);
    if (!this.hasStandingHeadroom(snappedPos)) {
      return null;
    }

    return snappedPos;
  }

  getLastGroundSurface(): SurfaceMaterialType {
    return this.lastGroundSurface;
  }

  createSensorVolume(id: string, pos: THREE.Vector3, radius: number): void {
    if (this.disposed) return;
    this.removeSensorVolume(id);

    const safeRadius = Math.max(0.15, radius);
    const desc = RAPIER.ColliderDesc.ball(safeRadius)
      .setTranslation(pos.x, pos.y, pos.z)
      .setSensor(true)
      .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS)
      .setActiveCollisionTypes(RAPIER.ActiveCollisionTypes.ALL)
      .setCollisionGroups(makeInteractionGroups(GROUP_SENSOR, GROUP_PLAYER));

    const collider = this.world.createCollider(desc);
    this.sensors.set(id, {
      id,
      collider,
      position: pos.clone(),
      radius: safeRadius,
      playerOverlapping: false,
    });
    this.sensorHandleToId.set(collider.handle, id);
    this.syncBroadphase();
  }

  removeSensorVolume(id: string): void {
    if (this.disposed) return;
    const existing = this.sensors.get(id);
    if (!existing) return;
    this.sensors.delete(id);
    this.sensorHandleToId.delete(existing.collider.handle);
    if (existing.collider.isValid()) {
      this.world.removeCollider(existing.collider, false);
    }
  }

  isPointInsideSensor(id: string, point: THREE.Vector3): boolean {
    const sensor = this.sensors.get(id);
    if (!sensor) return false;
    const dx = point.x - sensor.position.x;
    const dz = point.z - sensor.position.z;
    const dy = Math.abs(point.y - sensor.position.y);
    const withinHorizontal = dx * dx + dz * dz <= sensor.radius * sensor.radius;
    const withinVertical = dy <= Math.max(sensor.radius + 0.5, 2.2);
    return (withinHorizontal && withinVertical) || sensor.playerOverlapping;
  }

  step(delta: number): void {
    if (this.disposed) return;

    const clamped = Math.min(Math.max(delta, 0), MAX_FRAME_DELTA);
    this.accumulator += clamped;

    while (this.accumulator >= FIXED_TIMESTEP) {
      this.world.timestep = FIXED_TIMESTEP;
      this.world.step(this.eventQueue);
      this.processCollisionEvents();
      this.stepGrenades(FIXED_TIMESTEP);
      this.stepDebris(FIXED_TIMESTEP);
      this.accumulator -= FIXED_TIMESTEP;
    }

    this.syncDynamicMeshes();
  }

  getDiagnostics(): PhysicsDiagnostics {
    if (this.disposed) {
      return {
        engine: '@dimforge/rapier3d-compat',
        timestep: FIXED_TIMESTEP,
        bodies: 0,
        colliders: 0,
        dynamicBodies: 0,
        sensors: 0,
      };
    }
    return {
      engine: '@dimforge/rapier3d-compat',
      timestep: FIXED_TIMESTEP,
      bodies: this.world.bodies.len(),
      colliders: this.world.colliders.len(),
      dynamicBodies: this.activeGrenades.length + this.activeDebris.length,
      sensors: this.sensors.size,
    };
  }

  resetDynamic(scene: THREE.Scene): void {
    if (this.disposed) return;

    for (let i = this.activeGrenades.length - 1; i >= 0; i -= 1) {
      this.removeGrenadeAt(i, scene);
    }
    for (let i = this.activeDebris.length - 1; i >= 0; i -= 1) {
      this.removeDebrisAt(i, scene);
    }
    for (const sensor of this.sensors.values()) {
      sensor.playerOverlapping = false;
    }
    this.accumulator = 0;
  }

  dispose(scene: THREE.Scene): void {
    if (this.disposed) return;
    this.resetDynamic(scene);

    this.sharedDebrisGeo.dispose();
    for (const mat of this.debrisMaterials.values()) {
      mat.dispose();
    }
    this.debrisMaterials.clear();

    this.staticColliders.clear();
    this.destructibleColliders.clear();
    this.colliderSurfaces.clear();
    this.sensors.clear();
    this.sensorHandleToId.clear();

    this.eventQueue.free();
    this.world.free();
    this.disposed = true;
  }

  private syncBroadphase(): void {
    this.world.timestep = 0;
    this.world.step(this.eventQueue);
    this.world.timestep = FIXED_TIMESTEP;
    this.processCollisionEvents();
  }

  private hasStandingHeadroom(feetPos: THREE.Vector3): boolean {
    const rayOrigin = { x: feetPos.x, y: feetPos.y + 0.95, z: feetPos.z };
    const rayDir = { x: 0, y: 1, z: 0 };
    const ray = new RAPIER.Ray(rayOrigin, rayDir);
    const hit = this.world.castRay(
      ray,
      0.88,
      true,
      RAPIER.QueryFilterFlags.EXCLUDE_SENSORS,
      makeInteractionGroups(GROUP_PLAYER, GROUP_STATIC),
    );
    return hit === null;
  }

  private processCollisionEvents(): void {
    const playerHandle = this.playerCollider.handle;
    this.eventQueue.drainCollisionEvents((h1, h2, started) => {
      if (h1 === playerHandle || h2 === playerHandle) {
        const other = h1 === playerHandle ? h2 : h1;
        const sensorId = this.sensorHandleToId.get(other);
        if (sensorId) {
          const entry = this.sensors.get(sensorId);
          if (entry) {
            entry.playerOverlapping = started;
          }
        }
      }
    });
  }

  private stepGrenades(dt: number): void {
    for (let i = this.activeGrenades.length - 1; i >= 0; i -= 1) {
      const g = this.activeGrenades[i];
      g.fuseElapsed += dt;
      g.bounceCooldown = Math.max(0, g.bounceCooldown - dt);

      const lv = g.body.linvel();
      this.tmpVecA.set(lv.x, lv.y, lv.z);
      const dv = this.tmpVecA.distanceTo(g.prevVel);

      // Detect crisp physical bounce reflection
      const reflectedY = g.prevVel.y < -1.1 && this.tmpVecA.y > -0.15;
      if (g.bounceCooldown <= 0 && (dv > 2.25 || reflectedY)) {
        const t = g.body.translation();
        this.tmpVecB.set(t.x, t.y, t.z);
        this.events.emit('grenade:bounce', {
          position: this.tmpVecB.clone(),
          speed: Math.max(dv, Math.abs(g.prevVel.y)),
        });
        g.bounceCooldown = 0.1;
      }

      g.prevVel.copy(this.tmpVecA);

      if (g.fuseElapsed >= GRENADE_FUSE_SECONDS) {
        const t = g.body.translation();
        const blastPos = new THREE.Vector3(t.x, Math.max(0.12, t.y), t.z);
        this.removeGrenadeAt(i);
        this.events.emit('explosion', {
          position: blastPos,
          radius: GRENADE_EXPLOSION_RADIUS,
          intensity: 1.0,
          source: 'grenade',
        });
      }
    }
  }

  private stepDebris(dt: number): void {
    for (let i = this.activeDebris.length - 1; i >= 0; i -= 1) {
      const d = this.activeDebris[i];
      d.age += dt;
      if (d.age >= d.maxAge) {
        this.removeDebrisAt(i);
      }
    }
  }

  private syncDynamicMeshes(): void {
    for (const g of this.activeGrenades) {
      const t = g.body.translation();
      const r = g.body.rotation();
      g.mesh.position.set(t.x, t.y, t.z);
      g.mesh.quaternion.set(r.x, r.y, r.z, r.w);

      // Blinking fuse micro-LED accelerates as detonation approaches
      const progress = Math.min(1, g.fuseElapsed / GRENADE_FUSE_SECONDS);
      const blinkFreq = 4.5 + progress * progress * 16.0;
      const blinkOn = Math.sin(g.fuseElapsed * blinkFreq * Math.PI * 2) > 0;
      g.ledMat.color.setHex(blinkOn ? 0xff2218 : 0x3b0806);
    }

    for (const d of this.activeDebris) {
      const t = d.body.translation();
      const r = d.body.rotation();
      d.mesh.position.set(t.x, t.y, t.z);
      d.mesh.quaternion.set(r.x, r.y, r.z, r.w);

      const remaining = d.maxAge - d.age;
      if (remaining < 0.65) {
        const k = Math.max(0.01, remaining / 0.65);
        d.mesh.scale.copy(d.baseScale).multiplyScalar(k);
      }
    }
  }

  private removeGrenadeAt(index: number, fallbackScene?: THREE.Scene): void {
    const g = this.activeGrenades[index];
    if (!g) return;
    this.activeGrenades.splice(index, 1);

    if (g.body.isValid()) {
      this.world.removeRigidBody(g.body);
    }
    const targetScene = g.scene ?? fallbackScene;
    if (targetScene) {
      targetScene.remove(g.mesh);
    }
    disposeObject3D(g.mesh);
  }

  private removeDebrisAt(index: number, fallbackScene?: THREE.Scene): void {
    const d = this.activeDebris[index];
    if (!d) return;
    this.activeDebris.splice(index, 1);

    if (d.body.isValid()) {
      this.world.removeRigidBody(d.body);
    }
    const targetScene = d.scene ?? fallbackScene;
    if (targetScene) {
      targetScene.remove(d.mesh);
    }
  }

  private getDebrisMaterial(colorHex: number): THREE.MeshStandardMaterial {
    let mat = this.debrisMaterials.get(colorHex);
    if (!mat) {
      mat = new THREE.MeshStandardMaterial({
        color: colorHex,
        roughness: 0.78,
        metalness: 0.16,
      });
      this.debrisMaterials.set(colorHex, mat);
    }
    return mat;
  }

  private buildFragGrenadeMesh(): { group: THREE.Group; ledMat: THREE.MeshBasicMaterial } {
    const group = new THREE.Group();

    const bodyMat = new THREE.MeshStandardMaterial({
      color: 0x3b4730,
      roughness: 0.56,
      metalness: 0.3,
    });
    const metalMat = new THREE.MeshStandardMaterial({
      color: 0x2a2d30,
      roughness: 0.42,
      metalness: 0.78,
    });
    const ringMat = new THREE.MeshStandardMaterial({
      color: 0xb7b9b0,
      roughness: 0.3,
      metalness: 0.85,
    });
    const ledMat = new THREE.MeshBasicMaterial({ color: 0xff2218 });

    // M67 ovoid steel fragmentation body
    const shell = new THREE.Mesh(new THREE.SphereGeometry(0.066, 12, 10), bodyMat);
    shell.scale.set(1.0, 1.12, 1.0);
    shell.castShadow = true;
    group.add(shell);

    // Equatorial crimp seam band
    const band = new THREE.Mesh(new THREE.TorusGeometry(0.065, 0.005, 6, 16), metalMat);
    band.rotation.x = Math.PI * 0.5;
    group.add(band);

    // Top fuse neck & striker block
    const fuseNeck = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.025, 0.036, 10), metalMat);
    fuseNeck.position.y = 0.082;
    group.add(fuseNeck);

    const striker = new THREE.Mesh(new THREE.BoxGeometry(0.034, 0.022, 0.026), metalMat);
    striker.position.set(0.008, 0.104, 0);
    group.add(striker);

    // Curved safety spoon lever along flank
    const spoon = new THREE.Mesh(new THREE.BoxGeometry(0.012, 0.088, 0.018), bodyMat);
    spoon.position.set(0.058, 0.048, 0);
    spoon.rotation.z = -0.24;
    group.add(spoon);

    // Pull-pin eyelet
    const pinRing = new THREE.Mesh(new THREE.TorusGeometry(0.016, 0.0028, 6, 12), ringMat);
    pinRing.position.set(-0.024, 0.105, 0);
    pinRing.rotation.y = Math.PI * 0.35;
    group.add(pinRing);

    // Blinking red fuse micro-LED beacon
    const led = new THREE.Mesh(new THREE.SphereGeometry(0.012, 8, 8), ledMat);
    led.position.set(0, 0.122, 0);
    group.add(led);

    return { group, ledMat };
  }
}
