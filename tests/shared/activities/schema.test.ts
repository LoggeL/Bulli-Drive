import { describe, expect, it } from 'vitest';
import { parseActivitiesFile } from '../../../src/shared/activities/schema.js';

// activities.json (docs/sim-v3-design.md, 4): what the parser refuses.

const TRAP = { id: 'trap', kind: 'speedTrap', name: 'Trap', x: 0, z: 0, yaw: 0, width: 10, stars: [60, 90, 120] };
const RUN = {
    id: 'run', kind: 'timeRun', name: 'Run', stars: [60, 50, 40],
    gates: [{ x: 0, z: 0, yaw: 0, width: 10 }, { x: 0, z: 100, yaw: 0, width: 10 }]
};

function file(parts: object): unknown {
    return { format: 'bulli-activities', version: 1, mapId: 'bulli-bay', activities: [], signs: [], collectibles: [], ...parts };
}

function errors(parts: object): string[] {
    const result = parseActivitiesFile(file(parts));
    return result.ok ? [] : result.errors;
}

describe('activities.json', () => {
    it('takes a rising trap and a falling time run', () => {
        expect(errors({ activities: [TRAP, RUN], signs: [{ id: 's', x: 1, z: 2, yaw: 0 }], collectibles: [{ id: 'c', x: 1, z: 2 }] })).toEqual([]);
    });

    it('wants every star harder than the one before, for a time that means shorter', () => {
        expect(errors({ activities: [{ ...TRAP, stars: [60, 60, 120] }] })).toEqual(['activity trap: every star must be harder than the one before']);
        expect(errors({ activities: [{ ...RUN, stars: [40, 50, 60] }] })).toEqual(['activity run: every star must be harder than the one before']);
    });

    it('gives no star for a jump that does not make it over', () => {
        const jump = { id: 'jump', kind: 'stuntJump', name: 'J', x: 0, z: 0, yaw: 0, width: 8, length: 20, clear: 28 };
        expect(errors({ activities: [{ ...jump, stars: [28, 35, 42] }] })).toEqual([]);
        expect(errors({ activities: [{ ...jump, stars: [20, 35, 42] }] })).toEqual(['activity jump: a star for a flight that falls short']);
    });

    it('keeps activities, signs and collectibles in one name space', () => {
        expect(errors({ activities: [TRAP], signs: [{ id: 'trap', x: 1, z: 2, yaw: 0 }] })).toEqual(['activity trap: duplicate id']);
    });

    it('refuses unknown kinds, unknown fields and a path of one point', () => {
        expect(errors({ activities: [{ ...TRAP, kind: 'parking' }] })).not.toEqual([]);
        expect(errors({ activities: [{ ...TRAP, reward: 5 }] })).not.toEqual([]);
        expect(errors({ activities: [{ id: 'z', kind: 'driftZone', name: 'Z', path: [[0, 0]], width: 10, stars: [1, 2, 3] }] })).not.toEqual([]);
    });
});
