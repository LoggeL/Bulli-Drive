// The four springs of a car (docs/sim-v3-design.md, 5). Each wheel looks for
// the ground along the body's up axis below its place on the body. Its
// travel (0 at rest, + compressed) loads a spring with a bump rubber, a
// damper and the axle's anti-roll bar. The force acts on the body at the
// contact point along the ground's normal, with the size that gives the
// spring force along the strut: that is what a wheel on a strut passes on,
// and it does exactly the work the spring stores, so no slope, crest or
// ramp adds energy. At the end of the travel the strut is rigid and the
// ground stops the body without a rebound.

import type { SimWorld } from '../world/colliders.js';
import { SIM_TUNING as T } from './constants.js';
import { ground, groundAt } from './ground.js';
import { buildAxes, compliance, pushBody, shiftBody, type Rig } from './rig.js';
import type { SimCar, VehicleParams, VehicleState } from './types.js';

// A strut leaning more than this against the ground's normal carries nothing
export const FACING_MIN = 0.35;
// Sequential impulses at the end of the travel
const STOP_ITERATIONS = 3;
// Share of the depth past the end of the travel corrected per substep
const STOP_CORRECTION = 0.6;

/** Springs, dampers and bars of the class for this tick. */
export function loadSprings(rig: Rig, p: VehicleParams): void {
    const omega = 2 * Math.PI * p.suspFreq;
    rig.travelMax = p.suspTravel;
    rig.bumpFrom = p.suspTravel * T.BUMP_FROM;
    rig.bumpRate = T.BUMP_STIFFNESS / (p.suspTravel - rig.bumpFrom);
    for (let axle = 0; axle < 2; axle++) {
        // Mass one wheel of the axle carries at rest
        const m = p.mass * (axle === 0 ? 1 - p.cgFront : p.cgFront) / 2;
        const k = m * omega * omega;
        const c = 2 * p.suspDamping * m * omega;
        rig.rest[axle] = m * T.GRAVITY;
        rig.spring[axle] = k;
        rig.bump[axle] = c * T.SUSP_BUMP;
        rig.rebound[axle] = c * T.SUSP_REBOUND;
        rig.antiRoll[axle] = k * (axle === 0 ? p.antiRollFront : p.antiRollRear) / 2;
    }
}

/** Looks for the ground under the four wheels at the state's pose. */
export function probeSuspension(car: SimCar, world: SimWorld): void {
    const s = car.state, rig = car.rig;
    if (rig.probeWorld === world && rig.probeX === s.x && rig.probeY === s.y && rig.probeZ === s.z
        && rig.probeYaw === s.yaw && rig.probePitch === s.pitch && rig.probeRoll === s.roll && rig.probeScale === s.scale) return;
    rig.probeWorld = world;
    rig.probeX = s.x; rig.probeY = s.y; rig.probeZ = s.z;
    rig.probeYaw = s.yaw; rig.probePitch = s.pitch; rig.probeRoll = s.roll; rig.probeScale = s.scale;
    // Not rig.invScale: a car that grew at the end of the tick is probed
    // again before the next one loads its body
    const scale = s.scale, invScale = 1 / scale;
    for (let i = 0; i < 4; i++) {
        const along = (i < 2 ? rig.front : rig.rear) * scale;
        const side = (i & 1) === 0 ? rig.half * scale : -rig.half * scale;
        const x = s.x + rig.lx * side + rig.fx * along;
        const z = s.z + rig.lz * side + rig.fz * along;
        const y = s.y + rig.ly * side + rig.fy * along;
        groundAt(world, rig, x, z);
        const h = ground[0], gx = ground[1], gz = ground[2];
        const facing = rig.uy - gx * rig.ux - gz * rig.uz;
        rig.px[i] = x; rig.pz[i] = z;
        rig.height[i] = h;
        rig.gradX[i] = gx; rig.gradZ[i] = gz;
        rig.facing[i] = facing > FACING_MIN ? 1 : 0;
        // Along the strut to the tangent plane of the ground
        rig.travel[i] = (h - y) / (facing > FACING_MIN ? facing : 1) * invScale;
    }
}

/**
 * Load on the lighter side of the car from the springs alone, as a share of
 * its load at rest; below 0 its wheels are off the ground, by their free
 * travel over the static compression. From the pose, before the tick moves it.
 */
export function innerLoad(rig: Rig): number {
    const left = (rig.travel[0] * rig.spring[0] + rig.travel[2] * rig.spring[1]) / (rig.rest[0] + rig.rest[1]);
    const right = (rig.travel[1] * rig.spring[0] + rig.travel[3] * rig.spring[1]) / (rig.rest[0] + rig.rest[1]);
    return 1 + (left < right ? left : right);
}

// Energy (J) the spring and the bump rubber of an axle's wheel hold at a
// travel, from their free length; past the end of the travel the weight on
// top is lifted
function springEnergy(rig: Rig, axle: number, travel: number): number {
    const k = rig.spring[axle];
    const free = rig.rest[axle] / k;
    if (travel <= -free) return 0;
    const t = travel < rig.travelMax ? travel : rig.travelMax;
    let energy = k * (t + free) * (t + free) / 2;
    const b = t - rig.bumpFrom;
    if (b > 0) energy += k * rig.bumpRate * b * b * b / 3;
    if (travel > t) energy += (travel - t) * rig.mass * T.GRAVITY;
    return energy;
}

/**
 * Probes the wheels after the body moved. Where the ground under a wheel
 * rose further than its slope explains (a kerb, the edge of a ramp, the
 * landing on one), the spring was compressed for free: the car pays with
 * its speed, as a wheel climbing a step takes it out of the drive.
 * last: after the last substep the axes come from the state's angles, as at
 * the start of the next tick. Turned step by step they differ in the last
 * bits, and a car restored from a snapshot would part from the server's.
 */
export function probeAfterMove(car: SimCar, world: SimWorld, last: boolean): void {
    const rig = car.rig, s = car.state;
    if (rig.frozen) return;
    if (last) buildAxes(rig, s);
    const { height, gradX, gradZ, px, pz, travel } = rig;
    const h0 = height[0], h1 = height[1], h2 = height[2], h3 = height[3];
    const x0 = px[0], x1 = px[1], x2 = px[2], x3 = px[3];
    const z0 = pz[0], z1 = pz[1], z2 = pz[2], z3 = pz[3];
    const gx0 = gradX[0], gx1 = gradX[1], gx2 = gradX[2], gx3 = gradX[3];
    const gz0 = gradZ[0], gz1 = gradZ[1], gz2 = gradZ[2], gz3 = gradZ[3];
    probeSuspension(car, world);
    let energy = 0;
    for (let i = 0; i < 4; i++) {
        const dx = px[i] - (i === 0 ? x0 : i === 1 ? x1 : i === 2 ? x2 : x3);
        const dz = pz[i] - (i === 0 ? z0 : i === 1 ? z1 : i === 2 ? z2 : z3);
        const rise = height[i] - (i === 0 ? h0 : i === 1 ? h1 : i === 2 ? h2 : h3);
        if (rise <= T.STEP_FROM || rig.facing[i] === 0) continue;
        const before = (i === 0 ? gx0 : i === 1 ? gx1 : i === 2 ? gx2 : gx3) * dx + (i === 0 ? gz0 : i === 1 ? gz1 : i === 2 ? gz2 : gz3) * dz;
        const after = gradX[i] * dx + gradZ[i] * dz;
        const explained = before > after ? before : after;
        const jump = rise - (explained > 0 ? explained : 0);
        if (jump <= T.STEP_FROM) continue;
        const axle = i >> 1;
        energy += springEnergy(rig, axle, travel[i]) - springEnergy(rig, axle, travel[i] - jump * rig.invScale);
    }
    if (energy <= 0) return;
    const v2 = s.vx * s.vx + s.vz * s.vz;
    const left = v2 - 2 * energy * rig.invMass;
    const keep = left > 0 ? Math.sqrt(left / v2) : 0;
    s.vx *= keep;
    s.vz *= keep;
}

/**
 * Springs, dampers and anti-roll bars push the body (velocity in body axes,
 * see enterBody). Fills the load and the contact normal of every wheel and
 * returns how many wheels carry the car.
 */
export function pushSprings(rig: Rig, cgHeight: number, dt: number): number {
    let fl = 0, fu = 0, ff = 0, ml = 0, mu = 0, mf = 0;
    let carried = 0;
    const max = rig.travelMax;
    const { travel, load, gradX, gradZ } = rig;
    const vl = rig.vl, vu = rig.vu, vf = rig.vf, wl = rig.wl, wu = rig.wu, wf = rig.wf;
    for (let i = 0; i < 4; i++) {
        const t = travel[i];
        if (rig.facing[i] === 0 || t <= -max) {
            load[i] = 0;
            continue;
        }
        const axle = i >> 1;
        const gx = gradX[i], gz = gradZ[i];
        // (-∂h/∂x, 1, -∂h/∂z) in body axes, up to its length the normal
        const nl = rig.ly - gx * rig.lx - gz * rig.lz;
        const nu = rig.uy - gx * rig.ux - gz * rig.uz;
        const nf = rig.fy - gx * rig.fx - gz * rig.fz;
        const rl = (i & 1) === 0 ? rig.half : -rig.half;
        const rf = axle === 0 ? rig.front : rig.rear;
        const c = t < max ? t : max;
        const ru = c - cgHeight;
        // Speed of the strut, + = being compressed
        const cl = vl + wu * rf - wf * ru, cu = vu + wf * rl - wl * rf, cf = vf + wl * ru - wu * rl;
        const rate = -(nl * cl + nu * cu + nf * cf) / nu;
        let force = rig.rest[axle] + rig.spring[axle] * c;
        const b = c - rig.bumpFrom;
        if (b > 0) force += rig.spring[axle] * rig.bumpRate * b * b;
        force += rate * (rate > 0 ? rig.bump[axle] : rig.rebound[axle]);
        const across = travel[i ^ 1];
        const other = rig.facing[i ^ 1] === 0 || across < -max ? -max : across > max ? max : across;
        force += rig.antiRoll[axle] * (c - other);
        const length = Math.sqrt(1 + gx * gx + gz * gz);
        rig.nl[i] = nl / length; rig.nu[i] = nu / length; rig.nf[i] = nf / length;
        if (!(force > 0)) {
            load[i] = 0;
            continue;
        }
        carried++;
        const k = force / nu;
        load[i] = k * length;
        const jl = nl * k, ju = nu * k, jf = nf * k;
        fl += jl; fu += ju; ff += jf;
        ml += ru * jf - rf * ju;
        mu += rf * jl - rl * jf;
        mf += rl * ju - ru * jl;
    }
    const m = rig.invMass * dt;
    rig.vl += fl * m; rig.vu += fu * m; rig.vf += ff * m;
    rig.wl += ml * rig.invL * dt; rig.wu += mu * rig.invU * dt; rig.wf += mf * rig.invF * dt;
    return carried;
}

/**
 * Wheels at the end of their travel: the strut is rigid, so the ground takes
 * away the speed into it at once (inelastic, no rebound) and the body is
 * lifted back to the end of the travel without gaining speed.
 */
export function stopSprings(rig: Rig, cgHeight: number, dt: number): void {
    const max = rig.travelMax, { travel, load } = rig;
    let hit = false;
    for (let i = 0; i < 4; i++) if (rig.facing[i] !== 0 && travel[i] > max) hit = true;
    if (!hit) return;
    const ru = max - cgHeight;
    for (let iteration = 0; iteration < STOP_ITERATIONS; iteration++) {
        for (let i = 0; i < 4; i++) {
            if (rig.facing[i] === 0 || travel[i] <= max) continue;
            const nl = rig.nl[i], nu = rig.nu[i], nf = rig.nf[i];
            const rl = (i & 1) === 0 ? rig.half : -rig.half;
            const rf = i < 2 ? rig.front : rig.rear;
            const c = compliance(rig, nl, nu, nf, rl, ru, rf);
            const into = -(nl * (rig.vl + rig.wu * rf - rig.wf * ru) + nu * (rig.vu + rig.wf * rl - rig.wl * rf)
                + nf * (rig.vf + rig.wl * ru - rig.wu * rl));
            if (into > 0) {
                const j = into / c;
                pushBody(rig, nl * j, nu * j, nf * j, rl, ru, rf);
                load[i] += j / dt;
            }
            const depth = (travel[i] - max) * nu * STOP_CORRECTION / dt;
            const moving = nl * (rig.pl + rig.qu * rf - rig.qf * ru) + nu * (rig.pu + rig.qf * rl - rig.ql * rf)
                + nf * (rig.pf + rig.ql * ru - rig.qu * rl);
            if (moving < depth) {
                const j = (depth - moving) / c;
                shiftBody(rig, nl * j, nu * j, nf * j, rl, ru, rf);
            }
        }
    }
}

/**
 * Speed into the ground (m/s) of the fastest wheel that has reached it, for
 * the landing after a flight; velocity from the state (world).
 */
export function touchdownSpeed(rig: Rig, s: VehicleState): number {
    let most = 0;
    for (let i = 0; i < 4; i++) {
        if (rig.facing[i] === 0 || rig.travel[i] < -rig.travelMax) continue;
        const into = rig.gradX[i] * s.vx + rig.gradZ[i] * s.vz - s.vy;
        if (into > most) most = into;
    }
    return most;
}
