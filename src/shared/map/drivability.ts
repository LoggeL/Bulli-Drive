// Drivability estimates for building the map (docs/phase-3-design.md, 4,
// 13.2 and 15): how fast the car classes can take a bend and how long a
// route takes them. A quasi-static point-mass model made from the class
// values and the sim's tuning (sim/limits.ts), not a run of the sim: it
// answers "is this bend drivable at race pace" while the map is built. The
// sim's own tests cover the sim.

import { bendSpeed, brakeLimit, driveLimit, fullThrottleGear, type LimitParams } from '../sim/limits.js';
import type { CarClassId } from '../sim/types.js';
import { CAR_CLASS_IDS, VEHICLE_CLASSES } from '../sim/vehicleClasses.js';
import { SURFACE } from './types.js';

export type CarModel = LimitParams;

// Share of the grip a car holds in a steady bend (limits.ts) that a bend
// may need for the check: what the race bots plan their bends with
// (LINE_GRIP_MARGIN), so a bend that passes is one they take at its design
// speed. Until sim v3 this was 0.75 of the tyres' peak; the steady bend
// holds 0.9 of the peak, so the reserve to the peak is the same.
export const CORNER_GRIP_MARGIN = 0.88;
// Speed (km/h) every bend of a road must allow unless its profile sets
// designSpeed: walking pace plus a margin, the slowest roads are the
// hairpins and the downtown crossings
export const DEFAULT_DESIGN_SPEED = 30;
export const KMH_PER_MS = 3.6;

// Highest speed (m/s) through a bend of the given curvature (1/m) that
// needs at most `margin` of the steady grip, capped at the class top speed.
// Water counts as undrivable here: the sim lets a car wade through shallow
// water, but no road or track may lead through it.
export function cornerSpeed(car: CarModel, curvature: number, surface: number, margin = CORNER_GRIP_MARGIN): number {
    return surface === SURFACE.water ? 0 : bendSpeed(car, surface, curvature, margin);
}

export interface ClassSpeed { speed: number; car: CarClassId }

// The slowest class through the bend (ties: the first in CAR_CLASS_IDS)
export function weakestCornerSpeed(curvature: number, surface: number, margin = CORNER_GRIP_MARGIN): ClassSpeed {
    let best: ClassSpeed = { speed: Infinity, car: CAR_CLASS_IDS[0] };
    for (const id of CAR_CLASS_IDS) {
        const speed = cornerSpeed(VEHICLE_CLASSES[id], curvature, surface, margin);
        if (speed < best.speed) best = { speed, car: id };
    }
    return best;
}

export interface ProfilePoint {
    // Station along the route (m), increasing
    s: number;
    curvature: number;
    surface: number;
    // Height (m); the grade between points follows from it
    y?: number;
}

export interface SpeedProfile {
    // Speed (m/s) at each point
    speeds: Float64Array;
    // Time (s) from the first to the last point
    time: number;
    // Index of the slowest point after the first
    slowest: number;
    // A climb the car cannot make: the index where it would stop, else -1
    stall: number;
}

// Below this the forward pass counts the car as stalled on a climb
const STALL_SPEED = 0.5;

// Speed along a route from a standing start (or startSpeed): each point
// allows at most its corner speed, the forward pass accelerates with full
// throttle (driveLimit, in the gear the box would be in), the backward pass
// brakes with brakeLimit. Time integrates ds / mean speed.
export function speedProfile(car: CarModel, points: readonly ProfilePoint[], startSpeed = 0, margin = CORNER_GRIP_MARGIN): SpeedProfile {
    const n = points.length;
    const limit = new Float64Array(n);
    const grade = new Float64Array(n);
    for (let i = 0; i < n; i++) limit[i] = cornerSpeed(car, points[i].curvature, points[i].surface, margin);
    // Grade of the step from point i to i + 1
    for (let i = 0; i < n - 1; i++) {
        const a = points[i], b = points[i + 1];
        grade[i] = a.y !== undefined && b.y !== undefined && b.s > a.s ? (b.y - a.y) / (b.s - a.s) : 0;
    }
    const v = new Float64Array(n);
    v[0] = Math.min(startSpeed, limit[0]);
    let stall = -1;
    let gear = fullThrottleGear(car, v[0], 1);
    for (let i = 0; i < n - 1; i++) {
        const ds = points[i + 1].s - points[i].s;
        gear = fullThrottleGear(car, v[i], gear);
        const a = driveLimit(car, points[i].surface, v[i], grade[i], gear);
        const next = Math.sqrt(Math.max(0, v[i] * v[i] + 2 * a * ds));
        v[i + 1] = Math.min(limit[i + 1], next);
        if (v[i + 1] < STALL_SPEED && stall < 0 && a < 0) stall = i + 1;
    }
    for (let i = n - 2; i >= 0; i--) {
        const ds = points[i + 1].s - points[i].s;
        const decel = Math.max(0.5, brakeLimit(car, points[i].surface, v[i + 1], grade[i]));
        v[i] = Math.min(v[i], Math.sqrt(v[i + 1] * v[i + 1] + 2 * decel * ds));
    }
    let time = 0, slowest = n > 1 ? 1 : 0;
    for (let i = 0; i < n - 1; i++) {
        const ds = points[i + 1].s - points[i].s;
        time += ds / Math.max(STALL_SPEED, (v[i] + v[i + 1]) / 2);
        if (v[i + 1] < v[slowest]) slowest = i + 1;
    }
    return { speeds: v, time, slowest, stall };
}
