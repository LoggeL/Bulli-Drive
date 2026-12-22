// What a car can reach at most, as formulas instead of a run of the sim
// (docs/sim-v3-design.md, 5.8): sideways in a bend, on the brakes and under
// power, by speed, surface and slope. The race bots plan their speed with
// it (race/racingLine.ts) and the map validation judges bends, climbs and
// race times (map/drivability.ts). Everything follows from the
// VehicleParams and the sim's own tuning, so a change of a class or of the
// tyres reaches both; tests/shared/sim/limits.test.ts holds the formulas
// against the sim.

import { SIM_TUNING as T } from './constants.js';
import { dragFactor, GEARS, gearPush, gearSpeed, SHIFT_DOWN, SHIFT_UP, type DriveParams } from './drivetrain.js';
import { surfaceGrip, surfaceRoll } from './surfaces.js';
import type { VehicleParams } from './types.js';

export type LimitParams = DriveParams & Pick<VehicleParams,
    'gripFront' | 'gripRear' | 'cgFront' | 'cgHeight' | 'wheelbase' | 'trackWidth' | 'brakeDecel' | 'offroadGrip' | 'offroadDrag'>;

// Share of the weaker axle's grip a car holds in a steady bend: the other
// axle is not at its peak at the same time, the front tyres pull a little
// backwards and the rear ones have to push against that. Measured over all
// classes and surfaces from 12 to 45 m/s (scripts/sim-drive.ts, `limits`):
// 0.86-0.92 on hard ground, 0.85-0.98 on loose ground and ice
export const STEADY_SHARE = 0.9;

/** Friction of the weaker axle on a surface at the static load. */
export function axleGrip(p: LimitParams, surface: number): number {
    return Math.min(p.gripFront, p.gripRear) * surfaceGrip(surface, p);
}

/**
 * Friction left for a steady bend on a surface: the weight moves onto the
 * outer wheels by t = a·h / (track/2) of the load, and tyres grip less per
 * load the more they carry (LOAD_SENSITIVITY), which costs t² of it.
 */
export function corneringGrip(p: LimitParams, surface: number): number {
    const mu = axleGrip(p, surface);
    const moved = Math.min(1, STEADY_SHARE * mu * p.cgHeight / (p.trackWidth / 2));
    return STEADY_SHARE * mu * (1 - T.LOAD_SENSITIVITY * moved * moved);
}

/** Sideways acceleration (m/s²) a car holds at speed v on a level road. */
export function lateralLimit(p: LimitParams, surface: number, v: number): number {
    const x = v / p.topSpeed;
    return corneringGrip(p, surface) * T.GRAVITY * (1 + p.aeroGrip * x * x);
}

/**
 * Highest speed (m/s) through a bend that asks for at most `margin` of the
 * grip, capped at the top speed: solves v²·κ = margin·μ·(g + g·aero·v²/vtop² - v²·crest).
 * crest: vertical curvature of the road (1/m, convex > 0), over which the
 * car gets lighter.
 */
export function bendSpeed(p: LimitParams, surface: number, curvature: number, margin = 1, crest = 0): number {
    const mu = margin * corneringGrip(p, surface);
    const vt = p.topSpeed;
    if (mu <= 0) return 0;
    const left = Math.abs(curvature) + mu * (Math.max(0, crest) - T.GRAVITY * p.aeroGrip / (vt * vt));
    if (left <= 0) return vt;
    return Math.min(vt, Math.sqrt(mu * T.GRAVITY / left));
}

/**
 * Deceleration (m/s²) with the brake fully down at speed v: the brakes or
 * the tyres, whichever give less, and the air. grade: rise per metre
 * driven, uphill > 0.
 */
export function brakeLimit(p: LimitParams, surface: number, v: number, grade = 0): number {
    const x = v / p.topSpeed;
    const tyres = axleGrip(p, surface) * T.GRAVITY * (1 + p.aeroGrip * x * x);
    return Math.min(p.brakeDecel, tyres) + dragFactor(p) * v * v + T.GRAVITY * grade;
}

/**
 * The gear the box is in at speed v with full throttle, coming from `gear`:
 * out of a slow bend it stays in the higher one until the lower gear pulls
 * clearly better (drivetrain.ts).
 */
export function fullThrottleGear(p: LimitParams, v: number, gear: number): number {
    while (gear < GEARS && v > SHIFT_UP * gearSpeed(p, gear)) gear++;
    while (gear > 1 && v < SHIFT_DOWN * gearSpeed(p, gear - 1)) gear--;
    return gear;
}

/**
 * Acceleration (m/s²) with full throttle at speed v: the engine in this
 * gear (left out: the one of a car that pulled away from a standstill) or
 * what the driven tyres carry, less air, rolling resistance and slope.
 * Without the pauses of the gear changes.
 */
export function driveLimit(p: LimitParams, surface: number, v: number, grade = 0, gear = fullThrottleGear(p, v, 1)): number {
    const mu = p.gripRear * surfaceGrip(surface, p);
    // The rear axle carries cgFront of the weight and a·h/L more under power
    const carried = p.drive === 'all' ? axleGrip(p, surface) : mu * p.cgFront / Math.max(0.2, 1 - mu * p.cgHeight / p.wheelbase);
    const push = Math.min(gearPush(p, gear, v), carried * T.GRAVITY);
    return push - dragFactor(p) * v * v - T.ROLL - surfaceRoll(surface, p) - T.GRAVITY * grade;
}
