// Proposes star thresholds from what the cars reach with the current sim, all
// without boost. One star is for the first go with some heart in it, two for
// a good one, in almost any car: both go by a slow one. Three stars go by the car
// that is best at it, driven well; in another one the boost has to make up
// for it.

import { lowerIsBetter, type ActivitiesFile, type ActivityDef, type ActivityKind, type StarThresholds } from '../../src/shared/activities/schema.js';

// Shares of a slow car's result for one and two stars, of the best
// car's for three, and what they are rounded to (`first`: the first star,
// where that is finer). The driver slides without a break through every
// bend of a drift zone; the first go of a player gets hold of one or two
const SHARES: Record<ActivityKind, { one: number; two: number; three: number; step: number; first?: number }> = {
    speedTrap: { one: 0.6, two: 0.82, three: 1, step: 5 },
    speedZone: { one: 0.6, two: 0.82, three: 0.97, step: 5 },
    driftZone: { one: 0.18, two: 0.55, three: 0.95, step: 50, first: 10 },
    stuntJump: { one: 0.65, two: 0.85, three: 1, step: 1 },
    timeRun: { one: 1.5, two: 1.2, three: 1.03, step: 1 }
};

export interface Reference { slow: number; best: number }

/** The results the thresholds go by, null when no car got one. */
export function reference(kind: ActivityKind, results: readonly (number | null)[]): Reference | null {
    const reached = results.filter((value): value is number => value !== null && value > 0).sort((a, b) => a - b);
    if (reached.length === 0) return null;
    if (lowerIsBetter(kind)) reached.reverse();
    // Not the last one of many: a car that tips over at one ramp would set the stars for all
    return { slow: reached[reached.length > 3 ? 1 : 0], best: reached[reached.length - 1] };
}

/** `clear`: a jump shorter than this has not made it over, so it earns nothing. */
export function proposeStars(kind: ActivityKind, { slow, best }: Reference, clear = 0): StarThresholds {
    const { one, two, three, step, first = step } = SHARES[kind];
    const lower = lowerIsBetter(kind);
    const round = (value: number, to = step) => Math.max(to, (lower ? Math.ceil(value / to - 1e-9) : Math.floor(value / to + 1e-9)) * to);
    const stars: StarThresholds = [Math.max(round(slow * one, first), Math.ceil(clear)), round(slow * two), round(best * three)];
    // Each harder than the one before, also after rounding
    if (lower) {
        stars[1] = Math.max(stars[1], stars[2] + step);
        stars[0] = Math.max(stars[0], stars[1] + step);
    } else {
        stars[2] = Math.max(stars[2], stars[0] + 2 * step);
        if (stars[1] <= stars[0] || stars[1] >= stars[2]) stars[1] = round((stars[0] + stars[2]) / 2);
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
