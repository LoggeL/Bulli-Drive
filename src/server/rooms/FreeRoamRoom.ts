import type { MapData } from '../../shared/map/mapData.js';
import type { LeaveReason, ServerMessage } from '../../shared/protocol.js';
import { RoomRecords } from '../activities/RoomRecords.js';
import { Room, type RoomMember } from './Room.js';

// Free Roam (docs/phase-1b-design.md, 2.2): the same map, driving, flying off ramps,
// honking and bumping, but no items, no shooting, no HP and no scoreboard.
// Every game message beyond driving is ignored (Room.onGameMessage); after
// a spawn only the sim's contact ghost protects the car. The activities of
// the map have a best result per room (server/activities).
export class FreeRoamRoom extends Room {
    private readonly records: RoomRecords;

    constructor(index: number, map: MapData, now: () => number = Date.now) {
        super('freeroam', index, map, now);
        this.records = new RoomRecords(map, (playerId, record) => this.emit({ type: 'activityRecord', playerId, ...record }));
    }

    protected afterStep(): void {
        for (const member of this.orderedMembers) this.records.step(member, member.car ? this.carFlags(member) : 0);
    }

    protected onSpawned(member: RoomMember): void {
        this.records.interrupt(member);
    }

    protected onPlaced(member: RoomMember): void {
        this.records.interrupt(member);
    }

    protected onLeave(member: RoomMember, _reason: LeaveReason): void {
        this.records.leave(member);
    }

    roomStateFor(member: RoomMember, resume = false): ServerMessage {
        const message = super.roomStateFor(member, resume);
        const activityRecords = this.records.list();
        return message.type === 'roomState' && activityRecords.length ? { ...message, activityRecords } : message;
    }
}
