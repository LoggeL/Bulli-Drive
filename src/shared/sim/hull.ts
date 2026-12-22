// The body itself on the ground (docs/sim-v3-design.md, 5): bumpers, belly,
// sides and roof as a set of points. A car that rolls over slides on them
// with friction, digs in and comes to rest; after RIGHT_AFTER_TICKS it is
// turned back onto its wheels.

import type { SimWorld } from '../world/colliders.js';
import { DT, SIM_TUNING as T } from './constants.js';
import { ground, groundAt } from './ground.js';
import { compliance, pushBody, shiftBody } from './rig.js';
import type { SimCar } from './types.js';

// Points as shares of the half width, the height and the half length; the
// bumpers and the belly lie at fixed heights above the ground (m)
const BUMPER_Y = 0.42, BELLY_Y = 0.2;
const POINTS: readonly (readonly [number, number, number, boolean])[] = [
    // side, height, along, height is in metres
    [0.8, BUMPER_Y, 0.97, true], [-0.8, BUMPER_Y, 0.97, true], [0.8, BUMPER_Y, -0.97, true], [-0.8, BUMPER_Y, -0.97, true],
    [0, BELLY_Y, 0.45, true], [0, BELLY_Y, 0, true], [0, BELLY_Y, -0.45, true],
    [1, 0.5, 0.85, false], [-1, 0.5, 0.85, false], [1, 0.5, -0.85, false], [-1, 0.5, -0.85, false],
    [0.75, 1, 0.45, false], [-0.75, 1, 0.45, false], [0.75, 1, -0.45, false], [-0.75, 1, -0.45, false]
];
const BODY_POINTS = POINTS.length;
// Plus the four tyres, while the car lies so far over that their springs do
// not carry it (suspension.ts): it rolls back onto them, not through them
const COUNT = BODY_POINTS + 4;
// The first points are the ones an upright car can touch the ground with
const UPRIGHT_POINTS = 7;
const ITERATIONS = 4;
// Deeper than this a point is inside a wall or a cliff, not on the ground (m)
const DEPTH_MAX = 0.9;
const DEPTH_SLOP = 0.01;
const DEPTH_CORRECTION = 0.3;
// The hull is looked at in every substep while a point is this close (m)
const NEAR = 0.12;
// Leaning less than this (cos) the car stands on its wheels
const UPRIGHT = 0.85;
// Overturned: this far over (cos), slower than this (m/s), turning slower than (rad/s)
const OVER = 0.55;
const OVER_SPEED = 5;
const OVER_TURN = 2.5;
// Ticks without a wheel on the ground from which a car at a standstill is stranded
const STRANDED_TICKS = 60;
// Acceleration per missing turning rate while righting (1/s)
const RIGHT_GAIN = 15;
// Righted from here on (cos)
const RIGHTED = 0.93;

// Contacts of the substep (module scratch)
const lever = new Float64Array(COUNT * 3);
const normal = new Float64Array(COUNT * 3);
const depth = new Float64Array(COUNT);
const grip = new Float64Array(COUNT);
const pushed = new Float64Array(COUNT);
const moved = new Float64Array(COUNT);

/** Whether the hull can reach the ground within this tick (checked once per tick). */
export function hullNearGround(car: SimCar, world: SimWorld): boolean {
    const s = car.state, rig = car.rig, p = car.params, scale = s.scale;
    if (rig.uy < UPRIGHT) {
        // Leaning or overturned: as soon as the ground is within the body's reach
        const reach = (p.bodyLength + p.bodyHeight) * scale;
        return s.y - world.groundHeight(s.x, s.z) < reach + Math.max(0, -s.vy) * DT;
    }
    const centre = rig.front + rig.rear;
    const halfWidth = p.bodyWidth / 2 * scale, halfLength = p.bodyLength / 2 * scale;
    // How much closer a point may come in one tick
    const sink = NEAR + (Math.abs(s.vy) + 0.1 * (Math.abs(s.vx) + Math.abs(s.vz)) + (Math.abs(s.pitchRate) + Math.abs(s.rollRate)) * halfLength) * DT;
    const heightAt = rig.rampNear ? world.groundHeight : world.terrainHeight;
    for (let k = 0; k < UPRIGHT_POINTS; k++) {
        const q = POINTS[k];
        const side = q[0] * halfWidth, up = q[1] * scale, along = q[2] * halfLength + centre / 2 * scale;
        const x = s.x + rig.lx * side + rig.ux * up + rig.fx * along;
        const z = s.z + rig.lz * side + rig.uz * up + rig.fz * along;
        const y = s.y + rig.ly * side + rig.uy * up + rig.fy * along;
        if (y - heightAt(x, z) < sink) return true;
    }
    return rig.topCount > 0;
}

/** Sequential impulses of every point in the ground (velocity in body axes, see enterBody). */
export function pushHull(car: SimCar, world: SimWorld, dt: number): void {
    const s = car.state, rig = car.rig, p = car.params, scale = s.scale;
    const halfWidth = p.bodyWidth / 2, halfLength = p.bodyLength / 2, centre = (rig.front + rig.rear) / 2;
    let count = 0;
    for (let k = 0; k < COUNT; k++) {
        const wheel = k - BODY_POINTS;
        let side: number, up: number, along: number;
        if (wheel < 0) {
            const q = POINTS[k];
            side = q[0] * halfWidth;
            up = q[3] ? q[1] : q[1] * p.bodyHeight;
            along = q[2] * halfLength + centre;
        } else {
            if (rig.facing[wheel] !== 0) continue;
            side = (wheel & 1) === 0 ? rig.half : -rig.half;
            up = 0;
            along = wheel < 2 ? rig.front : rig.rear;
        }
        const x = s.x + (rig.lx * side + rig.ux * up + rig.fx * along) * scale;
        const y = s.y + (rig.ly * side + rig.uy * up + rig.fy * along) * scale;
        const z = s.z + (rig.lz * side + rig.uz * up + rig.fz * along) * scale;
        groundAt(world, rig, x, z);
        const gx = ground[1], gz = ground[2];
        const inv = 1 / Math.sqrt(1 + gx * gx + gz * gz);
        const deep = (ground[0] - y) * inv;
        if (!(deep > 0) || deep > DEPTH_MAX * scale) continue;
        const c = count++;
        depth[c] = deep;
        lever[c * 3] = side; lever[c * 3 + 1] = up - p.cgHeight; lever[c * 3 + 2] = along;
        normal[c * 3] = (rig.ly - gx * rig.lx - gz * rig.lz) * inv;
        normal[c * 3 + 1] = (rig.uy - gx * rig.ux - gz * rig.uz) * inv;
        normal[c * 3 + 2] = (rig.fy - gx * rig.fx - gz * rig.fz) * inv;
        grip[c] = compliance(rig, normal[c * 3], normal[c * 3 + 1], normal[c * 3 + 2], side, up - p.cgHeight, along);
        pushed[c] = moved[c] = 0;
    }
    if (count === 0) return;
    rig.hullTouch = true;
    for (let iteration = 0; iteration < ITERATIONS; iteration++) {
        for (let c = 0; c < count; c++) {
            const rl = lever[c * 3], ru = lever[c * 3 + 1], rf = lever[c * 3 + 2];
            const nl = normal[c * 3], nu = normal[c * 3 + 1], nf = normal[c * 3 + 2];
            const cl = rig.vl + rig.wu * rf - rig.wf * ru, cu = rig.vu + rig.wf * rl - rig.wl * rf, cf = rig.vf + rig.wl * ru - rig.wu * rl;
            const into = cl * nl + cu * nu + cf * nf;
            const bounce = iteration === 0 && into < -1 ? T.HULL_RESTITUTION : 0;
            // Accumulated impulse, never pulling
            const before = pushed[c];
            const next = before - (1 + bounce) * into / grip[c];
            pushed[c] = next > 0 ? next : 0;
            const j = pushed[c] - before;
            if (j !== 0) pushBody(rig, nl * j, nu * j, nf * j, rl, ru, rf);
            // Friction against the sliding direction
            const tl = cl - into * nl, tu = cu - into * nu, tf = cf - into * nf;
            const slide = Math.sqrt(tl * tl + tu * tu + tf * tf);
            if (slide > rig.scrape && pushed[c] > 0) rig.scrape = slide;
            if (slide > 1e-6 && j > 0) {
                const dl = -tl / slide, du = -tu / slide, df = -tf / slide;
                const stop = slide / compliance(rig, dl, du, df, rl, ru, rf);
                const f = Math.min(T.HULL_FRICTION * j, stop);
                pushBody(rig, dl * f, du * f, df * f, rl, ru, rf);
            }
            const lift = (depth[c] - DEPTH_SLOP) * DEPTH_CORRECTION / dt;
            if (lift > 0) {
                const moving = nl * (rig.pl + rig.qu * rf - rig.qf * ru) + nu * (rig.pu + rig.qf * rl - rig.ql * rf) + nf * (rig.pf + rig.ql * ru - rig.qu * rl);
                const was = moved[c];
                const then = was + (lift - moving) / grip[c];
                moved[c] = then > 0 ? then : 0;
                const m = moved[c] - was;
                if (m !== 0) shiftBody(rig, nl * m, nu * m, nf * m, rl, ru, rf);
            }
        }
    }
}

/**
 * Counts how long the car has been lying on its side or roof, and turns it
 * back onto its wheels after RIGHT_AFTER_TICKS (writes the turning
 * acceleration into the rig). Returns true when it gives up: the car is
 * wedged and needs a reset.
 */
export function rightCar(car: SimCar): boolean {
    const s = car.state, rig = car.rig;
    const righting = s.overTicks >= T.RIGHT_AFTER_TICKS;
    if (rig.uy > (righting ? RIGHTED : OVER)) {
        // Upright, but hanging on its belly with all wheels in the air
        const stranded = s.airTicks >= STRANDED_TICKS && s.vx * s.vx + s.vy * s.vy + s.vz * s.vz < 1;
        s.overTicks = stranded ? s.overTicks + 1 : 0;
        return s.overTicks >= T.RIGHT_AFTER_TICKS;
    }
    if (!righting) {
        const slow = s.vx * s.vx + s.vy * s.vy + s.vz * s.vz < OVER_SPEED * OVER_SPEED
            && s.pitchRate * s.pitchRate + s.yawRate * s.yawRate + s.rollRate * s.rollRate < OVER_TURN * OVER_TURN;
        s.overTicks = slow ? s.overTicks + 1 : s.overTicks > 0 ? s.overTicks - 1 : 0;
        return false;
    }
    if (s.overTicks >= T.RIGHT_GIVE_UP) return true;
    s.overTicks++;
    // Turn the body's up axis towards the world's: about u × up, in body
    // axes (f.y, 0, -l.y); straight upside down about the long axis
    let al = rig.fy, af = -rig.ly;
    const size = Math.sqrt(al * al + af * af);
    if (size > 0.05) {
        al /= size;
        af /= size;
    } else {
        al = 0;
        af = 1;
    }
    const rate = T.RIGHT_RATE * (rig.uy > 0.7 ? 0.5 : 1);
    rig.turnL = turn(al * rate - s.pitchRate);
    rig.turnU = turn(-s.yawRate);
    rig.turnF = turn(af * rate - s.rollRate);
    return false;
}

// Acceleration that makes up for a missing rate, up to RIGHT_ACCEL
function turn(missing: number): number {
    const a = missing * RIGHT_GAIN;
    return a > T.RIGHT_ACCEL ? T.RIGHT_ACCEL : a < -T.RIGHT_ACCEL ? -T.RIGHT_ACCEL : a;
}

/** Lifts a car whose centre of gravity got under the ground back above it. */
export function keepAboveGround(car: SimCar, world: SimWorld): boolean {
    const s = car.state, rig = car.rig;
    const h = world.groundHeight(s.x, s.z);
    const centre = s.y + rig.uy * car.params.cgHeight * s.scale;
    if (centre >= h) return false;
    s.y += h - centre + 0.05;
    if (s.vy < 0) s.vy = 0;
    return true;
}
