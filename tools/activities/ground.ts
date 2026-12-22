// Where a car can stand and drive on a map, for checking and placing the
// activities: clear of colliders, dry, not too steep and connected to a road.

import type { MapData } from '../../src/shared/map/mapData.js';
import { heightAt, waterDepth } from '../../src/shared/map/heightfield.js';
import { nearestRoad } from '../../src/shared/map/roadNetwork.js';
import type { Collider } from '../../src/shared/world/colliders.js';

// Half the width of a car plus a hand's breadth
export const CAR_CLEARANCE = 1.2;
// A car drives through a puddle, not through the sea
const MAX_WATER = 0.25;
// Rise over run that every class still climbs from a standstill
const MAX_SLOPE = 0.5;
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

/** Distance (m) from a point to the nearest obstacle a car would hit, at most `reach`. */
export function clearance(map: MapData, x: number, z: number, reach = 12): number {
    const world = map.simWorld;
    const ground = world.groundHeight(x, z);
    const count = world.grid.query(x - reach, z - reach, x + reach, z + reach, world.queryBuffer);
    let best = reach;
    for (let i = 0; i < count; i++) {
        const c = world.colliders[world.queryBuffer[i]];
        // The sides of a ramp are no obstacle to a car coming up it
        if (c.ramp !== undefined || c.base + c.top <= ground + LOW || c.base >= ground + 3) continue;
        best = Math.min(best, distanceTo(c, x, z));
    }
    return best;
}

/** What keeps a car from standing here, or null. */
export function groundProblem(map: MapData, x: number, z: number, room = CAR_CLEARANCE): string | null {
    const { border } = map.simWorld;
    if (x < border.minX || x > border.maxX || z < border.minZ || z > border.maxZ) return 'outside the map';
    if (waterDepth(map.hf, x, z) > MAX_WATER) return 'in the water';
    const sx = heightAt(map.hf, x + 1, z) - heightAt(map.hf, x - 1, z);
    const sz = heightAt(map.hf, x, z + 1) - heightAt(map.hf, x, z - 1);
    if (Math.hypot(sx, sz) / 2 > MAX_SLOPE) return 'too steep';
    if (clearance(map, x, z, room + 0.01) < room) return 'inside an obstacle';
    return null;
}

const CELL = 2;

/**
 * Metres a car drives over open ground from here to the nearest road (0 on
 * one), or null when no way leads there within `limit` m.
 */
export function wayToRoad(map: MapData, x: number, z: number, limit = 260): number | null {
    const onRoad = (px: number, pz: number): boolean => {
        const hit = nearestRoad(map.net, px, pz, 12);
        return !!hit && hit.distance <= hit.edge.halfWidth;
    };
    if (onRoad(x, z)) return 0;
    const seen = new Set<number>([0]);
    const key = (i: number, j: number) => i * 4096 + j;
    let ring: [number, number][] = [[0, 0]];
    for (let step = 1; step * CELL <= limit && ring.length; step++) {
        const next: [number, number][] = [];
        for (const [i, j] of ring) {
            for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
                const a = i + di, b = j + dj;
                if (seen.has(key(a, b))) continue;
                seen.add(key(a, b));
                const px = x + a * CELL, pz = z + b * CELL;
                if (groundProblem(map, px, pz)) continue;
                if (onRoad(px, pz)) return step * CELL;
                next.push([a, b]);
            }
        }
        ring = next;
    }
    return null;
}
