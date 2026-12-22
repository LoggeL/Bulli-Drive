import * as THREE from 'three';
import type { CarModel } from '../vehicle/CarModel.js';
import type { PuffPool } from './puffs.js';

// The light round the rear lamps: red while the car brakes, white in
// reverse (the old models have no reversing lamp of their own), amber with
// the indicator. Read from behind only, a little larger from afar, so a
// braking car ahead is seen in time. Sprites of the one pool (puffs.ts).

// Negative shares as in the lenses (assets/carMaterials.ts LENS): they keep
// the tone curve from bleaching the red to pink
const COLORS = {
    brake: [0.8, -0.044, -0.04],
    reverse: [1, 0.93, 0.8],
    turn: [1, 0.17, -0.03]
} as const;
// A halo round the lens; the paint behind it stays to be seen
const STRENGTH = 0.42;
// Diameter (m), growth per metre of distance, end of the range (m)
const SIZE = 0.42;
const GROWTH = 0.006;
const RANGE = 170;
// In front of the lens, so the lamp's own housing does not cut it
const AHEAD = 0.14;

const at = new THREE.Vector3();
const back = new THREE.Vector3();
const look = new THREE.Vector3();

/** How much of a lamp shining along `cos` = 1 is seen at this angle, 0 from the side on. */
export function lampFacing(cos: number): number {
    return Math.max(0, Math.min(1, cos * 1.35 - 0.1));
}

/** The glow of the lamps of these cars in this frame, seen from eye. */
export function drawLampGlow(pool: PuffPool, cars: Iterable<CarModel>, eye: THREE.Vector3): void {
    pool.clearStills();
    for (const car of cars) {
        const { brake, reverse, left, right } = car.lamps;
        if (brake + reverse + left + right < 0.02 || !car.group.visible || !car.bodyGroup.visible) continue;
        for (const side of [1, -1]) {
            if (!car.rearLamp(side, at, back)) break;
            const distance = look.subVectors(eye, at).length();
            const facing = lampFacing(look.dot(back) / distance) * Math.max(0, Math.min(1, (RANGE - distance) / 40));
            if (facing <= 0) continue;
            const size = SIZE + distance * GROWTH;
            at.addScaledVector(look, Math.min(AHEAD, distance * 0.2) / distance);
            const turn = side > 0 ? left : right;
            if (brake > 0.02) pool.still(at.x, at.y, at.z, size, COLORS.brake, brake * facing * STRENGTH);
            // The reversing lamp below the red, the indicator above it
            if (reverse > 0.02) pool.still(at.x, at.y - 0.05, at.z, size * 0.9, COLORS.reverse, reverse * facing * STRENGTH);
            if (turn > 0.02) pool.still(at.x, at.y + 0.04, at.z, size * 0.9, COLORS.turn, turn * facing * STRENGTH);
        }
    }
}
