import { describe, expect, it } from 'vitest';
import { roundCorners, samplePath } from '../../../src/shared/race/geometry.js';
import { buildRacingLine, crestCurvature, profileTime, racingLine, speedProfile } from '../../../src/shared/race/racingLine.js';
import type { TrackDef } from '../../../src/shared/race/types.js';
import { SURFACE } from '../../../src/shared/map/types.js';
import { CAR_CLASS_IDS, createVehicleParams } from '../../../src/shared/sim/vehicleClasses.js';

// Speed profile of the racing line (docs/phase-2-design.md, 5.4), checked
// against the physics it encodes (docs/sim-v3-design.md, 5.8): in a bend of
// radius R the lateral acceleration v²/R stays within 0.85 of what the car
// holds there, between two points it never has to brake harder than 0.8 of
// what brakes and air give, and on a straight far from any bend it runs at vtop.

const G = 9.81;

// Steady grip of each class on tarmac by hand (sim/limits.ts): m = 0.9 times
// the weaker axle's grip, less 0.1·(m·cgHeight / half the track)² of it.
// Bulli: m = 1.062, 1.062·0.6/0.7865 = 0.810, 1.062·(1 - 0.0656) = 0.9923.
// From the parameters, so a class may be tuned; the formula itself is held
// against fixed numbers in tests/shared/sim/limits.test.ts
function steady(classId: (typeof CAR_CLASS_IDS)[number]): number {
    const p = createVehicleParams(classId);
    const m = 0.9 * Math.min(p.gripFront, p.gripRear);
    return m * (1 - 0.1 * (m * p.cgHeight / (p.trackWidth / 2)) ** 2);
}
// Speed² (m²/s²) of a bulli in a bend of radius R at 0.85 of a steady grip
// mu: the air (0.12 more grip at 50 m/s) makes it a bit more than 0.85·mu·g·R
const bend2 = (mu: number, R: number) => 0.85 * mu * G / (1 / R - 0.85 * mu * G * 0.12 / 2500);

// The Downtown Loop of phase 2: a closed city block round, every corner
// rounded to R = 19 m
const LOOP_CORNERS = [
    { x: 6, z: -10 }, { x: 6, z: 58 }, { x: 58, z: 58 }, { x: 58, z: 110 }, { x: -98, z: 110 },
    { x: -98, z: -98 }, { x: 58, z: -98 }, { x: 58, z: -46 }, { x: 6, z: -46 }
];

function track(kind: 'circuit' | 'sprint'): TrackDef {
    return {
        id: kind === 'circuit' ? 'downtown-loop' : 'hill-sprint', name: '', kind, laps: kind === 'circuit' ? 3 : 1,
        mapVersion: 1, trackVersion: 1, centerline: LOOP_CORNERS, lineOptions: { radius: 19, apexShift: 0 },
        gates: [], grid: [], hints: [], minimap: { minX: 0, maxX: 1, minZ: 0, maxZ: 1 }, ramps: []
    };
}

describe('speedProfile', () => {
    // 300 m straight, a left bend of R = 20, 300 m straight; bulli: vtop 50,
    // brakeDecel 11. Built inside each test, so the mutation
    // run attributes it to the test (tests/mutation/strykerSetup.ts)
    function bend() {
        const line = samplePath(roundCorners([{ x: 0, z: 0 }, { x: 0, z: 300 }, { x: 300, z: 300 }], false, 20));
        return { line, v: speedProfile(line, createVehicleParams('bulli')) };
    }
    const bendLimit = Math.sqrt(bend2(steady('bulli'), 20));   // 12.92 m/s

    it('drives the bend at 0.85 of the steady grip', () => {
        const { line, v } = bend();
        // Points whose neighbours are on the arc too (s = 282 .. 309)
        const inBend = line.points.map((p, i) => ({ p, v: v[i] })).filter(({ p }) => p.s >= 282 && p.s <= 309);
        expect(inBend.length).toBeGreaterThan(10);
        for (const { v: speed } of inBend) expect(speed).toBeCloseTo(bendLimit, 3);
    });

    it('brakes into the bend with 0.8 of the brakes and the air', () => {
        const { line, v } = bend();
        // Air of a bulli: its fourth gear (redline at 54 m/s) pulls
        // 7.2·0.29/1.08·(1 - 0.9·(50/54 - 0.55)²) = 1.687 m/s² at 50 m/s;
        // less 0.15·1.12 rolling resistance that is 1.519 = c·2500
        const c = 1.519 / 2500;
        let binding = 0;
        for (let i = 0; i + 1 < line.points.length && line.points[i + 1].s < 280; i++) {
            const ds = line.points[i + 1].s - line.points[i].s;
            // v_i² - v_{i+1}² = 2·a·ds
            const a = (v[i] ** 2 - v[i + 1] ** 2) / (2 * ds);
            if (a > 0 && v[i] < 50) {
                expect(a, `at ${line.points[i].s} m`).toBeCloseTo(0.8 * (11 + c * v[i + 1] ** 2), 2);
                binding++;
            } else expect(a).toBeLessThan(0.8 * (11 + c * 2500) + 1e-3);
        }
        // The braking zone before the bend: (50² - 12.92²)/(2·~9.4) = 124 m, 2 m steps
        expect(binding).toBeGreaterThan(55);
        expect(binding).toBeLessThan(67);
    });

    it('brakes less inside a bend, where the tyres already hold the car sideways', () => {
        // A long bend of R = 60 that tightens to R = 20: in the wide part the
        // car must still slow down. At 0.85·0.85 of the grip sideways the
        // friction circle leaves √(1 - 0.72²) = 0.69 of the brakes
        const wide = samplePath(roundCorners([{ x: 0, z: 0 }, { x: 0, z: 300 }, { x: 300, z: 300 }], false, 60));
        const v = speedProfile(wide, createVehicleParams('bulli'));
        const tight = { ...wide, points: wide.points.map(p => ({ ...p, curvature: p.s > 290 && p.curvature ? p.curvature * 3 : p.curvature })) };
        const w = speedProfile(tight, createVehicleParams('bulli'));
        const at = wide.points.findIndex(p => p.s >= 284), ds = wide.points[at + 1].s - wide.points[at].s;
        expect(w[at]).toBeLessThan(v[at]);
        const a = (w[at] ** 2 - w[at + 1] ** 2) / (2 * ds);
        const side = w[at + 1] ** 2 / 60 / (steady('bulli') * G * (1 + 0.12 * w[at + 1] ** 2 / 2500));
        expect(a).toBeCloseTo(0.8 * (11 + 1.519 / 2500 * w[at + 1] ** 2) * Math.sqrt(1 - side * side), 2);
        expect(a).toBeLessThan(0.8 * 11);
    });

    it('takes the bend slower by the grip of the surface under the line (sand: 0.6 · the offroad grip 0.9)', () => {
        const line = samplePath(roundCorners([{ x: 0, z: 0 }, { x: 0, z: 300 }, { x: 300, z: 300 }], false, 20));
        const sand = new Uint8Array(line.points.length).fill(SURFACE.sand);
        const v = speedProfile(line, createVehicleParams('bulli'), sand);
        const inBend = line.points.map((p, i) => ({ p, v: v[i] })).filter(({ p }) => p.s >= 282 && p.s <= 309);
        // m = 0.9·1.18·0.54 = 0.5735, less 0.1·(0.5735·0.6/0.7865)² = 1.91 %
        for (const { v: speed } of inBend) expect(speed).toBeCloseTo(Math.sqrt(bend2(0.5625, 20)), 3);
        // Tarmac under the line changes nothing
        const tarmac = speedProfile(line, createVehicleParams('bulli'), new Uint8Array(line.points.length).fill(SURFACE.asphalt));
        expect(Array.from(tarmac)).toEqual(Array.from(speedProfile(line, createVehicleParams('bulli'))));
    });

    it('runs at vtop on the straights away from the bend', () => {
        const { line, v } = bend();
        const straight = line.points.map((p, i) => ({ p, v: v[i] })).filter(({ p }) => p.s < 150 || p.s > 330);
        for (const { v: speed } of straight) expect(speed).toBe(50);
    });

    it('never exceeds vtop, and the bend limit in every bend of a closed loop (R = 19)', () => {
        const loop = buildRacingLine(track('circuit'));
        for (const classId of CAR_CLASS_IDS) {
            const params = createVehicleParams(classId);
            const profile = speedProfile(loop, params);
            loop.points.forEach((p, i) => {
                expect(profile[i]).toBeLessThanOrEqual(params.topSpeed);
                if (Math.abs(p.curvature - 1 / 19) < 1e-6 || Math.abs(p.curvature + 1 / 19) < 1e-6) {
                    const air = 1 + params.aeroGrip * (profile[i] / params.topSpeed) ** 2;
                    expect(profile[i] ** 2 / 19).toBeLessThanOrEqual(0.85 * (steady(classId) + 1e-4) * G * air);
                }
            });
            // Braking wraps round the closed loop: the last point brakes for
            // the first bend too (the air helps by less than 2 m/s²)
            const n = loop.points.length;
            const ds = loop.length - loop.points[n - 1].s;
            expect(profile[n - 1] ** 2 - profile[0] ** 2).toBeLessThanOrEqual(2 * 0.8 * (params.brakeDecel + 2) * ds);
        }
    });

    it('caches one line per track', () => {
        const sprint = track('sprint'), circuit = track('circuit');
        expect(racingLine(sprint)).toBe(racingLine(sprint));
        expect(racingLine(sprint)).not.toBe(racingLine(track('sprint')));
        expect(racingLine(sprint).closed).toBe(false);
        expect(racingLine(circuit).closed).toBe(true);
    });
});

describe('profileTime', () => {
    // All-wheel drive with grip to spare, a top speed so high that the car
    // stays at clutch speed in first gear (0.94375 of its push) and the air
    // takes nothing: 5 m/s² after 0.15 of rolling resistance
    const rocket = {
        ...createVehicleParams('jeep'), gripFront: 5, gripRear: 5, topSpeed: 1e6, accel: 5.15 / 0.94375
    };

    it('starts a sprint from standing and holds the profile once it is reached', () => {
        const line = samplePath(roundCorners([{ x: 0, z: 0 }, { x: 0, z: 200 }], false, 0));
        const flat = (v: number) => new Float64Array(line.points.length).fill(v);
        // 20 m/s after 40 m and 4 s, then 160 m at 20 m/s: 12 s
        expect(profileTime(line, rocket, flat(20))).toBeCloseTo(12, 0);
        // Half of the profile: 10 m/s after 10 m and 2 s, then 190 m: 21 s
        expect(profileTime(line, rocket, flat(20), 0.5)).toBeCloseTo(21, 0);
        // Never reached: √(2 · 200 / 5) = 8.94 s
        expect(profileTime(line, rocket, flat(500))).toBeCloseTo(8.94, 0);
        // On sand 1.6 · 0.2 less push: √(2 · 200 / 4.68) = 9.24 s; 10 % uphill 0.981 less: 9.98 s
        const sand = new Uint8Array(line.points.length).fill(SURFACE.sand);
        const base = profileTime(line, rocket, flat(500));
        expect(profileTime(line, rocket, flat(500), 1, sand) - base).toBeCloseTo(0.3, 1);
        expect(profileTime(line, rocket, flat(500), 1, null, Float64Array.from(line.points, p => p.s / 10)) - base).toBeCloseTo(1.04, 1);
    });

    it('takes a flying lap of a circuit', () => {
        const loop = buildRacingLine(track('circuit'));
        const at20 = new Float64Array(loop.points.length).fill(20);
        // From standing it would be 2 s more (4 s for the first 40 m)
        expect(profileTime(loop, rocket, at20)).toBeCloseTo(loop.length / 20, 1);
    });
});

describe('speedProfile at crests (docs/phase-1a-design.md, 27)', () => {
    // 600 m north, a left bend of R = 60 (the arc from s = 540 to 634),
    // then east. A crest of vertical radius 40 m (y = -(s - c)²/80 within
    // 20 m of c, the grades ±0.5 beyond). Bulli: vtop 50 m/s.
    function crestLine(c: number) {
        const line = samplePath(roundCorners([{ x: 0, z: 0 }, { x: 0, z: 600 }, { x: 600, z: 600 }], false, 60));
        const heights = Float64Array.from(line.points, p => {
            const d = p.s - c;
            return Math.abs(d) <= 20 ? -d * d / 80 : -(Math.abs(d) - 10) * 0.5;
        });
        return { line, heights, at: line.points.findIndex(p => p.s === c) };
    }

    it('measures the vertical curvature over ±6 m: 1/R on the parabola, convex > 0', () => {
        const { line, heights, at } = crestLine(200);
        const kappa = crestCurvature(line, heights);
        // Second differences of a parabola are exact
        for (let i = at - 7; i <= at + 7; i++) expect(kappa[i]).toBeCloseTo(1 / 40, 9);
        // On the straight grade beyond it: none
        expect(kappa[at + 20]).toBeCloseTo(0, 9);
        // A sag is negative
        expect(crestCurvature(line, heights.map(h => -h))[at]).toBeCloseTo(-1 / 40, 9);
    });

    it('takes a crest before a bend below lift-off: √(0.8 · GRAVITY / κ) = √(0.8 · 9.81 · 40) = 17.7 m/s', () => {
        // At 50 m/s the flight (0.9 s) reaches 45 m: from s = 504, 9 m of
        // the R 60 arc, a turn of 0.15 rad. The crest ends (at 518) more
        // than 18 m before the arc, so the bend itself is not on it
        const { line, heights, at } = crestLine(504);
        const v = speedProfile(line, createVehicleParams('bulli'), null, heights);
        expect(v[at]).toBeCloseTo(Math.sqrt(0.8 * G * 40), 6);
        // Without the heights the crest does not count: only the braking
        // for the bend, √(22.55² + 2 · 9.1 · 36) = 34.1 m/s
        expect(speedProfile(line, createVehicleParams('bulli'))[at]).toBeGreaterThan(33);
    });

    it('wraps a circuit: the window reaches across the lap\'s start, the flight into the next lap', () => {
        // A square circuit, 400 m sides, corners R 60; the lap starts where
        // the first corner ends, so it ends inside that corner
        const line = samplePath(roundCorners([{ x: 0, z: 0 }, { x: 0, z: 400 }, { x: 400, z: 400 }, { x: 400, z: 0 }], true, 60));
        const n = line.points.length, L = line.length;
        // A parabola (R 40) around station c, distances taken round the lap
        const crest = (c: number) => Float64Array.from(line.points, p => {
            let d = p.s - c;
            if (d < -L / 2) d += L;
            if (d > L / 2) d -= L;
            return Math.abs(d) <= 20 ? -d * d / 80 : -(Math.abs(d) - 10) * 0.5;
        });
        // Around the start: the window takes the last points of the lap
        const atStart = crestCurvature(line, crest(2));
        for (const i of [n - 2, n - 1, 0, 1, 2, 3]) expect(atStart[i], `point ${i}`).toBeCloseTo(1 / 40, 9);
        // On the crest in the corner that ends the lap the tyres carry the
        // rest of the weight: v²/60 = 0.85·mu·(g·(1 + air) - v²/40), 14.9 m/s
        const mu = 0.85 * steady('bulli');
        const onCrest = Math.sqrt(mu * G / (1 / 60 + mu / 40 - mu * G * 0.12 / 2500));
        expect(onCrest).toBeCloseTo(14.9, 1);
        const at = (s: number) => {
            const i = line.points.findIndex(p => p.s >= s);
            return speedProfile(line, createVehicleParams('bulli'), null, crest(line.points[i].s))[i];
        };
        expect(at(L - 10)).toBeCloseTo(onCrest, 3);
        // 10 m into the next lap the corner is still within the 18 m, read
        // back over the start; 40 m in it is not, and the straight goes on
        expect(at(10)).toBeCloseTo(onCrest, 3);
        expect(at(40)).toBeGreaterThan(35);
        // Before the corner, only in the flight's reach: below lift-off
        const corner = L - 60 * Math.PI / 2;
        expect(at(corner - 35)).toBeCloseTo(Math.sqrt(0.8 * G * 40), 6);
    });

    it('does not wrap a sprint: a crest at its end sees no bend from its start', () => {
        // The sprint starts 3 m before a bend (R 20, 45°) and ends straight;
        // a crest about 14 m before its end has nothing ahead of it (read
        // round from the start, its 45 m of flight would reach through
        // that bend: 0.79 rad)
        const line = samplePath(roundCorners([{ x: 8, z: -8 }, { x: 0, z: 0 }, { x: 0, z: 400 }], false, 20));
        const n = line.points.length;
        const c = line.points[n - 8].s;
        const heights = Float64Array.from(line.points, p => {
            const d = p.s - c;
            return Math.abs(d) <= 20 ? -d * d / 80 : -(Math.abs(d) - 10) * 0.5;
        });
        expect(crestCurvature(line, heights)[n - 8]).toBeCloseTo(1 / 40, 9);
        expect(speedProfile(line, createVehicleParams('bulli'), null, heights)[n - 8]).toBe(50);
        // A line shorter than the window (±6 m) has no curvature at all
        const short = samplePath(roundCorners([{ x: 0, z: 0 }, { x: 0, z: 10 }], false, 0));
        expect(Array.from(crestCurvature(short, Float64Array.from(short.points, p => -p.s * p.s)))).toEqual(short.points.map(() => 0));
    });

    it('lets the car fly over a crest on a straight: no bend within the flight', () => {
        // From s = 200 the next 45 m and more are straight
        const { line, heights, at } = crestLine(200);
        const v = speedProfile(line, createVehicleParams('bulli'), null, heights);
        expect(v[at]).toBe(50);
        // A crest whose convex stretch (±14 m: the ±6 m window over the
        // ±20 m parabola) ends a flight (45 m) before the bend at 540: from
        // s = 480 the last crest point 494 reaches 539. The car already
        // brakes for the bend there, down the slope of 0.5, but is far above
        // the 17.7 m/s of a capped crest: √(22.55² + 2 · ~5.8 · 60) = 35
        const early = crestLine(480);
        expect(speedProfile(early.line, createVehicleParams('bulli'), null, early.heights)[early.at]).toBeGreaterThan(30);
    });

    describe('in a bend that lies on the crest (docs/sim-v3-design.md, 5.8)', () => {
        // The same road, its bend of radius R at s = 540 and beyond, and a
        // crest of vertical radius Rc around c
        function plan(c: number, Rc: number, R = 60, leg = 600): { v: Float64Array; at: number; end: number } {
            const line = samplePath(roundCorners([{ x: 0, z: 0 }, { x: 0, z: leg }, { x: leg, z: leg }], false, R));
            const heights = Float64Array.from(line.points, p => {
                const d = Math.abs(p.s - c);
                return d <= 10 ? -d * d / (2 * Rc) : -(d - 5) * 10 / Rc;
            });
            const nearest = line.points.reduce((best, p, i) => Math.abs(p.s - c) < Math.abs(line.points[best].s - c) ? i : best, 0);
            return { v: speedProfile(line, createVehicleParams('bulli'), null, heights), at: nearest, end: line.points.findLastIndex(p => p.curvature !== 0) };
        }
        // v²/R = 0.85·mu·(g·(1 + air) - v²/Rc): the tyres carry what the
        // crest leaves of the weight
        const mu = 0.85 * steady('bulli');
        const onCrest = (Rc: number) => Math.sqrt(mu * G / (1 / 60 + mu / Rc - mu * G * 0.12 / 2500));
        const level = Math.sqrt(bend2(steady('bulli'), 60));   // 22.6 m/s

        it('plans with the load the tyres have left', () => {
            const { v, at } = plan(590, 100);
            expect(onCrest(100)).toBeCloseTo(18.3, 1);
            expect(v[at]).toBeCloseTo(onCrest(100), 3);
        });

        it('ignores a crest that takes less than 0.3 of the weight: 22.6²/500 = 1.0 of 9.81 m/s²', () => {
            const { v, at } = plan(590, 500);
            expect(v[at]).toBeCloseTo(level, 3);
        });

        it('counts the bend up to 18 m before the crest, where the car still turns', () => {
            // The arc of R 60 ends at s = 634
            const near = plan(634 + 12, 100), far = plan(634 + 40, 100);
            expect(near.at).toBeGreaterThan(near.end);
            expect(near.v[near.at]).toBeCloseTo(onCrest(100), 3);
            // 40 m on: straight road, the car flies
            expect(far.v[far.at]).toBe(50);
        });

        it('leaves a line that hardly turns alone (R 600)', () => {
            // Its arc runs from s = 800 to 1742; 45 m of flight turn 0.075 rad
            const { v, at } = plan(1200, 100, 600, 1400);
            expect(v[at]).toBe(50);
        });
    });
});
