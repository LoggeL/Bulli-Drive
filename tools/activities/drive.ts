// Drives the activities with the current sim to find out what is possible:
// a pursuit driver on the way by road, faster and faster until it leaves the
// road, one that slides through the bends of the drift zones, a run at every
// ramp. The results come
// from the same ActivityTracker the game uses. Nothing here knows how the
// sim works inside, only its inputs, so it measures any version of it.

import { compileActivities, ActivityTracker, type ActivityResult } from '../../src/shared/activities/tracker.js';
import { lowerIsBetter, type ActivityDef, type StuntJumpDef } from '../../src/shared/activities/schema.js';
import { slipAngle } from '../../src/shared/activities/rules.js';
import type { MapData } from '../../src/shared/map/mapData.js';
import { forwardSpeed, pursuitSteer } from '../../src/shared/race/pursuit.js';
import { BTN_BOOST, BTN_HANDBRAKE } from '../../src/shared/sim/constants.js';
import { matchWheels } from '../../src/shared/sim/drivetrain.js';
import type { CarClassId } from '../../src/shared/sim/types.js';
import { createSimCar, spawnVehicle } from '../../src/shared/sim/vehicle.js';
import { stepWorld } from '../../src/shared/sim/world.js';
import { groundProblem } from './ground.js';
import { roadWay, runUp, type Way } from './routes.js';

const G = 9.81;
const SPACING = 2;

/** k: curvature (1/m), + = to the left */
interface Line { x: Float64Array; z: Float64Array; k: Float64Array; n: number }

// Evenly spaced points, corners of the road network rounded off
function toLine(way: Way): Line {
    let points: Way = [];
    let rest = 0;
    for (let i = 1; i < way.length; i++) {
        const [ax, az] = way[i - 1], [bx, bz] = way[i];
        const length = Math.hypot(bx - ax, bz - az);
        for (; rest < length; rest += SPACING) points.push([ax + (bx - ax) * rest / length, az + (bz - az) * rest / length]);
        rest -= length;
    }
    for (let round = 0; round < 12; round++) {
        points = points.map((p, i) => {
            const a = points[i - 2], b = points[i + 2];
            return a && b ? [(a[0] + 2 * p[0] + b[0]) / 4, (a[1] + 2 * p[1] + b[1]) / 4] : p;
        });
    }
    const n = points.length;
    const line: Line = { x: new Float64Array(n), z: new Float64Array(n), k: new Float64Array(n), n };
    points.forEach(([x, z], i) => { line.x[i] = x; line.z[i] = z; });
    const W = 3;
    for (let i = W; i < n - W; i++) {
        const a = Math.atan2(line.x[i] - line.x[i - W], line.z[i] - line.z[i - W]);
        const b = Math.atan2(line.x[i + W] - line.x[i], line.z[i + W] - line.z[i]);
        line.k[i] = Math.atan2(Math.sin(b - a), Math.cos(b - a)) / (W * SPACING);
    }
    return line;
}

// Highest speed at every point for this much grip (g), braking included
function speedLimit(line: Line, grip: number, top: number): Float64Array {
    const v = new Float64Array(line.n);
    for (let i = 0; i < line.n; i++) v[i] = Math.min(top, Math.sqrt(grip * G / Math.max(Math.abs(line.k[i]), 1e-5)));
    const brake = Math.min(1, grip) * G * 0.8;
    for (let i = line.n - 2; i >= 0; i--) v[i] = Math.min(v[i], Math.sqrt(v[i + 1] * v[i + 1] + 2 * brake * SPACING));
    return v;
}

/** How to throw the car into a bend and keep it sliding. */
export interface Slide {
    /** Bends tighter than this (1/m) */
    from: number;
    /** Handbrake for at most this long (ticks) */
    handbrake: number;
    /** Steering per radian the car heads past the way */
    gain: number;
}

export interface Style {
    grip: number;
    slide?: Slide;
    maxSpeed?: number;
    boost?: boolean;
}

const OFF_LINE = 9;
// Steering into the bend that holds a slide, and the angle (rad) the
// handbrake is let go at
const SLIDE_STEER = 0.8;
const SLIDE_SET = 0.3;
// More slip than a slow tight bend has without sliding (rad)
const SLIP_CALM = 0.2;

/**
 * One car alone along the way, rolling at `speed` from its start. Returns
 * the results of the wanted activity.
 */
export function drive(map: MapData, activity: ActivityDef, car: CarClassId, way: Way, style: Style, speed: number): ActivityResult[] {
    const world = map.simWorld;
    const line = toLine(way);
    const sim = createSimCar('calibrate', car);
    const s = sim.state;
    const yaw = Math.atan2(line.x[4] - line.x[0], line.z[4] - line.z[0]);
    spawnVehicle(s, world, line.x[0], line.z[0], yaw);
    s.vx = Math.sin(yaw) * speed;
    s.vz = Math.cos(yaw) * speed;
    matchWheels(s, sim.params);
    const limit = speedLimit(line, style.grip, Math.min(style.maxSpeed ?? Infinity, 90));
    const results: ActivityResult[] = [];
    const tracker = new ActivityTracker(compileActivities({ activities: [activity], signs: [], collectibles: [] }, () => 0), { result: result => results.push(result) });
    const point = (i: number) => Math.min(line.n - 1, i);
    // The bend being slid through (sign of its curvature, 0: none), for how long
    let at = 0, stuck = 0, bend = 0, slideTicks = 0;
    for (let tick = 0; tick < 60 * 400; tick++) {
        while (at < line.n - 1 && Math.hypot(line.x[at + 1] - s.x, line.z[at + 1] - s.z) <= Math.hypot(line.x[at] - s.x, line.z[at] - s.z)) at++;
        const off = Math.hypot(line.x[at] - s.x, line.z[at] - s.z);
        if (at >= line.n - 3 || off > OFF_LINE) break;
        const u = forwardSpeed(s), slip = slipAngle(s);
        const reach = 5 + 0.32 * Math.max(0, u);
        const ahead = point(at + Math.round(reach / SPACING));
        const want = limit[point(at + Math.round(u * 0.12 / SPACING))];
        const input = sim.input;
        input.buttons = 0;
        if (style.slide && tracker.attempts[0].running) {
            const { from } = style.slide;
            const next = line.k[point(at + Math.round((3 + u * 0.45) / SPACING))], now = line.k[point(at + 2)];
            if (bend && (u < 5 || (Math.abs(next) > from && Math.sign(next) !== bend) || (Math.abs(next) < from * 0.7 && Math.abs(now) < from * 0.7))) bend = 0;
            if (!bend && Math.abs(next) > from && u > 8) {
                bend = Math.sign(next);
                slideTicks = 0;
            }
        }
        if (bend) {
            // Off the way by the direction the car moves in, not its nose
            const past = Math.atan2(line.x[ahead] - s.x, line.z[ahead] - s.z) - Math.atan2(s.vx, s.vz);
            const steer = bend * SLIDE_STEER + style.slide!.gain * Math.atan2(Math.sin(past), Math.cos(past));
            input.steer = Math.round(127 * Math.max(-1, Math.min(1, steer)));
            if (slip < SLIDE_SET && slideTicks++ < style.slide!.handbrake) input.buttons = BTN_HANDBRAKE;
            input.throttle = Math.hypot(s.vx, s.vz) > want * 1.15 ? 0 : 255;
            input.brake = 0;
        } else {
            input.steer = pursuitSteer(s, sim.params, u, line.x[ahead], line.z[ahead], reach);
            const error = want - u;
            input.throttle = error > 0 ? Math.round(255 * Math.min(1, 0.3 + error / 4)) : 0;
            input.brake = error < -1 ? Math.round(255 * Math.min(1, -error / 5)) : 0;
            if (u > 5 && slip > SLIP_CALM) input.throttle = 0;
            if (style.boost && error > 5 && slip < SLIP_CALM / 2) input.buttons = BTN_BOOST;
        }
        stepWorld([sim], world);
        tracker.step(s, sim.events);
        if (sim.events.reset) break;
        stuck = Math.abs(u) < 1 ? stuck + 1 : 0;
        if (stuck > 240) break;
        if (results.length) break;
    }
    return results;
}

// ---- Best results ----

const GRIPS = [0.35, 0.5, 0.65, 0.8, 0.95, 1.1, 1.3, 1.5, 1.8, 2.2, 2.7];
const slides = (grips: readonly number[]): Style[] => grips.flatMap(grip => [0.012, 0.022].flatMap(from => [25, 60].flatMap(handbrake =>
    [1, 2.5].map(gain => ({ grip, maxSpeed: 30, slide: { from, handbrake, gain } })))));
const DRIFTS = slides([0.5, 0.7, 0.9, 1.1]);
// For ice, where none of those stays on the road
const ICE_DRIFTS = slides([0.1, 0.15, 0.2, 0.28, 0.36]);

function better(activity: ActivityDef, a: number | null, b: number): number {
    return a === null ? b : lowerIsBetter(activity.kind) ? Math.min(a, b) : Math.max(a, b);
}

function bestOf(map: MapData, activity: ActivityDef, car: CarClassId, way: Way | null, styles: readonly Style[], speed: number): number | null {
    if (!way || way.length < 4) return null;
    let best: number | null = null, failed = 0;
    for (const style of styles) {
        const result = drive(map, activity, car, way, style, speed).find(r => r.clean);
        if (result) best = better(activity, best, result.value);
        // Faster than the car can hold: one more try, then no more
        else if (style.slide === undefined && ++failed > 1 && best !== null) break;
    }
    return best;
}

function pathWay(map: MapData, path: readonly (readonly [number, number])[], back: boolean): Way | null {
    const points = back ? [...path].reverse() : path;
    const [a, b] = points, [c, d] = points.slice(-2);
    const lead = runUp(map.net, { x: a[0], z: a[1], yaw: Math.atan2(b[0] - a[0], b[1] - a[1]) }, 220, 0);
    const out = runUp(map.net, { x: d[0], z: d[1], yaw: Math.atan2(d[0] - c[0], d[1] - c[1]) }, 0, 60);
    return [...(lead ?? []), ...points.map(p => [p[0], p[1]] as [number, number]), ...(out ?? [])];
}

function runWay(map: MapData, gates: readonly { x: number; z: number; yaw: number }[]): Way | null {
    const way: Way = [...(runUp(map.net, gates[0], 160, 0) ?? [])];
    for (let i = 1; i < gates.length; i++) {
        const leg = roadWay(map.net, gates[i - 1], gates[i]);
        if (!leg) return null;
        way.push(...leg);
    }
    return [...way, ...(runUp(map.net, gates[gates.length - 1], 0, 60) ?? [])];
}

// Straight at the ramp, from as far back as the ground allows, over ramps
// in a row before it, but not against or half onto one beside the way
function jumpWay(map: MapData, jump: StuntJumpDef): Way {
    const sin = Math.sin(jump.yaw), cos = Math.cos(jump.yaw);
    const inRow = (r: { x: number; z: number; yaw: number; width: number }) => Math.cos(r.yaw - jump.yaw) > 0.99
        && Math.abs((r.x - jump.x) * cos - (r.z - jump.z) * sin) < r.width / 2 - 1.4;
    const onRamp = (x: number, z: number) => map.ramps.some(r => r.id !== jump.ramp && !inRow(r)
        && Math.hypot(r.x - x, r.z - z) < Math.hypot(r.length, r.width) / 2 + 2);
    const blocked = (x: number, z: number) => groundProblem(map, x, z, 1.4) !== null || onRamp(x, z);
    let back = jump.length / 2;
    while (back < 170 && !blocked(jump.x - sin * (back + 3), jump.z - cos * (back + 3))) back += 1.5;
    return [[jump.x - sin * back, jump.z - cos * back], [jump.x + sin * 260, jump.z + cos * 260]];
}

const JUMP_SPEEDS = [14, 18, 22, 26, 30, 35, 40, 50, 60];

/** The best a car reaches without boost, null when it never gets a result. */
export function bestResult(map: MapData, activity: ActivityDef, car: CarClassId): number | null {
    switch (activity.kind) {
        case 'speedTrap': {
            const styles = GRIPS.map(grip => ({ grip }));
            let best: number | null = null;
            for (const turn of [0, Math.PI]) {
                const value = bestOf(map, activity, car, runUp(map.net, { ...activity, yaw: activity.yaw + turn }, 450, 60), styles, 8);
                if (value !== null) best = better(activity, best, value);
            }
            return best;
        }
        case 'speedZone':
        case 'driftZone': {
            const styles = activity.kind === 'driftZone' ? [DRIFTS, ICE_DRIFTS] : [GRIPS.map(grip => ({ grip }))];
            let best: number | null = null;
            for (const set of styles) {
                for (const back of activity.oneWay ? [false] : [false, true]) {
                    const value = bestOf(map, activity, car, pathWay(map, activity.path, back), set, 8);
                    if (value !== null) best = better(activity, best, value);
                }
                if (best !== null) break;
            }
            return best;
        }
        case 'timeRun': return bestOf(map, activity, car, runWay(map, activity.gates), GRIPS.map(grip => ({ grip })), 8);
        case 'stuntJump': {
            let best: number | null = null;
            const way = activity.ramp === undefined ? runUp(map.net, activity, 400, 160) : jumpWay(map, activity);
            if (!way) return null;
            for (const maxSpeed of JUMP_SPEEDS) {
                const result = drive(map, activity, car, way, { grip: 1.2, maxSpeed }, Math.min(maxSpeed, 12)).find(r => r.clean);
                if (result) best = better(activity, best, result.value);
            }
            return best;
        }
    }
}
