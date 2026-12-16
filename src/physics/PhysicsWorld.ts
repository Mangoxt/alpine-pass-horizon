import RAPIER from '@dimforge/rapier3d-compat';
import type {
  CarMetrics,
  RoadPoint,
  SurfaceType,
  TerrainPhysicsData,
} from '../types/game';
import {
  SuspensionVehicle,
  type SurfaceLookupFn,
  type VehicleConfig,
} from './SuspensionVehicle';

export const FIXED_DT = 1 / 60;
export const MAX_FRAME_DT = 0.05;
export const MAX_SUBSTEPS = 4;

let rapierInitPromise: Promise<void> | null = null;

function ensureRapierInitialized(): Promise<void> {
  if (!rapierInitPromise) {
    rapierInitPromise = RAPIER.init();
  }
  return rapierInitPromise;
}

const DEFAULT_SURFACE_FN: SurfaceLookupFn = () => 'asphalt';

/**
 * Shared Rapier physics world managing static terrain/guardrail colliders and
 * multiple independent raycast-suspension vehicles with fixed-step interpolation.
 */
export class PhysicsWorld {
  public readonly world: RAPIER.World;
  public readonly fixedDt = FIXED_DT;

  private readonly getSurfaceAtFn: SurfaceLookupFn;
  private readonly vehicles: SuspensionVehicle[] = [];
  private readonly staticColliders: RAPIER.Collider[] = [];

  private accumulator = 0;
  private disposed = false;

  private constructor(world: RAPIER.World, getSurfaceAt: SurfaceLookupFn) {
    this.world = world;
    this.getSurfaceAtFn = getSurfaceAt;
  }

  public static async create(
    terrainPhysicsData: TerrainPhysicsData,
    getSurfaceAt: SurfaceLookupFn = DEFAULT_SURFACE_FN
  ): Promise<PhysicsWorld> {
    await ensureRapierInitialized();

    const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    world.timestep = FIXED_DT;
    world.numSolverIterations = 4;
    world.numInternalPgsIterations = 1;

    const instance = new PhysicsWorld(world, getSurfaceAt);

    // Unified static terrain / road / bridge / tunnel trimesh collider
    if (
      terrainPhysicsData.vertices.length > 0 &&
      terrainPhysicsData.indices.length > 0
    ) {
      const groundDesc = RAPIER.ColliderDesc.trimesh(
        terrainPhysicsData.vertices,
        terrainPhysicsData.indices
      )
        .setFriction(0.35)
        .setRestitution(0.0);
      const groundCollider = world.createCollider(groundDesc);
      instance.staticColliders.push(groundCollider);
    }

    // Rotated cuboid guardrail & parapet colliders
    if (terrainPhysicsData.guardrailColliders) {
      for (let i = 0; i < terrainPhysicsData.guardrailColliders.length; i++) {
        const rail = terrainPhysicsData.guardrailColliders[i];
        const halfAngle = rail.rotationY * 0.5;
        const railDesc = RAPIER.ColliderDesc.cuboid(
          rail.halfExtents.x,
          rail.halfExtents.y,
          rail.halfExtents.z
        )
          .setTranslation(rail.position.x, rail.position.y, rail.position.z)
          .setRotation({
            x: 0,
            y: Math.sin(halfAngle),
            z: 0,
            w: Math.cos(halfAngle),
          })
          .setFriction(0.15)
          .setRestitution(0.18);
        const railCollider = world.createCollider(railDesc);
        instance.staticColliders.push(railCollider);
      }
    }

    world.updateSceneQueries();
    return instance;
  }

  public createVehicle(
    carMetrics: CarMetrics,
    spawnPoint: RoadPoint,
    config?: VehicleConfig
  ): SuspensionVehicle {
    if (this.disposed) {
      throw new Error('Cannot create vehicle on a disposed PhysicsWorld');
    }
    const vehicle = new SuspensionVehicle(
      this.world,
      carMetrics,
      this.getSurfaceAtFn,
      spawnPoint,
      config
    );
    this.vehicles.push(vehicle);
    return vehicle;
  }

  public removeVehicle(vehicle: SuspensionVehicle): void {
    const idx = this.vehicles.indexOf(vehicle);
    if (idx !== -1) {
      this.vehicles.splice(idx, 1);
    }
    vehicle.dispose();
  }

  public getVehicles(): readonly SuspensionVehicle[] {
    return this.vehicles;
  }

  public getSurfaceAt(x: number, z: number): SurfaceType {
    return this.getSurfaceAtFn(x, z);
  }

  /**
   * Advances simulation with fixed-dt substeps and updates vehicle interpolation.
   * Performs zero heap allocations per frame.
   */
  public step(dt: number): number {
    if (this.disposed) return 0;

    const frameDt = dt > 0 ? (dt < MAX_FRAME_DT ? dt : MAX_FRAME_DT) : 0;
    this.accumulator += frameDt;

    const vehicleCount = this.vehicles.length;
    for (let i = 0; i < vehicleCount; i++) {
      this.vehicles[i].beginFrame();
    }

    let substeps = 0;
    while (this.accumulator >= FIXED_DT && substeps < MAX_SUBSTEPS) {
      for (let i = 0; i < vehicleCount; i++) {
        this.vehicles[i].preStep();
      }
      for (let i = 0; i < vehicleCount; i++) {
        this.vehicles[i].stepFixed(FIXED_DT);
      }
      this.world.step();
      for (let i = 0; i < vehicleCount; i++) {
        this.vehicles[i].postStep();
      }
      this.accumulator -= FIXED_DT;
      substeps++;
    }

    if (substeps === MAX_SUBSTEPS && this.accumulator > FIXED_DT) {
      this.accumulator = FIXED_DT;
    }

    const alpha = this.accumulator / FIXED_DT;
    for (let i = 0; i < vehicleCount; i++) {
      this.vehicles[i].updateInterpolated(alpha);
    }

    return substeps;
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    for (let i = 0; i < this.vehicles.length; i++) {
      this.vehicles[i].dispose();
    }
    this.vehicles.length = 0;
    this.staticColliders.length = 0;
    this.world.free();
  }
}
