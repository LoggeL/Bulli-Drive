// The ground under a point of a car: height and gradient of the terrain,
// the sandbox ramps and the flat top of a low collider the car stands on
// (docs/sim-v3-design.md, 5). Shared by the wheels and the body's hull.

import type { SimWorld } from '../world/colliders.js';
import type { Rig } from './rig.js';

// Spacing of the differences for the gradient (m), about half a tyre's length
const GRADIENT_STEP = 0.2;
// Steepest gradient a contact answers to; anything steeper is a wall's job
const GRADIENT_MAX = 1.5;
// A wheel this far beside a low collider still stands on it (m)
const TOP_MARGIN = 0.1;

// Height and gradient of the last groundAt (module scratch, typed so that
// writing it allocates nothing)
const HEIGHT = 0, GRAD_X = 1, GRAD_Z = 2;
export const ground = new Float64Array(3);

/**
 * Writes the ground under (x, z) into `ground`: height, ∂h/∂x, ∂h/∂z. The
 * step at a ramp's edge never reads as a slope: on a ramp the gradient is
 * the ramp's, elsewhere the terrain's.
 */
export function groundAt(world: SimWorld, rig: Rig | null, x: number, z: number): void {
    let h = world.terrainHeight(x, z);
    let gx = 0, gz = 0;
    const ramp = world.ramps.length > 0 && (!rig || rig.rampNear) ? world.rampAt(x, z) : -1;
    if (ramp >= 0) {
        const r = world.ramps[ramp];
        const slope = r.height / r.length;
        gx = slope * Math.sin(r.yaw);
        gz = slope * Math.cos(r.yaw);
        h = world.groundHeight(x, z);
    } else {
        gx = (world.terrainHeight(x + GRADIENT_STEP, z) - h) / GRADIENT_STEP;
        gz = (world.terrainHeight(x, z + GRADIENT_STEP) - h) / GRADIENT_STEP;
        const steep = gx * gx + gz * gz;
        if (steep > GRADIENT_MAX * GRADIENT_MAX) {
            const k = GRADIENT_MAX / Math.sqrt(steep);
            gx *= k;
            gz *= k;
        }
    }
    if (rig && rig.topCount > 0) {
        for (let k = 0; k < rig.topCount; k++) {
            const collider = world.colliders[rig.tops[k]];
            const top = collider.base + collider.top;
            if (top <= h || !overTop(world, rig.tops[k], x, z)) continue;
            h = top;
            gx = gz = 0;
        }
    }
    ground[HEIGHT] = h;
    ground[GRAD_X] = gx;
    ground[GRAD_Z] = gz;
}

// (x, z) lies over the collider's footprint, with TOP_MARGIN around it
function overTop(world: SimWorld, index: number, x: number, z: number): boolean {
    const c = world.colliders[index];
    const dx = x - c.x, dz = z - c.z;
    if (c.kind === 'circle') return dx * dx + dz * dz <= (c.r + TOP_MARGIN) * (c.r + TOP_MARGIN);
    if (c.kind === 'box') return Math.abs(dx) <= c.hw + TOP_MARGIN && Math.abs(dz) <= c.hd + TOP_MARGIN;
    if (c.kind === 'obox') {
        return Math.abs(dx * c.uz - dz * c.ux) <= c.hw + TOP_MARGIN && Math.abs(dx * c.ux + dz * c.uz) <= c.hd + TOP_MARGIN;
    }
    return false;
}
