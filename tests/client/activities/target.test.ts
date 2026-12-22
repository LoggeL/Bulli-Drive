import { describe, expect, it } from 'vitest';
import { nextTarget } from '../../../src/client/activities/target.js';
import { mapFor } from '../../../src/server/maps.js';
import type { ActivityDef } from '../../../src/shared/activities/schema.js';
import { MAP_IDS } from '../../../src/shared/map/registry.js';

// Where the line under the radar points to (src/client/activities/target.ts).

const trap = (id: string, x: number, z: number): ActivityDef => ({ id, kind: 'speedTrap', name: id, x, z, yaw: 0, width: 10, stars: [1, 2, 3] });

/** From the origin, heading north (+z). */
function target(activities: ActivityDef[], stars: Record<string, number> = {}, tracked: string | null = null): string | null {
    return nextTarget(activities, activity => stars[activity.id] ?? 0, tracked, 0, 0, 0)?.activity.id ?? null;
}

describe('the next thing to do', () => {
    it('is the nearest one with a star left, within reach', () => {
        expect(target([trap('far', 0, 200), trap('near', 0, 100)])).toBe('near');
        expect(target([trap('far', 0, 200), trap('near', 0, 100)], { near: 3 })).toBe('far');
        expect(target([trap('beyond', 0, 330)])).toBeNull();
    });

    it('lies behind the car only when there is nothing ahead for a long way', () => {
        // Behind, 40 m are 3 times 40 and 160 for the turn: 280
        expect(target([trap('behind', 0, -40), trap('ahead', 0, 270)])).toBe('ahead');
        expect(target([trap('behind', 0, -40), trap('ahead', 0, 290)])).toBe('behind');
        expect(target([trap('behind', 0, -300)])).toBe('behind');
        // Straight beside the car is not behind it
        expect(target([trap('beside', 60, -5), trap('ahead', 0, 100)])).toBe('beside');
    });

    it('is the tracked one, wherever it is and whatever it has', () => {
        expect(target([trap('near', 0, 100), trap('tracked', 0, -900)], { tracked: 3 }, 'tracked')).toBe('tracked');
    });

    it('is never behind a new player, at any start of any map', () => {
        for (const mapId of MAP_IDS) {
            const { activities, spawns } = mapFor(mapId);
            for (const { group, x, z, yaw } of spawns.freeRoam) {
                const first = nextTarget(activities.activities, () => 0, null, x, z, yaw);
                expect(first, `${mapId} ${group} (${x}, ${z})`).not.toBeNull();
                expect(Math.abs(first!.turn) * 180 / Math.PI, `${mapId} ${group} (${x}, ${z}): ${first!.activity.name}`).toBeLessThanOrEqual(100);
            }
        }
    });
});
