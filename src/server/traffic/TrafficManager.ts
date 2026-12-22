import { mulberry32, type RandomSource } from '../../shared/math/rng.js';
import type { MapData } from '../../shared/map/mapData.js';
import { randomPaint } from '../../shared/paints.js';
import { SIM_HZ } from '../../shared/sim/constants.js';
import type { CarClassId, SimCar, VehicleInput } from '../../shared/sim/types.js';
import { TrafficDriver, type TrafficScene } from '../../shared/traffic/driver.js';
import { JunctionBook, MAX_DRIVERS } from '../../shared/traffic/junctions.js';
import { buildLaneGraph, type LaneGraph } from '../../shared/traffic/laneGraph.js';
import { ignoreBoostPads, placeOnLane } from '../../shared/traffic/placing.js';
import { KEEP_RANGE, LEFT_BEHIND, ROOM_CAR_LIMIT, SPAWN_RANGE, SPAWN_SPACING } from '../../shared/traffic/rules.js';
import { anySees, inView, sees, type Viewer } from '../../shared/traffic/sight.js';
import { BotSession } from '../race/botRoster.js';
import type { BotController, RoomMember } from '../rooms/Room.js';
import type { SpawnPose } from '../rooms/spawn.js';

// The traffic of one Free Roam room (docs/sim-v3-design.md, 5): how many
// cars, where they show up and when they are moved. The cars are room
// members like the race bots (a BotSession without a socket). They stay
// members while there are players, and a car nobody needs any more is not
// taken away but put somewhere else, out of everybody's sight: the clients
// keep its model.

/** What the manager needs of its room (FreeRoamRoom). */
export interface TrafficRoom {
    readonly map: MapData;
    readonly tick: number;
    readonly humanCount: number;
    readonly orderedMembers: readonly RoomMember[];
    addTraffic(session: BotSession, controller: BotController): RoomMember;
    removeTraffic(member: RoomMember): void;
    /** A fresh car for the member at pose, announced to the clients. */
    placeTraffic(member: RoomMember, pose: SpawnPose): SimCar;
    honkTraffic(member: RoomMember): void;
}

// Which classes one meets how often
const CLASSES: readonly (readonly [CarClassId, number])[] = [
    ['beetle', 0.34], ['bulli', 0.32], ['pickup', 0.14], ['jeep', 0.1], ['sport', 0.1]
];
// Between two looks at the cars, and the most of them moved in one look
const LOOK_EVERY = 10;
const MOVES_PER_LOOK = 2;
// Tries for a place per car and look, the places kept to choose from
const PLACE_TRIES = 60;
const PLACE_CHOICE = 4;
// A place every this many metres of lane
const PLACE_EVERY = 12;
// A player counts as just arrived for this long (sight.ts, fresh)
const FRESH_TICKS = 3 * SIM_HZ;
// A car that cannot go on goes away under a distant eye after this long
const LOST_PATIENCE = 20 * SIM_HZ;
const LOST_NEAR = 70;
// Driving away from a car: faster than this (m/s)
const LEAVING_SPEED = 8;

interface TrafficCar {
    member: RoomMember;
    driver: TrafficDriver;
    // Ticks since the driver gave up
    lostTicks: number;
}

interface PlayerView extends Viewer {
    vx: number;
    vz: number;
    // Traffic cars around this player
    near: number;
}

const graphs = new WeakMap<MapData, LaneGraph>();

/** The lane graph of a map, built once per map. */
export function laneGraphOf(map: MapData): LaneGraph {
    let graph = graphs.get(map);
    if (!graph) graphs.set(map, graph = buildLaneGraph(map.net, map.simWorld));
    return graph;
}

export class TrafficManager {
    readonly graph: LaneGraph;
    private readonly scene: TrafficScene & { cars: SimCar[]; tick: number };
    private readonly traffic: TrafficCar[] = [];
    private readonly byCar = new Set<SimCar>();
    // Every place a car may appear at: lane and point, one after the other
    private readonly places: Int32Array;
    private readonly viewers: PlayerView[] = [];
    private named = 0;
    // For reports: cars put somewhere, and why the drivers gave up
    placed = 0;
    readonly given: Record<string, number> = {};

    constructor(
        private readonly room: TrafficRoom,
        /** Cars wanted (rules.ts TRAFFIC_CARS; 0 = none) */
        private readonly wanted: number,
        private readonly random: RandomSource = mulberry32(1)
    ) {
        this.graph = laneGraphOf(room.map);
        this.places = spawnPlaces(this.graph);
        this.scene = {
            graph: this.graph,
            junctions: new JunctionBook(this.graph),
            tick: 0,
            cars: [],
            isTraffic: car => this.byCar.has(car),
            random
        };
    }

    get cars(): readonly RoomMember[] {
        return this.traffic.map(t => t.member);
    }

    /** The driver of a traffic member (tests, reports). */
    driverOf(member: RoomMember): TrafficDriver | null {
        return this.traffic.find(t => t.member === member)?.driver ?? null;
    }

    /** How many traffic cars the room may hold now: the players come first. */
    get target(): number {
        const humans = this.room.humanCount;
        if (humans === 0 || this.places.length === 0) return 0;
        return Math.max(0, Math.min(this.wanted, MAX_DRIVERS, ROOM_CAR_LIMIT - humans));
    }

    /** A player joined or left: as many traffic members as there is room for. */
    fit(): void {
        const target = this.target;
        while (this.traffic.length > target) this.remove(this.leastSeen());
        while (this.traffic.length < target) this.add();
    }

    // ---- The tick ----

    /** Before the inputs of a tick: what the drivers see. */
    beginTick(tick: number): void {
        const { cars } = this.scene;
        this.scene.tick = tick;
        cars.length = 0;
        for (const m of this.room.orderedMembers) if (m.car && m.alive) cars.push(m.car);
    }

    /** After the sim's tick: cars appear, and move when nobody looks. */
    afterStep(tick: number): void {
        if (this.traffic.length === 0) return;
        for (const t of this.traffic) t.lostTicks = t.driver.lost ? t.lostTicks + 1 : 0;
        if (tick % LOOK_EVERY !== 0) return;
        this.look(tick);
        if (this.viewers.length === 0) return;
        // Where a player has just appeared, all of them at once
        let moves = this.viewers.some(v => v.fresh) ? MAX_DRIVERS : MOVES_PER_LOOK;
        for (const t of this.traffic) {
            if (moves === 0) return;
            if (t.member.car && !this.isSpare(t)) continue;
            const place = this.findPlace();
            if (place < 0) continue;
            this.put(t, this.places[place], this.places[place + 1]);
            this.look(tick);
            moves--;
        }
    }

    private drive(t: TrafficCar, car: SimCar, out: VehicleInput): void {
        t.driver.drive(car, this.scene, out);
        ignoreBoostPads(car, this.room.map.simWorld);
        if (t.driver.honk) this.room.honkTraffic(t.member);
    }

    private look(tick: number): void {
        this.viewers.length = 0;
        for (const m of this.room.orderedMembers) {
            // Idle: the tab is in the background or the connection is gone
            if (m.bot || !m.car || !m.alive || m.idle) continue;
            const { x, z, yaw, vx, vz } = m.car.state;
            let near = 0;
            for (const t of this.traffic) {
                const s = t.member.car?.state;
                if (s && Math.hypot(s.x - x, s.z - z) < KEEP_RANGE) near++;
            }
            this.viewers.push({ x, z, yaw, vx, vz, near, fresh: tick - m.spawnTick < FRESH_TICKS });
        }
    }

    // A car that is not needed where it is, and that nobody sees there
    private isSpare(t: TrafficCar): boolean {
        const { x, z } = t.member.car!.state;
        const lost = t.driver.lost !== null;
        if (lost && t.lostTicks > LOST_PATIENCE && this.nearest(x, z) > LOST_NEAR) return true;
        if (this.viewers.some(v => !v.fresh && sees(v, x, z))) return false;
        if (lost) return true;
        // A player far from the others gets a share of the cars
        const fair = this.traffic.length / this.viewers.length;
        const short = this.viewers.some(v => v.near < fair - 1);
        return this.viewers.every(v => Math.hypot(x - v.x, z - v.z) > KEEP_RANGE
            || leftBehind(v, x, z, LEFT_BEHIND) || (short && v.near > fair + 1));
    }

    private nearest(x: number, z: number): number {
        let best = Infinity;
        for (const v of this.viewers) best = Math.min(best, Math.hypot(x - v.x, z - v.z));
        return best;
    }

    // ---- Places ----

    // A place near the player with the fewest traffic cars around, out of
    // everybody's sight and clear of other cars; the index into places, -1: none
    private findPlace(): number {
        const viewer = this.loneliest();
        let best = -1, bestCost = Infinity, found = 0;
        for (let i = 0; i < PLACE_TRIES && found < PLACE_CHOICE; i++) {
            const at = 2 * Math.floor(this.random() * this.places.length / 2);
            const lane = this.graph.lanes[this.places[at]], k = this.places[at + 1];
            const x = lane.x[k], z = lane.z[k];
            const d = Math.hypot(x - viewer.x, z - viewer.z);
            if (d > SPAWN_RANGE || leftBehind(viewer, x, z, 0) || anySees(this.viewers, x, z) || !this.isClear(x, z)) continue;
            found++;
            // Rather near, on the player's side ahead, and coming their way
            const toward = ((viewer.x - x) * lane.tx[k] + (viewer.z - z) * lane.tz[k]) / Math.max(1, d);
            const cost = d - 90 * toward - (inView(viewer, x, z) ? 120 : 0);
            if (cost < bestCost) {
                bestCost = cost;
                best = at;
            }
        }
        return best;
    }

    private loneliest(): PlayerView {
        return this.viewers.reduce((best, v) => (v.near < best.near ? v : best));
    }

    private isClear(x: number, z: number): boolean {
        for (const m of this.room.orderedMembers) {
            if (!m.car || !m.alive) continue;
            const { x: cx, z: cz, vx, vz } = m.car.state;
            const spacing = SPAWN_SPACING + Math.hypot(vx, vz) * 1.5;
            if ((cx - x) ** 2 + (cz - z) ** 2 < spacing * spacing) return false;
        }
        return true;
    }

    private put(t: TrafficCar, lane: number, k: number): void {
        const l = this.graph.lanes[lane];
        if (t.driver.lost) this.given[t.driver.lost] = (this.given[t.driver.lost] ?? 0) + 1;
        if (t.member.car) this.byCar.delete(t.member.car);
        const car = this.room.placeTraffic(t.member, { x: l.x[k], z: l.z[k], yaw: Math.atan2(l.tx[k], l.tz[k]) });
        this.byCar.add(car);
        const speed = placeOnLane(car, this.graph, this.room.map.simWorld, lane, k);
        t.driver.start(this.scene, lane, k, speed);
        t.lostTicks = 0;
        this.placed++;
    }

    // ---- Members ----

    private add(): void {
        const taken = new Set(this.traffic.map(t => t.driver.number));
        let number = 0;
        while (taken.has(number)) number++;
        const driver = new TrafficDriver(number, 0.92 + 0.13 * this.random());
        const session = new BotSession(`traffic-${number}-${++this.named}`, 'Traffic', randomPaint(this.random).hex, drawClass(this.random));
        const t: TrafficCar = { member: null as unknown as RoomMember, driver, lostTicks: 0 };
        t.member = this.room.addTraffic(session, {
            traffic: true,
            drive: (_member, car, _tick, out) => this.drive(t, car, out)
        });
        this.traffic.push(t);
    }

    private remove(t: TrafficCar): void {
        this.traffic.splice(this.traffic.indexOf(t), 1);
        t.driver.stop(this.scene);
        if (t.member.car) this.byCar.delete(t.member.car);
        this.room.removeTraffic(t.member);
    }

    // The car to go when a player needs the place: one without a car, else
    // the farthest from all players
    private leastSeen(): TrafficCar {
        this.look(this.scene.tick);
        let best = this.traffic[0], farthest = -1;
        for (const t of this.traffic) {
            const car = t.member.car;
            const d = car ? this.nearest(car.state.x, car.state.z) : Infinity;
            if (d > farthest) {
                farthest = d;
                best = t;
            }
        }
        return best;
    }
}

/** The player drives away from a place at least this far off. */
function leftBehind(v: PlayerView, x: number, z: number, distance: number): boolean {
    const dx = x - v.x, dz = z - v.z;
    return Math.hypot(v.vx, v.vz) > LEAVING_SPEED && v.vx * dx + v.vz * dz < 0 && Math.hypot(dx, dz) > distance;
}

function drawClass(random: RandomSource): CarClassId {
    let pick = random();
    for (const [id, share] of CLASSES) {
        pick -= share;
        if (pick < 0) return id;
    }
    return CLASSES[0][0];
}

/** Lane and point of every place a car may appear at. */
function spawnPlaces(graph: LaneGraph): Int32Array {
    const out: number[] = [];
    for (const lane of graph.lanes) {
        if (lane.kind !== 'road' || !lane.through) continue;
        const step = Math.max(1, Math.round(PLACE_EVERY / (lane.length / (lane.count - 1))));
        for (let k = 2; k < lane.count - 2; k += step) out.push(lane.index, k);
    }
    return Int32Array.from(out);
}
