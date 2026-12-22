// Proposes star thresholds from what the cars reach with the current sim.
// Speeds, jumps and times go by the slowest car, so three stars are open to
// every one of them; drift points by the middle one, because all-wheel drive
// hardly slides. A driver has the boost on top of all of this.

import { lowerIsBetter, type ActivitiesFile, type ActivityDef, type ActivityKind, type StarThresholds } from '../../src/shared/activities/schema.js';

// Share of the reference for one, two and three stars, and what they are rounded to
const SHARES: Record<ActivityKind, { of: [number, number, number]; step: number }> = {
    speedTrap: { of: [0.55, 0.75, 0.92], step: 5 },
    speedZone: { of: [0.55, 0.75, 0.92], step: 5 },
    driftZone: { of: [0.2, 0.45, 0.8], step: 50 },
    stuntJump: { of: [0.5, 0.72, 0.9], step: 1 },
    timeRun: { of: [1.6, 1.25, 1.06], step: 1 }
};

/** The result the thresholds go by, null when hardly any car got one. */
export function reference(kind: ActivityKind, results: readonly (number | null)[]): number | null {
    const reached = results.filter((value): value is number => value !== null && value > 0).sort((a, b) => a - b);
    if (reached.length === 0) return null;
    if (kind === 'driftZone') return reached[reached.length >> 1];
    return lowerIsBetter(kind) ? reached[reached.length - 1] : reached[0];
}

export function proposeStars(kind: ActivityKind, ref: number): StarThresholds {
    const { of, step } = SHARES[kind];
    const lower = lowerIsBetter(kind);
    const stars = of.map(share => Math.max(step, (lower ? Math.ceil : Math.floor)(ref * share / step + (lower ? -1e-9 : 1e-9)) * step)) as StarThresholds;
    // Rounding may have made two of them the same
    if (lower) {
        stars[1] = Math.max(stars[1], stars[2] + step);
        stars[0] = Math.max(stars[0], stars[1] + step);
    } else {
        stars[1] = Math.max(stars[1], stars[0] + step);
        stars[2] = Math.max(stars[2], stars[1] + step);
    }
    return stars;
}

/** activities.json as it is kept: one entry a line. */
export function formatActivities(file: ActivitiesFile): string {
    const list = (entries: readonly unknown[]) => entries.length ? `[\n${entries.map(entry => `    ${JSON.stringify(entry)}`).join(',\n')}\n  ]` : '[]';
    return `{\n  "format": "${file.format}",\n  "version": ${file.version},\n  "mapId": "${file.mapId}",\n`
        + `  "activities": ${list(file.activities)},\n  "signs": ${list(file.signs)},\n  "collectibles": ${list(file.collectibles)}\n}\n`;
}

/** The same activity with other thresholds, its fields in the same order. */
export function withStars(activity: ActivityDef, stars: StarThresholds): ActivityDef {
    return { ...activity, stars };
}
