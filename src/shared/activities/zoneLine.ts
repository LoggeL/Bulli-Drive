// The centre line of a zone (speed zone, drift zone): where along it a car
// is and how far beside it. The projection searches only round the segment
// of the tick before, so a hairpin's other leg a few metres away never
// takes over.

import type { GateDef } from '../race/types.js';
import { CORRIDOR_SLACK } from './rules.js';

export interface ZoneLine {
    // Points as flat arrays, with the arc length up to each
    readonly x: Float64Array;
    readonly z: Float64Array;
    readonly s: Float64Array;
    readonly length: number;
    readonly halfWidth: number;
    // The lines across the road at the two ends, facing along the path, and
    // the same two for the way back. `start` and `endBack` are driven in
    // over, the others out over: these reach across the whole corridor
    readonly start: GateDef;
    readonly end: GateDef;
    readonly startBack: GateDef;
    readonly endBack: GateDef;
}

/** Where a car is on a line; `segment` is the search's memory. */
export interface ZonePosition { segment: number; s: number; distance: number }

const WINDOW = 3;

function gateAt(x: number, z: number, yaw: number, width: number): GateDef {
    return { x, z, yaw, width, visual: 'arch' };
}

export function createZoneLine(path: readonly (readonly [number, number])[], width: number): ZoneLine {
    const n = path.length;
    const x = new Float64Array(n), z = new Float64Array(n), s = new Float64Array(n);
    for (let i = 0; i < n; i++) {
        x[i] = path[i][0];
        z[i] = path[i][1];
        if (i > 0) s[i] = s[i - 1] + Math.hypot(x[i] - x[i - 1], z[i] - z[i - 1]);
    }
    const yawIn = Math.atan2(x[1] - x[0], z[1] - z[0]);
    const yawOut = Math.atan2(x[n - 1] - x[n - 2], z[n - 1] - z[n - 2]);
    const wide = width + 2 * CORRIDOR_SLACK;
    return {
        x, z, s, length: s[n - 1], halfWidth: width / 2,
        start: gateAt(x[0], z[0], yawIn, width),
        end: gateAt(x[n - 1], z[n - 1], yawOut, wide),
        startBack: gateAt(x[0], z[0], yawIn + Math.PI, wide),
        endBack: gateAt(x[n - 1], z[n - 1], yawOut + Math.PI, width)
    };
}

/** Moves `at` to the nearest point of the line near its last segment. */
export function followZone(line: ZoneLine, px: number, pz: number, at: ZonePosition): void {
    const last = line.x.length - 2;
    const from = Math.max(0, at.segment - WINDOW), to = Math.min(last, at.segment + WINDOW);
    let best = Infinity;
    for (let i = from; i <= to; i++) {
        const dx = line.x[i + 1] - line.x[i], dz = line.z[i + 1] - line.z[i];
        const along = (px - line.x[i]) * dx + (pz - line.z[i]) * dz;
        const t = Math.max(0, Math.min(1, along / (dx * dx + dz * dz)));
        const ox = px - line.x[i] - t * dx, oz = pz - line.z[i] - t * dz;
        const d2 = ox * ox + oz * oz;
        if (d2 < best) {
            best = d2;
            at.segment = i;
            at.s = line.s[i] + t * (line.s[i + 1] - line.s[i]);
        }
    }
    at.distance = Math.sqrt(best);
}
