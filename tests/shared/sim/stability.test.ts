import { describe, expect, it } from 'vitest';
import { DEFAULT_TERRAIN_CONFIG } from '../../../src/shared/constants.js';
import { mulberry32 } from '../../../src/shared/math/rng.js';
import { statesEqual } from '../../../src/shared/net/prediction.js';
import { BTN_BOOST, BTN_HANDBRAKE, BTN_RESET } from '../../../src/shared/sim/constants.js';
import { cosineBump, createGroundWorld, findScenario, runScenario, spawnCar } from '../../../src/shared/sim/scenarios.js';
import { copyVehicleState, createVehicleState, type AssistProfile, type SimCar, type VehicleInput, type VehicleState } from '../../../src/shared/sim/types.js';
import { createSimCar, placeVehicle } from '../../../src/shared/sim/vehicle.js';
import { CAR_CLASS_IDS } from '../../../src/shared/sim/vehicleClasses.js';
import { stepWorld } from '../../../src/shared/sim/world.js';
import { createSimWorld, type ColliderInput } from '../../../src/shared/world/colliders.js';
import { createLongWorld, DEG, drive } from './helpers.js';

// Numerical stability, determinism and replay (docs/phase-1a-design.md, 14.3, 14.9)

function expectFinite(s: VehicleState): void {
    for (const [key, value] of Object.entries(s)) {
        if (typeof value === 'number') expect(Number.isFinite(value), key).toBe(true);
    }
}

// Cheap per-tick check: expect() only runs once something is off, so the
// 10 000-tick loop does not spend its time in the matcher machinery.
function isFiniteState(s: VehicleState): boolean {
    for (const key in s) {
        const value = (s as unknown as Record<string, unknown>)[key];
        if (typeof value === 'number' && !Number.isFinite(value)) return false;
    }
    return true;
}

describe('v2 stability', () => {
    it('stays finite over 10 000 ticks of random input among colliders and other cars', () => {
        const random = mulberry32(0x5eed);
        const colliders: ColliderInput[] = [];
        for (let i = 0; i < 80; i++) {
            const x = (random() - 0.5) * 200, z = (random() - 0.5) * 200;
            colliders.push(random() < 0.5
                ? { kind: 'circle', x, z, r: 0.35 + random() * 3, top: random() < 0.5 ? Infinity : 1 + random() * 4 }
                : { kind: 'box', x, z, hw: 0.25 + random() * 10, hd: 0.25 + random() * 10, top: Infinity });
        }
        const world = createSimWorld(DEFAULT_TERRAIN_CONFIG, colliders, []);
        const cars = CAR_CLASS_IDS.map((classId, i) => spawnCar(world, `car${i}`, classId, i * 8 - 16, -150, 0));
        const buttons = [0, BTN_HANDBRAKE, BTN_BOOST, BTN_RESET, BTN_HANDBRAKE | BTN_BOOST];
        for (let tick = 0; tick < 10000; tick++) {
            for (const car of cars) {
                if (tick % 20 === 0) {
                    car.input.steer = Math.round((random() * 2 - 1) * 127);
                    car.input.throttle = Math.round(random() * 255);
                    car.input.brake = random() < 0.2 ? Math.round(random() * 255) : 0;
                    car.input.buttons = buttons[Math.floor(random() * buttons.length)];
                    car.mods.turbo = random() < 0.2;
                    car.mods.mega = random() < 0.1;
                    car.mods.ghost = random() < 0.1;
                    car.state.boostMeter = random() < 0.1 ? 1 : car.state.boostMeter;
                }
            }
            stepWorld(cars, world);
            for (const car of cars) {
                const speed = Math.hypot(car.state.vx, car.state.vz);
                if (isFiniteState(car.state) && speed <= 90 + 30 && Math.abs(car.state.yawRate) <= 9) continue;
                expectFinite(car.state);
                expect(speed, `${car.id} speed at tick ${tick}`).toBeLessThanOrEqual(90 + 30);
                expect(Math.abs(car.state.yawRate), `${car.id} yaw rate at tick ${tick}`).toBeLessThanOrEqual(9);
            }
        }
    }, 30_000);

    for (const profile of ['standard', 'touch'] as AssistProfile[]) {
        it(`damps a push (1 m/s sideways, 0.8 rad/s) at 10-85 m/s, assists ${profile}`, () => {
            const world = createLongWorld();
            for (const classId of CAR_CLASS_IDS) {
                for (const speed of [10, 50, 70, 85]) {
                    const car = createSimCar('a', classId, profile);
                    placeVehicle(car.state, world, 0, -3900, 0);
                    car.state.vz = speed;
                    car.state.vx = 1;
                    car.state.yawRate = 0.8;
                    car.mods.turbo = speed > 72;
                    const boost = speed > car.base.topSpeed * (car.mods.turbo ? 1.3 : 1) + 1;
                    let peakEarly = 0, peakLate = 0;
                    drive(car, world, 180, () => {
                        if (boost) {
                            car.state.boostMeter = 1;
                            car.state.boosting = true;
                        }
                        return { throttle: speed < 20 ? 60 : 255, buttons: boost ? BTN_BOOST : 0 };
                    }, tick => {
                        const r = Math.abs(car.state.yawRate);
                        if (tick >= 30 && tick < 90) peakEarly = Math.max(peakEarly, r);
                        if (tick >= 120) peakLate = Math.max(peakLate, r);
                    });
                    const label = `${classId} at ${speed} m/s`;
                    expect(Math.abs(car.state.yawRate), label).toBeLessThan(0.05);
                    // No growing oscillation
                    expect(peakLate, label).toBeLessThanOrEqual(peakEarly + 1e-9);
                }
            }
        });
    }

    it('keeps a 0.1° yaw plus 5 cm/s sideways error below 15 cm after 120 ticks', () => {
        const world = createLongWorld();
        const scripts: Record<string, (tick: number) => Partial<VehicleInput>> = {
            grip: () => ({ throttle: 255, steer: 76 }),
            drift: tick => ({ throttle: 255, steer: 127, buttons: tick < 60 ? BTN_HANDBRAKE : 0 }),
            slalom: tick => ({ throttle: 255, steer: Math.floor(tick / 20) % 2 ? 127 : -127 }),
            trail: tick => ({ brake: tick > 20 ? 255 : 0, throttle: tick > 20 ? 0 : 255, steer: 127 })
        };
        for (const classId of CAR_CLASS_IDS) {
            for (const [name, script] of Object.entries(scripts)) {
                const run = (error: boolean) => {
                    const car = createSimCar('a', classId);
                    placeVehicle(car.state, world, 0, -3900, error ? 0.1 * DEG : 0);
                    car.state.vz = 30;
                    if (error) car.state.vx += 0.05;
                    drive(car, world, 120, script);
                    return car.state;
                };
                const a = run(false), b = run(true);
                expect(Math.hypot(a.x - b.x, a.z - b.z), `${classId} ${name}`).toBeLessThan(0.15);
            }
        }
    });
});

describe('v2 determinism', () => {
    let expected: VehicleState | null = null;

    it('repeats every golden scenario bit for bit', () => {
        for (const name of ['handbrake-drift-sport', 'contact-chain-three', 'contact-pit', 'ghost-through-car-and-building']) {
            const first = runScenario(findScenario(name)).cars.map(car => car.state);
            const second = runScenario(findScenario(name)).cars.map(car => car.state);
            expect(second).toStrictEqual(first);
        }
    });

    it('replays bit for bit from a copied state (all filter states live in VehicleState)', () => {
        // A bump 1.2 m high across the road at z 45-57: the copy is taken on
        // it with the spring compressed, then the car flies (spring, flight
        // and landing in the replay)
        const world = createGroundWorld(cosineBump(1.2, 12, 45), [{ kind: 'box', x: 30, z: 60, hw: 5, hd: 5, top: Infinity }]);
        const script = (tick: number): Partial<VehicleInput> => ({
            throttle: 255,
            steer: Math.round(Math.sin(tick / 9) * 127),
            buttons: (tick % 40 < 15 ? BTN_HANDBRAKE : 0) | (tick > 90 ? BTN_BOOST : 0)
        });
        const car = spawnCar(world, 'a', 'beetle', 0, 20, 0.2, 25);
        car.state.boostMeter = 0.8;
        let snapshot: VehicleState | null = null;
        let airAfterCopy = 0;
        drive(car, world, 120, script, tick => {
            if (tick === 59) snapshot = copyVehicleState(createVehicleState(), car.state);
            if (tick > 59 && !car.state.grounded) airAfterCopy++;
        });
        expect(airAfterCopy).toBeGreaterThan(5);
        // Copied while the body swings on its springs
        expect(Math.abs(snapshot!.pitchRate) + Math.abs(snapshot!.rollRate)).toBeGreaterThan(0.1);
        const replay: SimCar = spawnCar(world, 'a', 'beetle', 0, 0, 0);
        copyVehicleState(replay.state, snapshot!);
        drive(replay, world, 60, tick => script(tick + 60));
        expect(replay.state).toStrictEqual(car.state);
    });

    it('steps a car rebuilt from its state alone exactly like the one that drove there', () => {
        // Every tick a fresh car gets the state before it and must end up
        // where the car that has been driving does: anything the sim keeps
        // outside VehicleState shows here (the axes in the last bits, the
        // last look at the ground, the colliders it stands on)
        const bumpy = createGroundWorld(
            (x, z) => 1.5 * Math.sin(x / 11) * Math.cos(z / 13) + (z > 60 ? 0.12 : 0),
            [{ kind: 'circle', x: 3, z: 90, r: 6, top: 1.2 }, { kind: 'box', x: 0, z: 160, hw: 8, hd: 1, top: Infinity }]
        );
        for (const classId of CAR_CLASS_IDS) {
            const car = spawnCar(bumpy, 'a', classId, 0, 0, 0, 12);
            let air = 0, wall = 0;
            drive(car, bumpy, 420, tick => {
                // On top of the low collider, slowly off its edge
                const onTop = tick >= 150 && tick < 260;
                if (tick === 150) Object.assign(car.state, { x: 3, y: 1.4, z: 92, yaw: 0, vx: 0, vz: 3, vy: 0 });
                // A Party ghost falls through it for a moment
                car.mods.ghost = tick >= 160 && tick < 164;
                // Then into the wall at an angle
                if (tick === 260) Object.assign(car.state, { x: 0, y: 2, z: 146, yaw: 0.4, vx: 6, vz: 14, vy: 0 });
                const input = {
                    throttle: onTop ? 40 : tick % 200 < 170 ? 255 : 0, brake: onTop || tick % 200 < 170 ? 0 : 255,
                    steer: onTop ? 0 : Math.round(Math.sin(tick / 25) * 110),
                    buttons: (!onTop && tick % 160 < 14 ? BTN_HANDBRAKE : 0) | (tick > 300 ? BTN_BOOST : 0)
                };
                const fresh = createSimCar('a', classId);
                copyVehicleState(fresh.state, car.state);
                Object.assign(fresh.mods, car.mods);
                drive(fresh, bumpy, 1, input);
                expected = fresh.state;
                return input;
            }, tick => {
                expect(statesEqual(car.state, expected!), `${classId} tick ${tick}`).toBe(true);
                if (!car.state.grounded) air++;
                if (car.events.wallImpact > 0) wall++;
            });
            expect(air).toBeGreaterThan(0);
            expect(wall).toBeGreaterThan(0);
        }
    });

    it('ignores the bit of the removed jump (4)', () => {
        // Regression lock: bit 4 was the jump; a car holding or tapping it
        // drives exactly as without it
        const world = createLongWorld();
        const plain = spawnCar(world, 'a', 'bulli', 0, 0, 0, 10);
        const tapping = spawnCar(world, 'a', 'bulli', 0, 0, 0, 10);
        drive(plain, world, 60, { throttle: 200 });
        drive(tapping, world, 60, tick => ({ throttle: 200, buttons: tick % 3 === 0 ? 4 : 0 }));
        expect(tapping.state).toStrictEqual(plain.state);
        expect(Math.abs(tapping.state.y)).toBeLessThan(0.05);
    });
});

// The wall-clock cost of stepWorld (32 cars, target < 2 ms per tick) is
// measured by `npm run perf:sim` (scripts/sim-bench.ts), not here: a time
// bound in parallel test workers is flaky and was too loose to catch a
// sim several times slower.
