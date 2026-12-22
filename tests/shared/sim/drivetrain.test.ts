import { describe, expect, it } from 'vitest';
import { BTN_BOOST, DT, SIM_TUNING as T, V_ABS } from '../../../src/shared/sim/constants.js';
import { engineTorque, gearSpeed, GEARS } from '../../../src/shared/sim/drivetrain.js';
import { createGroundWorld } from '../../../src/shared/sim/scenarios.js';
import { resetTuning } from '../../../src/shared/sim/tuning.js';
import type { CarClassId, SimCar } from '../../../src/shared/sim/types.js';
import { createVehicleParams, CAR_CLASS_IDS, VEHICLE_CLASSES } from '../../../src/shared/sim/vehicleClasses.js';
import { createLongWorld, drive, forwardSpeed, restoreTuningAfterEach, spawnCar, speedOf } from './helpers.js';

// Engine, gears and boost (docs/sim-v3-design.md, 5). The targets are the
// ones the cars were drawn up with: top speeds of 47-55 m/s, 0-100 km/h in
// 4.5-8 s, +20 m/s with the boost, never above 85 m/s.

const TOP: Record<CarClassId, number> = { bulli: 50, pickup: 47, sport: 55, beetle: 48, jeep: 49 };

const world = createLongWorld();
const start = (classId: CarClassId, speed = 0): SimCar => spawnCar(world, 'a', classId, 0, -3900, 0, speed);

describe('engine and gears', () => {
    it('pulls most in the middle of its range and not at all beyond the limiter', () => {
        expect(engineTorque(0.55)).toBe(1);
        for (const x of [0.3, 0.4, 0.8, 1]) {
            expect(engineTorque(x)).toBeLessThan(1);
            expect(engineTorque(x)).toBeGreaterThan(0.7);
        }
        expect(engineTorque(1.06)).toBe(0);
        // The clutch keeps it turning at the start
        expect(engineTorque(0)).toBe(engineTorque(0.3));
    });

    it('reach further with each gear, the last one beyond the top speed', () => {
        for (const classId of CAR_CLASS_IDS) {
            const p = createVehicleParams(classId);
            for (let gear = 1; gear < GEARS; gear++) expect(gearSpeed(p, gear + 1), classId).toBeGreaterThan(1.3 * gearSpeed(p, gear));
            expect(gearSpeed(p, GEARS), classId).toBeGreaterThan(p.topSpeed);
        }
    });
});

describe('sprint', () => {
    for (const classId of CAR_CLASS_IDS) {
        it(`${classId}: 0-100 km/h in 4.5-8.2 s, up through the gears, to ${TOP[classId]} m/s ± 2 %`, () => {
            const car = start(classId);
            const gears: number[] = [1];
            let t100 = 0, most = 0, lost = Infinity, gained = 0;
            let v = 0;
            drive(car, world, 80 * 60, { throttle: 255 }, tick => {
                const now = speedOf(car);
                if (!t100 && now >= 100 / 3.6) t100 = (tick + 1) * DT;
                if (car.events.gearShift >= 0 && car.events.gearShift !== gears.at(-1)) gears.push(car.events.gearShift);
                // The push in the middle of a gear change, and the hardest one
                if (car.state.shiftTicks === 3 && car.state.gear === 2) lost = Math.min(lost, now - v);
                gained = Math.max(gained, now - v);
                v = now;
                most = Math.max(most, now);
            });
            expect(t100).toBeGreaterThan(4.5);
            expect(t100).toBeLessThan(8.2);
            expect(gears).toEqual([1, 2, 3, 4]);
            expect(speedOf(car)).toBeGreaterThan(0.98 * TOP[classId]);
            expect(most).toBeLessThan(1.02 * TOP[classId]);
            // No push while changing up (it even slows a little), and never
            // more than first gear's
            expect(lost).toBeLessThan(0);
            expect(gained).toBeLessThan(1.15 * VEHICLE_CLASSES[classId].accel * DT);
        });
    }

    it('orders the classes: the 356 first, then the Beetle, the Pickup last', () => {
        const at4 = Object.fromEntries(CAR_CLASS_IDS.map(id => {
            const car = start(id);
            drive(car, world, 240, { throttle: 255 });
            return [id, speedOf(car)];
        }));
        expect(at4.sport).toBeGreaterThan(at4.beetle);
        expect(at4.beetle).toBeGreaterThan(at4.bulli);
        expect(at4.jeep).toBeGreaterThan(at4.pickup);
        expect(at4.bulli).toBeGreaterThan(at4.pickup);
    });

    it('stays in the gear that carries it up a long grade instead of hunting between two', () => {
        // 12 % for 40 s, too steep for the Pickup's top gear: it climbs in
        // third and never gets slower again (changing up there costs 3 m/s,
        // then it changes back down)
        const grade = createGroundWorld((_x, z) => 0.12 * z, [], [], 4000);
        const car = spawnCar(grade, 'a', 'pickup', 0, -3000, 0);
        let changes = 0, fastest = 0;
        drive(car, grade, 40 * 60, { throttle: 255 }, () => {
            if (car.events.gearShift >= 0) changes++;
            fastest = Math.max(fastest, speedOf(car));
        });
        expect(car.state.gear).toBe(3);
        expect(changes).toBe(2);
        expect(speedOf(car)).toBeGreaterThan(fastest - 0.1);
    });

    it('changes gear at most once around a lift of 0.6 s, whatever the speed', () => {
        // Keys and thumbs know only full gas and none: changing up when it
        // shuts and back down when it opens is a rattle at every bend
        for (const classId of CAR_CLASS_IDS) {
            for (let kmh = 40; kmh <= 120; kmh += 5) {
                const car = start(classId, kmh / 3.6);
                const gears: number[] = [];
                drive(car, world, 120, tick => ({ throttle: tick < 36 ? 0 : 255 }), () => {
                    if (car.events.gearShift >= 0) gears.push(car.events.gearShift);
                });
                expect(gears.length, `${classId} at ${kmh} km/h: ${gears.join('>')}`).toBeLessThanOrEqual(1);
            }
        }
    });

    it('changes up at the redline when it rolls down a mountain with the throttle shut', () => {
        const slope = createGroundWorld((_x, z) => -0.25 * z, [], [], 4000);
        const car = spawnCar(slope, 'a', 'bulli', 0, -3000, 0, 12);
        const p = createVehicleParams('bulli');
        let most = 0;
        drive(car, slope, 25 * 60, {}, () => { most = Math.max(most, speedOf(car) / gearSpeed(p, car.state.gear)); });
        expect(car.state.gear).toBeGreaterThan(2);
        expect(most).toBeGreaterThan(0.95);
        expect(most).toBeLessThan(1.05);
    });

    it('does not take a change up back when the throttle opens further', () => {
        for (const classId of CAR_CLASS_IDS) {
            for (const throttle of [30, 80, 130, 200]) {
                for (let gear = 1; gear < GEARS; gear++) {
                    // Speeding up with part throttle until the box changes up
                    const car = start(classId, 0.52 * gearSpeed(createVehicleParams(classId), gear));
                    car.state.gear = gear;
                    let tick = 0;
                    for (; tick < 900 && car.state.gear === gear; tick++) {
                        car.state.vz += 0.05;
                        drive(car, world, 1, { throttle });
                    }
                    expect(car.state.gear, `${classId} gear ${gear} with ${throttle}`).toBe(gear + 1);
                    drive(car, world, 60, { throttle: 255 }, () => {
                        expect(car.state.gear, `${classId} gear ${gear} with ${throttle}`).toBeGreaterThan(gear);
                    });
                }
            }
        }
    });

    it('goes back to first gear only from a crawl: it would be out of it again at once', () => {
        const from = (share: number) => {
            const car = start('bulli', share * gearSpeed(createVehicleParams('bulli'), 1));
            car.state.gear = 2;
            drive(car, world, 5, { throttle: 255 });
            return car.state.gear;
        };
        expect(from(0.45)).toBe(1);
        expect(from(0.65)).toBe(2);
    });

    it('squats while accelerating', () => {
        const car = start('bulli');
        drive(car, world, 60, { throttle: 255 });
        expect(car.state.pitch).toBeLessThan(-0.01);
    });
});

describe('lifting off', () => {
    restoreTuningAfterEach();

    it('brakes with the engine: harder in a low gear, and it stops in the end', () => {
        // Speed lost in half a second to the engine alone, without the drag
        const engine = (speed: number) => {
            const rolled = (brake: number) => {
                T.ENGINE_BRAKE = brake;
                const car = start('bulli', speed);
                drive(car, world, 30, {});
                return speedOf(car);
            };
            const shipped = T.ENGINE_BRAKE;
            return rolled(0) - rolled(shipped);
        };
        expect(engine(12)).toBeGreaterThan(0.3);
        expect(engine(12)).toBeLessThan(1.5);
        expect(engine(30)).toBeGreaterThan(0.1);
        resetTuning();
        expect(engine(12)).toBeGreaterThan(1.3 * engine(30));
        resetTuning();
        const car = start('beetle', 10);
        drive(car, world, 20 * 60, {});
        expect([car.state.vx, car.state.vy, car.state.vz]).toEqual([0, 0, 0]);
    });
});

describe('boost', () => {
    for (const classId of CAR_CLASS_IDS) {
        it(`${classId}: pushes to vtop + 20 without a jump in speed`, () => {
            const vtop = TOP[classId];
            const car = start(classId, vtop);
            let most = 0, v = vtop;
            drive(car, world, 900, () => {
                car.state.boostMeter = 1;
                return { throttle: 255, buttons: BTN_BOOST };
            }, tick => {
                most = Math.max(most, speedOf(car) - v);
                v = speedOf(car);
                if (tick === 131) expect(v).toBeGreaterThan(vtop + 9);
            });
            expect(v).toBeGreaterThan(vtop + 19);
            expect(v).toBeLessThan(vtop + 20.5);
            // Thrust, not a kick: 8 m/s² at most
            expect(most).toBeLessThan(8.5 * DT);
        });
    }

    it('starts only from 15 % and drains 0.45 per second', () => {
        const car = start('bulli', 30);
        car.state.boostMeter = 0.14;
        drive(car, world, 5, { throttle: 255, buttons: BTN_BOOST });
        expect(car.state.boosting).toBe(false);
        car.state.boostMeter = 0.5;
        let started = 0;
        drive(car, world, 60, { throttle: 255, buttons: BTN_BOOST }, () => {
            if (car.events.boostStarted) started++;
        });
        expect(started).toBe(1);
        expect(car.state.boostMeter).toBeCloseTo(0.5 - 0.45, 6);
        drive(car, world, 120, { throttle: 255, buttons: BTN_BOOST });
        expect(car.state.boostMeter).toBe(0);
        expect(car.state.boosting).toBe(false);
    });

    it('never passes 85 m/s, not even with Turbo', () => {
        for (const classId of CAR_CLASS_IDS) {
            const car = start(classId, 60);
            car.mods.turbo = true;
            let max = 0;
            drive(car, world, 40 * 60, () => {
                car.state.boostMeter = 1;
                return { throttle: 255, buttons: BTN_BOOST };
            }, () => { max = Math.max(max, speedOf(car)); });
            expect(max, classId).toBeLessThan(V_ABS + 0.01);
            expect(max, classId).toBeGreaterThan(Math.min(TOP[classId] * 1.3 + 20, V_ABS) - 2);
        }
    });
});

describe('Turbo', () => {
    it('raises the top speed by 30 %, which fades again after it ends', () => {
        for (const classId of CAR_CLASS_IDS) {
            const car = start(classId, TOP[classId]);
            car.mods.turbo = true;
            drive(car, world, 45 * 60, { throttle: 255 });
            expect(speedOf(car) / (1.3 * TOP[classId]), classId).toBeGreaterThan(0.97);
            expect(speedOf(car) / (1.3 * TOP[classId]), classId).toBeLessThan(1.02);
            car.state.x = 0; car.state.z = -3900;
            car.mods.turbo = false;
            drive(car, world, 40 * 60, { throttle: 255 });
            expect(speedOf(car) / TOP[classId], classId).toBeLessThan(1.02);
        }
    });
});

describe('reverse', () => {
    it('comes in after the brake was held for 8 ticks at a standstill, up to 12 m/s', () => {
        const car = spawnCar(world, 'a', 'bulli', 0, 0, 0);
        drive(car, world, T.REVERSE_HOLD_TICKS - 1, { brake: 255 });
        expect(Math.abs(forwardSpeed(car.state))).toBeLessThan(0.001);
        expect(car.state.gear).toBe(1);
        drive(car, world, 60, { brake: 255 });
        expect(car.state.gear).toBe(0);
        expect(forwardSpeed(car.state)).toBeLessThan(-2);
        drive(car, world, 15 * 60, { brake: 255 });
        expect(forwardSpeed(car.state)).toBeGreaterThan(-12.5);
        expect(forwardSpeed(car.state)).toBeLessThan(-11);
    });

    it('lets the throttle brake first, then drive forwards', () => {
        const car = start('bulli', -10);
        let braking = 0;
        drive(car, world, 30, { throttle: 255 }, () => { if (car.state.gear === 0) braking++; });
        expect(forwardSpeed(car.state)).toBeGreaterThan(-5.5);
        expect(braking).toBeGreaterThan(20);
        drive(car, world, 90, { throttle: 255 });
        expect(car.state.gear).toBeGreaterThan(0);
        expect(forwardSpeed(car.state)).toBeGreaterThan(2);
    });

    it('steers calmly at its top speed: full lock turns the car, but does not spin it', () => {
        for (const classId of CAR_CLASS_IDS) {
            const car = start(classId, -11);
            drive(car, world, 90, { brake: 255, steer: 127 });
            const turned = Math.abs(car.state.yaw);
            expect(turned, classId).toBeGreaterThan(0.4);
            expect(turned, classId).toBeLessThan(1.6);
            expect(forwardSpeed(car.state), classId).toBeLessThan(-8);
        }
    });
});

describe('engine speed', () => {
    it('climbs in a gear, drops with the change and stays between idle and the limiter', () => {
        const car = start('sport');
        const { redline } = VEHICLE_CLASSES.sport;
        let before = 0, atShift = 0, after = Infinity;
        drive(car, world, 600, { throttle: 255 }, () => {
            const { rpm } = car.state;
            expect(rpm).toBeGreaterThan(500);
            expect(rpm).toBeLessThanOrEqual(1.03 * redline);
            if (car.events.gearShift === 2) atShift = before;
            if (car.state.gear === 2 && atShift) after = Math.min(after, rpm);
            before = rpm;
        });
        expect(atShift).toBeGreaterThan(0.85 * redline);
        expect(after).toBeLessThan(0.75 * redline);
        // Standing in idle it is quiet again
        const parked = start('sport');
        parked.state.rpm = 5000;
        drive(parked, world, 120, {});
        expect(parked.state.rpm).toBeLessThan(0.25 * redline);
    });
});
