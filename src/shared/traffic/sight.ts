// Whether a player can see a place (docs/sim-v3-design.md, 5): traffic cars
// only appear and go away where nobody looks. By distance and by the way
// the player's car faces - the chase camera looks along it. Pure.

import { FRESH_NEAR, SIGHT_FAR, SIGHT_NEAR, VIEW_HALF_ANGLE } from './rules.js';

export interface Viewer {
    x: number;
    z: number;
    yaw: number;
    // Has just appeared: did not see yet what stands around (rules.ts FRESH_NEAR)
    fresh: boolean;
}

const COS_VIEW = Math.cos(VIEW_HALF_ANGLE);

/** Inside the angle the player's camera may show, at any distance. */
export function inView(v: Viewer, x: number, z: number): boolean {
    const dx = x - v.x, dz = z - v.z;
    const d = Math.sqrt(dx * dx + dz * dz);
    return d < 1e-6 || dx * Math.sin(v.yaw) + dz * Math.cos(v.yaw) > COS_VIEW * d;
}

/** True when the player would see a car appear or vanish at (x, z). */
export function sees(v: Viewer, x: number, z: number): boolean {
    const dx = x - v.x, dz = z - v.z;
    const d2 = dx * dx + dz * dz;
    if (v.fresh) return d2 < FRESH_NEAR * FRESH_NEAR;
    if (d2 >= SIGHT_FAR * SIGHT_FAR) return false;
    return d2 < SIGHT_NEAR * SIGHT_NEAR || inView(v, x, z);
}

export function anySees(viewers: readonly Viewer[], x: number, z: number): boolean {
    for (let i = 0; i < viewers.length; i++) if (sees(viewers[i], x, z)) return true;
    return false;
}
