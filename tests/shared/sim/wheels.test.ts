import { describe, expect, it } from 'vitest';
import { createWheelContacts } from '../../../src/shared/sim/types.js';
import { createVehicleParams } from '../../../src/shared/sim/vehicleClasses.js';
import { probeWheels } from '../../../src/shared/sim/wheels.js';
import type { SimWorld } from '../../../src/shared/world/colliders.js';

// Wheel geometry from pose and ground (docs/sim-v3-design.md, 2.3). The
// bulli: wheelbase 2.4 m, centre of gravity 55 % behind the front axle
// (1.32 m), track 1.37 m, suspension travel 0.27 m.
const world = (height: (x: number, z: number) => number) =>
    ({ groundHeight: height, surfaceAt: (_x: number, z: number) => (z > 0 ? 5 : 0) }) as unknown as SimWorld;
const bulli = createVehicleParams('bulli');
const level = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0 };

describe('probeWheels', () => {
    it('puts FL, FR, RL, RR at the axles: left is +x and forward +z at yaw 0', () => {
        const wheels = createWheelContacts();
        probeWheels(level, bulli, 1, world(() => 0), wheels);
        const at = wheels.map(w => [w.x, w.z].map(v => Math.round(v * 1000) / 1000));
        expect(at).toEqual([[0.685, 1.32], [-0.685, 1.32], [0.685, -1.08], [-0.685, -1.08]]);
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
        // 1.32 m · tan 0.05 = 6.6 cm, 1.08 m · tan 0.05 = 5.4 cm
        expect(wheels[0].travel).toBeCloseTo(0.066, 3);
        expect(wheels[2].travel).toBeCloseTo(-0.054, 3);
        probeWheels({ ...level, roll: 0.05 }, bulli, 1, world(() => 0), wheels);
        expect(wheels[0].travel).toBeCloseTo(-0.0343, 3);
        expect(wheels[1].travel).toBeCloseTo(0.0343, 3);
    });

    it('in the air and upside down the wheels hang at full droop without contact', () => {
        const wheels = createWheelContacts();
        for (const pose of [{ ...level, y: 2 }, { ...level, y: 1, roll: Math.PI }]) {
            probeWheels(pose, bulli, 1, world(() => 0), wheels);
            for (const w of wheels) expect([w.contact, w.travel, w.surface]).toEqual([false, -0.27, -1]);
        }
    });
});
