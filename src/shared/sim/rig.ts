// The rigid body of a car (docs/sim-v3-design.md, 5): its axes in the world,
// its velocity in its own axes and the working values of the suspension,
// the tyres and the drivetrain. Everything here is rebuilt from the state
// at the start of a tick, so a replay from a snapshot takes the same path;
// nothing of it is state.
//
// The body axes are l (left), u (up), f (forward), a right-handed triple
// (l × u = f). R = Ry(yaw) · Rx(pitch) · Rz(roll) has them as columns. The
// angular velocity in these axes is (pitchRate, yawRate, rollRate).

import type { SimCar, VehicleParams, VehicleState } from './types.js';

// Low colliders and walls near the car, gathered once per tick (collision.ts)
export const NEAR_MAX = 96;

export class Rig {
    // Axes of the body in the world
    lx = 1; ly = 0; lz = 0;
    ux = 0; uy = 1; uz = 0;
    fx = 0; fy = 0; fz = 1;
    // Heading in the plane (unit vector), for the collision circles
    hx = 0; hz = 1;
    // The Euler angles the axes belong to (NaN: none yet)
    yaw = NaN; pitch = NaN; roll = NaN;
    // Velocity of the centre of gravity (m/s) and angular velocity (rad/s)
    // in body axes, during a substep
    vl = 0; vu = 0; vf = 0;
    wl = 0; wu = 0; wf = 0;
    // Position corrections of the substep as velocities (split impulses):
    // they move the body but never enter its speed
    pl = 0; pu = 0; pf = 0;
    ql = 0; qu = 0; qf = 0;
    // Mass, inertia about l, u, f and their inverses
    mass = 1; invMass = 1;
    il = 1; iu = 1; ifw = 1;
    invL = 1; invU = 1; invF = 1;
    // Size of the car on the map (Mega) and its inverse
    scale = 1; invScale = 1;
    // Levers: front and rear axle from the centre of gravity, half the track
    front = 1; rear = -1; half = 1;

    // ---- Suspension, per wheel (FL, FR, RL, RR) ----
    // Pose of the last probe (NaN: none), so an unchanged pose is not probed twice
    probeX = NaN; probeY = NaN; probeZ = NaN; probeYaw = NaN; probePitch = NaN; probeRoll = NaN; probeScale = NaN;
    probeWorld: unknown = null;
    readonly px = new Float64Array(4);
    readonly pz = new Float64Array(4);
    readonly height = new Float64Array(4);
    readonly gradX = new Float64Array(4);
    readonly gradZ = new Float64Array(4);
    // Travel the ground asks for (m, + = compressed), beyond the limits too
    readonly travel = new Float64Array(4);
    // The ground lies under the wheel (not beside or above an overturned car)
    readonly facing = new Uint8Array(4);
    readonly load = new Float64Array(4);
    // Contact normal in body axes (unit)
    readonly nl = new Float64Array(4);
    readonly nu = new Float64Array(4);
    readonly nf = new Float64Array(4);
    // Springs of the front and rear wheels
    readonly rest = new Float64Array(2);
    readonly spring = new Float64Array(2);
    readonly bump = new Float64Array(2);
    readonly rebound = new Float64Array(2);
    readonly antiRoll = new Float64Array(2);
    travelMax = 0.2; bumpFrom = 0.1; bumpRate = 0;

    // ---- Tyres and drivetrain, per wheel ----
    readonly spin = new Float64Array(4);
    readonly steerSin = new Float64Array(2);
    readonly steerCos = new Float64Array(2);
    readonly grip = new Float64Array(4);
    readonly rolling = new Float64Array(4);
    readonly slip = new Float64Array(4);
    readonly surface = new Int32Array(4);
    // Forces at the wheels' rims this tick (N): engine, engine brake, brakes, handbrake
    driveFront = 0; driveRear = 0;
    dragFront = 0; dragRear = 0;
    brake = 0; handbrake = false; hold = false;
    inertiaFront = 1; inertiaRear = 1;
    tractionSlip = 0;

    // ---- The tick ----
    steer = 0; throttle = 0; brakePedal = 0;
    // Forward acceleration of the boost and the drag factor (1/m)
    thrust = 0; dragFactor = 0;
    downforce = 0;
    airborne = false;
    // Angular acceleration by the player in the air or by the righting (rad/s²)
    turnL = 0; turnU = 0; turnF = 0;
    // Reset this tick: the car stays where it was put
    frozen = false;
    // A wall or a car moved it this tick, so it must not lock at rest
    shoved = false;
    // Pitch and roll rate contacts have added this tick (CONTACT_TILT_MAX)
    tilted = 0;
    // Pose at the start of the tick, for a car that stands still
    startX = 0; startY = 0; startZ = 0; startYaw = 0; startPitch = 0; startRoll = 0;
    startSlow = false;
    startVy = 0; startPitchRate = 0; startRollRate = 0;
    // Factor of the ground on the stability assist
    calm = 1;
    hullNear = false;
    hullTouch = false;
    scrape = 0;
    // Speed into the ground at the end of a flight (m/s)
    landing = 0;

    // ---- Colliders near the car (collision.ts) ----
    nearCount = -1;
    nearX = 0; nearZ = 0; nearReach = 0;
    readonly near = new Int32Array(NEAR_MAX);
    // A ramp lies within the car's reach this tick (ground.ts asks only then)
    rampNear = true;
    // The low ones whose top the car is above: it can stand on them
    topCount = 0;
    readonly tops = new Int32Array(16);
}

// Change of the angular velocity in body axes by the last turnByImpulse
export const turned = new Float64Array(3);

/**
 * Angular velocity (body axes, into `turned`) an impulse j gives the car at
 * the lever r from its centre of gravity, both in world axes. Returns r × j
 * weighted with it: the speed at r along j per j² (for the effective mass).
 */
export function turnByImpulse(rig: Rig, jx: number, jy: number, jz: number, rx: number, ry: number, rz: number): number {
    const tx = ry * jz - rz * jy, ty = rz * jx - rx * jz, tz = rx * jy - ry * jx;
    const tl = tx * rig.lx + ty * rig.ly + tz * rig.lz;
    const tu = tx * rig.ux + ty * rig.uy + tz * rig.uz;
    const tf = tx * rig.fx + ty * rig.fy + tz * rig.fz;
    turned[0] = tl * rig.invL;
    turned[1] = tu * rig.invU;
    turned[2] = tf * rig.invF;
    return tl * turned[0] + tu * turned[1] + tf * turned[2];
}

// World velocity of a point of the car at the lever r (pointVelocity)
export const pointV = new Float64Array(3);

export function pointVelocity(rig: Rig, s: VehicleState, rx: number, ry: number, rz: number): void {
    const wx = s.pitchRate * rig.lx + s.yawRate * rig.ux + s.rollRate * rig.fx;
    const wy = s.pitchRate * rig.ly + s.yawRate * rig.uy + s.rollRate * rig.fy;
    const wz = s.pitchRate * rig.lz + s.yawRate * rig.uz + s.rollRate * rig.fz;
    pointV[0] = s.vx + wy * rz - wz * ry;
    pointV[1] = s.vy + wz * rx - wx * rz;
    pointV[2] = s.vz + wx * ry - wy * rx;
}

/** Pitch and roll by a contact, limited per tick (CONTACT_TILT_MAX): a crash rocks the car but does not throw it. */
export function tiltBody(rig: Rig, s: VehicleState, dl: number, df: number, most: number): void {
    const size = Math.sqrt(dl * dl + df * df);
    const left = most - rig.tilted;
    if (!(size > 0) || left <= 0) return;
    const k = size > left ? left / size : 1;
    rig.tilted += size * k;
    s.pitchRate += dl * k;
    s.rollRate += df * k;
}

/** Height of the point under the centre of gravity: s.y for an upright car, the lowest side of an overturned one. */
export function undersideY(s: VehicleState, cgHeight: number): number {
    if (s.pitch === 0 && s.roll === 0) return s.y;
    return s.y - (1 - Math.cos(s.pitch) * Math.cos(s.roll)) * cgHeight * s.scale;
}

export function createRig(): Rig {
    return new Rig();
}

/** The axes of the body from the state's Euler angles, unless they are up to date. */
export function syncAxes(rig: Rig, s: VehicleState): void {
    if (rig.yaw === s.yaw && rig.pitch === s.pitch && rig.roll === s.roll) return;
    buildAxes(rig, s);
}

export function buildAxes(rig: Rig, s: VehicleState): void {
    const sy = Math.sin(s.yaw), cy = Math.cos(s.yaw);
    rig.yaw = s.yaw; rig.pitch = s.pitch; rig.roll = s.roll;
    rig.hx = sy; rig.hz = cy;
    if (s.pitch === 0 && s.roll === 0) {
        rig.lx = cy; rig.ly = 0; rig.lz = -sy;
        rig.ux = 0; rig.uy = 1; rig.uz = 0;
        rig.fx = sy; rig.fy = 0; rig.fz = cy;
        return;
    }
    const sp = Math.sin(s.pitch), cp = Math.cos(s.pitch);
    const sr = Math.sin(s.roll), cr = Math.cos(s.roll);
    rig.lx = cy * cr + sy * sp * sr; rig.ly = cp * sr; rig.lz = -sy * cr + cy * sp * sr;
    rig.ux = -cy * sr + sy * sp * cr; rig.uy = cp * cr; rig.uz = sy * sr + cy * sp * cr;
    rig.fx = sy * cp; rig.fy = -sp; rig.fz = cy * cp;
}

const TWO_PI = Math.PI * 2;
// Below this cos(pitch) the car stands on its nose or tail: yaw and roll
// turn about the same axis, and the roll stays as it was
const GIMBAL = 1e-6;

/**
 * Euler angles from the axes: pitch in -90°..90°, roll in -180°..180°, yaw
 * unwrapped next to the one before (it only jumps by half a turn when the
 * car goes over its nose or tail, together with the roll).
 */
export function storeAttitude(rig: Rig, s: VehicleState): void {
    const flat = Math.sqrt(rig.fx * rig.fx + rig.fz * rig.fz);
    let yaw: number, roll = s.roll;
    if (flat > GIMBAL) {
        yaw = Math.atan2(rig.fx, rig.fz);
        roll = rig.ly === 0 && rig.uy > 0 ? 0 : Math.atan2(rig.ly, rig.uy);
    } else {
        const twist = Math.atan2(-rig.lz, rig.lx);
        yaw = rig.fy < 0 ? twist + roll : twist - roll;
    }
    yaw += TWO_PI * Math.round((s.yaw - yaw) / TWO_PI);
    s.yaw = yaw;
    s.pitch = rig.fy === 0 ? 0 : Math.atan2(-rig.fy, flat);
    s.roll = roll;
    rig.yaw = s.yaw; rig.pitch = s.pitch; rig.roll = s.roll;
    if (flat > GIMBAL) {
        rig.hx = rig.fx / flat; rig.hz = rig.fz / flat;
    } else {
        rig.hx = Math.sin(yaw); rig.hz = Math.cos(yaw);
    }
}

// Concentration of the mass against a solid box of the body's size
const INERTIA_SHARE = 0.8;

/** Mass, inertia and levers of the car for this tick. */
export function loadBody(rig: Rig, p: VehicleParams, s: VehicleState): void {
    const m = p.mass, box = m * INERTIA_SHARE / 12;
    rig.mass = m;
    rig.invMass = 1 / m;
    rig.il = box * (p.bodyLength * p.bodyLength + p.bodyHeight * p.bodyHeight);
    rig.iu = m * p.yawRadius * p.yawRadius;
    rig.ifw = box * (p.bodyWidth * p.bodyWidth + p.bodyHeight * p.bodyHeight);
    rig.invL = 1 / rig.il;
    rig.invU = 1 / rig.iu;
    rig.invF = 1 / rig.ifw;
    rig.scale = s.scale;
    rig.invScale = 1 / s.scale;
    rig.front = p.wheelbase * p.cgFront;
    rig.rear = rig.front - p.wheelbase;
    rig.half = p.trackWidth / 2;
}

/** World velocity and the rates of the state into the rig's body axes. */
export function enterBody(rig: Rig, s: VehicleState): void {
    rig.vl = s.vx * rig.lx + s.vy * rig.ly + s.vz * rig.lz;
    rig.vu = s.vx * rig.ux + s.vy * rig.uy + s.vz * rig.uz;
    rig.vf = s.vx * rig.fx + s.vy * rig.fy + s.vz * rig.fz;
    rig.wl = s.pitchRate;
    rig.wu = s.yawRate;
    rig.wf = s.rollRate;
}

/** The rig's body-axes velocity back into the state. */
export function leaveBody(rig: Rig, s: VehicleState): void {
    s.vx = rig.vl * rig.lx + rig.vu * rig.ux + rig.vf * rig.fx;
    s.vy = rig.vl * rig.ly + rig.vu * rig.uy + rig.vf * rig.fy;
    s.vz = rig.vl * rig.lz + rig.vu * rig.uz + rig.vf * rig.fz;
    s.pitchRate = rig.wl;
    s.yawRate = rig.wu;
    s.rollRate = rig.wf;
}

/** An impulse j (N s) at the lever r from the centre of gravity, both in body axes. */
export function pushBody(rig: Rig, jl: number, ju: number, jf: number, rl: number, ru: number, rf: number): void {
    rig.vl += jl * rig.invMass;
    rig.vu += ju * rig.invMass;
    rig.vf += jf * rig.invMass;
    rig.wl += (ru * jf - rf * ju) * rig.invL;
    rig.wu += (rf * jl - rl * jf) * rig.invU;
    rig.wf += (rl * ju - ru * jl) * rig.invF;
}

/** The same for a position correction: j moves the body without a speed. */
export function shiftBody(rig: Rig, jl: number, ju: number, jf: number, rl: number, ru: number, rf: number): void {
    rig.pl += jl * rig.invMass;
    rig.pu += ju * rig.invMass;
    rig.pf += jf * rig.invMass;
    rig.ql += (ru * jf - rf * ju) * rig.invL;
    rig.qu += (rf * jl - rl * jf) * rig.invU;
    rig.qf += (rl * ju - ru * jl) * rig.invF;
}

/** Speed change along the unit vector n per impulse along n at lever r (body axes): 1/m + (r×n)·I⁻¹(r×n). */
export function compliance(rig: Rig, nl: number, nu: number, nf: number, rl: number, ru: number, rf: number): number {
    const tl = ru * nf - rf * nu, tu = rf * nl - rl * nf, tf = rl * nu - ru * nl;
    return rig.invMass + tl * tl * rig.invL + tu * tu * rig.invU + tf * tf * rig.invF;
}

/**
 * Moves and turns the body for dt with its velocity plus the position
 * corrections. The angular momentum keeps its direction in the world: it is
 * turned back by the same rotation in the body axes, so a free body tumbles
 * without gaining or losing any (the gyroscopic torque).
 */
export function moveBody(car: SimCar, dt: number): void {
    const s = car.state, rig = car.rig;
    s.x += (s.vx + rig.pl * rig.lx + rig.pu * rig.ux + rig.pf * rig.fx) * dt;
    s.y += (s.vy + rig.pl * rig.ly + rig.pu * rig.uy + rig.pf * rig.fy) * dt;
    s.z += (s.vz + rig.pl * rig.lz + rig.pu * rig.uz + rig.pf * rig.fz) * dt;
    // Half rotation angles in body axes as a quaternion
    const h = dt / 2;
    const a = (rig.wl + rig.ql) * h, b = (rig.wu + rig.qu) * h, c = (rig.wf + rig.qf) * h;
    const n = a * a + b * b + c * c;
    rig.pl = rig.pu = rig.pf = rig.ql = rig.qu = rig.qf = 0;
    if (n === 0) return;
    const w = Math.sqrt(1 - (n < 0.25 ? n : 0.25));
    // Columns of the rotation ΔR (body axes): the new l, u and f in the old ones
    const ll = 1 - 2 * (b * b + c * c), lu = 2 * (a * b + w * c), lf = 2 * (a * c - w * b);
    const ul = 2 * (a * b - w * c), uu = 1 - 2 * (a * a + c * c), uf = 2 * (b * c + w * a);
    const fl = 2 * (a * c + w * b), fu = 2 * (b * c - w * a), ff = 1 - 2 * (a * a + b * b);
    // Angular momentum turned back (ΔRᵀ · L)
    const Ll = rig.il * rig.wl, Lu = rig.iu * rig.wu, Lf = rig.ifw * rig.wf;
    s.pitchRate = rig.wl = (ll * Ll + lu * Lu + lf * Lf) * rig.invL;
    s.yawRate = rig.wu = (ul * Ll + uu * Lu + uf * Lf) * rig.invU;
    s.rollRate = rig.wf = (fl * Ll + fu * Lu + ff * Lf) * rig.invF;
    // R · ΔR
    const { lx, ly, lz, ux, uy, uz, fx, fy, fz } = rig;
    rig.lx = lx * ll + ux * lu + fx * lf; rig.ly = ly * ll + uy * lu + fy * lf; rig.lz = lz * ll + uz * lu + fz * lf;
    rig.ux = lx * ul + ux * uu + fx * uf; rig.uy = ly * ul + uy * uu + fy * uf; rig.uz = lz * ul + uz * uu + fz * uf;
    rig.fx = lx * fl + ux * fu + fx * ff; rig.fy = ly * fl + uy * fu + fy * ff; rig.fz = lz * fl + uz * fu + fz * ff;
    // The body turns about its centre of gravity, the pose is the point
    // cgHeight below it
    const lever = car.params.cgHeight * s.scale;
    s.x += (ux - rig.ux) * lever;
    s.y += (uy - rig.uy) * lever;
    s.z += (uz - rig.uz) * lever;
    storeAttitude(rig, s);
}
