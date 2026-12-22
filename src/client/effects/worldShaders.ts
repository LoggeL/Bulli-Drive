import { SIGNAL_CYCLE, signalSeconds } from '../../shared/traffic/signals.js';
import { netDriver } from '../net/netDriver.js';
import { WORLD_UNIFORMS } from '../render/look.js';

// Off by more than this the lights are set again (s; a new room)
const SIGNAL_SLACK = 0.5;
let offset = 0;

/**
 * What to add to the local time so that the traffic lights (materials.ts,
 * a cycle of uTime) show what the server's drivers see: the same place in
 * the cycle. `current` while it still fits, so the animated world only
 * jumps when a room is entered.
 */
export function signalOffset(current: number, localSeconds: number, serverSeconds: number): number {
    const wrap = (t: number) => t - Math.floor(t / SIGNAL_CYCLE) * SIGNAL_CYCLE;
    const off = wrap(localSeconds + current - serverSeconds + SIGNAL_CYCLE / 2) - SIGNAL_CYCLE / 2;
    return Math.abs(off) <= SIGNAL_SLACK ? current : wrap(serverSeconds - localSeconds);
}

// Time of the animated world shaders (water normals, traffic lights), in seconds
export function updateWorldShaders(timeSeconds: number): void {
    const clock = netDriver.clock;
    if (clock.ready) offset = signalOffset(offset, timeSeconds, signalSeconds(clock.serverTickAt(performance.now())));
    WORLD_UNIFORMS.uTime.value = timeSeconds + offset;
}
