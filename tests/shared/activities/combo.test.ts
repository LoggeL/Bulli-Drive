import { beforeEach, describe, expect, it } from 'vitest';
import { ComboTracker } from '../../../src/shared/activities/combo.js';
import { resetStepEvents, type SimCar, type StepEvents, type VehicleState } from '../../../src/shared/sim/types.js';
import { createSimCar } from '../../../src/shared/sim/vehicle.js';

// The style chain on hand-driven states. Top speed of the car: 50 m/s.

const HARD = 40 * Math.PI / 180;

describe('combo chain', () => {
    let car: SimCar, state: VehicleState, events: StepEvents, combo: ComboTracker, log: Array<[string, number | string]>;

    beforeEach(() => {
        car = createSimCar('me', 'bulli');
        car.params.topSpeed = 50;
        ({ state, events } = car);
        log = [];
        combo = new ComboTracker({
            paid: points => log.push(['paid', points]),
            lost: points => log.push(['lost', points]),
            action: kind => log.push(['action', kind])
        });
    });

    function go(ticks: number, speed: number, options: { slide?: number; air?: boolean; others?: SimCar[]; change?: () => void } = {}): void {
        for (let i = 0; i < ticks; i++) {
            resetStepEvents(events);
            state.vz = speed;
            state.z += speed / 60;
            state.yaw = options.slide ?? 0;
            state.grounded = !options.air;
            for (const other of options.others ?? []) other.state.z += other.state.vz / 60;
            options.change?.();
            combo.step(car, options.others ?? []);
        }
    }

    /** A Bulli that far to the side and ahead, with that speed along z. */
    function other(id: string, x: number, ahead: number, vz: number): SimCar {
        const next = createSimCar(id, 'bulli');
        Object.assign(next.state, { x, z: state.z + ahead, vz, yaw: vz < 0 ? Math.PI : 0 });
        return next;
    }

    it('pays a drift out two and a half seconds after its end', () => {
        go(1, 20);
        go(120, 20, { slide: HARD });
        go(145, 20);
        expect(log).toEqual([['action', 'drift']]);
        go(5, 20);
        // 40 m at 10 points
        expect(log).toEqual([['action', 'drift'], ['paid', 400]]);
        expect(combo.total).toBe(0);
    });

    it('raises the factor by half with every further action', () => {
        go(1, 20);
        go(120, 20, { slide: HARD });
        // 61 ticks at 20 m/s: 20.3 m of flight at 12 points
        go(60, 20, { air: true });
        go(1, 20);
        expect(combo.factor).toBe(1.5);
        // A drift after more than a second without one is a third action
        go(60, 20, { slide: HARD });
        expect(combo.factor).toBe(2);
        go(150, 20);
        // (400 + 240 + 200) · 2
        expect(log.at(-1)).toEqual(['paid', 1680]);
    });

    it('loses everything in a crash with a wall or a car, not in a touch', () => {
        go(1, 20);
        go(120, 20, { slide: HARD });
        go(1, 20, { change: () => { events.wallImpact = 1; } });
        expect(combo.total).toBe(400);
        go(1, 20, { change: () => { events.wallImpact = 5; } });
        expect(log.at(-1)).toEqual(['lost', 400]);
        go(120, 20, { slide: HARD });
        go(1, 20, { change: () => { events.carImpact = 4; } });
        expect(log.at(-1)).toEqual(['lost', 400]);
        expect(combo.actions).toBe(0);
    });

    it('loses everything on the roof, and has no use for a roll in the air', () => {
        go(1, 20);
        go(120, 20, { slide: HARD });
        go(30, 20, { air: true, change: () => { state.roll = 3; } });
        expect(combo.total).toBe(400);
        go(1, 20, { air: true, change: () => { events.scrape = 20; } });
        expect(log.at(-1)).toEqual(['lost', 400]);
        // Sliding along on it is neither a drift nor a flight
        go(200, 20, { slide: HARD, change: () => { events.scrape = 20; } });
        expect(combo.total).toBe(0);
    });

    it('says nothing about a chain that is worth little', () => {
        go(1, 20);
        go(30, 20, { slide: HARD });
        go(300, 20);
        expect(log).toEqual([['action', 'drift']]);
    });

    it('pays a near miss once, by how close and how fast it was', () => {
        go(1, 20);
        // Circles of 1.3 m each: a gap of 0.6 m, half of what counts, at full speed
        // (to half a point: they pass between two ticks)
        go(120, 20, { others: [other('a', 3.2, 30, -10)] });
        expect(log).toEqual([['action', 'nearMiss']]);
        expect(combo.points).toBeCloseTo(200, 0);
        // Too far to the side
        go(120, 20, { others: [other('b', 3.9, 30, -10)] });
        expect(log).toEqual([['action', 'nearMiss'], ['paid', 200]]);
    });

    it('pays none for a pass that touched something, went over the car or was cut off', () => {
        go(1, 20);
        // Light and hard, at the car or at a wall while beside it
        for (const [event, dv] of [['carImpact', 1], ['carImpact', 4], ['wallImpact', 5]] as const) {
            const passed = other('a', 3, 30, -10);
            let hit = false;
            go(120, 20, {
                others: [passed], change: () => {
                    if (hit || Math.abs(passed.state.z - state.z) > 1) return;
                    hit = true;
                    events[event] = dv;
                }
            });
            expect(hit).toBe(true);
        }
        const below = other('b', 3, 30, -10);
        below.state.y = -5;
        go(120, 20, { others: [below] });
        // Beside the car, then gone
        go(60, 20, { others: [other('c', 3, 30, -10)] });
        go(60, 20);
        expect(log).toEqual([]);
    });

    it('pays for time in the slipstream and at top speed', () => {
        go(1, 20);
        const ahead = other('a', 0.5, 12, 20);
        // 45 ticks to settle in, then 100 points a second
        go(45 + 60, 20, { others: [ahead] });
        expect(combo.points).toBeCloseTo(100, 5);
        go(30 + 60, 46);
        expect(combo.points).toBeCloseTo(180, 5);
        expect(log).toEqual([['action', 'slipstream'], ['action', 'topSpeed']]);
        // 44 m/s are below nine tenths of the top speed
        go(60, 44);
        expect(combo.points).toBeCloseTo(180, 5);
    });
});
