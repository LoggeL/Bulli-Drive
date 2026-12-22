// The driving aids (docs/sim-v3-design.md, 5): what a player with a keyboard
// or a thumb gets on top of the physics. The front wheels are steered within
// the range where their tyres grip and turn into a slide by themselves, and a
// yaw moment holds a slide before it becomes a spin. Anti-lock brakes and
// traction control are slip limits in tire.ts.

import { DEG, DT, SIM_TUNING as T } from './constants.js';
import type { Rig } from './rig.js';
import { innerLoad } from './suspension.js';
import type { SimCar, VehicleParams } from './types.js';

// Slip angle of the rear axle over which the counter-steer fades in while
// the player steers (a corner at the limit is no slide yet), and this share
// of it with the wheel let go: a car on ice would else stay in a small slide
const COUNTER_FROM = 5 * DEG;
const COUNTER_FULL = 11 * DEG;
const COUNTER_FREE = 0.25;
// Wheelspin the traction control takes away while a slide runs out
const TRACTION_CUT = 0.6;
// Load on the inner wheels (share of their rest load; below 0: how far they
// hang) from which the steering is held back, and where TIP_STEER is left
const TIP_FROM = 0.15;
const TIP_FULL = -0.35;
const TIP_STEER = 0.25;
// Speeds (m/s) over which steering assist and stability assist fade in
const STEER_ASSIST_FROM = 3;
const STEER_ASSIST_FULL = 6;
const STABILITY_FROM = 4;
const STABILITY_FULL = 10;
// Sideways acceleration (m/s²) the steering asks for at most when reversing
const REVERSE_LATERAL = 6;
// Speed range (m/s) over which the yaw damping fades in
const DAMP_FROM = 22, DAMP_FULL = 60;
// The damping against a swing to the other side, while the driver steers
// against it, fades in from this share of the class's catchSpeed on, and
// over these slip angles as the driver still sees them
const CATCH_SPEED_FROM = 4 / 7;
const CATCH_FROM = 5 * DEG, CATCH_FULL = 12 * DEG;
// Share of the spin guard left while the handbrake is pulled
const GUARD_HANDBRAKE = 0.35;

function clamp(value: number, min: number, max: number): number {
    return value < min ? min : value > max ? max : value;
}

/**
 * Road wheel angle for this tick. u, w: speed forwards and to the left. The
 * lock shrinks with the speed (the inverse is race/pursuit.ts,
 * steerForAngle); beyond the slip angle of the most grip the wheels are not
 * turned further, and in a slide they start from the direction of travel.
 */
export function steerWheels(car: SimCar, u: number, w: number): void {
    const s = car.state, p = car.params, rig = car.rig;
    const speed = Math.abs(u);
    const lock = p.steerLock;
    rig.tractionSlip = p.tractionSlip;
    let target = rig.steer * lock / (1 + speed / p.steerFalloff);
    if (u > STEER_ASSIST_FROM && !rig.airborne) {
        // Directions the axles travel in, against the body. The rear one is
        // its tyres' slip: 0 in a slow tight bend, where the car as a whole
        // moves 10° across its nose without sliding at all
        const travel = Math.atan2(w + rig.front * s.yawRate, u);
        const slip = Math.abs(Math.atan2(w + rig.rear * s.yawRate, u));
        // Hands off, the front wheels swing into the direction of travel by
        // themselves, so the car straightens; steering into the corner holds the slide
        const free = 1 - Math.abs(rig.steer);
        const early = 1 - (1 - COUNTER_FREE) * free;
        const slide = clamp((slip - COUNTER_FROM * early) / ((COUNTER_FULL - COUNTER_FROM) * early), 0, 1);
        const asked = target;
        target += (p.counterSteer + (T.SELF_ALIGN - p.counterSteer) * free) * slide * travel;
        rig.tractionSlip *= 1 - TRACTION_CUT * slide * free;
        // On two wheels the steering gives way before the car tips over
        const inner = innerLoad(rig);
        const give = inner < TIP_FROM ? 1 - (1 - TIP_STEER) * (TIP_FROM - inner) / (TIP_FROM - TIP_FULL) : 1;
        const reach = T.STEER_SLIP_MAX * p.slipPeakFront * (give > TIP_STEER ? give : TIP_STEER);
        target = clamp(target, travel - reach, travel + reach);
        const on = clamp((u - STEER_ASSIST_FROM) / (STEER_ASSIST_FULL - STEER_ASSIST_FROM), 0, 1);
        target = asked + (target - asked) * on;
    }
    if (u < 0 && !rig.handbrake) {
        // Backwards the steered axle is the rear one: no more than the tyres
        // follow, or the car snaps around (with the handbrake it may)
        const most = Math.atan(REVERSE_LATERAL * p.wheelbase / (u * u + 0.01));
        target = clamp(target, -most, most);
    }
    target = clamp(target, -lock, lock);
    const fade = 1 / (1 + speed / T.STEER_RATE_FADE);
    const rate = (Math.abs(target) < Math.abs(s.steerAngle) ? T.STEER_RATE_OUT : T.STEER_RATE_IN) * fade * DT;
    s.steerAngle += clamp(target - s.steerAngle, -rate, rate);
    aimWheels(rig, p, s.steerAngle);
}

/** The left and right front wheel turn about one centre (Ackermann). */
export function aimWheels(rig: Rig, p: VehicleParams, angle: number): void {
    const tan = Math.tan(angle), half = p.trackWidth / 2 / p.wheelbase;
    for (let i = 0; i < 2; i++) {
        const t = tan / (1 + (i === 0 ? -half : half) * tan);
        const cos = 1 / Math.sqrt(1 + t * t);
        rig.steerCos[i] = cos;
        rig.steerSin[i] = t * cos;
    }
}

/**
 * Yaw acceleration (rad/s²) of the stability assist in a substep: turns the
 * nose back beyond the spin guard angle, damps a growing slide, helps to catch
 * one with opposite lock and calms the car at high speed. lateral: acceleration of the car to its left (m/s²),
 * surface: factor of the ground (less on snow and ice).
 */
export function stabilityYaw(rig: Rig, p: VehicleParams, lateral: number, surface: number): number {
    const u = rig.vf, w = rig.vl, r = rig.wu;
    if (u < STABILITY_FROM) return 0;
    const on = u < STABILITY_FULL ? (u - STABILITY_FROM) / (STABILITY_FULL - STABILITY_FROM) : 1;
    const beta = Math.atan2(w, u);
    const size = Math.abs(beta);
    const v = Math.sqrt(u * u + w * w);
    let yaw = 0;
    if (size > p.spinGuardAngle) {
        yaw += T.K_SPIN * (rig.handbrake ? GUARD_HANDBRAKE : 1) * (beta > 0 ? size - p.spinGuardAngle : p.spinGuardAngle - size);
    }
    // Rate of the slip angle: the path turns with lateral/v, the body with r
    const rate = lateral / v - r;
    let damp = size > T.BETA_DAMP_FROM && !rig.handbrake ? T.K_BD : 0;
    if (v > DAMP_FROM) damp += T.YAW_DAMP_HIGH * (v < DAMP_FULL ? (v - DAMP_FROM) / (DAMP_FULL - DAMP_FROM) : 1);
    const catchFrom = CATCH_SPEED_FROM * p.catchSpeed;
    if (v > catchFrom && !rig.handbrake) {
        // Drifts of the tight bends stay the driver's own; on a fast road the
        // slide swings over faster than anyone lets go of the wheel: they
        // steer against the slide of CATCH_LATE seconds ago, so that one
        // counts, also when the car is just passing straight
        let grow = v < p.catchSpeed ? (v - catchFrom) / (p.catchSpeed - catchFrom) : 1;
        grow *= grow;
        const seen = beta - T.CATCH_LATE * grow * rate;
        const against = seen > 0 ? rig.steer : -rig.steer;
        if (against > 0) damp += T.CATCH_DAMP * grow * against * clamp((Math.abs(seen) - CATCH_FROM) / (CATCH_FULL - CATCH_FROM), 0, 1);
    }
    yaw += damp * rate;
    return yaw * on * surface;
}
