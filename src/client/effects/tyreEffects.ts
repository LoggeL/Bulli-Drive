import * as THREE from 'three';
import { SURFACE } from '../../shared/map/types.js';
import { WHEEL_COUNT, type WheelContact } from '../../shared/sim/types.js';
import type { SimWorld } from '../../shared/world/colliders.js';
import { sightLine } from '../camera/occlusion.js';
import { lightingTier } from '../render/lighting.js';
import { WORLD_UNIFORMS } from '../render/look.js';
import type { CarModel } from '../vehicle/CarModel.js';
import type { CarPose } from '../vehicle/carPose.js';
import { drawnGround } from '../world/drawnRoads.js';
import { ROAD_LIFT } from '../world/roadGeometry.js';
import { spawnBoostFlame } from './particles.js';
import { createPuff, puffPool, resetPuff, SPRITE } from './puffs.js';
import { markRing, markTime, WheelTrail, type MarkStyle } from './tyreMarks.js';

// What a car throws up and leaves behind, from what the sim says about each
// wheel (docs/sim-v3-design.md, 2.3): contact, slip, surface, plus the speed
// of the tyre's tread over the ground. Smoke and rubber on the asphalt, dust
// and clods on earth, blades on grass, powder on snow, spray in the water,
// sparks where the body scrapes, a breath of exhaust. The same code for the
// own car and the others.

/** Look of one ground: what flies, what stays on it. Colours linear. */
export interface GroundLook {
    /** Cloud of dust, powder or mist; null = none (tyre smoke instead) */
    cloud: readonly [number, number, number] | null;
    /** How much of it a rolling and a sliding tyre raise (0..1) */
    rolling: number;
    sliding: number;
    /** Bits thrown up: sprite, colour, size (m), how many (1/s at full spray), null = none */
    bits: { sprite: number; color: readonly [number, number, number]; size: number; rate: number } | null;
    /** The trace left behind: share of the ground's colour left in it, strength rolling and sliding */
    mark: { r: number; g: number; b: number; rolling: number; sliding: number } | null;
}

const RUBBER = { r: 0.3, g: 0.29, b: 0.31, rolling: 0, sliding: 0.8 };
const PAVED: GroundLook = { cloud: null, rolling: 0, sliding: 0, bits: null, mark: RUBBER };
export const GROUND_LOOK: readonly GroundLook[] = (() => {
    const looks: GroundLook[] = [];
    looks[SURFACE.asphalt] = PAVED;
    looks[SURFACE.concrete] = PAVED;
    looks[SURFACE.wood] = { ...PAVED, mark: { ...RUBBER, sliding: 0.6 } };
    looks[SURFACE.rock] = { ...PAVED, mark: { ...RUBBER, sliding: 0.55 } };
    looks[SURFACE.gravel] = {
        cloud: [0.5, 0.44, 0.36], rolling: 0.55, sliding: 0.9,
        bits: { sprite: SPRITE.clods, color: [0.26, 0.23, 0.19], size: 0.3, rate: 14 },
        mark: { r: 0.55, g: 0.53, b: 0.5, rolling: 0.25, sliding: 0.75 }
    };
    looks[SURFACE.dirt] = {
        cloud: [0.5, 0.375, 0.26], rolling: 0.7, sliding: 1,
        bits: { sprite: SPRITE.clods, color: [0.2, 0.125, 0.075], size: 0.32, rate: 14 },
        mark: { r: 0.52, g: 0.48, b: 0.44, rolling: 0.35, sliding: 0.85 }
    };
    looks[SURFACE.grass] = {
        cloud: [0.5, 0.42, 0.26], rolling: 0.18, sliding: 0.5,
        bits: { sprite: SPRITE.blade, color: [0.17, 0.23, 0.06], size: 0.2, rate: 60 },
        mark: { r: 0.5, g: 0.47, b: 0.38, rolling: 0.3, sliding: 0.8 }
    };
    looks[SURFACE.sand] = {
        cloud: [0.84, 0.69, 0.5], rolling: 0.65, sliding: 1,
        bits: { sprite: SPRITE.clods, color: [0.5, 0.38, 0.25], size: 0.36, rate: 14 },
        mark: { r: 0.62, g: 0.59, b: 0.55, rolling: 0.5, sliding: 0.9 }
    };
    looks[SURFACE.wetSand] = {
        cloud: [0.62, 0.6, 0.55], rolling: 0.1, sliding: 0.25,
        bits: { sprite: SPRITE.clods, color: [0.22, 0.17, 0.115], size: 0.28, rate: 14 },
        mark: { r: 0.55, g: 0.55, b: 0.56, rolling: 0.55, sliding: 0.9 }
    };
    looks[SURFACE.water] = {
        cloud: [0.86, 0.91, 0.93], rolling: 0.95, sliding: 0.6,
        bits: { sprite: SPRITE.dot, color: [0.72, 0.8, 0.84], size: 0.16, rate: 80 },
        mark: null
    };
    looks[SURFACE.snow] = {
        cloud: [0.86, 0.9, 0.97], rolling: 0.6, sliding: 1,
        bits: { sprite: SPRITE.clods, color: [0.82, 0.87, 0.95], size: 0.34, rate: 14 },
        mark: { r: 0.66, g: 0.71, b: 0.8, rolling: 0.65, sliding: 0.95 }
    };
    looks[SURFACE.ice] = {
        cloud: [0.86, 0.92, 0.98], rolling: 0.04, sliding: 0.3,
        bits: { sprite: SPRITE.dot, color: [0.85, 0.93, 1], size: 0.05, rate: 30 },
        mark: { r: 0.72, g: 0.77, b: 0.82, rolling: 0, sliding: 0.6 }
    };
    return looks;
})();

/** What the effects read of a car. */
export interface EffectCar {
    model: CarModel;
    look: CarPose;
    wheels: readonly WheelContact[];
    /** Radius of the sim's tyre (m, unscaled) */
    wheelRadius: number;
    /** Velocity over the ground (m/s) */
    vx: number;
    vz: number;
    throttle: number;
    boosting: boolean;
}

// From how much slip on the asphalt a tyre smokes and leaves rubber
const SMOKE_FROM = 0.32;
const MARK_FROM = 0.22;

/** Smoke of a tyre on hard ground (0..1) at a slip (0..1) and a sliding speed of its tread (m/s). */
export function smokeOf(slip: number, slide: number): number {
    if (slip <= SMOKE_FROM) return 0;
    return Math.min(1, (slip - SMOKE_FROM) / (1 - SMOKE_FROM)) * Math.min(1, slide / 7);
}

/** Dust of a tyre on loose ground (0..1): the faster it rolls and the harder it digs, the more. */
export function dustOf(look: GroundLook, speed: number, slip: number, slide: number): number {
    const rolling = look.rolling * Math.min(1, Math.max(0, speed - 2.5) / 24);
    const sliding = look.sliding * slip * Math.min(1, slide / 6);
    return Math.min(1, rolling + sliding);
}

/** Strength of the trace a tyre leaves (0 = none). */
export function markOf(look: GroundLook, slip: number, slide: number): number {
    if (!look.mark) return 0;
    const dig = slip > MARK_FROM ? Math.min(1, (slip - MARK_FROM) / 0.5) * Math.min(1, slide / 2.5) : 0;
    return look.mark.rolling + (look.mark.sliding - look.mark.rolling) * dig;
}

const puff = createPuff();
const at = new THREE.Vector3();
const slope = { x: 0, z: 0 };
const corner = new THREE.Vector3();
const edgeStart = new THREE.Vector3();
const edgeEnd = new THREE.Vector3();
// Floor and roof of a body over the ground (m), for where it scrapes
const BODY_FLOOR = 0.25;
const BODY_TOP = 1.6;
const style: MarkStyle = { r: 0, g: 0, b: 0, alpha: 0 };
const between = (a: number, b: number) => a + Math.random() * (b - a);

/** 1 where the sun reaches (x, y, z), 0 in the shadow of a house or a hill. */
export function sunlight(world: SimWorld, x: number, y: number, z: number): number {
    const sun = WORLD_UNIFORMS.uSunDir.value;
    for (let d = 8; d <= 160; d *= 1.8) {
        if (world.terrainHeight(x + sun.x * d, z + sun.z * d) > y + sun.y * d) return 0;
    }
    return sightLine(world, x, y, z, x + sun.x * 120, y + sun.y * 120, z + sun.z * 120) < 1 ? 0 : 1;
}

// The ground a mark is laid on: tyreMarks.ts lifts it onto the asphalt, up
// on a sidewalk it lies a kerb higher
let marked: SimWorld;
const markGround = (x: number, z: number) => Math.max(marked.groundHeight(x, z), drawnGround(marked, x, z) - ROAD_LIFT);
// A tyre that goes up or down a step like this (m) leaves its edge clean
const MARK_STEP_UP = 0.04;

// Width of a tyre's mark (m)
const MARK_WIDTH = 0.17;
// Phones and the software tier get fewer sprites and longer stretches of mark
const DENSITY = { desktop: 1, mobile: 0.5, software: 0.25 } as const;
const MARK_STEP = { desktop: 0.3, mobile: 0.5, software: 0.8 } as const;

/** Everything one car throws up; keeps the open marks and the fractions of sprites due. */
export class CarEffects {
    private readonly trails = [new WheelTrail(), new WheelTrail(), new WheelTrail(), new WheelTrail()];
    private readonly kerbs = [0, 0, 0, 0];
    private readonly due = [0, 0, 0, 0];
    private readonly bitsDue = [0, 0, 0, 0];
    private exhaustDue = 0;
    private flameDue = 0;
    private scrapeDue = 0;
    private lastThrottle = 0;
    private puffOfSmoke = 0;
    private sun = 1;
    private sunTimer = 0;

    /** The car is gone or somewhere else: its marks end. */
    stop(): void {
        for (const trail of this.trails) trail.lift();
    }

    /** One frame. detail: 1 near the camera .. 0 out of sight. */
    update(dt: number, car: EffectCar, world: SimWorld, detail: number): void {
        if (dt <= 0) return;
        if (detail <= 0) {
            this.stop();
            return;
        }
        const { look, model } = car;
        this.sunTimer -= dt;
        if (this.sunTimer <= 0) {
            this.sunTimer = 0.25;
            this.sun = sunlight(world, look.position.x, look.position.y + 1, look.position.z);
        }
        const amount = DENSITY[lightingTier()] * detail;
        const fx = Math.sin(look.yaw), fz = Math.cos(look.yaw);
        // Slope of the ground under the car (left is fz, -fx)
        const ahead = -Math.tan(look.groundPitch), left = Math.tan(look.groundRoll);
        slope.x = fx * ahead + fz * left;
        slope.z = fz * ahead - fx * left;
        const u = car.vx * fx + car.vz * fz, lateral = car.vx * fz - car.vz * fx;
        const speed = Math.hypot(car.vx, car.vz);
        for (let i = 0; i < WHEEL_COUNT; i++) {
            const wheel = car.wheels[i];
            if (!wheel?.contact) {
                this.trails[i].lift();
                continue;
            }
            model.contactPoint(i, at);
            // Under water the spray comes from its surface
            const wet = at.y < world.waterLevel - 0.03;
            const surface = wet ? SURFACE.water : wheel.surface;
            if (wet) at.y = world.waterLevel;
            const ground = GROUND_LOOK[surface] ?? PAVED;
            // The tread over the ground: spinning, locked or sideways
            const spin = look.wheelSpeed[i] * car.wheelRadius * look.scale - u;
            const slide = Math.hypot(spin, lateral);
            this.mark(i, ground, wheel.slip, slide, speed, look.scale, world, detail);
            if (ground.cloud) this.dust(i, ground, dustOf(ground, speed, wheel.slip, slide), dt * amount, car, spin, fx, fz, speed, surface === SURFACE.water);
            else this.smoke(i, smokeOf(wheel.slip, slide), dt * amount, car, spin, fx, fz, look.scale);
        }
        this.exhaust(dt, amount, car, fx, fz, speed);
    }

    private mark(i: number, ground: GroundLook, slip: number, slide: number, speed: number, scale: number, world: SimWorld, detail: number): void {
        const alpha = markOf(ground, slip, slide);
        // In a straight line the front wheels run in the same track as the
        // rear ones; far cars leave only what a slide leaves
        if (alpha < 0.03 || !ground.mark || (slip < MARK_FROM && (i < 2 || detail < 0.6))) {
            this.trails[i].lift();
            return;
        }
        marked = world;
        const kerb = markGround(at.x, at.z) - world.groundHeight(at.x, at.z);
        if (Math.abs(kerb - this.kerbs[i]) > MARK_STEP_UP) this.trails[i].lift();
        this.kerbs[i] = kerb;
        style.r = ground.mark.r;
        style.g = ground.mark.g;
        style.b = ground.mark.b;
        style.alpha = alpha;
        this.trails[i].lay(markRing(), at.x, at.z, MARK_WIDTH * scale, Math.max(MARK_STEP[lightingTier()], speed * 0.028), style, markTime(), markGround);
    }

    private smoke(i: number, heat: number, amount: number, car: EffectCar, spin: number, fx: number, fz: number, scale: number): void {
        if (heat <= 0.02) return;
        this.due[i] += amount * (5 + 22 * heat);
        const pool = puffPool();
        for (let n = 0; this.due[i] >= 1 && n < 3; n++) {
            this.due[i]--;
            resetPuff(puff);
            // A spinning tyre throws it back, a locked one drags it along
            const jet = Math.max(-5, Math.min(5, -spin * 0.3));
            puff.x = at.x - fx * 0.2 + between(-0.12, 0.12);
            puff.y = at.y + 0.12;
            puff.z = at.z - fz * 0.2 + between(-0.12, 0.12);
            puff.vx = car.vx * 0.3 + fx * jet + between(-0.7, 0.7);
            puff.vz = car.vz * 0.3 + fz * jet + between(-0.7, 0.7);
            puff.vy = between(0.25, 0.9);
            puff.drag = 1.7;
            puff.gravity = -0.35;
            puff.spin = between(-0.9, 0.9);
            puff.size = 0.45 * scale;
            puff.endSize = between(2, 3.4) * scale * (0.6 + 0.4 * heat);
            puff.life = between(1.1, 2.3) * (0.65 + 0.35 * heat);
            puff.alpha = 0.16 + 0.3 * heat;
            puff.fadeIn = 0.06;
            puff.sprite = Math.random() < 0.5 ? SPRITE.cloudA : SPRITE.cloudB;
            puff.r = 0.74; puff.g = 0.755; puff.b = 0.79;
            puff.ground = at.y;
            puff.slopeX = slope.x;
            puff.slopeZ = slope.z;
            puff.sun = this.sun;
            pool.add(puff);
        }
    }

    private dust(
        i: number, ground: GroundLook, raised: number, amount: number, car: EffectCar, spin: number, fx: number, fz: number, speed: number, water: boolean
    ): void {
        if (raised <= 0.02) return;
        const pool = puffPool();
        // The rear wheels stir up what the front ones loosened
        const share = i < 2 ? 0.45 : 1;
        this.due[i] += amount * share * (2 + (water ? 30 : 16) * raised);
        const cloud = ground.cloud!;
        const side = i % 2 === 0 ? 1 : -1;
        const jet = Math.max(-6, Math.min(4, -spin * 0.35));
        for (let n = 0; this.due[i] >= 1 && n < 3; n++) {
            this.due[i]--;
            resetPuff(puff);
            const shade = between(0.88, 1.08);
            puff.x = at.x - fx * 0.3 + between(-0.2, 0.2);
            puff.y = at.y + 0.15;
            puff.z = at.z - fz * 0.3 + between(-0.2, 0.2);
            const out = between(0, water ? 3.4 : 1.2);
            puff.vx = car.vx * 0.22 + fx * jet + fz * side * out + between(-0.6, 0.6);
            puff.vz = car.vz * 0.22 + fz * jet - fx * side * out + between(-0.6, 0.6);
            puff.vy = water ? between(1, 1.5 + raised * 2.5) : between(0.3, 0.8 + raised * 1.1);
            puff.drag = water ? 1.8 : 1.5;
            puff.gravity = water ? 6 : -0.08;
            puff.spin = between(-0.7, 0.7);
            puff.size = 0.5;
            puff.endSize = (water ? between(1.1, 2.2) : between(2.2, 4.2)) * (0.55 + 0.45 * raised);
            puff.life = water ? between(0.45, 0.9) : between(1.3, 2.9);
            puff.alpha = (water ? 0.3 : 0.17) + 0.36 * raised;
            puff.fadeIn = 0.1;
            puff.sprite = Math.random() < 0.5 ? SPRITE.cloudA : SPRITE.cloudB;
            puff.r = cloud[0] * shade; puff.g = cloud[1] * shade; puff.b = cloud[2] * shade;
            puff.ground = at.y;
            puff.slopeX = slope.x;
            puff.slopeZ = slope.z;
            puff.sun = this.sun;
            pool.add(puff);
        }
        const bits = ground.bits;
        if (!bits || raised < 0.15) return;
        this.bitsDue[i] += amount * share * bits.rate * (raised - 0.1);
        for (let n = 0; this.bitsDue[i] >= 1 && n < 3; n++) {
            this.bitsDue[i]--;
            resetPuff(puff);
            const shade = between(0.7, 1.2), up = between(0.9, 2.2 + Math.min(2.6, speed * 0.1));
            puff.x = at.x - fx * 0.3 + between(-0.15, 0.15);
            puff.y = at.y + 0.08;
            puff.z = at.z - fz * 0.3 + between(-0.15, 0.15);
            puff.vx = car.vx * 0.35 + fx * jet * 1.2 + fz * side * between(0, water ? 3.2 : 1.6) + between(-0.8, 0.8);
            puff.vz = car.vz * 0.35 + fz * jet * 1.2 - fx * side * between(0, water ? 3.2 : 1.6) + between(-0.8, 0.8);
            puff.vy = up;
            puff.drag = bits.sprite === SPRITE.blade ? 2.2 : 0.5;
            puff.gravity = bits.sprite === SPRITE.blade ? 5 : 9.8;
            puff.spin = between(-9, 9);
            puff.streak = water ? 0.03 : 0;
            puff.size = bits.size * between(0.6, 1.2);
            puff.endSize = puff.size * (bits.sprite === SPRITE.clods ? 1.7 : 1);
            puff.life = between(0.35, 0.75);
            puff.alpha = water ? 0.65 : 0.95;
            puff.fadeIn = 0;
            puff.sprite = bits.sprite;
            puff.r = bits.color[0] * shade; puff.g = bits.color[1] * shade; puff.b = bits.color[2] * shade;
            puff.ground = at.y - 0.03;
            puff.sun = this.sun;
            pool.add(puff);
        }
    }

    // A breath at the tailpipe standing and pulling away, a darker puff when
    // the throttle opens; nothing one would see at speed. The boost's flame
    private exhaust(dt: number, amount: number, car: EffectCar, fx: number, fz: number, speed: number): void {
        if (car.throttle - this.lastThrottle > 0.4) this.puffOfSmoke = 0.35;
        this.lastThrottle += (car.throttle - this.lastThrottle) * Math.min(1, dt * 5);
        this.puffOfSmoke = Math.max(0, this.puffOfSmoke - dt);
        if (car.boosting) {
            this.flameDue += dt * amount * 34;
            for (let n = 0; this.flameDue >= 1 && n < 3; n++) {
                this.flameDue--;
                car.model.exhaustPoint(at);
                spawnBoostFlame(at.x, at.y, at.z, car.look.yaw, car.vx, car.vz);
            }
        }
        const calm = Math.max(0, 1 - speed / 11);
        const rate = 5 * calm + (this.puffOfSmoke > 0 ? 14 : 0);
        if (rate <= 0.2) return;
        this.exhaustDue += dt * amount * rate;
        if (this.exhaustDue < 1) return;
        this.exhaustDue = Math.min(1, this.exhaustDue - 1);
        car.model.exhaustPoint(at);
        const dark = this.puffOfSmoke > 0;
        resetPuff(puff);
        puff.x = at.x; puff.y = at.y; puff.z = at.z;
        puff.vx = car.vx * 0.6 - fx * between(0.7, 1.5) + between(-0.15, 0.15);
        puff.vz = car.vz * 0.6 - fz * between(0.7, 1.5) + between(-0.15, 0.15);
        puff.vy = between(0, 0.25);
        puff.drag = 1.4;
        puff.gravity = -0.3;
        puff.spin = between(-1, 1);
        puff.size = 0.1;
        puff.endSize = between(0.7, 1.2);
        puff.life = between(0.8, 1.5);
        puff.alpha = dark ? 0.2 : 0.1;
        puff.fadeIn = 0.15;
        puff.sprite = Math.random() < 0.5 ? SPRITE.cloudA : SPRITE.cloudB;
        puff.r = dark ? 0.3 : 0.62; puff.g = dark ? 0.31 : 0.63; puff.b = dark ? 0.35 : 0.67;
        puff.sun = this.sun;
        puffPool().add(puff);
    }

    /** The body scraping over the ground at speed (m/s): sparks along its lowest edge. */
    scrape(dt: number, speed: number, car: EffectCar, world: SimWorld): void {
        if (speed < 1) return;
        this.scrapeDue += dt * Math.max(0.4, DENSITY[lightingTier()]) * Math.min(150, speed * 11);
        const { look } = car;
        const [width, length] = car.model.footprint;
        const halfWidth = width * 0.44 * look.scale, halfLength = length * 0.46 * look.scale;
        let lowest = Infinity, second = Infinity;
        for (let i = 0; i < 8; i++) {
            corner.set(i & 1 ? halfWidth : -halfWidth, (i & 2 ? BODY_TOP : BODY_FLOOR) * look.scale, i & 4 ? halfLength : -halfLength)
                .applyQuaternion(look.orientation);
            if (corner.y < lowest) {
                second = lowest;
                edgeEnd.copy(edgeStart);
                lowest = corner.y;
                edgeStart.copy(corner);
            } else if (corner.y < second) {
                second = corner.y;
                edgeEnd.copy(corner);
            }
        }
        for (let n = 0; this.scrapeDue >= 1 && n < 8; n++) {
            this.scrapeDue--;
            corner.lerpVectors(edgeStart, edgeEnd, Math.random()).add(look.position);
            spark(corner.x, drawnGround(world, corner.x, corner.z) + 0.07, corner.z,
                car.vx * between(0.45, 0.95), between(0.5, 3), car.vz * between(0.45, 0.95), world);
        }
    }

    /** The wheels hit the ground after a jump: what lies there flies up, at every wheel. */
    land(impact: number, car: EffectCar): void {
        const pool = puffPool();
        const force = Math.min(1, impact / 12);
        const count = Math.round((2 + 3 * force) * Math.max(0.5, DENSITY[lightingTier()]));
        for (let i = 0; i < WHEEL_COUNT; i++) {
            const surface = car.wheels[i]?.surface ?? 0;
            const look = GROUND_LOOK[surface] ?? PAVED;
            const color = look.cloud ?? [0.5, 0.47, 0.43];
            car.model.contactPoint(i, at);
            for (let n = 0; n < count; n++) {
                const angle = Math.random() * Math.PI * 2, out = between(0.8, 2.6) * (0.5 + force);
                resetPuff(puff);
                puff.x = at.x; puff.y = at.y + 0.1; puff.z = at.z;
                puff.vx = car.vx * 0.3 + Math.cos(angle) * out;
                puff.vz = car.vz * 0.3 + Math.sin(angle) * out;
                puff.vy = between(0.2, 1);
                puff.drag = 2.2;
                puff.gravity = -0.05;
                puff.spin = between(-1, 1);
                puff.size = 0.4;
                puff.endSize = between(1.4, 2.6) * (0.6 + 0.5 * force);
                puff.life = between(0.8, 1.6);
                puff.alpha = (look.cloud ? 0.34 : 0.16) * (0.5 + 0.5 * force);
                puff.fadeIn = 0.05;
                puff.sprite = n % 2 ? SPRITE.cloudA : SPRITE.cloudB;
                puff.r = color[0]; puff.g = color[1]; puff.b = color[2];
                puff.ground = at.y;
                puff.slopeX = slope.x;
                puff.slopeZ = slope.z;
                puff.sun = this.sun;
                pool.add(puff);
            }
        }
    }
}

function spark(x: number, y: number, z: number, vx: number, vy: number, vz: number, world: SimWorld): void {
    resetPuff(puff);
    puff.x = x; puff.y = y; puff.z = z;
    puff.vx = vx + between(-1.6, 1.6);
    puff.vy = vy;
    puff.vz = vz + between(-1.6, 1.6);
    puff.drag = 0.5;
    puff.gravity = 9.8;
    puff.ground = drawnGround(world, x, z) + 0.025;
    puff.bounce = 0.4;
    puff.size = between(0.045, 0.09);
    puff.endSize = 0.03;
    puff.streak = 0.05;
    puff.life = between(0.3, 0.9);
    puff.alpha = 1;
    puff.glow = 1;
    puff.fadeIn = 0;
    puff.sprite = SPRITE.dot;
    // From white-hot to orange
    const heat = Math.random();
    puff.r = 2.6; puff.g = 0.75 + heat * 0.9; puff.b = 0.03 + heat * heat * 0.25;
    puffPool().add(puff);
}

/**
 * Metal on a wall or on another car at (x, y, z), impact in m/s: sparks
 * flying on with the car (vx, vz), and a little dust of the wall.
 */
export function impactSparks(x: number, y: number, z: number, vx: number, vz: number, impact: number, world: SimWorld): void {
    const pool = puffPool();
    const force = Math.min(1, impact / 18);
    // impact 0: a grinding body, one or two at a time
    const sparks = Math.round((impact > 0 ? 4 + 22 * force : 2) * Math.max(0.4, DENSITY[lightingTier()]));
    for (let i = 0; i < sparks; i++) {
        const angle = Math.random() * Math.PI * 2, out = between(0.5, 2 + 5 * force);
        spark(x, y + between(-0.3, 0.3), z, vx * between(0.2, 0.7) + Math.cos(angle) * out, between(0.5, 2 + 3 * force), vz * between(0.2, 0.7) + Math.sin(angle) * out, world);
    }
    for (let i = 0; impact > 0 && i < 2 + 4 * force * DENSITY[lightingTier()]; i++) {
        resetPuff(puff);
        puff.x = x; puff.y = y; puff.z = z;
        puff.vx = vx * 0.15 + between(-1.4, 1.4);
        puff.vz = vz * 0.15 + between(-1.4, 1.4);
        puff.vy = between(0.1, 0.9);
        puff.drag = 2.4;
        puff.gravity = 0.1;
        puff.spin = between(-1, 1);
        puff.size = 0.35;
        puff.endSize = between(1.1, 2) * (0.6 + 0.6 * force);
        puff.life = between(0.7, 1.5);
        puff.alpha = 0.16 + 0.2 * force;
        puff.sprite = i % 2 ? SPRITE.cloudA : SPRITE.cloudB;
        puff.r = 0.55; puff.g = 0.5; puff.b = 0.45;
        puff.ground = drawnGround(world, x, z);
        pool.add(puff);
    }
}
