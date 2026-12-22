import { describe, expect, it } from 'vitest';
import { starTask } from '../../../src/client/activities/format.js';
import type { ActivityDef } from '../../../src/shared/activities/schema.js';
import { JUMP, RUN, TRAP } from './fixtures.js';

// The words of the line under the radar (src/client/activities/format.ts)

const path: [number, number][] = [[0, 0], [0, 100]];
const ZONE: ActivityDef = { id: 'zone', kind: 'speedZone', name: 'Mile', path, width: 12, stars: [70, 90, 110] };
const DRIFT: ActivityDef = { id: 'slide', kind: 'driftZone', name: 'Bend', path, width: 12, stars: [100, 1300, 2600] };

describe('what the next star takes', () => {
    it('is the task itself for the first one', () => {
        expect([TRAP, ZONE, DRIFT, JUMP, RUN].map(activity => starTask(activity, 0, null))).toEqual([
            'Pass at 90 km/h for ★', 'Average 70 km/h for ★', 'Drift 100 pts for ★', 'Jump 10 m for ★', 'Finish in 1:00 for ★'
        ]);
        // A go that brought none changes nothing
        expect(starTask(TRAP, 0, 60)).toBe('Pass at 90 km/h for ★');
    });

    it('is what is missing from then on, and nothing with all three', () => {
        expect(starTask(TRAP, 1, 112)).toBe('8 km/h faster for ★★');
        expect(starTask(ZONE, 2, 109)).toBe('1 km/h faster for ★★★');
        expect(starTask(DRIFT, 1, 120)).toBe('1,180 pts more for ★★');
        expect(starTask(JUMP, 1, 18.7)).toBe('1.3 m further for ★★');
        expect(starTask(RUN, 2, 41.23)).toBe('11.3 s faster for ★★★');
        expect(starTask(RUN, 3, 29)).toBeNull();
    });
});
