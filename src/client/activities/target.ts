import type { ActivityDef } from '../../shared/activities/schema.js';
import { nearestStart } from './session.js';

// Which activity the line under the radar points to: the nearest one ahead
// that still has a star to give, or the one tracked in the codex.

/** How far away it may be (m). */
const REACH = 320;
// Behind the car it counts as further away than it is: the way back, and
// the turn, which costs about as much as this many metres of driving on.
// Beside the car is not behind it yet
const BEHIND = 100 * Math.PI / 180;
const BEHIND_FACTOR = 3;
const BEHIND_TURN = 160;

export interface Target {
    activity: ActivityDef;
    stars: number;
    distance: number;
    /** The way there, relative to the car (rad, + = left) */
    turn: number;
}

/** `starsOf`: the stars the player has there already. */
export function nextTarget(
    activities: readonly ActivityDef[], starsOf: (activity: ActivityDef) => number, tracked: string | null,
    x: number, z: number, yaw: number
): Target | null {
    let best: Target | null = null, bestScore = Infinity;
    for (const activity of activities) {
        const own = activity.id === tracked, stars = starsOf(activity);
        if (stars === 3 && !own) continue;
        const start = nearestStart(activity, x, z);
        const distance = Math.hypot(start.x - x, start.z - z);
        if (distance > REACH && !own) continue;
        const angle = Math.atan2(start.x - x, start.z - z) - yaw;
        const turn = Math.atan2(Math.sin(angle), Math.cos(angle));
        const score = Math.abs(turn) > BEHIND ? distance * BEHIND_FACTOR + BEHIND_TURN : distance;
        if (score >= bestScore && !own) continue;
        best = { activity, stars, distance, turn };
        bestScore = score;
        if (own) break;
    }
    return best;
}
