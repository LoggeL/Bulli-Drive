import { describe, expect, it } from 'vitest';
import { SURFACE } from '../../../src/shared/map/types.js';
import { BTN_HANDBRAKE, BTN_RESET, DT, SIM_TUNING as T, V_ABS } from '../../../src/shared/sim/constants.js';
import { matchWheels } from '../../../src/shared/sim/drivetrain.js';
import {
    SIM_SURFACE_ICE, SIM_SURFACE_SNOW, surfaceDriftFill, surfaceGrip, surfacePhysics, surfaceRoll, surfaceYawDamp
} from '../../../src/shared/sim/surfaces.js';
import { copyVehicleState, createVehicleState, type CarClassId } from '../../../src/shared/sim/types.js';
import { DRIFT_TIER1_TICKS, DRIFT_TIER2_TICKS, DRIFT_TIER3_TICKS, driftTier } from '../../../src/shared/sim/vehicle.js';
import { stepVehicle } from '../../../src/shared/sim/world.js';
import {
    createSimWorld, insideBoostPad, type BoostPadVolume, type GroundModel, type SimWorld
} from '../../../src/shared/world/colliders.js';
import { createLongWorld, DEG, drive, slipAngle, spawnCar, speedOf } from './helpers.js';

// The game on top of the physics:
//  1. What a clean drift earns
//  2. Snow (10) & Ice (11) surface physics and StepEvents surface telemetry
//  3. Deterministic boost pads (geometry, impulse, cap, cooldown, rewind)

interface SurfaceWorldOpts {
    height?: (x: number, z: number) => number;
    surface?: (x: number, z: number) => number;
    waterLevel?: number;
    boostPads?: readonly BoostPadVolume[];
}

function surfaceWorld(opts: SurfaceWorldOpts = {}): SimWorld {
    const ground: GroundModel = {
        height: opts.height ?? (() => 0),
        surface: opts.surface ?? (() => SURFACE.asphalt),
        waterLevel: opts.waterLevel ?? -Infinity,
        fallLimit: -Infinity,
        bound: 4000,
        grid: { origin: -4000, cellSize: 64, cells: 125 }
    };
    return createSimWorld(ground, [], [], opts.boostPads ?? []);
}

describe('drifting earns boost', () => {
    it('counts a held drift in tiers: 0.6 s, 1.2 s, 2 s', () => {
        expect([0, 35, 36, 71, 72, 119, 120, 500].map(driftTier)).toEqual([0, 0, 1, 1, 2, 2, 3, 3]);
        expect([DRIFT_TIER1_TICKS, DRIFT_TIER2_TICKS, DRIFT_TIER3_TICKS]).toEqual([36, 72, 120]);
    });

    // A car whose drift of `held` ticks ends in this tick (the 10th with a
    // slip angle below 6°)
    function release(held: number, wallTicks = 255, speed = 35) {
        const car = spawnCar(createLongWorld(), 'a', 'bulli', 0, 0, 0, speed);
        Object.assign(car.state, { driftTicks: held, driftLowTicks: 9, wallTicks, boostMeter: 0.5 });
        drive(car, createLongWorld(), 1, { throttle: 255 });
        return car;
    }

    it('pays a clean drift into the boost meter as it ends, by its tier, and never pushes the car', () => {
        const earned = [30, 36, 72, 130].map(held => {
            const car = release(held);
            expect(car.state.driftTicks).toBe(0);
            // No jump in speed: the engine's push for one tick at most
            expect(speedOf(car)).toBeLessThan(35 + 8 / 60);
            expect(car.state.boostMeter - 0.5).toBeCloseTo(car.events.driftKick, 9);
            return car.events.driftKick;
        });
        expect(earned).toEqual([0, 0.08, 0.16, 0.28]);
        expect(release(130).events.driftTier).toBe(3);
        // Along a wall, or almost standing: nothing
        expect(release(130, 5).events.driftKick).toBe(0);
        expect(release(130, 255, 5).events.driftKick).toBe(0);
        expect(release(130, 255, 5).state.boostMeter).toBeCloseTo(0.5, 9);
    });

    it('fills the meter noticeably: two good drifts are worth a full boost', () => {
        const world = createLongWorld();
        const car = spawnCar(world, 'a', 'sport', 0, 0, 0, 30);
        drive(car, world, 110, tick => ({ throttle: 255, steer: tick < 95 ? 127 : 0, buttons: tick < 40 ? BTN_HANDBRAKE : 0 }));
        expect(car.state.boostMeter).toBeGreaterThan(0.25);
        // Cornering without a slide earns next to nothing
        const clean = spawnCar(world, 'b', 'sport', 0, 0, 0, 30);
        drive(clean, world, 110, { throttle: 255, steer: 60 });
        expect(clean.state.boostMeter).toBeLessThan(0.02);
    });

    it('does not count scrubbing along a wall', () => {
        const world = createLongWorld();
        const car = spawnCar(world, 'a', 'bulli', 0, 0, 0, 25);
        drive(car, world, 120, () => {
            car.state.wallTicks = 0;
            return { throttle: 255, steer: 127, buttons: BTN_HANDBRAKE };
        });
        expect(car.state.boostMeter).toBe(0);
    });

    it('holds a drift through a dip and ends it 10 ticks after β drops below 6°', () => {
        const world = createLongWorld();
        const car = spawnCar(world, 'a', 'sport', 0, 0, 0, 28);
        drive(car, world, 40, { throttle: 255, steer: 127, buttons: BTN_HANDBRAKE });
        expect(car.state.driftTicks).toBeGreaterThan(0);
        // Turns the velocity to the slip angle beta before a tick
        const setSlip = (beta: number) => {
            const s = car.state, v = Math.hypot(s.vx, s.vz);
            s.vx = v * Math.sin(s.yaw + beta);
            s.vz = v * Math.cos(s.yaw + beta);
            s.yawRate = 0;
        };
        // Ticks 1-4 low, tick 5 back up: a dip shorter than 10 ticks keeps
        // the drift. From tick 20 on β stays low: it ends on the 10th low tick.
        let lowRun = 0, dipLow = 0, endTick = -1, lowAtEnd = -1;
        drive(car, world, 60, { throttle: 255 }, tick => {
            const low = Math.abs(slipAngle(car.state)) < 6 * DEG;
            lowRun = low ? lowRun + 1 : 0;
            if (tick >= 1 && tick <= 4 && low) dipLow++;
            if (tick < 20) expect(car.state.driftTicks, `tick ${tick}`).toBeGreaterThan(0);
            if (endTick < 0 && car.state.driftTicks === 0) {
                endTick = tick;
                lowAtEnd = lowRun;
            }
            if (tick < 4 || tick >= 19) setSlip(0);
            else setSlip(25 * DEG);
        });
        expect(dipLow).toBe(4);
        expect(endTick).toBeGreaterThan(20);
        expect(lowAtEnd).toBe(10);
        expect(car.state.driftLowTicks).toBe(0);
    });
});

describe('snow and ice surface physics', () => {
    it('defines snow (10) and ice (11) surface physics with expected grip, roll, yaw-damp and drift-fill', () => {
        expect(SIM_SURFACE_SNOW).toBe(10);
        expect(SIM_SURFACE_ICE).toBe(11);
        expect(surfacePhysics(SIM_SURFACE_SNOW)).toStrictEqual({
            grip: 0.65, roll: 1.1, yawDampScale: 0.85, driftFillScale: 1.15, paved: false
        });
        expect(surfacePhysics(SIM_SURFACE_ICE)).toStrictEqual({
            grip: 0.35, roll: 0.15, yawDampScale: 0.45, driftFillScale: 1.25, paved: false
        });
        expect(surfaceYawDamp(SURFACE.asphalt)).toBe(1.0);
        expect(surfaceYawDamp(SIM_SURFACE_SNOW)).toBe(0.85);
        expect(surfaceYawDamp(SIM_SURFACE_ICE)).toBe(0.45);
        expect(surfaceDriftFill(SURFACE.asphalt)).toBe(1.0);
        expect(surfaceDriftFill(SIM_SURFACE_SNOW)).toBe(1.15);
        expect(surfaceDriftFill(SIM_SURFACE_ICE)).toBe(1.25);
        expect(surfaceGrip(SIM_SURFACE_SNOW, spawnCar(createLongWorld(), 'x', 'bulli', 0, 0, 0).params)).toBeCloseTo(0.65 * 0.9, 10);
        expect(surfaceRoll(SIM_SURFACE_ICE, spawnCar(createLongWorld(), 'x', 'bulli', 0, 0, 0).params)).toBeCloseTo(0.15 * 0.8, 10);
    });

    it('applies the rolling resistance of snow (1.1) and ice (0.15) times the class off the road', () => {
        // Rolling free at 30 m/s: the difference to tarmac is the surface's
        // alone (in first gear the engine would turn along as well)
        const slowing = (surface: number, classId: CarClassId) => {
            const world = surfaceWorld({ surface: () => surface });
            const car = spawnCar(world, 'r', classId, 0, 0, 0, 30);
            drive(car, world, 30, {});
            return (30 - car.state.vz) / (30 * DT);
        };
        // Bulli: offroadDrag 0.8, jeep 0.2 (m/s², the wheels turn along: 2 %)
        for (const [classId, drag] of [['bulli', 0.8], ['jeep', 0.2]] as const) {
            const tarmac = slowing(SURFACE.asphalt, classId);
            expect(slowing(SIM_SURFACE_SNOW, classId) - tarmac, classId).toBeCloseTo(1.1 * drag, 1);
            expect(slowing(SIM_SURFACE_ICE, classId) - tarmac, classId).toBeCloseTo(0.15 * drag, 1);
        }
    });

    it('scales the grip by 0.65 on snow and 0.35 on ice, times the class off the road', () => {
        // Sliding sideways far beyond the peak, the tyres push with their
        // sliding friction, which is proportional to the grip
        const push = (surface: number, classId: CarClassId) => {
            const world = surfaceWorld({ surface: () => surface });
            const car = spawnCar(world, 'g', classId, 0, 0, 0);
            car.state.vx = 20;
            stepVehicle(car, world);
            return 20 - Math.hypot(car.state.vx, car.state.vz);
        };
        for (const [classId, offroad] of [['bulli', 0.9], ['jeep', 1]] as const) {
            const tarmac = push(SURFACE.asphalt, classId);
            expect(push(SIM_SURFACE_SNOW, classId) / tarmac, classId).toBeCloseTo(0.65 * offroad, 1);
            expect(push(SIM_SURFACE_ICE, classId) / tarmac, classId).toBeCloseTo(0.35 * offroad, 1);
        }
    });

    it('slides wider on ice than on snow than on tarmac, without a spin', () => {
        const slide = (surface: number) => {
            const world = surfaceWorld({ surface: () => surface });
            const car = spawnCar(world, 's', 'bulli', 0, 0, 0, 24);
            let radius = 0, beta = 0;
            drive(car, world, 120, { throttle: 120, steer: 127 }, () => {
                beta = Math.max(beta, Math.abs(slipAngle(car.state)));
            });
            radius = speedOf(car) / Math.abs(car.state.yawRate);
            return { radius, beta };
        };
        const tarmac = slide(SURFACE.asphalt), snow = slide(SIM_SURFACE_SNOW), ice = slide(SIM_SURFACE_ICE);
        expect(snow.radius).toBeGreaterThan(1.3 * tarmac.radius);
        expect(ice.radius).toBeGreaterThan(1.3 * snow.radius);
        expect(ice.beta).toBeLessThan(60 * DEG);
    });

    it('fills boost meter faster on snow (1.15×) and ice (1.25×) at identical slip angle', () => {
        const oneTickFill = (surface: number) => {
            const world = surfaceWorld({ surface: () => surface });
            const car = spawnCar(world, 'f', 'bulli', 0, 0, 0);
            // Set speed and large slip angle so clamp((absBeta - 10°)/15°) = 1 and clamp((u - 8)/12) = 1
            // even after 1 tick of lateral grip slows w slightly
            car.state.vz = 25;
            car.state.vx = 18;
            matchWheels(car.state, car.params);
            car.state.boostMeter = 0;
            stepVehicle(car, world);
            return car.state.boostMeter;
        };
        const asphalt = oneTickFill(SURFACE.asphalt);
        expect(asphalt).toBeGreaterThan(0);
        expect(oneTickFill(SIM_SURFACE_SNOW) / asphalt).toBeCloseTo(1.15, 6);
        expect(oneTickFill(SIM_SURFACE_ICE) / asphalt).toBeCloseTo(1.25, 6);
    });

    it('reports centre, front-axle, and rear-axle surface IDs in StepEvents and -1 while airborne', () => {
        const world = surfaceWorld({ surface: (_x, z) => z > 0 ? SIM_SURFACE_SNOW : SURFACE.asphalt });
        // The centre of gravity just before the snow: front axle on it, rear axle on tarmac
        const car = spawnCar(world, 'ev', 'bulli', 0, -0.2, 0);
        stepVehicle(car, world);
        expect(car.events.surface).toBe(SURFACE.asphalt);
        expect(car.events.surfaceFront).toBe(SIM_SURFACE_SNOW);
        expect(car.events.surfaceRear).toBe(SURFACE.asphalt);

        // Airborne: all three surface readings report -1
        car.state.y = 3;
        car.state.grounded = false;
        stepVehicle(car, world);
        expect(car.state.grounded).toBe(false);
        expect(car.events.surface).toBe(-1);
        expect(car.events.surfaceFront).toBe(-1);
        expect(car.events.surfaceRear).toBe(-1);
    });
});

describe('deterministic boost pads', () => {
    it('evaluates oriented boost pad footprints accurately at 0°, 90°, and 45° yaw', () => {
        const pad0: BoostPadVolume = { id: 'p0', x: 10, z: 20, yaw: 0, width: 6, length: 10, impulseSpeed: 45, boostFill: 0.3 };
        expect(insideBoostPad(pad0, 10, 20)).toBe(true);
        expect(insideBoostPad(pad0, 13, 25)).toBe(true);
        expect(insideBoostPad(pad0, 13.01, 20)).toBe(false);
        expect(insideBoostPad(pad0, 10, 25.01)).toBe(false);

        // 90° yaw: forward is +x (length 10 -> ±5 in x), across is ±3 in z
        const pad90: BoostPadVolume = { ...pad0, id: 'p90', yaw: Math.PI / 2 };
        expect(insideBoostPad(pad90, 14.9, 20)).toBe(true);
        expect(insideBoostPad(pad90, 10, 23.1)).toBe(false);

        // 45° yaw: point 4.5 m along (sin 45°, cos 45°) is inside (half-length 5),
        // point 3.5 m across (cos 45°, -sin 45°) is outside (half-width 3)
        const pad45: BoostPadVolume = { ...pad0, id: 'p45', yaw: Math.PI / 4 };
        const s = Math.SQRT1_2;
        expect(insideBoostPad(pad45, 10 + 4.5 * s, 20 + 4.5 * s)).toBe(true);
        expect(insideBoostPad(pad45, 10 + 5.2 * s, 20 + 5.2 * s)).toBe(false);
        expect(insideBoostPad(pad45, 10 + 2.9 * s, 20 - 2.9 * s)).toBe(true);
        expect(insideBoostPad(pad45, 10 + 3.2 * s, 20 - 3.2 * s)).toBe(false);
    });

    it.each([
        // Angle between the car's way and the arrows (degrees), speed, pushed
        [0, 25, true], [50, 25, true], [-50, 8, true],
        [70, 25, false], [-90, 25, false], [90, 8, false], [180, 30, false], [180, 3, false],
        // Standing, by its nose
        [0, 0, true], [50, 0, true], [90, 0, false], [180, 0, false]
    ])('at %i° to the arrows and %i m/s pushes a car: %s', (degrees, speed, pushed) => {
        const pad: BoostPadVolume = { id: 'way', x: 0, z: 0, yaw: 0.7, width: 8, length: 8, impulseSpeed: 40, boostFill: 0.4 };
        const world = surfaceWorld({ boostPads: [pad] }), bare = surfaceWorld({});
        const yaw = pad.yaw + degrees * Math.PI / 180;
        const car = spawnCar(world, 'a', 'bulli', 0, 0, yaw, speed), other = spawnCar(bare, 'a', 'bulli', 0, 0, yaw, speed);
        stepVehicle(car, world);
        stepVehicle(other, bare);
        expect(car.events.boostPadTriggered).toBe(pushed);
        if (pushed) expect(car.state.vx * Math.sin(pad.yaw) + car.state.vz * Math.cos(pad.yaw)).toBeCloseTo(40, 5);
        else expect(car.state).toEqual(other.state);
    });

    it('boosts velocity along pad heading up to impulseSpeed, refills boostMeter, and emits events', () => {
        const pad: BoostPadVolume = {
            id: 'strip-1', x: 0, z: 10, yaw: 0, width: 6, length: 10, impulseSpeed: 42, boostFill: 0.4
        };
        const world = surfaceWorld({ boostPads: [pad] });
        const car = spawnCar(world, 'b', 'bulli', 0, 10, 0, 15);
        car.state.boostMeter = 0.2;
        stepVehicle(car, world);

        expect(car.events.boostPadTriggered).toBe(true);
        expect(car.events.boostPadId).toBe('strip-1');
        expect(car.state.vz).toBeCloseTo(42, 6);
        expect(car.state.boostMeter).toBeCloseTo(0.6, 6);

        // Angled 45° pad projects velocity onto pad heading and boosts that component to 40 m/s
        const diagPad: BoostPadVolume = {
            id: 'diag-1', x: 0, z: 0, yaw: Math.PI / 4, width: 8, length: 8, impulseSpeed: 40, boostFill: 0.25
        };
        const diagWorld = surfaceWorld({ boostPads: [diagPad] });
        const car2 = spawnCar(diagWorld, 'd', 'sport', 0, 0, Math.PI / 4, 10);
        stepVehicle(car2, diagWorld);
        const px = Math.sin(Math.PI / 4), pz = Math.cos(Math.PI / 4);
        expect(car2.state.vx * px + car2.state.vz * pz).toBeCloseTo(40, 6);
        expect(car2.events.boostPadId).toBe('diag-1');
    });

    it('never slows a faster car, clamps boostFill to 1, and clamps impulseSpeed to V_ABS', () => {
        const slowPad: BoostPadVolume = {
            id: 'slow', x: 0, z: 0, yaw: 0, width: 8, length: 8, impulseSpeed: 35, boostFill: 0.5
        };
        const world = surfaceWorld({ boostPads: [slowPad] });
        const fastCar = spawnCar(world, 'f', 'sport', 0, 0, 0, 48);
        fastCar.state.boostMeter = 0.8;
        drive(fastCar, world, 1, { throttle: 255 });

        expect(fastCar.events.boostPadTriggered).toBe(true);
        expect(fastCar.state.vz).toBeGreaterThan(47.5);
        expect(fastCar.state.boostMeter).toBe(1);

        // Absurd pad speed clamps to V_ABS (85 m/s)
        const hyperPad: BoostPadVolume = {
            id: 'hyper', x: 0, z: 0, yaw: 0, width: 8, length: 8, impulseSpeed: 150, boostFill: 0.2
        };
        const hyperWorld = surfaceWorld({ boostPads: [hyperPad] });
        const rocket = spawnCar(hyperWorld, 'r', 'sport', 0, 0, 0, 10);
        stepVehicle(rocket, hyperWorld);
        expect(speedOf(rocket)).toBeCloseTo(V_ABS, 6);
    });

    it('enforces per-pad cooldown while crossing, re-arms after cooldown, and chains distinct pads immediately', () => {
        const longPad: BoostPadVolume = {
            id: 'long', x: 0, z: 50, yaw: 0, width: 8, length: 120, impulseSpeed: 30, boostFill: 0.25, cooldownTicks: 15
        };
        const world = surfaceWorld({ boostPads: [longPad] });
        const car = spawnCar(world, 'c', 'bulli', 0, 0, 0, 20);
        const triggeredTicks: number[] = [];
        drive(car, world, 30, { throttle: 255 }, tick => {
            if (car.events.boostPadTriggered) triggeredTicks.push(tick);
        });
        expect(triggeredTicks).toEqual([0, 15]);

        // Chaining two distinct pads triggers both back-to-back without waiting for pad A's cooldown
        const padA: BoostPadVolume = {
            id: 'chain-a', x: 0, z: 4, yaw: 0, width: 8, length: 8, impulseSpeed: 36, boostFill: 0.2, cooldownTicks: 30
        };
        const padB: BoostPadVolume = {
            id: 'chain-b', x: 0, z: 14, yaw: 0, width: 8, length: 8, impulseSpeed: 48, boostFill: 0.2, cooldownTicks: 30
        };
        const chainWorld = surfaceWorld({ boostPads: [padA, padB] });
        const runner = spawnCar(chainWorld, 'chain', 'sport', 0, 4, 0, 20);
        const hits: string[] = [];
        drive(runner, chainWorld, 20, { throttle: 255 }, () => {
            if (runner.events.boostPadTriggered) hits.push(runner.events.boostPadId);
        });
        expect(hits).toEqual(['chain-a', 'chain-b']);
        expect(runner.state.vz).toBeGreaterThan(45);
    });

    it('clears boost-pad cooldown on reconciliation rewind and on reset for replay determinism', () => {
        const pad: BoostPadVolume = {
            id: 'rewind-pad', x: 0, z: 10, yaw: 0, width: 8, length: 8, impulseSpeed: 40, boostFill: 0.3, cooldownTicks: 30
        };
        const world = surfaceWorld({ boostPads: [pad] });
        const car = spawnCar(world, 'rw', 'bulli', 0, 5, 0, 30);
        const saved = copyVehicleState(createVehicleState(), car.state);

        // First run: approaches from z = 5 and triggers pad
        let firstHitTick = -1;
        drive(car, world, 15, { throttle: 255 }, tick => {
            if (car.events.boostPadTriggered && firstHitTick < 0) firstHitTick = tick;
        });
        expect(firstHitTick).toBeGreaterThan(0);
        expect(car.boostPadCooldown).toBeGreaterThan(0);

        // Simulate client reconciliation rewind back to saved pose (> 2.5 m jump)
        copyVehicleState(car.state, saved);
        let replayHitTick = -1;
        drive(car, world, 15, { throttle: 255 }, tick => {
            if (car.events.boostPadTriggered && replayHitTick < 0) replayHitTick = tick;
        });
        expect(replayHitTick).toBe(firstHitTick);

        // Reset also clears cooldown
        car.boostPadCooldown = 25;
        car.lastBoostPadId = 'rewind-pad';
        car.state.resetHold = T.RESET_HOLD_TICKS - 1;
        drive(car, world, 1, { buttons: BTN_RESET });
        expect(car.events.reset).toBe(true);
        expect(car.boostPadCooldown).toBe(0);
        expect(car.lastBoostPadId).toBe('');
    });

    it('ignores boost pads underwater or high in the air, and supports post-hoc world.boostPads assignment', () => {
        const pad: BoostPadVolume = {
            id: 'env-pad', x: 0, z: 0, yaw: 0, width: 8, length: 8, impulseSpeed: 40, boostFill: 0.3
        };
        // Deep water skips boost pad
        const wetWorld = surfaceWorld({ height: () => -1, waterLevel: 0, boostPads: [pad] });
        const wetCar = spawnCar(wetWorld, 'w', 'bulli', 0, 0, 0, 10);
        stepVehicle(wetCar, wetWorld);
        expect(wetCar.events.boostPadTriggered).toBe(false);

        // High altitude (> 1.5 m above ground) skips boost pad
        const airWorld = surfaceWorld({ boostPads: [pad] });
        const highCar = spawnCar(airWorld, 'h', 'bulli', 0, 0, 0, 10);
        highCar.state.y = 3.0;
        highCar.state.grounded = false;
        stepVehicle(highCar, airWorld);
        expect(highCar.events.boostPadTriggered).toBe(false);

        // Low skim (<= 1.5 m above ground) triggers boost pad
        const lowCar = spawnCar(airWorld, 'l', 'bulli', 0, 0, 0, 10);
        lowCar.state.y = 1.0;
        lowCar.state.grounded = false;
        stepVehicle(lowCar, airWorld);
        expect(lowCar.events.boostPadTriggered).toBe(true);

        // Post-hoc assignment and swap on an existing world work without stale boostPadAt cache
        const dynamicWorld = surfaceWorld();
        dynamicWorld.boostPads = [pad];
        const dynCar = spawnCar(dynamicWorld, 'dyn', 'bulli', 0, 0, 0, 10);
        stepVehicle(dynCar, dynamicWorld);
        expect(dynCar.events.boostPadTriggered).toBe(true);
        expect(dynCar.events.boostPadId).toBe('env-pad');

        const swappedWorld = surfaceWorld({ boostPads: [pad] });
        swappedWorld.boostPads = [{ ...pad, id: 'swapped-pad', x: 30 }];
        const swapCar = spawnCar(swappedWorld, 'sw', 'bulli', 30, 0, 0, 10);
        stepVehicle(swapCar, swappedWorld);
        expect(swapCar.events.boostPadTriggered).toBe(true);
        expect(swapCar.events.boostPadId).toBe('swapped-pad');
    });
});
