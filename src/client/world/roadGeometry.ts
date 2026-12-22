import { ShapeUtils, Vector2 } from 'three';
import { pointInPolygon, type Vec2 } from '../../shared/map/geometry.js';
import { junctionRadius, type RoadEdgeData, type RoadNetwork, type RoadNodeData } from '../../shared/map/roadNetwork.js';
import type { RoadArea, RoadProfile, RoadSurfaceName } from '../../shared/map/roadSchema.js';
import { leftNormal, pointAt } from '../../shared/map/spline.js';

// Road meshes of a curated map (docs/phase-3-design.md 5.4, 5.5 and 9) as
// plain arrays: ribbons along the edges' samples, the junction fills, the
// areas (lots, the plaza), sidewalks with their curbs. Pure: no scene, no
// DOM (three.js only for its triangulation); the unit tests check these
// arrays.
//
// Every vertex takes the ground's height where it stands (plus a lift), so
// a ribbon follows the baked corridor, which is flat across the road
// (design 6.4). The markings are drawn by the road shader from the vertex
// attributes (roads.ts):
//   uv     (across, along): metres left of the centre line, station on the edge
//   roadA  (centre line, lanes forward, lanes backward, flags)
//   roadB  (half width, start code + 4 · end code, first station, last station)
// Areas carry their own frame in uv (along the longest side, inwards) and
// roadB = (depth, 0, 0, length).

export type HeightFn = (x: number, z: number) => number;

export type RoadLayer = 'asphalt' | 'concrete' | 'dirt' | 'gravel' | 'sand' | 'snow' | 'ice' | 'walk' | 'pavers';
export const ROAD_LAYERS: readonly RoadLayer[] = ['asphalt', 'concrete', 'dirt', 'gravel', 'sand', 'snow', 'ice', 'walk', 'pavers'];

// Centre line codes of roadA.x (-1: no line markings at all)
export const CENTRE_CODE: Record<RoadProfile['markings']['center'], number> = {
    none: 0, dashedWhite: 1, dashedYellow: 2, solidYellow: 3, doubleYellow: 4, solidWhite: 5
};
// Flags of roadA.w
export const ROAD_FLAG = { edges: 1, parallelParking: 2, angledParking: 4, parkingLot: 8, wear: 16, kerbLeft: 256, kerbRight: 512 } as const;
// The profile's wear in roadA.w: 0 to this many times ROAD_FLAG.wear
export const WEAR_STEPS = 15;
// Codes at an edge end (start and end of roadB.y): stop line, crosswalk
export const END_CODE = { stop: 1, crosswalk: 2 } as const;

// Heights above the ground (m): ribbons and junctions, lots
export const ROAD_LIFT = 0.035;
export const AREA_LIFT = 0.015;
// Sidewalk / curb outer skirt burial depth (m) so sloped shoulders never expose gaps
export const SIDEWALK_SKIRT_DEPTH = 0.6;
// Retaining walls for edge.def.walls (m): 1.5 m coping spans from outer sidewalk
// past the 2 m heightfield step (+0.8 m beyond sidewalk) so the vertical poured
// concrete face drops cleanly into natural ground with zero dirt protrusion.
export const RETAINING_WALL_THICKNESS = 1.5;
export const RETAINING_WALL_MIN_DEPTH = 3.5;
// A curb without a sidewalk (a kerb stone along the road edge)
export const KERB_WIDTH = 0.3;
// Lot curbs stand round areas without connecting roads (the plaza)
const CORNER_STEPS = 8;

export class MeshArrays {
    positions: number[] = [];
    normals: number[] = [];
    uvs: number[] = [];
    roadA: number[] = [];
    roadB: number[] = [];
    index: number[] = [];

    get vertexCount(): number {
        return this.positions.length / 3;
    }

    vertex(x: number, y: number, z: number, n: readonly number[], u: number, v: number, a: readonly number[], b: readonly number[]): number {
        this.positions.push(x, y, z);
        this.normals.push(n[0], n[1], n[2]);
        this.uvs.push(u, v);
        this.roadA.push(a[0], a[1], a[2], a[3]);
        this.roadB.push(b[0], b[1], b[2], b[3]);
        return this.positions.length / 3 - 1;
    }

    // Triangle facing `want` (flipped if its winding says otherwise)
    tri(a: number, b: number, c: number, want: readonly number[] = UP): void {
        const P = this.positions;
        const ax = P[a * 3], ay = P[a * 3 + 1], az = P[a * 3 + 2];
        const ux = P[b * 3] - ax, uy = P[b * 3 + 1] - ay, uz = P[b * 3 + 2] - az;
        const vx = P[c * 3] - ax, vy = P[c * 3 + 1] - ay, vz = P[c * 3 + 2] - az;
        const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        if (nx * want[0] + ny * want[1] + nz * want[2] < 0) this.index.push(a, c, b);
        else this.index.push(a, b, c);
    }

    quad(a: number, b: number, c: number, d: number, want: readonly number[] = UP): void {
        // a-b-c-d around the quad
        this.tri(a, b, c, want);
        this.tri(a, c, d, want);
    }
}

const UP = [0, 1, 0] as const;
const NONE = [0, 0, 0, 0] as const;

/** Ground normal at (x, z) from central differences over 1 m. */
export function groundNormal(height: HeightFn, x: number, z: number): [number, number, number] {
    const gx = (height(x + 1, z) - height(x - 1, z)) / 2;
    const gz = (height(x, z + 1) - height(x, z - 1)) / 2;
    const l = Math.sqrt(gx * gx + 1 + gz * gz);
    return [-gx / l, 1 / l, -gz / l];
}

function layerOf(surface: RoadSurfaceName): RoadLayer | null {
    return surface === 'wood' ? null : surface;
}

// ---- Edges ----

interface EdgeRun {
    from: number;
    to: number;
}

// Stations of the ribbon: from the trimmed start to the trimmed end, the
// stretches inside a connected area left out (the lot draws itself there)
export function edgeRuns(net: RoadNetwork, edge: RoadEdgeData): { runs: EdgeRun[]; start: number; end: number } {
    const start = junctionRadius(net, net.nodes[edge.from]);
    const end = edge.length - junctionRadius(net, net.nodes[edge.to]);
    const areas = net.areas.filter(area => area.connects.includes(net.nodes[edge.from].id) || area.connects.includes(net.nodes[edge.to].id));
    const runs: EdgeRun[] = [];
    let open = -1;
    const inside = (s: number) => {
        const p = pointAt(edge.samples, s);
        return areas.some(area => pointInPolygon(area.polygon, p.x, p.z));
    };
    const stations = edgeStations(edge, start, end);
    for (let k = 0; k < stations.length; k++) {
        const s = stations[k];
        const covered = inside(s);
        if (!covered && open < 0) open = k > 0 ? stations[k - 1] : s;
        if (covered && open >= 0) {
            runs.push({ from: open, to: s });
            open = -1;
        }
    }
    if (open >= 0) runs.push({ from: open, to: end });
    return { runs: runs.filter(run => run.to - run.from > 0.05), start, end };
}

// Longest step between two stations of a ribbon on a straight road (m),
// tightened step on crests/bumps (m), and the turn (cosine of the angle)
// after which a station is kept anyway
export const MAX_STATION_STEP = 4;
export const CREST_STATION_STEP = 2;
const MIN_TURN_COS = Math.cos(1.5 * Math.PI / 180);
const CREST_DEVIATION = 0.008;

function hasBumpAt(edge: RoadEdgeData, s: number): boolean {
    const bumps = edge.def.bumps;
    if (!bumps || !bumps.length) return false;
    for (const bump of bumps) {
        if (Math.abs(s - bump.s) <= bump.length * 0.5 + CREST_STATION_STEP) return true;
    }
    return false;
}

// The sample stations between from and to, both ends included: every
// sample in curves, every CREST_STATION_STEP (2 m) on bumps/crests/tight
// vertical curves, and every MAX_STATION_STEP (4 m) on flat straights.
export function edgeStations(edge: RoadEdgeData, from: number, to: number, height?: HeightFn): number[] {
    if (to <= from) return [];
    const stations = [from];
    let last = pointAt(edge.samples, from);
    const tightVertical = edge.def.verticalRadius !== undefined && edge.def.verticalRadius < 150;
    for (const sample of edge.samples) {
        if (sample.s <= from + 0.05 || sample.s >= to - 0.05) continue;
        const ds = sample.s - last.s;
        const turned = sample.tx * last.tx + sample.tz * last.tz < MIN_TURN_COS;
        let step = tightVertical || hasBumpAt(edge, sample.s) ? CREST_STATION_STEP : MAX_STATION_STEP;
        if (height && step > CREST_STATION_STEP && ds >= CREST_STATION_STEP - 1e-6) {
            const nextS = Math.min(to, sample.s + CREST_STATION_STEP);
            const next = pointAt(edge.samples, nextS);
            const span = next.s - last.s;
            if (span > 1e-3) {
                const hLast = height(last.x, last.z);
                const hCur = height(sample.x, sample.z);
                const hNext = height(next.x, next.z);
                const t = ds / span;
                if (Math.abs(hCur - (hLast + (hNext - hLast) * t)) > CREST_DEVIATION) {
                    step = CREST_STATION_STEP;
                }
            }
        }
        if (ds >= step - 1e-6 || turned) {
            stations.push(sample.s);
            last = sample;
        }
    }
    stations.push(to);
    return stations;
}

function endCode(node: RoadNodeData): number {
    const junction = node.def.junction;
    if (node.def.kind !== 'junction' || !junction) return 0;
    let code = 0;
    if (junction.control === 'stop' || junction.control === 'signal') code |= END_CODE.stop;
    if (junction.crosswalks) code |= END_CODE.crosswalk;
    return code;
}

function edgeAttributes(net: RoadNetwork, edge: RoadEdgeData, start: number, end: number): { a: number[]; b: number[] } {
    const p = edge.profile;
    const m = p.markings;
    let flags = 0;
    if (m.edges) flags |= ROAD_FLAG.edges;
    if (m.parking === 'parallel') flags |= ROAD_FLAG.parallelParking;
    if (m.parking === 'angled') flags |= ROAD_FLAG.angledParking;
    flags += ROAD_FLAG.wear * Math.round(p.wear * WEAR_STEPS);
    if (p.curb.left) flags |= ROAD_FLAG.kerbLeft;
    if (p.curb.right) flags |= ROAD_FLAG.kerbRight;
    const lanes = m.lanes === 'dashed' ? p.lanes : [1, 1];
    const paved = p.surface === 'asphalt' || p.surface === 'concrete';
    return {
        a: [paved ? CENTRE_CODE[m.center] : -1, lanes[0], lanes[1], paved ? flags : 0],
        b: [edge.halfWidth, endCode(net.nodes[edge.from]) + 4 * endCode(net.nodes[edge.to]), start, end]
    };
}

function hasWallAt(edge: RoadEdgeData, side: 1 | -1, s: number): boolean {
    const walls = edge.def.walls;
    if (!walls || !walls.length) return false;
    const name = side > 0 ? 'left' : 'right';
    for (const wall of walls) {
        if (wall.side !== name) continue;
        const to = wall.to < 0 ? edge.length : wall.to;
        if (s >= wall.from - 4 && s <= to + 4) return true;
    }
    return false;
}

function addRibbon(out: MeshArrays, edge: RoadEdgeData, stations: readonly number[], height: HeightFn,
    inner: number, outer: number, lift: (across: number) => number, a: readonly number[], b: readonly number[],
    centerline = false, clampSide?: 1 | -1): void {
    const cols = centerline ? [outer, (outer + inner) * 0.5, inner] : [outer, inner];
    let prev: number[] | null = null;
    for (const s of stations) {
        const p = pointAt(edge.samples, s);
        const [nx, nz] = leftNormal(p.tx, p.tz);
        const clamp = clampSide !== undefined && hasWallAt(edge, clampSide, s);
        const centerY = clamp ? height(p.x, p.z) : -Infinity;
        const row: number[] = [];
        for (const across of cols) {
            const x = p.x + nx * across, z = p.z + nz * across;
            const rawY = height(x, z);
            const clamped = clamp && rawY < centerY;
            const y = clamped ? centerY : rawY;
            const n = clamped ? groundNormal(height, p.x, p.z) : groundNormal(height, x, z);
            row.push(out.vertex(x, y + lift(across), z, n, across, s, a, b));
        }
        if (prev) {
            for (let k = 0; k < row.length - 1; k++) out.quad(prev[k], prev[k + 1], row[k + 1], row[k]);
        }
        prev = row;
    }
}

// A vertical face along the stations at `across`, from the road (or the
// ground) up to the top, facing `facing` (+1 left, -1 right of the edge)
function addFace(out: MeshArrays, edge: RoadEdgeData, stations: readonly number[], height: HeightFn,
    across: number, bottom: number, top: number, facing: number, clampSide?: 1 | -1): void {
    let prev: [number, number] | null = null;
    for (const s of stations) {
        const p = pointAt(edge.samples, s);
        const [nx, nz] = leftNormal(p.tx, p.tz);
        const x = p.x + nx * across, z = p.z + nz * across;
        const rawY = height(x, z);
        const y = clampSide !== undefined && hasWallAt(edge, clampSide, s) ? Math.max(rawY, height(p.x, p.z)) : rawY;
        const n = [nx * facing, 0, nz * facing];
        const lo = out.vertex(x, y + bottom, z, n, 0, s, NONE, NONE);
        const hi = out.vertex(x, y + top, z, n, top - bottom, s, NONE, NONE);
        if (prev) out.quad(prev[0], lo, hi, prev[1], n);
        prev = [lo, hi];
    }
}

// Sidewalk (or kerb) on one side (+1 left, -1 right): the curb face at the
// road edge, the top, the outer skirt buried down into sloped shoulders
function addSidewalk(out: MeshArrays, edge: RoadEdgeData, stations: readonly number[], height: HeightFn, side: 1 | -1): void {
    const p = edge.profile;
    const width = side > 0 ? p.sidewalk.left : p.sidewalk.right;
    const curb = side > 0 ? p.curb.left : p.curb.right;
    if (width <= 0 && !curb) return;
    const w = width > 0 ? width : KERB_WIDTH;
    const top = curb ? p.curb.height : 0.04;
    const hw = edge.halfWidth;
    const first = out.vertexCount;
    addRibbon(out, edge, stations, height, side * hw, side * (hw + w), () => top, [side * hw, 0, 0, 0], [w, 0, 0, 0], false, side);
    // The sidewalk's own coordinates: across from the curb
    for (let v = first; v < out.vertexCount; v++) out.uvs[v * 2] = Math.abs(out.uvs[v * 2]) - hw;
    if (curb) addFace(out, edge, stations, height, side * hw, ROAD_LIFT, top, -side, side);
    addFace(out, edge, stations, height, side * (hw + w), -SIDEWALK_SKIRT_DEPTH, top, side, side);
}

// Concrete retaining walls for edge.def.walls (e.g. laurel-court, cypress-court):
// vertical poured concrete face + top coping + end caps anchoring into the lower slope
function addRetainingWalls(out: MeshArrays, edge: RoadEdgeData, start: number, end: number, height: HeightFn): void {
    const walls = edge.def.walls;
    if (!walls || !walls.length) return;
    const a = [-1, 0, 0, 0], b = [0, 0, 0, 0];
    for (const wall of walls) {
        const side: 1 | -1 = wall.side === 'left' ? 1 : -1;
        const from = Math.max(start, wall.from);
        const to = Math.min(end, wall.to < 0 ? edge.length : wall.to);
        if (to <= from + 0.05) continue;
        const stations = edgeStations(edge, from, to, height);
        if (stations.length < 2) continue;
        const p = edge.profile;
        const sw = side > 0 ? p.sidewalk.left : p.sidewalk.right;
        const curb = side > 0 ? p.curb.left : p.curb.right;
        const walkW = sw > 0 ? sw : curb ? KERB_WIDTH : 0;
        const topLift = curb ? p.curb.height : 0.08;
        const innerAcross = side * (edge.halfWidth + walkW + p.shoulder);
        const outerAcross = innerAcross + side * RETAINING_WALL_THICKNESS;
        let prev: { inTop: number; outTop: number; faceTop: number; faceBot: number } | null = null;
        let firstCap: { ix: number; iz: number; ox: number; oz: number; yTop: number; yBot: number; tx: number; tz: number } | null = null;
        let lastCap: { ix: number; iz: number; ox: number; oz: number; yTop: number; yBot: number; tx: number; tz: number } | null = null;
        for (const s of stations) {
            const pt = pointAt(edge.samples, s);
            const [nx, nz] = leftNormal(pt.tx, pt.tz);
            const ix = pt.x + nx * innerAcross, iz = pt.z + nz * innerAcross;
            const ox = pt.x + nx * outerAcross, oz = pt.z + nz * outerAcross;
            const fx = pt.x + nx * (outerAcross + side * 2.5), fz = pt.z + nz * (outerAcross + side * 2.5);
            const yTop = Math.max(height(ix, iz), height(pt.x, pt.z)) + topLift;
            const yBot = Math.min(height(ox, oz), height(fx, fz), yTop - RETAINING_WALL_MIN_DEPTH) - 0.6;
            const faceOut = [nx * side, 0, nz * side];
            const inTop = out.vertex(ix, yTop, iz, UP, 0, s, a, b);
            const outTop = out.vertex(ox, yTop, oz, UP, RETAINING_WALL_THICKNESS, s, a, b);
            const faceTop = out.vertex(ox, yTop, oz, faceOut, 0, s, a, b);
            const faceBot = out.vertex(ox, yBot, oz, faceOut, yTop - yBot, s, a, b);
            if (prev) {
                out.quad(prev.inTop, inTop, outTop, prev.outTop, UP);
                out.quad(prev.faceBot, faceBot, faceTop, prev.faceTop, faceOut);
            }
            prev = { inTop, outTop, faceTop, faceBot };
            const cap = { ix, iz, ox, oz, yTop, yBot, tx: pt.tx, tz: pt.tz };
            if (!firstCap) firstCap = cap;
            lastCap = cap;
        }
        for (const [cap, dir] of [[firstCap, -1], [lastCap, 1]] as const) {
            if (!cap) continue;
            const n = [cap.tx * dir, 0, cap.tz * dir];
            const v0 = out.vertex(cap.ix, cap.yBot, cap.iz, n, 0, 0, a, b);
            const v1 = out.vertex(cap.ox, cap.yBot, cap.oz, n, RETAINING_WALL_THICKNESS, 0, a, b);
            const v2 = out.vertex(cap.ox, cap.yTop, cap.oz, n, RETAINING_WALL_THICKNESS, cap.yTop - cap.yBot, a, b);
            const v3 = out.vertex(cap.ix, cap.yTop, cap.iz, n, 0, cap.yTop - cap.yBot, a, b);
            out.quad(v0, v1, v2, v3, n);
        }
    }
}

// ---- Junctions ----

interface JunctionEnd {
    edge: RoadEdgeData;
    // Trimmed end point and the direction away from the junction
    x: number;
    z: number;
    ox: number;
    oz: number;
    angle: number;
    // Sidewalk widths left and right of the outward direction
    walkLeft: number;
    walkRight: number;
    curbLeft: boolean;
    curbRight: boolean;
}

function junctionEnds(net: RoadNetwork, node: RoadNodeData): JunctionEnd[] {
    const trim = junctionRadius(net, node);
    return node.ends.map(end => {
        const edge = net.edges[end.edge];
        const s = end.atStart ? Math.min(trim, edge.length) : Math.max(0, edge.length - trim);
        const p = pointAt(edge.samples, s);
        const sign = end.atStart ? 1 : -1;
        const ox = p.tx * sign, oz = p.tz * sign;
        const w = edge.profile.sidewalk, c = edge.profile.curb;
        return {
            edge, x: p.x, z: p.z, ox, oz,
            angle: Math.atan2(oz, ox),
            // Outward left is the edge's left at its start, its right at its end
            walkLeft: end.atStart ? w.left : w.right,
            walkRight: end.atStart ? w.right : w.left,
            curbLeft: end.atStart ? c.left : c.right,
            curbRight: end.atStart ? c.right : c.left
        };
    }).sort((a, b) => a.angle - b.angle);
}

// Corner between the right road edge of one end and the left road edge of
// the next: a quadratic curve whose control point is where the two road
// edges meet (their straight continuation into the junction)
export function cornerCurve(r: Vec2, rDir: Vec2, l: Vec2, lDir: Vec2, steps = CORNER_STEPS): Vec2[] {
    // r + a·rDir = l + b·lDir
    const det = rDir[0] * -lDir[1] - rDir[1] * -lDir[0];
    let control: Vec2 = [(r[0] + l[0]) / 2, (r[1] + l[1]) / 2];
    if (Math.abs(det) > 1e-6) {
        const dx = l[0] - r[0], dz = l[1] - r[1];
        const a = (dx * -lDir[1] - dz * -lDir[0]) / det;
        const b = (rDir[0] * dz - rDir[1] * dx) / det;
        const gap = Math.sqrt(dx * dx + dz * dz);
        if (a > 0 && b > 0 && a < 3 * gap + 10 && b < 3 * gap + 10) control = [r[0] + rDir[0] * a, r[1] + rDir[1] * a];
    }
    const points: Vec2[] = [];
    for (let k = 0; k <= steps; k++) {
        const t = k / steps, u = 1 - t;
        points.push([u * u * r[0] + 2 * u * t * control[0] + t * t * l[0], u * u * r[1] + 2 * u * t * control[1] + t * t * l[1]]);
    }
    return points;
}

const SURFACE_RANK: Record<RoadSurfaceName, number> = { asphalt: 7, concrete: 6, ice: 5, snow: 4, gravel: 3, dirt: 2, sand: 1, wood: 0 };

function addJunction(layers: Record<RoadLayer, MeshArrays>, net: RoadNetwork, node: RoadNodeData, height: HeightFn): void {
    const ends = junctionEnds(net, node);
    if (ends.length < 2) return;
    let surface: RoadSurfaceName = ends[0].edge.profile.surface;
    for (const end of ends) if (SURFACE_RANK[end.edge.profile.surface] > SURFACE_RANK[surface]) surface = end.edge.profile.surface;
    const layer = layerOf(surface);
    if (!layer) return;
    const out = layers[layer];
    // The outline: per end its left and right road corner, then the curve
    // to the next end's left corner
    const ring: Vec2[] = [];
    const corners: { points: Vec2[]; from: JunctionEnd; to: JunctionEnd }[] = [];
    ends.forEach((end, i) => {
        const next = ends[(i + 1) % ends.length];
        const hw = end.edge.halfWidth, nhw = next.edge.halfWidth;
        const [lx, lz] = leftNormal(end.ox, end.oz);
        const [nlx, nlz] = leftNormal(next.ox, next.oz);
        const left: Vec2 = [end.x + lx * hw, end.z + lz * hw];
        const right: Vec2 = [end.x - lx * hw, end.z - lz * hw];
        const nextLeft: Vec2 = [next.x + nlx * nhw, next.z + nlz * nhw];
        ring.push(left, [end.x, end.z], right);
        const curve = cornerCurve(right, [-end.ox, -end.oz], nextLeft, [-next.ox, -next.oz]);
        ring.push(...curve.slice(1, -1));
        corners.push({ points: curve, from: end, to: next });
    });
    const a = [-1, 0, 0, 0], b = [0, 0, 0, 0];
    const centre = out.vertex(node.x, height(node.x, node.z) + ROAD_LIFT, node.z, groundNormal(height, node.x, node.z), 99, 0, a, b);
    // One interior ring at half-radius keeps large junctions conformed to curved terrain
    const midFirst = out.vertexCount;
    for (const [x, z] of ring) {
        const mx = (node.x + x) * 0.5, mz = (node.z + z) * 0.5;
        out.vertex(mx, height(mx, mz) + ROAD_LIFT, mz, groundNormal(height, mx, mz), 99, 0, a, b);
    }
    const outerFirst = out.vertexCount;
    for (const [x, z] of ring) out.vertex(x, height(x, z) + ROAD_LIFT, z, groundNormal(height, x, z), 99, 0, a, b);
    for (let i = 0; i < ring.length; i++) {
        const next = (i + 1) % ring.length;
        out.tri(centre, midFirst + i, midFirst + next);
        out.quad(midFirst + i, outerFirst + i, outerFirst + next, midFirst + next);
    }
    // Sidewalks round the corners
    for (const corner of corners) addCornerWalk(layers.walk, corner.points, corner.from, corner.to, node, height);
}

function addCornerWalk(out: MeshArrays, curve: readonly Vec2[], from: JunctionEnd, to: JunctionEnd, node: RoadNodeData, height: HeightFn): void {
    const w0 = from.walkRight, w1 = to.walkLeft;
    const curb = from.curbRight || to.curbLeft;
    if (w0 <= 0 && w1 <= 0 && !curb) return;
    const top = curb ? Math.max(from.edge.profile.curb.height, to.edge.profile.curb.height) : 0.04;
    const n = curve.length;
    let prev: { inner: number; outer: number; lo: number; hi: number; olo: number; ohi: number } | null = null;
    for (let k = 0; k < n; k++) {
        const t = k / (n - 1);
        const w = Math.max(KERB_WIDTH, w0 * (1 - t) + w1 * t);
        const [x, z] = curve[k];
        // Away from the junction: perpendicular to the curve, on the far side from the node
        const [ax, az] = curve[Math.max(0, k - 1)], [bx, bz] = curve[Math.min(n - 1, k + 1)];
        let dx = bz - az, dz = -(bx - ax);
        const len = Math.sqrt(dx * dx + dz * dz) || 1;
        dx /= len; dz /= len;
        if (dx * (x - node.x) + dz * (z - node.z) < 0) { dx = -dx; dz = -dz; }
        const ox = x + dx * w, oz = z + dz * w;
        const y = height(x, z), oy = height(ox, oz);
        const inner = out.vertex(x, y + top, z, UP, 0, k, NONE, NONE);
        const outer = out.vertex(ox, oy + top, oz, UP, w, k, NONE, NONE);
        const faceIn = [-dx, 0, -dz], faceOut = [dx, 0, dz];
        const lo = out.vertex(x, y + ROAD_LIFT, z, faceIn, 0, k, NONE, NONE);
        const hi = out.vertex(x, y + top, z, faceIn, top, k, NONE, NONE);
        const olo = out.vertex(ox, oy - SIDEWALK_SKIRT_DEPTH, oz, faceOut, 0, k, NONE, NONE);
        const ohi = out.vertex(ox, oy + top, oz, faceOut, top, k, NONE, NONE);
        if (prev) {
            out.quad(prev.inner, inner, outer, prev.outer);
            if (curb) out.quad(prev.lo, lo, hi, prev.hi, faceIn);
            out.quad(prev.olo, olo, ohi, prev.ohi, faceOut);
        }
        prev = { inner, outer, lo, hi, olo, ohi };
    }
}

// ---- Areas ----

// The frame of a lot's markings: along its longest side, inwards
export function areaFrame(polygon: readonly Vec2[]): { ox: number; oz: number; ux: number; uz: number; vx: number; vz: number; length: number; depth: number } {
    let best = 0, bestLength = -1;
    for (let i = 0; i < polygon.length; i++) {
        const a = polygon[i], b = polygon[(i + 1) % polygon.length];
        const l = Math.sqrt((b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2);
        if (l > bestLength) { bestLength = l; best = i; }
    }
    const a = polygon[best], b = polygon[(best + 1) % polygon.length];
    const ux = (b[0] - a[0]) / bestLength, uz = (b[1] - a[1]) / bestLength;
    // Inwards: the side of the polygon's centroid
    let cx = 0, cz = 0;
    for (const [x, z] of polygon) { cx += x; cz += z; }
    cx /= polygon.length; cz /= polygon.length;
    let vx = -uz, vz = ux;
    if (vx * (cx - a[0]) + vz * (cz - a[1]) < 0) { vx = -vx; vz = -vz; }
    let depth = 0;
    for (const [x, z] of polygon) depth = Math.max(depth, (x - a[0]) * vx + (z - a[1]) * vz);
    return { ox: a[0], oz: a[1], ux, uz, vx, vz, length: bestLength, depth };
}

// Triangles of a simple polygon (earcut, robust with the collinear points
// the lots' sides get every 8 m)
export function triangulatePolygon(polygon: readonly Vec2[]): [number, number, number][] {
    const contour = polygon.map(([x, z]) => new Vector2(x, z));
    return ShapeUtils.triangulateShape(contour, []) as [number, number, number][];
}

// Maximum interior edge length (m) for subdivided road areas (e.g. giant plazas & stunt bowls)
// so vertex-shader distance lift stays local instead of lifting interior surfaces over pads/decals
export const AREA_MAX_EDGE = 20;

/**
 * Conforming longest-edge bisection of a triangulated polygon so no interior
 * triangle spans more than `maxEdge` metres (zero T-junctions, preserves exact
 * outline & area).
 */
export function subdivideAreaMesh(
    outline: readonly Vec2[],
    triangles: readonly [number, number, number][],
    maxEdge = AREA_MAX_EDGE
): { points: Vec2[]; tris: [number, number, number][] } {
    const points: Vec2[] = outline.map(([x, z]) => [x, z]);
    let tris: [number, number, number][] = triangles.map(([a, b, c]) => [a, b, c]);
    const midpoints = new Map<string, number>();
    const edgeKey = (a: number, b: number) => (a < b ? `${a}:${b}` : `${b}:${a}`);
    const getMid = (a: number, b: number): number => {
        const key = edgeKey(a, b);
        const existing = midpoints.get(key);
        if (existing !== undefined) return existing;
        const idx = points.length;
        points.push([(points[a][0] + points[b][0]) * 0.5, (points[a][1] + points[b][1]) * 0.5]);
        midpoints.set(key, idx);
        return idx;
    };
    const distSq = (a: number, b: number) => {
        const dx = points[b][0] - points[a][0];
        const dz = points[b][1] - points[a][1];
        return dx * dx + dz * dz;
    };

    const maxSq = maxEdge * maxEdge;
    for (let pass = 0; pass < 12; pass++) {
        let changed = false;
        const next: [number, number, number][] = [];
        for (const [a, b, c] of tris) {
            const lab = distSq(a, b), lbc = distSq(b, c), lca = distSq(c, a);
            const best = Math.max(lab, lbc, lca);
            if (best <= maxSq) {
                next.push([a, b, c]);
                continue;
            }
            changed = true;
            if (lab >= lbc && lab >= lca) {
                const m = getMid(a, b);
                next.push([a, m, c], [m, b, c]);
            } else if (lbc >= lca) {
                const m = getMid(b, c);
                next.push([a, b, m], [a, m, c]);
            } else {
                const m = getMid(c, a);
                next.push([a, b, m], [m, b, c]);
            }
        }
        tris = next;
        if (!changed) break;
    }

    // Conformance pass: split any triangle whose shared edge was split by a neighbour
    for (let pass = 0; pass < 6; pass++) {
        let fixed = false;
        const next: [number, number, number][] = [];
        for (const [a, b, c] of tris) {
            const mab = midpoints.get(edgeKey(a, b));
            const mbc = midpoints.get(edgeKey(b, c));
            const mca = midpoints.get(edgeKey(c, a));
            const splits = (mab !== undefined ? 1 : 0) + (mbc !== undefined ? 1 : 0) + (mca !== undefined ? 1 : 0);
            if (splits === 0) {
                next.push([a, b, c]);
                continue;
            }
            fixed = true;
            if (splits === 3) {
                next.push([a, mab!, mca!], [mab!, b, mbc!], [mca!, mbc!, c], [mab!, mbc!, mca!]);
            } else if (splits === 1) {
                if (mab !== undefined) next.push([a, mab, c], [mab, b, c]);
                else if (mbc !== undefined) next.push([a, b, mbc], [a, mbc, c]);
                else next.push([a, b, mca!], [mca!, b, c]);
            } else {
                // 2 edges split: split longest of the two first (remaining split resolves cleanly on next pass if needed)
                if (mab !== undefined && mbc !== undefined) {
                    next.push([a, mab, c], [mab, b, mbc], [mab, mbc, c]);
                } else if (mbc !== undefined && mca !== undefined) {
                    next.push([a, b, mbc], [a, mbc, mca], [mca, mbc, c]);
                } else {
                    next.push([a, mab!, mca!], [mab!, b, c], [mab!, c, mca!]);
                }
            }
        }
        tris = next;
        if (!fixed) break;
    }

    return { points, tris };
}

function addArea(layers: Record<RoadLayer, MeshArrays>, area: RoadArea, height: HeightFn): void {
    const base = layerOf(area.surface);
    if (!base) return;
    const layer: RoadLayer = area.markings === 'plazaPavers' ? 'pavers' : base;
    const out = layers[layer];
    const frame = areaFrame(area.polygon);
    const flags = area.markings === 'parking' ? ROAD_FLAG.parkingLot : 0;
    const a = [-1, 0, 0, flags], b = [frame.depth, 0, 0, frame.length];
    // Corners plus points every 8 m along the sides, so large lots follow
    // the ground (it is flat there, but not to the millimetre)
    const outline: Vec2[] = [];
    const polygon = area.polygon;
    for (let i = 0; i < polygon.length; i++) {
        const p = polygon[i], q = polygon[(i + 1) % polygon.length];
        const l = Math.sqrt((q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2);
        const steps = Math.max(1, Math.ceil(l / 8));
        for (let k = 0; k < steps; k++) outline.push([p[0] + (q[0] - p[0]) * k / steps, p[1] + (q[1] - p[1]) * k / steps]);
    }
    const { points, tris } = subdivideAreaMesh(outline, triangulatePolygon(outline));
    const first = out.vertexCount;
    // An area at a fixed height is level (on its walls the ground at the
    // outline would already lean down to the terrain outside)
    const level = area.y;
    const flat: [number, number, number] = [0, 1, 0];
    const areaTop = (x: number, z: number) =>
        level === undefined
            ? height(x, z) + AREA_LIFT
            : level + AREA_LIFT + Math.min(0.25, Math.max(0, height(x, z) - level));
    for (const [x, z] of points) {
        const u = (x - frame.ox) * frame.ux + (z - frame.oz) * frame.uz;
        const v = (x - frame.ox) * frame.vx + (z - frame.oz) * frame.vz;
        if (level === undefined) out.vertex(x, height(x, z) + AREA_LIFT, z, groundNormal(height, x, z), u, v, a, b);
        else out.vertex(x, areaTop(x, z), z, flat, u, v, a, b);
    }
    for (const [i, j, k] of tris) out.tri(first + i, first + j, first + k);
    // A level area on walls (the quay) shows its walls down to below the sea floor
    if (level !== undefined && area.walls) addAreaWalls(out, outline, areaTop, level + AREA_LIFT - AREA_WALL_DEPTH, a, b);
    // A curb round a lot without roads (the plaza)
    if (area.curb && area.connects.length === 0) addAreaCurb(layers.walk, area.polygon, height);
}

// How far an area's walls reach down (m)
export const AREA_WALL_DEPTH = 4;

function addAreaWalls(
    out: MeshArrays,
    outline: readonly Vec2[],
    topAt: (x: number, z: number) => number,
    bottom: number,
    a: readonly number[],
    b: readonly number[]
): void {
    let twice = 0;
    for (let i = 0, j = outline.length - 1; i < outline.length; j = i++) twice += outline[j][0] * outline[i][1] - outline[i][0] * outline[j][1];
    // Positive: counter-clockwise in x-z, the outside right of each side
    const outward = twice > 0 ? 1 : -1;
    let u = 0;
    for (let i = 0; i < outline.length; i++) {
        const [px, pz] = outline[i], [qx, qz] = outline[(i + 1) % outline.length];
        const l = Math.sqrt((qx - px) * (qx - px) + (qz - pz) * (qz - pz));
        const n: [number, number, number] = [(qz - pz) / l * outward, 0, -(qx - px) / l * outward];
        const pTop = topAt(px, pz), qTop = topAt(qx, qz);
        const v = out.vertexCount;
        out.vertex(px, pTop, pz, n, u, 0, a, b);
        out.vertex(qx, qTop, qz, n, u + l, 0, a, b);
        out.vertex(px, bottom, pz, n, u, pTop - bottom, a, b);
        out.vertex(qx, bottom, qz, n, u + l, qTop - bottom, a, b);
        // (v, v + 2, v + 1) faces (-dz, 0, dx): flip it where that is inside
        if (outward > 0) {
            out.tri(v, v + 1, v + 2);
            out.tri(v + 1, v + 3, v + 2);
        } else {
            out.tri(v, v + 2, v + 1);
            out.tri(v + 1, v + 2, v + 3);
        }
        u += l;
    }
}

// markings.bends: a bend tighter than this radius gets a solid line (m), its
// turn measured over this far before and behind, and no stretch of either
// line is shorter than this
export const BEND_RADIUS = 250;
const BEND_WINDOW = 10;
const BEND_MIN_RUN = 24;

function inBend(edge: RoadEdgeData, s: number): boolean {
    const from = Math.max(0, s - BEND_WINDOW), to = Math.min(edge.length, s + BEND_WINDOW);
    const a = pointAt(edge.samples, from), b = pointAt(edge.samples, to);
    return Math.abs(Math.atan2(a.tx * b.tz - a.tz * b.tx, a.tx * b.tx + a.tz * b.tz)) * BEND_RADIUS > to - from;
}

/**
 * A ribbon's stations cut where its centre line changes between dashed and
 * solid (both pieces keep the station at the cut); one piece on a road
 * whose profile does not ask for it.
 */
export function centreRuns(edge: RoadEdgeData, stations: readonly number[]): { stations: number[]; solid: boolean }[] {
    if (edge.profile.markings.bends !== 'solid') return [{ stations: [...stations], solid: false }];
    const runs: { stations: number[]; solid: boolean }[] = [];
    for (let k = 1; k < stations.length; k++) {
        const solid = inBend(edge, (stations[k - 1] + stations[k]) / 2);
        const last = runs[runs.length - 1];
        if (last && last.solid === solid) last.stations.push(stations[k]);
        else runs.push({ stations: [stations[k - 1], stations[k]], solid });
    }
    // A stretch too short to read joins its neighbours, short gaps between
    // two bends before short bends
    for (const solid of [false, true]) {
        for (let k = 0; runs.length > 1 && k < runs.length; k++) {
            const run = runs[k];
            if (run.solid !== solid || run.stations[run.stations.length - 1] - run.stations[0] >= BEND_MIN_RUN) continue;
            const from = Math.max(0, k - 1), to = Math.min(runs.length - 1, k + 1);
            const joined = runs.slice(from, to + 1).flatMap((r, i) => (i ? r.stations.slice(1) : r.stations));
            runs.splice(from, to - from + 1, { stations: joined, solid: !solid });
            k = from;
        }
    }
    return runs;
}

function addAreaCurb(out: MeshArrays, polygon: readonly Vec2[], height: HeightFn): void {
    const top = 0.15;
    let cx = 0, cz = 0;
    for (const [x, z] of polygon) { cx += x; cz += z; }
    cx /= polygon.length; cz /= polygon.length;
    for (let i = 0; i < polygon.length; i++) {
        const p = polygon[i], q = polygon[(i + 1) % polygon.length];
        const l = Math.sqrt((q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2);
        let nx = (q[1] - p[1]) / l, nz = -(q[0] - p[0]) / l;
        if (nx * (cx - p[0]) + nz * (cz - p[1]) > 0) { nx = -nx; nz = -nz; }
        // Outward face and a kerb stone on the lot's rim
        const corners = [p, q].map(([x, z]) => {
            const y = height(x, z);
            return [
                out.vertex(x, y - SIDEWALK_SKIRT_DEPTH, z, [nx, 0, nz], 0, 0, NONE, NONE),
                out.vertex(x, y + top, z, [nx, 0, nz], top, 0, NONE, NONE),
                out.vertex(x, y + top, z, UP, 0, 0, NONE, NONE),
                out.vertex(x - nx * KERB_WIDTH, y + top, z - nz * KERB_WIDTH, UP, KERB_WIDTH, 0, NONE, NONE)
            ];
        });
        out.quad(corners[0][0], corners[1][0], corners[1][1], corners[0][1], [nx, 0, nz]);
        out.quad(corners[0][2], corners[1][2], corners[1][3], corners[0][3]);
    }
}

// ---- The whole network ----

export function buildRoadGeometry(net: RoadNetwork, height: HeightFn): Record<RoadLayer, MeshArrays> {
    const layers = Object.fromEntries(ROAD_LAYERS.map(layer => [layer, new MeshArrays()])) as Record<RoadLayer, MeshArrays>;
    for (const edge of net.edges) {
        const layer = layerOf(edge.profile.surface);
        if (!layer) continue;
        const { runs, start, end } = edgeRuns(net, edge);
        const { a, b } = edgeAttributes(net, edge, start, end);
        for (const run of runs) {
            const stations = edgeStations(edge, run.from, run.to, height);
            for (const piece of centreRuns(edge, stations)) {
                const marks = piece.solid ? [CENTRE_CODE.solidWhite, ...a.slice(1)] : a;
                addRibbon(layers[layer], edge, piece.stations, height, -edge.halfWidth, edge.halfWidth, () => ROAD_LIFT, marks, b, true);
            }
            addSidewalk(layers.walk, edge, stations, height, 1);
            addSidewalk(layers.walk, edge, stations, height, -1);
        }
        addRetainingWalls(layers.concrete, edge, start, end, height);
    }
    for (const node of net.nodes) if (node.def.kind === 'junction') addJunction(layers, net, node, height);
    for (const area of net.areas) addArea(layers, area, height);
    return layers;
}
