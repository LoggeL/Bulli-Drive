import * as THREE from 'three';
import { createVehicleParams } from '../../shared/sim/vehicleClasses.js';
import type { CarClassId } from '../../shared/sim/types.js';
import { forEachRemoteCar, type RemoteCar } from '../net/remotes.js';
import { raceClient } from '../race/RaceClient.js';
import { state } from '../state.js';
import type { LocalVehicle } from '../vehicle/LocalVehicle.js';
import { redlineOf } from '../vehicle/redline.js';
import { kerbSound, type Listener, type OtherCarSound, type OwnCarSound } from './carSounds.js';
import { carSounds } from './sounds.js';

// Hands the cars of the frame to their sounds (effects/carSounds.ts): the
// events of the own car as they happen (vehicle/v2Driver.ts), and once per
// frame, after the cars and the camera have moved, how all of them drive.

const CLASSES: readonly CarClassId[] = ['bulli', 'pickup', 'sport', 'beetle', 'jeep'];
// Two blows within this time (s) are one, unless the second is harder
const SAME_BLOW_S = 0.15;
// Kerbs: one thump in this time (s). Front and rear axle at 60 km/h are
// 0.15 s apart and still two
const KERB_PAUSE_S = 0.12;

const own: OwnCarSound = {
    classId: 'bulli', redline: 5000, rpm: 0, throttle: 0, shifting: false, boosting: false, speed: 0, skid: 0, wheels: [], scraping: 0
};
const others: OtherCarSound[] = [];
const pool: OtherCarSound[] = [];
const ear: Listener = { x: 0, y: 0, z: 0, rightX: 1, rightZ: 0, vx: 0, vz: 0 };
const right = new THREE.Vector3();
let scraping = 0;
let sinceBlow = Infinity;
let lastBlow = 0;
let sinceKerb = Infinity;

/** Computes the engines before they are needed: the chosen car's at once, the others' bit by bit. */
export async function prepareCarSounds(classId: CarClassId): Promise<void> {
    const sounds = carSounds();
    if (!sounds) return;
    const redline = (id: CarClassId) => redlineOf(id, createVehicleParams(id));
    await sounds.prepare(classId, redline(classId), false);
    void (async () => {
        for (const id of CLASSES) if (id !== classId) await sounds.prepare(id, redline(id), true);
    })();
}

/** The own car's hits, landings and gear changes of a frame. */
export function playCarEvents(vehicle: LocalVehicle): void {
    const { events: ev } = vehicle;
    const s = vehicle.car.state;
    const sounds = carSounds();
    // Rubbing along a wall counts like the road under the sills
    scraping = Math.max(ev.scrape, s.wallTicks < 2 ? Math.hypot(s.vx, s.vz) * 0.6 : 0);
    if (!sounds) return;
    const blow = Math.max(ev.wallImpact, ev.carImpact);
    if (blow > 0 && (sinceBlow > SAME_BLOW_S || blow > lastBlow * 1.5)) {
        sounds.impact(blow);
        sinceBlow = 0;
        lastBlow = blow;
    }
    if (ev.landedImpact > 1.5) sounds.hit('thump', Math.min(0.8, ev.landedImpact * 0.07), Math.max(0.7, 1.05 - ev.landedImpact * 0.03));
    const kerb = sinceKerb > KERB_PAUSE_S ? kerbSound(ev.kerb) : null;
    if (kerb) {
        sounds.hit(kerb.name, kerb.level, kerb.rate);
        sinceKerb = 0;
    }
    if (ev.gearShift >= 0) sounds.hit('shift', 0.1);
}

function collect(car: RemoteCar): void {
    if (!car.visible) return;
    const at = pool[others.length] ??= {} as OtherCarSound;
    at.id = car.id;
    at.classId = car.classId;
    at.redline = redlineOf(car.classId, car.params);
    at.rpm = car.rpm;
    at.throttle = car.throttle;
    at.speed = car.speed;
    at.skid = car.skid;
    at.wheels = car.wheels;
    at.x = car.look.position.x;
    at.y = car.look.position.y;
    at.z = car.look.position.z;
    at.vx = car.vx;
    at.vz = car.vz;
    others.push(at);
}

/** One frame of all the cars' sounds. */
export function updateCarAudio(dt: number): void {
    const sounds = carSounds();
    if (!sounds || !state.camera || dt <= 0) return;
    sinceBlow += dt;
    sinceKerb += dt;
    if (state.inMenu) {
        sounds.silence();
        return;
    }
    const { x, y, z } = state.camera.position;
    const vx = (x - ear.x) / dt, vz = (z - ear.z) / dt;
    // A cut to another place is no motion
    const cut = vx * vx + vz * vz > 100 * 100;
    ear.vx = cut ? 0 : ear.vx + (vx - ear.vx) * Math.min(1, dt * 6);
    ear.vz = cut ? 0 : ear.vz + (vz - ear.vz) * Math.min(1, dt * 6);
    ear.x = x;
    ear.y = y;
    ear.z = z;
    right.set(1, 0, 0).applyQuaternion(state.camera.quaternion);
    ear.rightX = right.x;
    ear.rightZ = right.z;

    others.length = 0;
    forEachRemoteCar(collect);

    const car = state.bulli;
    const vehicle = car?.vehicle;
    const driving = !!vehicle && !state.dead && !raceClient.spectateTarget();
    if (driving) {
        const { state: s, params, input, wheels } = vehicle.car;
        own.classId = car.carType;
        own.redline = redlineOf(car.carType, params);
        own.rpm = s.rpm;
        own.throttle = (s.gear === 0 ? input.brake : input.throttle) / 255;
        own.shifting = s.shiftTicks > 0;
        own.boosting = s.boosting || car.powerups.speed.active;
        own.speed = Math.hypot(s.vx, s.vz);
        own.skid = s.skid / 255;
        own.wheels = wheels;
        own.scraping = scraping;
    }
    sounds.update(dt, driving ? own : null, others, ear);
}
