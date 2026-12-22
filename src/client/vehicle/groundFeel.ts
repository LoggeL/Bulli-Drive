import { SURFACE } from '../../shared/map/types.js';
import type { WheelContact } from '../../shared/sim/types.js';

// How rough each ground is to roll over, 0 (smooth) .. 1: the camera
// trembles with it (camera/ChaseCamera.ts), the tyres rumble on it
// (effects/carSounds.ts)
export const ROUGHNESS: readonly number[] = (() => {
    const rough: number[] = [];
    rough[SURFACE.asphalt] = 0;
    rough[SURFACE.concrete] = 0.06;
    rough[SURFACE.wood] = 0.4;
    rough[SURFACE.gravel] = 0.65;
    rough[SURFACE.dirt] = 0.55;
    rough[SURFACE.grass] = 0.5;
    rough[SURFACE.sand] = 0.35;
    rough[SURFACE.wetSand] = 0.2;
    rough[SURFACE.rock] = 1;
    rough[SURFACE.water] = 0.3;
    rough[SURFACE.snow] = 0.3;
    rough[SURFACE.ice] = 0.05;
    return rough;
})();
// Speed from which the ground is felt fully (m/s)
const FULL_SPEED = 22;

/** Roughness under the wheels on the ground at a speed (m/s), 0..1. */
export function roughness(wheels: readonly WheelContact[], speed: number): number {
    let sum = 0;
    for (const wheel of wheels) if (wheel.contact) sum += ROUGHNESS[wheel.surface] ?? 0;
    return sum / 4 * Math.min(1, speed / FULL_SPEED);
}
