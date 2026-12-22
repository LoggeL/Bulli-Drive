import { describe, expect, it } from 'vitest';
import { stabilityYaw } from '../../../src/shared/sim/assists.js';
import { BTN_HANDBRAKE, DT, SIM_TUNING as T } from '../../../src/shared/sim/constants.js';
import { createFlatWorld, createGroundWorld } from '../../../src/shared/sim/scenarios.js';
import { SIM_SURFACE_ICE } from '../../../src/shared/sim/surfaces.js';
import type { AssistProfile, CarClassId, SimCar, VehicleInput } from '../../../src/shared/sim/types.js';
import { CAR_CLASS_IDS, VEHICLE_CLASSES } from '../../../src/shared/sim/vehicleClasses.js';
import { SURFACE } from '../../../src/shared/map/types.js';
import { createLongWorld, DEG, drive, forwardSpeed, restoreTuningAfterEach, slipAngle, spawnCar, speedOf } from './helpers.js';

// How the five cars drive with keys, on or off, nothing in between
// (docs/sim-v3-design.md, 5): anyone can set off, corners hold, nobody
// spins by accident, and with the handbrake every car drifts and comes out
// of it again. Rolling over takes more than a flat road.

const G = 9.81;
const world = createLongWorld();
const PROFILES: AssistProfile[] = ['standard', 'touch'];
type Keys = Partial<VehicleInput>;

const start = (classId: CarClassId, speed: number, profile: AssistProfile = 'standard') => spawnCar(world, 'a', classId, 0, 0, 0, speed, profile);

interface Run { car: SimCar; beta: number; roll: number; lateral: number; drift: number; turned: number }

// Drives with keys and keeps the largest slip angle, the largest roll and the mean lateral acceleration (g)
function run(car: SimCar, ticks: number, keys: (tick: number) => Keys, from = 0): Run {
    const out: Run = { car, beta: 0, roll: 0, lateral: 0, drift: 0, turned: 0 };
    const yaw = car.state.yaw;
    let { vx, vz } = car.state;
    drive(car, world, ticks, keys, tick => {
        const s = car.state;
        out.beta = Math.max(out.beta, Math.abs(slipAngle(s)));
        out.roll = Math.max(out.roll, Math.abs(s.roll));
        if (car.events.drifting) out.drift++;
        if (tick >= from) {
            const v = speedOf(car) || 1;
            out.lateral += ((s.vx - vx) * s.vz - (s.vz - vz) * s.vx) / v / DT / G / (ticks - from);
        }
        ({ vx, vz } = s);
    });
    out.turned = car.state.yaw - yaw;
    return out;
}

const FULL = 127;

describe('cornering with full keys', () => {
    for (const classId of CAR_CLASS_IDS) {
        it(`${classId}: full throttle and full lock hold at 0.9-1.5 g without a spin, a roll-over or a tilt`, () => {
            for (const profile of PROFILES) {
                for (const speed of [12, 25, 40]) {
                    const { beta, roll, lateral } = run(start(classId, speed, profile), 180, () => ({ throttle: 255, steer: FULL }), 40);
                    const label = `${profile} at ${speed} m/s`;
                    expect(lateral, label).toBeGreaterThan(0.9);
                    expect(lateral, label).toBeLessThan(1.55);
                    // (the tail of the Beetle comes round a little at low speed)
                    expect(beta, label).toBeLessThan(classId === 'beetle' ? 32 * DEG : 25 * DEG);
                    expect(roll, label).toBeLessThan(12 * DEG);
                }
            }
        });

        it(`${classId}: slaloms at 40 m/s with full lock, brakes and lifts in a corner, and stays the right way round`, () => {
            for (const profile of PROFILES) {
                const slalom = run(start(classId, 40, profile), 360, tick => ({ throttle: 255, steer: Math.floor(tick / 30) % 2 ? FULL : -FULL }));
                expect(slalom.beta, profile).toBeLessThan(45 * DEG);
                expect(slalom.roll, profile).toBeLessThan(15 * DEG);
                // Hands off: straight again after a second
                const after = run(slalom.car, 75, () => ({ throttle: 255 }));
                expect(Math.abs(slipAngle(after.car.state)), profile).toBeLessThan(5 * DEG);
                expect(Math.abs(after.car.state.yawRate), profile).toBeLessThan(0.15);

                for (const release of [{ brake: 255, steer: FULL }, { steer: FULL }]) {
                    const corner = run(start(classId, 35, profile), 90, tick => tick < 40 ? { throttle: 255, steer: FULL } : release);
                    expect(corner.beta, `${profile} ${JSON.stringify(release)}`).toBeLessThan(35 * DEG);
                }
            }
        });

        it(`${classId}: slides out with the handbrake, drifts on under power and comes out of it`, () => {
            for (const profile of PROFILES) {
                const car = start(classId, 26, profile);
                const entry = run(car, 36, () => ({ throttle: 255, steer: FULL, buttons: BTN_HANDBRAKE }));
                expect(entry.beta, profile).toBeGreaterThan(8 * DEG);
                const hold = run(car, 60, () => ({ throttle: 255, steer: FULL }));
                expect(Math.max(entry.beta, hold.beta), profile).toBeGreaterThan(14 * DEG);
                expect(Math.max(entry.beta, hold.beta), profile).toBeLessThan(75 * DEG);
                expect(entry.drift + hold.drift, profile).toBeGreaterThan(20);
                const exit = run(car, 105, () => ({ throttle: 255 }));
                expect(Math.abs(slipAngle(exit.car.state)), profile).toBeLessThan(6 * DEG);
                expect(forwardSpeed(exit.car.state), profile).toBeGreaterThan(10);
                expect(exit.car.state.boostMeter, profile).toBeGreaterThan(0.04);
            }
        });
    }

    it('gives the cars their characters: the 356 corners hardest, the Beetle slides furthest', () => {
        const corner = (id: CarClassId) => run(start(id, 30), 180, () => ({ throttle: 255, steer: FULL }), 40).lateral;
        const slide = (id: CarClassId) => {
            const car = start(id, 26);
            return run(car, 90, tick => ({ throttle: 255, steer: FULL, buttons: tick < 36 ? BTN_HANDBRAKE : 0 })).beta;
        };
        for (const other of ['bulli', 'pickup', 'beetle', 'jeep'] as const) expect(corner('sport'), other).toBeGreaterThan(1.05 * corner(other));
        for (const other of ['bulli', 'pickup', 'jeep', 'sport'] as const) expect(slide('beetle'), other).toBeGreaterThan(slide(other));
        for (const other of ['bulli', 'beetle', 'jeep', 'sport'] as const) expect(slide('pickup'), other).toBeLessThan(slide(other));
    });

    it('turns around with the handbrake in a few seconds', () => {
        for (const classId of CAR_CLASS_IDS) {
            const { turned } = run(start(classId, 18), 150, () => ({ steer: FULL, buttons: BTN_HANDBRAKE }));
            expect(turned, classId).toBeGreaterThan(110 * DEG);
        }
    });

    it('steers less the faster it goes, and right from standstill', () => {
        for (const classId of CAR_CLASS_IDS) {
            const angle = (speed: number) => {
                const car = start(classId, speed);
                drive(car, world, 20, { throttle: speed > 0 ? 100 : 0, steer: FULL });
                return car.state.steerAngle;
            };
            expect(angle(0), classId).toBeCloseTo(VEHICLE_CLASSES[classId].steerLock, 2);
            expect(angle(20), classId).toBeLessThan(0.75 * angle(0));
            expect(angle(40), classId).toBeLessThan(0.7 * angle(20));
        }
    });

    it('answers a small steer less at speed too, where the tyres are far from their limit', () => {
        for (const classId of CAR_CLASS_IDS) {
            const angle = (speed: number) => {
                const car = start(classId, speed);
                drive(car, world, 20, { throttle: 100, steer: 13 });
                return car.state.steerAngle;
            };
            expect(angle(40), classId).toBeGreaterThan(0.002);
            expect(angle(40), classId).toBeLessThan(0.45 * angle(6));
        }
    });

    it('turns the wheels just as far as asked in a slow tight bend, where nothing slides', () => {
        // On a circle of 9 m the car as a whole moves 10° across its nose
        // although all tyres roll: no reason to counter-steer. The way it
        // drives is that of the rolling wheels, tan(δ)/L
        for (const classId of CAR_CLASS_IDS) {
            const car = start(classId, 5.5);
            const { steerLock, steerFalloff, wheelbase } = VEHICLE_CLASSES[classId];
            let asked = 0;
            drive(car, world, 180, () => {
                const u = forwardSpeed(car.state);
                asked = 90 / 127 * steerLock / (1 + u / steerFalloff);
                return { steer: 90, throttle: u < 5.5 ? 60 : 0 };
            });
            expect(forwardSpeed(car.state), classId).toBeGreaterThan(5);
            expect(car.state.steerAngle / asked, classId).toBeCloseTo(1, 1);
            expect(car.state.yawRate / forwardSpeed(car.state) / (Math.tan(asked) / wheelbase), classId).toBeCloseTo(1, 1);
        }
    });

    it('comes out of a slide on ice under full throttle with the wheel let go', () => {
        const ice = { ...createLongWorld(), surfaceAt: () => SIM_SURFACE_ICE };
        for (const classId of ['sport', 'beetle', 'bulli'] as const) {
            const car = spawnCar(ice, 'a', classId, 0, 0, 0, 20);
            drive(car, ice, 180, { throttle: 255, steer: FULL });
            expect(Math.abs(slipAngle(car.state)), classId).toBeGreaterThan(15 * DEG);
            // 4 s to get straight, then straight for good
            drive(car, ice, 240, { throttle: 255 });
            let beta = 0;
            drive(car, ice, 300, { throttle: 255 }, () => { beta = Math.max(beta, Math.abs(slipAngle(car.state))); });
            expect(beta, classId).toBeLessThan(4 * DEG);
        }
    });

    it('keeps the Bulli on its wheels in a long slalom with full keys, a change of side every second', () => {
        // The swing from side to side adds to the lean: without the steering
        // that gives way on two wheels it falls over from about 25 m/s on
        for (const speed of [20, 28, 36, 44]) {
            const { roll } = run(start('bulli', speed), 480, tick => ({ throttle: 255, steer: Math.floor(tick / 60) % 2 ? -FULL : FULL }));
            expect(roll, `${speed} m/s`).toBeGreaterThan(8 * DEG);
            expect(roll, `${speed} m/s`).toBeLessThan(18 * DEG);
        }
    });
});

describe('catching a slide', () => {
    // A driver with keys: sees the car `reaction` ticks late, steers against a
    // slide beyond `from` degrees and lets go once it is seen to be over.
    // Seconds from the end of the opening (ticks) until the slip angle stays
    // below 5°
    function settle(car: SimCar, reaction: number, from: number, opening: number, open: (tick: number) => Partial<VehicleInput>): number {
        const seen: number[] = [];
        let against = false, calm = 0, tick = 0;
        for (; tick < opening + 480 && calm < 30; tick++) {
            const beta = slipAngle(car.state) / DEG;
            seen.push(beta);
            const late = seen[Math.max(0, tick - reaction)];
            if (Math.abs(late) > from) against = true;
            else if (Math.abs(late) < 6) against = false;
            drive(car, world, 1, tick < opening ? open(tick) : { throttle: Math.abs(late) > 40 ? 0 : 255, steer: against ? Math.sign(late) * FULL : 0 });
            calm = tick >= opening && Math.abs(beta) < 5 ? calm + 1 : 0;
        }
        return (tick - calm - opening) / 60;
    }
    const flick = (classId: CarClassId, speed: number, profile: AssistProfile) =>
        settle(start(classId, speed, profile), 14, 14, 80, tick => ({ throttle: 255, steer: tick < 40 ? FULL : -FULL }));

    // Yaw acceleration that full opposite lock adds in a slide of `beta`
    // degrees to the left whose angle shrinks by `back` rad/s
    function help(classId: CarClassId, speed: number, beta: number, back = 1): number {
        const { rig, params } = start(classId, speed);
        Object.assign(rig, { vf: speed * Math.cos(beta * DEG), vl: speed * Math.sin(beta * DEG), wu: back, handbrake: false });
        const yaw = (steer: number) => {
            rig.steer = steer;
            return stabilityYaw(rig, params, 0, 1);
        };
        return yaw(1) - yaw(0);
    }

    it('is over at once after a right-left at 115 km/h, also with opposite lock held too long', () => {
        for (const classId of CAR_CLASS_IDS) {
            for (const profile of PROFILES) {
                for (const speed of [29, 32, 36]) {
                    expect(flick(classId, speed, profile), `${classId} ${profile} at ${speed} m/s`).toBeLessThan(1.5);
                }
            }
        }
    });

    it('ends for the Beetle after the handbrake at 85-112 km/h, too, even for a slow driver: it swings back the farthest', () => {
        for (const profile of PROFILES) {
            for (const speed of [23.5, 26, 28, 31]) {
                for (const pull of [18, 24, 30, 36]) {
                    const seconds = settle(start('beetle', speed, profile), 18, 10, 5 + pull,
                        tick => ({ throttle: 255, steer: FULL, buttons: tick < 5 ? 0 : BTN_HANDBRAKE }));
                    expect(seconds, `${profile} at ${speed} m/s, pulled for ${pull} ticks`).toBeLessThan(3.6);
                }
            }
        }
    });

    it('helps from four sevenths of the catch speed of the class on, fully at it and no more beyond', () => {
        for (const [classId, full] of [['beetle', 22], ['sport', 28]] as const) {
            expect(help(classId, full * 4 / 7 - 0.1, 20), classId).toBe(0);
            expect(help(classId, full * 4 / 7 + 1, 20), classId).toBeLessThan(0);
            expect(help(classId, full, 20), classId).toBeCloseTo(-T.CATCH_DAMP, 6);
            expect(help(classId, full + 5, 20), classId).toBeCloseTo(-T.CATCH_DAMP, 6);
        }
    });

    it('goes on helping while the car passes straight with the lock still on, for that is the swing', () => {
        expect(help('bulli', 30, 0)).toBeLessThan(-0.5 * T.CATCH_DAMP);
        // Nothing to catch: the same angle and lock, but the slide is not swinging back
        expect(help('bulli', 30, 0, 0)).toBe(0);
    });

    it('leaves a drift in a bend to the driver: with opposite lock at 15 m/s it swings back as fast as without the help', () => {
        const back = (damping: number) => {
            const own = T.CATCH_DAMP;
            T.CATCH_DAMP = damping;
            const car = start('sport', 15);
            drive(car, world, 40, { throttle: 255, steer: FULL, buttons: BTN_HANDBRAKE });
            const from = slipAngle(car.state);
            drive(car, world, 25, { throttle: 255, steer: -FULL });
            T.CATCH_DAMP = own;
            return [from, slipAngle(car.state)];
        };
        expect(Math.abs(back(T.CATCH_DAMP)[0])).toBeGreaterThan(20 * DEG);
        expect(back(T.CATCH_DAMP)).toEqual(back(0));
    });
});

describe('off the road', () => {
    it('belongs to the Typ 181: it loses the least grip, speed and time on grass and sand', () => {
        for (const surface of [SURFACE.grass, SURFACE.sand]) {
            const ground = { ...createLongWorld(), surfaceAt: () => surface };
            const speed = (id: CarClassId) => {
                const car = spawnCar(ground, 'a', id, 0, -3000, 0);
                drive(car, ground, 20 * 60, { throttle: 255 });
                return speedOf(car) / VEHICLE_CLASSES[id].topSpeed;
            };
            for (const other of ['bulli', 'pickup', 'beetle', 'sport'] as const) expect(speed('jeep'), other).toBeGreaterThan(1.05 * speed(other));
        }
    });

    it('keeps the Typ 181 longest on its wheels over a field of bumps', () => {
        const field = createGroundWorld((x, z) => 0.16 * Math.sin(z * 0.9) + 0.1 * Math.sin(x * 1.3 + z * 0.4));
        const contact = (id: CarClassId) => {
            const car = spawnCar(field, 'a', id, 0, 0, 0, 14);
            let touching = 0;
            drive(car, field, 300, { throttle: 120 }, () => {
                for (const wheel of car.wheels) if (wheel.contact) touching++;
            });
            return touching / 1200;
        };
        for (const other of ['bulli', 'pickup', 'beetle', 'sport'] as const) expect(contact('jeep'), other).toBeGreaterThan(contact(other));
    });
});

describe('tipping over', () => {
    restoreTuningAfterEach();

    // Parked across a slope, with tyres that cannot slip
    function tips(classId: CarClassId, slope: number): boolean {
        T.gripScale = 6;
        const bank = createGroundWorld(x => slope * x);
        const car = spawnCar(bank, 'a', classId, 0, 0, 0);
        Object.assign(car.state, { roll: Math.atan(slope), pitch: 0, yaw: 0 });
        let over = false;
        drive(car, bank, 240, {}, () => { if (Math.cos(car.state.roll) < 0.3) over = true; });
        return over;
    }

    it('falls over on a side slope steeper than t/2h, a little earlier with the lean of the springs', () => {
        for (const classId of CAR_CLASS_IDS) {
            const { trackWidth, cgHeight } = VEHICLE_CLASSES[classId];
            const limit = trackWidth / (2 * cgHeight);
            expect(tips(classId, 0.7 * limit), classId).toBe(false);
            // (slopes above 150 % are walls to the wheels: only the tall cars)
            if (1.12 * limit < 1.5) expect(tips(classId, 1.12 * limit), classId).toBe(true);
        }
        expect(1.12 * VEHICLE_CLASSES.bulli.trackWidth / (2 * VEHICLE_CLASSES.bulli.cgHeight)).toBeLessThan(1.5);
    });

    it('lifts a side and rolls when the grip beats t/2h, and never does with its own tyres', () => {
        // Straight sideways at 14 m/s: the push at the ground is μ·m·g, the
        // car tips if μ > t/2h = 1.31 for the Bulli
        const slide = (grip: number) => {
            T.gripScale = grip;
            const car = spawnCar(world, 'a', 'bulli', 0, 0, 0);
            car.state.vx = 14;
            let roll = 0;
            drive(car, world, 120, {}, () => { roll = Math.max(roll, Math.abs(car.state.roll)); });
            return roll;
        };
        expect(slide(1)).toBeLessThan(15 * DEG);
        expect(slide(2.5)).toBeGreaterThan(80 * DEG);
    });

    it('stays on its wheels sliding sideways over the kerb of a street, 12 cm high, at 20 m/s', () => {
        const kerb = createGroundWorld(x => x > 4 ? 0.12 : 0);
        for (const classId of CAR_CLASS_IDS) {
            for (const speed of [15, 18, 20]) {
                const car = spawnCar(kerb, 'a', classId, 0, 0, 0);
                car.state.vx = speed;
                let most = 0;
                drive(car, kerb, 180, {}, () => { most = Math.max(most, Math.abs(car.state.roll)); });
                expect(car.state.x, `${classId} at ${speed} m/s`).toBeGreaterThan(5);
                expect(most, `${classId} at ${speed} m/s`).toBeLessThan(30 * DEG);
            }
        }
    });

    it('trips over a kerb it slides into sideways, if it is fast', () => {
        // A step of 25 cm along x = 4
        const kerb = createGroundWorld(x => x > 4 ? 0.25 : 0);
        const roll = (speed: number) => {
            const car = spawnCar(kerb, 'a', 'bulli', 0, 0, 0);
            car.state.vx = speed;
            let most = 0;
            drive(car, kerb, 180, {}, () => { most = Math.max(most, Math.abs(car.state.roll)); });
            return most;
        };
        expect(roll(6)).toBeLessThan(15 * DEG);
        for (const speed of [12, 14, 17]) expect(roll(speed), `${speed} m/s`).toBeGreaterThan(60 * DEG);
    });
});

describe('on the roof', () => {
    const upright = (car: SimCar) => Math.cos(car.state.pitch) * Math.cos(car.state.roll);

    it('lies there, and is gently turned back onto its wheels after a second and a half', () => {
        for (const classId of CAR_CLASS_IDS) {
            for (const roll of [180, 90, -120]) {
                const flat = createFlatWorld();
                const car = spawnCar(flat, 'a', classId, 0, 0, 0);
                Object.assign(car.state, { roll: roll * DEG, y: 1.6, grounded: false });
                let backAt = -1, high = 0, reset = 0, still = 0;
                drive(car, flat, 480, {}, tick => {
                    if (backAt < 0 && tick > 40 && upright(car) > 0.95) backAt = tick;
                    if (tick > 40) high = Math.max(high, car.state.y);
                    if (tick > 40 && tick < 80 && upright(car) < 0.6) still++;
                    if (car.events.reset) reset++;
                });
                const label = `${classId} at ${roll}°`;
                // (on its side a low car may fall back by itself)
                if (roll === 180) {
                    expect(still, label).toBeGreaterThan(30);
                    expect(backAt, label).toBeGreaterThan(80);
                }
                expect(backAt, label).toBeLessThan(330);
                expect(reset, label).toBe(0);
                // Turned, not thrown: the pose point never goes higher than the car is tall
                expect(high, label).toBeLessThan(car.params.bodyHeight + 0.8);
                expect(upright(car), label).toBeGreaterThan(0.99);
                expect(car.state.overTicks, label).toBe(0);
            }
        }
    });

    it('slides out on its side with friction, scraping, and does not drive', () => {
        const flat = createFlatWorld();
        const car = spawnCar(flat, 'a', 'bulli', 0, 0, 0, 15);
        Object.assign(car.state, { roll: Math.PI, y: 2.2, grounded: false });
        let scraped = 0;
        const speeds: number[] = [];
        drive(car, flat, 60, { throttle: 255 }, () => {
            scraped = Math.max(scraped, car.events.scrape);
            speeds.push(speedOf(car));
        });
        expect(scraped).toBeGreaterThan(5);
        // Friction of 0.45 g: about 4.4 m/s in a second
        expect(speeds[59]).toBeLessThan(13);
        expect(speeds[59]).toBeGreaterThan(8);
        expect(Math.max(...speeds)).toBeLessThan(15.01);
    });
});
