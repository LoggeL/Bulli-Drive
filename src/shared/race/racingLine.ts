// Racing line and speed profile (docs/phase-2-design.md, 5.4). The line is
// the track's centre line with rounded corners and an out-in-out shift,
// resampled every LINE_STEP metres. Bots follow it, the standings measure
// the remaining distance along it, the wrong-way test compares against its
// tangent, the reset puts cars onto it and the minimap draws it.

import { SIM_TUNING } from '../sim/constants.js';
import { isPaved, SURFACE } from '../map/types.js';
import { bendSpeed, brakeLimit, driveLimit, fullThrottleGear, lateralLimit, type LimitParams } from '../sim/limits.js';
import { roundCorners, samplePath, type Polyline } from './geometry.js';
import {
    CREST_FLIGHT_TIME, CREST_LIFT_MARGIN, CREST_MAX_TURN, CREST_WINDOW, LINE_BRAKE_MARGIN, LINE_GRIP_MARGIN, LINE_STEP
} from './rules.js';
import type { TrackDef } from './types.js';

// The backward pass counts on at least this much braking (m/s²): on the
// limit of a bend, or on ice down a hill, the formula would give none
const MIN_DECEL = 0.5;

export function buildRacingLine(track: TrackDef): Polyline {
    const path = roundCorners(track.centerline, track.kind === 'circuit', track.lineOptions.radius);
    return samplePath(path, LINE_STEP, track.lineOptions.apexShift);
}

// Tracks are static data: one line per track object and process
const lines = new WeakMap<TrackDef, Polyline>();

export function racingLine(track: TrackDef): Polyline {
    let line = lines.get(track);
    if (!line) {
        line = buildRacingLine(track);
        lines.set(track, line);
    }
    return line;
}

/**
 * Target speed at every point of the line for one car class
 * (docs/sim-v3-design.md, 5.8): the speed at which the bend asks for
 * LINE_GRIP_MARGIN of the grip the car holds in a steady bend on the
 * surface under the point (sim/limits.ts; on unpaved ones times
 * unpavedGrip, a bot's own margin), at most vtop. With the terrain heights
 * under the line, a crest the car would leave the ground over while the
 * line turns during the flight is taken below lift-off (crestLimits). Then
 * a backward pass so the car can brake down to every later point with
 * LINE_BRAKE_MARGIN of what brakes, tyres, air and slope give there, less
 * what the bend already takes of the tyres. A closed line wraps (two
 * passes round).
 */
export function speedProfile(line: Polyline, params: LimitParams, surfaces: Uint8Array | null = null, unpavedGrip = 1,
    heights: Float64Array | null = null): Float64Array {
    const pts = line.points;
    const n = pts.length;
    const v = new Float64Array(n);
    const surface = (i: number) => surfaces ? surfaces[i] : SURFACE.asphalt;
    for (let i = 0; i < n; i++) {
        v[i] = bendSpeed(params, surface(i), pts[i].curvature, LINE_GRIP_MARGIN * (isPaved(surface(i)) ? 1 : unpavedGrip));
    }
    if (heights) crestLimits(line, heights, v);
    const gap = (i: number) => (i + 1 < n ? pts[i + 1].s : line.length) - pts[i].s;
    const rounds = line.closed ? 2 : 1;
    for (let round = 0; round < rounds; round++) {
        for (let i = n - 2 + (line.closed ? 1 : 0); i >= 0; i--) {
            const j = (i + 1) % n;
            const next = v[j];
            if (next >= v[i]) continue;
            const ds = gap(i);
            const grade = heights ? (heights[j] - heights[i]) / ds : 0;
            const side = next * next * Math.abs(pts[i].curvature) / lateralLimit(params, surface(i), next);
            const decel = Math.max(MIN_DECEL, LINE_BRAKE_MARGIN * brakeLimit(params, surface(i), next, grade) * Math.sqrt(Math.max(0, 1 - side * side)));
            const reachable = Math.sqrt(next * next + 2 * decel * ds);
            if (reachable < v[i]) v[i] = reachable;
        }
    }
    return v;
}

/**
 * How long a car takes for the line at `scale` of a speed profile (s): a
 * sprint from standing, a circuit one flying lap. Full throttle up to the
 * profile, which already holds the braking.
 */
export function profileTime(line: Polyline, params: LimitParams, profile: Float64Array, scale = 1,
    surfaces: Uint8Array | null = null, heights: Float64Array | null = null): number {
    const pts = line.points;
    const n = pts.length;
    let v = 0, gear = 1, time = 0;
    for (let round = line.closed ? 0 : 1; round < 2; round++) {
        time = 0;
        for (let i = 0; i < (line.closed ? n : n - 1); i++) {
            const j = (i + 1) % n;
            const ds = (j > 0 ? pts[j].s : line.length) - pts[i].s;
            gear = fullThrottleGear(params, v, gear);
            const a = driveLimit(params, surfaces ? surfaces[i] : SURFACE.asphalt, v, heights ? (heights[j] - heights[i]) / ds : 0, gear);
            const next = Math.max(1, Math.min(profile[j] * scale, Math.sqrt(Math.max(0, v * v + 2 * a * ds))));
            time += 2 * ds / (v + next);
            v = next;
        }
    }
    return time;
}

/**
 * Vertical curvature of the terrain under each point of the line (1/m,
 * convex > 0): the second difference of the heights over ±CREST_WINDOW m.
 * A sprint's ends use the nearest full window.
 */
export function crestCurvature(line: Polyline, heights: Float64Array): Float64Array {
    const pts = line.points;
    const n = pts.length;
    const out = new Float64Array(n);
    const w = Math.max(1, Math.round(CREST_WINDOW / LINE_STEP));
    if (!line.closed && n < 2 * w + 1) return out;
    const at = (i: number) => line.closed ? ((i % n) + n) % n : i;
    // Arc length from point i to point j (j after i, possibly wrapped)
    const between = (i: number, j: number) => {
        const d = pts[at(j)].s - pts[at(i)].s;
        return d > 0 ? d : d + line.length;
    };
    for (let i = 0; i < n; i++) {
        const c = line.closed ? i : Math.min(n - 1 - w, Math.max(w, i));
        const a = at(c - w), b = at(c + w);
        const d1 = between(a, at(c)), d2 = between(at(c), b);
        out[i] = -((heights[b] - heights[at(c)]) / d2 - (heights[at(c)] - heights[a]) / d1) / ((d1 + d2) / 2);
    }
    return out;
}

// Caps v (in place) at the crests a car would leave the ground over while
// the line turns during the flight (CREST_* in rules.ts): the bots may fly,
// but not land across the road in a bend
function crestLimits(line: Polyline, heights: Float64Array, v: Float64Array): void {
    const pts = line.points;
    const n = pts.length;
    const kappa = crestCurvature(line, heights);
    const g = CREST_LIFT_MARGIN * SIM_TUNING.GRAVITY;
    for (let i = 0; i < n; i++) {
        if (kappa[i] <= 0) continue;
        const lift = Math.sqrt(g / kappa[i]);
        if (lift >= v[i]) continue;
        // How far the line turns within the flight at the planned speed
        const reach = v[i] * CREST_FLIGHT_TIME;
        let turn = 0, run = 0;
        for (let j = i; run < reach; j++) {
            if (!line.closed && j >= n - 1) break;
            const k = j % n, next = (j + 1) % n;
            const ds = next > k ? pts[next].s - pts[k].s : line.length - pts[k].s;
            turn += Math.abs(pts[k].curvature) * ds;
            run += ds;
        }
        if (turn > CREST_MAX_TURN) v[i] = lift;
    }
}
