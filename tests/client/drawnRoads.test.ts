import { describe, expect, it } from 'vitest';
import { DrawnRoads, drawnGround, roadStep, setDrawnRoads } from '../../src/client/world/drawnRoads.js';
import { AREA_LIFT, buildRoadGeometry, KERB_WIDTH, ROAD_LIFT, type MeshArrays } from '../../src/client/world/roadGeometry.js';
import { mapFor } from '../../src/server/maps.js';
import { buildRoadNetwork } from '../../src/shared/map/roadNetwork.js';
import { createGroundWorld } from '../../src/shared/sim/scenarios.js';
import { edge, network, node, PROFILE } from '../shared/map/fixtures.js';

// The height of the drawn roads (world/drawnRoads.ts) against the geometry
// it is read from: a street with kerbs, a junction, and the whole of Bulli
// Bay. A wheel over a kerb by hand from the circle it is.

const KERB = 0.15;
const kerbed = { ...PROFILE, curb: { left: true, right: true, height: KERB }, sidewalk: { left: 2, right: 0 } };
const street = (height: (x: number, z: number) => number) => {
    // 40 m along +x, 10 m wide: left (-z) a sidewalk 2 m wide, right a bare kerb stone
    const net = buildRoadNetwork(network([node('a', 0, 0), node('b', 40, 0)], [edge('ab', 'a', 'b')], { profiles: { road: kerbed } }));
    return new DrawnRoads(Object.values(buildRoadGeometry(net, height)));
};
const flat = () => 0;

describe('the height of a street', () => {
    it('is the asphalt, a kerb higher the sidewalk and the kerb stone, and nothing beside them', () => {
        const roads = street(flat);
        for (const x of [0.5, 7, 21.3, 39.5]) {
            for (const z of [-4.99, 0, 1.7, 4.99]) expect(roads.heightAt(x, z), `${x} ${z}`).toBeCloseTo(ROAD_LIFT, 6);
            for (const z of [-5.01, -6, -6.99, 5.01, 5 + KERB_WIDTH - 0.01]) expect(roads.heightAt(x, z), `${x} ${z}`).toBeCloseTo(KERB, 6);
            for (const z of [-7.01, 5 + KERB_WIDTH + 0.01, 300]) expect(roads.heightAt(x, z), `${x} ${z}`).toBe(-Infinity);
        }
        expect(roads.heightAt(-0.1, 0)).toBe(-Infinity);
    });

    it('goes up and down with the ground', () => {
        const slope = (x: number, z: number) => 3 + 0.1 * x - 0.02 * z;
        const roads = street(slope);
        expect(roads.heightAt(13, -6)).toBeCloseTo(slope(13, -6) + KERB, 5);
        expect(roads.heightAt(13, 2)).toBeCloseTo(slope(13, 2) + ROAD_LIFT, 5);
    });
});

describe('the height of a whole map', () => {
    // Every triangle of the road meshes seen from above, by layer
    const map = mapFor('bulli-bay');
    const layers = buildRoadGeometry(map.net, map.simWorld.terrainHeight);
    const roads = new DrawnRoads(Object.values(layers));
    const flats: { layer: string; p: number[] }[] = [];
    for (const [layer, { positions: P, index }] of Object.entries(layers) as [string, MeshArrays][]) {
        for (let t = 0; t < index.length; t += 3) {
            const p = [0, 1, 2].flatMap(k => P.slice(index[t + k] * 3, index[t + k] * 3 + 3));
            const area = (p[3] - p[0]) * (p[8] - p[2]) - (p[5] - p[2]) * (p[6] - p[0]);
            if (Math.abs(area) > 1e-4) flats.push({ layer, p });
        }
    }
    const inside = (p: number[], x: number, z: number) => {
        const side = (a: number, b: number) => (p[b] - p[a]) * (z - p[a + 2]) - (p[b + 2] - p[a + 2]) * (x - p[a]);
        const s = [side(0, 3), side(3, 6), side(6, 0)];
        return s.every(v => v >= 0) || s.every(v => v <= 0);
    };
    const heightIn = (p: number[], x: number, z: number) => {
        const ux = p[3] - p[0], uz = p[5] - p[2], vx = p[6] - p[0], vz = p[8] - p[2];
        const det = ux * vz - uz * vx, a = ((x - p[0]) * vz - (z - p[2]) * vx) / det, b = (ux * (z - p[2]) - uz * (x - p[0])) / det;
        return p[1] + a * (p[4] - p[1]) + b * (p[7] - p[1]);
    };

    it('covers every triangle: sidewalks, corners of junctions, lots, the plaza', () => {
        expect(new Set(flats.map(flat => flat.layer))).toEqual(new Set(Object.keys(layers).filter(layer => layers[layer as keyof typeof layers].index.length)));
        let lowest = Infinity;
        for (const { p } of flats) {
            const x = (p[0] + p[3] + p[6]) / 3, y = (p[1] + p[4] + p[7]) / 3, z = (p[2] + p[5] + p[8]) / 3;
            lowest = Math.min(lowest, roads.heightAt(x, z) - y);
        }
        expect(lowest).toBeGreaterThan(-1e-3);
    });

    it('is the highest of the triangles over each other, as the camera sees it', () => {
        // Spread over the map; the walks (corners overlap the straights) more densely
        const walks = flats.filter(flat => flat.layer === 'walk');
        const spots = [...flats.filter((_, i) => i % 200 === 0), ...walks.filter((_, i) => i % 60 === 0)];
        expect(spots.length).toBeGreaterThan(250);
        for (const { p } of spots) {
            const x = p[0] * 0.5 + p[3] * 0.3 + p[6] * 0.2, z = p[2] * 0.5 + p[5] * 0.3 + p[8] * 0.2;
            let highest = -Infinity;
            for (const { p: q } of flats) if (inside(q, x, z)) highest = Math.max(highest, heightIn(q, x, z));
            expect(roads.heightAt(x, z), `${x} ${z}`).toBeCloseTo(highest, 3);
        }
    });
});

describe('a wheel over a kerb', () => {
    const roads = street(flat);
    const RADIUS = 0.38, HALF = 0.12;
    // Straight at the sidewalk: distance of its middle from the kerb (m, - = still on the road)
    const straight = (d: number) => roads.wheelLift(20, -5 - d, 0, -1, RADIUS, HALF, 0, 0, 0);
    const along = (d: number) => roads.wheelLift(20, -5 - d, 1, 0, RADIUS, HALF, 0, 0, 0);
    // A circle that touches an edge at this distance from its middle: how far its lowest point is up
    const arc = (d: number, radius = RADIUS) => KERB - radius + Math.sqrt(radius * radius - d * d);

    it('climbs on the arc of its radius: from 27 cm before the edge up to the top right over it', () => {
        expect(straight(-1)).toBeCloseTo(ROAD_LIFT, 6);
        // Where the arc meets the asphalt: r² - (r - 0.115)² = 0.27²
        expect(straight(-0.28)).toBeCloseTo(ROAD_LIFT, 6);
        for (const d of [-0.2, -0.1, -0.03]) expect(straight(d), `${d}`).toBeCloseTo(arc(d), 5);
        expect(straight(0)).toBeCloseTo(KERB, 5);
        expect(straight(1)).toBeCloseTo(KERB, 6);
        // And off its outer edge, 2 m on, down to the ground
        expect(straight(2.2)).toBeCloseTo(arc(0.2), 5);
        expect(straight(2.4)).toBe(0);
    });

    it('never jumps on the way', () => {
        // The arc is steepest where it meets the ground behind the sidewalk,
        // 0.30 m off its edge: 0.30 / 0.23 up per metre
        let last = straight(-0.6);
        for (let d = -0.6; d < 2.6; d += 0.004) {
            const now = straight(d);
            expect(Math.abs(now - last), `at ${d}`).toBeLessThan(0.004 * 1.33);
            last = now;
        }
    });

    it('climbs sideways over the shoulder of the tyre, not from beside the kerb', () => {
        expect(along(-0.13)).toBeCloseTo(ROAD_LIFT, 6);
        // Half way over the shoulder: the circle seen from the front, stretched by radius / half
        expect(along(-0.06)).toBeCloseTo(arc(0.06 * RADIUS / HALF), 5);
        expect(along(0.01)).toBeCloseTo(KERB, 6);
    });

    it('stands on a slope as on the flat: the slope is the sim\'s', () => {
        const steep = (x: number, z: number) => 0.2 * x + 0.1 * z;
        const hill = street(steep);
        // On every spot, also just before the next triangle up the slope
        for (const [z, lift] of [[0, ROAD_LIFT], [-6, KERB]]) {
            for (let x = 12; x < 28; x += 0.07) {
                expect(hill.wheelLift(x, z, 1, 0, RADIUS, HALF, steep(x, z), 0.2, 0.1), `${x} ${z}`).toBeCloseTo(lift, 5);
            }
        }
    });

    it('is not lifted off the road or off the map', () => {
        expect(roads.wheelLift(20, 9, 1, 0, RADIUS, HALF, 0, 0, 0)).toBe(0);
        expect(roads.wheelLift(5000, 9, 1, 0, RADIUS, HALF, 0, 0, 0)).toBe(0);
        // A ramp on the road is the sim's ground: the road lies under it
        expect(roads.wheelLift(20, 0, 1, 0, RADIUS, HALF, 0.8, 0, 0)).toBe(0);
    });
});

describe('what a car stands on', () => {
    it('is the drawn road up to a kerb\'s height, not the top of a wall the ground falls away from', () => {
        expect(roadStep(-1)).toBe(0);
        expect(roadStep(KERB)).toBe(KERB);
        expect(roadStep(0.3)).toBe(0.3);
        expect(roadStep(0.55)).toBeCloseTo(0.15, 9);
        expect(roadStep(2)).toBe(0);
    });

    it('is the sim\'s ground without roads on it', () => {
        const world = createGroundWorld(() => 7);
        expect(drawnGround(world, 20, 0)).toBe(7);
        setDrawnRoads(street(() => 7));
        expect(drawnGround(world, 20, 0)).toBeCloseTo(7 + ROAD_LIFT, 5);
        expect(drawnGround(world, 20, -6)).toBeCloseTo(7 + KERB, 5);
        expect(drawnGround(world, 20, 50)).toBe(7);
        setDrawnRoads(null);
        expect(drawnGround(world, 20, -6)).toBe(7);
    });

    it('is not the face of a wall', () => {
        const wall = (rise: number) => new DrawnRoads([{ positions: [0, 0, 0, 0, 0, 9, 1, rise, 0], index: [0, 1, 2] }]);
        expect(wall(0.9).heightAt(0.5, 1)).toBeCloseTo(0.45, 6);
        expect(wall(3).heightAt(0.5, 1)).toBe(-Infinity);
    });

    it('is a lot at its own lift', () => {
        const net = buildRoadNetwork(network([], [], {
            areas: [{ id: 'lot', polygon: [[0, 0], [30, 0], [30, 20], [0, 20]], surface: 'asphalt', markings: 'none', connects: [] } as never]
        }));
        expect(new DrawnRoads(Object.values(buildRoadGeometry(net, flat))).heightAt(12, 9)).toBeCloseTo(AREA_LIFT, 6);
    });
});
