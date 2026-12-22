// Engine, gears, brakes and boost of a car (docs/sim-v3-design.md, 5). The
// numbers of a class are what a driver notices: the strongest push in first
// gear, the speed at the redline of each gear and the top speed. The drag
// follows from them, so drive and drag balance exactly at the top speed.
// All forces are at the wheels' rims (N) and hold for the whole tick.

import { DT, SIM_TUNING as T, V_ABS } from './constants.js';
import type { Rig } from './rig.js';
import type { SimCar, VehicleParams, VehicleState } from './types.js';

export const GEARS = 4;
// Engine torque over the engine speed x (share of the redline): a parabola
// around TORQUE_AT, cut off over LIMITER beyond the redline
const TORQUE_AT = 0.55;
const TORQUE_FALL = 0.9;
const LIMITER = 0.05;
// Below this the clutch slips and the engine stays at it
const CLUTCH_AT = 0.3;
// Change up at this engine speed: with a touch of throttle and fully open.
// Both lie over SHIFT_DOWN, or more throttle would undo the change at once
const UP_LIGHT = 0.76;
export const SHIFT_UP = 0.96;
// With the throttle shut the gear stays in up to the redline: most drivers
// are back on it within half a second
const UP_SHUT = 1;
// Change down when the lower gear would run at most at this engine speed:
// throttle shut and fully open. First gear is so short that the box would be
// out of it again at once, for a quarter of a second at best
const DOWN_SHUT = 0.42;
const SHIFT_DOWN = 0.74;
const SHIFT_DOWN_FIRST = 0.55;
// With this much throttle the gearbox only changes up if the next gear can
// hold the speed against drag, ground and slope (else at OVER_REV at the
// latest, e.g. under boost), and down once the gear in use cannot (below
// KICK_DOWN of the lower gear's redline)
const LOAD_THROTTLE = 0.5;
const OVER_REV = 1.04;
const KICK_DOWN = 0.9;
// A car that is set in motion is in the gear below this share of its
// redline: just over SHIFT_DOWN, so full throttle keeps it
const ROLLING_UP = 0.755;
// Idle speed as a share of the redline
const IDLE = 0.17;
// Share of the closed throttle's drag that does not depend on the speed
const ENGINE_FRICTION = 0.3;
// How fast the shown engine speed may change (shares of the redline per second)
const RPM_RATE = 3.5;
// The boost fades out over this much speed below its target (m/s)
const BOOST_FADE = 8;
// Slipstream: extra push (m/s² at draft 1), fading out over this much speed
// below the raised top speed (m/s). The engine alone would need half a minute
const DRAFT_PUSH = 1.5;
const DRAFT_FADE = 2;
// Reverse pulls like first gear times this
const REVERSE_PUSH = 0.75;
// Speed (m/s) from which the pedals mean braking instead of the other direction
const TURN_SPEED = 0.5;
const COUNTER_MAX = 255;

/** Engine torque (share of the strongest) at engine speed x (share of the redline). */
export function engineTorque(x: number): number {
    const d = (x < CLUTCH_AT ? CLUTCH_AT : x) - TORQUE_AT;
    const torque = 1 - TORQUE_FALL * d * d;
    if (x <= 1) return torque;
    return x < 1 + LIMITER ? torque * (1 - (x - 1) / LIMITER) : 0;
}

/** What the drivetrain's formulas read of a car (also sim/limits.ts, without a whole car). */
export type DriveParams = Pick<VehicleParams, 'topSpeed' | 'accel' | 'gear1' | 'gear2' | 'gear3' | 'gear4' | 'aeroGrip' | 'drive'>;

/** Speed (m/s) at the redline in a gear (0 = reverse). */
export function gearSpeed(p: DriveParams, gear: number): number {
    if (gear <= 0) return T.REV_TOP / (1 + LIMITER);
    return p.topSpeed * (gear === 1 ? p.gear1 : gear === 2 ? p.gear2 : gear === 3 ? p.gear3 : p.gear4);
}

/** Speed (m/s) below which the box leaves a gear for the next lower one with the throttle fully open. */
export function shiftDownSpeed(p: DriveParams, gear: number): number {
    return gear <= 1 ? 0 : gearSpeed(p, gear - 1) * (gear === 2 ? SHIFT_DOWN_FIRST : SHIFT_DOWN);
}

/** Push of the engine (m/s²) in a gear at speed v with the throttle open. */
export function gearPush(p: DriveParams, gear: number, v: number): number {
    const top = gearSpeed(p, gear);
    return p.accel * gearSpeed(p, 1) / top * engineTorque(v / top);
}

/** Drag factor c (1/m) with c·vtop² + rolling = push in the top gear at vtop. */
export function dragFactor(p: DriveParams): number {
    return Math.max(0, gearPush(p, GEARS, p.topSpeed) - T.ROLL * (1 + p.aeroGrip)) / (p.topSpeed * p.topSpeed);
}

/** Speed (m/s) the boost pushes towards: BOOST_ADD above vtop, never above V_ABS. */
export function boostTarget(p: VehicleParams): number {
    return Math.min(p.topSpeed + T.BOOST_ADD, V_ABS);
}

// Gear for the speed: changes up near the redline (a little earlier with
// less throttle, not at all with none) and down when the lower gear pulls
// clearly better. need: push (m/s²) that holds the speed
function changeGear(car: SimCar, speed: number, throttle: number, need: number, reverse: boolean): void {
    const s = car.state, p = car.params, ev = car.events;
    if (reverse) {
        if (s.gear !== 0) {
            s.gear = 0;
            s.shiftTicks = 0;
            ev.gearShift = 0;
        }
        return;
    }
    if (s.gear === 0) {
        s.gear = 1;
        s.shiftTicks = 0;
        ev.gearShift = 1;
        return;
    }
    if (s.shiftTicks > 0) return;
    const loaded = throttle > LOAD_THROTTLE;
    const top = gearSpeed(p, s.gear), low = s.gear > 1 ? gearSpeed(p, s.gear - 1) : 0;
    const up = throttle > 0 ? UP_LIGHT + (SHIFT_UP - UP_LIGHT) * throttle : UP_SHUT;
    if (s.gear < GEARS && speed > top * up
        && (!loaded || gearPush(p, s.gear + 1, speed) * throttle > need || speed > top * OVER_REV)) {
        s.gear++;
        s.shiftTicks = p.gearChange;
        ev.gearShift = s.gear;
    } else if (speed < low * DOWN_SHUT + (shiftDownSpeed(p, s.gear) - low * DOWN_SHUT) * throttle
        || (loaded && speed < low * KICK_DOWN && gearPush(p, s.gear, speed) * throttle < need)) {
        s.gear--;
        s.shiftTicks = p.gearChange >> 1;
        ev.gearShift = s.gear;
    }
}

/**
 * Pedals to rim forces for this tick. u: forward speed (m/s). wet: in deep
 * water, where the engine does nothing.
 */
export function runDrivetrain(car: SimCar, u: number, wet: boolean): void {
    const s = car.state, p = car.params, rig = car.rig;
    const throttle = rig.throttle, pedal = rig.brakePedal;
    const speed = Math.abs(u);

    // Which way: the brake reverses after a moment at a standstill, the
    // throttle brakes a car rolling backwards
    let brake = 0, reverse = 0;
    if (pedal > 0) {
        if (u > TURN_SPEED || throttle > 0) {
            brake = pedal;
            s.reverseHold = 0;
        } else {
            s.reverseHold = Math.min(s.reverseHold + 1, COUNTER_MAX);
            if (s.reverseHold >= T.REVERSE_HOLD_TICKS) reverse = pedal;
            else brake = pedal;
        }
    } else {
        s.reverseHold = 0;
    }
    let forward = 0;
    if (throttle > 0) {
        if (u < -TURN_SPEED) brake = Math.max(brake, throttle);
        else forward = throttle;
    }
    // Air drag
    rig.dragFactor = dragFactor(p);
    rig.downforce = p.aeroGrip * T.GRAVITY / (p.topSpeed * p.topSpeed);
    if (!rig.airborne) {
        const need = rig.dragFactor * u * u + (rig.rolling[0] + rig.rolling[1] + rig.rolling[2] + rig.rolling[3]) / 4 + T.GRAVITY * rig.fy;
        changeGear(car, speed, forward, need, reverse > 0 || (u < -TURN_SPEED && forward === 0));
    }

    const m = p.mass, radius = p.wheelRadius;
    const top = gearSpeed(p, s.gear);
    const spin = p.drive === 'all'
        ? (s.wFL + s.wFR + s.wRL + s.wRR) / 4
        : (s.wRL + s.wRR) / 2;
    // Engine speed (share of the redline) at the driven wheels
    const x = Math.abs(spin) * radius / top;
    const engaged = s.shiftTicks === 0 && !wet && !(rig.handbrake && p.drive === 'rear');
    let push = 0, drag = 0;
    if (engaged) {
        const pull = p.accel * gearSpeed(p, 1) / top;
        if (reverse > 0) push = -REVERSE_PUSH * p.accel * engineTorque(x) * reverse;
        else if (forward > 0 && s.gear > 0) push = pull * engineTorque(x) * forward;
        // Closed throttle: the engine brakes, the more the faster it turns
        if (forward === 0 && reverse === 0) drag = T.ENGINE_BRAKE * pull * (ENGINE_FRICTION + (1 - ENGINE_FRICTION) * Math.min(x, 1.2));
    }
    const allWheels = p.drive === 'all' && !rig.handbrake;
    const share = allWheels ? m / 4 : m / 2;
    rig.driveRear = push * share;
    rig.dragRear = drag * share;
    rig.driveFront = p.drive === 'all' ? push * m / 4 : 0;
    rig.dragFront = p.drive === 'all' ? drag * m / 4 : 0;
    if (p.drive === 'all' && rig.handbrake) rig.driveRear = rig.dragRear = 0;
    // The engine turns with the driven wheels while a gear is in
    const ratio = p.redline * Math.PI / 30 / (top / radius);
    const engine = engaged ? T.ENGINE_INERTIA * ratio * ratio : 0;
    const free = brake > 0 ? 0 : engine;
    rig.inertiaRear = T.WHEEL_INERTIA + free / (p.drive === 'all' ? 4 : 2);
    rig.inertiaFront = T.WHEEL_INERTIA + (p.drive === 'all' ? free / 4 : 0);

    rig.brake = brake * p.brakeDecel * m;
    // Without a pedal a slow car holds its brakes, so it stands on a slope
    rig.hold = forward === 0 && reverse === 0 && speed < T.HOLD_SPEED && (brake === 0 || speed < TURN_SPEED);

    // Slipstream and boost
    rig.thrust = 0;
    if (s.draft > 0 && forward > 0 && u > 0 && u < p.topSpeed) {
        rig.thrust = DRAFT_PUSH * s.draft * forward * Math.min(1, (p.topSpeed - u) / DRAFT_FADE);
    }
    if (s.boosting && u > 0 && !rig.airborne) {
        const left = (boostTarget(p) - u) / BOOST_FADE;
        rig.thrust += T.BOOST_ACCEL * (left < 0 ? 0 : left > 1 ? 1 : left);
        // Above vtop the engine alone no longer covers the drag
        const missing = rig.dragFactor * u * u + T.ROLL * (1 + p.aeroGrip * u * u / (p.topSpeed * p.topSpeed)) - push;
        if (u > p.topSpeed && left > 0 && missing > 0) rig.thrust += missing;
    }

    runEngineSpeed(rig, s, p, x, forward, reverse);
    if (s.shiftTicks > 0) s.shiftTicks--;
}

// The engine speed the driver sees and hears: follows the wheels through
// the clutch, revs up against it at the start and falls while changing up
function runEngineSpeed(rig: Rig, s: VehicleState, p: VehicleParams, x: number, forward: number, reverse: number): void {
    const load = forward > reverse ? forward : reverse;
    const slipping = IDLE + (CLUTCH_AT + 0.08 - IDLE) * load;
    let target = x > slipping ? x : slipping;
    if (rig.handbrake && load > 0) target = Math.max(target, 0.35 + 0.5 * load);
    if (target > 1.02) target = 1.02;
    target *= p.redline;
    const step = RPM_RATE * p.redline * DT;
    s.rpm += target > s.rpm + step ? step : target < s.rpm - step ? -step : target - s.rpm;
}

/**
 * Wheels, gear and engine speed of a car already on the move, as if it had
 * been rolling: for a car set in motion from outside (a test, a scenario)
 * and for remote cars, whose snapshot leaves them out.
 */
export function matchWheels(s: VehicleState, p: VehicleParams): void {
    const sin = Math.sin(s.yaw), cos = Math.cos(s.yaw);
    const u = s.vx * sin + s.vz * cos, w = s.vx * cos - s.vz * sin;
    const half = p.trackWidth / 2, front = p.wheelbase * p.cgFront;
    const cs = Math.cos(s.steerAngle), sn = Math.sin(s.steerAngle);
    const side = (w + front * s.yawRate) * sn;
    const inv = 1 / p.wheelRadius;
    s.wFL = ((u - half * s.yawRate) * cs + side) * inv;
    s.wFR = ((u + half * s.yawRate) * cs + side) * inv;
    s.wRL = (u - half * s.yawRate) * inv;
    s.wRR = (u + half * s.yawRate) * inv;
    let gear = u < -TURN_SPEED ? 0 : 1;
    while (gear > 0 && gear < GEARS && u > gearSpeed(p, gear) * ROLLING_UP) gear++;
    s.gear = gear;
    s.shiftTicks = 0;
    s.rpm = p.redline * Math.min(1, Math.max(IDLE, Math.abs(u) / gearSpeed(p, gear)));
}
