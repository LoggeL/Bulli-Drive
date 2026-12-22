import fs from 'node:fs';
import path from 'node:path';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { beforeAll, describe, expect, it } from 'vitest';
import { findWalls, SIGN_HIGH, SIGN_LOW, WALL_BASE, WALL_KIND, WALL_SIDE, WALL_TURNS, dressWalls, type WallLook } from '../../src/client/render/kitWalls.js';
import { WINDOW_TURNS } from '../../src/client/render/kitGlass.js';
import { withSideWindows, type KitGeometry } from '../../src/client/world/kit.js';
import { DECALS, PALETTE, PALETTE_AT, wallParts } from '../../src/client/world/wallParts.js';
import { downtownFloors, planWalls, wallHeight, type WallPlan } from '../../src/client/world/wallPlan.js';
import type { BuildingLot } from '../../src/shared/map/buildings.js';
import { heightAt } from '../../src/shared/map/heightfield.js';
import { KIT_FOOTPRINTS, type KitPieceId } from '../../src/shared/map/structures.js';
import { apply, Decoded, multiply, nodeMatrix, readGlb, type Mat } from '../tools/models/glb.js';
import { loadTestMap } from './loadTestMap.js';

// The side and rear walls of downtown (src/client/render/kitWalls.ts,
// world/wallPlan.ts, world/wallParts.ts), on the committed kit: the shader
// has only the turns of the texture coordinates to know where on a wall it
// is, so they are read back here the way it does and compared with where the
// corner really stands.

const ROOT = path.resolve(__dirname, '../..');
const atlas = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools/models/buildings/atlas.json'), 'utf8'));

const pieces = new Map<string, KitGeometry[]>();
beforeAll(async () => {
    await MeshoptDecoder.ready;
    for (const group of ['downtown', 'downtown_corners', 'downtown_revival']) {
        const { json, bin } = readGlb(path.join(ROOT, `public/models/kit/kit_${group}.glb`));
        const data = new Decoded(json, bin);
        const parents = new Map<number, number>();
        json.nodes.forEach((node, i) => node.children?.forEach(child => parents.set(child, i)));
        const world = (i: number): Mat => (parents.has(i) ? multiply(world(parents.get(i)!), nodeMatrix(json.nodes[i])) : nodeMatrix(json.nodes[i]));
        json.nodes.forEach((node, i) => {
            if (node.mesh === undefined) return;
            let owner = i, lod = -1;
            for (let at: number | undefined = i; at !== undefined; at = parents.get(at)) {
                const name = /_lod(\d)$/.exec(json.nodes[at].name ?? '');
                if (name) lod = Number(name[1]);
                if (json.nodes[at].extras?.kit_piece) { owner = at; break; }
            }
            const id = json.nodes[owner].extras!.kit_piece as string;
            const part = json.meshes[node.mesh].primitives[0], M = world(i);
            const read = (name: string) => data.accessor(part.attributes[name]);
            const P = read('POSITION'), N = read('NORMAL'), count = P.values.length / P.size;
            const geometry: KitGeometry = {
                positions: new Float32Array(count * 3), normals: new Float32Array(count * 3), uvs: Float32Array.from(read('TEXCOORD_0').values),
                colors: new Float32Array(count * 3).fill(1), index: Uint32Array.from(data.accessor(part.indices!).values)
            };
            for (let k = 0; k < count; k++) {
                geometry.positions.set(apply(M, P.values[k * P.size], P.values[k * P.size + 1], P.values[k * P.size + 2]), k * 3);
                geometry.normals.set([0, 1, 2].map(c => N.values[k * N.size + c]), k * 3);
            }
            const lods = pieces.get(id) ?? [];
            lods[lod] = geometry;
            pieces.set(id, lods);
        });
    }
});

const footprintOf = (piece: string) => KIT_FOOTPRINTS[piece as KitPieceId];
const heightOf = (piece: string) => wallHeight(downtownFloors(piece));

/** What the fragment shader reads from a corner's coordinates (kitOldWall). */
function readBack(u: number, v: number) {
    const digits = (n: number, bases: number[]) => bases.map(base => { const d = n % base; n = Math.floor(n / base); return d; }).concat(n);
    const [seed, kind, sign, base] = digits(Math.floor(u) - WALL_TURNS, [3, 3, 7]);
    const [row, column, floors] = digits(Math.floor(v), [5, 12]);
    const cell = [u % 1 - (base > 1.5 ? 544 : 32) / 2048, v % 1 - 32 / 2048].map(d => d * 2048 / 448);
    return { seed, kind, sign, base, floors: floors + 1, along: (column - 5 + cell[0]) * 4, up: (row - cell[1]) * 4 };
}

describe('the walls of the downtown pieces', () => {
    it('are found on every model of every piece, nearly all of their area', () => {
        expect(pieces.size).toBe(17);
        for (const [piece, lods] of pieces) {
            const foot = footprintOf(piece), depth = -foot.minZ, height = heightOf(piece);
            lods.forEach((lod, l) => {
                const walls = findWalls(lod, foot, height);
                const side = new Map([...walls.vertex].map((v, k) => [v, walls.side[k]]));
                const area = new Map<number, number>();
                for (let t = 0; t < lod.index.length; t += 3) {
                    const corners = [...lod.index.subarray(t, t + 3)];
                    const wall = side.get(corners[0]);
                    if (!wall || !corners.every(c => side.get(c) === wall)) continue;
                    const flat = corners.map(c => [wall === WALL_SIDE.rear ? lod.positions[c * 3] : lod.positions[c * 3 + 2], lod.positions[c * 3 + 1]]);
                    area.set(wall, (area.get(wall) ?? 0) + Math.abs((flat[1][0] - flat[0][0]) * (flat[2][1] - flat[0][1]) - (flat[2][0] - flat[0][0]) * (flat[1][1] - flat[0][1])) / 2);
                }
                // From 2 m below the ground to the roof's edge; windows and doors take up to a third
                for (const [wall, length] of [[WALL_SIDE.right, depth], [WALL_SIDE.left, depth], [WALL_SIDE.rear, foot.maxX - foot.minX]] as const) {
                    const share = (area.get(wall) ?? 0) / (length * (height + 2));
                    expect(share, `${piece} lod${l} wall ${wall}`).toBeGreaterThan(0.66);
                    expect(share, `${piece} lod${l} wall ${wall}`).toBeLessThan(1.001);
                }
            });
        }
    });

    it('tell the shader where it is: meters along the wall and above the ground', () => {
        const look: WallLook = { kind: 2, base: WALL_BASE.brick, sign: 6, seed: 2 };
        for (const [piece, lods] of pieces) {
            const foot = footprintOf(piece), floors = downtownFloors(piece);
            for (const lod of lods) {
                const walls = findWalls(lod, foot, heightOf(piece));
                const uvs = Float32Array.from(lod.uvs);
                dressWalls(uvs, 0, walls, floors, new Map([1, 2, 3].map(side => [side, look])));
                let worst = 0;
                walls.vertex.forEach((v, k) => {
                    const read = readBack(uvs[v * 2], uvs[v * 2 + 1]);
                    expect(read).toMatchObject({ ...look, floors });
                    const [x, y, z] = lod.positions.subarray(v * 3, v * 3 + 3);
                    // From the front to the rear: right on the right side, left on the left one
                    const along = [0, -z, z, foot.maxX - x + (-foot.minZ % 4)][walls.side[k]];
                    worst = Math.max(worst, Math.abs(read.along - along), Math.abs(read.up - y));
                });
                expect(worst, piece).toBeLessThan(0.03);
            }
        }
    });

    it('keep their picture: whole turns only, brick from the tile beside the stucco, no number of a window', () => {
        const lod = pieces.get('downtown_b3_f1_a')![0], walls = findWalls(lod, footprintOf('downtown_b3_f1_a'), 5.4);
        for (const base of Object.values(WALL_BASE)) {
            const uvs = Float32Array.from(lod.uvs);
            dressWalls(uvs, 0, walls, 1, new Map([[WALL_SIDE.left, { kind: 0, base, sign: 0, seed: 0 }]]));
            const dressed = new Set([...walls.vertex].filter((_, k) => walls.side[k] === WALL_SIDE.left));
            expect(dressed.size).toBeGreaterThan(8);
            for (let v = 0; v < uvs.length / 2; v++) {
                const du = uvs[v * 2] - lod.uvs[v * 2], dv = uvs[v * 2 + 1] - lod.uvs[v * 2 + 1];
                if (!dressed.has(v)) { expect([du, dv]).toEqual([0, 0]); continue; }
                const shift = base >= WALL_BASE.painted ? 0.25 : 0;
                expect(Math.abs(du - shift - Math.round(du - shift))).toBeLessThan(1e-4);
                expect(Math.abs(dv - Math.round(dv))).toBeLessThan(1e-4);
                expect(uvs[v * 2]).toBeGreaterThan(2 * WINDOW_TURNS + 1);
            }
        }
    });
});

describe('the coarser models of a corner house', () => {
    const panes = (g: KitGeometry, axis: 0 | 2, sign: 1 | -1) => {
        const places = new Set<string>();
        for (let t = 0; t < g.index.length; t += 3) {
            const c = [...g.index.subarray(t, t + 3)];
            if (!c.every(i => g.uvs[i * 2 + 1] > 0.5 && (g.uvs[i * 2 + 1] < 0.75 || g.uvs[i * 2] < 0.5) && g.normals[i * 3 + axis] * sign > 0.9)) continue;
            // One place per window: its middle to a meter or so
            const mid = [0, 1, 2].map(k => c.reduce((s, i) => s + g.positions[i * 3 + k], 0) / 3);
            places.add([Math.floor((-mid[2] - 0.4) / 2.6), Math.floor((mid[1] - 4.4) / 3.5)].join());
        }
        return places;
    };

    it('have the windows and shop windows the finest one has on its sides', () => {
        const corners = [...pieces].filter(([piece]) => piece.endsWith('_corner'));
        expect(corners).toHaveLength(5);
        for (const [piece, lods] of corners) {
            const foot = footprintOf(piece);
            for (const sign of [1, -1] as const) {
                const wanted = panes(lods[0], 0, sign);
                // Two windows a storey at least, and the shop window
                expect(wanted.size, piece).toBeGreaterThan(2 * (downtownFloors(piece) - 1));
                for (const l of [1, 2]) {
                    expect(panes(lods[l], 0, sign).size, `${piece} lod${l} as committed`).toBe(0);
                    const lod = withSideWindows(lods[l], lods[0], foot, l > 1);
                    expect(panes(lod, 0, sign), `${piece} lod${l}`).toEqual(wanted);
                    // Before the wall, or the wall would hide them
                    for (let i = 0; i < lod.positions.length / 3; i++) if (i >= lods[l].positions.length / 3 && lod.normals[i * 3] * sign > 0.9) {
                        expect(sign * lod.positions[i * 3]).toBeCloseTo(foot.maxX + 0.03, 5);
                    }
                }
            }
        }
    });

    it('leave a house without side windows as it is, but for the rear ones at the coarsest', () => {
        const lods = pieces.get('downtown_b4_f2_a')!, foot = footprintOf('downtown_b4_f2_a');
        expect(withSideWindows(lods[1], lods[0], foot, false)).toBe(lods[1]);
        const far = withSideWindows(lods[2], lods[0], foot, true);
        // Four windows and a door
        expect((far.index.length - lods[2].index.length) / 3).toBe(10);
    });
});

describe('the plan of the walls', () => {
    const lot = (piece: KitPieceId, x: number, index: number, z = 0): BuildingLot => ({ piece, x, z, ux: 0, uz: 1, edge: 'main', side: 'left', index, zone: 1 });
    const flat = () => 10;
    const sides = (plan: WallPlan | undefined) => (plan?.faces ?? []).map(face => face.side).sort();

    it('leaves out a wall behind a neighbour of the same height, and none that shows', () => {
        // Two houses of 12 m touch, 5.4 m high both; a third is 2 storeys and stands 12 m off
        const plans = planWalls([lot('downtown_b3_f1_a', 0, 0), lot('downtown_b3_f1_a', 12, 1), lot('downtown_b3_f2_a', 36, 2)], flat);
        expect(sides(plans.get(0))).toEqual([WALL_SIDE.left, WALL_SIDE.rear]);
        expect(sides(plans.get(1))).toEqual([WALL_SIDE.right, WALL_SIDE.rear]);
        expect(sides(plans.get(2))).toEqual([WALL_SIDE.right, WALL_SIDE.left, WALL_SIDE.rear]);
        // The higher one looks over its neighbour, not the other way round
        const pair = planWalls([lot('downtown_b3_f1_a', 0, 0), lot('downtown_b3_f3_a', 12, 1)], flat);
        expect(sides(pair.get(0))).toEqual([WALL_SIDE.left, WALL_SIDE.rear]);
        expect(sides(pair.get(1))).toEqual([WALL_SIDE.right, WALL_SIDE.left, WALL_SIDE.rear]);
        // So does the upper one of two equal houses on a slope
        const slope = planWalls([lot('downtown_b3_f1_a', 0, 0), lot('downtown_b3_f1_a', 12, 1)], x => 10 + x / 6);
        expect(sides(slope.get(0))).toEqual([WALL_SIDE.left, WALL_SIDE.rear]);
        expect(sides(slope.get(1))).toEqual([WALL_SIDE.right, WALL_SIDE.left, WALL_SIDE.rear]);
    });

    it('is the same every time and dresses the downtown houses only', () => {
        const map = loadTestMap('bulli-bay');
        const ground = (x: number, z: number) => heightAt(map.hf, x, z);
        const plans = planWalls(map.buildings, ground);
        expect(planWalls(map.buildings, ground)).toEqual(plans);
        expect(plans.size).toBeGreaterThan(200);
        for (const i of plans.keys()) expect(map.buildings[i].piece).toMatch(/^(downtown|revival)_/);
        expect(planWalls(loadTestMap('alpen-pass').buildings, ground).size).toBe(0);
    });

    it('puts signs and fittings where one sees them: over the neighbour, side by side, beside the shop window', () => {
        const map = loadTestMap('bulli-bay');
        const ground = (x: number, z: number) => heightAt(map.hf, x, z);
        const lots = map.buildings.map(b => ({ ...b, y: ground(b.x, b.z), foot: footprintOf(b.piece) }));
        let signs = 0, checked = 0;
        for (const [i, plan] of planWalls(map.buildings, ground)) {
            const own = lots[i], depth = -own.foot.minZ, top = wallHeight(plan.floors);
            // The height of whatever stands half a meter before a point of the side wall
            const before = (side: number, s: number) => {
                const x = side === WALL_SIDE.right ? own.foot.maxX + 0.5 : own.foot.minX - 0.5;
                const wx = own.x + x * own.uz - s * own.ux, wz = own.z - x * own.ux - s * own.uz;
                return Math.max(-Infinity, ...lots.filter(o => o !== own).filter(o => {
                    const dx = wx - o.x, dz = wz - o.z, lx = dx * o.uz - dz * o.ux, lz = dx * o.ux + dz * o.uz;
                    return lx > o.foot.minX && lx < o.foot.maxX && lz > o.foot.minZ && lz < o.foot.maxZ;
                }).map(o => o.y - own.y + (downtownFloors(o.piece) ? wallHeight(downtownFloors(o.piece)) : o.foot.height)));
            };
            for (const face of plan.faces) {
                if (face.side === WALL_SIDE.rear) { expect(face.look.sign).toBe(0); continue; }
                const mirror = face.side === WALL_SIDE.left ? -1 : 1;
                const low = face.look.kind === WALL_KIND.corner, box = low ? SIGN_LOW : SIGN_HIGH;
                const bottom = low ? SIGN_LOW.bottom : top - SIGN_HIGH.top - SIGN_HIGH.height;
                const onGround = face.fittings.filter(f => f.kind === 'door' || f.kind === 'meters' || f.kind === 'pipe').map(f => f.at * mirror);
                if (face.look.sign) {
                    signs++;
                    expect(box.from + box.width).toBeLessThan(depth);
                    for (let s = box.from; s <= box.from + box.width; s += 0.5) expect(before(face.side, s)).toBeLessThan(bottom);
                    if (low) for (const s of onGround) expect(s < box.from - 0.1 || s > box.from + box.width + 0.1, `${s}`).toBe(true);
                }
                for (const f of face.fittings) {
                    const s = f.at * mirror;
                    expect(s).toBeGreaterThan(0.3);
                    expect(s).toBeLessThan(depth - 0.3);
                    // Nothing on the ground before the shop window at the corner
                    if (low && (f.kind === 'door' || f.kind === 'meters')) expect(s).toBeGreaterThan(4.6);
                    const foot = { sill: 'y' in f ? f.y : 0, window: 'y' in f ? f.y : 0, cooler: 'y' in f ? f.y : 0, pipe: 0, door: 0, meters: 0, duct: 2.6, escape: 2.4 }[f.kind];
                    expect(before(face.side, s), `${own.piece} ${f.kind}`).toBeLessThan(foot + 1e-6);
                    checked++;
                }
                const places = [...onGround].sort((a, b) => a - b);
                for (let k = 1; k < places.length; k++) expect(places[k] - places[k - 1]).toBeGreaterThan(0.75);
            }
        }
        expect(signs).toBeGreaterThan(50);
        expect(checked).toBeGreaterThan(1500);
    });
});

describe('the models on the walls', () => {
    const plans = () => {
        const map = loadTestMap('bulli-bay');
        return [...planWalls(map.buildings, (x, z) => heightAt(map.hf, x, z))].map(([i, plan]) => ({ piece: map.buildings[i].piece, plan }));
    };

    it('take their colours and pictures from the kit\'s atlas', () => {
        const names = (atlas.palette.colors as [string][]).map(([name]) => name);
        for (const [name, at] of Object.entries(PALETTE)) expect(names[at], name).toBe(name);
        expect([PALETTE_AT.x, PALETTE_AT.y, PALETTE_AT.cell, PALETTE_AT.columns]).toEqual([atlas.palette.rect[0], atlas.palette.rect[1], atlas.palette.cell, atlas.palette.rect[2] / atlas.palette.cell]);
        for (const [name, rect] of Object.entries(DECALS)) {
            expect(atlas.decals[name].rect, name).toEqual(rect);
            expect(atlas.decals[name].pad, name).toBe(8);
        }
        // The tiles the walls are read back from
        for (const [name, x] of [['stucco', 0], ['brick', 512]] as const) expect(atlas.tiles[name]).toMatchObject({ rect: [x, 0, 512, 512], pad: 32, period: 4 });
    });

    it('stand outside their wall, face outwards and leave the street free', () => {
        const kinds = new Set<string>();
        for (const { plan } of plans()) {
            const { footprint: foot } = plan;
            for (const face of plan.faces) {
                face.fittings.forEach(f => kinds.add(f.kind));
                const parts = wallParts({ ...plan, faces: [face] }, 0);
                if (!parts) continue;
                const out = (i: number) => (face.side === WALL_SIDE.right ? parts.positions[i * 3] - foot.maxX
                    : face.side === WALL_SIDE.left ? foot.minX - parts.positions[i * 3] : foot.minZ - parts.positions[i * 3 + 2]);
                for (let i = 0; i < parts.positions.length / 3; i++) {
                    // An air conditioner reaches back into its window
                    expect(out(i)).toBeGreaterThan(-0.11);
                    expect(out(i)).toBeLessThan(1.1);
                    // No car has these in its way: they are not colliders
                    if (parts.positions[i * 3 + 1] < 2.5) expect(out(i)).toBeLessThan(0.31);
                }
                // Winding and normals agree (three.js draws the front of a face only)
                for (let t = 0; t < parts.index.length; t += 3) {
                    const [a, b, c] = [0, 1, 2].map(k => [0, 1, 2].map(j => parts.positions[parts.index[t + k] * 3 + j]));
                    const e = b.map((v, j) => v - a[j]), g = c.map((v, j) => v - a[j]);
                    const n = [e[1] * g[2] - e[2] * g[1], e[2] * g[0] - e[0] * g[2], e[0] * g[1] - e[1] * g[0]];
                    const m = parts.normals.subarray(parts.index[t] * 3, parts.index[t] * 3 + 3);
                    expect(n[0] * m[0] + n[1] * m[1] + n[2] * m[2]).toBeGreaterThan(0);
                }
            }
        }
        expect([...kinds].sort()).toEqual(['cooler', 'door', 'duct', 'escape', 'meters', 'pipe', 'sill', 'window']);
    }, 20_000);

    it('cost little: the phone\'s models a good part of a house less than the desktop\'s, the far ones next to nothing', () => {
        const all = plans().map(({ plan }) => [0, 1, 2].map(lod => (wallParts(plan, lod)?.index.length ?? 0) / 3));
        const mean = [0, 1, 2].map(lod => all.reduce((sum, tris) => sum + tris[lod], 0) / all.length);
        expect(mean[0]).toBeLessThan(700);
        expect(mean[1]).toBeLessThan(320);
        expect(mean[2]).toBeLessThan(40);
        for (const [near, mid, far] of all) {
            expect(near).toBeGreaterThanOrEqual(mid);
            expect(mid).toBeGreaterThanOrEqual(far);
            expect(near).toBeLessThan(3000);
        }
    });
});
