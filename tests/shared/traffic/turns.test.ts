import { describe, expect, it } from 'vitest';
import { mapFor } from '../../../src/server/maps.js';
import { CAR_CLASS_IDS, createVehicleParams } from '../../../src/shared/sim/vehicleClasses.js';
import type { CarClassId, SimCar } from '../../../src/shared/sim/types.js';
import { buildLaneGraph, colliderDistance, HULL_ROOM, type Lane, type LaneGraph } from '../../../src/shared/traffic/laneGraph.js';
import type { SimWorld } from '../../../src/shared/world/colliders.js';
import { crossing, curveOf, flatWorld, graphOf, laneOf, MAPS, TrafficSim } from './helpers.js';

// The cars of the traffic in the turns: not one car at a random place, but
// every way through every junction with every class

/** Metres between the car's hull (its two circles) and the nearest collider, at most 4. */
function roomAround(car: SimCar, world: SimWorld): number {
    const { x, z, yaw } = car.state, { colliderOffset, colliderRadius } = car.params;
    const reach = colliderOffset + colliderRadius + 4, ground = world.groundHeight(x, z);
    const count = world.grid.query(x - reach, z - reach, x + reach, z + reach, world.queryBuffer);
    let room = 4;
    for (let i = 0; i < count; i++) {
        const c = world.colliders[world.queryBuffer[i]];
        // Flat on the ground, or a bridge above the car
        if (c.base + c.top < ground + 0.25 || c.base > ground + 2.5) continue;
        for (const end of [-colliderOffset, colliderOffset]) {
            room = Math.min(room, colliderDistance(c, x + end * Math.sin(yaw), z + end * Math.cos(yaw)) - colliderRadius);
        }
    }
    return room;
}

/** Drives over a curve and 8 m on, alone on the road. */
function takeTurn(graph: LaneGraph, world: SimWorld, from: Lane, curve: Lane, classId: CarClassId) {
    const sim = new TrafficSim(graph, world), to = graph.lanes[curve.next[0]];
    // A car is put on a lane at the speed for the ways traffic takes, not for
    // one into a dead end: there it needs more road to slow down
    const { car, driver } = sim.add(from, Math.max(0, from.length - (curve.through ? 15 : 30)), classId, [curve, to]);
    let room = Infinity, offset = 0, impact = 0, through = false;
    // The pickup takes 25 s for the longest loop (46 m at 2.2 m/s)
    for (let tick = 0; tick < 30 * 60 && !through; tick++) {
        sim.step();
        room = Math.min(room, roomAround(car, world));
        impact = Math.max(impact, car.events.wallImpact);
        if (driver.route[0] !== from.index) offset = Math.max(offset, Math.abs(driver.offset(car, graph)));
        through = driver.route[0] === to.index && driver.station > Math.min(8, to.length / 2);
    }
    return { room, offset, impact, through };
}

describe.each(MAPS)('every turn of %s', id => {
    it('is driven by every class without coming near anything', () => {
        const map = mapFor(id), world = map.simWorld;
        // A graph of its own, without waiting at lights and stop signs
        const graph = buildLaneGraph(map.net, world);
        for (const lane of graph.lanes) lane.control = 'free';
        const widest = CAR_CLASS_IDS.reduce((a, b) => (createVehicleParams(b).colliderRadius + createVehicleParams(b).colliderOffset
            > createVehicleParams(a).colliderRadius + createVehicleParams(a).colliderOffset ? b : a));
        const bad: string[] = [];
        let turns = 0;
        for (const from of graph.lanes) {
            for (const curve of from.next.map(i => graph.lanes[i])) {
                if (curve.kind === 'road') continue;
                // Straight on the widest car stands for the others
                const straight = Math.abs(curve.turn) < 10 * Math.PI / 180;
                if (!straight) turns++;
                for (const classId of straight ? [widest] : CAR_CLASS_IDS) {
                    const seen = takeTurn(graph, world, from, curve, classId);
                    // The lanes are laid with this much room for the driver's
                    // errors: it is off the line by less, and half of the room
                    // is left beside the widest car
                    if (seen.through && seen.impact === 0 && seen.offset < HULL_ROOM.turnaround && seen.room > HULL_ROOM.turnaround / 2) continue;
                    const to = graph.lanes[curve.next[0]];
                    bad.push(`${map.net.edges[from.edge].id} -> ${map.net.edges[to.edge].id} ${classId}: ${JSON.stringify(seen)}`);
                }
            }
        }
        expect(bad).toEqual([]);
        // The smallest map has 21 ways through its junctions
        expect(turns).toBeGreaterThan(20);
    }, 30_000);
});

describe('a tight corner', () => {
    const world = flatWorld();
    const { net, graph } = graphOf(crossing({ arm: 120 }), world);
    for (const lane of graph.lanes) lane.control = 'free';
    const west = laneOf(net, graph, 'west');
    const turns = { right: curveOf(graph, west, laneOf(net, graph, 'south')), left: curveOf(graph, west, laneOf(net, graph, 'north', false)) };

    it.each(CAR_CLASS_IDS)('is not cut by the %s', classId => {
        for (const curve of Object.values(turns)) {
            const { offset, through } = takeTurn(graph, world, west, curve, classId);
            expect(through).toBe(true);
            // Steering takes a moment to act: some 40 cm, not over the kerb
            expect(offset).toBeLessThan(0.6);
        }
    });
});
