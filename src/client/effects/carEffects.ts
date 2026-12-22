import type { SimWorld } from '../../shared/world/colliders.js';
import { forEachRemoteCar, type RemoteCar } from '../net/remotes.js';
import { lightingTier } from '../render/lighting.js';
import { state } from '../state.js';
import { liveCarModels } from '../vehicle/CarModel.js';
import { currentSimWorld } from '../vehicle/simWorldClient.js';
import { drawLampGlow } from './lampGlow.js';
import { puffPool, updatePuffs } from './puffs.js';
import { CarEffects, type EffectCar } from './tyreEffects.js';
import { clearTyreMarks, updateTyreMarks } from './tyreMarks.js';

// The effects of every car on screen, once per frame after the cars are
// posed: the own car's are fed by its driver (vehicle/v2Driver.ts), the
// others' here, the fewer the farther away.

// Full effects up to near, none from far on (m)
const NEAR = 45;
const FAR = { desktop: 170, mobile: 90, software: 45 } as const;
// The nearest cars only, however many are around
const MOST = { desktop: 10, mobile: 5, software: 2 } as const;

interface RemoteEffects { effects: CarEffects; distance: number; seen: number; car: RemoteCar }
const remotes = new Map<string, RemoteEffects>();
const near: RemoteEffects[] = [];
let frame = 0;
let ground: SimWorld | null = null;

/** Share of the effects a car this far from the camera gets (0 = none). */
export function effectDetail(distance: number, far: number): number {
    if (distance >= far) return 0;
    return distance <= NEAR ? 1 : 1 - 0.75 * (distance - NEAR) / (far - NEAR);
}

const asEffectCar: EffectCar = {
    model: null!, look: null!, wheels: [], wheelRadius: 0.35, vx: 0, vz: 0, throttle: 0, boosting: false
};

function collect(car: RemoteCar): void {
    let entry = remotes.get(car.id);
    if (!entry) remotes.set(car.id, entry = { effects: new CarEffects(), distance: 0, seen: 0, car });
    const eye = state.camera!.position, at = car.look.position;
    entry.distance = Math.hypot(eye.x - at.x, eye.y - at.y, eye.z - at.z);
    entry.seen = frame;
    entry.car = car;
    near.push(entry);
}

const byDistance = (a: RemoteEffects, b: RemoteEffects) => a.distance - b.distance;

/** Everything the tyres and engines throw up and leave behind moves on by dt (s). */
export function updateCarEffects(dt: number): void {
    const world = currentSimWorld();
    if (world !== ground) {
        // Another map: its ground carries no marks yet
        if (ground) clearTyreMarks();
        ground = world;
    }
    if (state.camera && dt > 0) {
        const tier = lightingTier();
        frame++;
        near.length = 0;
        forEachRemoteCar(collect);
        near.sort(byDistance);
        for (let i = 0; i < near.length; i++) {
            const { effects, distance, car } = near[i];
            const detail = i < MOST[tier] ? effectDetail(distance, FAR[tier]) : 0;
            asEffectCar.model = car.model;
            asEffectCar.look = car.look;
            asEffectCar.wheels = car.wheels;
            asEffectCar.wheelRadius = car.params.wheelRadius;
            asEffectCar.vx = car.vx;
            asEffectCar.vz = car.vz;
            asEffectCar.throttle = car.throttle;
            asEffectCar.boosting = car.boosting;
            effects.update(dt, asEffectCar, world, detail);
        }
        for (const [id, entry] of remotes) {
            if (entry.seen === frame) continue;
            entry.effects.stop();
            // Gone for good (left the room)
            if (!state.remotePlayers[id]) remotes.delete(id);
        }
    }
    if (state.camera) drawLampGlow(puffPool(), liveCarModels(), state.camera.position);
    updateTyreMarks(dt);
    updatePuffs(dt);
}
