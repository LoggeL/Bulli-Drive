// One fixed tick for all cars of a session (docs/sim-v3-design.md, 5): input
// and drivetrain per car, then SUBSTEPS rounds of forces and motion, world
// collision and car-car contact, then drift and boost per car. The order
// depends only on the car ids, never on the order the cars arrived in.

import type { SimWorld } from '../world/colliders.js';
import { overlapsColliders, resolveWorld } from './collision.js';
import { GHOST_EXIT_TICKS, SUBSTEPS, SUB_DT } from './constants.js';
import { resolveContact } from './contact.js';
import { finishTick, stepBoostPads } from './gameplay.js';
import { applyModifiers } from './modifiers.js';
import { updateDrafts } from './slipstream.js';
import { probeAfterMove } from './suspension.js';
import { resetStepEvents, ROAD_NONE, ROAD_UNKNOWN, type SimCar, type VehicleState } from './types.js';
import { beginTick, endTick, reportWheels, resetVehicle, substep } from './vehicle.js';
import { hullReach } from './vehicleClasses.js';

const CONTACT_ITERATIONS = 2;
// Two cars this much farther apart than they reach do not meet in a tick:
// each moves 1.5 m at V_SAFE, plus the push out of walls and cars (m)
const PAIR_MARGIN = 12;
// Teleport / reconciliation rewind threshold (max single-tick step at V_SAFE is 1.5 m)
const REWIND_DIST_SQ = 2.5 * 2.5;
// Cells of the grid in which the road under a car is looked up (m)
const ROAD_CELL = 4;

// Insertion sort by id with < (not localeCompare, which depends on the
// locale). In place and allocation-free; already sorted lists cost O(n).
export function sortCarsById(cars: SimCar[]): void {
    for (let i = 1; i < cars.length; i++) {
        const car = cars[i];
        let j = i - 1;
        while (j >= 0 && cars[j].id > car.id) {
            cars[j + 1] = cars[j];
            j--;
        }
        cars[j + 1] = car;
    }
}

// Index pairs of the cars that can touch in this tick, in the order of the
// ids (module scratch, keeps its storage)
const pairs: number[] = [];
function findPairs(cars: readonly SimCar[]): void {
    let used = 0;
    for (let i = 0; i < cars.length; i++) {
        const a = cars[i].state, pa = cars[i].params;
        for (let j = i + 1; j < cars.length; j++) {
            const b = cars[j].state, pb = cars[j].params;
            const reach = hullReach(pa) + hullReach(pb) + PAIR_MARGIN;
            const dx = a.x - b.x, dz = a.z - b.z;
            if (!(dx * dx + dz * dz < reach * reach)) continue;
            pairs[used++] = i;
            pairs[used++] = j;
        }
    }
    if (pairs.length > used) pairs.length = used;
}

// Advances every car by one tick of DT. Sorts cars by id in place first.
// Kinematic cars (1a remote proxies) only move along their velocity and
// take part in contacts; everything else about them is set from outside.
export function stepWorld(cars: SimCar[], world: SimWorld): void {
    sortCarsById(cars);
    const count = cars.length;
    // Slipstream targets from the positions at the start of the tick
    if (world.slipstream) updateDrafts(cars);

    for (let i = 0; i < count; i++) {
        const car = cars[i];
        resetStepEvents(car.events);
        car.contactDv = 0;
        car.contactDw = 0;
        applyModifiers(car.base, car.mods, car.state.scale, car.params, car.state.draft);
        if (car.kinematic) continue;
        // A Party ghost that ends inside a collider keeps the world
        // collision off until the car is free again (section 7.3, step 5)
        const s = car.state;
        // Clear boost-pad cooldown if the car was rewound/teleported between ticks,
        // otherwise count down deterministically each tick.
        if (car.boostPadCooldown > 0) {
            const dx = s.x - car.lastTickX, dz = s.z - car.lastTickZ;
            if (Number.isFinite(car.lastTickX) && dx * dx + dz * dz > REWIND_DIST_SQ) {
                car.boostPadCooldown = 0;
                car.lastBoostPadId = '';
            } else {
                car.boostPadCooldown--;
                if (car.boostPadCooldown === 0) car.lastBoostPadId = '';
            }
        }
        if (!car.mods.ghost && s.wasGhost && overlapsColliders(s, car.params, world)) {
            s.ghostExit = GHOST_EXIT_TICKS;
        }
        beginTick(car, world);
    }

    findPairs(cars);
    for (let k = 0; k < SUBSTEPS; k++) {
        for (let i = 0; i < count; i++) {
            const car = cars[i];
            if (car.kinematic) glide(car.state);
            else substep(car, world);
        }
        for (let i = 0; i < count; i++) {
            if (!cars[i].kinematic) resolveWorld(cars[i], world);
        }
        for (let iteration = 0; iteration < CONTACT_ITERATIONS; iteration++) {
            for (let i = 0; i < pairs.length; i += 2) resolveContact(cars[pairs[i]], cars[pairs[i + 1]]);
        }
        for (let i = 0; i < count; i++) {
            if (!cars[i].kinematic) probeAfterMove(cars[i], world, k === SUBSTEPS - 1);
        }
    }

    for (let i = 0; i < count; i++) {
        const car = cars[i];
        if (car.kinematic) continue;
        endTick(car, world);
        if (car.events.reset) {
            car.boostPadCooldown = 0;
            car.lastBoostPadId = '';
        } else {
            stepBoostPads(car, world);
        }
        finishTick(car);
        if (!stateIsFinite(car.state)) recoverCar(car, world);
        reportWheels(car, world);
        noteRoad(car, world);
        car.lastTickX = car.state.x;
        car.lastTickZ = car.state.z;
    }
}

// Which road the car is on, looked up only when it comes into another cell of
// a coarse grid: a few times a second at any speed
function noteRoad(car: SimCar, world: SimWorld): void {
    if (!world.roadUnder) return;
    const s = car.state;
    if (car.lastRoad !== ROAD_UNKNOWN && Math.floor(s.x / ROAD_CELL) === Math.floor(car.lastTickX / ROAD_CELL)
        && Math.floor(s.z / ROAD_CELL) === Math.floor(car.lastTickZ / ROAD_CELL)) return;
    const road = world.roadUnder(s.x, s.z, car.lastRoad);
    if (road >= 0) car.lastRoad = road;
    else if (car.lastRoad === ROAD_UNKNOWN) car.lastRoad = ROAD_NONE;
}

// A kinematic car goes on along its velocity
function glide(s: VehicleState): void {
    s.x += s.vx * SUB_DT;
    s.z += s.vz * SUB_DT;
    s.yaw += s.yawRate * SUB_DT;
}

function stateIsFinite(s: VehicleState): boolean {
    // One broken number makes its sum NaN or infinite
    return Number.isFinite(s.x + s.y + s.z + s.yaw + s.pitch + s.roll)
        && Number.isFinite(s.vx + s.vy + s.vz + s.yawRate + s.pitchRate + s.rollRate)
        && Number.isFinite(s.wFL + s.wFR + s.wRL + s.wRR + s.rpm)
        && Number.isFinite(s.steerAngle + s.boostMeter + s.scale + s.draft);
}

// A car whose state went NaN or infinite (a degenerate case or a broken
// input) is reset where it was, or at the origin if its position is gone,
// instead of carrying the NaN into every later tick and contact
function recoverCar(car: SimCar, world: SimWorld): void {
    const s = car.state;
    if (!Number.isFinite(s.x) || !Number.isFinite(s.z)) s.x = s.z = 0;
    if (!Number.isFinite(s.yaw)) s.yaw = 0;
    if (!Number.isFinite(s.boostMeter)) s.boostMeter = 0;
    if (!Number.isFinite(s.scale)) s.scale = 1;
    resetVehicle(s, car.params, world);
    car.events.reset = true;
}

// A single car without partners, e.g. for tests and the sandbox
const single: SimCar[] = [];
export function stepVehicle(car: SimCar, world: SimWorld): void {
    single[0] = car;
    stepWorld(single, world);
}
