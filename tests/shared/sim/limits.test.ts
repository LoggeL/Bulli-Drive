import { describe, expect, it } from 'vitest';
import { SURFACE } from '../../../src/shared/map/types.js';
import {
    axleGrip, bendSpeed, brakeLimit, corneringGrip, driveLimit, fullThrottleGear, lateralLimit, type LimitParams
} from '../../../src/shared/sim/limits.js';
import { FLAT_TERRAIN } from '../../../src/shared/sim/scenarios.js';
import type { SimCar } from '../../../src/shared/sim/types.js';
import { CAR_CLASS_IDS } from '../../../src/shared/sim/vehicleClasses.js';
import { createSimWorld, type SimWorld } from '../../../src/shared/world/colliders.js';
import { drive, forwardSpeed, spawnCar } from './helpers.js';

// What a car can reach at most (docs/sim-v3-design.md, 5.8): first the
// formulas by hand, then against runs of the sim itself.

const G = 9.81;
// Round numbers; a centre of gravity on the ground moves no weight
const CAR: LimitParams = {
    gripFront: 1.2, gripRear: 1.0, cgFront: 0.5, cgHeight: 0, wheelbase: 2.5, trackWidth: 1.5,
    brakeDecel: 8, offroadGrip: 0.8, offroadDrag: 0.5, aeroGrip: 0, topSpeed: 50,
    accel: 8, gear1: 0.3, gear2: 0.5, gear3: 0.75, gear4: 1, drive: 'rear'
};

describe('limits by hand', () => {
    it('takes the weaker axle on the surface, unpaved ones times the class\'s offroad grip', () => {
        expect(axleGrip(CAR, SURFACE.asphalt)).toBe(1);
        expect(axleGrip({ ...CAR, gripFront: 0.9 }, SURFACE.asphalt)).toBe(0.9);
        // Gravel 0.8 · 0.8
        expect(axleGrip(CAR, SURFACE.gravel)).toBeCloseTo(0.64, 12);
    });

    it('holds 0.9 of it in a steady bend, less what the weight on the outer wheels costs', () => {
        expect(corneringGrip(CAR, SURFACE.asphalt)).toBeCloseTo(0.9, 12);
        // cg 0.5 m up: 0.9 · 0.5 / 0.75 = 0.6 of the load moves, the tyres
        // lose 0.1 · 0.36 = 3.6 %
        expect(corneringGrip({ ...CAR, cgHeight: 0.5 }, SURFACE.asphalt)).toBeCloseTo(0.9 * 0.964, 12);
        // Never more than the whole load, however tall: 10 %
        expect(corneringGrip({ ...CAR, cgHeight: 5 }, SURFACE.asphalt)).toBeCloseTo(0.81, 12);
        // Air presses the car down with (v/vtop)²: half the top speed, a quarter
        expect(lateralLimit({ ...CAR, aeroGrip: 0.2 }, SURFACE.asphalt, 25)).toBeCloseTo(0.9 * G * 1.05, 12);
    });

    it('takes a bend at √(μ·g·R), never above the top speed', () => {
        expect(bendSpeed(CAR, SURFACE.asphalt, 1 / 20)).toBeCloseTo(Math.sqrt(0.9 * G * 20), 9);
        expect(bendSpeed(CAR, SURFACE.asphalt, -1 / 20, 0.5)).toBeCloseTo(Math.sqrt(0.45 * G * 20), 9);
        // The speed found asks for exactly the grip at that speed
        const aero = { ...CAR, aeroGrip: 0.3 };
        const v = bendSpeed(aero, SURFACE.asphalt, 1 / 60);
        expect(v * v / 60).toBeCloseTo(lateralLimit(aero, SURFACE.asphalt, v), 9);
        expect(bendSpeed(CAR, SURFACE.asphalt, 0)).toBe(50);
        expect(bendSpeed(CAR, SURFACE.asphalt, 1 / 5000)).toBe(50);
        expect(bendSpeed({ ...CAR, gripRear: 0 }, SURFACE.asphalt, 1 / 20)).toBe(0);
    });

    it('brakes with the brakes or the tyres, whichever give less, helped by a climb', () => {
        // At walking pace there is no air: brakes 8 < tyres 9.81
        expect(brakeLimit(CAR, SURFACE.asphalt, 0)).toBe(8);
        expect(brakeLimit(CAR, SURFACE.gravel, 0)).toBeCloseTo(0.64 * G, 12);
        expect(brakeLimit(CAR, SURFACE.asphalt, 0, 0.1)).toBeCloseTo(8.981, 12);
        expect(brakeLimit(CAR, SURFACE.asphalt, 0, -0.1)).toBeCloseTo(7.019, 12);
    });

    it('pulls with the engine or what the driven axle carries, less rolling resistance and slope', () => {
        // First gear ends at 15 m/s; at 8.25 (0.55 of it) the engine pulls
        // its most, 8 m/s², but the rear axle carries half the car: 4.905.
        // The air takes c·v²: the fourth gear pulls 8·0.3·(1 - 0.9·0.45²) =
        // 1.9626 at 50 m/s, less 0.15 rolling = 1.8126, c = 0.000725
        const air = 1.8126 / 2500 * 8.25 * 8.25;
        expect(driveLimit(CAR, SURFACE.asphalt, 8.25)).toBeCloseTo(4.905 - 0.15 - air, 9);
        expect(driveLimit({ ...CAR, drive: 'all' }, SURFACE.asphalt, 8.25)).toBeCloseTo(8 - 0.15 - air, 9);
        // Under power the weight moves back: 0.5 / (1 - 1·0.5/2.5) = 0.625
        expect(driveLimit({ ...CAR, cgHeight: 0.5 }, SURFACE.asphalt, 8.25)).toBeCloseTo(0.625 * G - 0.15 - air, 9);
        // Gravel: 0.64 of the grip, 0.4 · 0.5 more rolling; 10 % uphill
        expect(driveLimit(CAR, SURFACE.gravel, 8.25, 0.1)).toBeCloseTo(0.64 * 4.905 - 0.15 - 0.2 - 0.981 - air, 9);
        // Drive and air balance at the top speed
        expect(driveLimit(CAR, SURFACE.asphalt, 50, 0, 4)).toBeCloseTo(0, 9);
    });

    it('changes up near the redline and stays in the higher gear out of a slow bend', () => {
        // Redlines at 15, 25, 37.5 and 50 m/s: up at 0.96, down at 0.74 of
        // the lower gear's, into first at 0.55
        expect(fullThrottleGear(CAR, 14, 1)).toBe(1);
        expect(fullThrottleGear(CAR, 14.5, 1)).toBe(2);
        expect(fullThrottleGear(CAR, 40, 1)).toBe(4);
        expect(fullThrottleGear(CAR, 18.6, 3)).toBe(3);
        expect(fullThrottleGear(CAR, 18.4, 3)).toBe(2);
        expect(fullThrottleGear(CAR, 8.3, 2)).toBe(2);
        expect(fullThrottleGear(CAR, 8.2, 2)).toBe(1);
    });
});

// Flat ground of one surface, wide enough for all runs
function ground(surface: number): SimWorld {
    return { ...createSimWorld({ ...FLAT_TERRAIN, size: 60_000 }, [], []), surfaceAt: () => surface };
}

// Strongest steady sideways acceleration (m/s²) at a held speed over the
// steering angles; 0 where the engine cannot hold the speed
function steadyBend(world: SimWorld, id: typeof CAR_CLASS_IDS[number], v: number): number {
    let best = 0;
    for (const steer of [0.3, 0.4, 0.5, 0.6, 0.8, 1]) {
        const car = spawnCar(world, 'a', id, 0, 0, 0, v);
        let pedal = 0, side = 0, mean = 0, vx = 0, vz = 0;
        for (let t = 0; t < 300; t++) {
            vx = car.state.vx; vz = car.state.vz;
            const now = Math.hypot(vx, vz), error = v - now;
            pedal = Math.max(0, Math.min(1, pedal + 0.02 * error));
            const throttle = Math.round(255 * Math.max(0, Math.min(1, pedal + 0.5 * error)));
            drive(car, world, 1, { throttle, steer: Math.round(127 * steer * Math.min(1, t / 60)) });
            if (t < 180) continue;
            side += ((car.state.vx - vx) * vz - (car.state.vz - vz) * vx) / now * 60 / 120;
            mean += now / 120;
        }
        if (mean > 0.95 * v) best = Math.max(best, side);
    }
    return best;
}

// Change of the forward speed (m/s²) over a tenth of a second, once the pedal is down
function change(car: SimCar, world: SimWorld, input: { throttle?: number; brake?: number }): number {
    drive(car, world, 6, input);
    const from = forwardSpeed(car.state);
    drive(car, world, 6, input);
    return (forwardSpeed(car.state) - from) * 10;
}

describe('limits against the sim', () => {
    const cases = (['asphalt', 'gravel', 'sand', 'ice'] as const).flatMap(name => CAR_CLASS_IDS.map(id => ({ name, id })));

    it.each(cases)('$id on $name: bend, brakes and drive at 20 and 30 m/s', ({ name, id }) => {
        const world = ground(SURFACE[name]);
        for (const v of [20, 30]) {
            const p = spawnCar(world, 'a', id, 0, 0, 0).params;
            const side = steadyBend(world, id, v);
            expect(side / lateralLimit(p, SURFACE[name], v), `bend at ${v}`).toBeGreaterThan(0.9);
            expect(side / lateralLimit(p, SURFACE[name], v), `bend at ${v}`).toBeLessThan(1.12);
            const braked = -change(spawnCar(world, 'a', id, 0, 0, 0, v), world, { brake: 255 });
            expect(Math.abs(braked / brakeLimit(p, SURFACE[name], v) - 1), `brakes at ${v}`).toBeLessThan(0.05);
            const driven = spawnCar(world, 'a', id, 0, 0, 0, v);
            const pull = change(driven, world, { throttle: 255 });
            expect(Math.abs(pull - driveLimit(p, SURFACE[name], v, 0, driven.state.gear)), `drive at ${v}`).toBeLessThan(0.7);
        }
    });
});
