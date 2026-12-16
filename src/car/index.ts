import type { CarModule } from '../types/game';
import { CarController } from './CarController';

export { CarController } from './CarController';
export { createCarMaterials, type CarMaterialPalette } from './carMaterials';

/**
 * Loads the sports car GLB, normalizes its scale/orientation (+Z forward, +X left),
 * upgrades all materials to calibrated PBR, sets up suspension/steering/spin wheel pivots,
 * and returns a ready-to-render CarModule.
 */
export async function loadCar(): Promise<CarModule> {
  return CarController.load();
}
