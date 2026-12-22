import { beforeEach, describe, expect, it } from 'vitest';
import { ComboTracker, type ComboOther } from '../../../src/shared/activities/combo.js';
import { createStepEvents, createVehicleState, resetStepEvents, type StepEvents, type VehicleState } from '../../../src/shared/sim/types.js';

// The style chain on hand-driven states. Top speed of the car: 50 m/s.

const TOP = 50;
const HARD = 40 * Math.PI / 180;

describe('combo chain', () => {
    let state: VehicleState, events: StepEvents, combo: ComboTracker, log: Array<[string, number | string]>;

    beforeEach(() => {
        state = createVehicleState();
        events = createStepEvents();
        log = [];
        combo = new ComboTracker({
            paid: points => log.push(['paid', points]),
            lost: points => log.push(['lost', points]),
            action: kind => log.push(['action', kind])
        });
    });

    function go(ticks: number, speed: number, options: { slide?: number; air?: boolean; others?: ComboOther[]; change?: () => void } = {}): void {
        for (let i = 0; i < ticks; i++) {
            resetStepEvents(events);
            state.vz = speed;
            state.z += speed / 60;
            state.yaw = options.slide ?? 0;
            state.grounded = !options.air;
            for (const other of options.others ?? []) {
                other.x += other.vx / 60;
                other.z += other.vz / 60;
            }
            options.change?.();
            combo.step(state, events, TOP, options.others ?? []);
        }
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

    it('says nothing about a chain that is worth little', () => {
        go(1, 20);
        go(30, 20, { slide: HARD });
        go(300, 20);
        expect(log).toEqual([['action', 'drift']]);
    });

    it('counts a close fast pass once, and none that touched, was slow or far', () => {
        const oncoming = (x: number, vz: number): ComboOther => ({ id: `car${x}`, x, z: state.z + 30, vx: 0, vz });
        go(1, 20);
        go(120, 20, { others: [oncoming(2.8, -10)] });
        expect(log).toEqual([['action', 'nearMiss']]);
        expect(combo.points).toBe(150);

        log.length = 0;
        combo.clear();
        go(120, 20, { others: [oncoming(3.6, -10)] });
        // Overtaken by 5 m/s
        go(600, 20, { others: [{ ...oncoming(2.6, 15) }] });
        let hit = false;
        const other = oncoming(2, -10);
        go(120, 20, { others: [other], change: () => { events.carImpact = !hit && other.z < state.z ? 3 : 0; hit ||= events.carImpact > 0; } });
        expect(log).toEqual([]);
    });

    it('pays for time in the slipstream and at top speed', () => {
        go(1, 20);
        const ahead: ComboOther = { id: 'a', x: 0.5, z: state.z + 12, vx: 0, vz: 20 };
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
