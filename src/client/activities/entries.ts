import { groundProblem } from '../../shared/activities/ground.js';
import type { ActivityDef, StuntJumpDef } from '../../shared/activities/schema.js';
import { runUp, type Way } from '../../shared/activities/ways.js';
import type { MapData } from '../../shared/map/mapData.js';
import { nearestRoad, type RoadNetwork } from '../../shared/map/roadNetwork.js';

// The ways into the activities: where a driver has to come from, and with
// how much run-up, to arrive at the start in driving direction. A trap and
// a zone have one from either side, a ramp and a time run a single one.

/** The last metres before the start, by road where it has one. */
export interface Entry {
    activity: ActivityDef;
    /** From the far end to the start, a point every few metres */
    lead: Way;
    /** Metres from each point of the lead to the start */
    left: number[];
    length: number;
    /** Driving direction at the far end and at the start (rad) */
    yawIn: number;
    yaw: number;
    /** A jump needs the speed: coming in half way is not enough */
    needsRunUp: boolean;
    /** The nearest road at the far end, and which way the lead leaves along it (0: beside the road) */
    road: { edge: number; s: number; way: 1 | -1 | 0; distance: number } | null;
}

const TRAP_LEAD = 90;
const LINE_LEAD = 60;
// A jump's first star takes this run-up at least (m): fixed, and per metre
// of flight. Every car clears it from a slow roll without boost
// (tests/client/activities/entries.test.ts)
const JUMP_LEAD = 28;
const JUMP_LEAD_PER_M = 5;
const JUMP_LEAD_MAX = 130;
// Off the road the lead goes straight back as far as a car can stand
const STEP = 3;
const ROOM = 1.4;
const ROAD_NEAR = 90;
const ON_ROAD = 6;

export function jumpRunUp(jump: StuntJumpDef): number {
    return jump.length / 2 + Math.min(JUMP_LEAD_MAX, JUMP_LEAD + JUMP_LEAD_PER_M * jump.stars[0]);
}

function straightBack(map: MapData, x: number, z: number, yaw: number, length: number, from: number): Way {
    const sin = Math.sin(yaw), cos = Math.cos(yaw);
    const way: Way = [[x, z]];
    for (let back = STEP; back <= length; back += STEP) {
        const px = x - sin * back, pz = z - cos * back;
        // The ramp itself is no obstacle to the car on it
        if (back > from && groundProblem(map, px, pz, ROOM)) break;
        way.unshift([px, pz]);
    }
    // A way in has a direction, even with something right behind the start
    if (way.length === 1) way.unshift([x - sin * STEP, z - cos * STEP]);
    return way;
}

function byRoad(map: MapData, x: number, z: number, yaw: number, length: number): Way {
    const way = runUp(map.net, { x, z, yaw }, length, 0);
    return way && way.length > 2 ? way : straightBack(map, x, z, yaw, length, 0);
}

function joinedRoad(net: RoadNetwork, lead: Way, yawIn: number): Entry['road'] {
    const hit = nearestRoad(net, lead[0][0], lead[0][1], ROAD_NEAR);
    if (!hit) return null;
    const along = hit.tx * Math.sin(yawIn) + hit.tz * Math.cos(yawIn);
    const way = hit.distance > ON_ROAD || Math.abs(along) < 0.7 ? 0 : along > 0 ? 1 : -1;
    return { edge: hit.edge.index, s: hit.s, way, distance: hit.distance };
}

function entry(map: MapData, activity: ActivityDef, lead: Way, needsRunUp = false): Entry {
    const left = new Array<number>(lead.length).fill(0);
    for (let i = lead.length - 2; i >= 0; i--) left[i] = left[i + 1] + Math.hypot(lead[i + 1][0] - lead[i][0], lead[i + 1][1] - lead[i][1]);
    const heading = (i: number) => Math.atan2(lead[i + 1][0] - lead[i][0], lead[i + 1][1] - lead[i][1]);
    const yawIn = heading(0);
    return { activity, lead, left, length: left[0], yawIn, yaw: heading(lead.length - 2), needsRunUp, road: joinedRoad(map.net, lead, yawIn) };
}

function entriesOf(map: MapData, activity: ActivityDef): Entry[] {
    switch (activity.kind) {
        case 'speedTrap':
            return [activity.yaw, activity.yaw + Math.PI].map(yaw => entry(map, activity, byRoad(map, activity.x, activity.z, yaw, TRAP_LEAD)));
        case 'speedZone':
        case 'driftZone': {
            const ways = activity.oneWay ? [activity.path] : [activity.path, [...activity.path].reverse()];
            return ways.map(([[x, z], [nx, nz]]) => entry(map, activity, byRoad(map, x, z, Math.atan2(nx - x, nz - z), LINE_LEAD)));
        }
        case 'timeRun': {
            const { x, z, yaw } = activity.gates[0];
            return [entry(map, activity, byRoad(map, x, z, yaw, LINE_LEAD))];
        }
        case 'stuntJump': {
            const { x, z, yaw } = activity, length = jumpRunUp(activity);
            return [entry(map, activity, activity.ramp === undefined
                ? byRoad(map, x, z, yaw, length) : straightBack(map, x, z, yaw, length, activity.length / 2), true)];
        }
    }
}

/** Every way into every activity of the map. */
export function compileEntries(map: MapData): Entry[] {
    return map.activities.activities.flatMap(activity => entriesOf(map, activity));
}
