// The line the race bots really drive (docs/sim-v3-design.md, 5.8). The
// racing line of a track is the middle of its road (racingLine.ts): the
// standings, the reset, the wrong-way test and the minimap need exactly
// that. A driver uses the width of the road instead: out, in, out, which
// makes a tight bend a wide one. This module measures the room on either
// side of the middle in the race world (the road's surface, walls and
// rails, the width of the ramps) and finds the smoothest line within it.
// Pure; runs once per track and process, for the server's bots.

import { overlapsColliders } from '../sim/collision.js';
import type { SimCar } from '../sim/types.js';
import { createSimCar, placeVehicle } from '../sim/vehicle.js';
import type { SimWorld } from '../world/colliders.js';
import { polylineFromPoints, type Polyline } from './geometry.js';
import { createCourse, type Course } from './progress.js';
import { LINE_STEP } from './rules.js';
import type { TrackDef } from './types.js';

/** The room beside the middle of the road, in metres a car's centre may leave it, and the smoothest line in it. */
export interface DrivingLine {
    left: Float64Array;
    right: Float64Array;
    // Place across the road per point of the racing line (m, + = left)
    best: Float64Array;
}

// Half a car's width and what the bots keep from the edge (m)
export const ROOM_CAR = 1.05;
const ROOM_MARGIN = 0.5;
// And from a wall or a rail: a car that comes out of a bend a little wide
// must not scrape along it
const WALL_MARGIN = 1;
// Never farther from the middle than this (m), however wide the ground is
export const ROOM_MAX = 6;
const ROOM_STEP = 0.5;
// On a ramp and this far before it (m) the line stays close to its middle:
// a car taking off askew lands beside the road
const RAMP_MARGIN = 1;
const RAMP_RUNUP = 30;

/** Usable room on both sides of every point of the line. */
export function roadRoom(line: Polyline, world: SimWorld): { left: Float64Array; right: Float64Array } {
    const pts = line.points;
    const n = pts.length;
    const left = new Float64Array(n), right = new Float64Array(n);
    const probe: SimCar = createSimCar('probe', 'bulli');
    for (let i = 0; i < n; i++) {
        const p = pts[i];
        const surface = world.surfaceAt(p.x, p.z), ramp = world.rampAt(p.x, p.z);
        const yaw = Math.atan2(p.tx, p.tz); // determinism: only the bots drive this line, never the prediction
        const margin = ROOM_CAR + (ramp >= 0 ? RAMP_MARGIN : ROOM_MARGIN);
        for (const side of [1, -1]) {
            let room = 0;
            for (let d = ROOM_STEP; d <= ROOM_MAX + 1e-6; d += ROOM_STEP) {
                const ex = p.x + side * (d + margin) * p.tz, ez = p.z - side * (d + margin) * p.tx;
                if (world.surfaceAt(ex, ez) !== surface || world.rampAt(ex, ez) !== ramp) break;
                placeVehicle(probe.state, world, p.x + side * (d + WALL_MARGIN) * p.tz, p.z - side * (d + WALL_MARGIN) * p.tx, yaw);
                if (overlapsColliders(probe.state, probe.params, world)) break;
                room = d;
            }
            (side > 0 ? left : right)[i] = room;
        }
    }
    // The room of a ramp counts from its run-up on
    const back = Math.round(RAMP_RUNUP / LINE_STEP);
    for (let i = 0; i < n; i++) {
        if (world.rampAt(pts[i].x, pts[i].z) < 0) continue;
        for (let k = 1; k <= back; k++) {
            const j = line.closed ? (i - k + n) % n : i - k;
            if (j < 0 || world.rampAt(pts[j].x, pts[j].z) >= 0) break;
            left[j] = Math.min(left[j], left[i]);
            right[j] = Math.min(right[j], right[i]);
        }
    }
    taper(left, line.closed);
    taper(right, line.closed);
    return { left, right };
}

// Room narrows and widens by at most this much per metre: a car cannot
// jump sideways where the road does
const ROOM_SLOPE = 0.12;

function taper(room: Float64Array, closed: boolean): void {
    const n = room.length, slope = ROOM_SLOPE * LINE_STEP;
    // Twice round a closed line, so the start sees the end
    for (let k = 1; k < (closed ? 2 * n : n); k++) room[k % n] = Math.min(room[k % n], room[(k - 1) % n] + slope);
    for (let k = (closed ? 2 * n : n) - 2; k >= 0; k--) room[k % n] = Math.min(room[k % n], room[(k + 1) % n] + slope);
}

// Relaxation, from coarse to fine: every step-th point, this many rounds
const RELAX_STEPS: readonly number[] = [16, 8, 4, 2, 1];
const RELAX_ROUNDS = 40;

/**
 * The line of the least bending within the room: every point moves across
 * the road to where the second differences of its neighbourhood are
 * smallest, points far apart first (long bends), then close ones. The ends
 * of a sprint stay in the middle.
 */
export function smoothestLine(line: Polyline, left: Float64Array, right: Float64Array): Float64Array {
    const pts = line.points;
    const n = pts.length;
    const lat = new Float64Array(n);
    const x = Float64Array.from(pts, p => p.x), z = Float64Array.from(pts, p => p.z);
    const place = (i: number, value: number): void => {
        lat[i] = Math.max(-right[i], Math.min(left[i], value));
        x[i] = pts[i].x + lat[i] * pts[i].tz;
        z[i] = pts[i].z - lat[i] * pts[i].tx;
    };
    for (const step of RELAX_STEPS) {
        // A closed line's last interval is up to twice as long
        const knots = Math.floor(n / step);
        if (knots < 5) continue;
        const at = (k: number): number => (line.closed ? ((k % knots) + knots) % knots : k) * step;
        const first = line.closed ? 0 : 2, last = line.closed ? knots : knots - 2;
        for (let round = 0; round < RELAX_ROUNDS; round++) {
            for (let k = first; k < last; k++) {
                const i = at(k), a = at(k - 2), b = at(k - 1), c = at(k + 1), d = at(k + 2);
                const ox = x[a] - 4 * x[b] + 6 * pts[i].x - 4 * x[c] + x[d];
                const oz = z[a] - 4 * z[b] + 6 * pts[i].z - 4 * z[c] + z[d];
                place(i, -(ox * pts[i].tz - oz * pts[i].tx) / 6);
            }
        }
        // The points between two knots follow them
        const spans = line.closed ? knots : knots - 1;
        for (let k = 0; k < spans; k++) {
            const from = at(k), to = at(k + 1);
            const length = to > from ? to - from : n - from + to;
            for (let j = 1; j < length; j++) {
                const i = (from + j) % n;
                place(i, lat[from] + (lat[to] - lat[from]) * j / length);
            }
        }
    }
    return lat;
}

/** The line at share `use` of the way from the middle of the road to the smoothest line: one point per point of the racing line. */
export function drivingPath(course: Course, use: number): Polyline {
    const lane = course.lane;
    if (!lane || use === 0) return course.line;
    return polylineFromPoints(course.line.points.map((p, i) => ({
        x: p.x + use * lane.best[i] * p.tz, z: p.z - use * lane.best[i] * p.tx
    })), course.line.closed);
}

/** The course with everything the bots plan with: surfaces, heights and the driving line in the race world. */
export function createBotCourse(track: TrackDef, world: SimWorld): Course {
    const course = createCourse(track, undefined, world.surfaceAt, world.terrainHeight);
    const { left, right } = roadRoom(course.line, world);
    course.lane = { left, right, best: smoothestLine(course.line, left, right) };
    return course;
}
