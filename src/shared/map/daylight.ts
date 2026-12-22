// The time of day (docs/sim-v3-design.md 5, "Licht und Bild"). Looks only:
// the sim never reads it.
//
// Free Roam runs through a day in 24 minutes, taken from the room's server
// tick, so everybody in a room sees the same sun without a message for it.
// Race and Party keep the fixed hour of the map (registry.ts), readable and
// the same for every run.
//
// The clock is a sundial: 6 is sunrise, 12 noon and 18 sunset on every map,
// whatever the season; the map's latitude and the sun's declination decide
// where in the sky that is.

import { TICK_RATE } from '../net/constants.js';
import type { RoomKind } from '../protocol.js';

export interface SunPath {
    /** Degrees north */
    latitude: number;
    /** Degrees; positive in summer: high noon, sunset north of west */
    declination: number;
}

export interface SkyPosition {
    /** Compass degrees from north, clockwise, [0, 360) */
    azimuth: number;
    /** Degrees above the horizon, negative below */
    elevation: number;
}

export const DAY_MINUTES = 24;
export const DAY_TICKS = DAY_MINUTES * 60 * TICK_RATE;

// Minute of the cycle → clock. A new room starts in the early afternoon. The
// low sun and the dusk get more than their share, the night less: it is
// dark for about three and a half minutes.
const SCHEDULE: readonly (readonly [number, number])[] = [
    [0, 14], [6, 16.4], [10.5, 18], [12, 18.8], [15, 29.2], [16.5, 30], [19, 31.4], [DAY_MINUTES, 38]
];

/** The clock [0, 24) of a Free Roam room at a server tick (fractions of a tick are fine). */
export function clockAtTick(tick: number): number {
    const minute = ((tick / DAY_TICKS) % 1 + 1) % 1 * DAY_MINUTES;
    let i = 1;
    while (i < SCHEDULE.length - 1 && minute >= SCHEDULE[i][0]) i++;
    const [m0, c0] = SCHEDULE[i - 1], [m1, c1] = SCHEDULE[i];
    return (c0 + (c1 - c0) * (minute - m0) / (m1 - m0)) % 24;
}

/** The clock of a room: running in Free Roam, the map's fixed hour elsewhere. */
export function roomClock(kind: RoomKind | undefined, tick: number | null, fixedHour: number): number {
    return kind === 'freeroam' && tick !== null ? clockAtTick(tick) : fixedHour;
}

const RAD = Math.PI / 180;

/** Where the sun stands at a clock [0, 24). */
export function sunAt(path: SunPath, clock: number): SkyPosition {
    const lat = path.latitude * RAD, dec = path.declination * RAD;
    // Hour angle of the sunset
    const set = Math.acos(Math.max(-1, Math.min(1, -Math.tan(lat) * Math.tan(dec))));
    const c = ((clock - 12) % 24 + 36) % 24 - 12;
    const day = Math.abs(c) <= 6;
    const angle = day ? c / 6 * set : Math.sign(c) * (set + (Math.abs(c) - 6) / 6 * (Math.PI - set));
    const up = Math.sin(lat) * Math.sin(dec) + Math.cos(lat) * Math.cos(dec) * Math.cos(angle);
    // Horizontal parts towards the south and the west
    const west = Math.cos(dec) * Math.sin(angle);
    const south = Math.sin(lat) * Math.cos(dec) * Math.cos(angle) - Math.cos(lat) * Math.sin(dec);
    return {
        azimuth: (180 + Math.atan2(west, south) / RAD + 360) % 360,
        elevation: Math.asin(Math.max(-1, Math.min(1, up))) / RAD
    };
}

/**
 * Where the moon stands: full, up through the whole night on a flat arc in
 * the southern sky, so the streets always get its light from above.
 */
export function moonAt(clock: number): SkyPosition {
    // 18 → 0, midnight → 0.5, 6 → 1
    const night = (((clock - 18) % 24 + 24) % 24) / 12;
    const t = Math.min(1, night);
    return { azimuth: 115 + 110 * t, elevation: 28 + 20 * Math.sin(Math.PI * t) };
}
