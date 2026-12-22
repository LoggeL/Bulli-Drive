// Where a car can stand and drive on a map, for checking and placing the
// activities: clear of colliders, dry, not too steep and connected to a road.

import { groundProblem } from '../../src/shared/activities/ground.js';
import type { MapData } from '../../src/shared/map/mapData.js';
import { nearestRoad } from '../../src/shared/map/roadNetwork.js';

export { CAR_CLEARANCE, groundProblem } from '../../src/shared/activities/ground.js';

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
