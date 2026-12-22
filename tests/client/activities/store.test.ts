import { describe, expect, it } from 'vitest';
import { ACTIVITY_STORAGE_KEY, ActivityStore } from '../../../src/client/activities/store.js';
import { UNLOCKS, xpForLevel, XP_BEST, XP_COLLECTIBLE, XP_PER_STAR, XP_REPEAT, XP_SIGN } from '../../../src/shared/activities/progress.js';
import type { ActivityDef } from '../../../src/shared/activities/schema.js';
import type { ActivityResult } from '../../../src/shared/activities/tracker.js';
import { JUMP, RUN, SET, TRAP } from './fixtures.js';

// The player's progress in the open world (src/client/activities/store.ts,
// docs/sim-v3-design.md, 4): best results, experience, unlocks and what is
// left of it with a blocked or broken storage.

function memory(text?: string) {
    const store = new Map(text === undefined ? [] : [[ACTIVITY_STORAGE_KEY, text]]);
    return { store, getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); } };
}

const result = (activity: ActivityDef, value: number, stars: 0 | 1 | 2 | 3, clean = true): ActivityResult => ({ activity, value, stars, clean });

describe('results', () => {
    it('keep the best, pay each star once and a mere repeat only a little', () => {
        const store = new ActivityStore(memory());
        expect(store.enter('bulli-bay', result(TRAP, 125, 2))).toMatchObject({ xp: 2 * XP_PER_STAR, better: true, before: null, best: { value: 125, stars: 2 } });
        expect(store.enter('bulli-bay', result(TRAP, 100, 1))).toMatchObject({ xp: XP_REPEAT, better: false, best: { value: 125, stars: 2 } });
        expect(store.enter('bulli-bay', result(TRAP, 130, 2))).toMatchObject({ xp: XP_BEST, better: true, before: { value: 125 } });
        expect(store.enter('bulli-bay', result(TRAP, 151, 3)).xp).toBe(XP_PER_STAR);
        // Per map, and for a run the shorter time is the better one
        expect(store.best('alpen-pass', TRAP)).toBeNull();
        store.enter('bulli-bay', result(RUN, 50, 1));
        expect(store.enter('bulli-bay', result(RUN, 58, 1)).better).toBe(false);
        expect(store.enter('bulli-bay', result(RUN, 44, 2)).best).toEqual({ value: 44, stars: 2 });
    });

    it('of a crashed jump are no best and bring nothing', () => {
        const store = new ActivityStore(memory());
        expect(store.enter('bulli-bay', result(JUMP, 35, 0, false))).toMatchObject({ xp: 0, better: false, best: null });
        expect(store.best('bulli-bay', JUMP)).toBeNull();
    });

    it('keep their stars when the thresholds are set anew, and gain some when those got easier', () => {
        const store = new ActivityStore(memory());
        store.enter('bulli-bay', result(TRAP, 125, 2));
        expect(store.best('bulli-bay', { ...TRAP, stars: [130, 160, 200] } as ActivityDef)!.stars).toBe(2);
        expect(store.best('bulli-bay', { ...TRAP, stars: [80, 100, 120] } as ActivityDef)!.stars).toBe(3);
    });
});

describe('signs, hubcaps and the level', () => {
    it('count each once and add up per map', () => {
        const store = new ActivityStore(memory());
        expect(store.take('bulli-bay', 'board-1', 'sign')!.xp).toBe(XP_SIGN);
        expect(store.take('bulli-bay', 'board-1', 'sign')).toBeNull();
        expect(store.take('bulli-bay', 'cap-1', 'collectible')!.xp).toBe(XP_COLLECTIBLE);
        store.enter('bulli-bay', result(TRAP, 125, 2));
        expect(store.summary('bulli-bay', SET)).toEqual({ stars: 2, maxStars: 9, signs: 1, maxSigns: 2, collectibles: 1, maxCollectibles: 1 });
        expect(store.summary('stunt-forge', SET).signs).toBe(0);
    });

    it('open what lies on the way to the new level, the board goes on the roof by itself and comes off again', () => {
        const board = UNLOCKS.find(unlock => unlock.kind === 'surfboard')!;
        const storage = memory(JSON.stringify({ version: 1, xp: xpForLevel(board.level) - 1, maps: {} }));
        const store = new ActivityStore(storage);
        expect(store.surfboard).toBe(false);
        const gain = store.take('bulli-bay', 'cap-1', 'collectible')!;
        expect(gain.levelUp).toBe(board.level);
        expect(gain.unlocks).toEqual([board]);
        expect(store.surfboard).toBe(true);
        store.setSurfboard(false);
        expect(new ActivityStore(storage).surfboard).toBe(false);
    });
});

describe('the storage', () => {
    it('brings everything back on the next visit', () => {
        const storage = memory();
        const store = new ActivityStore(storage);
        store.enter('bulli-bay', result(RUN, 44.25, 2));
        store.take('logge-forge', 'board-2', 'sign');
        const next = new ActivityStore(storage);
        expect(next.best('bulli-bay', RUN)).toEqual({ value: 44.25, stars: 2 });
        expect(next.isTaken('logge-forge', 'board-2')).toBe(true);
        expect(next.xp).toBe(2 * XP_PER_STAR + XP_SIGN);
    });

    it('may be blocked, full or missing: the visit goes on in memory', () => {
        const blocked = { getItem: () => { throw new Error('SecurityError'); }, setItem: () => { throw new Error('QuotaExceededError'); } };
        for (const storage of [blocked, null]) {
            const store = new ActivityStore(storage);
            store.enter('bulli-bay', result(TRAP, 151, 3));
            expect(store.best('bulli-bay', TRAP)).toEqual({ value: 151, stars: 3 });
        }
    });

    it('loses only the entries that are broken', () => {
        for (const text of ['', '{', '[]', '7', '{"version":2,"xp":500}', '{"version":1,"xp":-5,"maps":[]}', '{"version":1,"xp":"many"}']) {
            expect(new ActivityStore(memory(text)).xp).toBe(0);
        }
        const store = new ActivityStore(memory(JSON.stringify({
            version: 1, xp: 500.7, maps: {
                atlantis: { best: { trap: [100, 1] } },
                'bulli-bay': { best: { trap: [100, 9], jump: ['far', 2], run: 12, other: [-1, 1] }, taken: ['board-1', 5, null] },
                'alpen-pass': 'nothing'
            }
        })));
        expect(store.xp).toBe(500);
        // Nine stars there are none of: what the value is worth counts
        expect(store.best('bulli-bay', TRAP)).toEqual({ value: 100, stars: 1 });
        expect(store.best('bulli-bay', JUMP)).toBeNull();
        expect(store.best('bulli-bay', RUN)).toBeNull();
        expect(store.isTaken('bulli-bay', 'board-1')).toBe(true);
    });
});
