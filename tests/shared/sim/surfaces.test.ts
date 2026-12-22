import { describe, expect, it } from 'vitest';
import { SURFACE } from '../../../src/shared/map/types.js';
import { BTN_BOOST, DT } from '../../../src/shared/sim/constants.js';
import { VEHICLE_CLASSES } from '../../../src/shared/sim/vehicleClasses.js';
import { WATER_RESET_TICKS } from '../../../src/shared/sim/vehicle.js';
import { stepVehicle } from '../../../src/shared/sim/world.js';
import { createSimWorld, type GroundModel, type SimWorld } from '../../../src/shared/world/colliders.js';
import { drive, spawnCar, speedOf } from './helpers.js';

// Surfaces, water and falling out of the map on a map's ground
// (docs/phase-3-design.md, 7, 8.1 and 8.3). The expectations come from
// table 8.1 and the weight on the wheels by hand, not from the sim's code.

interface GroundOptions {
    height?: (x: number, z: number) => number;
    surface?: (x: number, z: number) => number;
    waterLevel?: number;
    fallLimit?: number;
}

function groundWorld(options: GroundOptions = {}): SimWorld {
    const ground: GroundModel = {
        height: options.height ?? (() => 0),
        surface: options.surface ?? (() => SURFACE.asphalt),
        waterLevel: options.waterLevel ?? -Infinity,
        fallLimit: options.fallLimit ?? -Infinity,
        bound: 4000,
        grid: { origin: -4000, cellSize: 64, cells: 125 }
    };
    return createSimWorld(ground, []);
}

describe('surfaces', () => {
    // Rolling free at 30 m/s for half a second: how much faster a car slows
    // down than on tarmac (m/s²) is the surface's rolling resistance alone (in
    // a low gear the engine would turn along as well).
    // The surface is given by the distance ahead of the car and to its left
    function extraDrag(surface: (ahead: number, left: number) => number, classId: 'bulli' | 'jeep' = 'bulli'): number {
        const after = (ground: (ahead: number, left: number) => number) => {
            let at = 0;
            const world = groundWorld({ surface: (x, z) => ground(z - at, x) });
            const car = spawnCar(world, 'a', classId, 0, 0, 0, 30);
            drive(car, world, 30, {}, () => {
                at = car.state.z;
            });
            return car.state.vz;
        };
        return (after(() => SURFACE.asphalt) - after(surface)) / (30 * DT);
    }

    it('slows a rolling car by the rolling resistance: 1.6 · 0.8 m/s² for the Bulli on sand', () => {
        // The turning wheels add 2 % to the mass
        expect(extraDrag(() => SURFACE.sand)).toBeCloseTo(1.6 * 0.8, 1);
        expect(extraDrag(() => SURFACE.sand, 'jeep')).toBeCloseTo(1.6 * 0.2, 1);
        // Paved surfaces roll freely whatever their grip
        expect(extraDrag(() => SURFACE.wood)).toBeCloseTo(0, 2);
        expect(extraDrag(() => SURFACE.concrete)).toBeCloseTo(0, 2);
    });

    it('reads the surface under each wheel: the front or the left wheels on sand roll with their share of the load', () => {
        // Front axle 46 % of the weight (cgFront 0.54), a little more as it slows
        const front = extraDrag(ahead => ahead > 0 ? SURFACE.sand : SURFACE.asphalt);
        expect(front).toBeGreaterThan(0.43 * 1.28);
        expect(front).toBeLessThan(0.52 * 1.28);
        expect(extraDrag((_ahead, left) => left > 0 ? SURFACE.sand : SURFACE.asphalt)).toBeCloseTo(0.5 * 1.28, 1);
    });

    it('scales the tyre forces by the surface and, off paved roads, by the class', () => {
        // Sliding straight sideways at 20 m/s the tyres push with their
        // sliding friction, proportional to the grip of the ground
        const push = (surface: number, classId: 'bulli' | 'jeep') => {
            const world = groundWorld({ surface: () => surface });
            const car = spawnCar(world, 'a', classId, 0, 0, 0);
            car.state.vx = 20;
            stepVehicle(car, world);
            return 20 - speedOf(car);
        };
        const asphalt = push(SURFACE.asphalt, 'bulli');
        expect(asphalt / DT / 9.81).toBeGreaterThan(0.7);
        // Grass 0.7 × the Bulli's offroad grip 0.9, concrete 0.97 without it
        expect(push(SURFACE.grass, 'bulli') / asphalt).toBeCloseTo(0.7 * 0.9, 1);
        expect(push(SURFACE.concrete, 'bulli') / asphalt).toBeCloseTo(0.97, 1);
        // The jeep keeps all its grip off-road (offroadGrip 1.0)
        expect(push(SURFACE.dirt, 'jeep') / push(SURFACE.asphalt, 'jeep')).toBeCloseTo(0.75, 1);
    });

    it('lowers the top speed on sand, the Bulli\'s far more than the jeep\'s', () => {
        const topSpeed = (classId: 'bulli' | 'jeep') => {
            const world = groundWorld({ surface: () => SURFACE.sand });
            const car = spawnCar(world, 'a', classId, 0, -3000, 0);
            drive(car, world, 60 * 60, { throttle: 255 });
            return speedOf(car) / VEHICLE_CLASSES[classId].topSpeed;
        };
        const bulli = topSpeed('bulli'), jeep = topSpeed('jeep');
        expect(bulli).toBeGreaterThan(0.62);
        expect(bulli).toBeLessThan(0.8);
        expect(jeep).toBeGreaterThan(0.85);
        expect(jeep).toBeLessThan(0.97);
    });

    it('wades through shallow water like soft ground, with grip and drive', () => {
        // The Bulli's rear wheels carry 54 % of it with a grip of 0.55 · 0.9
        // · 1.25: at most 3.3 m/s², minus the wading drag 3.0 · 0.8; the
        // jeep drives with all four and barely feels the drag (3.0 · 0.2)
        const afterTwoSeconds = (classId: 'bulli' | 'jeep') => {
            const world = groundWorld({ height: () => -0.5, surface: () => SURFACE.water, waterLevel: 0 });
            const car = spawnCar(world, 'a', classId, 0, 0, 0);
            drive(car, world, 120, { throttle: 255 });
            expect(car.state.waterTicks).toBe(0);
            return car.state.vz;
        };
        expect(afterTwoSeconds('bulli')).toBeGreaterThan(2.5);
        expect(afterTwoSeconds('bulli')).toBeLessThan(6);
        expect(afterTwoSeconds('jeep')).toBeGreaterThan(2 * afterTwoSeconds('bulli'));
    });
});

describe('water', () => {
    // Sea floor 1 m deep for x < 50, dry land (1 m up) beyond; the reset
    // puts the car on the land at x = 100
    function sea(): SimWorld {
        const world = groundWorld({ height: x => x < 50 ? -1 : 1, waterLevel: 0 });
        world.resetPose = s => {
            s.x = 100;
            s.z = 0;
            s.yaw = Math.PI / 2;
            return true;
        };
        return world;
    }

    it('gives a car 0.6 m under water no drive', () => {
        const world = sea();
        const car = spawnCar(world, 'a', 'bulli', 0, 0, 0);
        drive(car, world, 30, { throttle: 255 });
        expect(car.state.vz).toBe(0);
        expect(car.state.waterTicks).toBe(30);
    });

    it('brakes a car that drives in with at least exp(-2.5 t)', () => {
        const world = sea();
        const car = spawnCar(world, 'a', 'sport', 0, 0, 0, 20);
        drive(car, world, 30, { throttle: 255 });
        expect(speedOf(car)).toBeLessThanOrEqual(20 * Math.exp(-2.5 * 30 * DT));
        expect(speedOf(car)).toBeGreaterThan(0);
    });

    it('resets the car onto the land after exactly one second in the water', () => {
        const world = sea();
        const car = spawnCar(world, 'a', 'bulli', 0, 0, 0);
        let resetTick = -1, ticksAtReset = -1;
        drive(car, world, 90, {}, tick => {
            if (car.events.reset && resetTick < 0) {
                resetTick = tick + 1;
                ticksAtReset = car.state.waterTicks;
            }
        });
        expect(resetTick).toBe(WATER_RESET_TICKS);
        // The snapshot of the reset tick already shows the car dry
        expect(ticksAtReset).toBe(0);
        expect(car.state.x).toBe(100);
        expect(car.state.y).toBe(1);
    });

    it('counts nothing while the car flies over the water, only once it is in', () => {
        const world = sea();
        const car = spawnCar(world, 'a', 'bulli', 0, 0, 0);
        car.state.y = 5;
        car.state.grounded = false;
        let dryTicks = 0, wetTicks = 0;
        // Falls 5.6 m to the depth of 0.6 m in √(2 · 5.6 / 9.81) s = 64 ticks
        drive(car, world, 80, {}, () => {
            if (car.state.y > -0.6) {
                expect(car.state.waterTicks).toBe(0);
                dryTicks++;
            } else {
                wetTicks++;
            }
        });
        expect(dryTicks).toBeGreaterThan(10);
        expect(wetTicks).toBeGreaterThan(5);
    });

    it('allows no boost in the water', () => {
        const run = (height: number) => {
            const world = groundWorld({ height: () => height, waterLevel: 0 });
            const car = spawnCar(world, 'a', 'bulli', 0, 0, 0, 10);
            car.state.boostMeter = 1;
            let boosted = false;
            drive(car, world, 10, { throttle: 255, buttons: BTN_BOOST }, () => {
                boosted ||= car.state.boosting;
            });
            return boosted;
        };
        // Dry ground as the control: it works there
        expect(run(1)).toBe(true);
        expect(run(-1)).toBe(false);
    });
});

describe('falling out of the map', () => {
    it('resets a car below the fall limit at once, and never on the sine terrain', () => {
        const world = groundWorld({ height: x => x < 50 ? -30 : 1, fallLimit: -20 });
        world.resetPose = s => {
            s.x = 100;
            return true;
        };
        const car = spawnCar(world, 'a', 'bulli', 0, 0, 0);
        stepVehicle(car, world);
        expect(car.events.reset).toBe(true);
        expect(car.state.x).toBe(100);
        expect(car.state.y).toBe(1);

        const deep = groundWorld({ height: () => -30 });
        const other = spawnCar(deep, 'b', 'bulli', 0, 0, 0);
        drive(other, deep, 30, {}, () => expect(other.events.reset).toBe(false));
    });
});
