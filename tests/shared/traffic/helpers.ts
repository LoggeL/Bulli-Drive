import { mapFor } from '../../../src/server/maps.js';
import { buildRoadNetwork, type RoadNetwork } from '../../../src/shared/map/roadNetwork.js';
import type { RoadEdge, RoadNetworkFile, RoadNode, RoadProfile } from '../../../src/shared/map/roadSchema.js';
import type { MapId } from '../../../src/shared/map/registry.js';
import { mulberry32, type RandomSource } from '../../../src/shared/math/rng.js';
import { FLAT_TERRAIN } from '../../../src/shared/sim/scenarios.js';
import type { CarClassId, SimCar } from '../../../src/shared/sim/types.js';
import { createSimCar, placeVehicle } from '../../../src/shared/sim/vehicle.js';
import { stepWorld } from '../../../src/shared/sim/world.js';
import { TrafficDriver, type TrafficScene } from '../../../src/shared/traffic/driver.js';
import { JunctionBook } from '../../../src/shared/traffic/junctions.js';
import { buildLaneGraph, type Lane, type LaneGraph } from '../../../src/shared/traffic/laneGraph.js';
import { ignoreBoostPads, placeOnLane } from '../../../src/shared/traffic/placing.js';
import { createSimWorld, type ColliderInput, type SimWorld } from '../../../src/shared/world/colliders.js';
import { edge, network, node, PROFILE } from '../map/fixtures.js';

export const MAPS: readonly MapId[] = ['bulli-bay', 'alpen-pass', 'stunt-forge', 'logge-forge'];

const graphs = new Map<MapId, LaneGraph>();
export function mapGraph(id: MapId): { net: RoadNetwork; world: SimWorld; graph: LaneGraph } {
    const map = mapFor(id);
    let graph = graphs.get(id);
    if (!graph) graphs.set(id, graph = buildLaneGraph(map.net, map.simWorld));
    return { net: map.net, world: map.simWorld, graph };
}

// A flat world of asphalt, large enough for the small networks
export function flatWorld(colliders: ColliderInput[] = []): SimWorld {
    return createSimWorld({ ...FLAT_TERRAIN, size: 4000 }, colliders, []);
}

export interface CrossOptions {
    control?: 'signal' | 'stop' | 'yield' | 'none';
    // Profile of the north-south road (the west-east road is 'road')
    ns?: string;
    profiles?: Record<string, RoadProfile>;
    // Length of the arms (m)
    arm?: number;
}

/** A crossing at the origin with four straight arms w, e (along x), n, s (along z). */
export function crossing(options: CrossOptions = {}): RoadNetworkFile {
    const { control = 'yield', ns = 'road', arm = 150 } = options;
    const extra: Partial<RoadNode> = { junction: { shape: 'auto', control, crosswalks: false } };
    return network(
        [node('c', 0, 0, 'junction', extra), node('w', -arm, 0), node('e', arm, 0), node('n', 0, -arm), node('s', 0, arm)],
        [edge('west', 'w', 'c'), edge('east', 'c', 'e'), edge('north', 'n', 'c', [], { profile: ns }), edge('south', 'c', 's', [], { profile: ns })],
        { profiles: { road: PROFILE, small: { ...PROFILE, width: 7 }, ...options.profiles } }
    );
}

export function graphOf(file: RoadNetworkFile, world: SimWorld | null = null): { net: RoadNetwork; graph: LaneGraph } {
    const net = buildRoadNetwork(file);
    return { net, graph: buildLaneGraph(net, world) };
}

/** The road lane of an edge in one direction (place 0 = innermost). */
export function laneOf(net: RoadNetwork, graph: LaneGraph, id: string, forward = true, place = 0): Lane {
    const lane = graph.lanes.find(l => l.kind === 'road' && net.edges[l.edge].id === id && l.forward === forward && l.place === place);
    if (!lane) throw new Error(`no lane ${id} ${forward ? 'forward' : 'backward'} ${place}`);
    return lane;
}

/** The curve from one lane into another. */
export function curveOf(graph: LaneGraph, from: Lane, to: Lane): Lane {
    const curve = from.next.map(i => graph.lanes[i]).find(l => l.kind === 'junction' && l.next.includes(to.index));
    if (!curve) throw new Error(`no way from lane ${from.index} to ${to.index}`);
    return curve;
}

export function straightRoad(length = 600, extra: Partial<RoadEdge> = {}): RoadNetworkFile {
    return network([node('a', 0, 0), node('b', length, 0)], [edge('main', 'a', 'b', [], extra)]);
}

/** Traffic cars on a lane graph, driven and stepped together with other cars. */
export class TrafficSim {
    readonly traffic: { car: SimCar; driver: TrafficDriver }[] = [];
    readonly others: SimCar[] = [];
    readonly scene: TrafficScene & { cars: SimCar[] };
    readonly honks: { tick: number; car: SimCar }[] = [];

    constructor(readonly graph: LaneGraph, readonly world: SimWorld, readonly random: RandomSource = mulberry32(1)) {
        this.scene = {
            graph, junctions: new JunctionBook(graph), tick: 0, cars: [], random,
            isTraffic: car => this.traffic.some(t => t.car === car)
        };
    }

    /** A traffic car on a lane at a distance from its start; route: the lanes it takes next. */
    add(lane: Lane, at: number, classId: CarClassId = 'bulli', route: Lane[] = [], pace = 1): { car: SimCar; driver: TrafficDriver } {
        const number = this.traffic.length;
        const car = createSimCar(`t${String(number).padStart(2, '0')}`, classId);
        const k = Math.round(at / lane.length * (lane.count - 1));
        const speed = placeOnLane(car, this.graph, this.world, lane.index, k);
        const driver = new TrafficDriver(number, pace);
        const entry = { car, driver };
        this.traffic.push(entry);
        this.scene.cars.push(car);
        driver.start(this.scene, lane.index, k, speed);
        if (route.length > 0) driver.route.splice(1, Infinity, ...route.map(l => l.index));
        return entry;
    }

    /** A car somebody else drives (a player), standing at first. */
    player(x: number, z: number, yaw: number, classId: CarClassId = 'bulli'): SimCar {
        const car = createSimCar(`p${this.others.length}`, classId);
        placeVehicle(car.state, this.world, x, z, yaw);
        this.others.push(car);
        this.scene.cars.push(car);
        return car;
    }

    step(ticks = 1, eachTick?: (tick: number) => void): void {
        for (let i = 0; i < ticks; i++) {
            this.scene.tick++;
            for (const { car, driver } of this.traffic) {
                driver.drive(car, this.scene, car.input);
                ignoreBoostPads(car, this.world);
                if (driver.honk) this.honks.push({ tick: this.scene.tick, car });
            }
            stepWorld(this.scene.cars, this.world);
            eachTick?.(this.scene.tick);
        }
    }

    /** n cars at random places of lanes one can stay on, at least 35 m apart. */
    fill(n: number): void {
        const classes: readonly CarClassId[] = ['bulli', 'beetle', 'pickup', 'sport', 'jeep'];
        const roads = this.graph.lanes.filter(l => l.kind === 'road' && l.through && l.length > 30);
        for (let tries = 0; this.traffic.length < n; tries++) {
            if (tries > 5000) throw new Error('no room for the cars');
            const lane = roads[Math.floor(this.random() * roads.length)];
            const k = Math.floor(this.random() * lane.count);
            if (this.traffic.some(t => Math.hypot(t.car.state.x - lane.x[k], t.car.state.z - lane.z[k]) < 35)) continue;
            this.add(lane, lane.s[k], classes[this.traffic.length % classes.length], [], 0.92 + 0.13 * this.random());
        }
    }
}
