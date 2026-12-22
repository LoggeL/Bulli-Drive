import { describe, expect, it } from 'vitest';
import { compileEntries, type Entry } from '../../../src/client/activities/entries.js';
import { mapFor } from '../../../src/server/maps.js';
import { groundProblem } from '../../../src/shared/activities/ground.js';
import { ActivityTracker, compileActivities, type ActivityResult } from '../../../src/shared/activities/tracker.js';
import { heightAt } from '../../../src/shared/map/heightfield.js';
import type { MapData } from '../../../src/shared/map/mapData.js';
import { MAP_IDS } from '../../../src/shared/map/registry.js';
import { forwardSpeed, pursuitSteer } from '../../../src/shared/race/pursuit.js';
import { createStepEvents, createVehicleState, type CarClassId } from '../../../src/shared/sim/types.js';
import { createSimCar, spawnVehicle } from '../../../src/shared/sim/vehicle.js';
import { VEHICLE_CLASSES } from '../../../src/shared/sim/vehicleClasses.js';
import { stepWorld } from '../../../src/shared/sim/world.js';

// The ways the line under the radar leads into the activities
// (src/client/activities/entries.ts), on the maps as they are.

const name = (map: MapData, { activity, lead }: Entry) => `${map.mapId} ${activity.id} from ${lead[0].map(Math.round).join(',')}`;

/** What starts or counts along the way in and a few metres on. */
function begun(map: MapData, { lead, yaw }: Entry): string[] {
    const ids: string[] = [];
    const tracker = new ActivityTracker(compileActivities(map.activities, (x, z) => heightAt(map.hf, x, z)), {
        result: ({ activity }) => ids.push(activity.id), started: ({ activity }) => ids.push(activity.id)
    });
    const state = createVehicleState(), events = createStepEvents();
    const [ex, ez] = lead[lead.length - 1];
    const way = [...lead, [ex + Math.sin(yaw) * 6, ez + Math.cos(yaw) * 6]];
    for (let i = 1; i < way.length; i++) {
        const [ax, az] = way[i - 1], [bx, bz] = way[i];
        for (let k = 0; k < 10; k++) {
            Object.assign(state, { x: ax + (bx - ax) * k / 10, z: az + (bz - az) * k / 10, yaw: Math.atan2(bx - ax, bz - az) });
            state.vx = Math.sin(state.yaw) * 10;
            state.vz = Math.cos(state.yaw) * 10;
            tracker.step(state, events);
        }
    }
    return ids;
}

/** Full throttle from a slow roll at the far end, straight at the ramp and over it. */
function jumpFrom(map: MapData, { activity, lead, yawIn }: Entry, id: CarClassId): number {
    const results: ActivityResult[] = [];
    const tracker = new ActivityTracker(compileActivities(map.activities, (x, z) => heightAt(map.hf, x, z)), { result: result => results.push(result) });
    const car = createSimCar('car', id), { state, input } = car;
    const [x, z] = lead[0], [ex, ez] = lead[lead.length - 1];
    spawnVehicle(state, map.simWorld, x, z, yawIn);
    state.vx = Math.sin(yawIn) * 5;
    state.vz = Math.cos(yawIn) * 5;
    for (let tick = 0; tick < 60 * 14 && !results.some(result => result.activity.id === activity.id); tick++) {
        // On past the ramp along the same line
        const along = (state.x - ex) * Math.sin(yawIn) + (state.z - ez) * Math.cos(yawIn) + 14;
        input.steer = Math.round(127 * pursuitSteer(state, car.params, forwardSpeed(state), ex + Math.sin(yawIn) * along, ez + Math.cos(yawIn) * along, 14));
        input.throttle = 255;
        stepWorld([car], map.simWorld);
        tracker.step(state, car.events);
    }
    return results.find(result => result.activity.id === activity.id)?.stars ?? 0;
}

describe.each(MAP_IDS)('the ways into the activities of %s', mapId => {
    const map = mapFor(mapId);
    const entries = compileEntries(map);

    it('lead over free ground to the start, in its driving direction', () => {
        expect(new Set(entries.map(({ activity }) => activity.id)).size).toBe(map.activities.activities.length);
        const wrong = entries.filter(entry => !begun(map, entry).includes(entry.activity.id) && entry.activity.kind !== 'stuntJump');
        expect(wrong.map(entry => name(map, entry))).toEqual([]);
        // The ramp itself is no free ground
        const blocked = entries.filter(({ activity, lead }) => lead.some(([x, z]) =>
            (activity.kind !== 'stuntJump' || Math.hypot(x - activity.x, z - activity.z) > activity.length) && groundProblem(map, x, z, 1)));
        expect(blocked.map(entry => name(map, entry))).toEqual([]);
    });

    it('are long enough at a ramp for a first star, in every car and without boost', () => {
        const jumps = entries.filter(({ activity }) => activity.kind === 'stuntJump');
        const short = jumps.flatMap(entry => (Object.keys(VEHICLE_CLASSES) as CarClassId[])
            .filter(id => jumpFrom(map, entry, id) === 0).map(id => `${name(map, entry)} in the ${id}`));
        expect(short).toEqual([]);
    });
});
