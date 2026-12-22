import { describe, expect, it } from 'vitest';
import { SURFACE } from '../../../src/shared/map/types.js';
import { createBotCourse, drivingPath, ROOM_CAR, ROOM_MAX, roadRoom, smoothestLine } from '../../../src/shared/race/drivingLine.js';
import { roundCorners, samplePath, type Polyline } from '../../../src/shared/race/geometry.js';
import { profileTime, speedProfile } from '../../../src/shared/race/racingLine.js';
import type { TrackDef } from '../../../src/shared/race/types.js';
import { FLAT_TERRAIN } from '../../../src/shared/sim/scenarios.js';
import { createVehicleParams } from '../../../src/shared/sim/vehicleClasses.js';
import { createSimWorld, type ColliderInput, type RampDef, type SimWorld } from '../../../src/shared/world/colliders.js';

// The line the bots drive (docs/sim-v3-design.md, 5.8): the room beside the
// middle of the road in a world laid out by hand, and out-in-out within it.

// Asphalt within `half` metres of the way the caller gives (distance to its
// middle), grass beyond
function world(distance: (x: number, z: number) => number, half: number, colliders: ColliderInput[] = [], ramps: RampDef[] = []): SimWorld {
    return {
        ...createSimWorld({ ...FLAT_TERRAIN, size: 2000 }, colliders, ramps),
        surfaceAt: (x, z) => distance(x, z) <= half ? SURFACE.asphalt : SURFACE.grass
    };
}

// 400 m north along x = 0 (left of it is +x)
const STRAIGHT = samplePath(roundCorners([{ x: 0, z: 0 }, { x: 0, z: 400 }], false, 0));
const at = (line: Polyline, s: number) => line.points.findIndex(p => p.s >= s);

describe('roadRoom', () => {
    it('leaves half a car and half a metre to the edge of the road, 6 m at most', () => {
        // 7 m to the edge less 1.05 + 0.5 = 5.45 m, in steps of 0.5: 5 m
        const narrow = roadRoom(STRAIGHT, world(x => Math.abs(x), 7));
        expect(ROOM_CAR).toBe(1.05);
        expect(new Set(narrow.left)).toEqual(new Set([5]));
        expect(new Set(narrow.right)).toEqual(new Set([5]));
        const wide = roadRoom(STRAIGHT, world(x => Math.abs(x), 50));
        expect(wide.left[100]).toBe(ROOM_MAX);
    });

    it('keeps a metre more from a wall, on its side only, and tapers towards it', () => {
        // A wall on the left with its face at x = 5, from z = 180 to 220. A
        // Bulli is 1.3 m wide from its middle to the side in the sim: its
        // middle must stay 1.3 + 1 m away, at 2.7; in steps: 2.5
        const { left, right } = roadRoom(STRAIGHT, world(x => Math.abs(x), 50, [{ kind: 'box', x: 5.5, z: 200, hw: 0.5, hd: 20, top: 3 }]));
        expect(left[at(STRAIGHT, 200)]).toBe(2.5);
        expect(right[at(STRAIGHT, 200)]).toBe(6);
        // 3.5 m of room come back at 0.12 per metre: after 29 m
        expect(left[at(STRAIGHT, 120)]).toBe(6);
        for (let i = 1; i < left.length; i++) expect(Math.abs(left[i] - left[i - 1])).toBeLessThanOrEqual(0.24 + 1e-9);
        expect(left[at(STRAIGHT, 236)]).toBeGreaterThan(2.5);
        expect(left[at(STRAIGHT, 236)]).toBeLessThan(6);
    });

    it('stays near the middle of a ramp, and from 30 m before it', () => {
        // 8 m wide: 4 less 1.05 + 1 = 1.95 m, in steps 1.5
        const ramp: RampDef = { x: 0, z: 200, yaw: 0, width: 8, length: 12, height: 2 };
        const { left, right } = roadRoom(STRAIGHT, world(x => Math.abs(x), 50, [], [ramp]));
        for (const s of [168, 180, 200]) {
            expect(left[at(STRAIGHT, s)], `left at ${s}`).toBe(1.5);
            expect(right[at(STRAIGHT, s)], `right at ${s}`).toBe(1.5);
        }
        expect(left[at(STRAIGHT, 100)]).toBe(6);
        // Beyond it the road is free again (the taper only)
        expect(left[at(STRAIGHT, 250)]).toBe(6);
    });
});

describe('smoothestLine', () => {
    // 200 m north, a right bend of R = 20 (towards -x), 200 m west
    const bend = samplePath(roundCorners([{ x: 0, z: 0 }, { x: 0, z: 200 }, { x: -200, z: 200 }], false, 20));
    const room = (m: number) => new Float64Array(bend.points.length).fill(m);

    it('goes out, in, out through a bend and never leaves the room', () => {
        const lat = smoothestLine(bend, room(4), room(4));
        for (const v of lat) expect(Math.abs(v)).toBeLessThanOrEqual(4);
        // The bend turns right: its inside is the negative side. The arc
        // runs from s = 180 to 211
        expect(lat[at(bend, 195)]).toBeCloseTo(-4, 1);
        expect(Math.max(...lat.slice(at(bend, 120), at(bend, 180)))).toBeGreaterThan(2.5);
        expect(Math.max(...lat.slice(at(bend, 212), at(bend, 272)))).toBeGreaterThan(2.5);
        // The ends stay in the middle of the road
        expect([lat[0], lat[lat.length - 1]]).toEqual([0, 0]);
    });

    it('makes the bend wider and quicker', () => {
        const course = { line: bend, lane: { left: room(4), right: room(4), best: smoothestLine(bend, room(4), room(4)) } };
        const tightest = (line: Polyline) => 1 / Math.max(...line.points.map(p => Math.abs(p.curvature)));
        expect(tightest(bend)).toBeCloseTo(20, 1);
        // The widest arc in 4 m of room on either side of a right angle,
        // R(√2 - 1) = 20(√2 - 1) + 4√2 + 4, has R = 43. The line bends least
        // over all of its length instead: tighter at the apex, gentler before
        const wide = tightest(drivingPath(course as never, 1));
        expect(wide).toBeGreaterThan(24);
        expect(wide).toBeLessThan(43.4);
        // At 0.85 · 0.99 · 9.81 m/s² that takes the bend at 14.5 instead of
        // 12.9 m/s, and the brakes go on later: more than a second
        const bulli = createVehicleParams('bulli');
        const time = (line: Polyline) => profileTime(line, bulli, speedProfile(line, bulli));
        expect(time(bend) - time(drivingPath(course as never, 1))).toBeGreaterThan(1);
        // Half of the way: something in between; none: the line itself
        const half = tightest(drivingPath(course as never, 0.5));
        expect(half).toBeGreaterThan(21);
        expect(half).toBeLessThan(tightest(drivingPath(course as never, 1)));
        expect(drivingPath(course as never, 0)).toBe(bend);
    });

    it('stays in the middle without room, and straight on a straight', () => {
        expect(Math.max(...smoothestLine(bend, room(0), room(0)).map(Math.abs))).toBe(0);
        const n = STRAIGHT.points.length;
        const lat = smoothestLine(STRAIGHT, new Float64Array(n).fill(5), new Float64Array(n).fill(5));
        expect(Math.max(...lat.map(Math.abs))).toBeLessThan(1e-9);
    });
});

describe('createBotCourse', () => {
    it('gives the bots surfaces, heights and one place on the road per point of the line', () => {
        const track: TrackDef = {
            id: 'hill-sprint', name: '', kind: 'sprint', laps: 1, mapVersion: 1, trackVersion: 1,
            centerline: [{ x: 0, z: 0 }, { x: 0, z: 200 }, { x: -200, z: 200 }], lineOptions: { radius: 20, apexShift: 0 },
            gates: [{ x: 0, z: 10, yaw: 0, width: 16, visual: 'start' }, { x: -190, z: 200, yaw: -Math.PI / 2, width: 16, visual: 'finish' }],
            grid: [], hints: [], minimap: { minX: 0, maxX: 1, minZ: 0, maxZ: 1 }, ramps: []
        };
        const course = createBotCourse(track, world((x, z) => Math.min(Math.abs(x), Math.abs(z - 200)), 6));
        const n = course.line.points.length;
        expect([course.lane!.best.length, course.surfaces!.length, course.heights!.length]).toEqual([n, n, n]);
        // 6 - 1.55 = 4.45 m to either side on the straights
        expect(course.lane!.left[20]).toBe(4);
        // Both ends of the drive are on asphalt, the driving line too
        for (const p of drivingPath(course, 1).points) expect(Math.min(Math.abs(p.x), Math.abs(p.z - 200)) <= 6).toBe(true);
    });
});
