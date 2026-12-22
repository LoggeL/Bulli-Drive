import { describe, expect, it } from 'vitest';
import type { ActivityDef } from '../../../src/shared/activities/schema.js';
import { driver, type Driver } from './helpers.js';

// The rules of the activities on hand-driven car states: 60 ticks are one
// second, 20 m/s are 72 km/h.

const TRAP: ActivityDef = { id: 'trap', kind: 'speedTrap', name: 'Trap', x: 0, z: 10, yaw: 0, width: 10, stars: [60, 72, 100] };
const ZONE: ActivityDef = { id: 'zone', kind: 'speedZone', name: 'Zone', path: [[0, 10], [0, 60], [0, 110]], width: 10, stars: [50, 70, 90] };
const DRIFT: ActivityDef = { id: 'drift', kind: 'driftZone', name: 'Drift', path: [[0, 10], [0, 110]], width: 12, stars: [500, 1000, 1500] };
const JUMP: ActivityDef = { id: 'jump', kind: 'stuntJump', name: 'Jump', x: 0, z: 10, yaw: 0, width: 8, length: 12, stars: [20, 30, 40] };
const RUN: ActivityDef = {
    id: 'run', kind: 'timeRun', name: 'Run', stars: [10, 8, 5],
    gates: [{ x: 0, z: 10, yaw: 0, width: 10 }, { x: 0, z: 60, yaw: 0, width: 10 }, { x: 0, z: 110, yaw: 0, width: 10 }]
};

describe('speed trap', () => {
    it('measures the speed at the line in both directions', () => {
        const d = driver({ activities: [TRAP] });
        d.go(60, 0, 20);
        d.go(60, Math.PI, 25);
        expect(d.results()).toEqual([
            { activity: TRAP, value: 72, stars: 2, clean: true },
            { activity: TRAP, value: 90, stars: 2, clean: true }
        ]);
    });

    it('says nothing to a car passing beside its line', () => {
        const d = driver({ activities: [TRAP] }, 7);
        d.go(60, 0, 20);
        expect(d.log).toEqual([]);
    });
});

describe('speed zone', () => {
    it('averages between its two ends, from either side', () => {
        const d = driver({ activities: [ZONE] });
        // 50 m at 20 m/s (2.5 s) and 50 m at 40 m/s (1.25 s): 100 m in 3.75 s
        d.go(180, 0, 20);
        d.go(90, 0, 40);
        expect(d.log).toEqual([{ started: 'zone' }, { activity: ZONE, value: 96, stars: 3, clean: true }]);
        d.go(300, Math.PI, 25);
        expect(d.results().at(-1)).toEqual({ activity: ZONE, value: 90, stars: 3, clean: true });
    });

    it('ends without a result when the car leaves the road, turns back or stops', () => {
        const left = driver({ activities: [ZONE] });
        left.go(60, 0, 20);
        left.go(60, Math.PI / 2, 20);
        expect(left.log).toEqual([{ started: 'zone' }, { aborted: 'zone', reason: 'left' }]);

        const back = driver({ activities: [ZONE] });
        back.go(60, 0, 20);
        back.go(60, Math.PI, 20);
        expect(back.log).toEqual([{ started: 'zone' }, { aborted: 'zone', reason: 'left' }]);

        // 100 m at 4 m/s plus 5 s of grace
        const parked = driver({ activities: [ZONE] });
        parked.go(60, 0, 20);
        parked.go(30 * 60 + 60, 0, 0);
        expect(parked.log).toEqual([{ started: 'zone' }, { aborted: 'zone', reason: 'timeout' }]);
    });

    it('drops the attempt at a reset and at a jump of the position', () => {
        const reset = driver({ activities: [ZONE] });
        reset.go(60, 0, 20);
        reset.tick((_s, e) => { e.reset = true; });
        expect(reset.log.at(-1)).toEqual({ aborted: 'zone', reason: 'reset' });

        // Set down behind the finish line: no result
        const moved = driver({ activities: [ZONE, TRAP] });
        moved.go(60, 0, 20);
        const before = moved.log.length;
        moved.tick(s => { s.z = 200; });
        expect(moved.log.slice(before)).toEqual([{ aborted: 'zone', reason: 'reset' }]);
    });
});

/** Slides along +z with the nose this far to the left. */
function slide(d: Driver, ticks: number, speed: number, angle: number, wall = 0): void {
    d.go(ticks, 0, speed, (s, e) => {
        s.yaw = angle;
        e.wallImpact = wall;
    });
}

describe('drift zone', () => {
    // 10 points per metre at 35 degrees and more, times 1 + share of six seconds
    const HARD = 40 * Math.PI / 180;

    it('pays metres slid times the length of the chain', () => {
        const d = driver({ activities: [DRIFT] });
        slide(d, 60, 10.05, 0);
        // 100 m at 20 m/s: 300 ticks of drift, factor 1 + 300 / 360
        slide(d, 301, 20, HARD);
        const [result] = d.results();
        expect(result.value).toBeGreaterThanOrEqual(1820);
        expect(result.value).toBeLessThanOrEqual(1840);
        expect(result.stars).toBe(3);
    });

    it('pays nothing for cornering, crawling, spinning or flying', () => {
        for (const [speed, angle, grounded] of [[20, 0.15, true], [5, HARD, true], [20, 2.2, true], [20, HARD, false]] as const) {
            const d = driver({ activities: [DRIFT] });
            d.go(Math.ceil(120 * 60 / speed), 0, speed, s => { s.yaw = angle; s.grounded = grounded; });
            expect(d.results()).toEqual([{ activity: DRIFT, value: 0, stars: 0, clean: true }]);
        }
    });

    it('loses the running chain at a wall, but not what was banked', () => {
        const d = driver({ activities: [DRIFT] });
        slide(d, 60, 10.05, 0);
        // 20 m of drift: 200 · (1 + 60/360) = 233, banked after a second of straight driving
        slide(d, 60, 20, HARD);
        slide(d, 62, 20, 0);
        slide(d, 60, 20, HARD);
        slide(d, 1, 20, HARD, 3);
        expect(d.log.at(-1)).toEqual({ lost: 230 });
        slide(d, 180, 20, 0);
        expect(d.results()[0].value).toBe(230);
    });

    it('keeps the chain when the car just brushes a wall', () => {
        const d = driver({ activities: [DRIFT] });
        slide(d, 60, 10.05, 0);
        slide(d, 60, 20, HARD);
        slide(d, 1, 20, HARD, 1);
        slide(d, 300, 20, 0);
        expect(d.results()[0].value).toBe(230);
    });
});

describe('stunt jump', () => {
    /** Onto the ramp at 20 m/s, `air` ticks in the air, then `rest` ticks on the ground. */
    function jump(d: Driver, air: number, rest = 60, yaw = 0): void {
        d.go(30, yaw, 20);
        d.go(air, yaw, 20, s => { s.grounded = false; });
        d.go(1, yaw, 20, s => { s.grounded = true; });
        d.go(rest, yaw, 20);
    }

    it('measures the flight and waits for the landing to hold', () => {
        const d = driver({ activities: [JUMP] });
        jump(d, 90, 20);
        expect(d.log).toEqual([]);
        d.go(30, 0, 20);
        // 90 ticks in the air and the tick of the landing: 91 · 20 / 60 m
        expect(d.log).toEqual([{ activity: JUMP, value: 30.3, stars: 2, clean: true }]);
    });

    it('gives no stars for a landing in the wall, on the roof or sideways', () => {
        const spoil: Array<(d: Driver) => void> = [
            d => d.tick((_s, e) => { e.wallImpact = 4; }),
            d => d.go(60, 0, 20, s => { s.roll = 2.5; }),
            d => d.go(60, 0, 20, s => { s.yaw = 1.2; })
        ];
        for (const crash of spoil) {
            const d = driver({ activities: [JUMP] });
            jump(d, 90, 5);
            crash(d);
            expect(d.results()).toEqual([{ activity: JUMP, value: 30.3, stars: 0, clean: false }]);
        }
    });

    it('ends the flight where the body comes down, and spoils it by rolling over', () => {
        // Onto the roof after 90 ticks, back on the wheels after 30 more
        const d = driver({ activities: [JUMP] });
        d.go(30, 0, 20);
        d.go(90, 0, 20, s => { s.grounded = false; });
        d.go(30, 0, 20, (s, e) => { s.roll = 3; e.scrape = 20; });
        d.go(60, 0, 20, s => { s.grounded = true; s.roll = 0; });
        expect(d.results()).toEqual([{ activity: JUMP, value: 30.3, stars: 0, clean: false }]);
    });

    it('needs a take-off inside the box, heading its way, and more than a bump', () => {
        const beyond = driver({ activities: [JUMP] }, 0, 10);
        jump(beyond, 90);
        const wrongWay = driver({ activities: [JUMP] }, 0, 20);
        jump(wrongWay, 90, 60, Math.PI);
        const bump = driver({ activities: [JUMP] });
        jump(bump, 10);
        for (const d of [beyond, wrongWay, bump]) expect(d.log).toEqual([]);
    });
});

describe('time run', () => {
    it('times from the first gate to the last to the fraction of a tick', () => {
        const d = driver({ activities: [RUN] }, 0, 0.1);
        // 100 m at 24 m/s: 4.1667 s, shown as 4.17
        d.go(300, 0, 24);
        expect(d.log).toEqual([{ started: 'run' }, { gate: 2 }, { activity: RUN, value: 4.17, stars: 3, clean: true }]);
    });

    it('wants every gate in order', () => {
        const d = driver({ activities: [RUN] });
        d.go(60, 0, 20);
        // Round the second gate, through the third
        d.go(60, Math.PI / 2, 20);
        d.go(300, 0, 20);
        d.go(60, -Math.PI / 2, 20);
        expect(d.results()).toEqual([]);
    });

    it('starts over when the start is passed again', () => {
        const d = driver({ activities: [RUN] });
        d.go(60, 0, 20);
        d.go(60, Math.PI, 20);
        d.go(360, 0, 20);
        expect(d.log.filter(entry => 'started' in entry)).toHaveLength(2);
        expect(d.results()).toEqual([{ activity: RUN, value: 5, stars: 3, clean: true }]);
    });

    it('counts a lap even when the start line lies just before the finish line', () => {
        // Out to z = 60 and back round to the start; the finish is 2 m behind it
        const lap: ActivityDef = {
            id: 'lap', kind: 'timeRun', name: 'Lap', stars: [40, 30, 20],
            gates: [{ x: 0, z: 10, yaw: 0, width: 10 }, { x: 0, z: 60, yaw: 0, width: 10 }, { x: 30, z: 30, yaw: Math.PI, width: 10 }, { x: 0, z: 12, yaw: 0, width: 10 }]
        };
        const d = driver({ activities: [lap] });
        d.go(210, 0, 20);
        d.go(90, Math.PI / 2, 20);
        d.go(210, Math.PI, 20);
        d.go(90, -Math.PI / 2, 20);
        d.go(60, 0, 20);
        expect(d.results().map(result => result.activity.id)).toEqual(['lap']);
        expect(d.log.filter(entry => 'started' in entry)).toHaveLength(1);
    });

    it('is dropped far off the way and after twice the time of the first star', () => {
        const away = driver({ activities: [RUN] });
        away.go(60, 0, 20);
        // 50 m between the gates plus 150 m
        away.go(660, Math.PI / 2, 20);
        expect(away.log.at(-1)).toEqual({ aborted: 'run', reason: 'left' });
        const slow = driver({ activities: [RUN] });
        slow.go(60, 0, 20);
        slow.go(25 * 60, 0, 0.1);
        expect(slow.log.at(-1)).toEqual({ aborted: 'run', reason: 'timeout' });
    });
});

describe('signs and collectibles', () => {
    const MAP = { signs: [{ id: 'sign', x: 1, z: 10, yaw: 0 }], collectibles: [{ id: 'badge', x: -1, z: 20 }] };

    it('are taken once, driving past within reach', () => {
        const d = driver(MAP);
        d.go(120, 0, 20);
        d.go(120, Math.PI, 20);
        expect(d.log).toEqual([{ sign: 'sign' }, { collectible: 'badge' }]);
        const beside = driver(MAP, 5);
        beside.go(120, 0, 20);
        expect(beside.log).toEqual([]);
    });

    it('stay where they are for a car flying over them and once they are taken', () => {
        const over = driver(MAP, 0, 0, () => 2);
        over.go(120, 0, 20, s => { s.y = 6; });
        expect(over.log).toEqual([]);
        const again = driver(MAP);
        again.tracker.markTaken(id => id === 'sign');
        again.go(120, 0, 20);
        expect(again.log).toEqual([{ collectible: 'badge' }]);
    });
});
