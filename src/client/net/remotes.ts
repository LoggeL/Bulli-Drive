import * as THREE from 'three';
import {
    CAR_BOOSTING, CAR_GHOST, CAR_IDLE, CAR_MEGA, CAR_RACE_GHOST, CAR_RESPAWN_SHIELD, CAR_SHIELD, CAR_TURBO, type Snapshot
} from '../../shared/net/codec.js';
import { AdaptiveDelay, createRemotePose, RemoteTrack, type RemotePose } from '../../shared/net/interpolation.js';
import type { PredictedRemote } from '../../shared/net/prediction.js';
import type { Bulli } from '../entities/Bulli.js';
import type { CarModel } from '../vehicle/CarModel.js';
import { state } from '../state.js';
import { createVehicleParams, isCarClassId } from '../../shared/sim/vehicleClasses.js';
import type { CarClassId, VehicleInput, VehicleParams, WheelContact } from '../../shared/sim/types.js';
import { CarPose, driveLook, estimateWheelSpeeds } from '../vehicle/carPose.js';
import { currentSimWorld } from '../vehicle/simWorldClient.js';
import { netDriver } from './netDriver.js';

// Remote cars on screen (docs/phase-1b-design.md, 8.6): far ones follow
// their snapshots 100 ms in the past (Hermite, a short extrapolation), the
// ones in the contact set show their predicted pose, so a bump looks the
// way it feels. Entering and leaving the contact set blends over 300 ms.
// Corrections of either fade out as render offsets (shared/net).
// Idle cars turn grey with "ZZZ" (the flag replaces the old AFK guess).

const BLEND_MS = 300;
// A car missing from the snapshots this long is hidden (dead, gone)
const MISSING_HIDE_TICKS = 30;

interface RemoteView {
    track: RemoteTrack;
    // 0 = interpolated, 1 = predicted (contact set)
    blend: number;
    flags: number;
    idleShown: boolean;
    dead: boolean;
    lastSeenTick: number;
    // The car on screen, null before its first pose
    car: RemoteCar | null;
}

/** A remote car as it is on screen: for its effects and its sound. */
export interface RemoteCar {
    id: string;
    classId: CarClassId;
    model: CarModel;
    look: CarPose;
    params: VehicleParams;
    // The wheels over the ground (sim/wheels.ts); slip from the car's skid
    wheels: readonly WheelContact[];
    // Velocity (m/s), speed along the heading, drivetrain of the last snapshot
    vx: number; vy: number; vz: number;
    speed: number;
    rpm: number;
    gear: number;
    skid: number;
    throttle: number;
    boosting: boolean;
    // Drawn this frame
    visible: boolean;
}

const views = new Map<string, RemoteView>();
const pose: RemotePose = createRemotePose();
const placed = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0, scale: 1 };
const NO_INPUT: VehicleInput = { steer: 0, throttle: 0, brake: 0, buttons: 0 };
const lamps = { braking: false, reversing: false };
const predictedLooks = new Map<CarClassId, CarPose>();
const delay = new AdaptiveDelay();

function viewOf(id: string): RemoteView {
    let view = views.get(id);
    if (!view) {
        view = { track: new RemoteTrack(), blend: 0, flags: 0, idleShown: false, dead: false, lastSeenTick: -1, car: null };
        views.set(id, view);
    }
    return view;
}

// The car of a view; another class (setCar) starts a new one
function carOf(view: RemoteView, id: string, remote: Bulli): RemoteCar {
    const classId: CarClassId = isCarClassId(remote.carType) ? remote.carType : 'bulli';
    if (view.car?.classId !== classId) {
        const params = createVehicleParams(classId);
        view.car = {
            id, classId, model: remote.model, params, look: new CarPose(classId, params), wheels: [],
            vx: 0, vy: 0, vz: 0, speed: 0, rpm: 0, gear: 1, skid: 0, throttle: 0, boosting: false, visible: false
        };
    }
    view.car!.model = remote.model;
    return view.car!;
}

// Scratch pose for the predicted side of the blend
function predictedLook(car: RemoteCar): CarPose {
    let look = predictedLooks.get(car.classId);
    if (!look) predictedLooks.set(car.classId, look = new CarPose(car.classId, car.params));
    return look;
}

/** Every remote car on screen (effects and sounds of the frame). */
export function forEachRemoteCar(visit: (car: RemoteCar) => void): void {
    for (const view of views.values()) if (view.car?.visible) visit(view.car);
}

export function forgetRemote(id: string): void {
    views.delete(id);
}

export function clearRemoteViews(): void {
    views.clear();
}

/** The car is dead (hidden) or back (a respawn: no blending from the old spot). */
export function setRemoteDead(id: string, dead: boolean): void {
    const view = viewOf(id);
    view.dead = dead;
    if (!dead) {
        view.track.clear();
        view.car?.look.reset();
    }
    const remote = state.remotePlayers[id] as unknown as Bulli | undefined;
    if (remote) remote.bodyGroup.visible = !dead;
}

/** Every car of a snapshot into its sample buffer. */
export function noteSnapshotCars(snap: Snapshot): void {
    for (const car of snap.cars) {
        const id = netDriver.idForSlot(car.slot);
        if (!id || id === state.myId) continue;
        const view = viewOf(id);
        view.track.push(snap.serverTick, car);
        view.flags = car.flags;
        view.lastSeenTick = snap.serverTick;
    }
}

function predictedById(id: string): PredictedRemote | null {
    const prediction = netDriver.prediction;
    if (!prediction) return null;
    for (const remote of prediction.remotes.values()) if (remote.id === id) return remote;
    return null;
}

function setIdleLook(remote: Bulli, idle: boolean): void {
    // Grey car: the model's own material copies, never shared ones
    remote.setAfkVisual(idle);
    const tag = remote.nametag;
    if (!tag) return;
    tag.style.opacity = idle ? '0.4' : '';
    const badge = tag.querySelector('.afk-badge');
    if (idle && !badge) {
        const nameEl = tag.querySelector('.nametag-name');
        const span = document.createElement('span');
        span.className = 'afk-badge';
        span.textContent = ' ZZZ';
        nameEl?.appendChild(span);
    } else if (!idle && badge) {
        badge.remove();
    }
}

/**
 * Poses every remote car for this frame. alpha: how far the local car's
 * next tick has come (the predicted remotes are interpolated with it).
 */
export function updateRemoteCars(dt: number, now: number, alpha: number): void {
    const renderTick = netDriver.clock.ready ? netDriver.clock.serverTickAt(now) - delay.delay : -1;
    let anyExtrapolated = false;
    const step = Math.max(0, dt) * 1000 / BLEND_MS;
    const world = currentSimWorld(), eye = state.camera?.position;
    for (const id in state.remotePlayers) {
        const remote = state.remotePlayers[id] as unknown as Bulli;
        const view = viewOf(id);
        if (view.car) view.car.visible = false;
        if (view.dead) {
            remote.bodyGroup.visible = false;
            continue;
        }
        if (!view.track.newest || renderTick < 0) continue;
        const newestTick = view.track.newest.tick;
        const missing = netDriver.prediction ? netDriver.prediction.lastSnapshotTick - newestTick : 0;
        remote.bodyGroup.visible = missing < MISSING_HIDE_TICKS;
        view.track.decay(dt * 1000);
        if (!view.track.sample(renderTick, pose)) continue;
        if (pose.extrapolated) anyExtrapolated = true;

        const predicted = predictedById(id);
        view.blend = predicted ? Math.min(1, view.blend + step) : Math.max(0, view.blend - step);
        if (view.track.teleported) {
            view.track.teleported = false;
            view.blend = predicted ? 1 : 0;
            view.car?.look.reset();
        }
        const car = carOf(view, id, remote);
        const look = car.look;
        const sample = pose.car;
        const input = sample?.input ?? NO_INPUT;
        const scale = sample?.scale ?? 1;
        placed.x = pose.x; placed.y = pose.y; placed.z = pose.z;
        placed.yaw = pose.yaw; placed.pitch = pose.pitch; placed.roll = pose.roll;
        placed.scale = Number.isFinite(scale) ? Math.max(0.5, Math.min(4, scale)) : 1;
        look.fromPose(placed);
        look.steer = sample?.steerAngle ?? 0;
        car.speed = pose.speed;
        car.vx = sample?.vx ?? 0;
        car.vy = pose.vy;
        car.vz = sample?.vz ?? 0;
        car.rpm = sample?.rpm ?? 0;
        car.gear = sample?.gear ?? 1;
        car.skid = sample?.skid ?? 0;
        if (predicted && view.blend > 0) {
            // The predicted pose plus its own offset from the snapshots
            const s = predicted.car.state;
            const ahead = predictedLook(car);
            ahead.fromTicks(predicted.prev, s, alpha, predicted.offset);
            look.blend(ahead, view.blend);
            look.scale = ahead.scale;
            look.steer = ahead.steer;
            car.speed = s.vx * Math.sin(s.yaw) + s.vz * Math.cos(s.yaw);
            if (view.blend >= 0.5) {
                car.vx = s.vx;
                car.vy = s.vy;
                car.vz = s.vz;
                car.rpm = s.rpm;
                car.gear = s.gear;
                car.skid = s.skid;
            }
        }
        car.throttle = input.throttle / 255;
        car.boosting = (view.flags & CAR_BOOSTING) !== 0;
        // Traffic far off is not drawn on phones (net/trafficCars.ts)
        car.visible = remote.bodyGroup.visible && remote.group.visible;
        // The wheels stand where the ground is under this pose
        car.wheels = look.probe(car.params, world);
        for (const wheel of car.wheels) (wheel as WheelContact).slip = wheel.contact ? car.skid / 255 : 0;
        estimateWheelSpeeds(car.speed, car.skid, input, car.params, look.scale, look.wheelSpeed);
        remote.rideKerbs(look, world, dt, car.visible && eye ? eye.distanceTo(look.position) : Infinity);
        remote.setPose(look);
        remote.angle = look.yaw;
        remote.speed = car.speed / 60;
        driveLook(car.speed, input, car.gear, look.airHeight === 0, lamps);
        remote.setDriveState(car.speed, look.steer, lamps.braking, lamps.reversing);

        // Powerup looks and the idle grey from the flags
        const flags = view.flags;
        // A race ghost (wrong way, finished, DNF) looks like the Ghost powerup
        remote.powerups.ghost.active = (flags & (CAR_GHOST | CAR_RACE_GHOST)) !== 0;
        remote.powerups.shield.active = (flags & (CAR_SHIELD | CAR_RESPAWN_SHIELD)) !== 0;
        remote.powerups.size.active = (flags & CAR_MEGA) !== 0;
        remote.powerups.speed.active = (flags & CAR_TURBO) !== 0;
        const idle = (flags & CAR_IDLE) !== 0;
        if (idle !== view.idleShown) {
            view.idleShown = idle;
            setIdleLook(remote, idle);
        }
    }
    delay.frame(dt * 1000, anyExtrapolated);
}

/** The car flags of a remote car from its latest snapshot (0 before one). */
export function remoteFlags(id: string): number {
    return views.get(id)?.flags ?? 0;
}
