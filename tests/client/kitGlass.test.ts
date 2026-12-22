import { describe, expect, it } from 'vitest';
import { numberWindows, shiftWindows, WINDOW_TURNS } from '../../src/client/render/kitGlass.js';

// The windows of the building kit (render/kitGlass.ts): each gets a number in
// its texture coordinates, by which the shader decides who is at home at
// night. The numbers must not touch what is drawn, and must not change when
// a coarser model of the house takes over.

interface Quad { x: number; y: number; z?: number; u: number; v: number; size?: number }

/** Separate upright 1 x 1 m quads, each showing `size` of the atlas from (u, v). */
function quads(list: Quad[]) {
    const positions: number[] = [], uvs: number[] = [], index: number[] = [];
    list.forEach(({ x, y, z = 0, u, v, size = 0.1 }, q) => {
        for (const [i, j] of [[0, 0], [1, 0], [1, 1], [0, 1]]) {
            positions.push(x + i, y + j, z);
            uvs.push(u + i * size, v + j * size);
        }
        index.push(...[0, 1, 2, 0, 2, 3].map(k => q * 4 + k));
    });
    return { positions: new Float32Array(positions), uvs: new Float32Array(uvs), index: new Uint32Array(index) };
}

// Places in the atlas (tools/models/buildings/atlas.json): a sash window, a
// shop front, brick, a steel door
const SASH = { u: 0.01, v: 0.76 }, SHOP = { u: 0.3, v: 0.55 }, BRICK = { u: 0.3, v: 0.05 }, STEEL_DOOR = { u: 0.26, v: 0.88 };

const turnsOf = (uvs: Float32Array, quad: number) => [0, 1, 2, 3].map(k => Math.floor(uvs[(quad * 4 + k) * 2]));

describe('numbers of the windows', () => {
    it('are whole turns of the atlas, one per window, on windows only', () => {
        const before = quads([{ x: 0, y: 1, ...SASH }, { x: 3, y: 1, ...SHOP }, { x: 6, y: 1, ...BRICK }, { x: 9, y: 0, ...STEEL_DOOR }]);
        const after = quads([{ x: 0, y: 1, ...SASH }, { x: 3, y: 1, ...SHOP }, { x: 6, y: 1, ...BRICK }, { x: 9, y: 0, ...STEEL_DOOR }]);
        expect(numberWindows(after)).toHaveLength(2);
        for (const window of [0, 1]) {
            const turns = turnsOf(after.uvs, window);
            expect(new Set(turns).size).toBe(1);
            expect(turns[0]).toBeGreaterThanOrEqual(1);
            expect(turns[0]).toBeLessThanOrEqual(WINDOW_TURNS);
        }
        expect(turnsOf(after.uvs, 2)).toEqual([0, 0, 0, 0]);
        expect(turnsOf(after.uvs, 3)).toEqual([0, 0, 0, 0]);
        // Same place in the repeating atlas
        after.uvs.forEach((value, i) => expect(value - Math.floor(value)).toBeCloseTo(before.uvs[i], 5));
    });

    it('leave a wall alone that only starts in the window part of the atlas', () => {
        const wall = quads([{ x: 0, y: 0, u: 0.4, v: 0.8, size: 0.19 }]);
        expect(numberWindows(wall)).toEqual([]);
        expect(turnsOf(wall.uvs, 0)).toEqual([0, 0, 0, 0]);
    });

    it('differ along a front, so its windows do not light up together', () => {
        const front = quads(Array.from({ length: 24 }, (_, i) => ({ x: (i % 8) * 2.5, y: 1 + Math.floor(i / 8) * 3, ...SASH })));
        const numbers = numberWindows(front).map(w => w.turns);
        expect(new Set(numbers).size).toBeGreaterThan(8);
        // 0 would be a wall
        expect(Math.min(...numbers)).toBe(1);
        expect(Math.max(...numbers)).toBeLessThanOrEqual(WINDOW_TURNS);
    });

    it('stay with the window in the coarser models, whose windows sit a little off', () => {
        const places = Array.from({ length: 12 }, (_, i) => ({ x: (i % 4) * 2.5, y: 1 + Math.floor(i / 4) * 3 }));
        const fine = quads(places.map(p => ({ ...p, ...SASH })));
        const finest = numberWindows(fine);
        // The corner house's coarse model keeps only some of the windows
        const kept = [1, 4, 6, 11];
        const coarse = quads(kept.map(i => ({ ...places[i], z: 0.32, ...SASH })));
        expect(numberWindows(coarse, finest).map(w => w.turns)).toEqual(kept.map(i => finest[i].turns));
    });

    it('shift per house, the walls stay', () => {
        const street = quads([{ x: 0, y: 1, ...SASH }, { x: 3, y: 1, ...BRICK }]);
        const [{ turns }] = numberWindows(street);
        const shifts = [[0, 0], [30, 0], [60, 0], [90, 0], [0, 40]].map(([x, z]) => {
            const uvs = street.uvs.slice();
            shiftWindows(uvs, 0, 8, x, z);
            expect(turnsOf(uvs, 1)).toEqual([0, 0, 0, 0]);
            const now = turnsOf(uvs, 0);
            expect(new Set(now).size).toBe(1);
            return now[0] - turns;
        });
        expect(new Set(shifts).size).toBeGreaterThan(2);
        for (const shift of shifts) expect(shift).toBeGreaterThanOrEqual(0);
    });
});
