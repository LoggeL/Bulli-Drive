import { CAR_TRAFFIC } from '../../shared/net/codec.js';
import { isBetter } from '../../shared/activities/rules.js';
import {
    ActivityTracker, compileActivities, type ActivityResult, type CompiledActivities
} from '../../shared/activities/tracker.js';
import { heightAt } from '../../shared/map/heightfield.js';
import type { MapData } from '../../shared/map/mapData.js';
import type { ActivityRecord } from '../../shared/protocol.js';
import type { RoomMember } from '../rooms/Room.js';

// The best results of a Free Roam room (docs/sim-v3-design.md, 4). The
// server runs the shared rules on its own car states, so a client cannot
// send in a result. A record is a result with at least one star that beats
// the room's best; it goes out as one event, and new players get the list
// with the room state. Records live as long as the room.

// Compiled once per map for all rooms on it. The server keeps no signs and
// collectibles: they belong to each player's own progress
const compiled = new WeakMap<MapData, CompiledActivities>();

function compiledFor(map: MapData): CompiledActivities {
    let entry = compiled.get(map);
    if (!entry) {
        entry = compileActivities({ activities: map.activities.activities, signs: [], collectibles: [] }, (x, z) => heightAt(map.hf, x, z));
        compiled.set(map, entry);
    }
    return entry;
}

export class RoomRecords {
    private readonly map: CompiledActivities;
    private readonly announce: (playerId: string, record: ActivityRecord) => void;
    private readonly best = new Map<string, ActivityRecord>();
    private readonly trackers = new Map<string, ActivityTracker>();

    constructor(map: MapData, announce: (playerId: string, record: ActivityRecord) => void) {
        this.map = compiledFor(map);
        this.announce = announce;
    }

    list(): ActivityRecord[] {
        return [...this.best.values()];
    }

    /** After a sim tick. Traffic, bots and cars out of the sim never count. */
    step(member: RoomMember, flags: number): void {
        const car = member.car;
        if (!car || !member.alive || member.bot || (flags & CAR_TRAFFIC) !== 0) {
            this.trackers.get(member.id)?.interrupt();
            return;
        }
        let tracker = this.trackers.get(member.id);
        if (!tracker) {
            tracker = new ActivityTracker(this.map, { result: result => this.enter(member, result) });
            this.trackers.set(member.id, tracker);
        }
        tracker.step(car.state, car.events);
    }

    /** The car was put somewhere else, or drives no more. */
    interrupt(member: RoomMember): void {
        this.trackers.get(member.id)?.interrupt();
    }

    leave(member: RoomMember): void {
        this.trackers.delete(member.id);
    }

    private enter(member: RoomMember, { activity, value, stars }: ActivityResult): void {
        if (stars === 0 || !isBetter(activity.kind, value, this.best.get(activity.id)?.value ?? null)) return;
        const record: ActivityRecord = { activity: activity.id, value, stars, name: member.session.name };
        this.best.set(activity.id, record);
        this.announce(member.id, record);
    }
}
