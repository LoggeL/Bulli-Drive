import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SURFACE } from '../../../src/shared/map/types.js';
import { createSimCar } from '../../../src/shared/sim/vehicle.js';
import { createVehicleParams, frontReach } from '../../../src/shared/sim/vehicleClasses.js';
import { JunctionBook } from '../../../src/shared/traffic/junctions.js';
import { carGap, nearMiss, NearMissWatch, relativeSpeed } from '../../../src/shared/traffic/nearMiss.js';
import { ignoreBoostPads, placeOnLane } from '../../../src/shared/traffic/placing.js';
import { lateralLimit, roadRank, roadSpeed, steerLimit, stopSpeed, travelTime } from '../../../src/shared/traffic/rules.js';
import { inView, sees, type Viewer } from '../../../src/shared/traffic/sight.js';
import { SIGNAL_CYCLE, SIGNAL_GREEN, SIGNAL_YELLOW, signalPhase, signalSeconds } from '../../../src/shared/traffic/signals.js';
import { stepWorld } from '../../../src/shared/sim/world.js';
import { createSimWorld } from '../../../src/shared/world/colliders.js';
import { FLAT_TERRAIN } from '../../../src/shared/sim/scenarios.js';
import { edge, network, node, PROFILE } from '../map/fixtures.js';
import { crossing, curveOf, flatWorld, graphOf, laneOf, TrafficSim } from './helpers.js';

const G = 9.81;
const kmh = (p: Parameters<typeof roadSpeed>[0]) => Math.round(roadSpeed(p) * 3.6);

describe('speeds', () => {
    it('drives 40-55 km/h in town and 70-90 on the open road', () => {
        const town = { ...PROFILE, sidewalk: { left: 2, right: 2 } };
        for (const width of [7, 10, 12, 14]) {
            expect(kmh({ ...town, width })).toBeGreaterThanOrEqual(40);
            expect(kmh({ ...town, width })).toBeLessThanOrEqual(55);
        }
        for (const width of [10, 11, 12]) {
            expect(kmh({ ...PROFILE, width })).toBeGreaterThanOrEqual(70);
            expect(kmh({ ...PROFILE, width })).toBeLessThanOrEqual(90);
        }
    });

    it('goes slower off the asphalt', () => {
        for (const surface of ['gravel', 'dirt', 'sand', 'ice', 'snow', 'wood'] as const) {
            expect(kmh({ ...PROFILE, surface })).toBeLessThan(50);
        }
    });

    it('ranks a paved road over any track, and the wider road first', () => {
        expect(roadRank({ ...PROFILE, width: 7 })).toBeGreaterThan(roadRank({ ...PROFILE, width: 14, surface: 'dirt' }));
        expect(roadRank({ ...PROFILE, width: 12 })).toBeGreaterThan(roadRank(PROFILE));
    });

    it('plans at most 0.35 g in bends, less on loose ground', () => {
        expect(lateralLimit(SURFACE.asphalt)).toBeCloseTo(0.35 * G, 2);
        expect(lateralLimit(SURFACE.dirt)).toBeLessThan(0.3 * G);
        expect(lateralLimit(SURFACE.ice)).toBeLessThan(lateralLimit(SURFACE.dirt));
    });

    it('keeps the wheel angle a bend needs within the lock at that speed', () => {
        const p = createVehicleParams('pickup');
        // The sim's lock at speed v is steerLock / (1 + v / steerFalloff)
        const radius = 8, v = steerLimit(p, 1 / radius);
        const needed = Math.atan(p.wheelbase / radius), lock = p.steerLock / (1 + v / p.steerFalloff);
        expect(lock).toBeGreaterThan(needed);
        expect(lock).toBeLessThan(needed * 1.15);
        expect(steerLimit(p, 0)).toBe(Infinity);
        // A shorter car turns faster
        expect(steerLimit(createVehicleParams('beetle'), 1 / radius)).toBeGreaterThan(v);
    });

    it('knows how long the way through a bend takes', () => {
        // 1.8 m/s² from standstill: 10 m/s after 5.56 s and 27.8 m
        expect(travelTime(20, 7.78, 0, 20)).toBeCloseTo(5.556, 2);
        // ... then 22.2 m more at 10 m/s
        expect(travelTime(20, 30, 0, 10)).toBeCloseTo(5.556 + 2.222, 2);
        // From 12 m/s down to 6 at 2.4 m/s²: 2.5 s and 22.5 m, before it 7.5 m, then 12 m of bend
        expect(travelTime(30, 12, 12, 6)).toBeCloseTo(7.5 / 12 + 2.5 + 2, 9);
    });

    it('stops within the distance at 2.4 m/s²', () => {
        expect(stopSpeed(30.3)).toBeCloseTo(12, 6);
        expect(stopSpeed(0.2)).toBe(0);
        expect(stopSpeed(-5)).toBe(0);
    });
});

describe('traffic lights', () => {
    it('runs green, yellow, red, the other axis half a cycle later', () => {
        expect([0, 15.9, 16.1, 19.4, 19.6, 39.9, 40.1].map(t => signalPhase(t, 0)))
            .toEqual(['green', 'green', 'yellow', 'yellow', 'red', 'red', 'green']);
        for (let t = 0; t < 80; t += 0.7) expect(signalPhase(t, 1)).toBe(signalPhase(t + 20, 0));
    });

    it('never gives both axes the way', () => {
        for (let t = 0; t < 40; t += 0.05) {
            expect(signalPhase(t, 0) !== 'red' && signalPhase(t, 1) !== 'red').toBe(false);
        }
    });

    it('follows the lamps the client draws', () => {
        // The lamps are lit in a shader (client/world/materials.ts)
        const shader = readFileSync(new URL('../../../src/client/world/materials.ts', import.meta.url), 'utf8');
        const cycle = /mod\( uTime \+ axis \* ([\d.]+), ([\d.]+) \)/.exec(shader)!;
        const lit = /phase < ([\d.]+) \? 2\.0 : \( phase < ([\d.]+) \? 1\.0 : 0\.0 \)/.exec(shader)!;
        expect(cycle.slice(1).map(Number)).toEqual([SIGNAL_CYCLE / 2, SIGNAL_CYCLE]);
        expect(lit.slice(1).map(Number)).toEqual([SIGNAL_GREEN, SIGNAL_GREEN + SIGNAL_YELLOW]);
    });
});

describe('JunctionBook', () => {
    const setup = () => {
        const { net, graph } = graphOf(crossing());
        const eastward = curveOf(graph, laneOf(net, graph, 'west'), laneOf(net, graph, 'east'));
        const westward = curveOf(graph, laneOf(net, graph, 'east', false), laneOf(net, graph, 'west', false));
        const southward = curveOf(graph, laneOf(net, graph, 'north'), laneOf(net, graph, 'south'));
        return { book: new JunctionBook(graph), eastward: eastward.index, westward: westward.index, southward: southward.index };
    };

    it('gives a way only while no crossing one is taken', () => {
        const { book, eastward, westward, southward } = setup();
        expect(book.reserve(eastward, 0)).toBe(true);
        expect(book.reserve(southward, 1)).toBe(false);
        // The other direction, and another car on the same way, may go
        expect(book.reserve(westward, 2)).toBe(true);
        expect(book.reserve(eastward, 3)).toBe(true);
        book.release(eastward, 0);
        expect(book.reserve(southward, 1)).toBe(false);
        book.release(eastward, 3);
        book.release(westward, 2);
        expect(book.reserve(southward, 1)).toBe(true);
        expect(book.holds(southward, 1)).toBe(true);
        expect(book.holds(southward, 0)).toBe(false);
    });

    it('takes back everything of a driver who leaves', () => {
        const { book, eastward, westward } = setup();
        book.reserve(eastward, 5);
        book.reserve(westward, 5);
        book.reserve(westward, 30);
        expect(book.held).toBe(3);
        book.releaseAll(5);
        expect(book.held).toBe(1);
        expect(book.holds(westward, 30)).toBe(true);
    });
});

describe('near miss', () => {
    it('counts closer and faster passes more, and touches not at all', () => {
        expect(nearMiss(0.4, 25)).toBeGreaterThan(nearMiss(0.8, 25));
        expect(nearMiss(0.4, 25)).toBeGreaterThan(nearMiss(0.4, 12));
        // Half the distance at half the full speed
        expect(nearMiss(0.6, 15)).toBeCloseTo(0.25, 9);
        expect(nearMiss(1e-9, 60)).toBeCloseTo(1, 6);
        expect(nearMiss(1.2, 40)).toBe(0);
        expect(nearMiss(0.4, 7.9)).toBe(0);
        expect(nearMiss(0, 40)).toBe(0);
        expect(nearMiss(-0.2, 40)).toBe(0);
        expect(nearMiss(NaN, 40)).toBe(0);
    });

    it('measures the gap between two cars and their speed against each other', () => {
        const a = createSimCar('a', 'bulli'), b = createSimCar('b', 'bulli');
        // Side by side, 3.5 m apart, driving against each other: circles of 1.3 m,
        // their middles 0.12 m ahead of each
        b.state.x = 3.5;
        b.state.yaw = Math.PI;
        a.state.vz = 10;
        b.state.vz = -14;
        expect(carGap(a, b)).toBeCloseTo(Math.hypot(3.5, 0.24) - 2.6, 6);
        expect(relativeSpeed(a, b)).toBeCloseTo(24, 9);
        // Nose to nose: each reaches 0.12 + 1.16 + 1.3 m ahead, and tail to
        // tail 0.24 m less
        b.state.x = 0;
        b.state.z = 6;
        expect(carGap(a, b)).toBeCloseTo(6 - 2 * 2.58, 6);
        b.state.z = -6;
        expect(carGap(a, b)).toBeCloseTo(6 - 2 * 2.34, 6);
    });

    it('reports a pass once, when it is over, and none after a touch', () => {
        const watch = new NearMissWatch();
        const pass = (gaps: number[]) => gaps.map(gap => watch.step(gap, 30)).filter(score => score > 0);
        const scores = pass([5, 1.1, 0.3, 0.8, 1.1, 3, 8, 8]);
        expect(scores).toHaveLength(1);
        expect(scores[0]).toBeCloseTo(0.75, 9);
        expect(pass([5, 1, 0.3, -0.1, 0.5, 4, 9])).toEqual([]);
        // The next pass counts again
        expect(pass([1, 5])).toHaveLength(1);
    });
});

describe('sight', () => {
    const viewer: Viewer = { x: 100, z: 50, yaw: Math.PI / 2, fresh: false };

    it('sees ahead far, behind only near', () => {
        // Facing +x
        expect(sees(viewer, 100 + 320, 50)).toBe(true);
        expect(sees(viewer, 100 + 335, 50)).toBe(false);
        expect(sees(viewer, 100 - 100, 50)).toBe(true);
        expect(sees(viewer, 100 - 115, 50)).toBe(false);
        // 60 degrees off the nose is in the picture, 90 is not
        expect(inView(viewer, 100 + 50, 50 + 86)).toBe(true);
        expect(inView(viewer, 100, 50 + 86)).toBe(false);
    });

    it('lets cars stand near a player who has just appeared, but not on top of them', () => {
        const fresh = { ...viewer, fresh: true };
        expect(sees(fresh, 160, 50)).toBe(false);
        expect(sees(fresh, 140, 50)).toBe(true);
    });
});

describe('placing', () => {
    it('sets a car rolling along its lane, slower before a bend', () => {
        const world = flatWorld();
        const { net, graph } = graphOf(network(
            [node('a', 0, 0), node('m', 300, 0, 'joint'), node('b', 300, 300)],
            [edge('straight', 'a', 'm'), edge('bend', 'm', 'b', [[330, 40]])]
        ), world);
        for (const lane of graph.lanes) lane.through = true;
        const lane = laneOf(net, graph, 'straight'), car = createSimCar('t', 'beetle');
        const speed = placeOnLane(car, graph, world, lane.index, 10);
        expect(car.state.x).toBeCloseTo(lane.x[10], 9);
        expect(Math.hypot(car.state.vx, car.state.vz)).toBeCloseTo(speed, 9);
        // Along the road, which starts to bend there by a degree or two
        expect(car.state.vx).toBeGreaterThan(0.999 * speed);
        expect(speed * 3.6).toBeGreaterThan(60);
        const late = placeOnLane(car, graph, world, lane.index, lane.count - 2);
        expect(late).toBeLessThan(graph.lanes[lane.next[0]].speed[0] + 1);
        // Solid at once: nobody is near where a traffic car appears
        expect(car.state.ghostTicks).toBe(0);
    });

    it('sets a car so that it can stop at the light it is about to reach', () => {
        const world = flatWorld();
        const { net, graph } = graphOf(crossing({ control: 'signal' }), world);
        const west = laneOf(net, graph, 'west');
        // Straight on at full speed is the only way: a turn or a dead end
        // to come would slow the car down anyway
        for (const next of west.next) graph.lanes[next].through = Math.abs(graph.lanes[next].turn) < 0.2;
        let set = 0;
        for (let before = 5; before <= 60; before += 5) {
            const sim = new TrafficSim(graph, world);
            while (signalPhase(signalSeconds(sim.scene.tick), west.axis) !== 'red') sim.scene.tick++;
            const { car, driver } = sim.add(west, west.stopAt - before, 'pickup');
            // Six seconds of red: it is at the line by then or still on its way
            let front = -Infinity;
            sim.step(6 * 60, () => {
                if (signalPhase(signalSeconds(sim.scene.tick), west.axis) !== 'red') return;
                expect(driver.route[0]).toBe(west.index);
                front = Math.max(front, driver.station + frontReach(car.params) - west.stopAt);
            });
            set++;
            expect(front).toBeLessThan(0.5);
        }
        expect(set).toBe(12);
    });

    it('rolls over boost pads as if they were not there', () => {
        const pad = { id: 'pad', x: 0, z: 20, yaw: Math.PI, width: 6, length: 12, impulseSpeed: 14, boostFill: 0.5 };
        const world = createSimWorld(FLAT_TERRAIN, [], [], [pad]);
        const run = (traffic: boolean) => {
            const car = createSimCar('t', 'bulli');
            let slowest = Infinity;
            car.state.vz = 10;
            for (let i = 0; i < 240; i++) {
                car.input.throttle = 120;
                if (traffic) ignoreBoostPads(car, world);
                stepWorld([car], world);
                slowest = Math.min(slowest, car.state.vz);
            }
            return slowest;
        };
        // The pad points against the car: it throws a player back
        expect(run(false)).toBeLessThan(-10);
        expect(run(true)).toBeGreaterThan(5);
    });
});
