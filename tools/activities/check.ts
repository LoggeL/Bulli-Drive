// Checks the activities of a map against its ground and roads
// (docs/sim-v3-design.md, 4): every one lies on drivable ground, a road
// leads there, and along the roads there is always something close by. Run
// by tests/tools/activities.test.ts for every map and by
// scripts/activities-calibrate.ts.

import type { ActivityDef } from '../../src/shared/activities/schema.js';
import type { MapData } from '../../src/shared/map/mapData.js';
import { nearestRoad } from '../../src/shared/map/roadNetwork.js';
import { insideBoostPad, insideRamp } from '../../src/shared/world/colliders.js';
import { clearance } from '../../src/shared/activities/clearance.js';
import { RUN_DETOUR } from '../../src/shared/activities/rules.js';
import { groundProblem, wayToRoad } from './ground.js';
import { roadWay, type Way } from './routes.js';

// A gate or trap stands across a road: turned from it by at most this
const YAW_TOLERANCE = 25 * Math.PI / 180;
// The middle of a gate from the middle of its road
const GATE_OFFSET = 3;
// Gates stand on the way to a junction, not on it: nobody can say from
// there which road they mean, and the crossing traffic would hit the car
const JUNCTION_ROOM = 12;
// Room at a pickup: the sign's board is 3 m wide
export const SIGN_ROOM = 1.8;
export const PICKUP_ROOM = 1.4;
// Two results at once would only cover each other
const TRAP_SPACING = 60;
// The run-up of a jump that has to be free
const JUMP_RUN_UP = 15;

function describe(activity: ActivityDef): string {
    return `${activity.kind} ${activity.id}`;
}

function checkGate(map: MapData, x: number, z: number, yaw: number): string | null {
    const hit = nearestRoad(map.net, x, z, 12);
    if (!hit) return 'no road within 12 m';
    if (hit.distance > GATE_OFFSET) return `${hit.distance.toFixed(1)} m beside its road ${hit.edge.id}`;
    let turn = Math.abs(Math.atan2(Math.sin(yaw - Math.atan2(hit.tx, hit.tz)), Math.cos(yaw - Math.atan2(hit.tx, hit.tz))));
    if (turn > Math.PI / 2) turn = Math.PI - turn;
    if (turn > YAW_TOLERANCE) return `turned ${(turn * 180 / Math.PI).toFixed(0)} degrees from its road`;
    const junction = map.net.nodes.find(node => node.ends.length > 2 && Math.hypot(node.x - x, node.z - z) < JUNCTION_ROOM);
    if (junction) return `on the junction ${junction.id}`;
    return groundProblem(map, x, z);
}

/** Is the whole way free, and does it take every ramp and boost pad on it the right way (`bothWays`: none at all)? */
function checkPath(map: MapData, path: readonly (readonly [number, number])[], bothWays: boolean): string | null {
    for (let i = 1; i < path.length; i++) {
        const [ax, az] = path[i - 1], [bx, bz] = path[i];
        const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / 4));
        for (let k = 0; k <= steps; k++) {
            const x = ax + (bx - ax) * k / steps, z = az + (bz - az) * k / steps;
            const problem = groundProblem(map, x, z);
            if (problem) return `${problem} at (${x.toFixed(0)}, ${z.toFixed(0)})`;
            const against = (thing: { yaw: number }) => bothWays || (bx - ax) * Math.sin(thing.yaw) + (bz - az) * Math.cos(thing.yaw) < 0;
            const block = map.ramps.find(r => insideRamp(r, x, z) && against(r)) ?? map.boostPads.find(p => insideBoostPad(p, x, z) && against(p));
            if (block) return `${block.id} works against the way`;
        }
    }
    return null;
}

/** The farthest (m) the way leads away from the gate at its end, from where it was closest so far. */
function detour(way: Way, gate: { x: number; z: number }): number {
    let nearest = Infinity, away = 0;
    for (const [x, z] of way) {
        const distance = Math.hypot(x - gate.x, z - gate.z);
        nearest = Math.min(nearest, distance);
        away = Math.max(away, distance - nearest);
    }
    return away;
}

function checkActivity(map: MapData, activity: ActivityDef): string | null {
    switch (activity.kind) {
        case 'speedTrap': return checkGate(map, activity.x, activity.z, activity.yaw);
        case 'speedZone':
        case 'driftZone': {
            const [a, b] = activity.path, [c, d] = activity.path.slice(-2);
            return checkGate(map, a[0], a[1], Math.atan2(b[0] - a[0], b[1] - a[1]))
                ?? checkGate(map, d[0], d[1], Math.atan2(d[0] - c[0], d[1] - c[1]))
                ?? checkPath(map, activity.path, !activity.oneWay);
        }
        case 'timeRun': {
            for (let i = 0; i < activity.gates.length; i++) {
                const gate = activity.gates[i];
                const problem = checkGate(map, gate.x, gate.z, gate.yaw);
                if (problem) return `gate ${i + 1}: ${problem}`;
                if (i === 0) continue;
                const way = roadWay(map.net, activity.gates[i - 1], gate);
                if (!way) return `no road from gate ${i} to gate ${i + 1}`;
                const blocked = checkPath(map, way, false);
                if (blocked) return `on the way to gate ${i + 1}: ${blocked}`;
                const away = detour(way, gate);
                if (away > RUN_DETOUR) return `the road leads ${away.toFixed(0)} m away from gate ${i + 1}: it needs one more on the way`;
            }
            return null;
        }
        case 'stuntJump': {
            const sin = Math.sin(activity.yaw), cos = Math.cos(activity.yaw);
            if (activity.ramp !== undefined) {
                const ramp = map.ramps.find(r => r.id === activity.ramp);
                if (!ramp) return `there is no ramp ${activity.ramp}`;
                const lipX = ramp.x + Math.sin(ramp.yaw) * ramp.length / 2, lipZ = ramp.z + Math.cos(ramp.yaw) * ramp.length / 2;
                const dx = lipX - activity.x, dz = lipZ - activity.z;
                if (Math.abs(dx * sin + dz * cos) > activity.length / 2 || Math.abs(dx * cos - dz * sin) > activity.width / 2) return `the lip of ${ramp.id} lies outside the take-off box`;
                if (Math.cos(ramp.yaw - activity.yaw) < 0.9) return `turned from its ramp ${ramp.id}`;
            }
            for (let back = activity.length / 2; back <= activity.length / 2 + JUMP_RUN_UP; back += 2) {
                const problem = groundProblem(map, activity.x - sin * back, activity.z - cos * back);
                if (problem) return `run-up ${back.toFixed(0)} m before it: ${problem}`;
            }
            if (wayToRoad(map, activity.x - sin * (activity.length / 2 + 4), activity.z - cos * (activity.length / 2 + 4)) === null) return 'no way from a road';
            return null;
        }
    }
}

/** Every problem with the activities of the map, empty when all is well. */
export function checkActivities(map: MapData): string[] {
    const problems: string[] = [];
    const { activities, signs, collectibles } = map.activities;
    for (const activity of activities) {
        const problem = checkActivity(map, activity);
        if (problem) problems.push(`${describe(activity)}: ${problem}`);
    }
    const traps = activities.filter(a => a.kind === 'speedTrap');
    traps.forEach((a, i) => {
        for (const b of traps.slice(i + 1)) {
            if (Math.hypot(a.x - b.x, a.z - b.z) < TRAP_SPACING) problems.push(`speedTrap ${a.id}: closer than ${TRAP_SPACING} m to ${b.id}`);
        }
    });
    for (const [label, room, spots] of [['sign', SIGN_ROOM, signs], ['collectible', PICKUP_ROOM, collectibles]] as const) {
        for (const spot of spots) {
            const problem = groundProblem(map, spot.x, spot.z, room) ?? (wayToRoad(map, spot.x, spot.z) === null ? 'no way from a road' : null);
            if (problem) problems.push(`${label} ${spot.id}: ${problem}, ${clearance(map.simWorld, spot.x, spot.z).toFixed(1)} m of room at (${spot.x}, ${spot.z})`);
        }
    }
    return problems;
}

/** Where things to do begin: the places a driver is drawn to. */
export function activitySpots(map: MapData): { x: number; z: number }[] {
    const out: { x: number; z: number }[] = [];
    for (const activity of map.activities.activities) {
        switch (activity.kind) {
            case 'speedZone':
            case 'driftZone':
                for (const [x, z] of [activity.path[0], activity.path[activity.path.length - 1]]) out.push({ x, z });
                break;
            case 'timeRun':
                out.push(activity.gates[0]);
                break;
            default:
                out.push(activity);
        }
    }
    return [...out, ...map.activities.signs, ...map.activities.collectibles];
}

/** The road points (every 20 m) farther than `distance` m from anything to do. */
export function emptyRoads(map: MapData, distance: number): { x: number; z: number; road: string }[] {
    const spots = activitySpots(map);
    const out: { x: number; z: number; road: string }[] = [];
    for (const edge of map.net.edges) {
        for (let i = 0; i < edge.samples.length; i += 20) {
            const { x, z } = edge.samples[i];
            if (!spots.some(spot => Math.hypot(spot.x - x, spot.z - z) <= distance)) out.push({ x, z, road: edge.id });
        }
    }
    return out;
}
