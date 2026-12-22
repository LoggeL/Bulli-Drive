import { describe, expect, it } from 'vitest';
import { DT } from '../../../src/shared/sim/constants.js';
import { cosineBump, createFlatWorld, createGroundWorld } from '../../../src/shared/sim/scenarios.js';
import type { CarClassId, SimCar } from '../../../src/shared/sim/types.js';
import { CAR_CLASS_IDS, VEHICLE_CLASSES } from '../../../src/shared/sim/vehicleClasses.js';
import { stepVehicle } from '../../../src/shared/sim/world.js';
import type { RampDef, SimWorld } from '../../../src/shared/world/colliders.js';
import { createLongWorld, DEG, drive, energyOf, forwardSpeed, spawnCar, speedOf } from './helpers.js';

// Four springs under a rigid body (docs/sim-v3-design.md, 5): the loads and
// motions a textbook gives for the class's numbers, and above all that no
// edge, crest or landing makes energy.

const G = 9.81;
const loads = (car: SimCar) => car.wheels.map(wheel => wheel.load);
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

describe('wheel loads', () => {
    it('carry m·g·b/L in front and m·g·a/L behind at rest', () => {
        const world = createFlatWorld();
        for (const classId of CAR_CLASS_IDS) {
            const car = spawnCar(world, 'a', classId, 0, 0, 0);
            drive(car, world, 5, {});
            const { mass, cgFront } = VEHICLE_CLASSES[classId];
            const [fl, fr, rl, rr] = loads(car);
            expect(fl / (mass * G * (1 - cgFront) / 2), classId).toBeCloseTo(1, 6);
            expect(fr / fl).toBeCloseTo(1, 9);
            expect(rl / (mass * G * cgFront / 2), classId).toBeCloseTo(1, 6);
            expect(rr / rl).toBeCloseTo(1, 9);
            // It neither sinks nor rises: the pose is the rest position
            expect(car.state.y).toBe(0);
            expect(car.wheels.every(wheel => wheel.travel === 0)).toBe(true);
        }
    });

    it('settle there from a displaced pose', () => {
        const world = createFlatWorld();
        for (const classId of CAR_CLASS_IDS) {
            const car = spawnCar(world, 'a', classId, 0, 0, 0);
            Object.assign(car.state, { y: 0.08, pitch: 2 * DEG, roll: -3 * DEG });
            drive(car, world, 240, {});
            const { mass, cgFront } = VEHICLE_CLASSES[classId];
            expect(Math.abs(loads(car)[0] / (mass * G * (1 - cgFront) / 2) - 1), classId).toBeLessThan(0.02);
            expect(Math.abs(car.state.y)).toBeLessThan(0.002);
            expect(Math.abs(car.state.roll)).toBeLessThan(0.1 * DEG);
        }
    });

    it('move m·a·h/L to the front under the brakes, and the nose dips', () => {
        const world = createLongWorld();
        for (const classId of CAR_CLASS_IDS) {
            const p = VEHICLE_CLASSES[classId];
            const car = spawnCar(world, 'a', classId, 0, 0, 0, 30);
            let front = 0, a = 0, h = 0;
            // The mean of ticks 40-60, once the pitching has died down
            drive(car, world, 40, { brake: 200 });
            for (let tick = 0; tick < 20; tick++) {
                const v = forwardSpeed(car.state);
                drive(car, world, 1, { brake: 200 });
                a += (v - forwardSpeed(car.state)) / DT / 20;
                const [fl, fr, rl, rr] = loads(car);
                front += (fl + fr - (fl + fr + rl + rr) * (1 - p.cgFront)) / 20;
                h += (p.cgHeight + car.state.y) / 20;
            }
            expect(a, classId).toBeGreaterThan(6);
            const expected = p.mass * a * h / p.wheelbase;
            // (the air drag pushes at the centre of gravity: within 6 %)
            expect(front / expected, classId).toBeGreaterThan(0.94);
            expect(front / expected, classId).toBeLessThan(1.06);
            expect(car.state.pitch, classId).toBeGreaterThan(0.3 * DEG);
        }
    });

    it('move m·a·h to the outer wheels in a corner, and the body leans out', () => {
        const world = createLongWorld();
        for (const classId of CAR_CLASS_IDS) {
            const p = VEHICLE_CLASSES[classId];
            const car = spawnCar(world, 'a', classId, 0, 0, 0, 20);
            const input = () => ({ steer: 40, throttle: speedOf(car) < 20 ? 160 : 0 });
            drive(car, world, 180, input);
            let moment = 0, lateral = 0;
            for (let tick = 0; tick < 60; tick++) {
                const { vx, vz } = car.state;
                drive(car, world, 1, input);
                const s = car.state;
                // Left turn: accelerating towards +x of the car, load on the right
                lateral += ((s.vx - vx) * Math.cos(s.yaw) - (s.vz - vz) * Math.sin(s.yaw)) / DT / 60;
                const [fl, fr, rl, rr] = loads(car);
                moment += (fr + rr - fl - rl) * p.trackWidth / 2 / 60;
            }
            expect(lateral, classId).toBeGreaterThan(3);
            // The lean itself puts m·g·h·sin(roll) on top
            const expected = p.mass * p.cgHeight * (lateral + G * Math.sin(car.state.roll));
            expect(moment / expected, classId).toBeGreaterThan(0.93);
            expect(moment / expected, classId).toBeLessThan(1.07);
            // Left side up in a left turn
            expect(car.state.roll, classId).toBeGreaterThan(0.2 * DEG);
        }
    });

    it('lean in the order of the cars: the Bulli most, the 356 least', () => {
        const world = createLongWorld();
        const lean = (classId: CarClassId) => {
            const car = spawnCar(world, 'a', classId, 0, 0, 0, 22);
            let lateral = 0;
            const input = () => ({ steer: 45, throttle: speedOf(car) < 22 ? 160 : 0 });
            drive(car, world, 180, input);
            const { vx, vz } = car.state;
            drive(car, world, 60, input);
            lateral = Math.hypot(car.state.vx - vx, car.state.vz - vz);
            // Per second of the same change of velocity
            return car.state.roll / (2 * speedOf(car) * Math.sin(Math.min(1.5, lateral / speedOf(car) / 2)));
        };
        const all = Object.fromEntries(CAR_CLASS_IDS.map(id => [id, lean(id)]));
        for (const other of ['pickup', 'sport', 'beetle'] as const) expect(all.bulli, other).toBeGreaterThan(all[other]);
        for (const other of ['pickup', 'bulli', 'beetle', 'jeep'] as const) expect(all.sport, other).toBeLessThan(all[other]);
    });
});

describe('springs and dampers', () => {
    it('swing at the class\'s frequency without dampers, and lose none of the height for it', () => {
        const world = createFlatWorld();
        for (const classId of CAR_CLASS_IDS) {
            const car = spawnCar(world, 'a', classId, 0, 0, 0);
            car.base.suspDamping = 0;
            car.state.y = 0.03;
            const crossings: number[] = [];
            let before = car.state.y, high = 0;
            drive(car, world, 300, {}, tick => {
                const y = car.state.y;
                if (before < 0 && y >= 0) crossings.push((tick + before / (before - y)) * DT);
                before = y;
                if (tick > 200) high = Math.max(high, y);
            });
            const period = (crossings.at(-1)! - crossings[0]) / (crossings.length - 1);
            expect(period * VEHICLE_CLASSES[classId].suspFreq, classId).toBeGreaterThan(0.99);
            expect(period * VEHICLE_CLASSES[classId].suspFreq, classId).toBeLessThan(1.01);
            expect(high, classId).toBeLessThan(0.0305);
            expect(high, classId).toBeGreaterThan(0.027);
        }
    });

    it('come to rest within 1.5 s with the dampers', () => {
        const world = createFlatWorld();
        for (const classId of CAR_CLASS_IDS) {
            const car = spawnCar(world, 'a', classId, 0, 0, 0);
            car.state.y = -0.08;
            drive(car, world, 90, {});
            expect(Math.abs(car.state.y), classId).toBeLessThan(0.004);
            expect(Math.abs(car.state.vy), classId).toBeLessThan(0.04);
        }
    });

    it('take a kerb of 12 cm wheel by wheel: only the left side rises', () => {
        // Kerb for x > 0.3 (the car's left) from z = 10 on
        const world = createGroundWorld((x, z) => x > 0.3 && z > 10 ? 0.12 : 0);
        const car = spawnCar(world, 'a', 'bulli', 0, 0, 0, 10);
        let left = 0, right = 0, roll = 0;
        drive(car, world, 90, {}, () => {
            left = Math.max(left, car.wheels[0].travel);
            right = Math.max(right, car.wheels[1].travel);
            roll = Math.max(roll, car.state.roll);
        });
        expect(left).toBeGreaterThan(0.06);
        expect(right).toBeLessThan(0.05);
        // Left side up, at most what the kerb alone tilts: 0.12 m over the track, with some overshoot
        expect(roll).toBeGreaterThan(0.5 * Math.atan(0.12 / 1.573));
        expect(roll).toBeLessThan(2 * Math.atan(0.12 / 1.573));
        expect(car.state.roll).toBeGreaterThan(0.02);
    });
});

describe('energy', () => {
    // Coasts from z0 for some ticks and returns the most the energy ever
    // rose above its lowest value before, as a share of the start's
    function gain(world: SimWorld, classId: CarClassId, speed: number, z0: number, ticks: number, yaw = 0, x = 0) {
        const car = spawnCar(world, 'a', classId, x, z0, yaw, speed);
        // Without the gears: their engine turns along and is not counted
        car.base.redline = 1e-6;
        stepVehicle(car, world);
        const start = energyOf(car);
        let least = start, most = 0, air = 0, top = -Infinity;
        drive(car, world, ticks, {}, () => {
            const e = energyOf(car);
            if (e - least > most) most = e - least;
            if (e < least) least = e;
            if (!car.state.grounded) air++;
            top = Math.max(top, car.state.y);
        });
        return { gain: most / start, air, top, car };
    }

    it('only falls while coasting over kerbs, waves, ramps and their edges', () => {
        const ramp: RampDef = { x: 0, z: 40, yaw: 0, width: 8, length: 12, height: 1.8 };
        const worlds: [string, SimWorld][] = [
            ['kerb 15 cm', createGroundWorld((_x, z) => z > 30 ? 0.15 : 0)],
            ['kerb down', createGroundWorld((_x, z) => z > 30 ? 0 : 0.2)],
            ['waves', createGroundWorld((_x, z) => z > 20 && z < 100 ? 0.15 * (1 - Math.cos(z * 0.6)) : 0)],
            ['washboard', createGroundWorld((_x, z) => z > 20 && z < 60 ? 0.03 * (1 - Math.cos(z * 4)) : 0)],
            ['bump', createGroundWorld(cosineBump(1.5, 14, 40))],
            ['ramp', createFlatWorld([], [ramp])],
            ['bank 100 %', createGroundWorld((_x, z) => Math.min(2.5, Math.max(0, z - 30)))]
        ];
        for (const [name, world] of worlds) {
            for (const classId of CAR_CLASS_IDS) {
                for (const speed of [8, 18, 35]) {
                    const run = gain(world, classId, speed, 0, 300);
                    // 1 % for the drops within a tick the sum does not see
                    expect(run.gain, `${name}, ${classId} at ${speed} m/s`).toBeLessThan(0.01);
                }
            }
        }
    });

    it('does not come from hitting a step at an angle either', () => {
        const world = createGroundWorld((x, z) => x + z > 20 ? 0.18 : 0);
        for (const classId of CAR_CLASS_IDS) {
            for (const yaw of [0, 60, 80]) {
                const run = gain(world, classId, 22, 0, 240, yaw * DEG);
                expect(run.gain, `${classId} at ${yaw}°`).toBeLessThan(0.01);
                expect(run.top, `${classId} at ${yaw}°`).toBeLessThan(1);
            }
        }
    });

    it('is never made by a bank too steep to drive up: no higher than v²/2g, no faster than before', () => {
        for (const grade of [2, 3, 6]) {
            const world = createGroundWorld((_x, z) => Math.min(3, Math.max(0, grade * (z - 30))));
            for (const classId of CAR_CLASS_IDS) {
                for (const speed of [8, 18, 35]) {
                    const car = spawnCar(world, 'a', classId, 0, 15, 0, speed);
                    const start = energyOf(car);
                    let most = 0, top = 0;
                    drive(car, world, 200, {}, () => {
                        most = Math.max(most, energyOf(car));
                        top = Math.max(top, car.state.y);
                    });
                    const label = `${classId} at ${speed} m/s into ${grade * 100} %`;
                    expect(most, label).toBeLessThan(1.001 * start);
                    expect(top, label).toBeLessThan(0.5 * speed * speed / (2 * G) + 1);
                }
            }
        }
    });

    it('costs a car the speed of the step it climbs: v² falls by at least 2·g·h', () => {
        // Up onto a plateau 0.2 m higher, compared with the flat
        const flat = gain(createFlatWorld(), 'bulli', 10, 0, 120).car;
        const up = gain(createGroundWorld((_x, z) => z > 5 ? 0.2 : 0), 'bulli', 10, 0, 120).car;
        expect(speedOf(flat) ** 2 - speedOf(up) ** 2).toBeGreaterThan(2 * G * 0.2);
    });
});

describe('crests and jumps', () => {
    // Speed held at v over the ground, so the vertical motion alone counts
    function over(world: SimWorld, classId: CarClassId, v: number, z0: number, distance: number) {
        const car = spawnCar(world, 'a', classId, 0, z0, 0, v);
        let air = 0;
        for (let tick = 0; tick < distance / v * 60; tick++) {
            car.state.vx = 0;
            car.state.vz = v;
            stepVehicle(car, world);
            if (!car.state.grounded) air++;
        }
        return air;
    }

    it('leaves a crest of radius R from v²/R = g on', () => {
        // Parabola y = -z²/2R between grades of 25 %: v* = √(9.81 · 60) = 24.3 m/s
        const R = 60, half = R * 0.25;
        const world = createGroundWorld((_x, z) => Math.abs(z) < half ? -z * z / (2 * R) : -(Math.abs(z) - half / 2) * 0.25);
        const limit = Math.sqrt(G * R);
        for (const classId of CAR_CLASS_IDS) {
            expect(over(world, classId, 0.85 * limit, -40, 80), classId).toBe(0);
            expect(over(world, classId, 1.25 * limit, -40, 80), classId).toBeGreaterThan(8);
        }
    });

    it('flies off a ramp as far as its lip speed says', () => {
        // 12 m long, 1.8 m high (15 %): the ground rises at 0.15·v; the body
        // follows on its springs, a soft one a little late. From the lip,
        // 1.8 m up, it flies t = (vy + √(vy² + 2·9.81·1.8))/9.81
        const world = createFlatWorld([], [{ x: 0, z: 0, yaw: 0, width: 8, length: 12, height: 1.8 }]);
        for (const classId of CAR_CLASS_IDS) {
            const car = spawnCar(world, 'a', classId, 0, -40, 0, 26);
            let off: { z: number; vy: number; vz: number } | null = null, landed = NaN;
            drive(car, world, 240, {}, () => {
                const s = car.state;
                if (!off && !s.grounded && s.z > 5) off = { z: s.z, vy: s.vy, vz: s.vz };
                if (off && Number.isNaN(landed) && s.grounded) landed = s.z;
            });
            const { z, vy, vz } = off!;
            expect(vy, classId).toBeGreaterThan(0.6 * 0.15 * vz);
            expect(vy, classId).toBeLessThan(1.25 * 0.15 * vz);
            const flight = vz * (vy + Math.sqrt(vy * vy + 2 * G * 1.8)) / G;
            expect(landed - z, classId).toBeGreaterThan(0.85 * flight);
            expect(landed - z, classId).toBeLessThan(1.1 * flight);
        }
    });

    it('swallows a landing from 3 m and from 8 m: no catapult, on its wheels, at rest after 2.5 s', () => {
        for (const drop of [3, 8]) {
            for (const classId of CAR_CLASS_IDS) {
                const world = createLongWorld();
                const car = spawnCar(world, 'a', classId, 0, 0, 0, 20);
                car.state.y = drop;
                car.state.grounded = false;
                let landed = -1, impact = 0, rebound = 0, lowest = 0;
                drive(car, world, 240, {}, tick => {
                    if (landed < 0 && car.state.grounded) { landed = tick; impact = car.events.landedImpact; }
                    if (landed >= 0) {
                        rebound = Math.max(rebound, car.state.y);
                        lowest = Math.min(lowest, car.state.y);
                    }
                });
                const label = `${classId} from ${drop} m`;
                // The wheels hang down their travel, so they arrive a little earlier
                const fall = Math.sqrt(2 * G * drop);
                expect(impact, label).toBeGreaterThan(0.93 * fall);
                expect(impact, label).toBeLessThan(1.01 * fall);
                expect(rebound, label).toBeLessThan(0.12 * drop);
                expect(lowest, label).toBeGreaterThan(-0.45);
                expect(Math.abs(car.state.vy), label).toBeLessThan(0.05);
                expect(Math.abs(car.state.pitch) + Math.abs(car.state.roll), label).toBeLessThan(2 * DEG);
                expect(speedOf(car), label).toBeGreaterThan(10);
            }
        }
    });

    it('reports the landing once, with the speed across the ground, ∇h·v − vy', () => {
        // Level flight at 20 m/s, falling at 3 m/s, onto a 20 % uphill: the
        // ground comes up at 4 m/s, gravity adds a little on the way
        const world = createGroundWorld((_x, z) => 0.2 * z);
        const car = spawnCar(world, 'a', 'bulli', 0, 0, 0, 20);
        Object.assign(car.state, { y: 0.4, vy: -3, vx: 0, vz: 20, pitch: 0, grounded: false, airTicks: 5 });
        const impacts: number[] = [];
        drive(car, world, 30, {}, () => {
            if (car.events.landedImpact > 0) impacts.push(car.events.landedImpact);
        });
        expect(impacts[0]).toBeGreaterThan(6.9);
        expect(impacts[0]).toBeLessThan(8.5);
    });

    it('never falls through the ground, at 85 m/s over bumps and into a steep hill', () => {
        const world = createGroundWorld((_x, z) => {
            if (z > 0 && z < 60) return z % 20 < 12 ? 0.2 * (1 - Math.cos(2 * Math.PI * (z % 20) / 12)) : 0;
            return z > 100 ? 0.6 * (z - 100) : 0;
        });
        for (const classId of CAR_CLASS_IDS) {
            const car = spawnCar(world, 'a', classId, 0, -40, 0, 85);
            let lowest = Infinity;
            drive(car, world, 240, {}, () => {
                const s = car.state;
                // The centre of gravity stays over the ground
                const centre = s.y + Math.cos(s.pitch) * Math.cos(s.roll) * car.params.cgHeight;
                lowest = Math.min(lowest, centre - world.groundHeight(s.x, s.z));
                if (!Number.isFinite(s.y + s.vy + s.pitch)) lowest = NaN;
            });
            expect(lowest, classId).toBeGreaterThan(0.1);
        }
    });
});
