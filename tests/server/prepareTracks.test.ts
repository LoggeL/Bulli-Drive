import { expect, it } from 'vitest';
import { loadMap } from '../../src/server/maps.js';
import { RoomManager } from '../../src/server/rooms/lobby.js';
import { prepareTracks, trackRuntime, type RaceRoom } from '../../src/server/rooms/RaceRoom.js';
import { trackIdsForMap } from '../../src/shared/race/tracks/index.js';
import { handleClientMessage } from '../../src/server/dispatch.js';
import { VEHICLE_CLASSES } from '../../src/shared/sim/vehicleClasses.js';
import type { CarClassId } from '../../src/shared/sim/types.js';
import { fakeClock, fakeSession, feed } from './helpers.js';

// The tick of a countdown plans for up to seven bots, and every room of the
// server waits for it: a player alone with bots must find it all done
it('leaves nothing to plan for the race of one player, on any track, level or car', () => {
    // A map of its own: no other test planned on it
    const map = loadMap();
    let planned = 0;
    const courses = trackIdsForMap(map).map(id => trackRuntime(map, id).course);
    // Every plan reads the heights of its course
    for (const course of courses) {
        const { heights } = course;
        Object.defineProperty(course, 'heights', { get: () => { planned++; return heights; } });
    }
    prepareTracks(map);
    expect(planned).toBeGreaterThan(courses.length);
    planned = 0;

    const clock = fakeClock();
    const lobby = new RoomManager(map, { maxPlayersPerRoom: 32, emptyRoomTtlMs: 60_000, now: clock.now });
    const cars = Object.keys(VEHICLE_CLASSES) as CarClassId[];
    let k = 0;
    for (const track of trackIdsForMap(map)) {
        for (const botLevel of ['easy', 'medium', 'hard'] as const) {
            const session = fakeSession(`p${k}`);
            session.carType = cars[k++ % cars.length];
            lobby.join(session, 'race', { fresh: true });
            const room = session.room as RaceRoom;
            const send = (msg: Parameters<typeof handleClientMessage>[2]) => expect(handleClientMessage(lobby, session, msg, clock.now())).toBe('ok');
            send({ type: 'ready' });
            const step = () => { feed(room, session, {}); room.step(clock.now()); };
            step();
            send({ type: 'raceConfig', track, botLevel });
            send({ type: 'raceReady', ready: true });
            for (let i = 0; i < 600 && room.phase !== 'countdown'; i++) step();
            expect(room.racers.filter(r => r.driver).length).toBeGreaterThan(3);
            expect([room.trackId, room.racers.find(r => r.driver)!.driver!.level]).toEqual([track, botLevel]);
            room.dispose();
        }
    }
    expect(planned).toBe(0);
});
