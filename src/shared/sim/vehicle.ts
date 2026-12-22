// A car of the driving simulation (docs/sim-v3-design.md, 5): a rigid body
// with six degrees of freedom on four wheels. This file creates and places
// cars and runs the parts of a tick in order; the parts are in rig.ts (the
// body), ground.ts, suspension.ts, tire.ts, drivetrain.ts, assists.ts,
// air.ts, hull.ts and gameplay.ts. world.ts steps all cars together.
//
// Conventions: at yaw 0 the car faces +z, its left is +x, +y is up;
// steer > 0 and yawRate > 0 mean left, pitch > 0 nose down, roll > 0 left
// side up.

import type { SimWorld } from '../world/colliders.js';
import { flyControl, pushAir } from './air.js';
import { stabilityYaw, steerWheels } from './assists.js';
import { gatherNear, pushOutOfColliders } from './collision.js';
import { BTN_HANDBRAKE, BTN_RESET, DT, SIM_TUNING as T, SUB_DT, V_SAFE } from './constants.js';
import { runDrivetrain } from './drivetrain.js';
import { TICK_COUNTER_MAX, WATER_DRAG, WATER_RESET_TICKS, inWater } from './gameplay.js';
import { ground, groundAt } from './ground.js';
import { hullNearGround, keepAboveGround, pushHull, rightCar } from './hull.js';
import { buildAxes, createRig, enterBody, leaveBody, loadBody, moveBody, syncAxes, type Rig } from './rig.js';
import { surfaceGrip, surfaceRoll, surfaceYawDamp } from './surfaces.js';
import { loadSprings, probeSuspension, pushSprings, stopSprings, touchdownSpeed } from './suspension.js';
import { pushTires, skidOf, wheelsToRig, wheelsToState } from './tire.js';
import {
    createStepEvents, createVehicleInput, createVehicleModifiers, createVehicleState, createWheelContacts, ROAD_UNKNOWN,
    type AssistProfile, type CarClassId, type SimCar, type VehicleParams, type VehicleState
} from './types.js';
import { createVehicleParams } from './vehicleClasses.js';

export {
    SIM_SURFACE_ICE, SIM_SURFACE_SNOW, surfaceDriftFill, surfaceGrip, surfacePhysics, surfaceRoll, surfaceYawDamp
} from './surfaces.js';
export {
    DRIFT_BONUS, DRIFT_TIER1_TICKS, DRIFT_TIER2_TICKS, DRIFT_TIER3_TICKS, WATER_DEPTH, WATER_DRAG, WATER_RESET_TICKS,
    driftTier, inWater
} from './gameplay.js';

// Steepest ground a car is placed on along its slope; steeper it stands level
const PLACE_SLOPE_MAX = 1;
// Idle speed of a car that was just placed (1/min)
const IDLE_RPM = 800;

function clamp(value: number, min: number, max: number): number {
    return value < min ? min : value > max ? max : value;
}

// An input axis clamped to its range; NaN and non-numbers count as 0, so a
// broken input cannot poison the sim (and through contacts every other car)
function inputAxis(value: number, min: number, max: number): number {
    return Number.isFinite(value) ? clamp(value, min, max) : 0;
}

export function createSimCar(id: string, classId: CarClassId, profile: AssistProfile = 'standard'): SimCar {
    const base = createVehicleParams(classId, profile);
    return {
        id,
        state: createVehicleState(),
        input: createVehicleInput(),
        base,
        params: { ...base },
        mods: createVehicleModifiers(),
        kinematic: false,
        contactScale: 1,
        events: createStepEvents(),
        wheels: createWheelContacts(),
        rig: createRig(),
        contactDv: 0,
        contactDw: 0,
        boostPadCooldown: 0,
        lastBoostPadId: '',
        lastRoad: ROAD_UNKNOWN,
        lastTickX: NaN,
        lastTickZ: NaN
    };
}

// At rest on the ground under it, leaning with the slope, engine idling
function standOnGround(s: VehicleState, world: SimWorld): void {
    s.vx = s.vy = s.vz = 0;
    s.yawRate = s.pitchRate = s.rollRate = 0;
    s.wFL = s.wFR = s.wRL = s.wRR = 0;
    s.rpm = IDLE_RPM;
    s.gear = 1;
    s.shiftTicks = 0;
    s.skid = 0;
    s.steerAngle = 0;
    s.grounded = true;
    s.airTicks = 0;
    s.overTicks = 0;
    groundAt(world, null, s.x, s.z);
    s.y = ground[0];
    const sin = Math.sin(s.yaw), cos = Math.cos(s.yaw);
    // Slope along the heading and to the left
    const ahead = ground[1] * sin + ground[2] * cos, left = ground[1] * cos - ground[2] * sin;
    if (!(ahead * ahead + left * left <= PLACE_SLOPE_MAX * PLACE_SLOPE_MAX) || (ahead === 0 && left === 0)) {
        s.pitch = s.roll = 0;
        return;
    }
    s.pitch = -Math.atan(ahead);
    s.roll = Math.atan(left * Math.cos(s.pitch));
}

// Puts a car at rest on the ground at (x, z), e.g. at spawn. Unlike
// resetVehicle it neither pushes out of colliders nor starts a contact ghost.
export function placeVehicle(s: VehicleState, world: SimWorld, x: number, z: number, yaw: number): void {
    s.x = x;
    s.z = z;
    s.yaw = yaw;
    standOnGround(s, world);
}

const FRESH_STATE = createVehicleState();

/**
 * A fresh car at (x, z) facing yaw, at rest on the ground, as the server
 * spawns and respawns cars (docs/phase-1b-design.md, 5.5): every filter,
 * counter and the boost start over, the contact ghost of a reset keeps it
 * from knocking a car away that stands there. Client and server call it
 * for the same tick, so the prediction starts from the server's state.
 */
export function spawnVehicle(s: VehicleState, world: SimWorld, x: number, z: number, yaw: number): void {
    Object.assign(s, FRESH_STATE);
    placeVehicle(s, world, x, z, yaw);
    s.ghostTicks = T.RESET_GHOST_TICKS;
}

// Reset (docs/phase-1a-design.md, 6.7): stop, stand on the wheels, get out
// of any building and ghost other cars for two seconds. The yaw stays.
export function resetVehicle(s: VehicleState, p: VehicleParams, world: SimWorld): void {
    s.waterTicks = 0;
    s.driftTicks = s.driftLowTicks = 0;
    s.boosting = false;
    s.draft = 0;
    standOnGround(s, world);
    pushOutOfColliders(s, p, world, 8);
    standOnGround(s, world);
    s.ghostTicks = T.RESET_GHOST_TICKS;
    s.ghostExit = 0;
}

/**
 * Start of a tick: input, reset, steering, gears and everything that holds
 * for all substeps. A car that is reset stays where it was put.
 */
export function beginTick(car: SimCar, world: SimWorld): void {
    const s = car.state, p = car.params, input = car.input, ev = car.events, rig = car.rig;
    rig.steer = inputAxis(input.steer, -127, 127) / 127;
    rig.throttle = inputAxis(input.throttle, 0, 255) / 255;
    rig.brakePedal = inputAxis(input.brake, 0, 255) / 255;
    const buttons = input.buttons | 0;
    rig.handbrake = (buttons & BTN_HANDBRAKE) !== 0;
    rig.frozen = rig.shoved = rig.hullTouch = false;
    rig.scrape = rig.landing = rig.tilted = 0;
    rig.pl = rig.pu = rig.pf = rig.ql = rig.qu = rig.qf = 0;
    rig.nearCount = -1;
    rig.rampNear = true;
    const stoodOnTop = rig.topCount > 0;
    rig.topCount = 0;

    s.resetHold = (buttons & BTN_RESET) !== 0 ? Math.min(s.resetHold + 1, T.RESET_HOLD_TICKS + 1) : 0;
    const wet = inWater(s, world);
    s.waterTicks = wet ? Math.min(s.waterTicks + 1, TICK_COUNTER_MAX) : 0;
    buildAxes(rig, s);
    loadBody(rig, p, s);
    rig.turnL = rig.turnU = rig.turnF = 0;
    const wedged = rightCar(car);
    if (s.resetHold === T.RESET_HOLD_TICKS || s.waterTicks >= WATER_RESET_TICKS || s.y < world.fallLimit || wedged) {
        // The player's reset goes back onto the road (in a race world onto
        // the racing line); teleports and respawns call resetVehicle directly
        if (world.resetPose) world.resetPose(s, car.lastRoad);
        resetVehicle(s, p, world);
        ev.reset = true;
        rig.frozen = true;
        buildAxes(rig, s);
        loadSprings(rig, p);
        return;
    }

    rig.startX = s.x; rig.startY = s.y; rig.startZ = s.z;
    rig.startYaw = s.yaw; rig.startPitch = s.pitch; rig.startRoll = s.roll;
    rig.startSlow = atRest(s);
    rig.startVy = s.vy; rig.startPitchRate = s.pitchRate; rig.startRollRate = s.rollRate;
    if (wet) {
        const keep = Math.exp(-WATER_DRAG * DT);
        s.vx *= keep; s.vy *= keep; s.vz *= keep;
        s.yawRate *= keep; s.pitchRate *= keep; s.rollRate *= keep;
        s.wFL *= keep; s.wFR *= keep; s.wRL *= keep; s.wRR *= keep;
    }
    gatherNear(car, world);
    loadSprings(rig, p);
    // The last probe holds unless the colliders it may stand on changed
    if (stoodOnTop || rig.topCount > 0) rig.probeX = NaN;
    probeSuspension(car, world);
    rig.airborne = !s.grounded;
    wheelsToRig(rig, s);

    // Surfaces under the wheels
    let calm = 0;
    for (let i = 0; i < 4; i++) {
        const surface = world.surfaceAt(rig.px[i], rig.pz[i]);
        rig.surface[i] = surface;
        rig.grip[i] = T.gripScale * (i < 2 ? p.gripFront : p.gripRear) * surfaceGrip(surface, p);
        rig.rolling[i] = T.ROLL + surfaceRoll(surface, p);
        calm += surfaceYawDamp(surface);
    }
    rig.calm = calm / 4;

    const u = s.vx * rig.fx + s.vy * rig.fy + s.vz * rig.fz;
    const w = s.vx * rig.lx + s.vy * rig.ly + s.vz * rig.lz;
    steerWheels(car, u, w);
    runDrivetrain(car, u, wet);

    if (rig.airborne) {
        ev.surface = ev.surfaceFront = ev.surfaceRear = -1;
        if (s.overTicks < T.RIGHT_AFTER_TICKS) flyControl(rig, s);
        s.airTicks = Math.min(s.airTicks + 1, TICK_COUNTER_MAX);
    } else {
        ev.surface = world.surfaceAt(s.x, s.z);
        ev.surfaceFront = rig.surface[rig.travel[0] > rig.travel[1] ? 0 : 1];
        ev.surfaceRear = rig.surface[rig.travel[2] > rig.travel[3] ? 2 : 3];
    }
    rig.hullNear = hullNearGround(car, world);
}

function atRest(s: VehicleState): boolean {
    const v = T.REST_SPEED;
    return s.vx < v && s.vx > -v && s.vy < v && s.vy > -v && s.vz < v && s.vz > -v
        && s.yawRate < v && s.yawRate > -v && s.pitchRate < v && s.pitchRate > -v && s.rollRate < v && s.rollRate > -v;
}

// Not at the turning point of a swing on its springs, where it is slow too
function settled(rig: Rig, s: VehicleState): boolean {
    const most = T.REST_SPEED / 8;
    const dy = s.vy - rig.startVy, dp = s.pitchRate - rig.startPitchRate, dr = s.rollRate - rig.startRollRate;
    return dy < most && dy > -most && dp < most && dp > -most && dr < most && dr > -most;
}

/** Forces, wheels and motion of one car for SUB_DT; walls and other cars follow in world.ts. */
export function substep(car: SimCar, world: SimWorld): void {
    const rig = car.rig;
    if (rig.frozen) return;
    const s = car.state, p = car.params, dt = SUB_DT;
    syncAxes(rig, s);
    enterBody(rig, s);
    const carried = pushSprings(rig, p.cgHeight, dt);
    if (rig.airborne && carried > 0) rig.landing = Math.max(rig.landing, touchdownSpeed(rig, s));
    pushAir(rig, dt, carried > 0);
    if (rig.airborne ? carried === 0 : s.overTicks > 0) {
        rig.wl += rig.turnL * dt;
        rig.wu += rig.turnU * dt;
        rig.wf += rig.turnF * dt;
    }
    stopSprings(rig, p.cgHeight, dt);
    const lateral = pushTires(rig, p);
    if (carried > 1) rig.wu += stabilityYaw(rig, p, lateral, rig.calm) * dt;
    if (rig.hullNear) pushHull(car, world, dt);
    const most = T.R_MAX;
    rig.wl = clamp(rig.wl, -most, most);
    rig.wu = clamp(rig.wu, -most, most);
    rig.wf = clamp(rig.wf, -most, most);
    leaveBody(rig, s);
    const v2 = s.vx * s.vx + s.vz * s.vz;
    if (v2 > V_SAFE * V_SAFE) {
        const k = V_SAFE / Math.sqrt(v2);
        s.vx *= k;
        s.vz *= k;
    }
    moveBody(car, dt);
}

/** End of the physics of a tick: ground contact, standing still and the numbers others read. */
export function endTick(car: SimCar, world: SimWorld): void {
    const s = car.state, rig = car.rig, ev = car.events;
    if (rig.frozen) return;
    wheelsToState(rig, s);
    // Under the ground (a cliff, a heavy fall onto the roof): back on top
    if (rig.uy < 0.5 || rig.hullTouch) {
        if (keepAboveGround(car, world)) probeSuspension(car, world);
    }
    const still = !rig.airborne && !rig.shoved && rig.startSlow && rig.driveFront === 0 && rig.driveRear === 0
        && s.overTicks === 0 && atRest(s) && settled(rig, s);
    if (still) {
        s.x = rig.startX; s.y = rig.startY; s.z = rig.startZ;
        s.yaw = rig.startYaw; s.pitch = rig.startPitch; s.roll = rig.startRoll;
        s.vx = s.vy = s.vz = s.yawRate = s.pitchRate = s.rollRate = 0;
        s.wFL = s.wFR = s.wRL = s.wRR = 0;
        buildAxes(rig, s);
        probeSuspension(car, world);
    }
    let contact = false;
    for (let i = 0; i < 4; i++) if (rig.facing[i] !== 0 && rig.travel[i] >= -rig.travelMax) contact = true;
    s.grounded = contact;
    if (contact) s.airTicks = 0;
    // The wheels only just reached the ground: the springs push from the next tick on
    if (contact && rig.airborne && rig.landing === 0) rig.landing = touchdownSpeed(rig, s);
    s.skid = still ? 0 : skidOf(rig);
    ev.landedImpact = rig.landing;
    ev.scrape = rig.scrape;
}

/** SimCar.wheels from the rig after the tick (the geometry of wheels.ts). */
export function reportWheels(car: SimCar, world: SimWorld): void {
    const rig = car.rig, scale = car.state.scale;
    buildAxes(rig, car.state);
    probeSuspension(car, world);
    for (let i = 0; i < 4; i++) {
        const wheel = car.wheels[i];
        const max = car.params.suspTravel;
        const down = rig.facing[i] !== 0;
        const wanted = down ? rig.travel[i] : -max;
        const travel = wanted > max ? max : wanted < -max ? -max : wanted;
        const along = (i < 2 ? rig.front : rig.rear) * scale, side = ((i & 1) === 0 ? rig.half : -rig.half) * scale;
        wheel.contact = down && wanted >= -max;
        wheel.travel = travel * scale;
        wheel.x = rig.px[i] + rig.ux * travel * scale;
        wheel.y = car.state.y + rig.ly * side + rig.fy * along + rig.uy * travel * scale;
        wheel.z = rig.pz[i] + rig.uz * travel * scale;
        wheel.load = wheel.contact ? rig.load[i] : 0;
        wheel.slip = wheel.contact ? rig.slip[i] : 0;
        wheel.surface = wheel.contact ? world.surfaceAt(wheel.x, wheel.z) : -1;
    }
}
