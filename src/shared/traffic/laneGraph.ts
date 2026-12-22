// The lanes traffic drives on, made from a map's road network
// (docs/sim-v3-design.md, 5): one polyline per lane and direction (right-hand
// traffic), smooth curves through the junctions, and what a driver needs to
// know at the end of a lane: where it goes on, who has the right of way and
// which other ways cross. Built from the network alone, so it follows every
// change of the road data. With the sim world of the map it also leaves out
// the lanes a car cannot drive (a ramp or an obstacle on them, water; boost
// pads do nothing for traffic, driver.ts). Every lane that is left either goes on somewhere or has a defined
// end (end); the drivers only use lanes one can stay on for ever (through).
//
// Conventions: direction (tx, tz), its left is (tz, -tx), right (-tz, tx).

import { junctionRadius, roadSurfaceIdAt, type RoadEdgeData, type RoadNetwork, type RoadNodeData } from '../map/roadNetwork.js';
import type { RoadProfile } from '../map/roadSchema.js';
import { pointAt } from '../map/spline.js';
import { SURFACE } from '../map/types.js';
import { CAR_CLASS_IDS, createVehicleParams, hullReach } from '../sim/vehicleClasses.js';
import type { Collider, SimWorld } from '../world/colliders.js';
import { CREST_ACCEL, DECEL, lateralLimit, roadRank, roadSpeed } from './rules.js';

export type LaneKind = 'road' | 'junction' | 'turnaround';
// What a lane's end asks for: nothing (free), giving way, stopping first, a
// traffic light
export type LaneControl = 'free' | 'yield' | 'stop' | 'signal';

export interface Lane {
    index: number;
    kind: LaneKind;
    // Road lanes: the edge, the way along it and the place from the centre
    // line (0 = next to it); -1 on the curves
    edge: number;
    forward: boolean;
    place: number;
    // The node at the end of a road lane, or the one a curve leads through
    node: number;
    // Evenly spaced points about STEP metres apart: position, unit direction,
    // station, and the speed (m/s) a careful driver has there
    count: number;
    x: Float64Array;
    z: Float64Array;
    tx: Float64Array;
    tz: Float64Array;
    s: Float64Array;
    speed: Float64Array;
    // Curvature (1/m, without a sign)
    bend: Float64Array;
    length: number;
    // Change of direction along a curve (rad, + = left)
    turn: number;
    // Room either side of the lane on the road (m), to drive round something
    roomLeft: number;
    roomRight: number;
    // How much the road counts (rules.ts roadRank)
    rank: number;
    next: number[];
    // Where the front of a car stops at the end of a road lane (station)
    stopAt: number;
    control: LaneControl;
    // The street's axis at a traffic light: 0 along z, 1 along x
    axis: 0 | 1;
    // Curves whose way crosses or joins this one
    conflicts: number[];
    // A car can drive on for ever from here
    through: boolean;
    // No way on: the lane ends here
    end: boolean;
}

export interface ClosedLane { edge: number; forward: boolean; kind: LaneKind; node: number; why: string; x: number; z: number }

export interface LaneGraph {
    mapId: string;
    lanes: Lane[];
    // Lanes left out because a car cannot drive them (for reports)
    closed: ClosedLane[];
    grid: LaneGrid;
}

// Roads traffic keeps off: a storm drain, a runway, a quarry (RoadEdge.tags)
export const NO_TRAFFIC_TAG = 'noTraffic';
// Spacing of the lane points (m)
export const STEP = 2;
// Two-way roads narrower than this have no room for two cars side by side
export const MIN_TWO_WAY_WIDTH = 5.6;
// Parking along the curb (the marks of client/world/roads.ts)
const PARKING_WIDTH = { none: 0, parallel: 2.2, angled: 2.6 } as const;
// Smallest radius wanted for a curve through a junction, how far the lanes
// give way for it, and the length of a lane shift at a joint
const TURN_RADIUS = 7.5;
const TURN_EXTRA_TRIM = 8;
// Tighter curves only where there is no other way on
const MIN_TURN_RADIUS = 5.8;
const JOINT_SHIFT = 8;
// Straight on up to this change of direction, no way back beyond this
const STRAIGHT_ANGLE = 35 * Math.PI / 180;
const BACK_ANGLE = 150 * Math.PI / 180;
// Two ways cross when they come closer than this (m)
const CONFLICT_DISTANCE = 2.6;
// Stop lines (client/world/roads.ts): behind a crosswalk, or alone
const STOP_BEHIND_CROSSWALK = 5.4;
const STOP_LINE = 1.8;
// Turning round at a dead end: radii of the loop, tries further into the lot
const LOOP_RADII = [9, 8, 7];
const LOOP_STARTS = [0, 4, 8, 12, 16, 20];
// Room between the hull of the widest car on a lane and an obstacle (m; more
// where it turns: a driver is not on the line there) and how high an
// obstacle must stand to count
export const HULL_ROOM: Record<LaneKind, number> = { road: 0.2, junction: 0.7, turnaround: 0.6 };
const OBSTACLE_TOP = 0.25;
const OBSTACLE_BASE = 2.5;
const MAX_GRADE = 0.3;
const MIN_SPEED = 2;

/** Distance of each lane's middle right of the centre line (m), innermost first. */
export function laneOffsets(p: RoadProfile, forward: boolean, oneWay = false): number[] {
    const count = forward ? p.lanes[0] : oneWay ? 0 : p.lanes[1];
    const other = forward ? (oneWay ? 0 : p.lanes[1]) : p.lanes[0];
    if (count === 0) return [];
    if (other > 0 && p.width < MIN_TWO_WAY_WIDTH) return [];
    const half = p.width / 2 - PARKING_WIDTH[p.markings.parking ?? 'none'];
    const out: number[] = [];
    if (other > 0) for (let i = 0; i < count; i++) out.push((i + 0.5) * half / count);
    else for (let i = 0; i < count; i++) out.push(-half + (i + 0.5) * 2 * half / count);
    return out;
}

// ---- Geometry ----

interface Pose { x: number; z: number; tx: number; tz: number }

function angleBetween(a: Pose, b: Pose): number {
    // + = to the left; the left normal of a is (a.tz, -a.tx)
    return Math.atan2(b.tx * a.tz - b.tz * a.tx, a.tx * b.tx + a.tz * b.tz);
}

// A smooth curve from a to b (cubic Bézier with the handles of a circular
// arc of the same turn), as points STEP apart
function curvePoints(a: Pose, b: Pose): { x: number; z: number }[] {
    const chord = Math.hypot(b.x - a.x, b.z - a.z);
    const turn = Math.min(Math.PI * 0.9, Math.abs(angleBetween(a, b)));
    const h = turn < 0.05 ? chord / 3 : 4 / 3 * Math.tan(turn / 4) * chord / (2 * Math.sin(turn / 2));
    // Finer than the lane's points, which evenly() then spaces
    const n = Math.max(8, Math.ceil(chord * (1 + turn * turn / 24) * 4 / STEP));
    const out: { x: number; z: number }[] = [];
    for (let k = 0; k <= n; k++) {
        const t = k / n, u = 1 - t;
        const w0 = u * u * u, w1 = 3 * u * u * t, w2 = 3 * u * t * t, w3 = t * t * t;
        out.push({
            x: w0 * a.x + w1 * (a.x + a.tx * h) + w2 * (b.x - b.tx * h) + w3 * b.x,
            z: w0 * a.z + w1 * (a.z + a.tz * h) + w2 * (b.z - b.tz * h) + w3 * b.z
        });
    }
    return out;
}

// Curvature of the circle through three points (+ = left)
function curvatureOf(ax: number, az: number, bx: number, bz: number, cx: number, cz: number): number {
    const abx = bx - ax, abz = bz - az, bcx = cx - bx, bcz = cz - bz, acx = cx - ax, acz = cz - az;
    const product = Math.hypot(abx, abz) * Math.hypot(bcx, bcz) * Math.hypot(acx, acz);
    return product < 1e-9 ? 0 : 2 * (bcx * abz - bcz * abx) / product;
}

// The smallest radius along a lane (over 8 m of it)
function tightest(lane: Lane): number {
    let max = 0;
    for (let k = 2; k + 2 < lane.count; k++) {
        max = Math.max(max, Math.abs(curvatureOf(lane.x[k - 2], lane.z[k - 2], lane.x[k], lane.z[k], lane.x[k + 2], lane.z[k + 2])));
    }
    return 1 / max;
}

// Turning round to the left within a loop: a short arc to the right, the
// long one to the left, a short one to the right again (d = distance of the
// way back to the left of the way there)
function loopPoints(a: Pose, d: number, r: number): { x: number; z: number }[] {
    const phi = Math.acos(Math.max(-1, Math.min(1, (r + d / 2) / (2 * r))));
    const out = [{ x: a.x, z: a.z }];
    let x = a.x, z = a.z, yaw = Math.atan2(a.tx, a.tz);
    const arc = (angle: number) => {
        const n = Math.max(2, Math.ceil(Math.abs(angle) * r / (STEP / 4)));
        const step = angle / n, chord = 2 * r * Math.sin(Math.abs(step) / 2);
        for (let k = 0; k < n; k++) {
            yaw += step / 2;
            x += Math.sin(yaw) * chord;
            z += Math.cos(yaw) * chord;
            yaw += step / 2;
            out.push({ x, z });
        }
    };
    arc(-phi);
    arc(Math.PI + 2 * phi);
    arc(-phi);
    return out;
}

// The same line with evenly spaced points (about STEP apart), so a driver
// finds the point at a distance without searching
function evenly(points: readonly { x: number; z: number }[]): { x: number; z: number }[] {
    const at = [0];
    for (let k = 1; k < points.length; k++) at.push(at[k - 1] + Math.hypot(points[k].x - points[k - 1].x, points[k].z - points[k - 1].z));
    const total = at[at.length - 1], n = Math.max(2, Math.round(total / STEP));
    const out: { x: number; z: number }[] = [];
    let i = 0;
    for (let k = 0; k <= n; k++) {
        const s = total * k / n;
        while (i < points.length - 2 && at[i + 1] < s) i++;
        const t = at[i + 1] > at[i] ? (s - at[i]) / (at[i + 1] - at[i]) : 0;
        out.push({ x: points[i].x + (points[i + 1].x - points[i].x) * t, z: points[i].z + (points[i + 1].z - points[i].z) * t });
    }
    return out;
}

function makeLane(line: readonly { x: number; z: number }[], start: Pose | null, end: Pose | null): Lane {
    const points = evenly(line);
    const n = points.length;
    const lane: Lane = {
        index: -1, kind: 'road', edge: -1, forward: true, place: 0, node: -1, count: n,
        x: new Float64Array(n), z: new Float64Array(n), tx: new Float64Array(n), tz: new Float64Array(n),
        s: new Float64Array(n), speed: new Float64Array(n), bend: new Float64Array(n), length: 0, turn: 0, roomLeft: 0, roomRight: 0,
        rank: 0, next: [], stopAt: 0, control: 'free', axis: 0, conflicts: [], through: false, end: false
    };
    for (let k = 0; k < n; k++) {
        lane.x[k] = points[k].x;
        lane.z[k] = points[k].z;
        if (k > 0) lane.s[k] = lane.s[k - 1] + Math.hypot(points[k].x - points[k - 1].x, points[k].z - points[k - 1].z);
        const a = points[Math.max(0, k - 1)], b = points[Math.min(n - 1, k + 1)];
        const len = Math.hypot(b.x - a.x, b.z - a.z) || 1;
        lane.tx[k] = (b.x - a.x) / len;
        lane.tz[k] = (b.z - a.z) / len;
    }
    if (start) { lane.tx[0] = start.tx; lane.tz[0] = start.tz; }
    if (end) { lane.tx[n - 1] = end.tx; lane.tz[n - 1] = end.tz; }
    lane.length = lane.stopAt = lane.s[n - 1];
    return lane;
}

const startPose = (l: Lane): Pose => ({ x: l.x[0], z: l.z[0], tx: l.tx[0], tz: l.tz[0] });
const endPose = (l: Lane): Pose => ({ x: l.x[l.count - 1], z: l.z[l.count - 1], tx: l.tx[l.count - 1], tz: l.tz[l.count - 1] });

// ---- Obstacles ----

/** Distance from a point to a collider in the plane (0 inside). */
export function colliderDistance(c: Collider, x: number, z: number): number {
    switch (c.kind) {
        case 'circle': return Math.max(0, Math.hypot(x - c.x, z - c.z) - c.r);
        case 'box': return Math.hypot(Math.max(0, Math.abs(x - c.x) - c.hw), Math.max(0, Math.abs(z - c.z) - c.hd));
        case 'segment': {
            const ex = c.bx - c.ax, ez = c.bz - c.az;
            const len2 = ex * ex + ez * ez;
            const t = len2 > 0 ? Math.max(0, Math.min(1, ((x - c.ax) * ex + (z - c.az) * ez) / len2)) : 0;
            return Math.max(0, Math.hypot(x - c.ax - ex * t, z - c.az - ez * t) - c.r);
        }
        case 'obox': {
            const dx = x - c.x, dz = z - c.z;
            const along = dx * c.ux + dz * c.uz, across = dx * c.uz - dz * c.ux;
            return Math.hypot(Math.max(0, Math.abs(across) - c.hw), Math.max(0, Math.abs(along) - c.hd));
        }
    }
}

/**
 * The hull that every car of the traffic fits into: two circles like in the
 * sim (collision.ts), this far before and behind the middle of the car.
 */
export const WIDEST_HULL = (() => {
    const all = CAR_CLASS_IDS.map(id => createVehicleParams(id));
    const radius = Math.max(...all.map(p => p.colliderRadius));
    return { radius, offset: Math.max(...all.map(hullReach)) - radius };
})();

// Why a car cannot stand with its middle at a point of a lane, null when it can
function blockedAt(world: SimWorld, lane: Lane, k: number): string | null {
    const x = lane.x[k], z = lane.z[k];
    if (world.rampAt(x, z) >= 0) return 'ramp';
    const ground = world.groundHeight(x, z);
    if (ground < world.waterLevel - 0.1) return 'water';
    const clearance = WIDEST_HULL.radius + HULL_ROOM[lane.kind], reach = WIDEST_HULL.offset + clearance;
    const count = world.grid.query(x - reach, z - reach, x + reach, z + reach, world.queryBuffer);
    for (let i = 0; i < count; i++) {
        const c = world.colliders[world.queryBuffer[i]];
        if (c.base + c.top < ground + OBSTACLE_TOP || c.base > ground + OBSTACLE_BASE) continue;
        // From the rear circle to the front one, so that nothing slips
        // through between two points of the lane
        for (let end = -1; end <= 1; end += 0.5) {
            const along = end * WIDEST_HULL.offset;
            if (colliderDistance(c, x + lane.tx[k] * along, z + lane.tz[k] * along) < clearance) return `obstacle (${c.kind})`;
        }
    }
    return null;
}

function whyClosed(world: SimWorld, lane: Lane): { why: string; at: number } | null {
    let last = NaN;
    for (let k = 0; k < lane.count; k++) {
        const why = blockedAt(world, lane, k);
        if (why) return { why, at: k };
        const y = world.groundHeight(lane.x[k], lane.z[k]);
        const ds = k > 0 ? lane.s[k] - lane.s[k - 1] : 0;
        if (ds > 0.5 && Math.abs(y - last) > MAX_GRADE * ds) return { why: 'too steep', at: k };
        last = y;
    }
    return null;
}

// ---- Speeds ----

// The speed at every point: the road's, slower in bends and over crests,
// braked for within the lane
function setSpeeds(lane: Lane, free: number, surface: number, world: SimWorld | null): void {
    const n = lane.count;
    const lateral = lateralLimit(surface);
    for (let k = 0; k < n; k++) {
        let v = free;
        const a = Math.max(0, k - 2), b = Math.min(n - 1, k + 2), m = (a + b) >> 1;
        if (b - a >= 2) {
            const kappa = Math.abs(curvatureOf(lane.x[a], lane.z[a], lane.x[m], lane.z[m], lane.x[b], lane.z[b]));
            if (kappa > 1e-6) v = Math.min(v, Math.sqrt(lateral / kappa));
            lane.bend[k] = kappa;
            if (world && b - a === 4) {
                const h = lane.s[b] - lane.s[a];
                const bend = (2 * world.groundHeight(lane.x[m], lane.z[m]) - world.groundHeight(lane.x[a], lane.z[a])
                    - world.groundHeight(lane.x[b], lane.z[b])) / (h * h / 4);
                if (Math.abs(bend) > 1e-6) v = Math.min(v, Math.sqrt(CREST_ACCEL / Math.abs(bend)));
            }
        }
        lane.speed[k] = Math.max(MIN_SPEED, v);
    }
    for (let k = n - 2; k >= 0; k--) {
        lane.speed[k] = Math.min(lane.speed[k], Math.sqrt(lane.speed[k + 1] ** 2 + 2 * DECEL * (lane.s[k + 1] - lane.s[k])));
    }
}

// ---- Building ----

interface EdgeEndLanes {
    edge: RoadEdgeData;
    atStart: boolean;
    // Lanes arriving at the node and leaving it, innermost first
    arriving: Lane[];
    leaving: Lane[];
}

function edgeLanes(net: RoadNetwork, edge: RoadEdgeData, trimStart: number, trimEnd: number): { forward: Lane[]; backward: Lane[] } {
    const from = trimStart, to = edge.length - trimEnd;
    const n = Math.max(2, Math.ceil((to - from) / STEP) + 1);
    const samples = Array.from({ length: n }, (_, k) => pointAt(edge.samples, from + (to - from) * k / (n - 1)));
    const build = (forward: boolean): Lane[] => {
        const offsets = edge.def.tags?.includes(NO_TRAFFIC_TAG) ? [] : laneOffsets(edge.profile, forward, edge.def.oneWay);
        const sign = forward ? 1 : -1;
        const list = forward ? samples : [...samples].reverse();
        const half = edge.halfWidth;
        return offsets.map((offset, place) => {
            const points = list.map(p => ({ x: p.x - sign * p.tz * offset, z: p.z + sign * p.tx * offset }));
            const a = list[0], b = list[n - 1];
            const lane = makeLane(points, { x: 0, z: 0, tx: sign * a.tx, tz: sign * a.tz }, { x: 0, z: 0, tx: sign * b.tx, tz: sign * b.tz });
            lane.edge = edge.index;
            lane.forward = forward;
            lane.place = place;
            lane.node = forward ? edge.to : edge.from;
            lane.rank = roadRank(edge.profile);
            lane.roomLeft = half + offset;
            lane.roomRight = half - offset;
            return lane;
        });
    };
    return { forward: build(true), backward: build(false) };
}

// How far the lanes of each edge end stop before the node: outside the
// junction, far enough out for its turns, and never past the edge's middle
function edgeTrims(net: RoadNetwork): { start: Float64Array; end: Float64Array } {
    const start = new Float64Array(net.edges.length), end = new Float64Array(net.edges.length);
    const set = (e: { edge: number; atStart: boolean }, value: number) => { (e.atStart ? start : end)[e.edge] = value; };
    for (const node of net.nodes) {
        if (node.ends.length < 2) continue;
        if (node.def.kind === 'joint') {
            const smooth = jointIsSmooth(net, node);
            for (const e of node.ends) set(e, smooth ? 0 : JOINT_SHIFT);
            continue;
        }
        const base = Math.max(3, junctionRadius(net, node));
        const outs = node.ends.map(e => {
            const samples = net.edges[e.edge].samples;
            const p = e.atStart ? samples[0] : samples[samples.length - 1];
            return { e, tx: e.atStart ? p.tx : -p.tx, tz: e.atStart ? p.tz : -p.tz };
        });
        // The tangent a right turn of TURN_RADIUS needs, on the road it comes
        // from and on the one it goes to, seen from the corner where the two
        // outer lanes meet
        const need = outs.map(() => base);
        outs.forEach((a, i) => outs.forEach((b, j) => {
            if (a === b) return;
            const turn = angleBetween({ x: 0, z: 0, tx: -a.tx, tz: -a.tz }, { x: 0, z: 0, tx: b.tx, tz: b.tz });
            if (turn > -STRAIGHT_ANGLE || turn < -BACK_ANGLE) return;
            const outer = (e: { edge: number; atStart: boolean }, arriving: boolean) => {
                const edge = net.edges[e.edge];
                const offsets = laneOffsets(edge.profile, arriving !== e.atStart, edge.def.oneWay);
                return offsets.length ? offsets[offsets.length - 1] : 0;
            };
            const tangent = Math.tan(-turn / 2) * (TURN_RADIUS + Math.max(outer(a.e, true), outer(b.e, false)));
            need[i] = Math.max(need[i], tangent);
            need[j] = Math.max(need[j], tangent);
        }));
        outs.forEach((a, i) => set(a.e, Math.min(need[i], base + TURN_EXTRA_TRIM)));
    }
    for (const edge of net.edges) {
        const sum = start[edge.index] + end[edge.index], room = Math.max(0, edge.length - 2 * STEP);
        if (sum > room) {
            start[edge.index] *= room / sum;
            end[edge.index] *= room / sum;
        }
    }
    return { start, end };
}

// Through a joint between two edges with the same lanes and no kink the
// lanes run on without a curve of their own
function jointIsSmooth(net: RoadNetwork, node: RoadNodeData): boolean {
    const [a, b] = node.ends;
    if (!a || !b) return true;
    const ea = net.edges[a.edge], eb = net.edges[b.edge];
    const same = (u: number[], v: number[]) => u.length === v.length && u.every((o, i) => Math.abs(o - v[i]) < 0.05);
    const lanes = (e: { edge: number; atStart: boolean }, arriving: boolean) => {
        const edge = net.edges[e.edge];
        return laneOffsets(edge.profile, arriving !== e.atStart, edge.def.oneWay);
    };
    if (!same(lanes(a, true), lanes(b, false)) || !same(lanes(b, true), lanes(a, false))) return false;
    const pa = a.atStart ? ea.samples[0] : ea.samples[ea.samples.length - 1];
    const pb = b.atStart ? eb.samples[0] : eb.samples[eb.samples.length - 1];
    const dot = (pa.tx * pb.tx + pa.tz * pb.tz) * (a.atStart === b.atStart ? -1 : 1);
    return dot > 0.9995;
}

/** The lane graph of a map. world: also leaves out what a car cannot drive. */
export function buildLaneGraph(net: RoadNetwork, world: SimWorld | null = null): LaneGraph {
    const trims = edgeTrims(net);
    const closed: ClosedLane[] = [];
    const lanes: Lane[] = [];
    const keep = (lane: Lane): boolean => {
        const why = world ? whyClosed(world, lane) : null;
        if (why) closed.push({ edge: lane.edge, forward: lane.forward, kind: lane.kind, node: lane.node, why: why.why, x: lane.x[why.at], z: lane.z[why.at] });
        return !why;
    };
    const add = (lane: Lane): Lane => {
        lane.index = lanes.length;
        lanes.push(lane);
        return lane;
    };

    const byEdge = net.edges.map(edge => {
        const both = edgeLanes(net, edge, trims.start[edge.index], trims.end[edge.index]);
        const free = roadSpeed(edge.profile), surface = SURFACE[edge.profile.surface];
        const usable = (list: Lane[]) => list.filter(lane => {
            if (!keep(lane)) return false;
            setSpeeds(lane, free, surface, world);
            add(lane);
            return true;
        });
        return { forward: usable(both.forward), backward: usable(both.backward) };
    });

    // Curves left out because they are tight, for where nothing else goes on
    const refused: { a: Lane; b: Lane; retry(): void }[] = [];
    for (const node of net.nodes) {
        const ends: EdgeEndLanes[] = node.ends.map(e => ({
            edge: net.edges[e.edge], atStart: e.atStart,
            arriving: e.atStart ? byEdge[e.edge].backward : byEdge[e.edge].forward,
            leaving: e.atStart ? byEdge[e.edge].forward : byEdge[e.edge].backward
        }));
        setControls(net, node, ends);
        const curves: Lane[] = [];
        // A curve from one lane into another; false when it cannot be driven
        const connect = (a: Lane, b: Lane, tight = false): boolean => {
            if (a.next.some(i => i === b.index || lanes[i].next[0] === b.index)) return true;
            const pa = endPose(a), pb = startPose(b);
            if (Math.hypot(pa.x - pb.x, pa.z - pb.z) < 0.3) {
                a.next.push(b.index);
                return true;
            }
            const curve = makeLane(curvePoints(pa, pb), pa, pb);
            curve.kind = 'junction';
            curve.node = node.index;
            curve.turn = angleBetween(pa, pb);
            curve.rank = Math.min(a.rank, b.rank);
            if (!tight && tightest(curve) < MIN_TURN_RADIUS) {
                refused.push({ a, b, retry: () => { if (connect(a, b, true)) findConflicts(curves); } });
                return false;
            }
            if (!keep(curve)) return false;
            const ea = net.edges[a.edge], eb = net.edges[b.edge];
            const slower = roadSpeed(ea.profile) < roadSpeed(eb.profile) ? ea : eb;
            setSpeeds(curve, roadSpeed(slower.profile), SURFACE[slower.profile.surface], world);
            add(curve);
            curve.next.push(b.index);
            a.next.push(curve.index);
            curves.push(curve);
            return true;
        };
        for (const from of ends) connectEnd(from, ends, connect);
        // Nowhere to go on: round and back
        for (const from of ends) {
            const last = from.arriving[from.arriving.length - 1], back = from.leaving[0];
            if (!back || !last || from.arriving.some(a => a.next.length > 0)) continue;
            const loop = world ? turnaround(net, world, last, back, node.index) : null;
            if (!loop) continue;
            setSpeeds(loop, 5, SURFACE.concrete, world);
            add(loop);
            loop.rank = last.rank;
            loop.next.push(back.index);
            for (const lane of from.arriving) if (lane === last) lane.next.push(loop.index);
        }
        findConflicts(curves);
    }
    // Braking for a slower lane that follows is up to the driver; what can
    // be driven for ever is known now
    markThrough(lanes);
    const reached = new Set(lanes.flatMap(lane => lane.next));
    const needed = refused.filter(({ a, b }) => !a.through || !reached.has(b.index));
    if (needed.length > 0) {
        for (const turn of needed) turn.retry();
        markThrough(lanes);
    }
    return { mapId: net.mapId, lanes, closed, grid: new LaneGrid(lanes) };
}

// The ways on from one edge end: straight on from every lane, right turns
// from the outermost, left turns from the innermost, and a lane without any
// takes the ways of its neighbours
function connectEnd(from: EdgeEndLanes, ends: readonly EdgeEndLanes[], connect: (a: Lane, b: Lane) => boolean): void {
    const n = from.arriving.length;
    if (n === 0) return;
    const ways = ends.filter(to => to !== from && to.leaving.length > 0)
        .map(to => ({ to, turn: angleBetween(endPose(from.arriving[0]), startPose(to.leaving[0])) }))
        .filter(way => Math.abs(way.turn) < BACK_ANGLE);
    for (const { to, turn } of ways) {
        const m = to.leaving.length;
        if (Math.abs(turn) < STRAIGHT_ANGLE) {
            for (let i = 0; i < Math.max(n, m); i++) {
                // Counted from the outside; a missing lane merges or splits
                connect(from.arriving[n - 1 - Math.min(i, n - 1)], to.leaving[m - 1 - Math.min(i, m - 1)]);
            }
        } else if (turn < 0) connect(from.arriving[n - 1], to.leaving[m - 1]);
        else connect(from.arriving[0], to.leaving[0]);
    }
    from.arriving.forEach((lane, i) => {
        if (lane.next.length > 0) return;
        for (const { to } of ways) connect(lane, to.leaving[Math.min(i, to.leaving.length - 1)]);
    });
}

function turnaround(net: RoadNetwork, world: SimWorld, arriving: Lane, leaving: Lane, node: number): Lane | null {
    const a = endPose(arriving), b = startPose(leaving);
    // Distance of the way back, to the left of the way there
    const d = (b.x - a.x) * a.tz - (b.z - a.z) * a.tx;
    for (const radius of LOOP_RADII) for (const start of LOOP_STARTS) {
        const from: Pose = { x: a.x + a.tx * start, z: a.z + a.tz * start, tx: a.tx, tz: a.tz };
        const points = loopPoints(from, d, radius);
        if (start > 0) {
            const straight = Array.from({ length: start / STEP }, (_, k) => ({ x: a.x + a.tx * k * STEP, z: a.z + a.tz * k * STEP }));
            points.unshift(...straight);
            for (let k = start / STEP - 1; k >= 0; k--) points.push({ x: b.x - b.tx * k * STEP, z: b.z - b.tz * k * STEP });
        }
        points[points.length - 1] = { x: b.x, z: b.z };
        const lane = makeLane(points, a, b);
        lane.kind = 'turnaround';
        lane.node = node;
        lane.turn = Math.PI;
        const paved = points.every(p => roadSurfaceIdAt(net, p.x, p.z) >= 0);
        if (paved && !whyClosed(world, lane)) return lane;
    }
    return null;
}

// Who gives way to whom at a node, and where a car stops for it
function setControls(net: RoadNetwork, node: RoadNodeData, ends: readonly EdgeEndLanes[]): void {
    if (node.def.kind !== 'junction' || ends.length < 3) return;
    const control = node.def.junction?.control ?? 'yield';
    const ranks = ends.map(end => roadRank(end.edge.profile));
    const top = Math.max(...ranks);
    let major = ranks.map(rank => rank >= top);
    if (major.filter(Boolean).length < 2 || (major.every(Boolean) && ends.length === 3)) {
        // One best road, or all alike at a T: the straightest pair of roads
        // has the right of way
        let best = Infinity, pair: [number, number] = [0, 0];
        ends.forEach((a, i) => ends.forEach((b, j) => {
            if (j <= i || !a.arriving[0] || !b.leaving[0]) return;
            const turn = Math.abs(angleBetween(endPose(a.arriving[0]), startPose(b.leaving[0]))) - (ranks[i] + ranks[j]) / 1000;
            if (turn < best) { best = turn; pair = [i, j]; }
        }));
        major = ends.map((_, i) => pair.includes(i));
    }
    const allAlike = major.every(Boolean);
    const back = node.def.junction?.crosswalks ? STOP_BEHIND_CROSSWALK : control === 'stop' || control === 'signal' ? STOP_LINE : 0.5;
    const radius = junctionRadius(net, node);
    ends.forEach((end, i) => {
        for (const lane of end.arriving) {
            if (control === 'signal') lane.control = 'signal';
            else if (control === 'stop') lane.control = allAlike || !major[i] ? 'stop' : 'free';
            else if (control === 'yield') lane.control = major[i] ? 'free' : 'yield';
            // The line is `back` behind the junction's edge; the lane may end
            // earlier for the sake of a turn
            const last = endPose(lane);
            const past = Math.hypot(last.x - node.x, last.z - node.z) - radius;
            lane.stopAt = Math.max(0, lane.length - Math.max(0, back - Math.max(0, past)));
            lane.axis = Math.abs(last.tx) > Math.abs(last.tz) ? 1 : 0;
        }
    });
}

function findConflicts(curves: readonly Lane[]): void {
    const reach2 = CONFLICT_DISTANCE * CONFLICT_DISTANCE;
    for (let i = 0; i < curves.length; i++) {
        for (let j = i + 1; j < curves.length; j++) {
            const a = curves[i], b = curves[j];
            // From the same lane the cars drive behind each other
            if (Math.hypot(a.x[0] - b.x[0], a.z[0] - b.z[0]) < 0.5) continue;
            let crossing = false;
            for (let k = 0; k < a.count && !crossing; k++) {
                for (let m = 0; m < b.count; m++) {
                    const dx = a.x[k] - b.x[m], dz = a.z[k] - b.z[m];
                    if (dx * dx + dz * dz < reach2) { crossing = true; break; }
                }
            }
            if (crossing && !a.conflicts.includes(b.index)) {
                a.conflicts.push(b.index);
                b.conflicts.push(a.index);
            }
        }
    }
}

// Lanes one can drive on from for ever: take away the ones without a way
// on until none is left to take
function markThrough(lanes: Lane[]): void {
    for (const lane of lanes) {
        lane.through = true;
        lane.end = lane.next.length === 0;
    }
    for (let changed = true; changed;) {
        changed = false;
        for (const lane of lanes) {
            if (lane.through && !lane.next.some(i => lanes[i].through)) {
                lane.through = false;
                changed = true;
            }
        }
    }
}

// ---- Finding a lane ----

export interface LaneHit { lane: number; k: number; distance: number }

const CELL = 16;

/** Lane points in square cells, to find the lane next to a car. */
export class LaneGrid {
    private readonly cells = new Map<number, number[]>();

    constructor(private readonly lanes: readonly Lane[]) {
        for (const lane of lanes) {
            for (let k = 0; k < lane.count; k++) {
                const key = this.key(Math.floor(lane.x[k] / CELL), Math.floor(lane.z[k] / CELL));
                let list = this.cells.get(key);
                if (!list) this.cells.set(key, list = []);
                list.push(lane.index, k);
            }
        }
    }

    private key(cx: number, cz: number): number {
        return (cx + 4096) * 8192 + cz + 4096;
    }

    /**
     * The lane whose way fits the car best within reach: near, pointing
     * where the car points (yaw), and rather one it can stay on. Null: none.
     */
    nearest(x: number, z: number, yaw: number, reach = 40): LaneHit | null {
        const fx = Math.sin(yaw), fz = Math.cos(yaw);
        let best: LaneHit | null = null, bestCost = Infinity;
        const r = Math.ceil(reach / CELL), cx = Math.floor(x / CELL), cz = Math.floor(z / CELL);
        for (let i = cx - r; i <= cx + r; i++) {
            for (let j = cz - r; j <= cz + r; j++) {
                const list = this.cells.get(this.key(i, j));
                if (!list) continue;
                for (let n = 0; n < list.length; n += 2) {
                    const lane = this.lanes[list[n]], k = list[n + 1];
                    const distance = Math.hypot(lane.x[k] - x, lane.z[k] - z);
                    if (distance > reach) continue;
                    // A lane the other way costs as much as 12 m of distance
                    const cost = distance + 6 * (1 - (lane.tx[k] * fx + lane.tz[k] * fz)) + (lane.through ? 0 : 20);
                    if (cost < bestCost) {
                        bestCost = cost;
                        best = { lane: lane.index, k, distance };
                    }
                }
            }
        }
        return best;
    }
}
