import type { Collider, SimWorld } from '../../shared/world/colliders.js';

// Sight lines through the static world of the sim: what stands between the
// camera and the car (camera/ChaseCamera.ts), and whether the low sun
// reaches it (effects/tyreEffects.ts). The colliders are the houses, rocks
// and walls the player sees; thin things (palms, lamp posts, signs) and low
// ones (rails, kerbs) hide nothing for longer than a blink and are left out.

const THIN = 0.75;
const LOW = 1.4;
// Interval of a ray inside a slab (module scratch, no allocation)
let enter = 0;
let leave = 1;

// Clips [enter, leave] to where |p + d·t| <= half
function slab(p: number, d: number, half: number): boolean {
    if (Math.abs(d) < 1e-9) return Math.abs(p) <= half;
    let a = (-half - p) / d, b = (half - p) / d;
    if (a > b) {
        const swap = a;
        a = b;
        b = swap;
    }
    if (a > enter) enter = a;
    if (b < leave) leave = b;
    return enter <= leave;
}

function hides(c: Collider): boolean {
    if (c.top < LOW) return false;
    switch (c.kind) {
        case 'circle': return c.r >= THIN;
        case 'segment': return true;
        default: return Math.min(c.hw, c.hd) >= THIN / 2;
    }
}

function clipFootprint(c: Collider, ox: number, oz: number, dx: number, dz: number, pad: number): boolean {
    const x = ox - c.x, z = oz - c.z;
    switch (c.kind) {
        case 'box':
            return slab(x, dx, c.hw + pad) && slab(z, dz, c.hd + pad);
        case 'obox':
            return slab(x * c.ux + z * c.uz, dx * c.ux + dz * c.uz, c.hd + pad)
                && slab(x * c.uz - z * c.ux, dx * c.uz - dz * c.ux, c.hw + pad);
        case 'segment': {
            // The capsule as a box along its line
            const lx = c.bx - c.ax, lz = c.bz - c.az, length = Math.hypot(lx, lz) || 1;
            const ux = lx / length, uz = lz / length;
            return slab(x * ux + z * uz, dx * ux + dz * uz, length / 2 + c.r + pad)
                && slab(x * uz - z * ux, dx * uz - dz * ux, c.r + pad);
        }
        case 'circle': {
            const r = c.r + pad;
            const a = dx * dx + dz * dz, b = x * dx + z * dz, q = x * x + z * z - r * r;
            if (a < 1e-12) return q <= 0;
            const root = b * b - a * q;
            if (root < 0) return false;
            const s = Math.sqrt(root);
            enter = Math.max(enter, (-b - s) / a);
            leave = Math.min(leave, (-b + s) / a);
            return enter <= leave;
        }
    }
}

/**
 * How far one sees from (ox, oy, oz) towards (tx, ty, tz) before a solid
 * thing of the world is in the way: 1 = all the way, 0.4 = 40 % of it.
 * pad: the ray's radius (m). A collider around the start does not count
 * (the car stands on or against it).
 */
export function sightLine(world: SimWorld, ox: number, oy: number, oz: number, tx: number, ty: number, tz: number, pad = 0): number {
    const dx = tx - ox, dy = ty - oy, dz = tz - oz;
    const count = world.grid.query(
        Math.min(ox, tx) - pad, Math.min(oz, tz) - pad, Math.max(ox, tx) + pad, Math.max(oz, tz) + pad, world.queryBuffer
    );
    let best = 1;
    for (let k = 0; k < count; k++) {
        const c = world.colliders[world.queryBuffer[k]];
        if (!hides(c)) continue;
        enter = 0;
        leave = best;
        if (!clipFootprint(c, ox, oz, dx, dz, pad)) continue;
        // Below the upper edge
        const top = c.base + c.top + pad;
        if (Math.abs(dy) < 1e-9) {
            if (oy > top) continue;
        } else {
            const t = (top - oy) / dy;
            if (dy > 0) leave = Math.min(leave, t);
            else enter = Math.max(enter, t);
            if (enter > leave) continue;
        }
        if (enter > 1e-6) best = Math.min(best, enter);
    }
    return best;
}
