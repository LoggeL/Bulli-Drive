import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CAR_TRAFFIC } from '../../../src/shared/net/codec.js';
import { mulberry32 } from '../../../src/shared/math/rng.js';
import { PAINTS } from '../../../src/shared/paints.js';
import type { VehicleState } from '../../../src/shared/sim/types.js';
import { isCarClassId } from '../../../src/shared/sim/vehicleClasses.js';
import { KEEP_RANGE, ROOM_CAR_LIMIT, TRAFFIC_CARS } from '../../../src/shared/traffic/rules.js';
import { mapFor } from '../../../src/server/maps.js';
import { FreeRoamRoom } from '../../../src/server/rooms/FreeRoamRoom.js';
import { PartyRoom } from '../../../src/server/rooms/PartyRoom.js';
import { RaceRoom } from '../../../src/server/rooms/RaceRoom.js';
import { roomOptions, type RoomMember } from '../../../src/server/rooms/Room.js';
import { fakeSession, feed, steps } from '../helpers.js';

// Traffic in a Free Roam room (docs/sim-v3-design.md, 5)

beforeEach(() => { roomOptions.trafficCars = TRAFFIC_CARS; });
afterEach(() => { roomOptions.trafficCars = 0; });

const map = () => mapFor('bulli-bay');
const newRoom = (seed = 1) => new FreeRoamRoom(1, map(), () => 0, mulberry32(seed));
type TestSession = ReturnType<typeof fakeSession>;

function enter(room: FreeRoamRoom | PartyRoom | RaceRoom): TestSession {
    const session = fakeSession();
    room.join(session);
    room.markReady(session.member!);
    return session;
}

const cars = (room: FreeRoamRoom): readonly RoomMember[] => room.traffic!.cars;
const distance = (a: VehicleState, b: VehicleState) => Math.hypot(a.x - b.x, a.z - b.z);

/** Lets a player glide along, high above everything: moved from outside each tick. */
function glide(room: FreeRoamRoom, session: TestSession, ticks: number, speed: number, eachTick?: () => void): void {
    const s = session.member!.car!.state;
    let { x, z } = s;
    for (let i = 0; i < ticks; i++) {
        feed(room, session);
        const vx = Math.sin(s.yaw) * speed, vz = Math.cos(s.yaw) * speed;
        x += vx / 60;
        z += vz / 60;
        // Level as well: a body in the air would tumble and lose the heading
        Object.assign(s, { x, z, y: 200, vx, vy: 0, vz, pitch: 0, roll: 0, yawRate: 0, pitchRate: 0, rollRate: 0, grounded: false });
        room.step(0);
        eachTick?.();
    }
}

/** n ticks with every player's input there (without one a car turns into an idle ghost). */
function play(room: FreeRoamRoom, players: TestSession[], ticks: number, eachTick?: () => void): void {
    for (let i = 0; i < ticks; i++) {
        for (const p of players) feed(room, p);
        room.step(0);
        eachTick?.();
    }
}

describe('Free Roam traffic: who has it', () => {
    it('drives 12 to 14 cars as soon as somebody plays, and none without players', () => {
        const room = newRoom();
        expect(cars(room)).toHaveLength(0);
        const alice = enter(room);
        steps(room, 30);
        expect(cars(room).length).toBeGreaterThanOrEqual(12);
        expect(cars(room).length).toBeLessThanOrEqual(14);
        expect(cars(room).every(m => m.car && m.alive)).toBe(true);
        // The room still counts its players only
        expect(room.size).toBe(1);
        room.leave(alice.member!, 'disconnect');
        expect(room.members.size).toBe(0);
        expect(cars(room)).toHaveLength(0);
    });

    it('switches off with the option, and never shows in a Party or a race', () => {
        const party = new PartyRoom(1, map(), () => 0), race = new RaceRoom(1, map(), () => 0);
        for (const room of [party, race]) {
            enter(room);
            steps(room, 60);
            expect([...room.members.values()].filter(m => m.bot?.traffic)).toHaveLength(0);
        }
        roomOptions.trafficCars = 0;
        const room = newRoom();
        enter(room);
        steps(room, 60);
        expect(room.traffic).toBeNull();
        expect(room.members.size).toBe(1);
    });

    it('gives way to players: never more than 32 cars, and every player gets in', () => {
        const room = newRoom();
        const players: TestSession[] = [];
        for (let n = 1; n <= 32; n++) {
            players.push(enter(room));
            expect(room.humanCount).toBe(n);
            expect(room.members.size).toBeLessThanOrEqual(ROOM_CAR_LIMIT);
            expect(cars(room).length).toBe(Math.min(TRAFFIC_CARS, 32 - n));
        }
        steps(room, 2);
        expect(players.every(p => p.member!.car)).toBe(true);
        // Places that become free fill up with traffic again
        for (const p of players.slice(0, 5)) room.leave(p.member!, 'disconnect');
        expect(cars(room)).toHaveLength(5);
    });

    it('takes the car farthest from the players when a player needs its place', () => {
        const room = newRoom();
        const first = enter(room);
        steps(room, 30);
        // Room for one car less
        roomOptions.trafficCars = TRAFFIC_CARS;
        const own = first.member!.car!.state;
        const before = cars(room).map(m => ({ m, d: distance(m.car!.state, own) })).sort((a, b) => b.d - a.d);
        while (room.humanCount < ROOM_CAR_LIMIT - TRAFFIC_CARS) room.join(fakeSession());
        expect(cars(room)).toHaveLength(TRAFFIC_CARS);
        room.join(fakeSession());
        expect(cars(room)).not.toContain(before[0].m);
        expect(cars(room)).toHaveLength(TRAFFIC_CARS - 1);
    });
});

describe('Free Roam traffic: what the clients hear', () => {
    it('comes with the room state, marked, with a class and a paint, and without a join message', () => {
        const room = newRoom();
        const alice = enter(room);
        const state = alice.transport.of('roomState')[0];
        const traffic = state.members.filter(m => m.traffic);
        expect(traffic).toHaveLength(TRAFFIC_CARS);
        expect(state.members.find(m => m.id === alice.id)!.traffic).toBeUndefined();
        for (const m of traffic) {
            expect(isCarClassId(m.carType)).toBe(true);
            expect(PAINTS.map(p => p.hex)).toContain(m.color);
            expect(m.ready).toBe(true);
        }
        // Not all the same
        expect(new Set(traffic.map(m => m.carType)).size).toBeGreaterThan(1);
        expect(new Set(traffic.map(m => m.color)).size).toBeGreaterThan(1);
        steps(room, 60);
        expect(alice.transport.of('playerJoined')).toHaveLength(0);
        // Nobody on a scoreboard
        expect(alice.transport.of('scoreboard').flatMap(s => s.scoreboard)).toEqual([]);
        expect(room.scoreboard()).toEqual([]);
    });

    it('carries the traffic flag in the snapshots, on the traffic cars only', () => {
        const room = newRoom();
        const alice = enter(room), bob = enter(room);
        steps(room, 60);
        const flagged = alice.transport.lastSnapshot!.cars.filter(c => c.flags & CAR_TRAFFIC).map(c => c.slot).sort();
        expect(flagged).toEqual(cars(room).map(m => m.slot).sort());
        expect(flagged).not.toContain(bob.member!.slot);
    });

    it('needs at most 30 kB/s per client with a handful of players', () => {
        const room = newRoom();
        const players = Array.from({ length: 6 }, () => enter(room));
        steps(room, 120);
        const before = room.bytesOut;
        steps(room, 20 * 60);
        const perClient = (room.bytesOut - before) / players.length / 20;
        // 6 players and 13 cars: 18 others at 38 bytes and 20 Hz (13.7 kB/s), 4.2 kB/s for the own car
        expect(perClient).toBeGreaterThan(17_000);
        expect(perClient).toBeLessThan(30_000);
    });
});

describe('Free Roam traffic: appearing and going away', () => {
    // Where a car may turn up or vanish: 110 m away and not before the
    // player's nose (75 degrees either side), or 330 m away. An own
    // calculation with angles, not the one of sight.ts.
    function hiddenFrom(viewer: VehicleState, x: number, z: number): boolean {
        const d = Math.hypot(x - viewer.x, z - viewer.z);
        const angle = Math.atan2(x - viewer.x, z - viewer.z) - viewer.yaw;
        const off = Math.abs(Math.atan2(Math.sin(angle), Math.cos(angle))) * 180 / Math.PI;
        // The player moves a tick between the decision and this check
        return d > 329 || (d > 109 && off > 74);
    }

    it('happens out of sight of a player who drives across the map, with the cars staying near', () => {
        const room = newRoom(4);
        const alice = enter(room);
        steps(room, 5);
        const s = alice.member!.car!.state;
        Object.assign(s, { x: -500, z: 20, yaw: Math.PI / 2 });
        let last = new Map<string, { x: number; z: number }>(), moves = 0;
        // The arrival: the cars of the first moments may already stand around
        glide(room, alice, 200, 0);
        const near: number[] = [], behind: number[] = [];
        glide(room, alice, 40 * 60, 22, () => {
            const now = new Map<string, { x: number; z: number }>();
            for (const m of cars(room)) {
                const { x, z } = m.car!.state;
                now.set(m.id, { x, z });
                const before = last.get(m.id);
                // Farther than any car drives in a tick
                if (!before || Math.hypot(x - before.x, z - before.z) < 3) continue;
                moves++;
                expect(hiddenFrom(s, before.x, before.z), `left ${m.id}`).toBe(true);
                expect(hiddenFrom(s, x, z), `appeared ${m.id}`).toBe(true);
            }
            last = now;
            if (room.tick % 60 === 0) {
                near.push(cars(room).filter(m => distance(m.car!.state, s) < KEEP_RANGE).length);
                behind.push(cars(room).filter(m => m.car!.state.x < s.x - 210).length);
            }
        });
        // 880 m of driving: the cars had to come along
        expect(moves).toBeGreaterThan(5);
        const average = (counts: number[]) => counts.reduce((a, b) => a + b, 0) / counts.length;
        expect(average(near)).toBeGreaterThan(TRAFFIC_CARS * 0.7);
        // Where the player comes from they are of no use
        expect(average(behind)).toBeLessThan(1);
    }, 20_000);

    it('stands around a player who has just arrived, but not on top of them', () => {
        for (let seed = 1; seed <= 5; seed++) {
            const room = newRoom(seed);
            const alice = enter(room);
            let nearest = Infinity;
            // The spawn and the first look of the manager
            for (let i = 0; i < 12; i++) {
                const before = new Set(cars(room).filter(m => m.car));
                room.step(0);
                for (const m of cars(room)) {
                    if (m.car && !before.has(m)) nearest = Math.min(nearest, distance(m.car.state, alice.member!.car!.state));
                }
            }
            expect(nearest).toBeGreaterThan(44);
            expect(nearest).toBeLessThan(KEEP_RANGE);
        }
    });

    it('shares the cars between two players far apart', () => {
        const room = newRoom(2);
        const alice = enter(room), bob = enter(room);
        steps(room, 5);
        Object.assign(alice.member!.car!.state, { x: -500, z: 20, yaw: Math.PI / 2 });
        Object.assign(bob.member!.car!.state, { x: 560, z: 60, yaw: 0 });
        play(room, [alice, bob], 60 * 60);
        for (const p of [alice, bob]) {
            const near = cars(room).filter(m => distance(m.car!.state, p.member!.car!.state) < KEEP_RANGE).length;
            expect(near).toBeGreaterThanOrEqual(4);
        }
    }, 20_000);

    it('gives a player who comes later their share at once', () => {
        // The mean of many rooms: a single one has 2 to 6 cars there after two
        // seconds, by the luck of the places tried
        const ROOMS = 24;
        let total = 0;
        for (let seed = 1; seed <= ROOMS; seed++) {
            const room = newRoom(seed);
            const alice = enter(room);
            play(room, [alice], 5);
            Object.assign(alice.member!.car!.state, { x: -500, z: 20, yaw: Math.PI / 2 });
            play(room, [alice], 20 * 60);
            // All of them drive around Alice, more than KEEP_RANGE away from Bob
            const bob = enter(room);
            const around = () => cars(room).filter(m => m.car && distance(m.car.state, bob.member!.car!.state) < KEEP_RANGE).length;
            play(room, [alice, bob], 5);
            Object.assign(bob.member!.car!.state, { x: 560, z: 60, yaw: 0 });
            play(room, [alice, bob], 2 * 60);
            total += around();
        }
        expect(total / ROOMS).toBeGreaterThanOrEqual(3.5);
    }, 20_000);

    it('moves a car that lies on its roof once nobody looks', () => {
        const room = newRoom(3);
        const alice = enter(room);
        steps(room, 20);
        const own = alice.member!.car!.state;
        // The car nearest to the player, right in front of them
        const wreck = [...cars(room)].sort((a, b) => distance(a.car!.state, own) - distance(b.car!.state, own))[0];
        const car = wreck.car!;
        const lie = (ticks: number) => {
            for (let i = 0; i < ticks; i++) {
                feed(room, alice);
                if (wreck.car === car) car.state.roll = Math.PI;
                room.step(0);
            }
        };
        const look = () => { own.yaw = Math.atan2(car.state.x - own.x, car.state.z - own.z); };
        own.x = car.state.x - 60;
        own.z = car.state.z;
        look();
        steps(room, 200);
        own.x = car.state.x - 60;
        look();
        lie(10 * 60);
        // In plain view: it stays where it is
        expect(wreck.car).toBe(car);
        own.x = car.state.x - 140;
        look();
        own.yaw += Math.PI;
        lie(60);
        expect(wreck.car).not.toBe(car);
        expect(room.traffic!.driverOf(wreck)!.lost).toBeNull();
        expect(room.traffic!.given.flipped).toBe(1);
    });

    it('is the same for the same seed', () => {
        const run = (seed: number) => {
            const room = newRoom(seed);
            enter(room);
            steps(room, 600);
            return cars(room).map(m => [m.car!.state.x, m.car!.state.z, m.session.color, m.session.carType]);
        };
        const a = run(7);
        expect(run(7)).toEqual(a);
        expect(run(8)).not.toEqual(a);
    });
});

describe('Free Roam traffic: in the sim', () => {
    it('is pushed by a player like any car, for everybody', () => {
        const room = newRoom(5);
        const alice = enter(room), bob = enter(room);
        play(room, [alice, bob], 130);
        const target = cars(room)[0].car!, own = alice.member!.car!.state;
        // Right behind it, 15 m/s faster
        const { x, z, yaw, vx, vz } = target.state;
        Object.assign(own, { x: x - Math.sin(yaw) * 5, z: z - Math.cos(yaw) * 5, y: target.state.y, yaw, vx: vx + 15 * Math.sin(yaw), vz: vz + 15 * Math.cos(yaw), ghostTicks: 0 });
        bob.member!.car!.state.x = x + 20;
        bob.member!.car!.state.z = z + 20;
        const speed = Math.hypot(vx, vz);
        let fastest = 0;
        play(room, [alice, bob], 30, () => { fastest = Math.max(fastest, Math.hypot(target.state.vx, target.state.vz)); });
        expect(fastest).toBeGreaterThan(speed + 4);
        for (const p of [alice, bob]) {
            const contact = p.transport.events('contact')[0];
            expect([contact.a, contact.b].sort()).toEqual([alice.id, target.id].sort());
        }
    });

    it('honks at a player who stands in its way, only for those near', () => {
        const room = newRoom(6);
        const alice = enter(room), far = enter(room);
        play(room, [alice, far], 130);
        const victim = cars(room).map(m => ({ m, driver: room.traffic!.driverOf(m)! }))
            .find(({ driver }) => {
                const lane = room.traffic!.graph.lanes[driver.route[0]];
                return lane.kind === 'road' && lane.length - driver.station > 60;
            })!;
        const s = victim.m.car!.state;
        const ahead = { x: s.x + Math.sin(s.yaw) * 30, z: s.z + Math.cos(s.yaw) * 30, yaw: s.yaw };
        far.member!.car!.state.x += 2000;
        const stand = () => { Object.assign(alice.member!.car!.state, ahead, { vx: 0, vz: 0, yawRate: 0 }); };
        stand();
        play(room, [alice, far], 12 * 60, stand);
        const honks = alice.transport.events('honk').filter(h => h.id === victim.m.id);
        expect(honks.length).toBeGreaterThan(0);
        expect(far.transport.events('honk')).toHaveLength(0);
    });
});
