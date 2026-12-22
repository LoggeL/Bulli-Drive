import { describe, expect, it } from 'vitest';
import { RoadCost } from '../../../src/client/activities/roadCost.js';
import { buildRoadNetwork, type RoadNetwork } from '../../../src/shared/map/roadNetwork.js';
import { edge, network, node } from '../../shared/map/fixtures.js';

// How far a goal is for a car that is driving (src/client/activities/
// roadCost.ts): along the road, with a price on turning.

// A road north from (0, 0) over the junction at (0, 200) to (0, 600), and
// one from the junction east to (400, 200)
const net: RoadNetwork = buildRoadNetwork(network(
    [node('south', 0, 0), node('cross', 0, 200, 'junction'), node('north', 0, 600), node('east', 400, 200)],
    [edge('a', 'south', 'cross'), edge('b', 'cross', 'north'), edge('c', 'cross', 'east')]
));
const [SOUTH, NORTH, EAST] = ['a', 'b', 'c'].map(id => net.edgeById.get(id)!.index);
const NORTHWARD = 0, SOUTHWARD = Math.PI;

function cost(yaw: number, edgeIndex: number, s: number, way: 1 | -1, x = 0): number {
    const roads = new RoadCost(net);
    expect(roads.from(x, 100, yaw)).toBe(true);
    return roads.to(edgeIndex, s, way);
}

describe('the way by road', () => {
    it('is as long as the road where it goes straight on', () => {
        expect(cost(NORTHWARD, SOUTH, 160, 1)).toBeCloseTo(60, 0);
        expect(cost(NORTHWARD, NORTH, 100, 1)).toBeCloseTo(200, 0);
    });

    it('costs more round a corner, and most where the car has to turn round', () => {
        const straight = cost(NORTHWARD, NORTH, 100, 1), corner = cost(NORTHWARD, EAST, 100, 1), behind = cost(SOUTHWARD, NORTH, 100, 1);
        expect(corner).toBeGreaterThan(straight + 20);
        expect(behind).toBeGreaterThan(corner + 100);
        // Ten metres behind the car, against ten metres ahead of it
        expect(cost(NORTHWARD, SOUTH, 90, -1)).toBeGreaterThan(cost(NORTHWARD, SOUTH, 110, 1) + 200);
    });

    it('asks from which side a place is reached: from the far one it takes a turn', () => {
        expect(cost(NORTHWARD, NORTH, 100, -1)).toBeGreaterThan(cost(NORTHWARD, NORTH, 100, 1) + 200);
    });

    it('counts the ground to the road, and ends where no road is near', () => {
        expect(cost(NORTHWARD, NORTH, 100, 1, 60)).toBeGreaterThan(cost(NORTHWARD, NORTH, 100, 1) + 50);
        const roads = new RoadCost(net);
        expect(roads.from(-300, 100, 0)).toBe(false);
        expect(roads.to(NORTH, 100, 1)).toBe(Infinity);
    });
});
