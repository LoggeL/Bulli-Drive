import type { MapData } from '../../shared/map/mapData.js';
import { placementBox } from '../../shared/map/structures.js';

// The awnings over the shop fronts downtown. No car touches them, so the sim
// knows nothing of them, but a camera low behind a car on the sidewalk is
// right above one: it covers half the picture. Their size is that of the
// building kit (tools/models/buildings/pieces/downtown.py, `awning`); not
// every shop has one, the camera keeps clear of all of them.

// How far they reach out and their outer edge's height (m)
export const AWNING_OUT = 1.3;
export const AWNING_EDGE = 2.87;
// Where a camera looking along the front sees past them (m from the front)
const BESIDE = 2.9;
// It moves out over this way before the row begins (m)
const EASE = 4;
// Between the line of sight and the awning (m)
const OVER = 0.45;

/** The front of a shop: its middle on the ground, the way out to the street, half its width. */
export interface ShopFront {
    x: number;
    y: number;
    z: number;
    ux: number;
    uz: number;
    half: number;
}

export function shopFronts(map: Pick<MapData, 'buildings' | 'simWorld'>): ShopFront[] {
    const fronts: ShopFront[] = [];
    for (const lot of map.buildings) {
        if (!lot.piece.startsWith('downtown_')) continue;
        const { x, z, hw, hd, ux, uz } = placementBox(lot);
        const fx = x + ux * hd, fz = z + uz * hd;
        fronts.push({ x: fx, y: map.simWorld.terrainHeight(fx, fz), z: fz, ux, uz, half: hw });
    }
    return fronts;
}

/** Where to move the camera so that it looks past the awnings between it and the car (out: x, z in m). */
export function besideAwnings(
    fronts: readonly ShopFront[], carX: number, carZ: number, eyeX: number, eyeZ: number, out: { x: number; z: number }
): void {
    out.x = out.z = 0;
    let most = 0;
    for (const f of fronts) {
        const ex = eyeX - f.x, ez = eyeZ - f.z;
        const eyeOut = ex * f.ux + ez * f.uz;
        if (eyeOut >= BESIDE || eyeOut < -BESIDE) continue;
        const eyeAlong = ex * f.uz - ez * f.ux;
        const past = Math.max(0, Math.abs(eyeAlong) - f.half);
        if (past >= EASE) continue;
        const cx = carX - f.x, cz = carZ - f.z;
        const carOut = cx * f.ux + cz * f.uz;
        if (carOut <= 0) continue;
        // Looking along the front it moves aside; straight at or away from
        // it that would only bring it closer to the car
        const along = eyeAlong - (cx * f.uz - cz * f.ux), across = eyeOut - carOut;
        const share = along * along / Math.max(1e-6, along * along + across * across);
        const move = (BESIDE - eyeOut) * share * (1 - past / EASE);
        if (move > most) {
            most = move;
            out.x = f.ux * move;
            out.z = f.uz * move;
        }
    }
}

/** How much higher the camera has to be to see the car over an awning in between (m). */
export function liftOverAwnings(
    fronts: readonly ShopFront[], carX: number, carY: number, carZ: number, eyeX: number, eyeY: number, eyeZ: number
): number {
    let lift = 0;
    for (const f of fronts) {
        const carOut = (carX - f.x) * f.ux + (carZ - f.z) * f.uz;
        const eyeOut = (eyeX - f.x) * f.ux + (eyeZ - f.z) * f.uz;
        // A car under it is seen from beside, not from above
        if (eyeOut >= AWNING_OUT || carOut < AWNING_OUT + 0.6 || carOut > 12) continue;
        const t = (carOut - AWNING_OUT) / (carOut - eyeOut);
        const x = carX + (eyeX - carX) * t - f.x, z = carZ + (eyeZ - carZ) * t - f.z;
        if (Math.abs(x * f.uz - z * f.ux) > f.half) continue;
        lift = Math.max(lift, (f.y + AWNING_EDGE + OVER - (carY + (eyeY - carY) * t)) / t);
    }
    return lift;
}
