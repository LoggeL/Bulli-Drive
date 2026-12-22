import { describe, expect, it } from 'vitest';
import { SURFACE } from '../../../src/shared/map/types.js';
import { BTN_HANDBRAKE, DT } from '../../../src/shared/sim/constants.js';
import { createFlatWorld, createGroundWorld } from '../../../src/shared/sim/scenarios.js';
import { SIM_SURFACE_ICE, SIM_SURFACE_SNOW } from '../../../src/shared/sim/surfaces.js';
import { loadGrip, tireCurve } from '../../../src/shared/sim/tire.js';
import type { CarClassId, SimCar } from '../../../src/shared/sim/types.js';
import { CAR_CLASS_IDS, VEHICLE_CLASSES } from '../../../src/shared/sim/vehicleClasses.js';
import type { SimWorld } from '../../../src/shared/world/colliders.js';
import { createLongWorld, DEG, drive, forwardSpeed, slipAngle, spawnCar, speedOf } from './helpers.js';

// The tyres (docs/sim-v3-design.md, 5): one friction circle for driving,
// braking and cornering, wheels that turn on their own, and a car that
// stands where it was parked.

const G = 9.81;
const road = createLongWorld();
const spins = (car: SimCar) => [car.state.wFL, car.state.wFR, car.state.wRL, car.state.wRR];
const on = (surface: number): SimWorld => ({ ...createLongWorld(), surfaceAt: () => surface });

describe('tireCurve', () => {
    it('rises to 1 at the peak slip and falls towards the sliding friction', () => {
        expect(tireCurve(0, 0.8)).toBe(0);
        expect(tireCurve(1, 0.8)).toBe(1);
        let before = 0;
        for (let rho = 0.05; rho <= 1; rho += 0.05) {
            const now = tireCurve(rho, 0.8);
            expect(now).toBeGreaterThan(before);
            before = now;
        }
        before = 1;
        for (let rho = 1.05; rho < 60; rho *= 1.3) {
            const now = tireCurve(rho, 0.8);
            expect(now).toBeLessThan(before);
            expect(now).toBeGreaterThan(0.8);
            before = now;
        }
        expect(tireCurve(1000, 0.8)).toBeCloseTo(0.8, 2);
        // No kink at the peak: the grip changes by less than 1 % either side
        expect(tireCurve(1.05, 0.8)).toBeGreaterThan(0.99);
        expect(tireCurve(0.95, 0.8)).toBeGreaterThan(0.99);
    });
});

describe('load sensitivity', () => {
    it('gives a heavier loaded tyre more force but less per load', () => {
        expect(loadGrip(3000, 3000)).toBe(1);
        expect(loadGrip(6000, 3000)).toBeLessThan(1);
        expect(loadGrip(1500, 3000)).toBeGreaterThan(1);
        for (let load = 300; load < 15000; load += 300) {
            expect(loadGrip(load + 300, 3000) * (load + 300), `${load} N`).toBeGreaterThan(loadGrip(load, 3000) * load);
        }
    });
});

describe('friction circle', () => {
    // Largest horizontal acceleration (g) of a car over a run
    function hardest(classId: CarClassId, speed: number, input: Parameters<typeof drive>[3], ticks = 120) {
        const car = spawnCar(road, 'a', classId, 0, 0, 0, speed);
        let most = 0;
        let { vx, vz } = car.state;
        drive(car, road, ticks, input, tick => {
            // Mean of three ticks: the springs' swing on the load averages out a little
            if (tick % 6 !== 5) return;
            most = Math.max(most, Math.hypot(car.state.vx - vx, car.state.vz - vz) / (6 * DT) / G);
            ({ vx, vz } = car.state);
        });
        return most;
    }

    it('never lets the four tyres push harder than μ·m·g plus downforce, whatever is asked of them', () => {
        for (const classId of CAR_CLASS_IDS) {
            const p = VEHICLE_CLASSES[classId];
            // Best grip of the class, a little more on the lighter loaded
            // inner tyres, the downforce at 40 m/s and the air drag
            const limit = Math.max(p.gripFront, p.gripRear) * 1.05 * (1 + p.aeroGrip * (40 / p.topSpeed) ** 2) + 0.1;
            for (const input of [
                { steer: 127, throttle: 255 }, { steer: 127, brake: 255 }, { brake: 255 },
                { steer: 127, throttle: 255, buttons: BTN_HANDBRAKE }
            ]) {
                expect(hardest(classId, 40, input), `${classId} ${JSON.stringify(input)}`).toBeLessThan(limit);
            }
        }
    });

    it('takes from cornering what braking uses: the path is wider with the brakes on', () => {
        for (const classId of CAR_CLASS_IDS) {
            const turn = (brake: number) => {
                const car = spawnCar(road, 'a', classId, 0, 0, 0, 30);
                drive(car, road, 30, { steer: 127, brake });
                const s = car.state;
                // Turn of the velocity per metre: the curvature of the path
                return Math.atan2(s.vx, s.vz) / Math.hypot(s.x, s.z);
            };
            expect(turn(255), classId).toBeLessThan(0.85 * turn(0));
            expect(turn(255), classId).toBeGreaterThan(0.1 * turn(0));
        }
    });
});

describe('wheels', () => {
    it('roll with the road: speed over radius, the outer ones faster in a corner', () => {
        const car = spawnCar(road, 'a', 'bulli', 0, 0, 0, 20);
        drive(car, road, 60, { throttle: 60 });
        for (const w of spins(car)) expect(w * 0.383 / forwardSpeed(car.state)).toBeCloseTo(1, 1);
        drive(car, road, 60, { throttle: 60, steer: 60 });
        // Left turn: the right wheels are outside
        expect(car.state.wFR).toBeGreaterThan(car.state.wFL + 1);
        expect(car.state.wRR).toBeGreaterThan(car.state.wRL + 0.5);
    });

    it('lock at the rear with the handbrake, and only there', () => {
        for (const classId of CAR_CLASS_IDS) {
            const car = spawnCar(road, 'a', classId, 0, 0, 0, 25);
            drive(car, road, 20, { buttons: BTN_HANDBRAKE });
            expect(car.state.wRL, classId).toBe(0);
            expect(car.state.wRR, classId).toBe(0);
            expect(car.state.wFL * car.params.wheelRadius / forwardSpeed(car.state), classId).toBeGreaterThan(0.95);
            // Sliding rear tyres show, rolling front ones do not
            expect(car.wheels[2].slip, classId).toBeGreaterThan(0.8);
            expect(car.wheels[0].slip, classId).toBe(0);
        }
    });

    it('do not lock under the foot brake, on tarmac as on ice', () => {
        for (const surface of [SURFACE.asphalt, SIM_SURFACE_ICE]) {
            for (const classId of CAR_CLASS_IDS) {
                const world = on(surface);
                const car = spawnCar(world, 'a', classId, 0, 0, 0, 25);
                let slowest = 1;
                drive(car, world, 400, { brake: 255 }, () => {
                    const u = forwardSpeed(car.state);
                    if (u < 3) return;
                    for (const w of spins(car)) slowest = Math.min(slowest, w * car.params.wheelRadius / u);
                });
                expect(slowest, `${classId} on ${surface}`).toBeGreaterThan(0.75);
            }
        }
    });

    it('spin up on ice under power; the all-wheel drive pulls away faster', () => {
        const world = on(SIM_SURFACE_ICE);
        const run = (classId: CarClassId) => {
            const car = spawnCar(world, 'a', classId, 0, 0, 0);
            let slip = 0;
            drive(car, world, 120, { throttle: 255 }, () => {
                slip = Math.max(slip, car.state.wRL * car.params.wheelRadius - forwardSpeed(car.state));
            });
            return { speed: speedOf(car), slip };
        };
        const all = Object.fromEntries(CAR_CLASS_IDS.map(id => [id, run(id)]));
        for (const id of ['bulli', 'pickup', 'sport', 'beetle'] as const) {
            expect(all[id].slip, id).toBeGreaterThan(0.5);
            expect(all.jeep.speed, id).toBeGreaterThan(1.3 * all[id].speed);
        }
    });

    it('reach the limited wheelspin of the assist, more of it in the standard profile', () => {
        const world = on(SIM_SURFACE_SNOW);
        const spin = (profile: 'standard' | 'touch') => {
            const car = spawnCar(world, 'a', 'sport', 0, 0, 0, 10, profile);
            let slip = 0;
            drive(car, world, 30, { throttle: 255 }, () => {
                slip = Math.max(slip, car.state.wRL * 0.375 / forwardSpeed(car.state) - 1);
            });
            return slip;
        };
        expect(spin('standard')).toBeGreaterThan(spin('touch') + 0.02);
        expect(spin('standard')).toBeLessThan(0.4);
    });
});

describe('braking', () => {
    it('takes v²/2a from 100 km/h with the class\'s deceleration, helped a little by the drag', () => {
        const v = 100 / 3.6;
        for (const classId of CAR_CLASS_IDS) {
            const car = spawnCar(road, 'a', classId, 0, 0, 0, v);
            let ticks = 0;
            while (speedOf(car) > 0.05 && ticks++ < 600) drive(car, road, 1, { brake: 255 });
            const distance = v * v / (2 * VEHICLE_CLASSES[classId].brakeDecel);
            expect(car.state.z, classId).toBeGreaterThan(0.88 * distance);
            expect(car.state.z, classId).toBeLessThan(1.05 * distance);
            expect(car.state.z, classId).toBeLessThan(40);
            // Straight, and it does not roll back (a rock on the springs aside)
            expect(Math.abs(car.state.x), classId).toBeLessThan(0.01);
            expect(forwardSpeed(car.state), classId).toBeGreaterThan(-0.05);
        }
    });

    it('is limited by the grip on slippery ground: about v²/(2·μ·g) on ice', () => {
        const world = on(SIM_SURFACE_ICE);
        const v = 15;
        for (const classId of CAR_CLASS_IDS) {
            const p = VEHICLE_CLASSES[classId];
            const car = spawnCar(world, 'a', classId, 0, 0, 0, v);
            let ticks = 0;
            while (speedOf(car) > 0.05 && ticks++ < 1200) drive(car, world, 1, { brake: 255 });
            // Ice: grip 0.35 (surfaces.ts), times the class off the tarmac
            const mu = 0.35 * p.offroadGrip * (p.gripFront + p.gripRear) / 2;
            expect(car.state.z, classId).toBeGreaterThan(0.85 * v * v / (2 * mu * G));
            expect(car.state.z, classId).toBeLessThan(1.2 * v * v / (2 * mu * G));
        }
    });
});

describe('standing still', () => {
    it('comes to a stop without trembling and then stays bit for bit', () => {
        for (const classId of CAR_CLASS_IDS) {
            const car = spawnCar(road, 'a', classId, 0, 0, 0.7, 8);
            let turns = 0, before = 1;
            drive(car, road, 900, {}, () => {
                const u = forwardSpeed(car.state);
                if (u * before < 0) turns++;
                if (u !== 0) before = u;
            });
            expect(speedOf(car), classId).toBe(0);
            // It may rock on its springs once or twice, no more
            expect(turns, classId).toBeLessThanOrEqual(3);
            const parked = { ...car.state };
            drive(car, road, 120, {});
            expect({ ...car.state, wallTicks: 0, rpm: 0 }, classId).toEqual({ ...parked, wallTicks: 0, rpm: 0 });
        }
    });

    it('holds on a slope up to 50 %, nose up, nose down and across', () => {
        for (const slope of [0.15, 0.5]) {
            for (const classId of CAR_CLASS_IDS) {
                for (const yaw of [0, 90, 180, 30]) {
                    const world = createGroundWorld((_x, z) => slope * z);
                    const car = spawnCar(world, 'a', classId, 0, 0, yaw * DEG);
                    drive(car, world, 60, {});
                    const { x, z } = car.state;
                    drive(car, world, 540, {});
                    const label = `${classId} at ${yaw}° on ${slope * 100} %`;
                    expect(Math.hypot(car.state.x - x, car.state.z - z), label).toBeLessThan(0.03);
                    expect(Math.hypot(x, z), label).toBeLessThan(0.06);
                    expect(speedOf(car), label).toBeLessThan(0.01);
                }
            }
        }
    });

    it('slides down an icy slope steeper than the grip, with g·(sin − μ·cos)', () => {
        // 60 %: sin 0.5145, cos 0.8575. The Bulli's locked tyres on ice slide at
        // 0.35 · 0.9 · their grip · their sliding share
        const world = { ...createGroundWorld((_x, z) => -0.6 * z), surfaceAt: () => SIM_SURFACE_ICE };
        const p = VEHICLE_CLASSES.bulli;
        const car = spawnCar(world, 'a', 'bulli', 0, 0, 90 * DEG);
        drive(car, world, 120, {});
        const mu = 0.35 * 0.9 * (p.gripFront * p.slideFront + p.gripRear * p.slideRear) / 2;
        const along = G * (0.5145 - mu * 0.8575);
        const speed = Math.hypot(car.state.vx, car.state.vy, car.state.vz);
        expect(speed).toBeGreaterThan(0.75 * along * 2);
        expect(speed).toBeLessThan(1.2 * along * 2);
    });

    it('gets going again on the slope', () => {
        const world = createGroundWorld((_x, z) => 0.3 * z);
        for (const classId of CAR_CLASS_IDS) {
            const car = spawnCar(world, 'a', classId, 0, 0, 0);
            drive(car, world, 60, {});
            let back = 0;
            drive(car, world, 120, { throttle: 255 }, () => { back = Math.min(back, car.state.z); });
            expect(car.state.z, classId).toBeGreaterThan(4);
            expect(back, classId).toBeGreaterThan(-0.1);
        }
    });
});

describe('sliding sideways', () => {
    it('loses speed at the sliding friction: about 0.8-1 of the grip, and turns to its path', () => {
        const world = createFlatWorld();
        const car = spawnCar(world, 'a', 'bulli', 0, 0, 0);
        // Straight sideways at 12 m/s
        car.state.vx = 12;
        drive(car, world, 30, {});
        const p = VEHICLE_CLASSES.bulli;
        const decel = (12 - speedOf(car)) / 0.5 / G;
        expect(decel).toBeGreaterThan(0.75 * p.gripRear * p.slideRear);
        expect(decel).toBeLessThan(1.05 * p.gripRear);
        expect(Math.abs(slipAngle(car.state))).toBeLessThan(Math.PI);
    });
});
