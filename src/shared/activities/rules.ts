// The numbers and formulas behind the activities (docs/sim-v3-design.md, 4).
// Thresholds per activity are data (activities.json); what stands here is
// the same for every activity of a kind.

import { DT } from '../sim/constants.js';
import type { StepEvents, VehicleState } from '../sim/types.js';
import { lowerIsBetter, type ActivityKind, type StarThresholds } from './schema.js';

export type Stars = 0 | 1 | 2 | 3;

/** Stars of a value under these thresholds; a threshold met exactly counts. */
export function starsFor(kind: ActivityKind, value: number, stars: StarThresholds): Stars {
    const lower = lowerIsBetter(kind);
    let won: Stars = 0;
    for (let i = 0; i < 3; i++) {
        if (lower ? value <= stars[i] : value >= stars[i]) won = (i + 1) as Stars;
    }
    return won;
}

// What a result looks like on screen, and with it the smallest step that
// makes a new best: 1 km/h, 0.1 m, 10 points, 0.01 s
const STEP: Record<ActivityKind, number> = { speedTrap: 1, speedZone: 1, driftZone: 10, stuntJump: 0.1, timeRun: 0.01 };

/** The value as it is shown and compared: rounded against the driver. */
export function roundResult(kind: ActivityKind, value: number): number {
    const step = STEP[kind];
    const steps = lowerIsBetter(kind) ? Math.ceil(value / step - 1e-6) : Math.floor(value / step + 1e-6);
    // steps · 0.01 leaves 12.340000000000002
    return Math.round(steps * step * 100) / 100;
}

/** True when `value` beats `best` (null: nothing yet). */
export function isBetter(kind: ActivityKind, value: number, best: number | null): boolean {
    if (best === null) return true;
    return lowerIsBetter(kind) ? value < best : value > best;
}

// ---- Drift ----

// Below this angle the car just corners at the limit of its tyres
export const DRIFT_ANGLE_MIN = 12 * Math.PI / 180;
// From here on the full rate
export const DRIFT_ANGLE_FULL = 35 * Math.PI / 180;
// Beyond this the car spins round: nothing any more
export const DRIFT_ANGLE_SPIN = 110 * Math.PI / 180;
export const DRIFT_SPEED_MIN = 7;
// Points per metre slid at the full rate
export const DRIFT_POINTS_PER_METRE = 10;

/** Angle (rad, 0..π) between where the car points and where it goes; 0 when it hardly moves. */
export function slipAngle(state: Readonly<VehicleState>): number {
    const sin = Math.sin(state.yaw), cos = Math.cos(state.yaw);
    const forward = state.vx * sin + state.vz * cos;
    const left = state.vx * cos - state.vz * sin;
    if (forward * forward + left * left < 1) return 0;
    return Math.abs(Math.atan2(left, forward));
}

/** Drift points of one tick: metres slid times how far the car hangs out. */
export function driftPoints(state: Readonly<VehicleState>): number {
    if (!state.grounded || overturned(state)) return 0;
    const speed = Math.sqrt(state.vx * state.vx + state.vz * state.vz);
    if (speed < DRIFT_SPEED_MIN) return 0;
    const angle = slipAngle(state);
    if (angle < DRIFT_ANGLE_MIN || angle > DRIFT_ANGLE_SPIN) return 0;
    const rate = Math.min(1, 0.4 + 0.6 * (angle - DRIFT_ANGLE_MIN) / (DRIFT_ANGLE_FULL - DRIFT_ANGLE_MIN));
    return rate * speed * DT * DRIFT_POINTS_PER_METRE;
}

// A drift chain survives a change of direction this long, then it is banked
export const DRIFT_CHAIN_GAP_TICKS = 60;
// The chain pays more the longer it holds: double after this many ticks of drifting
export const DRIFT_CHAIN_FULL_TICKS = 360;

export function chainFactor(driftTicks: number): number {
    return 1 + Math.min(1, driftTicks / DRIFT_CHAIN_FULL_TICKS);
}

/**
 * What a drift zone still pays for `points` when the car did not make it to
 * the end: one star at most, so the value stops short of the second one
 * (stored bests and records are compared by it). 0: nothing.
 */
export function unfinishedDrift(points: number, [one, two]: StarThresholds): number {
    const value = Math.min(roundResult('driftZone', points), two - STEP.driftZone);
    return value >= one ? value : 0;
}

// ---- Contact ----

// A touch lighter than this (m/s into the wall) breaks no chain and spoils no landing
export const WALL_BREAK = 1.5;
export const CAR_BREAK = 2.5;

// ---- Flight ----

// Shorter hops are bumps in the road
export const FLIGHT_MIN_TICKS = 15;
// After the landing the car has to stay upright and off the walls for this
// long, and point where it goes at the end of it
export const LANDING_TICKS = 40;
export const LANDING_SLIP_MAX = 40 * Math.PI / 180;
// cos of the tilt: about 50 degrees
export const LANDING_UPRIGHT = 0.64;

/** On its side or its roof, or about to be. */
export function overturned(state: Readonly<VehicleState>): boolean {
    return Math.cos(state.pitch) * Math.cos(state.roll) < LANDING_UPRIGHT;
}

/** Anything of the car on the ground: a wheel, or the body it slides on after a roll. */
export function onGround(state: Readonly<VehicleState>, events: Readonly<StepEvents>): boolean {
    return state.grounded || events.scrape > 0;
}

// ---- Runs ----

// A car moves at most about 1.3 m in a tick; more is a reset or a teleport
export const TELEPORT_STEP = 4;
// Leaving the corridor of a zone: this far beyond its half width. A car that
// slides through a bend runs wide by a car's length and more
export const CORRIDOR_SLACK = 6;
// A drift zone waits this long for a car that slid out, unless it is this
// much farther out (m). Out there nothing counts. A speed zone waits for
// nobody: that would be a short cut
export const DRIFT_OUTSIDE_TICKS = 240;
export const DRIFT_OUTSIDE_FAR = 25;
// A zone is over when it takes longer than at this speed (m/s) plus a few seconds
export const RUN_SPEED_MIN = 4;
export const RUN_GRACE_TICKS = 300;
// A time run ends this long after the time for its first star
export const RUN_LATE_TICKS = 600;
// Nobody drives it any more: this much (m) farther from the next gate than
// the car was already, or this long without coming closer to it. The roads
// themselves lead away from a gate by up to 47 m and for 11 s
// (tools/activities/check.ts keeps them below RUN_DETOUR)
export const RUN_AWAY = 80;
export const RUN_DETOUR = 60;
export const RUN_QUIET_TICKS = 1200;

// ---- Pickups ----

export const SIGN_REACH = 2.6;
export const COLLECT_REACH = 3;
// Up to this far above or below the car's own height
export const PICKUP_HEIGHT = 3.5;
