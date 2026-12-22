// A whole race of server bots, measured (docs/sim-v3-design.md, 5.8): the
// real RaceRoom with its grid, start ghost, launches, contact, resets and
// finish, but no sockets and no clock. The one player a room needs is
// driven by a LineDriver as well (any level and pace: a slow one is what
// the bots must get past without ramming it). It answers what a single bot
// on an empty track cannot (tools/map/driveTrack.ts): how close a field
// stays, how often the lead changes and what the cars do to each other.

import { BotSession } from '../../src/server/race/botRoster.js';
import { RaceRoom } from '../../src/server/rooms/RaceRoom.js';
import type { BotController } from '../../src/server/rooms/Room.js';
import type { MapData } from '../../src/shared/map/mapData.js';
import { mulberry32 } from '../../src/shared/math/rng.js';
import { createProjection, lineDelta, pointAt, projectGlobal } from '../../src/shared/race/geometry.js';
import { LineDriver } from '../../src/shared/race/lineDriver.js';
import { DNF_AFTER_FIRST_TICKS, START_GHOST_TICKS } from '../../src/shared/race/rules.js';
import type { BotLevel, RacePhase, RacerStatus, TrackId } from '../../src/shared/race/types.js';
import { stopInput } from '../../src/shared/sim/inputs.js';
import { placeVehicle } from '../../src/shared/sim/vehicle.js';
import type { CarClassId } from '../../src/shared/sim/types.js';

export interface FieldOptions {
    map: MapData;
    track: TrackId;
    seed: number;
    // The bots' level
    level: BotLevel;
    // The seat of the player: its car, its driver's level, and the share of
    // that driver's pedal and speed it uses (1: like the bots)
    player?: {
        car?: CarClassId; level?: BotLevel; pace?: number;
        // Touches nothing for this long after the start (s)
        stand?: number;
        // Stands there the whole race instead: at this share of the line, on
        // the bots' lane and across it
        across?: number;
    };
    // Cars on the grid with the player (the room's own field: 6)
    field?: number;
    maxSeconds?: number;
    // Every hit, for looking into them. by, into: indices of the racers
    // (into -1: a wall); closing: speed into the other or the wall; s: the
    // place on the racing line; lat: beside it (m, + = left)
    onHit?: (hit: Hit) => void;
}

export interface Hit { tick: number; by: number; into: number; closing: number; s: number; lat: number; speed: number }

export interface RacerLog {
    name: string;
    car: string;
    player: boolean;
    status: RacerStatus;
    grid: number;
    place: number;
    // Race time (s), null without a finish
    time: number | null;
    resets: number;
    // Walls hit at 3 m/s or more
    walls: number;
    // Another car hit from behind with at least 2 m/s of closing speed:
    // how often, and the strongest hit (m/s)
    rams: number;
    worstRam: number;
    // Hit from behind by another car with HARD_RAM or more
    rammed: number;
    // Longest time without progress along the course (s)
    stalled: number;
    // The strongest contact with the player's car, from any side (m/s)
    intoPlayer: number;
}

export interface FieldResult {
    racers: RacerLog[];
    // Changes of the leader after the start ghost, and of any two places
    leadChanges: number;
    overtakes: number;
    // Share of the race in which the first two were within a second
    duel: number;
    // When the last bot had driven AWAY m, or was past the car across the
    // road for the first time (s after the start)
    away: number;
}

const WALL_HIT = 3;
const RAM_SPEED = 2;
const HARD_RAM = 4;
// Two hits of the same car within this many ticks are one
const HIT_PAUSE = 30;
// Places are compared this often (ticks), so a side-by-side wobble is one change
const PLACES_EVERY = 30;

// Off the grid and on its way after this much of the line (m)
const AWAY = 50;
// A bot this far ahead of the car across the road (m) is past it
const PAST = 5;

class MeasuredRoom extends RaceRoom {
    setField(cars: number): void {
        this.fieldTarget = cars;
    }

    setLevel(level: BotLevel): void {
        this.botLevel = level;
    }

    // The results come when the player is through; here the bots behind
    // still drive to the finish (or their 30 s after the winner)
    protected enterResults(T: number): void {
        const racing = this.racers.filter(r => r.progress.status === 'racing');
        const winner = Math.min(...this.racers.map(r => r.progress.finishTicks ?? Infinity));
        if (racing.length > 0 && T < this.startTick! + winner + DNF_AFTER_FIRST_TICKS) return;
        super.enterResults(T);
    }
}

export function fieldRace(options: FieldOptions): FieldResult {
    const { map, seed } = options;
    let clock = 0;
    const room = new MeasuredRoom(seed, map, () => clock, { track: options.track, seed: seed * 7919 + 17 });
    room.setField(options.field ?? 6);
    room.setLevel(options.level);
    const session = new BotSession('player', 'Player', 0xffffff, options.player?.car ?? 'bulli');
    const player = room.join(session, { ready: true });
    room.ready.add(session.id);
    const phase = (): RacePhase => room.phase;
    const step = () => {
        clock += 1000 / 60;
        room.step();
    };
    for (let i = 0; i < 1200 && phase() === 'lobby'; i++) step();
    if (phase() !== 'countdown') throw new Error('the race did not start');

    // The player's seat: a driver of its own instead of a client's inputs
    const seat = room.racer(session.id)!;
    const pace = options.player?.pace ?? 1;
    const driver = new LineDriver(room.runtime.course, player.car!.params, options.player?.level ?? options.level, mulberry32(seed * 101 + 7));
    driver.startRace(room.startTick!);
    for (let i = 0; i < driver.profile.length; i++) driver.profile[i] *= pace;
    const across = options.player?.across;
    // Set after the start: for the race's rules the seat stays a player's
    const controller: BotController = {
        drive(_member, car, tick, out) {
            if (seat.progress.status !== 'racing' || across !== undefined) { stopInput(car.state, out); return; }
            if (tick < room.startTick! + 60 * (options.player?.stand ?? 0)) {
                out.steer = out.throttle = out.brake = out.buttons = 0;
                return;
            }
            if (seat.progress.missedGate) driver.requestReset();
            driver.drive(car.state, car.params, tick, room.startTick, room.trafficStates, out);
        }
    };
    (player as { bot: BotController | null }).bot = controller;

    const S = room.startTick!;
    const racers = room.racers;
    const logs = racers.map((r): RacerLog => ({
        name: r.name, car: r.carType, player: !r.bot, status: 'racing', grid: r.grid, place: 0, time: null,
        resets: 0, walls: 0, rams: 0, worstRam: 0, rammed: 0, stalled: 0, intoPlayer: 0
    }));
    const lastWall = racers.map(() => -Infinity), lastRam = racers.map(() => -Infinity);
    const best = racers.map(() => -Infinity), since = racers.map(() => S + START_GHOST_TICKS);
    const speeds = racers.map(() => ({ vx: 0, vz: 0 }));
    let leadChanges = 0, overtakes = 0, close = 0, samples = 0;
    let places: number[] | null = null;
    const line = room.runtime.course.line, on = createProjection();
    const seatCar = player.car!.state;
    if (across !== undefined) {
        const at = pointAt(line, across * line.length, createProjection());
        const lat = room.runtime.course.lane?.best[at.index] ?? 0;
        placeVehicle(seatCar, room.runtime.world, at.x + lat * at.tz, at.z - lat * at.tx, Math.atan2(at.tx, at.tz) + Math.PI / 2);
    }
    const passed = racers.map(() => false);
    const grid = racers.map(r => projectGlobal(line, r.member!.car!.state.x, r.member!.car!.state.z, createProjection(), 0).s);
    let away = 0;
    const hit = (by: number, into: number, closing: number): void => {
        const car = racers[by].member!.car!.state;
        pointAt(line, racers[by].progress.sLine, on);
        options.onHit?.({
            tick: room.tick - S, by, into, closing, s: racers[by].progress.sLine,
            lat: (car.x - on.x) * on.tz - (car.z - on.z) * on.tx, speed: Math.hypot(speeds[by].vx, speeds[by].vz)
        });
    };
    const maxTicks = (options.maxSeconds ?? 900) * 60;
    while (phase() !== 'results' && room.tick < S + maxTicks) {
        racers.forEach((r, i) => {
            const s = r.member?.car?.state;
            if (s) { speeds[i].vx = s.vx; speeds[i].vz = s.vz; }
        });
        step();
        const T = room.tick;
        racers.forEach((r, i) => {
            const car = r.member?.car, log = logs[i];
            if (!car || T < S || r.progress.status !== 'racing') return;
            if (car.events.reset) log.resets++;
            if (car.events.wallImpact >= WALL_HIT) {
                if (T - lastWall[i] > HIT_PAUSE) {
                    log.walls++;
                    hit(i, -1, car.events.wallImpact);
                }
                lastWall[i] = T;
            }
            if (car.events.carImpactId) {
                const j = racers.findIndex(o => o.id === car.events.carImpactId);
                const other = racers[j]?.member?.car;
                if (other) {
                    const dx = other.state.x - car.state.x, dz = other.state.z - car.state.z;
                    const d = Math.hypot(dx, dz) || 1;
                    const ahead = (dx * Math.sin(car.state.yaw) + dz * Math.cos(car.state.yaw)) / d;
                    const closing = ((speeds[i].vx - speeds[j].vx) * dx + (speeds[i].vz - speeds[j].vz) * dz) / d;
                    if (racers[j] === seat) log.intoPlayer = Math.max(log.intoPlayer, closing);
                    if (ahead > 0.7 && closing >= RAM_SPEED) {
                        if (T - lastRam[i] > HIT_PAUSE) {
                            log.rams++;
                            if (closing >= HARD_RAM) logs[j].rammed++;
                            hit(i, j, closing);
                        }
                        lastRam[i] = T;
                        log.worstRam = Math.max(log.worstRam, closing);
                    }
                }
            }
            const from = across === undefined ? grid[i] : seat.progress.sLine;
            const lead = lineDelta(line, from, r.progress.sLine);
            if (r !== seat && !passed[i] && lead > (across === undefined ? AWAY : PAST) && lead < 2 * AWAY) {
                passed[i] = true;
                away = (T - S) / 60;
            }
            const score = r.progress.passed * 100_000 - r.progress.remaining;
            if (T < S + START_GHOST_TICKS) since[i] = T;
            else if (score > best[i] + 0.5) { best[i] = score; since[i] = T; }
            log.stalled = Math.max(log.stalled, (T - since[i]) / 60);
        });
        if (T > S + START_GHOST_TICKS && T % PLACES_EVERY === 0 && phase() === 'racing') {
            const order = room.standings();
            const now = racers.map(r => order.indexOf(r));
            if (places) {
                const before = places;
                if (before.indexOf(0) !== now.indexOf(0)) leadChanges++;
                for (let i = 0; i < now.length; i++) for (let j = i + 1; j < now.length; j++) {
                    if ((before[i] - before[j]) * (now[i] - now[j]) < 0) overtakes++;
                }
            }
            places = now;
            const a = order[0].progress, b = order[1].progress;
            const speed = Math.max(5, Math.hypot(order[1].member?.car?.state.vx ?? 0, order[1].member?.car?.state.vz ?? 0));
            if (a.passed === b.passed && b.remaining - a.remaining < speed) close++;
            samples++;
        }
    }
    const order = room.standings();
    racers.forEach((r, i) => {
        logs[i].status = r.progress.status;
        logs[i].place = order.indexOf(r) + 1;
        logs[i].time = r.progress.finishTicks === null ? null : r.progress.finishTicks / 60;
    });
    room.dispose();
    return { racers: logs, leadChanges, overtakes, duel: samples ? close / samples : 0, away };
}
