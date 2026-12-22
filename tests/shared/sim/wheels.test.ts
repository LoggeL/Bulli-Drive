import { describe, expect, it } from 'vitest';
import { createGroundWorld, spawnCar } from '../../../src/shared/sim/scenarios.js';
import { createWheelContacts } from '../../../src/shared/sim/types.js';
import { stepVehicle } from '../../../src/shared/sim/world.js';
import { createVehicleParams } from '../../../src/shared/sim/vehicleClasses.js';
import { probeWheels } from '../../../src/shared/sim/wheels.js';
import type { SimWorld } from '../../../src/shared/world/colliders.js';

// Wheel geometry from pose and ground (docs/sim-v3-design.md, 2.3). The
// bulli: wheelbase 2.76 m, centre of gravity 54 % behind the front axle
// (1.49 m), track 1.573 m, suspension travel 0.2 m.
const world = (height: (x: number, z: number) => number) =>
    ({ groundHeight: height, terrainHeight: height, ramps: [], surfaceAt: (_x: number, z: number) => (z > 0 ? 5 : 0) }) as unknown as SimWorld;
const bulli = createVehicleParams('bulli');
const level = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0 };

describe('probeWheels', () => {
    it('puts FL, FR, RL, RR at the axles: left is +x and forward +z at yaw 0', () => {
        const wheels = createWheelContacts();
        probeWheels(level, bulli, 1, world(() => 0), wheels);
        const at = wheels.map(w => [w.x.toFixed(4), w.z.toFixed(4)].join(' '));
        expect(at).toEqual(['0.7865 1.4904', '-0.7865 1.4904', '0.7865 -1.2696', '-0.7865 -1.2696']);
        expect(wheels.map(w => w.contact)).toEqual([true, true, true, true]);
        for (const w of wheels) expect(w.travel).toBeCloseTo(0, 12);
        expect(wheels.map(w => w.surface)).toEqual([5, 5, 0, 0]);
    });

    it('a kerb of 10 cm under the left wheels compresses only them', () => {
        const wheels = createWheelContacts();
        probeWheels(level, bulli, 1, world(x => (x > 0 ? 0.1 : 0)), wheels);
        expect(wheels.map(w => Math.round(w.travel * 1000) / 1000)).toEqual([0.1, 0, 0.1, 0]);
    });

    it('nose down (pitch > 0) compresses the front, left side up (roll > 0) lets the left wheels hang', () => {
        const wheels = createWheelContacts();
        probeWheels({ ...level, pitch: 0.05 }, bulli, 1, world(() => 0), wheels);
        // 1.49 m · tan 0.05 = 7.5 cm, 1.27 m · tan 0.05 = 6.4 cm
        expect(wheels[0].travel).toBeCloseTo(0.0746, 3);
        expect(wheels[2].travel).toBeCloseTo(-0.0635, 3);
        probeWheels({ ...level, roll: 0.05 }, bulli, 1, world(() => 0), wheels);
        expect(wheels[0].travel).toBeCloseTo(-0.0394, 3);
        expect(wheels[1].travel).toBeCloseTo(0.0394, 3);
    });

    it('agrees with the sim about every wheel, on a slope and over a kerb', () => {
        // What the client draws for a remote car is what the server simulated
        const ground = createGroundWorld((x, z) => 0.1 * x + (z > 12 ? 0.08 : 0));
        const car = spawnCar(ground, 'a', 'bulli', 0, 0, 0.2, 15);
        const wheels = createWheelContacts();
        for (let tick = 0; tick < 90; tick++) {
            car.input.throttle = 200;
            car.input.steer = tick > 40 ? 80 : 0;
            stepVehicle(car, ground);
            probeWheels(car.state, car.params, 1, ground, wheels);
            for (let i = 0; i < 4; i++) {
                expect(wheels[i].contact, `tick ${tick} wheel ${i}`).toBe(car.wheels[i].contact);
                for (const key of ['travel', 'x', 'y', 'z'] as const) {
                    expect(Math.abs(wheels[i][key] - car.wheels[i][key]), `tick ${tick} wheel ${i} ${key}`).toBeLessThan(1e-9);
                }
            }
        }
    });

    it('in the air and upside down the wheels hang at full droop without contact', () => {
        const wheels = createWheelContacts();
        for (const pose of [{ ...level, y: 2 }, { ...level, y: 1, roll: Math.PI }]) {
            probeWheels(pose, bulli, 1, world(() => 0), wheels);
            for (const w of wheels) expect([w.contact, w.travel, w.surface]).toEqual([false, -0.2, -1]);
        }
    });
});
