import { describe, expect, it } from 'vitest';
import {
    comboXp, levelForXp, levelProgress, MAX_LEVEL, nextUnlock, paintUnlocked, resultXp, surfboardUnlocked, UNLOCKS
} from '../../../src/shared/activities/progress.js';
import { isBetter, roundResult, starsFor } from '../../../src/shared/activities/rules.js';
import { PAINT_IDS, UNLOCK_PAINT_IDS } from '../../../src/shared/paints.js';

describe('driver level', () => {
    it('steps at 150, 400, 750 and 1200 points and ends at the last level', () => {
        expect([0, 149, 150, 399, 400, 750, 1199, 1200].map(levelForXp)).toEqual([1, 1, 2, 2, 3, 4, 4, 5]);
        expect(levelForXp(1e9)).toBe(MAX_LEVEL);
        expect(levelProgress(275)).toBe(0.5);
        expect(levelProgress(1e9)).toBe(1);
    });

    it('gives most for new stars, little for a better best and a trifle for a repeat', () => {
        expect(resultXp(0, 2, true)).toBe(200);
        expect(resultXp(2, 3, true)).toBe(100);
        expect(resultXp(2, 2, true)).toBe(25);
        expect(resultXp(2, 1, false)).toBe(10);
        expect(resultXp(0, 0, true)).toBe(0);
        expect(comboXp(430)).toBe(21);
        expect(comboXp(1e6)).toBe(150);
    });

    it('locks no paint that was free before, and opens every new one at some level', () => {
        for (const paint of PAINT_IDS) expect(paintUnlocked(paint, 1), paint).toBe(true);
        for (const paint of UNLOCK_PAINT_IDS) {
            expect(paintUnlocked(paint, 1), paint).toBe(false);
            expect(paintUnlocked(paint, MAX_LEVEL), paint).toBe(true);
        }
        expect([2, 3].map(surfboardUnlocked)).toEqual([false, true]);
        expect(UNLOCKS.every(unlock => unlock.level > 1 && unlock.level <= MAX_LEVEL)).toBe(true);
    });

    it('counts the new stars to the next thing it opens', () => {
        expect(nextUnlock(0)).toMatchObject({ unlock: { paint: 'velvet' }, stars: 2 });
        expect(nextUnlock(50)).toMatchObject({ stars: 1 });
        expect(nextUnlock(150)).toMatchObject({ unlock: { kind: 'surfboard' }, stars: 3 });
        // Level 5 opens nothing: on to level 6
        expect(nextUnlock(750)).toMatchObject({ unlock: { level: 6 }, stars: 10 });
        expect(nextUnlock(1e6)).toBeNull();
    });
});

describe('results', () => {
    it('count a threshold met exactly, a time the other way round', () => {
        expect([59, 60, 89, 120].map(v => starsFor('speedTrap', v, [60, 90, 120]))).toEqual([0, 1, 1, 3]);
        expect([61, 60, 45, 40].map(v => starsFor('timeRun', v, [60, 50, 40]))).toEqual([0, 1, 2, 3]);
    });

    it('are rounded against the driver as they are shown', () => {
        expect(roundResult('speedTrap', 71.99)).toBe(71);
        expect(roundResult('driftZone', 1239)).toBe(1230);
        expect(roundResult('stuntJump', 30.39)).toBe(30.3);
        expect(roundResult('timeRun', 41.231)).toBe(41.24);
        // 0.1 · 303 and 72.0 from floating point stay what they are
        expect(roundResult('stuntJump', 30.299999999)).toBe(30.3);
        expect(roundResult('timeRun', 41.23)).toBe(41.23);
    });

    it('beat a best only when they are better', () => {
        expect(isBetter('timeRun', 40, 41)).toBe(true);
        expect(isBetter('timeRun', 41, 41)).toBe(false);
        expect(isBetter('stuntJump', 41, 40)).toBe(true);
        expect(isBetter('stuntJump', 5, null)).toBe(true);
    });
});
