import { describe, expect, it } from 'vitest';
import {
    cornerSpeed, speedProfile, weakestCornerSpeed, type CarModel, type ProfilePoint
} from '../../../src/shared/map/drivability.js';
import { SURFACE } from '../../../src/shared/map/types.js';

// Drivability estimates for building the map (docs/phase-3-design.md, 4 and
// 15). Expected values are worked out by hand from the limits of a car
// (sim/limits.ts, which has its own tests): in a bend 0.88 of the steady
// grip, which is 0.9 of the weaker axle's.

const G = 9.81;
// A centre of gravity on the ground moves no weight, all wheels drive
const CAR: CarModel = {
    gripFront: 2.0, gripRear: 2.4, cgFront: 0.5, cgHeight: 0, wheelbase: 2.5, trackWidth: 1.5,
    aeroGrip: 0, topSpeed: 50, accel: 8, gear1: 0.3, gear2: 0.5, gear3: 0.75, gear4: 1, drive: 'all',
    brakeDecel: 10, offroadGrip: 0.8, offroadDrag: 0.5
};
// Sideways acceleration (m/s²) a bend may ask of it: 0.88 · 0.9 · 2 · 9.81
const SIDE = 15.53904;

describe('cornerSpeed', () => {
    it('solves v²·κ = 0.88·0.9·μ·g without downforce', () => {
        expect(cornerSpeed(CAR, 1 / 20, SURFACE.asphalt)).toBeCloseTo(Math.sqrt(SIDE * 20), 9);
        // The sign of the curvature (left or right bend) does not matter
        expect(cornerSpeed(CAR, -1 / 20, SURFACE.asphalt)).toBeCloseTo(Math.sqrt(SIDE * 20), 9);
        // Another grip margin
        expect(cornerSpeed(CAR, 1 / 20, SURFACE.asphalt, 1)).toBeCloseTo(Math.sqrt(0.9 * 2 * G * 20), 9);
        // Gravel 0.8 · offroadGrip 0.8
        expect(cornerSpeed(CAR, 1 / 20, SURFACE.gravel)).toBeCloseTo(Math.sqrt(0.64 * SIDE * 20), 9);
    });

    it('adds the aero grip, which grows with (v / vtop)²', () => {
        // aeroGrip 0.25, vtop 50: v²·κ = a·(1 + 0.25·v²/2500)
        // → v² = a / (κ - a·0.0001)
        const car = { ...CAR, aeroGrip: 0.25 };
        expect(cornerSpeed(car, 1 / 20, SURFACE.asphalt)).toBeCloseTo(Math.sqrt(SIDE / (0.05 - SIDE * 0.0001)), 9);
    });

    it('is capped at the top speed on straights and gentle bends', () => {
        expect(cornerSpeed(CAR, 0, SURFACE.asphalt)).toBe(50);
        // κ = 0.0005: v would be 176 m/s
        expect(cornerSpeed(CAR, 0.0005, SURFACE.asphalt)).toBe(50);
        // With aero the grip outgrows the bend below κ = a·aero/vtop²
        expect(cornerSpeed({ ...CAR, aeroGrip: 0.25 }, 0.001, SURFACE.asphalt)).toBe(50);
    });

    it('is 0 on water, which no road may lead through', () => {
        expect(cornerSpeed(CAR, 0.01, SURFACE.water)).toBe(0);
    });
});

describe('weakestCornerSpeed', () => {
    it('finds the pickup the slowest class through a tarmac bend of R = 20 m', () => {
        // Pickup (vehicleClasses.ts): weaker axle 1.16, cg 0.58 m over a half
        // track of 0.7865 m: 0.9 · 1.16 · 0.58/0.7865 = 0.770 of the load
        // moves, 0.1 · 0.770² = 5.93 % of the grip: 1.044 · 0.9407 = 0.9821.
        // a = 0.88 · 9.81 · 0.9821 = 8.478, v² = a / (1/20 - a·0.12/47²) =
        // 171.2. The bulli and the jeep (1.18) come out 1 % higher, the
        // beetle (1.28) and the sport car (1.42) well above.
        const { speed, car } = weakestCornerSpeed(1 / 20, SURFACE.asphalt);
        expect(car).toBe('pickup');
        expect(speed).toBeCloseTo(13.08, 2);
    });
});

// A straight, level line every metre; the last point optionally a bend
function line(length: number, lastCurvature = 0, grade = 0, surface: number = SURFACE.asphalt): ProfilePoint[] {
    const points: ProfilePoint[] = [];
    for (let s = 0; s <= length; s++) points.push({ s, curvature: s === length ? lastCurvature : 0, surface, y: grade * s });
    return points;
}

// Top speed so high that the car stays in first gear at clutch speed, where
// the engine gives 1 - 0.9·0.25² = 0.94375 of its push, and the air takes
// nothing: 5 m/s² after 0.15 of rolling resistance
const PUSH = 0.94375;
const ROCKET: CarModel = { ...CAR, topSpeed: 1e6, accel: 5.15 / PUSH };
// v² (m²/s²) in the bend R = 10 of the tests
const BEND2 = SIDE * 10;

describe('speedProfile', () => {
    it('accelerates evenly from a standing start: v = √(2as), t = √(2s/a)', () => {
        const profile = speedProfile(ROCKET, line(100));
        expect(profile.speeds[0]).toBe(0);
        expect(profile.speeds[50]).toBeCloseTo(Math.sqrt(2 * 5 * 50), 6);
        expect(profile.speeds[100]).toBeCloseTo(Math.sqrt(2 * 5 * 100), 6);
        // The mean speed per step is exact for constant acceleration
        expect(profile.time).toBeCloseTo(Math.sqrt(2 * 100 / 5), 6);
        expect(profile.stall).toBe(-1);
    });

    it('brakes with brakeDecel so it enters a bend at the bend speed', () => {
        // Bend R = 10 at s = 100: v² = 155.39; from there back up at
        // 10 m/s²: v(90)² = 155.39 + 2·10·10. The braking line v² = 155.39 +
        // 20·(100 - s) meets the acceleration line v² = 10·s at 2155.39 / 30.
        const profile = speedProfile(ROCKET, line(100, 1 / 10));
        expect(profile.speeds[100]).toBeCloseTo(Math.sqrt(BEND2), 6);
        expect(profile.speeds[90]).toBeCloseTo(Math.sqrt(BEND2 + 200), 6);
        expect(profile.speeds[60]).toBeCloseTo(Math.sqrt(600), 6);
        // From a standing start the slowest point is the first step; from a
        // flying start at 30 m/s it is the bend
        expect(profile.slowest).toBe(1);
        expect(speedProfile(ROCKET, line(100, 1 / 10), 30).slowest).toBe(100);
        const top = Math.max(...profile.speeds);
        expect(top).toBeLessThanOrEqual(Math.sqrt((2000 + BEND2) / 3) + 1e-9);
        expect(top).toBeGreaterThan(Math.sqrt((2000 + BEND2) / 3) - 0.5);
    });

    it('starts from the given speed and caps it at the first bend', () => {
        expect(speedProfile(ROCKET, line(10), 20).speeds[0]).toBe(20);
        const bend: ProfilePoint[] = [{ s: 0, curvature: 1 / 10, surface: SURFACE.asphalt }, ...line(10).slice(1)];
        expect(speedProfile(ROCKET, bend, 20).speeds[0]).toBeCloseTo(Math.sqrt(BEND2), 6);
        // A bend 10 m ahead brakes a flying start: v(0)² = 155.39 + 2·10·10
        expect(speedProfile(ROCKET, line(10, 1 / 10), 30).speeds[0]).toBeCloseTo(Math.sqrt(BEND2 + 200), 6);
    });

    it('takes the grade from the heights over any point spacing, uphill and when braking downhill', () => {
        // Points every 5 m, 10 % up: a = 5 - 0.981
        const up: ProfilePoint[] = [];
        for (let s = 0; s <= 100; s += 5) up.push({ s, curvature: 0, surface: SURFACE.asphalt, y: 0.1 * s });
        expect(speedProfile(ROCKET, up).speeds[20]).toBeCloseTo(Math.sqrt(2 * (5 - 0.981) * 100), 6);
        // 10 % down into a bend of R = 10 at s = 100: braking loses 0.981 m/s²,
        // v(90)² = 155.39 + 2 · (10 - 0.981) · 10
        const down: ProfilePoint[] = [];
        for (let s = 0; s <= 100; s += 5) down.push({ s, curvature: s === 100 ? 1 / 10 : 0, surface: SURFACE.asphalt, y: -0.1 * s });
        expect(speedProfile(ROCKET, down, 30).speeds[18]).toBeCloseTo(Math.sqrt(BEND2 + 2 * (10 - 0.981) * 10), 6);
    });

    it('reports a climb the car cannot make', () => {
        // 30 % needs 2.943 m/s² where the car has 2
        const weak = { ...ROCKET, accel: 2.15 / PUSH };
        const profile = speedProfile(weak, line(50, 0, 0.3), 5);
        expect(profile.stall).toBeGreaterThan(0);
        // The same car manages 15 % (1.47 m/s² of slope)
        expect(speedProfile(weak, line(50, 0, 0.15), 5).stall).toBe(-1);
    });

    it('slows down on sand through the rolling resistance', () => {
        // Sand: d = 1.6 · offroadDrag 0.5 = 0.8, so 4.2 m/s² instead of 5
        const profile = speedProfile(ROCKET, line(100, 0, 0, SURFACE.sand));
        expect(profile.speeds[100]).toBeCloseTo(Math.sqrt(2 * 4.2 * 100), 6);
    });
});
