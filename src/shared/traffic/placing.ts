// Putting a traffic car on a lane, already rolling at the lane's speed: it
// comes round the bend as if it had driven there all along. Pure.

import type { SimCar } from '../sim/types.js';
import { spawnVehicle } from '../sim/vehicle.js';
import { frontReach } from '../sim/vehicleClasses.js';
import type { SimWorld } from '../world/colliders.js';
import type { LaneGraph } from './laneGraph.js';
import { DECEL, stopSpeed } from './rules.js';

/** Places the car at point k of a lane; returns its speed (m/s). */
export function placeOnLane(car: SimCar, graph: LaneGraph, world: SimWorld, lane: number, k: number): number {
    const l = graph.lanes[lane], s = car.state;
    spawnVehicle(s, world, l.x[k], l.z[k], Math.atan2(l.tx[k], l.tz[k]));
    // Nobody is near where a traffic car appears, so no contact ghost
    s.ghostTicks = 0;
    // Slow enough for wherever the lane goes on
    let speed = l.speed[k], ways = 0;
    for (const next of l.next) {
        if (!graph.lanes[next].through) continue;
        speed = Math.min(speed, Math.sqrt(graph.lanes[next].speed[0] ** 2 + 2 * DECEL * (l.length - l.s[k])));
        ways++;
    }
    // and for the line at its end, whatever the light shows
    if (l.control === 'stop' || l.control === 'signal') {
        const toLine = l.stopAt - l.s[k] - frontReach(car.params);
        if (toLine > 0) speed = Math.min(speed, stopSpeed(toLine));
    }
    if (ways === 0) speed = Math.min(speed, stopSpeed(l.length - l.s[k]));
    speed *= 0.9;
    s.vx = l.tx[k] * speed;
    s.vz = l.tz[k] * speed;
    s.wFL = s.wFR = s.wRL = s.wRR = speed / car.params.wheelRadius;
    return speed;
}

/** Boost pads on the road do nothing for traffic. Call it before stepWorld. */
export function ignoreBoostPads(car: SimCar, world: SimWorld): void {
    if (!world.boostPads || !world.boostPadAt) return;
    // One pad at a time; the tick's own way (up to 1 m) decides on entering
    const s = car.state;
    const pad = world.boostPadAt(s.x + s.vx / 40, s.z + s.vz / 40);
    if (pad < 0) return;
    car.lastBoostPadId = world.boostPads[pad].id;
    car.boostPadCooldown = Math.max(car.boostPadCooldown, 4);
}
