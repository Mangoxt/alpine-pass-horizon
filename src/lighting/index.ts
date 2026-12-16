import type * as THREE from 'three';
import type { LightingModule } from '../types/game';
import { createLightingSystem } from './LightingSystem';

export {
  MEASURED_SUN_AZIMUTH_DEG,
  MEASURED_SUN_ELEVATION_DEG,
  MEASURED_SUN_DIRECTION,
  MEASURED_HORIZON_COLOR,
  BACKGROUND_INTENSITY,
  ENVIRONMENT_INTENSITY,
  FOG_DENSITY,
  createLightingSystem,
} from './LightingSystem';
export { auditAndCalibrateMaterials } from './MaterialAudit';
export { PostProcessingPipeline } from './PostProcessing';

export async function createLighting(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera
): Promise<LightingModule> {
  return createLightingSystem(renderer, scene, camera);
}
