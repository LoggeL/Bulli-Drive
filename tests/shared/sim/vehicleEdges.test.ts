import { describe, expect, it } from 'vitest';
import { MEGA_SCALE } from '../../../src/shared/constants.js';
import { BTN_BOOST, BTN_RESET, DT } from '../../../src/shared/sim/constants.js';
import { createFlatWorld, FLAT_TERRAIN } from '../../../src/shared/sim/scenarios.js';
import { stepVehicle } from '../../../src/shared/sim/world.js';
import { createSimWorld } from '../../../src/shared/world/colliders.js';
import { drive, forwardSpeed, spawnCar, speedOf } from './helpers.js';

// Edges of the vehicle step (docs/phase-1a-design.md, 6.4-6.7 and 26) the
// golden runs on flat ground do not reach: no drive or boost in the air, no
// weathervaning, the speed clamp, landing, the drift event, the Mega scale
// rate, the reset and a slope along z. Values: gravity 9.81 m/s², |v| at
// most 90 m/s.

// A car in the air, 20 m above the flat ground, heading +z at speed
function flying(speed: number) {
    const world = createFlatWorld();
    const car = spawnCar(world, 'a', 'bulli', 0, 0, 0, speed);
    car.state.y = 20;
    car.state.grounded = false;
    car.state.airTicks = 30;
    return { world, car };
}

describe('in the air', () => {
    it('neither drives, brakes nor boosts: only the air drag acts', () => {
        const plain = flying(30), pushed = flying(30), braked = flying(30);
        pushed.car.state.boosting = true;
        pushed.car.state.boostMeter = 1;
        stepVehicle(plain.car, plain.world);
        drive(pushed.car, pushed.world, 1, { throttle: 255, buttons: BTN_BOOST });
        drive(braked.car, braked.world, 1, { brake: 255 });
        // The Bulli's drag is about 1.5 m/s² at its top speed of 50 m/s, so
        // about 0.55 m/s² at 30 m/s
        expect((30 - plain.car.state.vz) * 60).toBeGreaterThan(0.4);
        expect((30 - plain.car.state.vz) * 60).toBeLessThan(0.7);
        // (the pedals only turn the car, about its centre of gravity)
        expect(pushed.car.state.vz).toBeCloseTo(plain.car.state.vz, 12);
        expect(braked.car.state.vz).toBeCloseTo(plain.car.state.vz, 12);
        // Falling with GRAVITY for one tick
        expect(plain.car.state.vy).toBeCloseTo(-9.81 / 60, 4);
    });

    it('neither starts nor drains a boost; one held through the flight goes on after the landing', () => {
        // 26.3/26.9: no thrust in the air, so no drain (0.45/s) either; the
        // meter fills with AIR_FILL (0.10/s) from the 18th tick in the air.
        // 30 ticks from airTicks 30: + 0.10 · 30/60 = 0.05.
        const held = flying(30), fresh = flying(30);
        held.car.state.boosting = true;
        held.car.state.boostMeter = 0.5;
        fresh.car.state.boostMeter = 0.5;
        let started = 0;
        drive(held.car, held.world, 30, { throttle: 255, buttons: BTN_BOOST });
        drive(fresh.car, fresh.world, 30, { throttle: 255, buttons: BTN_BOOST }, () => {
            if (fresh.car.events.boostStarted) started++;
        });
        expect(held.car.state.boostMeter).toBeCloseTo(0.5 + 0.10 * 30 / 60, 12);
        expect(held.car.state.boosting).toBe(true);
        expect(fresh.car.state.boostMeter).toBeCloseTo(0.5 + 0.10 * 30 / 60, 12);
        expect(fresh.car.state.boosting).toBe(false);
        expect(started).toBe(0);
        // Back on the ground (1 cm above it, falling): the held boost drains
        // again without a new start
        held.car.state.y = 0.01;
        held.car.state.vy = -1;
        let restarted = 0;
        drive(held.car, held.world, 60, { throttle: 255, buttons: BTN_BOOST }, () => {
            if (held.car.events.boostStarted) restarted++;
        });
        expect(held.car.state.grounded).toBe(true);
        expect(held.car.state.boosting).toBe(true);
        expect(restarted).toBe(0);
        expect(held.car.state.boostMeter).toBeLessThan(0.55 - 0.45 * 50 / 60);
    });

    it('goes on turning as it took off, wherever it flies: the air does not swing the nose round', () => {
        // Flying 0.3 rad to the left of the nose, and turning at 0.4 rad/s
        const { world, car } = flying(0);
        car.state.vx = 30 * Math.sin(0.3);
        car.state.vz = 30 * Math.cos(0.3);
        car.state.yawRate = 0.4;
        drive(car, world, 60, {});
        expect(car.state.yawRate).toBeCloseTo(0.4, 9);
        expect(car.state.yaw).toBeCloseTo(0.4, 6);
    });

    it('never flies faster than 90 m/s horizontally', () => {
        const { world, car } = flying(0);
        car.state.vx = 72;
        car.state.vz = 96;   // 120 m/s
        stepVehicle(car, world);
        expect(speedOf(car)).toBeLessThanOrEqual(90 + 1e-9);
        expect(speedOf(car)).toBeGreaterThan(89.5);
        // The direction stays
        expect(car.state.vz / car.state.vx).toBeCloseTo(96 / 72, 9);
        const ground = createFlatWorld();
        const driving = spawnCar(ground, 'b', 'bulli', 0, 0, 0, 120);
        stepVehicle(driving, ground);
        expect(speedOf(driving)).toBeLessThanOrEqual(90 + 1e-9);
    });
});

describe('landing', () => {
    // The wheels 4 cm above the ground, falling at vy
    function landing(vy: number) {
        const { world, car } = flying(20);
        car.state.y = 0.04 + car.params.suspTravel;
        car.state.vy = vy;
        stepVehicle(car, world);
        return { world, car };
    }

    it('reports the impact, keeps the speed along the road, and the springs catch the body', () => {
        for (const fall of [4, 9]) {
            const { world, car } = landing(-fall);
            expect(car.state.grounded).toBe(true);
            // Plus the gravity of at most a tick
            expect(car.events.landedImpact).toBeGreaterThanOrEqual(fall);
            expect(car.events.landedImpact).toBeLessThan(fall + 9.81 * DT + 0.01);
            drive(car, world, 30, {});
            expect(car.state.vz).toBeGreaterThan(18);
            expect(Math.abs(car.state.vy)).toBeLessThan(2);
            expect(car.state.y).toBeGreaterThan(-car.params.suspTravel);
        }
    });
});

describe('drift event and Mega scale', () => {
    it('reports drifting while the drift counter runs', () => {
        const world = createFlatWorld();
        const car = spawnCar(world, 'a', 'bulli', 0, 0, 0, 20);
        stepVehicle(car, world);
        expect(car.events.drifting).toBe(false);
        // A drift under way, still in its hold time
        car.state.driftTicks = 5;
        stepVehicle(car, world);
        expect(car.state.driftTicks).toBe(6);
        expect(car.events.drifting).toBe(true);
    });

    it('grows by 1 - e^(-6 · DT) of the way per tick and snaps within 1e-4', () => {
        const world = createFlatWorld();
        const car = spawnCar(world, 'a', 'bulli', 0, 0, 0);
        car.mods.mega = true;
        stepVehicle(car, world);
        expect(car.state.scale).toBeCloseTo(1 + (MEGA_SCALE - 1) * (1 - Math.exp(-6 / 60)), 12);
        car.state.scale = MEGA_SCALE - 1.05e-4 / Math.exp(-6 / 60);
        stepVehicle(car, world);
        expect(car.state.scale).not.toBe(MEGA_SCALE);
        stepVehicle(car, world);
        expect(car.state.scale).toBe(MEGA_SCALE);
    });
});

describe('reset', () => {
    // (Its push-out and boost stop are backed up within the same tick by the
    // world collision and the boost rule, so only the outcome is checked)
    it('lands a car in the air, not boosting, out of the building it is in', () => {
        const world = createFlatWorld([{ kind: 'box', x: 0, z: 0, hw: 5, hd: 5, top: Infinity }]);
        const car = spawnCar(world, 'a', 'bulli', 0, -5.5, 0, 0);
        car.state.boosting = true;
        car.state.boostMeter = 1;
        drive(car, world, 29, { buttons: BTN_RESET });
        // In the air over the building's edge when the reset comes
        car.state.y = 4;
        car.state.grounded = false;
        car.state.airTicks = 40;
        drive(car, world, 1, { buttons: BTN_RESET | BTN_BOOST });
        expect(car.events.reset).toBe(true);
        expect(car.state.grounded).toBe(true);
        expect(car.state.y).toBe(0);
        expect(car.state.boosting).toBe(false);
        // Pushed out: the front circle (1.3 m at +0.7 m) ends before z = -5
        expect(car.state.z + 0.7 + 1.3).toBeLessThanOrEqual(-5 + 1e-6);
    });
});

describe('slopes', () => {
    it('rolls downhill along z as well as along x', () => {
        // h = 30·sin(0.01·x) + 30·cos(0.01·z); at (50π, 50π) the slope is
        // 0 along x and -0.3 along z (downhill towards +z)
        const terrain = { ...FLAT_TERRAIN, size: 4000, frequency1: 0.01, amplitude1: 30 };
        const world = createSimWorld(terrain, [], []);
        const at = 50 * Math.PI;
        expect(world.groundHeight(at, at + 0.5) - world.groundHeight(at, at - 0.5)).toBeCloseTo(-0.3, 3);
        const down = spawnCar(world, 'a', 'bulli', at, at, 0, 2);
        drive(down, world, 60, {});
        expect(forwardSpeed(down.state)).toBeGreaterThan(2.8);
        expect(down.state.x).toBeCloseTo(at, 1);
        // Facing uphill it slows down faster than on the flat (0.3 · 9.81
        // m/s² on top of about 1.9 m/s² of drag): below 1.5 m/s in 10 ticks
        const up = spawnCar(world, 'b', 'bulli', at, at, Math.PI, 2);
        drive(up, world, 10, {});
        expect(forwardSpeed(up.state)).toBeLessThan(1.5);
        const flat = createFlatWorld();
        const level = spawnCar(flat, 'c', 'bulli', 0, 0, Math.PI, 2);
        drive(level, flat, 10, {});
        expect(forwardSpeed(level.state)).toBeGreaterThan(1.6);
    });
});
