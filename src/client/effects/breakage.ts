import * as THREE from 'three';
import { kickActiveChaseCamera } from '../camera/ChaseCamera.js';
import { forEachRemoteCar, type RemoteCar } from '../net/remotes.js';
import type { VehicleParams } from '../../shared/sim/types.js';
import { state } from '../state.js';
import type { CarPose } from '../vehicle/carPose.js';
import type { BreakerCar, BreakEvent } from '../world/breakables.js';
import { pressBushes } from '../world/bushes.js';
import type { MapWorld } from '../world/mapWorld.js';
import { distanceLevel, HEARD_WITHIN } from './carSounds.js';
import { createPuff, puffPool, resetPuff, SPRITE } from './puffs.js';
import { carSounds } from './sounds.js';
import type { HitName } from './synth.js';

// The cars that break fences, mailboxes and small things (world/breakables.ts):
// the own one and every other car on screen, each frame as it is drawn, and
// what is heard and seen when something breaks. The sim knows nothing of it.

const cars: BreakerCar[] = [];
let count = 0;

function addCar(look: CarPose, params: VehicleParams, vx: number, vz: number, own: boolean): void {
    let car = cars[count];
    if (!car) cars.push(car = { x: 0, y: 0, z: 0, yaw: 0, vx: 0, vz: 0, halfLength: 0, halfWidth: 0, height: 0, own: false });
    count++;
    const { scale, yaw } = look;
    // The pose lies under the centre of gravity, the body round the middle of the axles
    const ahead = params.wheelbase * (params.cgFront - 0.5) * scale;
    car.x = look.position.x + Math.sin(yaw) * ahead;
    car.y = look.position.y;
    car.z = look.position.z + Math.cos(yaw) * ahead;
    car.yaw = yaw;
    car.vx = vx;
    car.vz = vz;
    car.halfLength = params.bodyLength / 2 * scale;
    car.halfWidth = params.bodyWidth / 2 * scale;
    car.height = params.bodyHeight * scale;
    car.own = own;
}

const addRemote = (car: RemoteCar) => addCar(car.look, car.params, car.vx, car.vz, false);

const puff = createPuff();
const between = (a: number, b: number) => a + Math.random() * (b - a);

// Fresh breaks are pale
const WOOD = [0.6, 0.43, 0.26], TIN = [0.2, 0.22, 0.24], LEAF = [0.11, 0.15, 0.045], CLOTH = [0.75, 0.68, 0.56];
const LOOK: Record<BreakEvent['kind'], { sound: HitName; level: number; bits: number; color: readonly number[] }> = {
    post: { sound: 'wood', level: 0.5, bits: 14, color: WOOD },
    rail: { sound: 'wood', level: 0.42, bits: 14, color: WOOD },
    mailbox: { sound: 'tin', level: 0.5, bits: 6, color: TIN },
    pallet: { sound: 'wood', level: 0.45, bits: 9, color: WOOD },
    sunshade: { sound: 'knock', level: 0.35, bits: 4, color: CLOTH },
    net: { sound: 'knock', level: 0.3, bits: 0, color: CLOTH },
    bush: { sound: 'rustle', level: 0.22, bits: 9, color: LEAF }
};

// Splinters or leaves, and a little dust off the wood
function bits(event: Readonly<BreakEvent>, look: { bits: number; color: readonly number[] }, ground: number): void {
    const pool = puffPool(), leaves = event.kind === 'bush';
    const force = Math.min(1, event.speed / 20);
    for (let n = Math.round(look.bits * (0.4 + 0.6 * force)); n > 0; n--) {
        resetPuff(puff);
        // Up and off to the sides, slower than the car: past it, not along with it
        const shade = between(0.6, 1.25), carry = between(0.15, 0.8), side = between(-1, 1);
        const across = (side + Math.sign(side) * 0.5) * (1.6 + 3 * force) / Math.max(1, event.speed);
        // In front of the body
        puff.x = event.x + event.vz * across * 0.25 + event.vx * 0.03 + between(-0.2, 0.2);
        puff.y = event.y + between(-0.3, 0.6);
        puff.z = event.z - event.vx * across * 0.25 + event.vz * 0.03 + between(-0.2, 0.2);
        puff.vx = event.vx * carry + event.vz * across;
        puff.vz = event.vz * carry - event.vx * across;
        puff.vy = between(1, 3 + 2.5 * force);
        puff.drag = leaves ? 2.4 : 0.5;
        puff.gravity = leaves ? 3.5 : 9.8;
        puff.spin = between(-14, 14);
        // The blade fills a tenth of its sprite's width; every third one is a handful of crumbs
        const crumbs = n % 3 === 0;
        puff.size = puff.endSize = crumbs ? between(0.25, 0.5) : leaves ? between(0.25, 0.45) : between(0.25, 0.55);
        puff.life = leaves ? between(0.8, 1.6) : between(0.7, 1.4);
        puff.alpha = 1;
        puff.fadeIn = 0;
        puff.sprite = crumbs ? SPRITE.clods : SPRITE.blade;
        puff.bounce = 0.25;
        puff.ground = ground;
        puff.r = look.color[0] * shade; puff.g = look.color[1] * shade; puff.b = look.color[2] * shade;
        pool.add(puff);
    }
    if (look.color !== WOOD) return;
    for (let n = 0; n < 2; n++) {
        resetPuff(puff);
        puff.x = event.x;
        puff.y = event.y;
        puff.z = event.z;
        puff.vx = event.vx * 0.2 + between(-1, 1);
        puff.vz = event.vz * 0.2 + between(-1, 1);
        puff.vy = 0.5;
        puff.size = 0.4;
        puff.endSize = 1.5 + force;
        puff.life = between(0.5, 0.9);
        puff.alpha = 0.16 + 0.14 * force;
        puff.spin = between(-1, 1);
        puff.sprite = n ? SPRITE.cloudA : SPRITE.cloudB;
        puff.r = 0.5; puff.g = 0.42; puff.b = 0.32;
        puff.ground = ground;
        pool.add(puff);
    }
}

// Seconds until the next sound and the next jolt: a car along a fence breaks a dozen bays a second
let soundIn = 0, kickIn = 0;
// Share of full loudness: each break right after another is quieter, so a
// row of bays clatters instead of ticking like a clock; back in a second
let fresh = 1;
const TIRED = 0.72, REST_PER_SECOND = 0.9;

function broken(event: Readonly<BreakEvent>): void {
    const camera = state.camera;
    if (!camera) return;
    const look = LOOK[event.kind];
    const distance = Math.hypot(event.x - camera.position.x, event.y - camera.position.y, event.z - camera.position.z);
    const force = Math.min(1, event.speed / 20);
    if (event.broken && distance < HEARD_WITHIN * 1.5) bits(event, look, event.y - 1.2);
    if (soundIn <= 0 && distance < HEARD_WITHIN) {
        const level = look.level * (event.broken ? 0.45 + 0.55 * force : 0.25) * (event.own ? 1 : distanceLevel(distance));
        if (level > 0.01) {
            carSounds()?.hit(look.sound, level * fresh * between(0.6, 1), between(0.75, 1.3) * (event.broken ? 1 : 0.8));
            fresh *= TIRED;
            soundIn = between(0.05, 0.16);
        }
    }
    if (event.own && event.broken && event.kind !== 'bush' && kickIn <= 0) {
        kickActiveChaseCamera(0.02 + 0.04 * force);
        kickIn = 0.12;
    }
}

/** One frame: the cars through the world's breakable things. */
export function updateBreakage(world: MapWorld, dt: number, camera: THREE.Camera): void {
    soundIn -= dt;
    kickIn -= dt;
    fresh = Math.min(1, fresh + REST_PER_SECOND * dt);
    count = 0;
    const own = state.bulli, vehicle = own?.vehicle;
    if (vehicle && !state.inMenu && !state.dead && own.bodyGroup.visible) {
        const s = vehicle.car.state;
        addCar(vehicle.look, vehicle.car.params, s.vx, s.vz, true);
        pressBushes(cars[0]);
    } else pressBushes(null);
    forEachRemoteCar(addRemote);
    world.breakables.onBreak = broken;
    world.breakables.update(dt, cars, count, camera);
}
