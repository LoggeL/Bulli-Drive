import { afterEach } from 'vitest';
import type { CarClassId, SimCar, VehicleInput, VehicleParams, VehicleState } from '../../../src/shared/sim/types.js';
import { stepVehicle } from '../../../src/shared/sim/world.js';
import { createSimWorld, type ColliderInput, type SimWorld } from '../../../src/shared/world/colliders.js';
import { FLAT_TERRAIN, spawnCar } from '../../../src/shared/sim/scenarios.js';
import { resetTuning } from '../../../src/shared/sim/tuning.js';

export { forwardSpeed, slipAngle, spawnCar } from '../../../src/shared/sim/scenarios.js';

export const DEG = Math.PI / 180;

// Flat world large enough for 30 s at top speed without reaching the border
export function createLongWorld(colliders: ColliderInput[] = []): SimWorld {
    return createSimWorld({ ...FLAT_TERRAIN, size: 8000 }, colliders, []);
}

export function speedOf(car: SimCar): number {
    return Math.hypot(car.state.vx, car.state.vz);
}

// Steps one car for ticks with a fixed input or an input per tick
export function drive(
    car: SimCar,
    world: SimWorld,
    ticks: number,
    input: Partial<VehicleInput> | ((tick: number) => Partial<VehicleInput>),
    afterTick?: (tick: number) => void
): void {
    for (let tick = 0; tick < ticks; tick++) {
        const next = typeof input === 'function' ? input(tick) : input;
        car.input.steer = next.steer ?? 0;
        car.input.throttle = next.throttle ?? 0;
        car.input.brake = next.brake ?? 0;
        car.input.buttons = next.buttons ?? 0;
        stepVehicle(car, world);
        afterTick?.(tick);
    }
}

// Throws a car up with vertical speed vy (m/s), e.g. to get it over a low
// collider; the sim has no jump of its own (docs/phase-1a-design.md, 26).
// Apex vy²/(2·GRAVITY) above the take-off point.
export function launch(car: SimCar, vy: number): void {
    car.state.vy = Math.max(car.state.vy, 0) + vy;
    car.state.grounded = false;
    car.state.airTicks = 0;
}

// Tests that tweak the tuning (global, classes or assist profiles) call
// this so later tests see the defaults
export function restoreTuningAfterEach(): void {
    afterEach(() => {
        resetTuning();
    });
}

/** Axes of the body in the world, from the Euler angles of the state (three.js order YXZ). */
export function axesOf(s: Pick<VehicleState, 'yaw' | 'pitch' | 'roll'>): { l: Vec3; u: Vec3; f: Vec3 } {
    const sy = Math.sin(s.yaw), cy = Math.cos(s.yaw);
    const sp = Math.sin(s.pitch), cp = Math.cos(s.pitch);
    const sr = Math.sin(s.roll), cr = Math.cos(s.roll);
    return {
        l: [cy * cr + sy * sp * sr, cp * sr, -sy * cr + cy * sp * sr],
        u: [-cy * sr + sy * sp * cr, cp * cr, sy * sr + cy * sp * cr],
        f: [sy * cp, -sp, cy * cp]
    };
}

export type Vec3 = [number, number, number];

/** Moments of inertia about left, up and forward: the yaw one from yawRadius, the others of a box with 0.8 of the mass. */
export function inertiaOf(p: VehicleParams): Vec3 {
    const box = 0.8 * p.mass / 12;
    return [
        box * (p.bodyLength ** 2 + p.bodyHeight ** 2),
        p.mass * p.yawRadius ** 2,
        box * (p.bodyWidth ** 2 + p.bodyHeight ** 2)
    ];
}

/**
 * Mechanical energy (J) of a car: the body's motion and height, the turning
 * wheels (1.2 kg m² each; no gear engaged) and the springs against their
 * free length (class rate, bump rubber from 55 % of the travel, anti-roll
 * bars). Coasting it can only fall.
 */
export function energyOf(car: SimCar): number {
    const s = car.state, p = car.params;
    const [il, iu, ifw] = inertiaOf(p);
    const up = Math.cos(s.pitch) * Math.cos(s.roll);
    let e = p.mass * ((s.vx ** 2 + s.vy ** 2 + s.vz ** 2) / 2 + 9.81 * (s.y + (up - 1) * p.cgHeight))
        + (il * s.pitchRate ** 2 + iu * s.yawRate ** 2 + ifw * s.rollRate ** 2) / 2
        + 0.6 * (s.wFL ** 2 + s.wFR ** 2 + s.wRL ** 2 + s.wRR ** 2);
    const from = 0.55 * p.suspTravel;
    for (let axle = 0; axle < 2; axle++) {
        const m = p.mass * (axle === 0 ? 1 - p.cgFront : p.cgFront) / 2;
        const k = m * (2 * Math.PI * p.suspFreq) ** 2, free = m * 9.81 / k;
        const travel = (i: number) => Math.max(-p.suspTravel, Math.min(p.suspTravel, car.wheels[i].travel));
        for (const i of [axle * 2, axle * 2 + 1]) {
            const t = travel(i);
            e += k * Math.max(0, t + free) ** 2 / 2 + k * 5 / (p.suspTravel - from) * Math.max(0, t - from) ** 3 / 3;
        }
        const bar = k * (axle === 0 ? p.antiRollFront : p.antiRollRear) / 2;
        e += bar * (travel(axle * 2) - travel(axle * 2 + 1)) ** 2 / 2;
    }
    return e;
}

/** A flying car: at height y (m) over flat ground, at speed along +z. */
export function flying(world: SimWorld, classId: CarClassId, speed: number, y = 20): SimCar {
    const car = spawnCar(world, 'a', classId, 0, 0, 0, speed);
    car.state.y = y;
    car.state.grounded = false;
    car.state.airTicks = 30;
    return car;
}
