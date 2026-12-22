import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { mapFor } from '../../../src/server/maps.js';
import { billboardColliders, billboardStand, heroPropColliders } from '../../../src/shared/map/discoverySchema.js';
import type { ColliderInput } from '../../../src/shared/world/colliders.js';
import { Decoded, readGlb, sceneTriangles } from './glb.js';

// What a car hits is what it sees: every hero prop and billboard stand of
// the maps (discoveries.json) against its model (public/models/props): at
// bumper height the model's solid parts lie in its colliders.

const PROPS = path.resolve(__dirname, '../../../public/models/props');
// The band a bumper hits (m above the ground, over the plinths some props
// stand on, which no collider can show), and how far apart the model
// is sampled
const LOW = 0.5, HIGH = 1.3, STEP = 0.2;
// Parts a car drives through on purpose
const OPEN_NODES = new Set(['portal_plane']);
// Moored in deep water: a car is reset before it gets there
const OUT_OF_REACH = new Set(['lmf_sailboat_ijsselmeer']);

const solids = new Map<string, [number, number][]>();
/** Points of the model's surface within the band, in its own axes. */
function solidPoints(model: string): [number, number][] {
    const cached = solids.get(model);
    if (cached) return cached;
    const points = new Map<string, [number, number]>();
    const { json, bin } = readGlb(path.join(PROPS, `${model}.glb`));
    for (const { node, corners: [a, b, c] } of sceneTriangles(new Decoded(json, bin))) {
        if (OPEN_NODES.has(node)) continue;
        const longest = Math.max(...[[a, b], [b, c], [c, a]].map(([p, q]) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2])));
        const n = Math.ceil(longest / STEP);
        for (let i = 0; i <= n; i++) {
            for (let j = 0; j <= n - i; j++) {
                const [x, y, z] = [0, 1, 2].map(k => a[k] + (b[k] - a[k]) * i / n + (c[k] - a[k]) * j / n);
                if (y >= LOW && y <= HIGH) points.set(`${Math.round(x / STEP)},${Math.round(z / STEP)}`, [x, z]);
            }
        }
    }
    const out = [...points.values()];
    solids.set(model, out);
    return out;
}

/** Distance from a point to a collider's rim, 0 inside. */
function outside(c: ColliderInput, x: number, z: number): number {
    if (c.kind === 'circle') return Math.max(0, Math.hypot(x - c.x, z - c.z) - c.r);
    if (c.kind !== 'obox') throw new Error(`no ${c.kind} on a hero prop`);
    const dx = x - c.x, dz = z - c.z;
    return Math.hypot(Math.max(0, Math.abs(dx * c.uz - dz * c.ux) - c.hw), Math.max(0, Math.abs(dx * c.ux + dz * c.uz) - c.hd));
}

interface Standing { model: string; x: number; z: number; yaw: number; scale?: number }
/** How far from its colliders the model's farthest solid point lies. */
function deepest(prop: Standing, colliders: readonly ColliderInput[]): number {
    const scale = prop.scale ?? 1, sin = Math.sin(prop.yaw), cos = Math.cos(prop.yaw);
    return Math.max(...solidPoints(prop.model).map(([lx, lz]) => {
        const x = prop.x + (lx * cos + lz * sin) * scale, z = prop.z + (lz * cos - lx * sin) * scale;
        return Math.min(Infinity, ...colliders.map(c => outside(c, x, z)));
    }));
}

describe('hero props and billboards', () => {
    beforeAll(() => MeshoptDecoder.ready);

    // Billboards on posts of their own (the others hang on props, arches and walls)
    it.each([['bulli-bay', 4], ['alpen-pass', 2], ['stunt-forge', 1], ['logge-forge', 8]] as const)('stand in their colliders on %s', (mapId, signs) => {
        const map = mapFor(mapId);
        const billboards = map.billboards
            .map(b => ({ prop: { id: b.id, x: b.x, z: b.z, yaw: b.yaw, ...billboardStand(b) }, colliders: billboardColliders(map.heroProps, [b]) }))
            .filter(({ colliders }) => colliders.length);
        expect(billboards).toHaveLength(signs);
        for (const { prop, colliders } of [...map.heroProps.map(prop => ({ prop, colliders: heroPropColliders(prop) })), ...billboards]) {
            if (OUT_OF_REACH.has(prop.model)) continue;
            expect(map.colliders, prop.id).toEqual(expect.arrayContaining(colliders));
            expect(deepest(prop, colliders), `${prop.id}: a car gets this far into the model`).toBeLessThan(0.5);
        }
        // A car (2 m wide) fits under the board, between the posts
        for (const { prop, colliders } of billboards) {
            for (const c of colliders) expect(outside(c, prop.x, prop.z), prop.id).toBeGreaterThan(1);
        }
    }, 20_000);

    // No map has a gantry sign without its gantry prop yet
    it.each(['roadside', 'gantry'] as const)('a %s sign alone stands in the colliders of its legs', kind => {
        const sign = { id: 'sign', kind, texture: 'sign_ppk_bulli', x: 0, z: 0, yaw: 0, width: 12, height: 4 } as const;
        expect(deepest({ ...sign, ...billboardStand(sign) }, billboardColliders([], [sign]))).toBeLessThan(0.5);
    });
});
