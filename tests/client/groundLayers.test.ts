import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import type { MapData } from '../../src/shared/map/mapData.js';
import { MAP_REGISTRY } from '../../src/shared/map/registry.js';
import { buildRoadNetwork } from '../../src/shared/map/roadNetwork.js';
import { SURFACE, ZONE } from '../../src/shared/map/types.js';
import { coverCells, GROWS, GrowthMap, maxCoverCells } from '../../src/client/world/groundCover.js';
import { buildGroundLayers } from '../../src/client/world/groundLayers.js';
import { buildGroundMask, buildMoisture, MASK_NEAR, MASK_RANGE } from '../../src/client/world/groundMask.js';
import { showRoads } from '../../src/client/world/roads.js';
import { edge, makeHeightfield, network, node, PROFILE } from '../shared/map/fixtures.js';

// What the shaders know about the ground (src/client/world/groundMask.ts,
// groundLayers.ts) and where plants are drawn at all (groundCover.ts)

vi.mock('../../src/client/world/textures.js', async () => {
    const { Texture } = await import('three');
    return { worldTexture: () => new Texture() };
});

const COLS = 101;
// Texel of the grid point at (x, z) of the fixture (2 m grid from -100 m)
const texel = (x: number, z: number) => (((z + 100) / 2) * COLS + (x + 100) / 2) * 4;

// A paved street 10 m wide along z = 0 with a 3 m sidewalk to one side, a
// track 6 m wide along z = 60, a house at (40, -40)
function testMap(hf = makeHeightfield(() => 10)): MapData {
    const net = buildRoadNetwork(network(
        [node('a', -90, 0), node('b', 90, 0), node('c', -90, 60), node('d', 90, 60)],
        [edge('ab', 'a', 'b', [], { profile: 'street' }), edge('cd', 'c', 'd', [], { profile: 'dirt' })],
        { profiles: { street: { ...PROFILE, curb: { left: true, right: false, height: 0.12 }, sidewalk: { left: 3, right: 0 } }, dirt: { ...PROFILE, width: 6, surface: 'dirt' } } }
    ));
    return {
        net, hf, plants: [], structures: [], buildings: [{ piece: 'beach_w8_f1', x: 40, z: -40, ux: 0, uz: 1 }],
        atmosphere: MAP_REGISTRY['bulli-bay'].atmosphere
    } as unknown as MapData;
}

describe('the ground mask', () => {
    const mask = buildGroundMask(testMap());
    const metres = (x: number, z: number, channel: number) => mask.data[texel(x, z) + channel] / 255 * MASK_RANGE - MASK_NEAR;

    it('holds the distance to the edge of the street, beyond its sidewalk, and of the track apart from it', () => {
        // Which side is left follows from the walk itself: 5 + 3 m there, 5 m here
        const [near, far] = [metres(0, 10, 0), metres(0, -10, 0)].sort((a, b) => a - b);
        expect(near).toBeCloseTo(2, 1);
        expect(far).toBeCloseTo(5, 1);
        // On the road: negative, as deep as the texel goes
        expect(metres(0, 0, 0)).toBeCloseTo(-MASK_NEAR, 1);
        // The track's edge is 3 m from its middle
        expect(metres(0, 66, 1)).toBeCloseTo(3, 1);
        expect(metres(0, 60, 1)).toBeCloseTo(-3, 1);
        // Neither knows the other
        expect(metres(0, 60, 0)).toBeCloseTo(MASK_RANGE - MASK_NEAR, 1);
        expect(metres(0, 0, 1)).toBeCloseTo(MASK_RANGE - MASK_NEAR, 1);
    });

    it('marks the ground at a street with a kerb as town, at the track not', () => {
        expect(mask.kerb[texel(0, 8) / 4]).toBe(1);
        expect(mask.kerb[texel(0, 66) / 4]).toBe(0);
    });

    it('keeps plants out of the house and away from its walls', () => {
        // The piece reaches from -11.4 m to the front at its origin, 8 m wide
        expect(mask.data[texel(40, -46) + 2]).toBe(0);
        expect(mask.data[texel(40, -36) + 2]).toBe(255);
        expect(mask.data[texel(50, -46) + 2]).toBe(255);
    });
});

describe('the paved banks of a flood channel', () => {
    // Concrete between x = -40 and 40: from the street's middle up a bank to
    // z = -20, and one cell more than the walk covers on the other side. A
    // second patch without a road far off, and one of grass in the bank
    const layers = (concrete: (x: number, z: number) => boolean) => {
        const hf = makeHeightfield(() => 10);
        for (let k = 0; k < hf.surface.length; k++) {
            if (concrete(-100 + 2 * (k % COLS), -100 + 2 * Math.floor(k / COLS))) hf.surface[k] = SURFACE.concrete;
        }
        return { hf, ...buildGroundLayers(testMap(hf), hf) };
    };
    // Which side has the walk is up to the network
    const walkSide = Math.sign(buildGroundMask(testMap()).data[texel(0, -10)] - buildGroundMask(testMap()).data[texel(0, 10)]);
    const { hf, data, width, height, banks } = layers((x, z) => {
        const beside = -z * walkSide;
        return Math.abs(x) <= 40 && beside <= 20 && beside >= -9 && !(x === 20 && beside === 14);
    });
    const bank = (x: number, beside: number) => data[width * height * 12 + texel(x, -beside * walkSide) + 3];

    it('are the concrete beside the roads, all the way to the road\'s edge, and nothing else', () => {
        expect(banks).toBe(true);
        for (const beside of [6, 10, 16]) expect(bank(0, beside), `${beside} m`).toBe(255);
        // The other side has no concrete beyond the walk's own cell
        expect(bank(0, -8)).toBe(0);
        expect(bank(0, 26)).toBe(0);
        expect(bank(60, 10)).toBe(0);
        // Grass in the bank stays grass (a soft edge from its neighbours)
        expect(bank(20, 14)).toBeLessThan(255);
    });

    it('carry no plants', () => {
        const growth = new GrowthMap({ data, width, height, banks }, hf, true);
        const [near, far] = [-8 * walkSide, -14 * walkSide].sort((a, b) => a - b);
        expect(growth.any(-12, near, far - near)).toBe(false);
        expect(growth.any(60, near, far - near)).toBe(true);
    });

    it('do not appear where a concrete road only covers its own cells', () => {
        expect(layers((x, z) => Math.abs(x) <= 80 && Math.abs(z) <= 6).banks).toBe(false);
    });
});

describe('the moisture', () => {
    it('gathers in the valley, runs down it, and leaves the ridges dry', () => {
        // A valley along x = 0 that falls towards +z, its sides 1 in 4
        const wet = buildMoisture(makeHeightfield((x, z) => 30 + Math.abs(x) * 0.25 - z * 0.05));
        const at = (x: number, z: number) => wet[texel(x, z) / 4];
        expect(at(0, 60)).toBeGreaterThan(at(40, 60) + 60);
        // A gully 24 m wide in a plane: the same hollow all along (away from
        // the border), but more water the further down
        const gully = buildMoisture(makeHeightfield((x, z) => 30 + Math.min(Math.abs(x), 12) * 0.25 - z * 0.05));
        expect(gully[texel(0, 50) / 4]).toBeGreaterThan(gully[texel(0, -50) / 4] + 20);
        const ridge = buildMoisture(makeHeightfield(x => 30 - Math.abs(x) * 0.25));
        expect(ridge[texel(0, 0) / 4]).toBeLessThan(ridge[texel(60, 0) / 4]);
    });
});

describe('where plants grow', () => {
    // Wild land west of x = 0, houses' ground east of it
    const hf = makeHeightfield(() => 10, x => (x < 0 ? ZONE.wild : ZONE.downtown));
    const growth = new GrowthMap(buildGroundLayers(testMap(hf), hf), hf, true);

    it('is nowhere on a street, in the open country beside it, and has bushes in the wild only', () => {
        expect(growth.any(-60, -3, 2)).toBe(false);
        for (const what of [GROWS.any, GROWS.open, GROWS.bushes]) expect(growth.any(-60, 40, 5, what)).toBe(true);
        expect(growth.any(70, 40, 5)).toBe(true);
        expect(growth.any(70, 40, 5, GROWS.bushes)).toBe(false);
        // Town ground (the street's kerb) carries short grass, no meadow
        expect(growth.any(-60, 5, 2)).toBe(true);
        expect(growth.any(-60, 5, 2, GROWS.open)).toBe(false);
    });

    it('is nowhere under water and beyond the map', () => {
        const low = makeHeightfield(() => -3, () => ZONE.wild);
        const layers = buildGroundLayers(testMap(low), low);
        expect(new GrowthMap(layers, low, true).any(-60, 40, 5)).toBe(false);
        // A dry map may lie below 0
        expect(new GrowthMap(layers, low, false).any(-60, 40, 5)).toBe(true);
        expect(growth.any(400, 400, 5)).toBe(false);
    });
});

describe('the cells of the ground cover', () => {
    it('are all squares that reach into the circle of sight, never more than the buffer holds', () => {
        for (const [size, sight] of [[5, 18], [10, 52], [12, 88], [40, 130]]) {
            const out = new Float32Array(maxCoverCells(size, sight) * 2);
            for (const [x, z] of [[0, 0], [size / 2, size / 2], [-123.4, 57.9], [size * 7 - 0.01, -size * 3 + 0.01]]) {
                const count = coverCells(x, z, size, sight, () => true, out);
                // Independent count: a fine raster of the circle
                const cells = new Set<string>();
                for (let a = 0; a < 720; a++) {
                    for (let r = 0; r <= 1; r += 0.01) {
                        cells.add([Math.floor((x + Math.cos(a * Math.PI / 360) * sight * r) / size), Math.floor((z + Math.sin(a * Math.PI / 360) * sight * r) / size)].join());
                    }
                }
                const listed = new Set(Array.from({ length: count }, (_, k) => [Math.round(out[k * 2] / size), Math.round(out[k * 2 + 1] / size)].join()));
                expect(listed.size).toBe(count);
                for (const cell of cells) expect(listed.has(cell), `${cell} of ${size} m at ${x}, ${z}`).toBe(true);
                // And none lies outside
                for (let k = 0; k < count; k++) {
                    const nearest = new THREE.Box2(new THREE.Vector2(out[k * 2], out[k * 2 + 1]), new THREE.Vector2(out[k * 2] + size, out[k * 2 + 1] + size))
                        .distanceToPoint(new THREE.Vector2(x, z));
                    expect(nearest).toBeLessThanOrEqual(sight + 1e-3);
                }
            }
        }
    });
});

describe('the road blocks in sight', () => {
    it('are drawn up to their layer\'s distance, layers without one always', () => {
        const block = (layer: string, x: number) => {
            const mesh = new THREE.Mesh(new THREE.BoxGeometry(100, 1, 100).translate(x, 0, 0));
            mesh.geometry.computeBoundingBox();
            mesh.userData.layer = layer;
            return mesh;
        };
        // The nearest edges at 0, 350 and 450 m
        const group = new THREE.Group().add(block('walk', 0), block('walk', 400), block('walk', 500), block('asphalt', 5000));
        const shown = () => group.children.map(mesh => mesh.visible);
        showRoads(group, 0, 0, { walk: 420 });
        expect(shown()).toEqual([true, true, false, true]);
        showRoads(group, 100, 0, { walk: 420 });
        expect(shown()).toEqual([true, true, true, true]);
        showRoads(group, 0, 0, {});
        expect(shown()).toEqual([true, true, true, true]);
    });
});
