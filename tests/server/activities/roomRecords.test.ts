import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RoomRecords } from '../../../src/server/activities/RoomRecords.js';
import { mapFor } from '../../../src/server/maps.js';
import { RoomManager } from '../../../src/server/rooms/lobby.js';
import type { Session } from '../../../src/server/session.js';
import type { ActivityDef } from '../../../src/shared/activities/schema.js';
import type { MapData } from '../../../src/shared/map/mapData.js';
import type { ActivityRecord, RoomKind } from '../../../src/shared/protocol.js';
import { mulberry32 } from '../../../src/shared/math/rng.js';
import { CAR_TRAFFIC } from '../../../src/shared/net/codec.js';
import { placeVehicle } from '../../../src/shared/sim/vehicle.js';
import { fakeSession, feed, ready, steps, type FakeTransport } from '../helpers.js';

// The best results of a Free Roam room (src/server/activities): the server
// measures them itself, on the cars of the room.

type TestSession = Session & { transport: FakeTransport };

// One trap across Main Street, with its own thresholds: the game's are data
const [x, z, yaw] = [-430, -20, Math.PI / 2];
const [one, two, three] = [30, 50, 70];
const MAP: MapData = {
    ...mapFor('bulli-bay'),
    activities: { activities: [{ id: 'trap', kind: 'speedTrap', name: 'Trap', x, z, yaw, width: 15, stars: [one, two, three] }], signs: [], collectibles: [] }
};

let lobby: RoomManager;

beforeEach(() => {
    vi.spyOn(Math, 'random').mockImplementation(mulberry32(5));
    lobby = new RoomManager(MAP, { maxPlayersPerRoom: 32, emptyRoomTtlMs: 60_000, now: () => 0 });
});

afterEach(() => {
    for (const room of lobby.list()) room.dispose();
    vi.restoreAllMocks();
});

function driver(name: string, kind: RoomKind = 'freeroam'): TestSession {
    const session = fakeSession(name);
    lobby.join(session, kind);
    ready(lobby, session);
    steps(session.room!, 1);
    return session;
}

/** Through the trap at about this speed: starts 6 m before it and rolls. */
function pass(session: Session, kmh: number): void {
    const { state } = session.member!.car!;
    placeVehicle(state, MAP.simWorld, x - Math.sin(yaw) * 6, z - Math.cos(yaw) * 6, yaw);
    steps(session.room!, 1);
    state.vx = Math.sin(yaw) * kmh / 3.6;
    state.vz = Math.cos(yaw) * kmh / 3.6;
    // A car without input brakes: this one keeps sending "nothing pressed"
    for (let i = 0; i < 120; i++) {
        feed(session.room!, session);
        steps(session.room!, 1);
    }
}

describe('room records', () => {
    it('go out to everyone in the room, only when they beat the last one', () => {
        const [kalle, frida] = [driver('Kalle'), driver('Frida')];
        pass(kalle, two + 6);
        pass(frida, one + 6);
        pass(frida, three + 8);
        for (const session of [kalle, frida]) {
            const records = session.transport.events('activityRecord');
            expect(records.map(r => [r.playerId, r.name, r.activity, r.stars])).toEqual([
                [kalle.id, 'Kalle', 'trap', 2],
                [frida.id, 'Frida', 'trap', 3]
            ]);
            // Rolling costs a little speed on the six metres
            expect(records[0].value).toBeGreaterThanOrEqual(two);
            expect(records[0].value).toBeLessThanOrEqual(two + 6);
        }
    });

    it('need a star', () => {
        const kalle = driver('Kalle');
        pass(kalle, one - 8);
        // It did get through
        expect(kalle.member!.car!.state.x).toBeGreaterThan(x + 1);
        expect(kalle.transport.events('activityRecord')).toEqual([]);
    });

    it('are in the room state of a player who joins later', () => {
        const kalle = driver('Kalle');
        expect(kalle.transport.of('roomState').at(-1)!.activityRecords).toBeUndefined();
        pass(kalle, two + 6);
        const [{ value }] = kalle.transport.events('activityRecord');
        const frida = driver('Frida');
        expect(frida.transport.of('roomState').at(-1)!.activityRecords)
            .toEqual([{ activity: 'trap', value, stars: 2, name: 'Kalle' }]);
    });

    it('come from one time run at a time, as on the client', () => {
        const at = (metres: number) => ({ x: x + Math.sin(yaw) * metres, z: z + Math.cos(yaw) * metres, yaw, width: 15 });
        const run = (id: string, from: number, to: number): ActivityDef => ({ id, kind: 'timeRun', name: id, gates: [at(from), at(to)], stars: [30, 20, 10] });
        const map: MapData = { ...MAP, activities: { activities: [run('first', 0, 20), run('second', 8, 26)], signs: [], collectibles: [] } };
        lobby = new RoomManager(map, { maxPlayersPerRoom: 32, emptyRoomTtlMs: 60_000, now: () => 0 });
        const alice = driver('Alice');
        pass(alice, 80);
        expect(alice.member!.car!.state.x).toBeGreaterThan(at(26).x);
        expect(alice.transport.events('activityRecord').map(record => record.activity)).toEqual(['first']);
    });

    it('exist in Free Roam only', () => {
        const kalle = driver('Kalle', 'party');
        pass(kalle, two + 6);
        expect(kalle.transport.events('activityRecord')).toEqual([]);
    });
});

describe('cars that never count', () => {
    /** Drives a member's car through the trap by hand, seen with these flags. */
    function throughTrap(change: (member: NonNullable<Session['member']>) => void, flags: number): ActivityRecord[] {
        const session = driver('Kalle');
        const member = session.member!;
        change(member);
        const announced: ActivityRecord[] = [];
        const records = new RoomRecords(MAP, (_id, record) => announced.push(record));
        const { state } = member.car!;
        placeVehicle(state, MAP.simWorld, x - Math.sin(yaw) * 6, z - Math.cos(yaw) * 6, yaw);
        const speed = (three + 5) / 3.6;
        state.vx = Math.sin(yaw) * speed;
        state.vz = Math.cos(yaw) * speed;
        for (let i = 0; i < 30; i++) {
            records.step(member, flags);
            state.x += state.vx / 60;
            state.z += state.vz / 60;
        }
        return announced;
    }

    it('are traffic, bots and cars out of the game; any other does', () => {
        expect(throughTrap(() => { /* a player's car */ }, 0)).toHaveLength(1);
        expect(throughTrap(() => { /* traffic */ }, CAR_TRAFFIC)).toEqual([]);
        expect(throughTrap(member => { member.alive = false; }, 0)).toEqual([]);
        expect(throughTrap(member => { (member as { bot: unknown }).bot = {}; }, 0)).toEqual([]);
    });
});
