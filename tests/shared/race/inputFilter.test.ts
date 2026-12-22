import { describe, expect, it } from 'vitest';
import { inStartGhost, raceFrozen, racePhaseAt, raceGhostFloor, raceInputFilter } from '../../../src/shared/race/inputFilter.js';
import { BTN_BOOST, BTN_HANDBRAKE, BTN_RESET } from '../../../src/shared/sim/constants.js';
import { createFlatWorld, spawnCar } from '../../../src/shared/sim/scenarios.js';
import type { VehicleInput } from '../../../src/shared/sim/types.js';
import { stepVehicle, stepWorld } from '../../../src/shared/sim/world.js';

// Countdown freeze and start ghost (docs/phase-2-design.md, 11 and 12.1)

const S = 500;
const ALL = BTN_HANDBRAKE | BTN_BOOST | BTN_RESET;
const full = (): VehicleInput => ({ steer: -90, throttle: 255, brake: 255, buttons: ALL });

describe('racePhaseAt', () => {
    it('reads the countdown from startTick on the client, which runs ahead of the race state', () => {
        // No state or the lobby: frozen
        expect(racePhaseAt(null, null, 10)).toBe('lobby');
        expect(racePhaseAt('lobby', S, S + 100)).toBe('lobby');
        expect(racePhaseAt('lobby', S, S - 100)).toBe('lobby');
        // The countdown turns into the race exactly at S
        expect(racePhaseAt('countdown', S, S - 1)).toBe('countdown');
        expect(racePhaseAt('countdown', S, S)).toBe('racing');
        // A 'racing' state arriving early still freezes the ticks before S
        expect(racePhaseAt('racing', S, S - 1)).toBe('countdown');
        expect(racePhaseAt('racing', S, S)).toBe('racing');
        expect(racePhaseAt('finished', S, S + 900)).toBe('finished');
        expect(racePhaseAt('results', S, S + 9000)).toBe('results');
    });
});

describe('raceInputFilter', () => {
    it('freezes pedals and steering in the lobby, the countdown and before S; the handbrake stays', () => {
        for (const [phase, tick] of [['lobby', 0], ['countdown', S - 1], ['racing', S - 1], ['countdown', S + 10]] as const) {
            expect(raceInputFilter(phase, tick, S, full())).toEqual({ steer: 0, throttle: 0, brake: 0, buttons: BTN_HANDBRAKE });
        }
        // No start tick yet freezes too, and the lobby after a race with its
        // old start tick
        expect(raceFrozen('racing', S, null)).toBe(true);
        expect(raceFrozen('lobby', S + 5000, S)).toBe(true);
        expect(raceFrozen('countdown', S + 5000, S)).toBe(true);
        expect(raceFrozen('racing', S + 5000, S)).toBe(false);
    });

    it('from S on passes the input unchanged (the jump E4 dropped is gone from the sim)', () => {
        expect(raceInputFilter('racing', S, S, full())).toEqual({ steer: -90, throttle: 255, brake: 255, buttons: ALL });
        expect(raceInputFilter('finished', S + 5000, S, full()).buttons).toBe(ALL);
        expect(raceInputFilter('results', S + 9000, S, full()).buttons).toBe(ALL);
    });

    it('keeps a car standing through a 240-tick countdown with everything held (no reversing, no creeping)', () => {
        const world = createFlatWorld();
        const car = spawnCar(world, 'a', 'bulli', 10, 20, 0.3);
        const input = full();
        for (let tick = S - 240; tick < S; tick++) {
            Object.assign(car.input, raceInputFilter('countdown', tick, S, { ...input }));
            stepVehicle(car, world);
        }
        expect([car.state.x, car.state.z, car.state.yaw]).toEqual([10, 20, 0.3]);
        expect([car.state.vx, car.state.vz, car.state.reverseHold, car.state.boostMeter]).toEqual([0, 0, 0, 0]);
        // Held from the countdown on, the pedals act from the first racing tick
        Object.assign(car.input, raceInputFilter('racing', S, S, { ...input }));
        expect(car.input.throttle).toBe(255);
    });
});

describe('start ghost', () => {
    it('lasts exactly 180 ticks from S', () => {
        expect(inStartGhost(S - 1, S)).toBe(false);
        expect(inStartGhost(S, S)).toBe(true);
        expect(inStartGhost(S + 179, S)).toBe(true);
        expect(inStartGhost(S + 180, S)).toBe(false);
        expect(inStartGhost(S, null)).toBe(false);
        expect(inStartGhost(10, null)).toBe(false);
    });

    it('applies the contact ghost floor to a racer\'s car only while it lasts, in racing and finished', () => {
        const world = createFlatWorld();
        const car = spawnCar(world, 'a', 'beetle', 0, 0, 0);
        expect(raceGhostFloor('racing', S + 179, S, car, [car])).toBe(true);
        expect(car.state.ghostTicks).toBe(2);
        car.state.ghostTicks = 0;
        expect(raceGhostFloor('finished', S + 10, S, car, [car])).toBe(true);
        expect(car.state.ghostTicks).toBe(2);
        car.state.ghostTicks = 0;
        expect(raceGhostFloor('racing', S + 180, S, car, [car])).toBe(false);
        expect(raceGhostFloor('countdown', S - 10, S, car, [car])).toBe(false);
        expect(raceGhostFloor('results', S + 10, S, car, [car])).toBe(false);
        expect(car.state.ghostTicks).toBe(0);
        // A longer ghost (after a reset) is kept
        car.state.ghostTicks = 90;
        raceGhostFloor('racing', S, S, car, [car]);
        expect(car.state.ghostTicks).toBe(90);
    });

    it('holds a car that is still inside another one after it, until it is free, for 3 s at most', () => {
        const world = createFlatWorld();
        // Two Beetles: contact circles of 1.1 m, 1.13 m ahead of and behind
        // the middle of the body. Side by side they touch below 2.2 m, one
        // behind the other below 2 · 1.13 + 2.2 = 4.46 m; free with 0.2 more
        const held = (dx: number, dz: number, tick: number, ghostTicks = 1) => {
            const a = spawnCar(world, 'a', 'beetle', 0, 0, 0), b = spawnCar(world, 'b', 'beetle', dx, dz, 0);
            a.state.ghostTicks = ghostTicks;
            b.state.ghostTicks = 0;
            const applied = raceGhostFloor('racing', tick, S, a, [b, a]);
            expect(a.state.ghostTicks).toBe(applied ? 2 : ghostTicks);
            return applied;
        };
        expect(held(2.39, 0, S + 180)).toBe(true);
        expect(held(2.41, 0, S + 180)).toBe(false);
        expect(held(0, 4.65, S + 180)).toBe(true);
        expect(held(0, -4.65, S + 180)).toBe(true);
        expect(held(0, 4.67, S + 180)).toBe(false);
        // Solid once: a car that drives into another one later is no ghost
        expect(held(1, 0, S + 181, 0)).toBe(false);
        expect(held(1, 0, S + 359)).toBe(true);
        expect(held(1, 0, S + 360)).toBe(false);
    });

    it('shoves nobody aside when it ends, and lets a car standing in another drive out of it', () => {
        const world = createFlatWorld();
        const a = spawnCar(world, 'a', 'sport', 0, 0, 0), b = spawnCar(world, 'b', 'sport', 0.6, 3.1, 0);
        const cars = [a, b];
        const step = (tick: number) => {
            for (const car of cars) raceGhostFloor('racing', tick, S, car, cars);
            stepWorld(cars, world);
        };
        for (let t = S; t < S + 240; t++) step(t);
        // A second after the start ghost both stand where they stood
        expect(Math.hypot(a.state.x, a.state.z)).toBeLessThan(0.01);
        expect(Math.hypot(b.state.x - 0.6, b.state.z - 3.1)).toBeLessThan(0.01);
        // B leaves: both solid from then on, A never felt it
        b.input.throttle = 255;
        for (let t = S + 240; t < S + 330; t++) step(t);
        expect(b.state.z).toBeGreaterThan(8);
        expect([a.state.ghostTicks, b.state.ghostTicks]).toEqual([0, 0]);
        expect(Math.hypot(a.state.x, a.state.z)).toBeLessThan(0.01);
    });
});
