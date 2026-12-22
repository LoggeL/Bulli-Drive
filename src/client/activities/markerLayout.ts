import { clearance } from '../../shared/activities/clearance.js';
import type { ActivityDef } from '../../shared/activities/schema.js';
import type { MapData } from '../../shared/map/mapData.js';

// Where the signs of the activities stand (activities/markers.ts draws
// them): a post on each side of the road at every place a driver can start,
// and at the gates of a time run while it is on. Pure, no three.js.

export interface Post {
    activity: ActivityDef;
    x: number;
    y: number;
    z: number;
    /** Along the road: the sign shows its face both ways */
    yaw: number;
    /** 'gate' only stands during its run; `gate` is its number there */
    role: 'start' | 'end' | 'gate';
    gate: number;
}

/** A line painted across the road where something starts or is measured. */
export interface Line { x: number; z: number; yaw: number; width: number; style: 'single' | 'double' | 'checker' }

// The post stands this far beside the lane it marks
const BESIDE = 0.7;
// Room for the post itself
const POST_ROOM = 0.45;
// The ground there is at most this much higher or lower than the road (m)
const STEP_MAX = 1.6;

// Where else the post may stand when something hides it: along the road (m)
const SHIFTS = [0, 3, -3, 6, -6, 9, -9, 12, -12] as const;
const INWARDS = [1, 0.88, 0.76, 0.64] as const;
// A driver reads it from this far off, in the middle of the road (m)
const READ_FROM = 60;
const SIGHT_STEP = 1;
// Things this close to the line of sight (m) are in front of the sign
const IN_FRONT = 0.7;
// and high enough to hide it: over a guard rail or a hedge one sees it (m)
const HIDES_FROM = 1.6;
// The nearer place wins unless another is better by this much
const WORTH_MOVING = 0.06;

/**
 * How much stands between a post and the drivers coming towards it. A trunk
 * right in front of the sign hides it all the way, a lamp far ahead of it only
 * for a moment: each counts by one over its distance.
 */
export function hidden(map: MapData, at: { x: number; z: number; yaw: number }, x: number, z: number, oneWay = false): number {
    let sum = 0;
    for (const way of oneWay ? [-1] : [-1, 1]) {
        const dx = at.x + Math.sin(at.yaw) * READ_FROM * way - x, dz = at.z + Math.cos(at.yaw) * READ_FROM * way - z;
        const length = Math.hypot(dx, dz);
        // The last stretch is the middle of the road
        for (let d = SIGHT_STEP; d < length * 0.75; d += SIGHT_STEP) {
            if (clearance(map.simWorld, x + dx / length * d, z + dz / length * d, IN_FRONT, HIDES_FROM) < IN_FRONT) sum += 1 / d;
        }
    }
    return sum;
}

/**
 * The two posts of a gate: beside the road, closer in where a wall, an edge or
 * water is in the way, a little up or down the road where a lamp or a tree
 * would hide the sign. One without any room is left out.
 */
function pair(map: MapData, posts: Post[], at: { x: number; z: number; yaw: number; width: number }, activity: ActivityDef, role: Post['role'], gate = 0): void {
    const ground = map.simWorld.groundHeight(at.x, at.z);
    const sin = Math.sin(at.yaw), cos = Math.cos(at.yaw);
    const oneWay = activity.kind === 'timeRun' || activity.kind === 'stuntJump' || (activity.kind !== 'speedTrap' && activity.oneWay === true);
    for (const side of [1, -1]) {
        let best: Post | null = null;
        let least = Infinity;
        for (const shift of SHIFTS) {
            for (const share of INWARDS) {
                const off = side * (at.width / 2 + BESIDE) * share;
                const x = at.x + cos * off + sin * shift, z = at.z - sin * off + cos * shift;
                const y = map.simWorld.groundHeight(x, z);
                if (Math.abs(y - ground) > STEP_MAX || y < map.hf.spec.waterLevel || clearance(map.simWorld, x, z, POST_ROOM + 0.01) < POST_ROOM) continue;
                const covered = hidden(map, at, x, z, oneWay);
                if (covered < least - WORTH_MOVING) {
                    least = covered;
                    best = { activity, x, y, z, yaw: at.yaw, role, gate };
                }
                // Further in only where there is no room further out
                break;
            }
            if (least < WORTH_MOVING) break;
        }
        if (best) posts.push(best);
    }
}

const heading = (a: readonly [number, number], b: readonly [number, number]) => Math.atan2(b[0] - a[0], b[1] - a[1]);

export function layoutMarkers(map: MapData): { posts: Post[]; lines: Line[] } {
    const posts: Post[] = [];
    const lines: Line[] = [];
    for (const activity of map.activities.activities) {
        switch (activity.kind) {
            case 'speedTrap':
                pair(map, posts, activity, activity, 'start');
                lines.push({ ...activity, style: 'double' });
                break;
            case 'speedZone':
            case 'driftZone': {
                const { path, width } = activity;
                const n = path.length;
                const first = { x: path[0][0], z: path[0][1], yaw: heading(path[0], path[1]), width };
                const last = { x: path[n - 1][0], z: path[n - 1][1], yaw: heading(path[n - 2], path[n - 1]), width };
                pair(map, posts, first, activity, 'start');
                pair(map, posts, last, activity, activity.oneWay ? 'end' : 'start');
                lines.push({ ...first, style: 'single' }, { ...last, style: 'single' });
                break;
            }
            case 'stuntJump': {
                const back = activity.length / 2;
                const at = { ...activity, x: activity.x - Math.sin(activity.yaw) * back, z: activity.z - Math.cos(activity.yaw) * back };
                pair(map, posts, at, activity, 'start');
                break;
            }
            case 'timeRun':
                activity.gates.forEach((gate, i) => pair(map, posts, gate, activity, i === 0 ? 'start' : 'gate', i));
                lines.push({ ...activity.gates[0], style: 'checker' });
                break;
        }
    }
    return { posts, lines };
}
