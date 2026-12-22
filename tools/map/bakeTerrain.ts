// The bake (docs/phase-3-design.md, 6.4): base terrain + road network + map
// zones → heightfield with road corridors, surface and zone layers. Pure
// apart from the time measurements; bake.ts does the file handling.
//
//  1. natural ground from base.json on the grid,
//  2. a height profile per chain of edges (roads through joints) with node
//     heights, junction plateaus and elevation pins,
//  3. corridors and areas shape the terrain (flat zone, slopes of 1 : 1.5 or
//     the road profile's `bank`),
//  4. surfaces: roads, areas and paved banks over the natural classification,
//  5. zones from zones.json, then quantise.

import {
    DEFAULT_MAX_GRADE, EMBANKMENT_RUN, FLAT_MARGIN, flatHalfWidths, longitudinalProfile, MIN_VERTICAL_RADIUS, movingAverage,
    PROFILE_SMOOTH_WINDOW, TerrainShaper, type ConflictReport, type CorridorLine, type ProfilePin
} from '../../src/shared/map/corridor.js';
import {
    billboardStandFootprintBox, classifyMountedBillboards, heroPropFootprintBox, type DiscoveriesFile
} from '../../src/shared/map/discoverySchema.js';
import { pointInPolygon, polygonEdgeDistance } from '../../src/shared/map/geometry.js';
import {
    encodeHeightfield, quantizeHeight, zoneCols, zoneRows, type GridSpec, type Heightfield
} from '../../src/shared/map/heightfield.js';
import { LANDMARK_PIECES } from '../../src/shared/map/mapData.js';
import {
    buildRoadNetwork, junctionRadius, nearestRoad, roadChains, type RoadChain, type RoadEdgeData, type RoadNetwork
} from '../../src/shared/map/roadNetwork.js';
import type { MapFile, PoisFile, ZonesFile } from '../../src/shared/map/mapFiles.js';
import type { RoadNetworkFile } from '../../src/shared/map/roadSchema.js';
import { AXIS_SNAP, snapYaw } from '../../src/shared/map/routeToTrack.js';
import { pointAt } from '../../src/shared/map/spline.js';
import { boxCorners, placeByCentre, placementBox, yawAxis, type OBox } from '../../src/shared/map/structures.js';
import { SURFACE, ZONE } from '../../src/shared/map/types.js';
import { baseSample, regionSurface, smoothstep, type BaseTerrain, type KeepWeight } from './baseTerrain.js';

// Bumped whenever the bake's algorithm changes its output; part of the
// sourceHash, so a stale terrain.bhf is detected
export const BAKE_VERSION = 6;

// Natural ground below the water line by more than this is sea floor
const WATER_SURFACE_DEPTH = 0.05;
// Wet sand: the strip of beach up to this height above the water
const WET_SAND_HEIGHT = 0.5;
// Beach sand up to this much above the beach top (cliffs are rock or grass)
const BEACH_SAND_MARGIN = 1.5;
// Slope from which open ground is rock (1 = 45°) unless base.json has its own
const ROCK_SLOPE = 1;

export interface BakeInput {
    roads: RoadNetworkFile;
    base: BaseTerrain;
    map: MapFile;
    zones: ZonesFile;
    pois?: PoisFile;
    discoveries?: DiscoveriesFile;
    spec: GridSpec;
    sourceHash: Uint8Array;
}

export interface ChainReport {
    edges: string[];
    length: number;
    // Shortfall of the pins against the grade limit (m), 0 = fine
    infeasible: number;
    // Stretches left with a kink: the grade limit and the vertical radius
    // cannot both be met between two pins
    unrounded: number;
}

export interface BakeReport {
    edges: number;
    nodes: number;
    areas: number;
    roadLength: number;
    minHeight: number;
    maxHeight: number;
    conflicts: ConflictReport;
    infeasibleChains: ChainReport[];
    // Chains with kinks the rounding could not remove (grade too low for
    // the height difference and the radius)
    unroundedChains: ChainReport[];
    // Steepest grade between neighbouring samples of any edge, measured on
    // the baked heightfield
    maxBakedGrade: { edge: string; grade: number };
    networkIssues: string[];
    surfaceCounts: Record<string, number>;
    timings: Record<string, number>;
}

export interface BakeResult {
    heightfield: Heightfield;
    bytes: Uint8Array;
    network: RoadNetwork;
    // Profile height per sample, by edge id
    edgeHeights: Map<string, Float64Array>;
    // Heights before quantising (for tests and the preview)
    heights: Float64Array;
    // 1 where corridors conflict (preview)
    conflictMask: Uint8Array;
    report: BakeReport;
}

// Bilinear interpolation on a double grid laid out like the heightfield
export function sampleGrid(spec: GridSpec, values: Float64Array, x: number, z: number): number {
    let gx = (x - spec.originX) / spec.cellSize;
    let gz = (z - spec.originZ) / spec.cellSize;
    gx = Math.max(0, Math.min(spec.cols - 1, gx));
    gz = Math.max(0, Math.min(spec.rows - 1, gz));
    const i = Math.min(spec.cols - 2, Math.floor(gx)), j = Math.min(spec.rows - 2, Math.floor(gz));
    const fx = gx - i, fz = gz - j, k = j * spec.cols + i;
    const top = values[k] + (values[k + 1] - values[k]) * fx;
    const bottom = values[k + spec.cols] + (values[k + spec.cols + 1] - values[k + spec.cols]) * fx;
    return top + (bottom - top) * fz;
}

// Stations of a chain: equally spaced, at most 1 m apart, both ends included
interface ChainStations {
    chain: RoadChain;
    spacing: number;
    count: number;
    // Chain station where each part starts
    offsets: number[];
    natural: Float64Array;
    smoothed: Float64Array;
}

function partStation(net: RoadNetwork, stations: ChainStations, part: number, s: number): number {
    const p = stations.chain.parts[part];
    const edge = net.edges[p.edge];
    return stations.offsets[part] + (p.reversed ? edge.length - s : s);
}

function chainStations(net: RoadNetwork, spec: GridSpec, natural: Float64Array, chain: RoadChain): ChainStations {
    const count = Math.max(2, Math.ceil(chain.length) + 1);
    const spacing = chain.length / (count - 1);
    const offsets: number[] = [];
    let offset = 0;
    for (const part of chain.parts) { offsets.push(offset); offset += net.edges[part.edge].length; }
    const values = new Float64Array(count);
    let part = 0;
    for (let i = 0; i < count; i++) {
        const S = i * spacing;
        while (part < chain.parts.length - 1 && offsets[part + 1] <= S) part++;
        const p = chain.parts[part];
        const edge = net.edges[p.edge];
        const local = S - offsets[part];
        const point = pointAt(edge.samples, p.reversed ? edge.length - local : local);
        values[i] = sampleGrid(spec, natural, point.x, point.z);
    }
    return {
        chain, spacing, count, offsets, natural: values,
        smoothed: movingAverage(values, Math.round(PROFILE_SMOOTH_WINDOW / 2 / spacing))
    };
}

function maxFlatHalf(edge: RoadEdgeData): number {
    const w = flatHalfWidths(edge.profile);
    return Math.max(w.left, w.right);
}

// Flat plateau at a chain end, measured along the chain from the node:
// - at a junction the trim radius, but at least the widest flat zone of an
//   incident road, so crossing roads meet at one height;
// - at a node an area connects to, the road runs level until its flat
//   zone and the area's flat margin are clear of the area.
function plateauLength(net: RoadNetwork, nodeIndex: number, edge: RoadEdgeData, fromStart: boolean): number {
    const node = net.nodes[nodeIndex];
    let plateau = 0;
    if (node.def.kind === 'junction') {
        let flat = 0;
        for (const end of node.ends) flat = Math.max(flat, maxFlatHalf(net.edges[end.edge]));
        plateau = Math.max(junctionRadius(net, node), flat);
    }
    for (const area of net.areas) {
        if (!area.connects.includes(node.id)) continue;
        // Station where the edge leaves the area, walking from the node
        const samples = edge.samples;
        let exit = 0;
        for (let i = 0; i < samples.length; i++) {
            const sample = samples[fromStart ? i : samples.length - 1 - i];
            if (!pointInPolygon(area.polygon, sample.x, sample.z)) break;
            exit = fromStart ? sample.s : edge.length - sample.s;
        }
        plateau = Math.max(plateau, exit + maxFlatHalf(edge) + FLAT_MARGIN);
    }
    return plateau;
}

function edgeGrade(edge: RoadEdgeData): number {
    return edge.def.maxGrade ?? DEFAULT_MAX_GRADE;
}

/**
 * Height the edge's bumps add at station s (docs/phase-1a-design.md, 27):
 * per bump height · (1 − u²)² with u = 2(s − centre)/length, within
 * length/2 of its centre. A smooth hump (level at both feet) from exactly
 * rounded arithmetic only (the bake runs bit-identically in the browser):
 * its top bends with 16·height/length², its flanks rise by at most
 * 3.08·height/length (at u = 1/√3).
 */
export function bumpHeight(edge: RoadEdgeData, s: number): number {
    let y = 0;
    for (const bump of edge.def.bumps ?? []) {
        const u = 2 * (s - bump.s) / bump.length;
        if (u > -1 && u < 1) {
            const w = 1 - u * u;
            y += bump.height * w * w;
        }
    }
    return y;
}

// Height profile of every edge, sample by sample
export function roadProfiles(net: RoadNetwork, spec: GridSpec, natural: Float64Array,
    areaHeights: readonly number[] = []): { heights: Map<string, Float64Array>; chains: RoadChain[]; reports: ChainReport[] } {
    const chains = roadChains(net);
    const stations = chains.map(chain => chainStations(net, spec, natural, chain));

    // Node heights: fixed y, else the height of an area the node connects
    // to (roads end level with their plaza, pier or car park), else the
    // mean of the smoothed ground at the chain ends meeting there
    const areaOfNode = new Map<string, number>();
    net.areas.forEach((area, i) => {
        for (const id of area.connects) if (!areaOfNode.has(id)) areaOfNode.set(id, areaHeights[i]);
    });
    const sums = new Float64Array(net.nodes.length);
    const counts = new Float64Array(net.nodes.length);
    for (const st of stations) {
        if (st.chain.closed) continue;
        sums[st.chain.startNode] += st.smoothed[0];
        counts[st.chain.startNode]++;
        sums[st.chain.endNode] += st.smoothed[st.count - 1];
        counts[st.chain.endNode]++;
    }
    const nodeHeight = (index: number) => {
        const node = net.nodes[index];
        return node.def.y ?? areaOfNode.get(node.id) ?? sums[index] / counts[index];
    };

    const heights = new Map<string, Float64Array>();
    const reports: ChainReport[] = [];
    for (const st of stations) {
        const { chain, spacing, count } = st;
        const length = chain.length;
        const pins: ProfilePin[] = [];
        if (chain.closed) {
            const node = net.nodes[chain.startNode];
            const y = node.def.y ?? (st.smoothed[0] + st.smoothed[count - 1]) / 2;
            pins.push({ from: 0, to: 0, y }, { from: length, to: length, y });
        } else {
            const first = chain.parts[0], last = chain.parts[chain.parts.length - 1];
            const startPlateau = Math.min(plateauLength(net, chain.startNode, net.edges[first.edge], !first.reversed), length / 2);
            const endPlateau = Math.min(plateauLength(net, chain.endNode, net.edges[last.edge], last.reversed), length / 2);
            pins.push({ from: 0, to: startPlateau, y: nodeHeight(chain.startNode) });
            pins.push({ from: length - endPlateau, to: length, y: nodeHeight(chain.endNode) });
        }
        chain.parts.forEach((part, i) => {
            const edge = net.edges[part.edge];
            // Joint nodes with a fixed height inside the chain
            if (i > 0) {
                const joint = net.nodes[part.reversed ? edge.to : edge.from];
                if (joint.def.y !== undefined) pins.push({ from: st.offsets[i], to: st.offsets[i], y: joint.def.y });
            }
            for (const pin of edge.def.elevation ?? []) {
                // A terrace (length) is a level stretch from s to s + length
                const a = partStation(net, st, i, Math.min(pin.s, edge.length));
                const b = partStation(net, st, i, Math.min(pin.s + (pin.length ?? 0), edge.length));
                pins.push({ from: Math.min(a, b), to: Math.max(a, b), y: pin.y });
            }
        });
        // Grade limit and vertical radius per step: those of the edge the
        // step lies on
        const grades = new Float64Array(Math.max(1, count - 1));
        const radii = new Float64Array(Math.max(1, count - 1));
        let part = 0;
        for (let i = 0; i < count - 1; i++) {
            const mid = (i + 0.5) * spacing;
            while (part < chain.parts.length - 1 && st.offsets[part + 1] <= mid) part++;
            const edge = net.edges[chain.parts[part].edge];
            grades[i] = edgeGrade(edge);
            radii[i] = edge.def.verticalRadius ?? MIN_VERTICAL_RADIUS;
        }
        const profile = longitudinalProfile(st.natural, spacing, grades, pins, radii);
        chain.parts.forEach((p, i) => {
            const edge = net.edges[p.edge];
            const values = new Float64Array(edge.samples.length);
            edge.samples.forEach((sample, k) => {
                const S = partStation(net, st, i, sample.s);
                const g = Math.max(0, Math.min(count - 1, S / spacing));
                const j = Math.min(count - 2, Math.floor(g));
                values[k] = profile.heights[j] + (profile.heights[j + 1] - profile.heights[j]) * (g - j)
                    + bumpHeight(edge, sample.s);
            });
            heights.set(edge.id, values);
        });
        reports.push({ edges: chain.parts.map(p => net.edges[p.edge].id), length, infeasible: profile.infeasible, unrounded: profile.unrounded });
    }
    return { heights, chains, reports };
}

function inRanges(ranges: readonly { from: number; to: number }[], edge: RoadEdgeData, s: number): boolean {
    for (const range of ranges) {
        const to = range.to < 0 ? edge.length : range.to;
        if (s >= range.from && s <= to) return true;
    }
    return false;
}

// Extra flat margin beyond sidewalk/shoulder on walled road sides (m): keeps
// the 2 m heightfield flat across the drivable asphalt while letting natural
// ground drop cleanly below the poured retaining-wall face (+1.5 m beyond sidewalk).
export const WALL_FLAT_EXTRA = 0.8;

// Along a chain with banks (profile `bank`) the bank's grade (1 / run) rises
// by at most this much per metre: a twist the 2 m terrain mesh still follows
export const BANK_TWIST = 0.022;
// Largest h00 + h11 - h10 - h01 (m) of a grid cell a paved bank may cover: the
// terrain mesh misses the sim's ground there by a quarter of it (2.5 cm)
export const BANK_MAX_TWIST = 0.1;

// Raises the values along the polyline until none falls faster than `rate`
// per metre in either direction
function easeAlong(x: readonly number[], z: readonly number[], values: number[], rate: number): void {
    const pass = (from: number, to: number, step: number) => {
        for (let k = from; k !== to; k += step) {
            const dx = x[k] - x[k - step], dz = z[k] - z[k - step];
            const least = values[k - step] - rate * Math.sqrt(dx * dx + dz * dz);
            if (values[k] < least) values[k] = least;
        }
    };
    pass(1, values.length, 1);
    pass(values.length - 2, -1, -1);
}

// One corridor polyline per chain: the samples of its edges in chain order
// (the joint sample once), with per-vertex height, flat half widths, walls
// and surface. Left and right swap on edges walked against their direction.
export function corridorLine(net: RoadNetwork, chain: RoadChain, heights: Map<string, Float64Array>): CorridorLine {
    const x: number[] = [], z: number[] = [], y: number[] = [];
    const halfLeft: number[] = [], halfRight: number[] = [];
    const wallLeft: number[] = [], wallRight: number[] = [];
    const surface: number[] = [], surfaceHalf: number[] = [];
    const run: number[] = [], bankSurface: number[] = [];
    chain.parts.forEach((part, p) => {
        const edge = net.edges[part.edge];
        const ys = heights.get(edge.id)!;
        const flat = flatHalfWidths(edge.profile);
        const wallHalfLeft = edge.halfWidth + edge.profile.sidewalk.left + edge.profile.shoulder + WALL_FLAT_EXTRA;
        const wallHalfRight = edge.halfWidth + edge.profile.sidewalk.right + edge.profile.shoulder + WALL_FLAT_EXTRA;
        const walls = edge.def.walls ?? [];
        const leftWalls = walls.filter(w => w.side === (part.reversed ? 'right' : 'left'));
        const rightWalls = walls.filter(w => w.side === (part.reversed ? 'left' : 'right'));
        const n = edge.samples.length;
        for (let i = p === 0 ? 0 : 1; i < n; i++) {
            const k = part.reversed ? n - 1 - i : i;
            const sample = edge.samples[k];
            const wLeft = inRanges(leftWalls, edge, sample.s) ? 1 : 0;
            const wRight = inRanges(rightWalls, edge, sample.s) ? 1 : 0;
            const fLeft = part.reversed ? flat.right : flat.left;
            const fRight = part.reversed ? flat.left : flat.right;
            const eLeft = part.reversed ? wallHalfRight : wallHalfLeft;
            const eRight = part.reversed ? wallHalfLeft : wallHalfRight;
            x.push(sample.x); z.push(sample.z); y.push(ys[k]);
            // Clamp flat margin to road + sidewalk + shoulder on walled sides so
            // the poured retaining wall face drops cleanly into natural ground.
            halfLeft.push(wLeft ? Math.min(fLeft, eLeft) : fLeft);
            halfRight.push(wRight ? Math.min(fRight, eRight) : fRight);
            wallLeft.push(wLeft);
            wallRight.push(wRight);
            surface.push(SURFACE[edge.profile.surface]);
            // Drivable width + 1 m (8.1)
            surfaceHalf.push(edge.halfWidth + 1);
            const bank = edge.profile.bank;
            run.push(bank?.run ?? EMBANKMENT_RUN);
            bankSurface.push(bank?.surface ? SURFACE[bank.surface] : -1);
        }
    });
    // Where edges with a bank of their own meet, the gentler bank runs on
    // into the next edge and steepens there gradually
    if (chain.parts.some(part => net.edges[part.edge].profile.bank)) {
        const grade = run.map(r => -1 / r);
        easeAlong(x, z, grade, BANK_TWIST);
        grade.forEach((g, k) => { run[k] = -1 / g; });
    }
    return { x, z, y, halfLeft, halfRight, wallLeft, wallRight, surface, surfaceHalf, run, bankSurface };
}

// Mean natural height over the grid points inside a polygon (its first
// vertex when it covers none)
export function areaMeanHeight(spec: GridSpec, natural: Float64Array, polygon: readonly (readonly [number, number])[]): number {
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    for (const [x, z] of polygon) {
        minX = Math.min(minX, x); maxX = Math.max(maxX, x);
        minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
    }
    let sum = 0, count = 0;
    const i0 = Math.max(0, Math.ceil((minX - spec.originX) / spec.cellSize));
    const i1 = Math.min(spec.cols - 1, Math.floor((maxX - spec.originX) / spec.cellSize));
    const j0 = Math.max(0, Math.ceil((minZ - spec.originZ) / spec.cellSize));
    const j1 = Math.min(spec.rows - 1, Math.floor((maxZ - spec.originZ) / spec.cellSize));
    for (let j = j0; j <= j1; j++) {
        for (let i = i0; i <= i1; i++) {
            if (pointInPolygon(polygon, spec.originX + i * spec.cellSize, spec.originZ + j * spec.cellSize)) {
                sum += natural[j * spec.cols + i];
                count++;
            }
        }
    }
    return count ? sum / count : sampleGrid(spec, natural, polygon[0][0], polygon[0][1]);
}

// The cliffs' height variation and the views (baseTerrain.ts) stay off the
// roads' centre lines and the areas without a fixed height. A road's
// profile samples the natural ground on its centre line only (bilinear on
// the 2 m grid): no variation within KEEP_ROAD_NEAR m of it, all of it from
// KEEP_ROAD_FAR m on (the corridor's flat zone and embankments shape the
// ground beside it as ever). An area without `y` takes the mean of the
// ground inside: none within KEEP_AREA_NEAR m of it, all from
// KEEP_AREA_FAR m on; an area with `y` stays at it whatever the ground.
export const KEEP_ROAD_NEAR = 3;
export const KEEP_ROAD_FAR = 6;
export const KEEP_AREA_NEAR = 6;
export const KEEP_AREA_FAR = 22;
// Beside a road or connected area, embankments fill even on a cliff face,
// tapering smoothly from FILL_ROAD_NEAR to FILL_ROAD_FAR m beyond the flat zone
export const FILL_ROAD_CLEAR = 8;
export const FILL_ROAD_NEAR = 2;
export const FILL_ROAD_FAR = 14;
// Unconnected decks/overlooks taper fill over this many m beyond FLAT_MARGIN
// so a cliff face right below the deck keeps its steep natural drop without a 1-cell shear
export const FILL_UNCONNECTED_AREA_FAR = 4;
// Cliff face weight ramp: full fill below CLIFF_NO_FILL_LO, zero fill above CLIFF_NO_FILL_HI
export const CLIFF_NO_FILL = 0.5;
export const CLIFF_NO_FILL_LO = 0.15;
export const CLIFF_NO_FILL_HI = 0.6;
// Flat pad collars and embankment slopes for landmarks, heroProps, billboards, jump ramps
export const LANDMARK_PAD_MARGIN = 2.5;
export const HERO_PROP_PAD_MARGIN = 3;
export const BILLBOARD_PAD_MARGIN = 2.5;
export const RAMP_APPROACH_PAD = 10;
export const RAMP_PAD_MARGIN = 3;
export const PAD_EMBANKMENT_RUN = 1.2;
export const RAMP_EMBANKMENT_RUN = 1.5;
// Behind the pad the ground leads up to it over this many m, fading out over
// RAMP_RUN_UP_SIDE m beside it. On its own the pad ended in an edge of up to
// 43 % that threw a car off line right before the ramp
export const RAMP_RUN_UP = 24;
export const RAMP_RUN_UP_SIDE = 6;

// Smooth fill-retention weight (0..1) beside a road's flat zone: 1 near the road, 0 beyond FILL_ROAD_FAR
function roadFillKeep(net: RoadNetwork, x: number, z: number): number {
    const hit = nearestRoad(net, x, z, net.maxHalfWidth + 8 + FILL_ROAD_FAR);
    if (!hit) return 0;
    const flat = flatHalfWidths(hit.edge.profile);
    const beyond = hit.distance - Math.max(flat.left, flat.right);
    if (beyond <= FILL_ROAD_NEAR) return 1;
    if (beyond >= FILL_ROAD_FAR) return 0;
    return 1 - smoothstep((beyond - FILL_ROAD_NEAR) / (FILL_ROAD_FAR - FILL_ROAD_NEAR));
}

// Smooth fill-retention weight (0..1) beside an unwalled area's flat zone
function areaFillKeep(net: RoadNetwork, x: number, z: number): number {
    let keep = 0;
    for (const area of net.areas) {
        if (area.walls) continue;
        const edgeDist = pointInPolygon(area.polygon, x, z) ? 0 : polygonEdgeDistance(area.polygon, x, z);
        const beyond = edgeDist - FLAT_MARGIN;
        if (beyond <= 0) return 1;
        if (area.connects.length > 0) {
            if (beyond < FILL_ROAD_FAR) {
                const w = beyond <= FILL_ROAD_NEAR ? 1 : 1 - smoothstep((beyond - FILL_ROAD_NEAR) / (FILL_ROAD_FAR - FILL_ROAD_NEAR));
                if (w > keep) keep = w;
            }
        } else if (beyond < FILL_UNCONNECTED_AREA_FAR) {
            const w = 1 - smoothstep(beyond / FILL_UNCONNECTED_AREA_FAR);
            if (w > keep) keep = w;
        }
    }
    return keep;
}

// Whether all four corners of a box already sit inside an existing flat road area
function boxInsideAnyArea(net: RoadNetwork, box: OBox): boolean {
    const corners = boxCorners(box, 0);
    for (const area of net.areas) {
        if (corners.every(([cx, cz]) => pointInPolygon(area.polygon, cx, cz))) return true;
    }
    return false;
}

// Whether the center of a box sits on a walled area (pier, quay) where pads must not spill into sea
function onWalledArea(net: RoadNetwork, x: number, z: number): boolean {
    for (const area of net.areas) {
        if (area.walls && pointInPolygon(area.polygon, x, z)) return true;
    }
    return false;
}

function bakeStructurePads(
    shaper: TerrainShaper,
    net: RoadNetwork,
    pois: PoisFile | undefined,
    discoveries: DiscoveriesFile | undefined
): void {
    // 1. Mesh landmarks (harbor-light, old-barn, cannery, water-tower, etc.)
    for (const landmark of pois?.landmarks ?? []) {
        const piece = LANDMARK_PIECES[landmark.kind];
        if (!piece) continue;
        if (landmark.area) {
            const area = net.areas.find(a => a.id === landmark.area);
            if (area) continue;
        }
        if (onWalledArea(net, landmark.x, landmark.z)) continue;
        const [ux, uz] = yawAxis(landmark.yaw ?? 0);
        const box = placementBox(placeByCentre(piece, landmark.x, landmark.z, ux, uz));
        if (boxInsideAnyArea(net, box)) continue;
        const targetY = shaper.padTargetY(box, LANDMARK_PAD_MARGIN, shaper.sampleShaped(landmark.x, landmark.z));
        shaper.addPad(box, targetY, LANDMARK_PAD_MARGIN, PAD_EMBANKMENT_RUN, true);
    }

    // 2. Non-boat heroProps (rotated footprint from manifest + flat collar)
    for (const prop of discoveries?.heroProps ?? []) {
        if (prop.model === 'lmf_sailboat_ijsselmeer') continue;
        if (onWalledArea(net, prop.x, prop.z)) continue;
        const box = heroPropFootprintBox(prop);
        if (boxInsideAnyArea(net, box)) continue;
        const targetY = shaper.padTargetY(box, HERO_PROP_PAD_MARGIN, shaper.sampleShaped(prop.x, prop.z));
        shaper.addPad(box, targetY, HERO_PROP_PAD_MARGIN, PAD_EMBANKMENT_RUN, true);
    }

    // 3. Standalone roadside/gantry billboards (skip paired, arch-mounted, wall signs)
    //    and off-road ground decals so painted grids sit flat without terrain poke
    if (discoveries) {
        const { pairedIds, mountedOnArchIds } = classifyMountedBillboards(discoveries.heroProps, discoveries.billboards);
        for (const b of discoveries.billboards) {
            if (b.kind === 'wall' || pairedIds.has(b.id) || mountedOnArchIds.has(b.id)) continue;
            if (onWalledArea(net, b.x, b.z)) continue;
            if (b.kind === 'decal') {
                const [ux, uz] = yawAxis(b.yaw);
                const box: OBox = { x: b.x, z: b.z, hw: b.width / 2, hd: b.height / 2, ux, uz };
                if (boxInsideAnyArea(net, box)) continue;
                const targetY = shaper.padTargetY(box, 2, shaper.sampleShaped(b.x, b.z));
                shaper.addPad(box, targetY, 2, RAMP_EMBANKMENT_RUN, true);
                continue;
            }
            const box = billboardStandFootprintBox(b);
            if (boxInsideAnyArea(net, box)) continue;
            const targetY = shaper.padTargetY(box, BILLBOARD_PAD_MARGIN, shaper.sampleShaped(b.x, b.z));
            shaper.addPad(box, targetY, BILLBOARD_PAD_MARGIN, PAD_EMBANKMENT_RUN, true);
        }
    }

    // 4. Free-roam jump ramps (+ 10 m flat approach behind rear edge)
    for (const jump of pois?.jumps ?? []) {
        if (onWalledArea(net, jump.x, jump.z)) continue;
        const yaw = snapYaw(jump.yaw, AXIS_SNAP);
        const [ux, uz] = yawAxis(yaw);
        const shift = RAMP_APPROACH_PAD / 2;
        const box: OBox = {
            x: jump.x - ux * shift,
            z: jump.z - uz * shift,
            hw: jump.width / 2,
            hd: jump.length / 2 + shift,
            ux, uz
        };
        if (boxInsideAnyArea(net, box)) continue;
        // On a road, yieldToExisting preserves the road's own flat zone without conflicts;
        // off-road, the entire ramp + 10 m approach flattens cleanly to ramp center height,
        // or to the road's where the approach starts on one
        const rear = jump.length / 2 + RAMP_APPROACH_PAD + RAMP_PAD_MARGIN;
        const rx = jump.x - ux * rear, rz = jump.z - uz * rear;
        const preferredY = shaper.flatY(rx, rz) ?? shaper.sampleShaped(jump.x, jump.z);
        const targetY = shaper.padTargetY(box, RAMP_PAD_MARGIN, preferredY);
        // First: it looks for a road on the way, and the pad is a flat zone too
        shaper.addRunUp(rx, rz, ux, uz, targetY, jump.width / 2 + RAMP_PAD_MARGIN, RAMP_RUN_UP, RAMP_RUN_UP_SIDE);
        shaper.addPad(box, targetY, RAMP_PAD_MARGIN, RAMP_EMBANKMENT_RUN, true, true);
    }
}

export function terrainKeep(net: RoadNetwork): KeepWeight {
    return (x, z) => {
        let keep = 1;
        const hit = nearestRoad(net, x, z, KEEP_ROAD_FAR);
        if (hit) keep = smoothstep((hit.distance - KEEP_ROAD_NEAR) / (KEEP_ROAD_FAR - KEEP_ROAD_NEAR));
        for (const area of net.areas) {
            if (area.y !== undefined) continue;
            const d = pointInPolygon(area.polygon, x, z) ? 0 : polygonEdgeDistance(area.polygon, x, z);
            keep = Math.min(keep, smoothstep((d - KEEP_AREA_NEAR) / (KEEP_AREA_FAR - KEEP_AREA_NEAR)));
        }
        return keep;
    };
}

export function bakeTerrain(input: BakeInput): BakeResult {
    const { spec, base, map, zones: zoneFile } = input;
    const timings: Record<string, number> = {};
    let t0 = performance.now();
    const lap = (name: string) => { const t = performance.now(); timings[name] = Math.round(t - t0); t0 = t; };

    const net = buildRoadNetwork(input.roads);
    lap('network');

    // 1. Natural ground
    const keep = terrainKeep(net);
    const n = spec.cols * spec.rows;
    const natural = new Float64Array(n);
    const coast = new Float64Array(n);
    // Smooth no-fill weights (0..1) on cliff faces and the sea at their foot,
    // exempted smoothly beside roads and areas so cliff vistas never produce 1-cell shears
    const noFill = new Float64Array(n);
    for (let j = 0; j < spec.rows; j++) {
        const z = spec.originZ + j * spec.cellSize;
        for (let i = 0; i < spec.cols; i++) {
            const x = spec.originX + i * spec.cellSize;
            const sample = baseSample(base, x, z, keep);
            const k = j * spec.cols + i;
            natural[k] = sample.height;
            coast[k] = sample.coast;
            if (sample.cliff > CLIFF_NO_FILL_LO) {
                const cliffW = smoothstep((sample.cliff - CLIFF_NO_FILL_LO) / (CLIFF_NO_FILL_HI - CLIFF_NO_FILL_LO));
                const keepFill = Math.max(roadFillKeep(net, x, z), areaFillKeep(net, x, z));
                noFill[k] = cliffW * (1 - keepFill);
            }
        }
    }
    lap('natural');

    // 2. Area heights (fixed, or the mean natural ground inside) and road
    // profiles
    const areaHeights = net.areas.map(area => area.y ?? areaMeanHeight(spec, natural, area.polygon));
    const { heights: edgeHeights, chains, reports } = roadProfiles(net, spec, natural, areaHeights);
    lap('profiles');

    // 3. Corridors, areas, and flat pads under landmarks, heroProps, billboards & ramps
    const shaper = new TerrainShaper(spec, natural);
    for (const chain of chains) shaper.addLine(corridorLine(net, chain, edgeHeights));
    // A solid area is a block on the ground as it is: raised to its top, the
    // 2 m grid would fold at its walls
    net.areas.forEach((area, i) => {
        if (area.solid) return;
        shaper.addArea({
            polygon: area.polygon, y: areaHeights[i], margin: FLAT_MARGIN,
            walls: area.walls ?? false, surface: SURFACE[area.surface]
        });
    });
    if (input.pois || input.discoveries) {
        bakeStructurePads(shaper, net, input.pois, input.discoveries);
    }
    const { heights, conflicts, conflictMask } = shaper.finish(noFill);
    lap('corridors');

    // 4. Surfaces
    const surface = new Uint8Array(n);
    const surfaceCounts: Record<string, number> = {};
    const rockSlope = base.rockSlope ?? ROCK_SLOPE;
    const names = Object.keys(SURFACE) as (keyof typeof SURFACE)[];
    // A bank is paved only where the 2 m terrain mesh follows it, not in the
    // creases where another road's slope meets it
    const twisted = (i: number, j: number): boolean => {
        for (let b = Math.max(0, j - 1); b <= Math.min(spec.rows - 2, j); b++) {
            for (let a = Math.max(0, i - 1); a <= Math.min(spec.cols - 2, i); a++) {
                const k = b * spec.cols + a;
                if (Math.abs(heights[k] + heights[k + spec.cols + 1] - heights[k + 1] - heights[k + spec.cols]) > BANK_MAX_TWIST) return true;
            }
        }
        return false;
    };
    const blocks = net.areas.filter(area => area.solid);
    for (let j = 0; j < spec.rows; j++) {
        for (let i = 0; i < spec.cols; i++) {
            const k = j * spec.cols + i;
            let id = shaper.surface[k];
            const x = spec.originX + i * spec.cellSize, z = spec.originZ + j * spec.cellSize;
            if (id < 0 && !twisted(i, j)) id = shaper.bankSurface(k);
            for (const area of blocks) if (pointInPolygon(area.polygon, x, z)) id = SURFACE[area.surface];
            if (id < 0) {
                const h = heights[k];
                const i0 = Math.max(0, i - 1), i1 = Math.min(spec.cols - 1, i + 1);
                const j0 = Math.max(0, j - 1), j1 = Math.min(spec.rows - 1, j + 1);
                const gx = (heights[j * spec.cols + i1] - heights[j * spec.cols + i0]) / ((i1 - i0) * spec.cellSize);
                const gz = (heights[j1 * spec.cols + i] - heights[j0 * spec.cols + i]) / ((j1 - j0) * spec.cellSize);
                const region = regionSurface(base, x, z);
                if (h < spec.waterLevel - WATER_SURFACE_DEPTH) id = SURFACE.water;
                else if (coast[k] < base.beach.width && h < spec.waterLevel + WET_SAND_HEIGHT) id = SURFACE.wetSand;
                else if (region) id = SURFACE[region];
                else if (gx * gx + gz * gz > rockSlope * rockSlope) id = SURFACE.rock;
                else if (coast[k] < base.beach.width && h < base.beach.top + BEACH_SAND_MARGIN) id = SURFACE.sand;
                else id = SURFACE.grass;
            }
            surface[k] = id;
            surfaceCounts[names[id]] = (surfaceCounts[names[id]] ?? 0) + 1;
        }
    }
    lap('surfaces');

    // 5. Zones (8 m cells, sampled at the cell centre; later polygons win)
    const zc = zoneCols(spec), zr = zoneRows(spec);
    const zones = new Uint8Array(zc * zr).fill(ZONE.wild);
    for (let j = 0; j < zr; j++) {
        const z = spec.originZ + (j + 0.5) * spec.zoneCell;
        for (let i = 0; i < zc; i++) {
            const x = spec.originX + (i + 0.5) * spec.zoneCell;
            for (const zone of zoneFile.zones) if (pointInPolygon(zone.polygon, x, z)) zones[j * zc + i] = ZONE[zone.zone];
        }
    }
    lap('zones');

    const q = new Uint16Array(n);
    let minHeight = Infinity, maxHeight = -Infinity;
    for (let k = 0; k < n; k++) {
        q[k] = quantizeHeight(spec, heights[k]);
        minHeight = Math.min(minHeight, heights[k]);
        maxHeight = Math.max(maxHeight, heights[k]);
    }
    const heightfield: Heightfield = {
        spec, q, surface, zones, mapVersion: map.mapVersion, sourceHash: input.sourceHash
    };
    const bytes = encodeHeightfield(heightfield);
    lap('encode');

    // Steepest baked grade along the roads (checks profile and flattening)
    const maxBakedGrade = { edge: '', grade: 0 };
    for (const edge of net.edges) {
        let prev = sampleGrid(spec, heights, edge.samples[0].x, edge.samples[0].z);
        for (let k = 1; k < edge.samples.length; k++) {
            const h = sampleGrid(spec, heights, edge.samples[k].x, edge.samples[k].z);
            const grade = Math.abs(h - prev) / (edge.samples[k].s - edge.samples[k - 1].s);
            if (grade > maxBakedGrade.grade) { maxBakedGrade.grade = grade; maxBakedGrade.edge = edge.id; }
            prev = h;
        }
    }

    let roadLength = 0;
    for (const edge of net.edges) roadLength += edge.length;
    return {
        heightfield, bytes, network: net, edgeHeights, heights, conflictMask,
        report: {
            edges: net.edges.length,
            nodes: net.nodes.length,
            areas: net.areas.length,
            roadLength,
            minHeight, maxHeight,
            conflicts,
            infeasibleChains: reports.filter(c => c.infeasible > 0.01),
            unroundedChains: reports.filter(c => c.unrounded > 0),
            maxBakedGrade,
            networkIssues: net.issues,
            surfaceCounts,
            timings
        }
    };
}
