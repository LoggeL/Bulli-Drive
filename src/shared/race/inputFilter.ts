// Countdown freeze and start ghost (docs/phase-2-design.md, 11 and 12.1).
// Server and client prediction apply exactly these rules, or the prediction
// would drive off in the countdown and be pulled back.

import { BTN_HANDBRAKE } from '../sim/constants.js';
import { applyContactGhostFloor } from '../sim/inputs.js';
import type { SimCar, VehicleInput } from '../sim/types.js';
import { START_GHOST_TICKS, START_HOLD_GAP, START_HOLD_TICKS } from './rules.js';
import type { RacePhase } from './types.js';

/**
 * The phase the rules of tick t see on a client, from the last race state:
 * a client runs ahead of the server, so a countdown turns into the race at
 * startTick on its own, and a tick before startTick is still the countdown
 * (a late 'racing' state must not unfreeze it). Prediction and bots.
 */
export function racePhaseAt(phase: RacePhase | null, startTick: number | null, tick: number): RacePhase {
    if (phase === null || phase === 'lobby') return 'lobby';
    if (startTick !== null && tick < startTick) return 'countdown';
    return phase === 'countdown' ? 'racing' : phase;
}

/** True while the cars stand frozen on the grid: lobby, countdown, or any tick before startTick. */
export function raceFrozen(phase: RacePhase, tick: number, startTick: number | null): boolean {
    return phase === 'lobby' || phase === 'countdown' || startTick === null || tick < startTick;
}

/**
 * Frozen: no throttle and no brake (a brake held at a standstill would
 * start reversing after 8 ticks), of the buttons only the handbrake (looks
 * only; no boost or reset). No steering either, unlike the spec's
 * 12.1: the sim's tyres push a standing car with the wheels turned, it
 * creeps about 1.5 m in a 4 s countdown (docs/phase-2-design.md, 25).
 * Racing: the input as it is (the jump the spec left out, E4, is gone
 * from the sim altogether, docs/phase-1a-design.md 26).
 */
export function raceInputFilter(phase: RacePhase, tick: number, startTick: number | null, input: VehicleInput): VehicleInput {
    if (raceFrozen(phase, tick, startTick)) {
        input.steer = 0;
        input.throttle = 0;
        input.brake = 0;
        input.buttons &= BTN_HANDBRAKE;
    }
    return input;
}

/** True in the start ghost: from startTick for START_GHOST_TICKS ticks. */
export function inStartGhost(tick: number, startTick: number | null): boolean {
    return startTick !== null && tick >= startTick && tick < startTick + START_GHOST_TICKS;
}

// Whether the contact circles of two cars (sim/contact.ts) lie within START_HOLD_GAP
function insideEachOther(a: SimCar, b: SimCar): boolean {
    const sa = a.state, sb = b.state, pa = a.params, pb = b.params;
    const reach = pa.colliderRadius + pb.colliderRadius + START_HOLD_GAP;
    for (let pair = 0; pair < 4; pair++) {
        const ca = pa.bodyShift + (pair < 2 ? pa.colliderOffset : -pa.colliderOffset);
        const cb = pb.bodyShift + (pair % 2 === 0 ? pb.colliderOffset : -pb.colliderOffset);
        const dx = sa.x + ca * Math.sin(sa.yaw) - sb.x - cb * Math.sin(sb.yaw);
        const dz = sa.z + ca * Math.cos(sa.yaw) - sb.z - cb * Math.cos(sb.yaw);
        if (dx * dx + dz * dz < reach * reach) return true;
    }
    return false;
}

/**
 * The contact ghost of the start on a racer's car before the step of tick
 * t, on the server and in the prediction (own car and the contact set):
 * the start ghost, and after it, for START_HOLD_TICKS at most, as long as
 * the car is still inside another of `cars` (its own entry does not
 * count), so that the end of the ghost shoves nobody aside. Who has been
 * free once is solid from then on: the state's ghostTicks tell, so a
 * replay from a snapshot comes to the same. Returns whether it applied.
 */
export function raceGhostFloor(phase: RacePhase, tick: number, startTick: number | null, car: SimCar, cars: readonly SimCar[]): boolean {
    if ((phase !== 'racing' && phase !== 'finished') || startTick === null) return false;
    if (!inStartGhost(tick, startTick)) {
        if (tick < startTick || tick >= startTick + START_GHOST_TICKS + START_HOLD_TICKS || car.state.ghostTicks === 0) return false;
        let inside = false;
        for (const other of cars) if (other !== car && insideEachOther(car, other)) inside = true;
        if (!inside) return false;
    }
    applyContactGhostFloor(car);
    return true;
}
