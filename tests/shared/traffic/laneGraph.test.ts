import { describe, expect, it } from 'vitest';
import { nearestRoad, roadSurfaceIdAt } from '../../../src/shared/map/roadNetwork.js';
import { FLAT_TERRAIN } from '../../../src/shared/sim/scenarios.js';
import { buildLaneGraph, laneOffsets, type Lane } from '../../../src/shared/traffic/laneGraph.js';
import { createSimWorld } from '../../../src/shared/world/colliders.js';
import { edge, network, node, PROFILE } from '../map/fixtures.js';
import { crossing, curveOf, flatWorld, graphOf, laneOf, MAPS, mapGraph, straightRoad } from './helpers.js';

// The lanes traffic drives on (docs/sim-v3-design.md, 5)

const G = 9.81;

// Curvature at point k from the circle through the points four apart (8 m),
// independent of the graph's own bookkeeping
function bend(l: Lane, k: number): number {
    const a = Math.max(0, k - 2), c = Math.min(l.count - 1, k + 2), b = (a + c) >> 1;
    const abx = l.x[b] - l.x[a], abz = l.z[b] - l.z[a], bcx = l.x[c] - l.x[b], bcz = l.z[c] - l.z[b];
    const product = Math.hypot(abx, abz) * Math.hypot(bcx, bcz) * Math.hypot(l.x[c] - l.x[a], l.z[c] - l.z[a]);
    return product > 0 ? 2 * Math.abs(abx * bcz - abz * bcx) / product : 0;
}

describe.each(MAPS)('lane graph of %s', id => {
    it('keeps every road lane on its road, right of the centre line', () => {
        const { net, graph } = mapGraph(id);
        for (const lane of graph.lanes) {
            if (lane.kind !== 'road') continue;
            const edge = net.edges[lane.edge];
            for (let k = 0; k < lane.count; k += 3) {
                expect(roadSurfaceIdAt(net, lane.x[k], lane.z[k])).toBeGreaterThanOrEqual(0);
                // The sample of the edge's centre line next to the point
                let best = edge.samples[0], d = Infinity;
                for (const p of edge.samples) {
                    const q = Math.hypot(p.x - lane.x[k], p.z - lane.z[k]);
                    if (q < d) { d = q; best = p; }
                }
                // Half a car (0.9 m) stays on the road
                expect(d, `${edge.id} at ${k}`).toBeLessThan(edge.halfWidth - 0.85);
                // The centre line is on the left of the way the lane goes
                const toCentre = (best.x - lane.x[k]) * lane.tz[k] - (best.z - lane.z[k]) * lane.tx[k];
                expect(toCentre, `${edge.id} at ${k}`).toBeGreaterThan(0.8);
                // ... and the lane runs along the road
                const along = (lane.tx[k] * best.tx + lane.tz[k] * best.tz) * (lane.forward ? 1 : -1);
                expect(along).toBeGreaterThan(0.95);
            }
        }
    });

    it('joins every lane smoothly to the next, or ends it on purpose', () => {
        const { graph } = mapGraph(id);
        for (const lane of graph.lanes) {
            expect(lane.end).toBe(lane.next.length === 0);
            // A car on a lane it can stay on always finds another such lane
            if (lane.through) expect(lane.next.some(i => graph.lanes[i].through)).toBe(true);
            const last = lane.count - 1;
            for (const i of lane.next) {
                const next = graph.lanes[i];
                expect(Math.hypot(next.x[0] - lane.x[last], next.z[0] - lane.z[last])).toBeLessThan(0.31);
                expect(next.tx[0] * lane.tx[last] + next.tz[0] * lane.tz[last]).toBeGreaterThan(0.998);
            }
            for (let k = 1; k < lane.count; k++) {
                const gap = lane.s[k] - lane.s[k - 1];
                expect(gap).toBeGreaterThan(1);
                expect(gap).toBeLessThan(3);
            }
        }
    });

    it('leads the curves over the junctions, not over the corners behind them', () => {
        const { net, graph } = mapGraph(id);
        for (const lane of graph.lanes) {
            if (lane.kind !== 'junction') continue;
            const at = net.nodes[lane.node], last = lane.count - 1;
            const reach = Math.max(Math.hypot(lane.x[0] - at.x, lane.z[0] - at.z), Math.hypot(lane.x[last] - at.x, lane.z[last] - at.z));
            for (let k = 0; k < lane.count; k++) {
                expect(Math.hypot(lane.x[k] - at.x, lane.z[k] - at.z)).toBeLessThanOrEqual(reach + 0.01);
                if (roadSurfaceIdAt(net, lane.x[k], lane.z[k]) >= 0) continue;
                // Off the strips only on the paved fillet in the corner: the
                // widest one today lies 4.2 m off
                const road = nearestRoad(net, lane.x[k], lane.z[k], 60)!;
                expect(road.distance - road.edge.halfWidth, `${at.id} at ${k}`).toBeLessThan(5);
            }
        }
    });

    it('plans no bend with more than 0.35 g sideways, and slows down in time', () => {
        const { graph } = mapGraph(id);
        for (const lane of graph.lanes) {
            for (let k = 0; k < lane.count; k++) {
                const v = lane.speed[k];
                expect(v).toBeGreaterThan(0);
                expect(v * 3.6).toBeLessThanOrEqual(90);
                // 2 m/s is the slowest a lane asks for, whatever the bend
                if (v > 2) expect(v * v * bend(lane, k)).toBeLessThanOrEqual(0.351 * G);
                // Braking at 0.25 g at most from point to point
                if (k > 0) expect((lane.speed[k - 1] ** 2 - v * v) / (2 * (lane.s[k] - lane.s[k - 1]))).toBeLessThan(0.25 * G);
            }
        }
    });

    it('opens most roads without ramps to traffic', () => {
        const { net, graph } = mapGraph(id);
        const km = (lanes: Lane[]) => lanes.reduce((sum, l) => sum + l.length, 0) / 1000;
        const through = km(graph.lanes.filter(l => l.kind === 'road' && l.through));
        const all = net.edges.reduce((sum, e) => sum + e.length * (e.profile.lanes[0] + e.profile.lanes[1]), 0) / 1000;
        // The stunt map has a jump on every second road
        expect(through / all).toBeGreaterThan(id === 'stunt-forge' ? 0.35 : 0.65);
        expect(through).toBeGreaterThan(3);
    });

    it('leaves no lane under a ramp, in a wall or in the water', () => {
        const { world, graph } = mapGraph(id);
        for (const lane of graph.lanes) {
            for (let k = 0; k < lane.count; k++) {
                const x = lane.x[k], z = lane.z[k], ground = world.groundHeight(x, z);
                expect(world.rampAt(x, z)).toBe(-1);
                expect(ground).toBeGreaterThanOrEqual(world.waterLevel - 0.1);
                const count = world.grid.query(x - 1, z - 1, x + 1, z + 1, world.queryBuffer);
                for (let i = 0; i < count; i++) {
                    const c = world.colliders[world.queryBuffer[i]];
                    if (c.kind !== 'circle' || c.base + c.top < ground + 0.3 || c.base > ground + 2) continue;
                    expect(Math.hypot(x - c.x, z - c.z)).toBeGreaterThan(c.r + 1);
                }
            }
        }
    });
});

describe('laneOffsets', () => {
    it('puts one lane per direction in the middle of its half', () => {
        expect(laneOffsets(PROFILE, true)).toEqual([2.5]);
        expect(laneOffsets(PROFILE, false)).toEqual([2.5]);
    });

    it('splits the half between two lanes, and leaves the parked cars their strip', () => {
        const wide = { ...PROFILE, width: 14, lanes: [2, 2] as [number, number] };
        expect(laneOffsets(wide, true)).toEqual([1.75, 5.25]);
        const parking = { ...PROFILE, width: 12, markings: { ...PROFILE.markings, parking: 'parallel' as const } };
        // 6 m half less 2.2 m of parking: the middle of 3.8 m
        expect(laneOffsets(parking, true)[0]).toBeCloseTo(1.9, 9);
    });

    it('drives in the middle of a one-way road and never against it', () => {
        expect(laneOffsets({ ...PROFILE, lanes: [1, 1] }, true, true)).toEqual([0]);
        expect(laneOffsets(PROFILE, false, true)).toEqual([]);
    });

    it('sends no traffic where two cars do not fit past each other', () => {
        expect(laneOffsets({ ...PROFILE, width: 5 }, true)).toEqual([]);
        expect(laneOffsets({ ...PROFILE, width: 5, lanes: [1, 0] }, true)).toEqual([0]);
    });
});

describe('roads without traffic', () => {
    it('gives a road tagged noTraffic no lanes, and leads nobody into it', () => {
        const { net, graph } = mapGraph('bulli-bay');
        const tagged = new Set(net.edges.filter(e => e.def.tags?.includes('noTraffic')).map(e => e.index));
        expect([...tagged].map(i => net.edges[i].id)).toEqual(expect.arrayContaining(['channel-1', 'runway-1', 'quarry-haul']));
        expect(graph.lanes.filter(lane => tagged.has(lane.edge)).map(lane => net.edges[lane.edge].id)).toEqual([]);
        // The boulevard goes on past the mouth of the channel
        const ocean = graph.lanes.filter(lane => lane.kind === 'road' && net.edges[lane.edge].id === 'ocean-6');
        expect(ocean.length).toBeGreaterThan(0);
        for (const lane of ocean) expect(lane.through).toBe(true);
    });
});

describe('junctions', () => {
    it('offers every way but the way back', () => {
        const { net, graph } = graphOf(crossing());
        const from = laneOf(net, graph, 'west');
        const ends = from.next.map(i => graph.lanes[graph.lanes[i].next[0]]).map(l => net.edges[l.edge].id).sort();
        expect(ends).toEqual(['east', 'north', 'south']);
        // Heading east: north is left, south is right
        expect(curveOf(graph, from, laneOf(net, graph, 'north', false)).turn).toBeCloseTo(Math.PI / 2, 2);
        expect(curveOf(graph, from, laneOf(net, graph, 'south')).turn).toBeCloseTo(-Math.PI / 2, 2);
    });

    it('knows which ways cross', () => {
        const { net, graph } = graphOf(crossing());
        const west = laneOf(net, graph, 'west'), east = laneOf(net, graph, 'east', false);
        const north = laneOf(net, graph, 'north');
        const eastward = curveOf(graph, west, laneOf(net, graph, 'east'));
        const westward = curveOf(graph, east, laneOf(net, graph, 'west', false));
        const southward = curveOf(graph, north, laneOf(net, graph, 'south'));
        // Coming from the east and turning left (south) cuts the way east
        const left = curveOf(graph, east, laneOf(net, graph, 'south'));
        expect(eastward.conflicts).not.toContain(westward.index);
        expect(eastward.conflicts).toContain(southward.index);
        expect(eastward.conflicts).toContain(left.index);
        expect(left.conflicts).toContain(eastward.index);
        // Two ways out of the same lane: those cars drive behind each other
        const right = curveOf(graph, west, laneOf(net, graph, 'south'));
        expect(eastward.conflicts).not.toContain(right.index);
    });

    it('lets the smaller road give way', () => {
        const { net, graph } = graphOf(crossing({ control: 'yield', ns: 'small' }));
        expect(laneOf(net, graph, 'west').control).toBe('free');
        expect(laneOf(net, graph, 'east', false).control).toBe('free');
        expect(laneOf(net, graph, 'north').control).toBe('yield');
        expect(laneOf(net, graph, 'south', false).control).toBe('yield');
    });

    it('stops everybody at an all-way stop, and only the side road at another', () => {
        const all = graphOf(crossing({ control: 'stop' }));
        expect(laneOf(all.net, all.graph, 'west').control).toBe('stop');
        expect(laneOf(all.net, all.graph, 'north').control).toBe('stop');
        const side = graphOf(crossing({ control: 'stop', ns: 'small' }));
        expect(laneOf(side.net, side.graph, 'west').control).toBe('free');
        expect(laneOf(side.net, side.graph, 'north').control).toBe('stop');
    });

    it('merges two lanes into one and splits them again', () => {
        const wide = { ...PROFILE, width: 14, lanes: [2, 2] as [number, number] };
        const { net, graph } = graphOf(network(
            [node('a', -200, 0), node('j', 0, 0, 'joint'), node('b', 200, 0)],
            [edge('wide', 'a', 'j', [], { profile: 'wide' }), edge('narrow', 'j', 'b')],
            { profiles: { road: PROFILE, wide } }
        ));
        const into = laneOf(net, graph, 'narrow').index;
        for (const place of [0, 1]) {
            const ways = laneOf(net, graph, 'wide', true, place).next.flatMap(i => graph.lanes[i].next);
            expect(ways).toEqual([into]);
        }
        const back = laneOf(net, graph, 'narrow', false).next.flatMap(i => graph.lanes[i].next);
        expect(back.sort()).toEqual([laneOf(net, graph, 'wide', false, 0).index, laneOf(net, graph, 'wide', false, 1).index].sort());
    });
});

// Metres between the pickup on a lane and the nearest of some posts: circles of
// 1.4 m, 1.1 m before and behind its middle (vehicleClasses.ts), every 25 cm
function hullRoom(lane: Lane, posts: { x: number; z: number; r: number }[]): number {
    let room = Infinity;
    for (let k = 1; k < lane.count; k++) for (let t = 0; t < 1; t += 0.125) {
        const x = lane.x[k - 1] + t * (lane.x[k] - lane.x[k - 1]), z = lane.z[k - 1] + t * (lane.z[k] - lane.z[k - 1]);
        const yaw = Math.atan2(lane.x[k] - lane.x[k - 1], lane.z[k] - lane.z[k - 1]);
        for (const p of posts) for (const end of [-1.1, 1.1]) {
            room = Math.min(room, Math.hypot(x + end * Math.sin(yaw) - p.x, z + end * Math.cos(yaw) - p.z) - p.r - 1.4);
        }
    }
    return room;
}

describe('dead ends', () => {
    it('ends the lane where there is no room to turn', () => {
        const { net, graph } = graphOf(straightRoad(), flatWorld());
        const lane = laneOf(net, graph, 'main');
        expect(lane.end).toBe(true);
        expect(lane.through).toBe(false);
    });

    it('turns round on a paved lot, and not when something stands on it', () => {
        const file = { ...straightRoad(), areas: [{
            id: 'lot', surface: 'asphalt' as const, curb: false, connects: ['b'],
            polygon: [[598, -30], [660, -30], [660, 30], [598, 30]] as [number, number][]
        }] };
        const free = graphOf(file, flatWorld());
        const lane = laneOf(free.net, free.graph, 'main');
        const loop = free.graph.lanes[lane.next[0]];
        expect(loop.kind).toBe('turnaround');
        expect(loop.next).toEqual([laneOf(free.net, free.graph, 'main', false).index]);
        // Posts all over the lot, 7 m apart
        const posts = [-28, -21, -14, -7, 0, 7, 14, 21, 28].flatMap(z =>
            Array.from({ length: 8 }, (_, i) => ({ kind: 'circle' as const, x: 604 + 7 * i, z, r: 0.5, top: 3 })));
        const blocked = graphOf(file, flatWorld(posts));
        expect(laneOf(blocked.net, blocked.graph, 'main').end).toBe(true);
        // One row of them leaves a loop with room for the widest car
        const row = posts.filter(p => p.z === 0), world = flatWorld(row);
        const open = graphOf(file, world);
        const round = open.graph.lanes[laneOf(open.net, open.graph, 'main').next[0]];
        expect(round.kind).toBe('turnaround');
        expect(hullRoom(round, row)).toBeGreaterThan(0.55);
    });
});

describe('what a car cannot drive', () => {
    it('leaves out the lane with something on it, and only that one', () => {
        // The road runs east: the forward lane is south of the centre (+z)
        const { net, graph } = graphOf(straightRoad(), flatWorld([{ kind: 'circle', x: 300, z: 2.5, r: 0.4, top: 2 }]));
        expect(graph.closed.map(c => [net.edges[c.edge].id, c.forward])).toEqual([['main', true]]);
        expect(graph.lanes.map(l => l.forward)).toEqual([false]);
    });

    it('leaves room beside the widest car, and before its nose', () => {
        const lanes = (x: number, z: number) => graphOf(straightRoad(), flatWorld([{ kind: 'circle', x, z, r: 0.1, top: 2 }])).graph.lanes.map(l => l.forward);
        // The lane's middle is at z = 2.5, the pickup 2.8 m wide, and 20 cm
        // of room. Wherever along the lane the post stands
        for (let x = 300; x < 302; x += 0.25) {
            expect(lanes(x, 2.5 + 1.4 + 0.1 + 0.15)).toEqual([false]);
            expect(lanes(x, 2.5 + 1.4 + 0.1 + 0.25)).toEqual([true, false]);
        }
        // Behind the end of the road (x = 600), where the longest nose, the
        // Bulli's of 2.58 m, still gets to
        expect(lanes(600 + 2.58 + 0.1 + 0.15, 2.5)).toEqual([false]);
        expect(lanes(600 + 2.58 + 0.1 + 0.25, 2.5)).toEqual([true, false]);
    });

    it('leaves out the lane over a ramp, also a low one', () => {
        // 0.4 m high: no steeper than a hill, but a car takes off from it
        const ramp = { x: 300, z: 2.5, yaw: Math.PI / 2, width: 4, length: 8, height: 0.4 };
        const { graph } = graphOf(straightRoad(), createSimWorld({ ...FLAT_TERRAIN, size: 4000 }, [], [ramp]));
        expect(graph.lanes.map(l => l.forward)).toEqual([false]);
    });

    it('drives over what lies flat and past what stands beside the lane', () => {
        const { graph } = graphOf(straightRoad(), flatWorld([
            { kind: 'circle', x: 300, z: 2.5, r: 0.4, top: 0.15 },
            { kind: 'circle', x: 200, z: 5, r: 0.4, top: 2 }
        ]));
        expect(graph.closed).toEqual([]);
        expect(graph.lanes).toHaveLength(2);
    });

    it('builds the same graph again from the same data', () => {
        const { net, world, graph } = mapGraph('stunt-forge');
        const again = buildLaneGraph(net, world);
        expect(again.lanes.length).toBe(graph.lanes.length);
        again.lanes.forEach((lane, i) => {
            expect(lane.next).toEqual(graph.lanes[i].next);
            expect(lane.x).toEqual(graph.lanes[i].x);
        });
    });
});
