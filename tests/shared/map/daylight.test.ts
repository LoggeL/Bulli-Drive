import { describe, expect, it } from 'vitest';
import { clockAtTick, DAY_TICKS, moonAt, roomClock, sunAt } from '../../../src/shared/map/daylight.js';
import { MAP_REGISTRY } from '../../../src/shared/map/registry.js';

// The time of day of a Free Roam room (src/shared/map/daylight.ts)

const MINUTE = 60 * 60; // ticks at 60 Hz

describe('the clock of a Free Roam room', () => {
    it('starts in the early afternoon and is back there after 24 minutes', () => {
        expect(DAY_TICKS).toBe(24 * MINUTE);
        expect(clockAtTick(0)).toBe(14);
        expect(clockAtTick(DAY_TICKS)).toBe(14);
        expect(clockAtTick(DAY_TICKS * 7 + 6 * MINUTE)).toBeCloseTo(16.4, 6);
    });

    it('never jumps or runs backwards, also over midnight and the end of the cycle', () => {
        for (let tick = 0; tick < DAY_TICKS + MINUTE; tick += 60) {
            const step = (clockAtTick(tick + 60) - clockAtTick(tick) + 24) % 24;
            expect(step, `tick ${tick}`).toBeGreaterThan(0);
            // A second of play is at most four minutes of the clock
            expect(step, `tick ${tick}`).toBeLessThan(4 / 60);
        }
    });

    it('keeps the dark short: the sun is 4 degrees under for three to five minutes', () => {
        const { sunPath } = MAP_REGISTRY['bulli-bay'].atmosphere;
        let dark = 0, day = 0;
        for (let tick = 0; tick < DAY_TICKS; tick += 60) {
            const { elevation } = sunAt(sunPath, clockAtTick(tick));
            if (elevation < -4) dark++;
            if (elevation > 0) day++;
        }
        expect(dark / 60).toBeGreaterThan(3);
        expect(dark / 60).toBeLessThan(5);
        expect(day / 60).toBeGreaterThan(17);
    });

    it('runs in Free Roam only; race, party and menu keep the hour of the map', () => {
        expect(roomClock('freeroam', 6 * MINUTE, 9)).toBeCloseTo(16.4, 6);
        // No tick from the server yet: the fixed hour, not a wrong time
        expect(roomClock('freeroam', null, 9)).toBe(9);
        expect(roomClock('race', 6 * MINUTE, 9)).toBe(9);
        expect(roomClock('party', 6 * MINUTE, 9)).toBe(9);
        expect(roomClock(undefined, 6 * MINUTE, 9)).toBe(9);
    });
});

describe('the sun over a map', () => {
    it('is on the horizon at 6 and 18, in the south at noon, on every map', () => {
        for (const [id, { atmosphere: { sunPath } }] of Object.entries(MAP_REGISTRY)) {
            expect(sunAt(sunPath, 6).elevation, id).toBeCloseTo(0, 6);
            expect(sunAt(sunPath, 18).elevation, id).toBeCloseTo(0, 6);
            expect(sunAt(sunPath, 6).azimuth, id).toBeLessThan(180);
            expect(sunAt(sunPath, 18).azimuth, id).toBeGreaterThan(180);
            const noon = sunAt(sunPath, 12);
            expect(noon.azimuth, id).toBeCloseTo(180, 6);
            // 90 degrees minus latitude plus declination
            expect(noon.elevation, id).toBeCloseTo(90 - sunPath.latitude + sunPath.declination, 6);
        }
    });

    it('keeps moving through midnight', () => {
        const path = { latitude: 34, declination: 4 };
        const before = sunAt(path, 23.999), after = sunAt(path, 0);
        expect(after.elevation).toBeCloseTo(before.elevation, 1);
        expect(after.elevation).toBeCloseTo(-(90 - 34 - 4), 6);
    });

    it('races and parties are held in daylight: the sun well up on every map', () => {
        for (const [id, { atmosphere }] of Object.entries(MAP_REGISTRY)) {
            expect(sunAt(atmosphere.sunPath, atmosphere.hour).elevation, id).toBeGreaterThan(10);
        }
    });
});

describe('the moon', () => {
    it('stands high enough through the whole night to light a street', () => {
        for (let clock = 18; clock <= 30; clock += 0.25) {
            const { azimuth, elevation } = moonAt(clock % 24);
            expect(elevation, `${clock}`).toBeGreaterThanOrEqual(28 - 1e-9);
            expect(azimuth, `${clock}`).toBeGreaterThanOrEqual(115);
            expect(azimuth, `${clock}`).toBeLessThanOrEqual(225);
        }
    });
});
