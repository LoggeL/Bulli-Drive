// Numbers of the open world's traffic (docs/sim-v3-design.md, 3 and 5):
// how many cars, how fast and how gently they drive, when they show up and
// go away. Units: metres, seconds, m/s unless a name says otherwise.

import type { RoadProfile } from '../map/roadSchema.js';
import { isPaved, SURFACE, SURFACE_GRIP } from '../map/types.js';
import type { VehicleParams } from '../sim/types.js';

// Traffic cars of a Free Roam room, and the most cars it holds with the
// players: traffic gives way, a player always gets a slot
export const TRAFFIC_CARS = 13;
export const ROOM_CAR_LIMIT = 32;

const KMH = 1 / 3.6;
const G = 9.81;

// ---- Driving ----

// Sideways acceleration planned for bends: at most 0.35 g, and at most this
// share of a careful guess of the grip (1.1 g on asphalt, less on loose
// ground), so the drivers never reach the tyres' limit, whatever the sim's
// grip values are
export const LATERAL_G = 0.35;
const GRIP_GUESS = 1.1;
const GRIP_SHARE = 0.32;
// Vertical acceleration over a crest: the wheels stay on the road
export const CREST_ACCEL = 3;
// Comfortable acceleration and braking, and the hardest braking planned
export const ACCEL = 1.8;
export const DECEL = 2.4;
export const DECEL_MAX = 7;
// Gap to a standing car ahead and time gap to a moving one
export const STANDSTILL_GAP = 2.5;
export const TIME_GAP = 1.3;

/** The speed from which a car stops within `distance` at DECEL. */
export function stopSpeed(distance: number): number {
    return distance <= 0.3 ? 0 : Math.sqrt(2 * DECEL * (distance - 0.3));
}

/**
 * Seconds for the way to a bend (approach, m) and a part of the bend itself
 * (through, m), driven at most at top: from more than that a car brakes in
 * time for it, from less it speeds up.
 */
export function travelTime(approach: number, through: number, speed: number, top: number): number {
    if (speed > top) {
        const braking = Math.min(approach, (speed * speed - top * top) / (2 * DECEL));
        return (approach - braking) / speed + (speed - top) / DECEL + through / top;
    }
    const distance = approach + through, gaining = (top * top - speed * speed) / (2 * ACCEL);
    if (distance <= gaining) return (Math.sqrt(speed * speed + 2 * ACCEL * distance) - speed) / ACCEL;
    return (top - speed) / ACCEL + (distance - gaining) / top;
}

/** Lateral acceleration (m/s²) the drivers plan with on a surface ID. */
export function lateralLimit(surface: number): number {
    return G * Math.min(LATERAL_G, GRIP_SHARE * GRIP_GUESS * (SURFACE_GRIP[surface] ?? 0.5));
}

/**
 * The speed (m/s) up to which a car can steer a bend of this curvature: the
 * lock shrinks with speed (race/pursuit.ts steerForAngle). A little lock is
 * kept back for corrections.
 */
export function steerLimit(p: VehicleParams, curvature: number): number {
    if (curvature < 1e-6) return Infinity;
    return Math.max(1.8, p.steerFalloff * (0.93 * p.steerLock / Math.atan(p.wheelbase * curvature) - 1));
}

/** Free speed (m/s) on a road: town 40-55 km/h, open road 70-85, tracks less. */
export function roadSpeed(p: RoadProfile): number {
    const surface = SURFACE[p.surface];
    if (p.surface === 'wood') return 25 * KMH;
    if (!isPaved(surface)) return (p.surface === 'gravel' ? 45 : p.surface === 'ice' ? 25 : p.surface === 'sand' ? 32 : 38) * KMH;
    const parking = p.markings.parking !== undefined && p.markings.parking !== 'none';
    const town = p.sidewalk.left + p.sidewalk.right > 0 || parking;
    if (town) return (p.width >= 13 ? 55 : p.width < 8 ? 40 : 48) * KMH;
    if (p.width < 8) return 45 * KMH;
    return (p.width >= 12 ? 85 : 78) * KMH;
}

/** How much a road counts at a junction and when the route picks a way. */
export function roadRank(p: RoadProfile): number {
    const paved = isPaved(SURFACE[p.surface]);
    return (paved ? 100 : 0) + 10 * (p.lanes[0] + p.lanes[1]) + p.width;
}

// ---- Showing up and going away (server/traffic/TrafficManager.ts) ----

// A place this far from a player is out of sight wherever they look, and
// this far when it lies outside their view (VIEW_HALF_ANGLE either side of
// the way the car faces)
export const SIGHT_FAR = 330;
export const SIGHT_NEAR = 110;
export const VIEW_HALF_ANGLE = 75 * Math.PI / 180;
// Around a player who has just appeared the cars may already be there: the
// world behind the menu was not looked at yet
export const FRESH_NEAR = 45;
// New cars appear at most this far from the player they are for; a car
// farther than KEEP_RANGE from every player is moved
export const SPAWN_RANGE = 400;
export const KEEP_RANGE = 420;
// Behind a player who drives away a car is moved from this distance on
export const LEFT_BEHIND = 190;
// Between two traffic cars where one appears
export const SPAWN_SPACING = 30;
