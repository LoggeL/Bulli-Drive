import type { MapData } from '../../shared/map/mapData.js';
import { mulberry32, type RandomSource } from '../../shared/math/rng.js';
import type { SimCar } from '../../shared/sim/types.js';
import type { BotSession } from '../race/botRoster.js';
import { TrafficManager, type TrafficRoom } from '../traffic/TrafficManager.js';
import { Room, roomOptions, type BotController, type RoomMember } from './Room.js';
import type { SpawnPose } from './spawn.js';

// Free Roam (docs/phase-1b-design.md, 2.2): the same map, driving, flying off ramps,
// honking and bumping, but no items, no shooting, no HP and no scoreboard.
// Every game message beyond driving is ignored (Room.onGameMessage); after
// a spawn only the sim's contact ghost protects the car. Other cars drive
// on the roads (docs/sim-v3-design.md, 5): roomOptions.trafficCars.
export class FreeRoamRoom extends Room implements TrafficRoom {
    readonly traffic: TrafficManager | null;
    // The player whose join is under way (has no room state yet)
    private joining: RoomMember | null = null;

    constructor(index: number, map: MapData, now: () => number = Date.now, random?: RandomSource) {
        super('freeroam', index, map, now);
        this.traffic = roomOptions.trafficCars > 0
            ? new TrafficManager(this, roomOptions.trafficCars, random ?? mulberry32((index * 7919 + now()) >>> 0))
            : null;
    }

    // The traffic is there before the player's room state goes out, so it
    // comes with it and nobody hears of cars joining
    protected override onJoin(member: RoomMember): void {
        if (member.bot) return;
        this.joining = member;
        this.traffic?.fit();
        this.joining = null;
    }

    protected override onLeave(member: RoomMember): void {
        if (!member.bot) this.traffic?.fit();
    }

    protected override beginTick(tick: number): void {
        this.traffic?.beginTick(tick);
    }

    protected override afterStep(tick: number): void {
        this.traffic?.afterStep(tick);
    }

    // ---- For the traffic manager ----

    addTraffic(session: BotSession, controller: BotController): RoomMember {
        const member = this.join(session, { bot: controller });
        member.ready = true;
        this.broadcast({ type: 'playerJoined', member: this.memberInfo(member) }, this.joining?.id);
        return member;
    }

    removeTraffic(member: RoomMember): void {
        this.leave(member, 'closed');
    }

    placeTraffic(member: RoomMember, pose: SpawnPose): SimCar {
        this.spawnCar(member, pose, this.tick);
        return member.car!;
    }

    honkTraffic(member: RoomMember): void {
        const { x, z } = member.car!.state;
        this.emit({ type: 'honk', id: member.id }, { near: { x, z } });
    }
}
