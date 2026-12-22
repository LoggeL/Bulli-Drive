// Drives the activities with the current sim to find out what is possible:
// a pursuit driver on the way by road, faster and faster until it leaves the
// road, a slide along the drift zones, a run at every ramp. The results come
// from the same ActivityTracker the game uses. Nothing here knows how the
// sim works inside, only its inputs, so it measures any version of it.

import { compileActivities, ActivityTracker, type ActivityResult } from '../../src/shared/activities/tracker.js';
import { lowerIsBetter, type ActivityDef, type StuntJumpDef } from '../../src/shared/activities/schema.js';
import { slipAngle } from '../../src/shared/activities/rules.js';
import type { MapData } from '../../src/shared/map/mapData.js';
import { forwardSpeed, pursuitSteer } from '../../src/shared/race/pursuit.js';
import { BTN_HANDBRAKE } from '../../src/shared/sim/constants.js';
import type { CarClassId } from '../../src/shared/sim/types.js';
import { createSimCar, spawnVehicle } from '../../src/shared/sim/vehicle.js';
import { stepWorld } from '../../src/shared/sim/world.js';
import { groundProblem } from './ground.js';
import { roadWay, runUp, type Way } from './routes.js';

const G = 9.81;
const SPACING = 2;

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
        line.k[i] = Math.abs(Math.atan2(Math.sin(b - a), Math.cos(b - a))) / (W * SPACING);
    }
    return line;
}

// Highest speed at every point for this much grip (g), braking included
function speedLimit(line: Line, grip: number, top: number): Float64Array {
    const v = new Float64Array(line.n);
    for (let i = 0; i < line.n; i++) v[i] = Math.min(top, Math.sqrt(grip * G / Math.max(line.k[i], 1e-5)));
    const brake = Math.min(1, grip) * G * 0.8;
    for (let i = line.n - 2; i >= 0; i--) v[i] = Math.min(v[i], Math.sqrt(v[i + 1] * v[i + 1] + 2 * brake * SPACING));
    return v;
}

export interface Style {
    grip: number;
    /** Hold the car sideways at about this angle (rad) on the handbrake */
    slide?: number;
    maxSpeed?: number;
}

const OFF_LINE = 9;

/**
 * One car alone along the way, from a standing start or rolling at `speed`.
 * Returns the results of the wanted activity.
 */
export function drive(map: MapData, activity: ActivityDef, car: CarClassId, way: Way, style: Style, speed = 0): ActivityResult[] {
    const world = map.simWorld;
    const line = toLine(way);
    const sim = createSimCar('calibrate', car);
    const s = sim.state;
    const yaw = Math.atan2(line.x[4] - line.x[0], line.z[4] - line.z[0]);
    spawnVehicle(s, world, line.x[0], line.z[0], yaw);
    s.vx = Math.sin(yaw) * speed;
    s.vz = Math.cos(yaw) * speed;
    const limit = speedLimit(line, style.grip, Math.min(style.maxSpeed ?? Infinity, 90));
    const results: ActivityResult[] = [];
    const tracker = new ActivityTracker(compileActivities({ activities: [activity], signs: [], collectibles: [] }, () => 0), { result: result => results.push(result) });
    let at = 0, stuck = 0;
    for (let tick = 0; tick < 60 * 400; tick++) {
        while (at < line.n - 1 && Math.hypot(line.x[at + 1] - s.x, line.z[at + 1] - s.z) <= Math.hypot(line.x[at] - s.x, line.z[at] - s.z)) at++;
        const off = Math.hypot(line.x[at] - s.x, line.z[at] - s.z);
        if (at >= line.n - 3 || off > OFF_LINE) break;
        const u = forwardSpeed(s);
        const reach = 5 + 0.32 * Math.max(0, u);
        const ahead = Math.min(line.n - 1, at + Math.round(reach / SPACING));
        const input = sim.input;
        input.steer = pursuitSteer(s, sim.params, u, line.x[ahead], line.z[ahead], reach);
        const want = limit[Math.min(line.n - 1, at + Math.round(u * 0.12 / SPACING))];
        const error = want - u;
        input.throttle = error > 0 ? Math.round(255 * Math.min(1, 0.3 + error / 4)) : 0;
        input.brake = error < -1 ? Math.round(255 * Math.min(1, -error / 5)) : 0;
        input.buttons = 0;
        if (style.slide !== undefined && tracker.attempts[0].running) {
            const slip = slipAngle(s);
            if (slip < style.slide && off < 3.5 && u > 9) input.buttons = BTN_HANDBRAKE;
            if (slip > 0.15 && error > -4) {
                input.throttle = 255;
                input.brake = 0;
            }
        } else if (u > 5 && slipAngle(s) > 0.14) input.throttle = 0;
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
const DRIFT_SPEEDS = [14, 20, 28];
const SLIDES = [0.35, 0.5, 0.7];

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

// Straight at the ramp, from as far back as the ground allows
function jumpWay(map: MapData, jump: StuntJumpDef): Way {
    const sin = Math.sin(jump.yaw), cos = Math.cos(jump.yaw);
    let back = jump.length / 2;
    while (back < 170 && !groundProblem(map, jump.x - sin * (back + 3), jump.z - cos * (back + 3), 1.4)) back += 1.5;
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
            const slides = activity.kind === 'driftZone';
            const styles: Style[] = slides ? DRIFT_SPEEDS.flatMap(maxSpeed => [0.35, 0.6, 1, 1.6].flatMap(grip => SLIDES.map(slide => ({ grip, slide, maxSpeed })))) : GRIPS.map(grip => ({ grip }));
            let best: number | null = null;
            for (const back of activity.oneWay ? [false] : [false, true]) {
                const value = bestOf(map, activity, car, pathWay(map, activity.path, back), styles, 8);
                if (value !== null) best = better(activity, best, value);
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
