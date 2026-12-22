import { describe, expect, it } from 'vitest';
import { mulberry32 } from '../../../src/shared/math/rng.js';
import { forwardSpeed } from '../../../src/shared/race/pursuit.js';
import type { SimCar } from '../../../src/shared/sim/types.js';
import { CAR_CLASS_IDS } from '../../../src/shared/sim/vehicleClasses.js';
import { chooseNext } from '../../../src/shared/traffic/driver.js';
import type { Lane } from '../../../src/shared/traffic/laneGraph.js';
import { carGap } from '../../../src/shared/traffic/nearMiss.js';
import { STANDSTILL_GAP, TIME_GAP } from '../../../src/shared/traffic/rules.js';
import { SIGNAL_CYCLE, signalPhase, signalSeconds } from '../../../src/shared/traffic/signals.js';
import { edge, network, node, PROFILE } from '../map/fixtures.js';
import { crossing, curveOf, flatWorld, graphOf, laneOf, mapGraph, straightRoad, TrafficSim } from './helpers.js';

// The traffic drivers in the real sim (docs/sim-v3-design.md, 5)

const KMH = 3.6;

/** What a run of traffic on a real map looks like. */
function watch(sim: TrafficSim, seconds: number) {
    const n = sim.traffic.length;
    const still = new Array<number>(n).fill(0);
    const seen = { longestStill: 0, touches: 0, walls: 0, maxOffset: 0, offset: 0, way: 0, lost: 0, samples: 0, sideways: 0 };
    sim.step(seconds * 60, () => {
        sim.traffic.forEach(({ car, driver }, i) => {
            const u = forwardSpeed(car.state);
            const offset = Math.abs(driver.offset(car, sim.graph));
            seen.maxOffset = Math.max(seen.maxOffset, offset);
            seen.offset += offset;
            seen.samples++;
            seen.way += Math.abs(u) / 60;
            seen.sideways = Math.max(seen.sideways, Math.abs(u * car.state.yawRate) / 9.81);
            if (car.events.carImpact > 0) seen.touches++;
            if (car.events.wallImpact > 0.5) seen.walls++;
            if (driver.lost) seen.lost++;
            still[i] = Math.abs(u) < 0.5 ? still[i] + 1 / 60 : 0;
            seen.longestStill = Math.max(seen.longestStill, still[i]);
        });
    });
    return { ...seen, offset: seen.offset / seen.samples, kmh: seen.way / n / seconds * KMH };
}

describe('traffic on the real maps', () => {
    // 13 cars, minutes of driving through lights, stops and hairpins
    it.each([['bulli-bay', 240, 5], ['alpen-pass', 90, 2], ['stunt-forge', 60, 3], ['logge-forge', 90, 4]] as const)(
        'flows on %s for %i s: in lane, apart, never jammed', (id, seconds, seed) => {
            const { world, graph } = mapGraph(id);
            const sim = new TrafficSim(graph, world, mulberry32(seed));
            sim.fill(13);
            const seen = watch(sim, seconds);
            expect(seen.touches).toBe(0);
            expect(seen.walls).toBe(0);
            expect(seen.lost).toBe(0);
            // In the lane: 10 cm off on average; cutting a tight bend a car
            // stays within half its lane (1.75 m on the narrowest road)
            expect(seen.offset).toBeLessThan(0.25);
            expect(seen.maxOffset).toBeLessThan(1.9);
            // A red light lasts 24 s; nobody waits for a second one
            expect(seen.longestStill).toBeLessThan(SIGNAL_CYCLE);
            expect(seen.kmh).toBeGreaterThan(25);
            // The plan is 0.35 g, the corrections come on top
            expect(seen.sideways).toBeLessThan(0.6);
        }, 30_000);
});

describe('behind another car', () => {
    const setup = (gap: number, speed: number) => {
        const world = flatWorld();
        const { net, graph } = graphOf(straightRoad(1500), world);
        const lane = laneOf(net, graph, 'main');
        const sim = new TrafficSim(graph, world);
        const { car, driver } = sim.add(lane, 60);
        const leader = sim.player(car.state.x + gap, car.state.z, Math.PI / 2);
        const roll = (v: number) => { leader.state.vx = v; };
        roll(speed);
        return { sim, car, driver, leader, roll };
    };
    const headway = (car: SimCar, leader: SimCar) => leader.state.x - car.state.x;

    it('keeps its distance to a slower car and does not touch it', () => {
        const { sim, car, leader, roll } = setup(70, 9);
        let closest = Infinity;
        sim.step(20 * 60, () => {
            roll(9);
            closest = Math.min(closest, carGap(car, leader));
        });
        expect(closest).toBeGreaterThan(4);
        expect(forwardSpeed(car.state)).toBeCloseTo(9, 0);
        // About a second and a half behind, not half the road
        expect(carGap(car, leader)).toBeLessThan(25);
    });

    it('stops behind a car that brakes to a halt, honks, and drives round it', () => {
        const { sim, car, driver, leader, roll } = setup(45, 12);
        let v = 12, closest = Infinity, stoodAt = -1;
        sim.step(9 * 60, tick => {
            v = Math.max(0, v - 6 / 60);
            roll(v);
            closest = Math.min(closest, carGap(car, leader));
            if (stoodAt < 0 && v === 0 && forwardSpeed(car.state) < 0.3) stoodAt = tick;
        });
        expect(stoodAt).toBeGreaterThan(0);
        expect(closest).toBeGreaterThan(1.5);
        expect(headway(car, leader)).toBeGreaterThan(0);
        sim.step(4 * 60);
        expect(sim.honks.length).toBeGreaterThan(0);
        // Not at once: a moment of patience first
        expect((sim.honks[0].tick - stoodAt) / 60).toBeGreaterThan(1.5);
        sim.step(12 * 60, () => { closest = Math.min(closest, carGap(car, leader)); });
        expect(headway(car, leader)).toBeLessThan(-10);
        expect(closest).toBeGreaterThan(0);
        sim.step(5 * 60);
        // Back in its lane at full pace
        expect(Math.abs(driver.offset(car, sim.graph))).toBeLessThan(0.4);
        expect(forwardSpeed(car.state)).toBeGreaterThan(15);
    });

    it.each(CAR_CLASS_IDS)('keeps a %s clear of a player who slams on the brakes', classId => {
        const world = flatWorld();
        const { net, graph } = graphOf(straightRoad(1500), world);
        const sim = new TrafficSim(graph, world);
        const { car } = sim.add(laneOf(net, graph, 'main'), 40, classId);
        // 72 km/h for 25 s, then 13 m/s²: the best brakes of all classes
        const player = sim.player(car.state.x + 45, car.state.z, Math.PI / 2);
        let v = 20, closest = Infinity, following = 0;
        sim.step(32 * 60, tick => {
            if (tick === 25 * 60) following = carGap(car, player);
            if (tick > 25 * 60) v = Math.max(0, v - 13 / 60);
            Object.assign(player.state, { vx: v, vz: 0 });
            closest = Math.min(closest, carGap(car, player));
        });
        expect(closest).toBeGreaterThan(2);
        // By distance, not by hanging back: 1.3 s and a little
        expect(following).toBeLessThan(2 * 20);
        expect(forwardSpeed(car.state)).toBeLessThan(2);
    });

    it.each(CAR_CLASS_IDS)('creeps along in a queue with a %s and never backs off', classId => {
        const world = flatWorld();
        const { net, graph } = graphOf(straightRoad(600), world);
        const sim = new TrafficSim(graph, world);
        const { car, driver } = sim.add(laneOf(net, graph, 'main'), 40, classId);
        const player = sim.player(car.state.x + 25, car.state.z, Math.PI / 2);
        // The player rolls on a car's length every 3 s: nobody gets above a
        // walking pace for long, and nothing is in the way
        let slowest = Infinity;
        sim.step(40 * 60, tick => {
            Object.assign(player.state, { vx: tick % 180 < 90 ? 2.5 : 0, vz: 0 });
            slowest = Math.min(slowest, forwardSpeed(car.state));
        });
        // Still in the queue: the gap of a standing car, the time gap at 2.5 m/s
        // and the 3.75 m the player rolls before the car follows
        expect(carGap(car, player)).toBeLessThan(STANDSTILL_GAP + TIME_GAP * 2.5 + 3.75);
        // Rocking on the springs when it halts, not a wheel turning back
        expect(slowest).toBeGreaterThan(-0.3);
        expect(driver.lost).toBeNull();
    });

    it.each(['beetle', 'pickup', 'jeep'] as const)('gets a %s past a car that parked right before its nose, without touching it', classId => {
        const world = flatWorld();
        const { net, graph } = graphOf(straightRoad(900), world);
        const sim = new TrafficSim(graph, world);
        const { car, driver } = sim.add(laneOf(net, graph, 'main'), 60, classId);
        car.state.vx = 0;
        // Two metres of road between the bumpers
        const x = car.state.x + 7, parked = sim.player(x, car.state.z, Math.PI / 2);
        let impact = 0;
        sim.step(25 * 60, () => { impact = Math.max(impact, parked.events.carImpact); });
        expect(impact).toBe(0);
        expect(parked.state.x).toBeCloseTo(x, 1);
        expect(headway(car, parked)).toBeLessThan(-8);
        expect(driver.lost).toBeNull();
    });

    it('waits while somebody comes the other way', () => {
        const { sim, car, leader } = setup(30, 0);
        // A row of cars coming on the other lane, 25 m apart
        const row = Array.from({ length: 40 }, (_, i) => sim.player(car.state.x + 80 + 25 * i, -car.state.z, -Math.PI / 2));
        const lane = car.state.z;
        let impact = 0, off = 0;
        sim.step(20 * 60, () => {
            for (const c of row) {
                c.state.vx = -14;
                impact = Math.max(impact, c.events.carImpact);
            }
            off = Math.max(off, Math.abs(car.state.z - lane));
        });
        // Behind the standing car, in its own lane: it does not even try
        expect(headway(car, leader)).toBeGreaterThan(5);
        expect(off).toBeLessThan(0.5);
        expect(impact).toBe(0);
    });

    it('does not brake for cars in the other lane', () => {
        const { sim, car, leader } = setup(300, 0);
        leader.state.z = -car.state.z;
        let slowest = Infinity;
        sim.step(20 * 60, () => { slowest = Math.min(slowest, forwardSpeed(car.state)); });
        expect(headway(car, leader)).toBeLessThan(0);
        expect(slowest).toBeGreaterThan(17);
    });

    it('meets another traffic car on a narrow road without braking', () => {
        const world = flatWorld();
        // Lanes 2.9 m apart, for two cars 2.8 m wide
        const { net, graph } = graphOf({ ...straightRoad(900), profiles: { road: { ...PROFILE, width: 5.8 } } }, world);
        const sim = new TrafficSim(graph, world);
        const pair = [true, false].map(forward => sim.add(laneOf(net, graph, 'main', forward), 250, 'pickup').car);
        let slowest = Infinity, closest = Infinity, impact = 0;
        // 400 m apart at about 42 km/h each
        sim.step(20 * 60, () => {
            for (const c of pair) {
                slowest = Math.min(slowest, forwardSpeed(c.state));
                impact = Math.max(impact, c.events.carImpact);
            }
            closest = Math.min(closest, Math.abs(pair[0].state.x - pair[1].state.x));
        });
        expect(closest).toBeLessThan(1);
        expect(impact).toBe(0);
        expect(slowest * 3.6).toBeGreaterThan(38);
    });
});

describe('moving off', () => {
    it.each(['bulli-bay', 'alpen-pass'] as const)('takes every class up the steepest road of %s from a standstill', id => {
        const { world, graph } = mapGraph(id);
        let rise = 0, lane: Lane | null = null, at = 0;
        for (const l of graph.lanes) {
            if (l.kind !== 'road' || !l.through) continue;
            // With 40 m of the lane left to climb
            for (let k = 1; k < l.count - 1 && l.s[k] < l.length - 40; k++) {
                const slope = (world.groundHeight(l.x[k + 1], l.z[k + 1]) - world.groundHeight(l.x[k - 1], l.z[k - 1])) / (l.s[k + 1] - l.s[k - 1]);
                if (slope > rise) [rise, lane, at] = [slope, l, l.s[k]];
            }
        }
        // Steep enough that the weak ones only just gather speed
        expect(rise).toBeGreaterThan(0.18);
        for (const classId of CAR_CLASS_IDS) {
            const sim = new TrafficSim(graph, world);
            const { car, driver } = sim.add(lane!, at, classId);
            Object.assign(car.state, { vx: 0, vy: 0, vz: 0, wFL: 0, wFR: 0, wRL: 0, wRR: 0 });
            let slowest = Infinity;
            sim.step(6 * 60, () => { slowest = Math.min(slowest, forwardSpeed(car.state)); });
            expect(slowest).toBeGreaterThan(-0.3);
            expect(forwardSpeed(car.state)).toBeGreaterThan(3);
            expect(driver.lost).toBeNull();
        }
    });
});

describe('after a bump', () => {
    const setup = () => {
        const world = flatWorld();
        const { net, graph } = graphOf(straightRoad(1500), world);
        const sim = new TrafficSim(graph, world);
        return { sim, graph, ...sim.add(laneOf(net, graph, 'main'), 300) };
    };

    it('comes back to its lane from the verge', () => {
        const { sim, graph, car, driver } = setup();
        sim.step(60);
        car.state.z += 5;
        car.state.yaw += 0.8;
        car.state.vx *= 0.5;
        sim.step(8 * 60);
        expect(graph.lanes[driver.route[0]].forward).toBe(true);
        expect(Math.abs(driver.offset(car, graph))).toBeLessThan(0.3);
        expect(forwardSpeed(car.state)).toBeGreaterThan(10);
    });

    it('goes on the other way when it was spun round', () => {
        const { sim, graph, car, driver } = setup();
        sim.step(60);
        car.state.yaw += Math.PI;
        car.state.vx = car.state.vz = 0;
        sim.step(10 * 60);
        expect(graph.lanes[driver.route[0]].forward).toBe(false);
        expect(Math.abs(driver.offset(car, graph))).toBeLessThan(0.4);
        expect(forwardSpeed(car.state)).toBeGreaterThan(10);
    });

    it('gives up when it lies on its side, and not for a moment of tilt', () => {
        const { sim, car, driver } = setup();
        sim.step(60, () => { car.state.roll = 1.4; });
        expect(driver.lost).toBeNull();
        sim.step(60, () => { car.state.roll = 1.4; });
        expect(driver.lost).toBe('flipped');
    });

    it('never presses the reset button, but reports that it is stuck', () => {
        const { sim, car, driver } = setup();
        const { x, z, yaw } = car.state;
        let resets = 0;
        sim.step(12 * 60, () => {
            // Wedged: whatever the pedals say
            Object.assign(car.state, { x, z, yaw, vx: 0, vz: 0 });
            if (car.input.buttons & 8) resets++;
        });
        expect(resets).toBe(0);
        expect(driver.lost).toBe('stuck');
        // Free again: goes on as if nothing had happened
        sim.step(8 * 60);
        expect(driver.lost).toBeNull();
    });
});

describe('at a junction', () => {
    const setup = (control: 'signal' | 'stop' | 'yield', ns = 'road') => {
        const world = flatWorld();
        const { net, graph } = graphOf(crossing({ control, ns, arm: 250 }), world);
        const west = laneOf(net, graph, 'west'), east = laneOf(net, graph, 'east');
        const north = laneOf(net, graph, 'north'), south = laneOf(net, graph, 'south');
        const sim = new TrafficSim(graph, world);
        return {
            sim, graph, west, north, south, east,
            eastward: [curveOf(graph, west, east), east] as Lane[],
            southward: [curveOf(graph, north, south), south] as Lane[]
        };
    };

    it('halts at a stop sign, then drives on', () => {
        const { sim, west, eastward } = setup('stop');
        const { car, driver } = sim.add(west, 150, 'bulli', eastward);
        let slowest = Infinity, at = 0;
        sim.step(25 * 60, () => {
            const u = forwardSpeed(car.state);
            if (car.state.x < 0 && u < slowest) { slowest = u; at = car.state.x; }
        });
        expect(slowest).toBeLessThan(0.6);
        // Its nose (2 m ahead) at the line, not in the junction (6 m)
        expect(at).toBeLessThan(-7);
        expect(at).toBeGreaterThan(-16);
        expect(car.state.x).toBeGreaterThan(30);
        expect(driver.route[0]).toBe(eastward[1].index);
    });

    it('waits at red and goes at green', () => {
        const { sim, west, eastward } = setup('signal');
        const { car } = sim.add(west, 150, 'bulli', eastward);
        // West-east traffic (axis 1) sees red from second 19.5 - 20 on
        sim.scene.tick = 1 * 60;
        expect(signalPhase(signalSeconds(sim.scene.tick), 1)).toBe('red');
        let crossedAt = -1;
        sim.step(35 * 60, tick => {
            if (crossedAt < 0 && car.state.x > -6) crossedAt = tick;
        });
        expect(crossedAt).toBeGreaterThan(0);
        expect(signalPhase(signalSeconds(crossedAt), 1)).toBe('green');
        // It stood there and did not wait for a second green
        expect(crossedAt / 60).toBeLessThan(28);
    });

    it.each(['signal', 'stop'] as const)('sees the line of a short lane behind another junction in time (%s)', control => {
        const arms = (id: string, x: number) => [node(id, x, 0, 'junction', { junction: { shape: 'auto', control, crosswalks: false } }), node(`${id}n`, x, -150), node(`${id}s`, x, 150)];
        const world = flatWorld();
        const { net, graph } = graphOf(network(
            [node('w', -300, 0), ...arms('a', 0), ...arms('b', 34), node('e', 300, 0)],
            [edge('in', 'w', 'a'), edge('short', 'a', 'b'), edge('out', 'b', 'e'),
                edge('an', 'an', 'a'), edge('as', 'a', 'as'), edge('bn', 'bn', 'b'), edge('bs', 'b', 'bs')]
        ), world);
        const lanes = [laneOf(net, graph, 'in'), laneOf(net, graph, 'short'), laneOf(net, graph, 'out')];
        const [into, short, out] = lanes;
        expect(short.stopAt).toBeLessThan(20);
        // Straight over the first junction at full speed, the second one is shut
        into.control = 'free';
        for (const classId of CAR_CLASS_IDS) {
            const sim = new TrafficSim(graph, world);
            while (signalPhase(signalSeconds(sim.scene.tick), short.axis) !== 'red') sim.scene.tick++;
            const { car, driver } = sim.add(into, into.length - 80, classId, [curveOf(graph, into, short), short, curveOf(graph, short, out), out]);
            let front = -Infinity, fastest = 0;
            sim.step(15 * 60, () => {
                fastest = Math.max(fastest, forwardSpeed(car.state));
                if (driver.route[0] === short.index && forwardSpeed(car.state) < 0.3) {
                    front = Math.max(front, driver.station + car.params.colliderOffset + car.params.colliderRadius - short.stopAt);
                }
            });
            expect(fastest).toBeGreaterThan(12);
            // The bumper at the line, half a metre at most over it
            expect(front).toBeGreaterThan(-4);
            expect(front).toBeLessThan(0.5);
        }
    });

    it.each(['stop', 'yield'] as const)('lets two cars cross one after the other (%s)', control => {
        const { sim, west, north, eastward, southward } = setup(control);
        const a = sim.add(west, 150, 'bulli', eastward).car, b = sim.add(north, 150, 'pickup', southward).car;
        let closest = Infinity;
        sim.step(30 * 60, () => { closest = Math.min(closest, carGap(a, b)); });
        expect(closest).toBeGreaterThan(1.5);
        // Both are through: nobody waits for the other for ever
        expect(a.state.x).toBeGreaterThan(30);
        expect(b.state.z).toBeGreaterThan(30);
    });

    it('gives way to the bigger road', () => {
        const { sim, west, north, eastward, southward } = setup('yield', 'small');
        const major = sim.add(west, 120, 'bulli', eastward).car, minor = sim.add(north, 150, 'bulli', southward).car;
        let slowest = Infinity, first = '';
        sim.step(20 * 60, () => {
            if (major.state.x < 0) slowest = Math.min(slowest, forwardSpeed(major.state));
            if (first === '' && major.state.x > 0) first = 'major';
            if (first === '' && minor.state.z > 0) first = 'minor';
        });
        expect(first).toBe('major');
        // It drove through without slowing down
        expect(slowest).toBeGreaterThan(15);
        expect(minor.state.z).toBeGreaterThan(30);
    });

    it('waits for the players who come across, and leaves the junction free again', () => {
        const { sim, west, eastward } = setup('stop');
        const { car } = sim.add(west, 215, 'bulli', eastward);
        // One player after the other from the north, 2.2 s apart
        const players = Array.from({ length: 6 }, (_, i) => sim.player(-2.5, -40 - 33 * i, 0));
        let crossed = -1, through = -1;
        sim.step(30 * 60, tick => {
            for (const p of players) p.state.vz = 15;
            if (crossed < 0 && car.state.x > -6) crossed = tick;
            if (through < 0 && players[5].state.z > 0) through = tick;
        });
        expect(crossed).toBeGreaterThan(through);
        // ... and does not wait on when they are gone
        expect(crossed - through).toBeLessThan(6 * 60);
        expect(sim.scene.junctions.held).toBe(0);
    });

    it.each([12, 18, 25, 40])('never pulls out in front of a player at %d m/s, wherever they are when it could go', speed => {
        for (let from = 60; from <= 300; from += 20) {
            const { sim, west, eastward } = setup('stop');
            const { car } = sim.add(west, 215, 'bulli', eastward);
            const player = sim.player(-2.5, -from, 0);
            let closest = Infinity;
            sim.step(16 * 60, () => {
                // The player holds the wheel and the pedal still
                Object.assign(player.state, { x: -2.5, vx: 0, vz: speed });
                closest = Math.min(closest, carGap(car, player));
            });
            expect(closest, `from ${from} m`).toBeGreaterThan(4);
        }
    });

    describe('turning left from the bigger road', () => {
        const { net, graph } = graphOf(crossing({ control: 'yield', ns: 'small', arm: 250 }), flatWorld());
        const west = laneOf(net, graph, 'west'), north = laneOf(net, graph, 'north', false);
        const left = curveOf(graph, west, north);
        /** Seconds until the car has turned, with a player moved by hand each tick. */
        const turnTime = (drive?: (player: SimCar, car: SimCar, seconds: number) => void) => {
            const sim = new TrafficSim(graph, flatWorld());
            const { car } = sim.add(west, 190, 'bulli', [left, north]);
            const player = drive ? sim.player(-245, 2.5, Math.PI / 2) : null;
            if (player) drive!(player, car, 0);
            let turned = -1, impact = 0;
            sim.step(20 * 60, tick => {
                if (player) drive!(player, car, tick / 60);
                impact = Math.max(impact, car.events.carImpact);
                if (turned < 0 && car.state.z < -8) turned = tick / 60;
            });
            expect(impact).toBe(0);
            return turned;
        };
        const alone = turnTime();

        it.each([10, 15, 22])('never turns into an oncoming player at %d m/s', speed => {
            let waited = 0;
            for (let from = 60; from <= 240; from += 20) {
                const time = turnTime((player, _car, seconds) => {
                    Object.assign(player.state, { x: from - speed * seconds, z: -2.5, yaw: -Math.PI / 2, vx: -speed, vz: 0 });
                });
                expect(time).toBeGreaterThan(0);
                if (time > alone + 0.5) waited++;
            }
            // For those who come at the wrong moment, not for the distant ones
            expect(waited).toBeGreaterThan(0);
            expect(waited).toBeLessThan(8);
        });

        it('stops again for an oncoming player who steps on it after the car had the way', () => {
            // Slow at first: no reason to wait. After half a second, with the car
            // still 35 m before the line, 8 m/s² up to 30 m/s
            for (let from = 60; from <= 130; from += 10) {
                let v = 5, x = from;
                const time = turnTime((player, _car, seconds) => {
                    if (seconds > 0.5) v = Math.min(30, v + 8 / 60);
                    x -= v / 60;
                    Object.assign(player.state, { x, z: -2.5, yaw: -Math.PI / 2, vx: -v, vz: 0 });
                });
                expect(time).toBeGreaterThan(0);
            }
        });

        it('is not held up by a player on its tail', () => {
            expect(west.control).toBe('free');
            const time = turnTime((player, car) => {
                const v = Math.max(4, forwardSpeed(car.state));
                Object.assign(player.state, { x: car.state.x - 12, z: 2.5, yaw: Math.PI / 2, vx: v, vz: 0 });
            });
            expect(Math.abs(time - alone)).toBeLessThan(0.5);
        });
    });
});

describe('chooseNext', () => {
    it('prefers the road ahead and the paved one, and never picks a way without an end to it', () => {
        const { net, graph } = graphOf(crossing({ ns: 'track', profiles: { track: { ...PROFILE, surface: 'dirt' } } }));
        const from = laneOf(net, graph, 'west');
        // The arms are dead ends: say one can stay on them
        for (const lane of graph.lanes) lane.through = true;
        const random = mulberry32(9), count = new Map<string, number>();
        for (let i = 0; i < 4000; i++) {
            const way = graph.lanes[graph.lanes[chooseNext(graph, from, random)].next[0]];
            const id = net.edges[way.edge].id;
            count.set(id, (count.get(id) ?? 0) + 1);
        }
        // Straight on 1, each turn into the track 0.5 * 0.25
        expect(count.get('east')! / 4000).toBeCloseTo(1 / 1.25, 1);
        expect(count.get('north')! / 4000).toBeCloseTo(0.125 / 1.25, 1);
        for (const i of from.next) graph.lanes[i].through = graph.lanes[graph.lanes[i].next[0]].edge === net.edgeById.get('south')!.index;
        for (let i = 0; i < 50; i++) expect(net.edges[graph.lanes[graph.lanes[chooseNext(graph, from, random)].next[0]].edge].id).toBe('south');
        for (const i of from.next) graph.lanes[i].through = false;
        expect(chooseNext(graph, from, random)).toBe(-1);
    });
});
