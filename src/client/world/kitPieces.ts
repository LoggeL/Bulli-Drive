import type { Vec2 } from '../../shared/map/geometry.js';
import { heightAt } from '../../shared/map/heightfield.js';
import type { MapData } from '../../shared/map/mapData.js';
import type { KitInstance } from './kit.js';
import { planWalls } from './wallPlan.js';

// Which pieces of the building kit a map draws, and where. The kit's GLB
// groups are loaded by it (kit.ts): an alpine village needs no Main Street,
// and Bulli Bay no chalets. Pure: no scene, no loader.

export const GUARDRAIL = { piece: 'guardrail_segment', length: 3.81 };
export const RAIL_TERMINALS = { start: 'guardrail_end_start', finish: 'guardrail_end_finish' } as const;
export const JERSEY = { piece: 'arena_jersey', length: 3.81 };
const PIER_SEGMENT = 10;
// Rock pieces of the plants with a rock collider
export const ROCK_PIECES = { boulder: 'rock_boulder_l', rock: 'rock_boulder_m' } as const;

/** Buildings, landmarks, containers and the pier: the pieces merged per cell. */
export function kitInstancesOf(map: MapData): KitInstance[] {
    const out = placedPieces(map);
    // The buildings come first, in the order of the lots
    for (const [i, walls] of planWalls(map.buildings, (x, z) => heightAt(map.hf, x, z))) out[i].walls = walls;
    return out;
}

function placedPieces(map: MapData): KitInstance[] {
    const at = (piece: string, x: number, z: number, ux: number, uz: number): KitInstance => ({ piece, x, y: heightAt(map.hf, x, z), z, ux, uz });
    const out: KitInstance[] = [];
    for (const lot of map.buildings) out.push(at(lot.piece, lot.x, lot.z, lot.ux, lot.uz));
    for (const s of map.structures) out.push(at(s.piece, s.x, s.z, s.ux, s.uz));
    out.push(...pierInstances(map));
    return out;
}

// The pier's deck: kit segments from the land end out to the sea, a
// lamp segment every third, the end piece last
function pierInstances(map: MapData): KitInstance[] {
    const out: KitInstance[] = [];
    for (const area of map.net.areas) {
        if (area.surface !== 'wood' || area.y === undefined) continue;
        const p = area.polygon;
        // Longest side gives the direction; the short sides' midpoints the ends
        let best = 0, bestLength = 0;
        for (let i = 0; i < p.length; i++) {
            const q = p[(i + 1) % p.length];
            const l = Math.hypot(q[0] - p[i][0], q[1] - p[i][1]);
            if (l > bestLength) { bestLength = l; best = i; }
        }
        if (p.length !== 4) continue;
        const a = p[best], b = p[(best + 1) % 4], c = p[(best + 2) % 4], d = p[(best + 3) % 4];
        let start: Vec2 = [(d[0] + a[0]) / 2, (d[1] + a[1]) / 2], end: Vec2 = [(b[0] + c[0]) / 2, (b[1] + c[1]) / 2];
        const connect = map.net.nodeById.get(area.connects[0] ?? '');
        if (connect && Math.hypot(end[0] - connect.x, end[1] - connect.z) < Math.hypot(start[0] - connect.x, start[1] - connect.z)) [start, end] = [end, start];
        const length = Math.hypot(end[0] - start[0], end[1] - start[1]);
        const dx = (end[0] - start[0]) / length, dz = (end[1] - start[1]) / length;
        // Whole segments over the deck's length (the last may reach a metre past it)
        const count = Math.round(length / PIER_SEGMENT);
        for (let k = 0; k < count; k++) {
            const piece = k === count - 1 ? 'pier_end' : k % 3 === 1 ? 'pier_segment_lamp' : 'pier_segment';
            // Local +x along the pier: the local z axis is (-dz, dx)
            out.push({ piece, x: start[0] + dx * PIER_SEGMENT * k, y: area.y, z: start[1] + dz * PIER_SEGMENT * k, ux: -dz, uz: dx });
        }
    }
    return out;
}

/** Every kit piece the map's world draws: the merged ones, the guard rails, barriers and rocks. */
export function kitPiecesOf(map: MapData): Set<string> {
    const pieces = new Set(placedPieces(map).map(instance => instance.piece));
    for (const { rails } of [...map.net.edges.map(edge => edge.def), ...map.net.areas]) {
        for (const rail of rails ?? []) {
            if (rail.kind === 'wbeam') for (const piece of [GUARDRAIL.piece, RAIL_TERMINALS.start, RAIL_TERMINALS.finish]) pieces.add(piece);
            if (rail.kind === 'concrete') pieces.add(JERSEY.piece);
        }
    }
    for (const plant of map.plants) if (plant.kind in ROCK_PIECES) pieces.add(ROCK_PIECES[plant.kind as keyof typeof ROCK_PIECES]);
    return pieces;
}
