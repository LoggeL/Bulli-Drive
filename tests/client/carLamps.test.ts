import { describe, expect, it } from 'vitest';
import { CarLamps } from '../../src/client/vehicle/carLamps.js';

// When the lamps of a car are on (vehicle/carLamps.ts), at 60 frames a second.

const DT = 1 / 60;
interface Drive { speed?: number; steer?: number; braking?: boolean; reversing?: boolean }

/** Drives on for so many seconds; what each lamp did meanwhile. */
function drive(lamps: CarLamps, seconds: number, { speed = 5, steer = 0, braking = false, reversing = false }: Drive) {
    const seen = { left: 0, right: 0, brake: 0, reverse: 0, blinks: 0 };
    let before = lamps.left + lamps.right;
    for (let i = 0; i < Math.round(seconds / DT); i++) {
        lamps.update(DT, speed, steer, braking, reversing);
        for (const key of ['left', 'right', 'brake', 'reverse'] as const) seen[key] = Math.max(seen[key], lamps[key]);
        const now = lamps.left + lamps.right;
        if (before < 0.5 && now >= 0.5) seen.blinks++;
        before = now;
    }
    return seen;
}

describe('the lamps of a car', () => {
    it('brakes in red at once, goes dark soon after, without flicker from taps', () => {
        const lamps = new CarLamps();
        drive(lamps, 0.1, { braking: true });
        expect(lamps.brake).toBeGreaterThan(0.95);
        // 0.1 s off the pedal between two taps
        drive(lamps, 0.1, {});
        expect(lamps.brake).toBeGreaterThan(0.95);
        drive(lamps, 0.6, {});
        expect(lamps.brake).toBeLessThan(0.05);
    });

    it('shines white in reverse, and indicates nothing then', () => {
        const lamps = new CarLamps();
        const seen = drive(lamps, 2, { speed: -3, steer: 0.5, reversing: true });
        expect(lamps.reverse).toBeGreaterThan(0.95);
        expect(seen.left + seen.right).toBe(0);
    });

    it('indicates the side it turns to, about 86 times a minute', () => {
        const lamps = new CarLamps();
        const left = drive(lamps, 7.1, { steer: 0.4 });
        expect(left.left).toBeGreaterThan(0.95);
        expect(left.right).toBe(0);
        // A blink takes 0.7 s: ten of them in the 7 s
        expect(left.blinks).toBe(10);
        const right = drive(lamps, 3, { steer: -0.4 });
        expect(right.right).toBeGreaterThan(0.95);
    });

    it('stays dark for corrections, short flicks and at speed', () => {
        const lamps = new CarLamps();
        expect(drive(lamps, 3, { steer: 0.12 }).left).toBe(0);
        for (let i = 0; i < 6; i++) {
            expect(drive(lamps, 0.15, { steer: 0.4 }).left).toBe(0);
            drive(lamps, 0.15, {});
        }
        expect(drive(lamps, 3, { steer: 0.4, speed: 25 }).left).toBe(0);
    });

    it('goes on through the turn until the wheels are straight, for one whole blink', () => {
        const lamps = new CarLamps();
        drive(lamps, 0.3, { steer: 0.4 });
        // Straight at once: this blink is finished, no other follows
        drive(lamps, 0.2, {});
        expect(lamps.left).toBeGreaterThan(0.95);
        drive(lamps, 0.55, {});
        expect(drive(lamps, 2, {}).blinks).toBe(0);
        // Opening up the steering through the turn does not end it
        drive(lamps, 0.5, { steer: 0.4 });
        expect(drive(lamps, 2, { steer: 0.1 }).blinks).toBeGreaterThanOrEqual(2);
    });
});
