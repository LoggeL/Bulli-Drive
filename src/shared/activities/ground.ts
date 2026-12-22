// Where a car can stand on a map: clear of colliders, dry and not too steep.
// For the run-ups the client points to and for placing the activities.

import type { MapData } from '../map/mapData.js';
import { heightAt, waterDepth } from '../map/heightfield.js';
import { clearance } from './clearance.js';

// Half the width of a car plus a hand's breadth
export const CAR_CLEARANCE = 1.2;
// A car drives through a puddle, not through the sea
const MAX_WATER = 0.25;
// Rise over run that every class still climbs from a standstill
const MAX_SLOPE = 0.5;

/** What keeps a car from standing here, or null. */
export function groundProblem(map: MapData, x: number, z: number, room = CAR_CLEARANCE): string | null {
    const { border } = map.simWorld;
    if (x < border.minX || x > border.maxX || z < border.minZ || z > border.maxZ) return 'outside the map';
    if (waterDepth(map.hf, x, z) > MAX_WATER) return 'in the water';
    const sx = heightAt(map.hf, x + 1, z) - heightAt(map.hf, x - 1, z);
    const sz = heightAt(map.hf, x, z + 1) - heightAt(map.hf, x, z - 1);
    if (Math.hypot(sx, sz) / 2 > MAX_SLOPE) return 'too steep';
    if (clearance(map.simWorld, x, z, room + 0.01) < room) return 'inside an obstacle';
    return null;
}
