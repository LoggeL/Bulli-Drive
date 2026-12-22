import { describe, expect, it } from 'vitest';
import { mapFor } from '../../src/server/maps.js';
import { heightAt } from '../../src/shared/map/heightfield.js';
import { buildRoadNetwork, type RoadEdgeData } from '../../src/shared/map/roadNetwork.js';
import type { RoadArea } from '../../src/shared/map/roadSchema.js';
import {
    AREA_LIFT, AREA_MAX_EDGE, AREA_WALL_DEPTH, areaFrame, buildRoadGeometry, CENTRE_CODE, centreRuns, cornerCurve,
    CREST_STATION_STEP, edgeRuns, edgeStations, END_CODE, groundNormal, MAX_STATION_STEP, MeshArrays,
    RETAINING_WALL_MIN_DEPTH, RETAINING_WALL_THICKNESS, ROAD_FLAG, ROAD_LIFT, SIDEWALK_SKIRT_DEPTH, subdivideAreaMesh,
    triangulatePolygon
} from '../../src/client/world/roadGeometry.js';
import { edge, network, node, PROFILE } from '../shared/map/fixtures.js';

// The road meshes (src/client/world/roadGeometry.ts, docs/phase-3-design.md
// 5.4, 5.5 and 9) on hand-built networks: where the vertices lie, what the
// shader attributes say, how the junctions close. Expected values by hand.

const flat = () => 0;
const slope = (x: number, z: number) => 0.1 * x + 0.05 * z;

// Vertices of a mesh as objects
function vertices(mesh: MeshArrays) {
    const out = [];
    for (let v = 0; v < mesh.vertexCount; v++) {
        out.push({
            x: mesh.positions[v * 3], y: mesh.positions[v * 3 + 1], z: mesh.positions[v * 3 + 2],
            u: mesh.uvs[v * 2], s: mesh.uvs[v * 2 + 1],
            a: mesh.roadA.slice(v * 4, v * 4 + 4), b: mesh.roadB.slice(v * 4, v * 4 + 4)
        });
    }
    return out;
}

// Signed area (x-z) of all triangles, and whether each faces up
function triangles(mesh: MeshArrays): { area: number; allUp: boolean } {
    let area = 0, allUp = true;
    const P = mesh.positions;
    for (let t = 0; t < mesh.index.length; t += 3) {
        const [a, b, c] = mesh.index.slice(t, t + 3);
        const ux = P[b * 3] - P[a * 3], uz = P[b * 3 + 2] - P[a * 3 + 2];
        const vx = P[c * 3] - P[a * 3], vz = P[c * 3 + 2] - P[a * 3 + 2];
        const up = uz * vx - ux * vz;
        if (up <= 0) allUp = false;
        area += up / 2;
    }
    return { area, allUp };
}

describe('ground normals', () => {
    it('takes the ground normal from central differences: on a plane, its normalised gradient', () => {
        // y = 0.1 x - 0.2 z + 3: the normal (-0.1, 1, 0.2) normalised
        const l = Math.sqrt(0.01 + 1 + 0.04);
        const [nx, ny, nz] = groundNormal((x, z) => 0.1 * x - 0.2 * z + 3, 7, -3);
        expect(nx).toBeCloseTo(-0.1 / l, 12);
        expect(ny).toBeCloseTo(1 / l, 12);
        expect(nz).toBeCloseTo(0.2 / l, 12);
    });
});

describe('a straight road', () => {
    // 40 m along +x, 10 m wide, two dead ends
    const net = buildRoadNetwork(network([node('a', 0, 0), node('b', 40, 0)], [edge('ab', 'a', 'b')]));

    it('is a band of the profile\'s width with a centerline vertex on the ground, the lift above it', () => {
        const layers = buildRoadGeometry(net, slope);
        const ribbon = vertices(layers.asphalt);
        expect(ribbon.length).toBeGreaterThan(0);
        let centerCount = 0;
        for (const v of ribbon) {
            const absU = Math.abs(v.u);
            expect(absU < 1e-9 || Math.abs(absU - 5) < 1e-9).toBe(true);
            if (absU < 1e-9) centerCount++;
            // Left of +x is -z (north), across = +5 there
            expect(v.z).toBeCloseTo(-v.u, 9);
            expect(v.y).toBeCloseTo(slope(v.x, v.z) + ROAD_LIFT, 9);
        }
        expect(centerCount).toBeGreaterThan(0);
        // Area of the band: 40 × 10, every triangle facing up
        const { area, allUp } = triangles(layers.asphalt);
        expect(area).toBeCloseTo(400, 6);
        expect(allUp).toBe(true);
    });

    it('takes a station every 4 m on a flat straight and tightens to 2 m on crests and bumps', () => {
        expect(MAX_STATION_STEP).toBe(4);
        expect(CREST_STATION_STEP).toBe(2);
        expect(ROAD_LIFT).toBeCloseTo(0.035, 6);
        expect(edgeStations(net.edges[0], 0, 40)).toEqual([0, 4, 8, 12, 16, 20, 24, 28, 32, 36, 40]);
        expect(edgeStations(net.edges[0], 3.5, 10)).toEqual([3.5, 8, 10]);

        // Vertical crest parabola: y = -0.02 * (x - 20)^2 -> chord error over 4 m is 0.08 m > 0.008 m -> tightens to 2 m
        const crest = (x: number) => -0.02 * (x - 20) * (x - 20);
        const crestStations = edgeStations(net.edges[0], 0, 40, crest);
        for (let i = 1; i < crestStations.length; i++) {
            expect(crestStations[i] - crestStations[i - 1]).toBeLessThanOrEqual(CREST_STATION_STEP + 1e-6);
        }
    });

    it('carries the markings of its profile to the shader', () => {
        const v = vertices(buildRoadGeometry(net, flat).asphalt)[0];
        // Centre line dashed yellow, one lane each way, no flags; half width
        // 5, no stop line or crosswalk at dead ends, stations 0 to 40
        expect(v.a).toEqual([CENTRE_CODE.dashedYellow, 1, 1, 0]);
        expect(v.b).toEqual([5, 0, 0, 40]);
    });

    it('draws no sidewalk without one in the profile, and one at curb height with it', () => {
        expect(buildRoadGeometry(net, flat).walk.vertexCount).toBe(0);
        const walked = buildRoadNetwork(network([node('a', 0, 0), node('b', 40, 0)], [edge('ab', 'a', 'b')], {
            profiles: { road: { ...PROFILE, sidewalk: { left: 3, right: 0 }, curb: { left: true, right: false, height: 0.15 } } }
        }));
        const walk = vertices(buildRoadGeometry(walked, flat).walk);
        const tops = walk.filter(v => v.y > 0.1);
        expect(tops.length).toBeGreaterThan(0);
        for (const v of tops) {
            expect(v.y).toBeCloseTo(0.15, 9);
            // On the left (north) side, from the road edge 5 m out to 8 m
            expect(-v.z).toBeGreaterThanOrEqual(5 - 1e-9);
            expect(-v.z).toBeLessThanOrEqual(8 + 1e-9);
        }
        // The curb face at the road edge reaches from the road up to the top,
        // and the outer skirt reaches down to -SIDEWALK_SKIRT_DEPTH (-0.60 m)
        const face = walk.filter(v => Math.abs(v.z + 5) < 1e-9);
        expect(Math.min(...face.map(v => v.y))).toBeCloseTo(ROAD_LIFT, 9);
        const outerFace = walk.filter(v => Math.abs(v.z + 8) < 1e-9);
        expect(Math.min(...outerFace.map(v => v.y))).toBeCloseTo(-SIDEWALK_SKIRT_DEPTH, 9);
    });

    it('generates poured concrete retaining walls for edge.def.walls (laurel-court / cypress-court) and keeps walled sidewalks level', () => {
        const walled = buildRoadNetwork(network([node('a', 0, 0), node('b', 40, 0)], [
            { ...edge('ab', 'a', 'b'), walls: [{ side: 'left', from: 10, to: 30 }] }
        ], {
            profiles: { road: { ...PROFILE, sidewalk: { left: 1.5, right: 0 }, curb: { left: true, right: false, height: 0.15 } } }
        }));
        // Ground drops -2.2 m starting at z < -5.5 (straddling the left sidewalk's outer edge at z = -6.5,
        // matching the 2 m heightfield step on bulli-bay walled courts)
        const dropGround = (_x: number, z: number) => (z < -5.5 ? -2.2 : 0);
        const layers = buildRoadGeometry(walled, dropGround);
        const wallVerts = vertices(layers.concrete);
        expect(wallVerts.length).toBeGreaterThan(0);
        expect(Math.max(...wallVerts.map(v => v.y))).toBeCloseTo(0.15, 6);
        expect(Math.min(...wallVerts.map(v => v.y))).toBeLessThanOrEqual(-RETAINING_WALL_MIN_DEPTH);
        // Outer face of retaining wall sits at innerAcross (6.5 m) + RETAINING_WALL_THICKNESS (1.5 m) = 8.0 m
        expect(Math.min(...wallVerts.map(v => v.z))).toBeCloseTo(-(5 + 1.5 + RETAINING_WALL_THICKNESS), 6);

        // Walled sidewalk outer edge (z = -6.5, x in [10..30]) stays level with road centerline + curb (0.15 m),
        // rather than collapsing to dropGround (-2.2 + 0.15 = -2.05 m) behind the retaining wall coping.
        const walkTopOnWall = vertices(layers.walk).filter((v, idx) =>
            v.x >= 10 && v.x <= 30 && Math.abs(v.z + 6.5) < 1e-6 && layers.walk.normals[idx * 3 + 1] > 0.5
        );
        expect(walkTopOnWall.length).toBeGreaterThan(0);
        for (const v of walkTopOnWall) expect(v.y).toBeCloseTo(0.15, 6);

        // Verify Bulli Bay laurel-court and cypress-court produce concrete retaining wall geometry
        const bay = mapFor('bulli-bay');
        const bayLayers = buildRoadGeometry(bay.net, (x, z) => heightAt(bay.hf, x, z));
        const cypress = bay.net.edgeById.get('cypress-court')!;
        const pMid = cypress.samples[Math.floor(cypress.samples.length * 0.7)];
        const nearCypress = vertices(bayLayers.concrete).filter(v => Math.hypot(v.x - pMid.x, v.z - pMid.z) < 12);
        expect(nearCypress.length).toBeGreaterThan(8);
    });
});

describe('a centre line that is solid in bends (markings.bends)', () => {
    // 200 m straight along +x, a quarter circle of 60 m radius to the south
    // (94 m), 200 m along +z; the corner's points 15° apart
    const arc: [number, number][] = [0, 15, 30, 45, 60, 75, 90].map(deg => {
        const t = deg * Math.PI / 180;
        return [200 + 60 * Math.sin(t), 60 - 60 * Math.cos(t)];
    });
    const road = { ...edge('ab', 'a', 'b'), curve: { type: 'catmullRom' as const, points: [[100, 0] as [number, number], ...arc, [260, 160] as [number, number]] } };
    const build = (bends?: 'solid') => buildRoadNetwork(network([node('a', 0, 0), node('b', 260, 260)], [road], {
        profiles: { road: { ...PROFILE, markings: { center: 'dashedWhite', lanes: 'none', edges: true, ...(bends ? { bends } : {}) } } }
    }));

    it('changes from dashed to solid white at the bend and back after it, without a gap in the road', () => {
        const net = build('solid');
        const ribbon = vertices(buildRoadGeometry(net, flat).asphalt).filter(v => Math.abs(v.u) < 1e-9);
        const codes = ribbon.map(v => v.a[0]).filter((code, i, all) => code !== all[i - 1]);
        expect(codes).toEqual([CENTRE_CODE.dashedWhite, CENTRE_CODE.solidWhite, CENTRE_CODE.dashedWhite]);
        const solid = ribbon.filter(v => v.a[0] === CENTRE_CODE.solidWhite).map(v => v.s);
        // The arc runs from s = 200 to 294; the turn is measured 10 m either side
        expect(Math.min(...solid)).toBeGreaterThan(185);
        expect(Math.min(...solid)).toBeLessThan(205);
        expect(Math.max(...solid)).toBeGreaterThan(289);
        expect(Math.max(...solid)).toBeLessThan(310);
        // Same stations as without, the two at the cuts twice
        const plain = vertices(buildRoadGeometry(build(), flat).asphalt).filter(v => Math.abs(v.u) < 1e-9);
        expect([...new Set(ribbon.map(v => v.s))]).toEqual(plain.map(v => v.s));
        expect(ribbon).toHaveLength(plain.length + 2);
        expect(triangles(buildRoadGeometry(net, flat).asphalt)).toEqual(triangles(buildRoadGeometry(build(), flat).asphalt));
    });

    it('reads two bends close together as one, and leaves a kink too short for a line of its own dashed', () => {
        // Radius 60 m from s = 100 to 140 and 150 to 190, and for 6 m at 300
        const bends = [[100, 140], [150, 190], [300, 306]];
        const heading = (s: number) => bends.reduce((sum, [from, to]) => sum + (Math.min(to, Math.max(from, s)) - from) / 60, 0);
        const samples = Array.from({ length: 201 }, (_, i) => ({ s: 2 * i, x: 0, z: 0, tx: Math.cos(heading(2 * i)), tz: Math.sin(heading(2 * i)) }));
        const bendy = { samples, length: 400, profile: { markings: { center: 'dashedWhite', bends: 'solid' } } } as unknown as RoadEdgeData;
        const runs = centreRuns(bendy, Array.from({ length: 101 }, (_, i) => 4 * i));
        expect(runs.map(run => run.solid)).toEqual([false, true, false]);
        const [before, bend, after] = runs.map(run => [run.stations[0], run.stations.at(-1)!]);
        expect([before[0], before[1], after[0], after[1]]).toEqual([0, bend[0], bend[1], 400]);
        // Solid from where the turn over 20 m reaches 20 / 250 (4.8 m of the bend inside the window)
        expect(Math.abs(bend[0] - 94.8)).toBeLessThanOrEqual(4);
        expect(Math.abs(bend[1] - 195.2)).toBeLessThanOrEqual(4);
    });
});

describe('a junction', () => {
    // A cross of two 12 m roads at the origin, stop signs and crosswalks
    const profile = { ...PROFILE, width: 12, markings: { center: 'doubleYellow' as const, lanes: 'none' as const, edges: true } };
    const net = buildRoadNetwork(network([
        node('c', 0, 0, 'junction', { junction: { shape: 'auto', control: 'stop', crosswalks: true } }),
        node('e', 60, 0), node('w', -60, 0), node('n', 0, -60), node('s', 0, 60)
    ], [edge('ce', 'c', 'e'), edge('wc', 'w', 'c'), edge('cn', 'c', 'n'), edge('sc', 's', 'c')], { profiles: { road: profile } }));

    it('trims the roads at the trim radius (half the widest road + 2 m)', () => {
        const ce = net.edgeById.get('ce')!;
        const { start, end, runs } = edgeRuns(net, ce);
        expect(start).toBe(8);
        expect(end).toBe(60);
        expect(runs).toEqual([{ from: 8, to: 60 }]);
    });

    it('marks stop lines and crosswalks at the junction end only', () => {
        const layers = buildRoadGeometry(net, flat);
        const ce = vertices(layers.asphalt).filter(v => v.b[2] === 8 && v.x > 7);
        expect(ce.length).toBeGreaterThan(0);
        // Starts at the junction: start code stop + crosswalk, end code 0 (a dead end)
        expect(ce[0].b[1]).toBe(END_CODE.stop + END_CODE.crosswalk);
        expect(ce[0].a).toEqual([CENTRE_CODE.doubleYellow, 1, 1, ROAD_FLAG.edges]);
        // wc ends at the junction: end code 3 → 4 · 3
        const wc = vertices(layers.asphalt).find(v => v.x < -7 && v.b[2] === 0);
        expect(wc?.b[3]).toBeCloseTo(52, 6);
        expect(wc?.b[1]).toBe(4 * (END_CODE.stop + END_CODE.crosswalk));
    });

    it('closes the square between the trimmed ends with the fill', () => {
        const layers = buildRoadGeometry(net, flat);
        const { area, allUp } = triangles(layers.asphalt);
        expect(allUp).toBe(true);
        // Four ribbons of 52 × 12, the fill: the 16 × 16 square of the trim
        // radius minus four corners. Each corner curve runs from (8, 6) to
        // (6, 8) round the control (6, 6): outside the fill are the corner's
        // half square beyond the chord (2) and the curve's bulge towards the
        // control, 2/3 of the other half (4/3); the 8 straight steps of the
        // curve cut a sliver of it back (under 0.1 m² in all)
        const exact = 4 * 52 * 12 + 16 * 16 - 4 * (2 + 4 / 3);
        expect(Math.abs(area - exact)).toBeLessThan(0.1);
    });

    it('rounds the corner from one road edge to the next through their meeting point', () => {
        // Right edge of a road leaving along +x at (8, 6), left edge of one
        // leaving along +z at (6, 8): they meet at (6, 6)
        const curve = cornerCurve([8, 6], [-1, 0], [6, 8], [0, -1], 2);
        expect(curve[0]).toEqual([8, 6]);
        expect(curve[2]).toEqual([6, 8]);
        // Middle of the quadratic curve: (p0 + 2 control + p1) / 4
        expect(curve[1][0]).toBeCloseTo((8 + 12 + 6) / 4, 12);
        expect(curve[1][1]).toBeCloseTo((6 + 12 + 8) / 4, 12);
    });
});

describe('lots', () => {
    it('triangulate their outline, convex or not, facing up', () => {
        expect(triangulatePolygon([[0, 0], [10, 0], [10, 5], [0, 5]])).toHaveLength(2);
        // An L of 10 × 10 minus 5 × 5: area 75, six corners, four triangles
        const l: [number, number][] = [[0, 0], [10, 0], [10, 5], [5, 5], [5, 10], [0, 10]];
        const tris = triangulatePolygon(l);
        expect(tris).toHaveLength(4);
        let area = 0;
        for (const [i, j, k] of tris) {
            area += Math.abs((l[j][0] - l[i][0]) * (l[k][1] - l[i][1]) - (l[j][1] - l[i][1]) * (l[k][0] - l[i][0])) / 2;
        }
        expect(area).toBe(75);
    });

    it('carry a frame along their longest side for the stalls', () => {
        const frame = areaFrame([[0, 0], [0, 20], [60, 20], [60, 0]]);
        expect(frame.length).toBe(60);
        expect(frame.depth).toBe(20);
        // Along +x from (0, 20) or (60, 0), inwards
        expect(Math.abs(frame.ux)).toBe(1);
        expect(frame.vx * (30 - frame.ox) + frame.vz * (10 - frame.oz)).toBeGreaterThan(0);
    });

    it('draw a parking lot with the stall flag, a plaza on the pavers, a pier not at all', () => {
        const lot: RoadArea = { id: 'lot', polygon: [[100, 0], [160, 0], [160, 20], [100, 20]], surface: 'asphalt', curb: false, markings: 'parking', connects: [] };
        const plaza: RoadArea = { id: 'plaza', polygon: [[200, 0], [240, 0], [240, 40], [200, 40]], surface: 'concrete', curb: true, markings: 'plazaPavers', connects: [] };
        const pier: RoadArea = { id: 'pier', polygon: [[300, 0], [400, 0], [400, 10], [300, 10]], surface: 'wood', curb: false, y: 5, walls: true, connects: [] };
        const net = buildRoadNetwork(network([node('a', 0, 0), node('b', 40, 0)], [edge('ab', 'a', 'b')], { areas: [lot, plaza, pier] }));
        const layers = buildRoadGeometry(net, flat);
        const lotVertices = vertices(layers.asphalt).filter(v => v.x >= 100);
        expect(lotVertices.length).toBeGreaterThan(0);
        for (const v of lotVertices) expect(v.a[3]).toBe(ROAD_FLAG.parkingLot);
        expect(triangles(layers.pavers).area).toBeCloseTo(1600, 6);
        // The plaza has no road: a curb round it
        expect(vertices(layers.walk).some(v => v.x >= 200 && v.y > 0.1)).toBe(true);
        // Nothing drawn over the pier (its deck is the kit's)
        for (const layer of Object.values(layers)) expect(vertices(layer).some(v => v.x > 290)).toBe(false);
    });

    it('draw an area at a fixed height level at it, whatever the ground at its outline (a quay\'s walls)', () => {
        // A concrete quay at y = 1.4 on walls; the ground falls away beyond
        // x = 110 (the sea), so at its outline it leans down
        const quay: RoadArea = { id: 'quay', polygon: [[100, 0], [120, 0], [120, 30], [100, 30]], surface: 'concrete', curb: false, y: 1.4, walls: true, connects: [] };
        const net = buildRoadNetwork(network([node('a', 0, 0), node('b', 40, 0)], [edge('ab', 'a', 'b')], { areas: [quay] }));
        const ground = (x: number) => (x > 110 ? 1.4 - (x - 110) : 1.4);
        const mesh = buildRoadGeometry(net, ground).concrete;
        const concrete = vertices(mesh).map((v, i) => ({ ...v, i })).filter(v => v.x >= 100);
        const top = concrete.filter(v => v.y > 0);
        expect(top.length).toBeGreaterThan(4);
        for (const v of top) expect(v.y).toBeCloseTo(1.4 + AREA_LIFT, 12);
        // Its walls go down AREA_WALL_DEPTH, each facing out: the east wall +x
        const walls = concrete.filter(v => v.y < 0);
        expect(walls.length).toBeGreaterThan(4);
        for (const v of walls) expect(v.y).toBeCloseTo(1.4 + AREA_LIFT - AREA_WALL_DEPTH, 12);
        const east = walls.filter(v => v.x === 120 && v.z > 0 && v.z < 30);
        expect(east.length).toBeGreaterThan(0);
        for (const v of east) expect([mesh.normals[v.i * 3], mesh.normals[v.i * 3 + 1], Math.abs(mesh.normals[v.i * 3 + 2])]).toEqual([1, 0, 0]);
        // Its triangles wind to face out as well (front faces drawn): the
        // cross product of each wall triangle points along its normal
        for (let t = 0; t < mesh.index.length; t += 3) {
            const [i, j, k] = [mesh.index[t], mesh.index[t + 1], mesh.index[t + 2]];
            const p = (n: number) => [mesh.positions[n * 3], mesh.positions[n * 3 + 1], mesh.positions[n * 3 + 2]];
            const [a, b, c] = [p(i), p(j), p(k)];
            if (a[1] >= 0 && b[1] >= 0 && c[1] >= 0) continue;
            const e = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], f = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
            const cross = [e[1] * f[2] - e[2] * f[1], e[2] * f[0] - e[0] * f[2], e[0] * f[1] - e[1] * f[0]];
            expect(cross[0] * mesh.normals[i * 3] + cross[2] * mesh.normals[i * 3 + 2]).toBeGreaterThan(0);
        }
    });

    it('subdivides giant areas (like the 240x200 m stunt bowl) so every edge stays <= AREA_MAX_EDGE and interior vertices stay local', () => {
        const bowl: RoadArea = {
            id: 'stunt-bowl',
            polygon: [[-120, -100], [120, -100], [120, 100], [-120, 100]],
            surface: 'concrete',
            curb: false,
            markings: 'none',
            connects: []
        };
        const net = buildRoadNetwork(network([node('a', 300, 0), node('b', 340, 0)], [edge('ab', 'a', 'b')], { areas: [bowl] }));
        const mesh = buildRoadGeometry(net, flat).concrete;
        const { area, allUp } = triangles(mesh);
        expect(area).toBeCloseTo(240 * 200, 4);
        expect(allUp).toBe(true);

        // No triangle edge may exceed AREA_MAX_EDGE (so vertex distance-lift stays local across the bowl)
        const P = mesh.positions;
        let maxEdge = 0;
        for (let t = 0; t < mesh.index.length; t += 3) {
            const ids = [mesh.index[t], mesh.index[t + 1], mesh.index[t + 2]];
            for (let k = 0; k < 3; k++) {
                const u = ids[k], v = ids[(k + 1) % 3];
                const len = Math.hypot(P[v * 3] - P[u * 3], P[v * 3 + 2] - P[u * 3 + 2]);
                if (len > maxEdge) maxEdge = len;
            }
        }
        expect(maxEdge).toBeLessThanOrEqual(AREA_MAX_EDGE + 1e-6);

        // Interior vertices exist near the center (0, 0) rather than only on the ±100..±120 perimeter
        const verts = vertices(mesh);
        expect(verts.some(v => Math.hypot(v.x, v.z) < 15)).toBe(true);

        // Direct subdivideAreaMesh check preserves area and splits long diagonals
        const sub = subdivideAreaMesh([[0, 0], [100, 0], [100, 100], [0, 100]], [[0, 1, 2], [0, 2, 3]], 25);
        expect(sub.points.length).toBeGreaterThan(4);
        let subArea = 0;
        for (const [i, j, k] of sub.tris) {
            subArea += Math.abs((sub.points[j][0] - sub.points[i][0]) * (sub.points[k][1] - sub.points[i][1])
                - (sub.points[j][1] - sub.points[i][1]) * (sub.points[k][0] - sub.points[i][0])) / 2;
        }
        expect(subArea).toBeCloseTo(10000, 6);
    });
});
