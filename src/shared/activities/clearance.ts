// How far the nearest obstacle is: for placing the activities
// (tools/activities) and for the signs the client puts up beside them.

import type { Collider, SimWorld } from '../world/colliders.js';

// Lower things (a kerb, a cable) are driven over
const LOW = 0.35;

function distanceTo(c: Collider, x: number, z: number): number {
    switch (c.kind) {
        case 'circle': return Math.hypot(x - c.x, z - c.z) - c.r;
        case 'segment': {
            const dx = c.bx - c.ax, dz = c.bz - c.az;
            const length2 = dx * dx + dz * dz;
            const t = length2 > 0 ? Math.max(0, Math.min(1, ((x - c.ax) * dx + (z - c.az) * dz) / length2)) : 0;
            return Math.hypot(x - c.ax - t * dx, z - c.az - t * dz) - c.r;
        }
        case 'box': return Math.hypot(Math.max(0, Math.abs(x - c.x) - c.hw), Math.max(0, Math.abs(z - c.z) - c.hd));
        case 'obox': {
            const dx = x - c.x, dz = z - c.z;
            const along = Math.abs(dx * c.ux + dz * c.uz), across = Math.abs(dx * c.uz - dz * c.ux);
            return Math.hypot(Math.max(0, across - c.hw), Math.max(0, along - c.hd));
        }
    }
}

/**
 * Distance (m) from a point to the nearest obstacle standing here, at most
 * `reach`. Things lower than `low` over the ground do not count.
 */
export function clearance(world: SimWorld, x: number, z: number, reach = 12, low = LOW): number {
    const ground = world.groundHeight(x, z);
    const count = world.grid.query(x - reach, z - reach, x + reach, z + reach, world.queryBuffer);
    let best = reach;
    for (let i = 0; i < count; i++) {
        const c = world.colliders[world.queryBuffer[i]];
        // The sides of a ramp are no obstacle to a car coming up it
        if (c.ramp !== undefined || c.base + c.top <= ground + low || c.base >= ground + 3) continue;
        best = Math.min(best, distanceTo(c, x, z));
    }
    return best;
}
