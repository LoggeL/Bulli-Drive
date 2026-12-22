import { describe, expect, it } from 'vitest';
import { mapFor } from '../../src/server/maps.js';
import { parseActivitiesFile, type ActivityDef, type MapActivities } from '../../src/shared/activities/schema.js';
import type { MapData } from '../../src/shared/map/mapData.js';
import type { MapId } from '../../src/shared/map/registry.js';
import { formatActivities, proposeStars, reference } from '../../tools/activities/calibrate.js';
import { checkActivities, emptyRoads } from '../../tools/activities/check.js';
import { bestResult } from '../../tools/activities/drive.js';
import { wayToRoad } from '../../tools/activities/ground.js';
import { roadWay } from '../../tools/activities/routes.js';

// The activities of the four maps on their real ground and roads
// (docs/sim-v3-design.md, 4): this test fails when a map changes under
// them. Then move the entry it names in activities.json and run
// scripts/activities-calibrate.ts again.

// How many a map of its size has to offer at least
const MAPS: Record<MapId, { activities: number; signs: number; collectibles: number }> = {
    'bulli-bay': { activities: 45, signs: 20, collectibles: 30 },
    'alpen-pass': { activities: 20, signs: 8, collectibles: 10 },
    'stunt-forge': { activities: 15, signs: 6, collectibles: 10 },
    'logge-forge': { activities: 30, signs: 12, collectibles: 20 }
};

describe.each(Object.keys(MAPS) as MapId[])('activities of %s', mapId => {
    it('all lie on ground a car drives on, with a road leading there', () => {
        expect(checkActivities(mapFor(mapId))).toEqual([]);
    }, 20_000);

    it('are enough for the map, of every kind, with something close to every road', () => {
        const map = mapFor(mapId);
        const { activities, signs, collectibles } = map.activities;
        expect(activities.length).toBeGreaterThanOrEqual(MAPS[mapId].activities);
        expect(signs.length).toBeGreaterThanOrEqual(MAPS[mapId].signs);
        expect(collectibles.length).toBeGreaterThanOrEqual(MAPS[mapId].collectibles);
        expect(new Set(activities.map(activity => activity.kind)).size).toBe(5);
        // 300 m are 15 s at 72 km/h
        expect(emptyRoads(map, 300)).toEqual([]);
    }, 20_000);
});

describe('the check of the activities', () => {
    const bay = () => mapFor('bulli-bay');

    function problems(parts: Partial<MapActivities>): string[] {
        const map: MapData = { ...bay(), activities: { activities: [], signs: [], collectibles: [], ...parts } };
        return checkActivities(map);
    }

    const trap = (x: number, z: number, yaw: number): ActivityDef => ({ id: 't', kind: 'speedTrap', name: 'T', x, z, yaw, width: 15, stars: [1, 2, 3] });

    it('finds a spot in the sea, in a house and cut off from the roads', () => {
        // Off the pier; the lamp on the diner's lot; the lookout's rim is fine
        expect(problems({ collectibles: [{ id: 'c', x: -900, z: 100 }] })[0]).toContain('in the water');
        expect(problems({ signs: [{ id: 's', x: 601, z: 125, yaw: 0 }] })[0]).toContain('inside an obstacle');
        expect(problems({ collectibles: [{ id: 'c', x: 5000, z: 0 }] })[0]).toContain('outside the map');
    });

    it('finds a trap beside its road and one that stands along it', () => {
        // Main Street runs along z = -20
        expect(problems({ activities: [trap(-430, -20, Math.PI / 2)] })).toEqual([]);
        expect(problems({ activities: [trap(-430, -25, Math.PI / 2)] })[0]).toContain('beside its road');
        expect(problems({ activities: [trap(-430, -20, 0)] })[0]).toContain('turned 90 degrees');
    });

    it('finds a trap on a junction', () => {
        // Main Street meets 2nd Avenue at (-390, -20)
        const node = bay().net.nodes.find(n => n.id === 'dt-a2-s3')!;
        expect(problems({ activities: [trap(node.x + 10, node.z, Math.PI / 2)] })[0]).toContain(`on the junction ${node.id}`);
        expect(problems({ activities: [trap(node.x + 14, node.z, Math.PI / 2)] })).toEqual([]);
    });

    it('finds a jump without its ramp and a way that meets a ramp from behind', () => {
        const jump = bay().activities.activities.find(activity => activity.id === 'jump-harbor')!;
        expect(problems({ activities: [{ ...jump, ramp: 'gone' } as ActivityDef] })[0]).toContain('there is no ramp gone');
        const alps = mapFor('alpen-pass');
        // The valley jump stands on the road at (-240, 340) and rises towards +x
        const gate = (x: number, yaw: number) => ({ x, z: 340, yaw, width: 14 });
        const run = (gates: ReturnType<typeof gate>[]): ActivityDef => ({ id: 'r', kind: 'timeRun', name: 'R', gates, stars: [3, 2, 1] });
        const check = (activity: ActivityDef) => checkActivities({ ...alps, activities: { activities: [activity], signs: [], collectibles: [] } });
        expect(check(run([gate(-300, Math.PI / 2), gate(-200, Math.PI / 2)]))).toEqual([]);
        expect(check(run([gate(-200, -Math.PI / 2), gate(-300, -Math.PI / 2)]))[0]).toContain('valley-jump works against the way');
    });

    it('finds a run whose road leads far away from the next gate', () => {
        const county = bay().activities.activities.find(activity => activity.id === 'run-county')! as Extract<ActivityDef, { kind: 'timeRun' }>;
        expect(problems({ activities: [county] })).toEqual([]);
        // Without the gates between: out along the county and back to the harbour
        const gates = [county.gates[0], county.gates[4], county.gates[8]];
        expect(problems({ activities: [{ ...county, gates }] })[0]).toMatch(/leads \d+ m away from gate/);
    });

    it('measures the way over open ground to the road, and the way by road', () => {
        // The middle of Main Street, and the plaza beside it
        expect(wayToRoad(bay(), -430, -20)).toBe(0);
        expect(wayToRoad(bay(), -330, -98)).toBeGreaterThan(0);
        // Round one block of 80 by 110 m: from the middle of one side to the opposite one
        const way = roadWay(bay().net, { x: -430, z: -20 }, { x: -430, z: 90 })!;
        const length = way.slice(1).reduce((sum, p, i) => sum + Math.hypot(p[0] - way[i][0], p[1] - way[i][1]), 0);
        expect(length).toBeCloseTo(190, 0);
    });
});

describe('the calibration of the stars', () => {
    it('goes by a slow and by the best car that got a result', () => {
        expect(reference('speedTrap', [180, null, 160, 200])).toEqual({ slow: 160, best: 200 });
        expect(reference('timeRun', [40, 44, 38])).toEqual({ slow: 44, best: 38 });
        expect(reference('driftZone', [0, null, 900, 2000])).toEqual({ slow: 900, best: 2000 });
        // One of five that cannot do it
        expect(reference('stuntJump', [28, 25, 35, 31, 12])).toEqual({ slow: 25, best: 35 });
        expect(reference('timeRun', [40, 44, 38, 90])).toEqual({ slow: 44, best: 38 });
        expect(reference('stuntJump', [null, 0])).toBeNull();
    });

    it('gives round thresholds, each harder than the one before', () => {
        // 84, 114.8 and 163 km/h, down to the next five
        expect(proposeStars('speedTrap', { slow: 140, best: 163 })).toEqual([80, 110, 160]);
        // 67.5, 54 and 41.2 s, up to the next second
        expect(proposeStars('timeRun', { slow: 45, best: 40 })).toEqual([68, 54, 42]);
        expect(proposeStars('stuntJump', { slow: 1.5, best: 1.5 })).toEqual([1, 2, 3]);
        expect(proposeStars('timeRun', { slow: 2, best: 2 })).toEqual([5, 4, 3]);
        // The first star of a drift zone in tens: 73.8, 225.5 and 484.5 points
        expect(proposeStars('driftZone', { slow: 410, best: 510 })).toEqual([70, 200, 450]);
    });

    it('gives no star for a jump that falls short of the other side', () => {
        // 15 and 24 m would land in the gap of 28 m
        expect(proposeStars('stuntJump', { slow: 30, best: 42 }, 27.5)).toEqual([28, 35, 42]);
    });

    it('writes a file the parser reads back unchanged', () => {
        const file = mapFor('stunt-forge').sources.activities!;
        const read = parseActivitiesFile(JSON.parse(formatActivities(file)));
        expect(read).toEqual({ ok: true, value: file });
    });

    it('drives with the real sim: a trap and a jump have a result', () => {
        const map = mapFor('bulli-bay');
        const find = (id: string) => map.activities.activities.find(activity => activity.id === id)!;
        // Any car gets past 60 km/h on Main Street and flies off a ramp
        expect(bestResult(map, find('trap-main'), 'bulli')).toBeGreaterThan(60);
        expect(bestResult(map, find('jump-knoll'), 'bulli')).toBeGreaterThan(8);
    }, 20_000);
});
