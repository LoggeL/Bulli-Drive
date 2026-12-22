// The traffic lights' cycle, the same for the drivers (server) and the lamps
// (client/world/materials.ts draws them from uTime, which
// client/effects/worldShaders.ts keeps in step with the server's clock).
// Pure.

import { SIM_HZ } from '../sim/constants.js';

// 16 s green, 3.5 s yellow, then red; the streets along x half a cycle later
export const SIGNAL_CYCLE = 40;
export const SIGNAL_GREEN = 16;
export const SIGNAL_YELLOW = 3.5;

export type SignalPhase = 'green' | 'yellow' | 'red';

/** The light for the traffic along z (axis 0) or x (axis 1) at `seconds`. */
export function signalPhase(seconds: number, axis: 0 | 1): SignalPhase {
    const t = seconds + axis * SIGNAL_CYCLE / 2;
    const phase = t - Math.floor(t / SIGNAL_CYCLE) * SIGNAL_CYCLE;
    return phase < SIGNAL_GREEN ? 'green' : phase < SIGNAL_GREEN + SIGNAL_YELLOW ? 'yellow' : 'red';
}

/** Server time (s) of a tick, the clock of the lights. */
export function signalSeconds(tick: number): number {
    return tick / SIM_HZ;
}
