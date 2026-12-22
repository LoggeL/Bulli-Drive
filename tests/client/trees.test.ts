import { describe, expect, it } from 'vitest';
import { heightAt } from '../../src/shared/map/heightfield.js';
import { PLANT_COLLIDERS, type Plant } from '../../src/shared/map/plants.js';
import { MAP_IDS } from '../../src/shared/map/registry.js';
import { treeModel } from '../../src/client/world/treeModels.js';
import { TREE_BLEND, treeModelsAt } from '../../src/client/world/trees.js';
import { SNOW_HEIGHT, TREE_SIZE, TREE_SPECIES, treeSpecies, treeSpots } from '../../src/client/world/treeSpecies.js';
import { WORLD_QUALITY } from '../../src/client/world/worldQuality.js';
import { makeHeightfield } from '../shared/map/fixtures.js';
import { loadTestMap } from './loadTestMap.js';

// The client's trees (src/client/world/trees.ts, treeSpecies.ts,
// treeModels.ts): the plant list of the map gives place, size and collider,
// the client the species and the look

// Every model goes on this far below its foot (m at size 1)
const ROOTS = 0.5;

describe('the trees of a map', () => {
    it.each(MAP_IDS)('stand on their colliders and hang nowhere in the air (%s)', id => {
        const map = loadTestMap(id);
        const spots = treeSpots(map);
        const plants = map.plants.filter(p => p.kind === 'oak' || p.kind === 'cypress');
        expect(spots.map(s => [s.x, s.z, s.size])).toEqual(plants.map(p => [p.x, p.z, p.size]));
        let gap = 0;
        for (const s of spots) {
            // The foot of the trunk, half a metre wide at size 1, all round
            for (let a = 0; a < 8; a++) {
                const x = s.x + Math.cos(a * Math.PI / 4) * 0.4 * s.size, z = s.z + Math.sin(a * Math.PI / 4) * 0.4 * s.size;
                gap = Math.max(gap, (s.y - heightAt(map.hf, x, z)) / s.size);
            }
        }
        // The roots reach ROOTS deep (below)
        expect(gap).toBeLessThan(ROOTS / 2);
    });

    it('grow in groves: a neighbour is mostly the same species, though several live on the map', () => {
        const spots = treeSpots(loadTestMap('bulli-bay'));
        const share = new Map<string, number>();
        for (const s of spots) share.set(s.species, (share.get(s.species) ?? 0) + 1 / spots.length);
        expect(share.size).toBeGreaterThanOrEqual(4);
        let same = 0;
        for (const s of spots) {
            let best = Infinity, species = '';
            for (const o of spots) {
                const d = o === s ? Infinity : (o.x - s.x) ** 2 + (o.z - s.z) ** 2;
                if (d < best) { best = d; species = o.species; }
            }
            if (species === s.species) same++;
        }
        // Dice alone would give the sum of the squared shares
        const chance = [...share.values()].reduce((sum, p) => sum + p * p, 0);
        expect(same / spots.length).toBeGreaterThan(chance + 0.25);
    });

    it('are spruces with snow on the pass, and bare of snow in the valley and on the coast', () => {
        const alps = treeSpots(loadTestMap('alpen-pass'));
        const high = alps.filter(s => s.y > SNOW_HEIGHT.alpine + 10), low = alps.filter(s => s.y < SNOW_HEIGHT.alpine - 10);
        expect(high.length).toBeGreaterThan(20);
        expect(low.length).toBeGreaterThan(20);
        expect(high.every(s => s.species === 'spruce' && s.snow > 0.5)).toBe(true);
        expect(low.every(s => s.snow === 0)).toBe(true);
        expect(treeSpots(loadTestMap('bulli-bay')).every(s => s.snow === 0)).toBe(true);
    });

    it('puts no broadleaved tree on a summit, whatever the plant list says there', () => {
        const alps = loadTestMap('alpen-pass');
        const oaks = (y: number) => {
            const hf = makeHeightfield(() => y);
            return Array.from({ length: 60 }, (_, k) => treeSpecies({ kind: 'oak', x: -90 + 3 * k, z: (k * 37) % 180 - 90, size: 1, seed: k * 7919 } as Plant, { ...alps, hf }));
        };
        expect(new Set(oaks(60))).toEqual(new Set(['spruce']));
        expect(oaks(5)).toContain('beech');
    });
});

describe('the tree models', () => {
    it.each(TREE_SPECIES)('%s: rooted in the ground, as large as its size says, the trunk inside the collider', species => {
        for (const full of [true, false]) {
            const g = treeModel(species, full);
            g.computeBoundingBox();
            const { min, max } = g.boundingBox!;
            expect(min.y).toBeLessThan(-ROOTS);
            expect(max.y / TREE_SIZE[species].height).toBeGreaterThan(0.85);
            expect(max.y / TREE_SIZE[species].height).toBeLessThan(1.15);
            const reach = Math.max(max.x, -min.x, max.z, -min.z);
            expect(reach / TREE_SIZE[species].radius).toBeGreaterThan(0.7);
            // The slim columns lean out a little more for their size
            expect(reach / TREE_SIZE[species].radius).toBeLessThan(1.75);
            // Wood at bumper height: a car that stands at it stands at the
            // collider of the plant (oak or cypress), neither in the wood
            // nor before thin air
            const wood = woodRadius(g, 0.7);
            expect(wood).toBeGreaterThan(0.12);
            expect(wood).toBeLessThan(PLANT_COLLIDERS.cypress.r + 0.2);
            g.dispose();
        }
    });

    it('cost less than half in the distance', () => {
        for (const species of TREE_SPECIES) {
            const near = treeModel(species, true), mid = treeModel(species, false);
            const triangles = (g: typeof near) => (g.index ? g.index.count : g.attributes.position.count) / 3;
            expect(triangles(mid), species).toBeLessThan(triangles(near) * 0.5);
        }
    });
});

// How far from the axis the wood reaches at a height: its triangles cut by
// that plane (sway.y is 1 for wood)
function woodRadius(g: ReturnType<typeof treeModel>, y: number): number {
    const p = g.attributes.position, sway = g.attributes.sway, index = g.index!;
    let r = 0;
    for (let t = 0; t < index.count; t += 3) {
        for (let e = 0; e < 3; e++) {
            const a = index.getX(t + e), b = index.getX(t + (e + 1) % 3);
            if (sway.getY(a) < 1 || (p.getY(a) < y) === (p.getY(b) < y)) continue;
            const s = (y - p.getY(a)) / (p.getY(b) - p.getY(a));
            r = Math.max(r, Math.hypot(p.getX(a) + (p.getX(b) - p.getX(a)) * s, p.getZ(a) + (p.getZ(b) - p.getZ(a)) * s));
        }
    }
    return r;
}

describe('the model for a distance', () => {
    it('is never none up to the sight, and two only while they fade into each other', () => {
        for (const detail of ['high', 'mid', 'low'] as const) {
            const quality = WORLD_QUALITY[detail].trees;
            for (let d = 0; d < quality.sight; d += 0.5) {
                const bits = treeModelsAt(d, quality, true);
                const models = [1, 2, 4].filter(b => bits & b).length;
                // Phones have no near model, so nothing fades there
                const blending = [quality.near, quality.mid].some(border => d > border - TREE_BLEND && d < border);
                expect(models, `${detail} at ${d} m`).toBe(blending ? 2 : 1);
            }
            expect(treeModelsAt(quality.sight + 1, quality, true)).toBe(0);
        }
    });

    it('stays the light model far away while the pictures are not baked', () => {
        const quality = WORLD_QUALITY.high.trees;
        expect(treeModelsAt(quality.sight / 2, quality, false)).toBe(2);
    });
});
