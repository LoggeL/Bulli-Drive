import { describe, expect, it } from 'vitest';
import { mapFor } from '../../../src/server/maps.js';
import { speedProfile } from '../../../src/shared/race/racingLine.js';
import { matchedPace, plannedPath, plannedProfile } from '../../../src/shared/race/botPlans.js';
import { drivingPath } from '../../../src/shared/race/drivingLine.js';
import { createCourse } from '../../../src/shared/race/progress.js';
import { trackDef } from '../../../src/shared/race/tracks/index.js';
import { createSimCar } from '../../../src/shared/sim/vehicle.js';

const HILL_SPRINT = trackDef(mapFor(), 'hill-sprint');

// A course with room on either side, so that the levels drive other lines.
// Every plan reads its heights: `planned` counts that
function course() {
    const c = createCourse(HILL_SPRINT);
    const n = c.line.points.length;
    c.lane = {
        left: new Float64Array(n).fill(4), right: new Float64Array(n).fill(4),
        best: Float64Array.from({ length: n }, (_, i) => 2 * Math.sin(i / 20))
    };
    let planned = 0;
    Object.defineProperty(c, 'heights', { get: () => { planned++; return null; } });
    return Object.assign(c, { planned: () => planned });
}

const params = (car: 'bulli' | 'sport') => createSimCar('p', car).params;

describe('the plans of the race bots', () => {
    it('are those of the course, the share of the road and the car', () => {
        const c = course();
        for (const use of [0, 0.7, 1]) {
            expect(plannedPath(c, use)).toEqual(drivingPath(c, use));
            for (const car of ['bulli', 'sport'] as const) {
                expect(plannedProfile(c, use, params(car))).toEqual(speedProfile(drivingPath(c, use), params(car), c.surfaces, c.heights));
            }
        }
        expect(plannedProfile(c, 1, params('bulli'))).not.toEqual(plannedProfile(c, 1, params('sport')));
        expect(plannedProfile(c, 1, params('bulli'))).not.toEqual(plannedProfile(c, 0, params('bulli')));
        // A tuned car of the same class plans for itself
        expect(plannedProfile(c, 1, { ...params('bulli'), gripFront: 0.6 })).not.toEqual(plannedProfile(c, 1, params('bulli')));
    });

    it('are worked out once for every bot on the course, whatever order the rivals come in', () => {
        const c = course();
        const match = matchedPace(c, 1, 0.92, params('sport'), ['bulli', 'jeep', 'bulli']);
        const before = c.planned();
        expect(before).toBeGreaterThan(0);
        expect(matchedPace(c, 1, 0.92, params('sport'), ['jeep', 'bulli', 'bulli'])).toBe(match);
        plannedProfile(c, 1, params('sport'));
        expect(c.planned()).toBe(before);
        // Another group, another pace and another course are others
        expect(matchedPace(c, 1, 0.92, params('sport'), ['jeep', 'bulli'])).not.toBe(match);
        expect(matchedPace(c, 1, 0.82, params('sport'), ['jeep', 'bulli', 'bulli'])).not.toBe(match);
        const other = course();
        matchedPace(other, 1, 0.92, params('sport'), ['jeep', 'bulli', 'bulli']);
        expect(other.planned()).toBeGreaterThan(0);
    });

    it('weigh every rival the same', () => {
        const c = course(), sport = params('sport');
        const [alone, mixed, twice] = [['bulli'], ['bulli', 'sport'], ['bulli', 'bulli', 'sport', 'sport']]
            .map(rivals => matchedPace(c, 1, 0.92, sport, rivals as ('bulli' | 'sport')[]));
        expect(alone).toBeLessThan(mixed);
        expect(mixed).toBeLessThan(1);
        expect(twice).toBe(mixed);
    });
});
