import { describe, expect, it } from 'vitest';
import { BTN_BOOST, BTN_HANDBRAKE, DT, SIM_TUNING as T } from '../../../src/shared/sim/constants.js';
import { createFlatWorld } from '../../../src/shared/sim/scenarios.js';
import { buildAxes, createRig, loadBody, moveBody, storeAttitude } from '../../../src/shared/sim/rig.js';
import type { SimCar } from '../../../src/shared/sim/types.js';
import { CAR_CLASS_IDS } from '../../../src/shared/sim/vehicleClasses.js';
import { stepVehicle } from '../../../src/shared/sim/world.js';
import { axesOf, DEG, drive, flying, inertiaOf, type Vec3 } from './helpers.js';

// The car as a free rigid body (docs/sim-v3-design.md, 5): flight without
// wheels on the ground. The expectations are the textbook ones: a
// projectile's parabola about the centre of gravity, a constant angular
// momentum, and an orientation checked against Euler's equations
// integrated here on their own with much smaller steps.

const G = 9.81;

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

// Angular momentum in world axes: R · I · ω(body)
function momentum(car: SimCar): Vec3 {
    const { l, u, f } = axesOf(car.state), I = inertiaOf(car.params), s = car.state;
    const a = I[0] * s.pitchRate, b = I[1] * s.yawRate, c = I[2] * s.rollRate;
    return [0, 1, 2].map(i => l[i] * a + u[i] * b + f[i] * c) as Vec3;
}

describe('flight of the centre of gravity', () => {
    it('is a parabola: apex vy²/2g and the way down in the same time', () => {
        // Thrown up at 8 m/s at 20 m height: apex 64/19.62 = 3.262 m higher
        // after 0.8155 s, back at 20 m after 1.631 s
        const car = flying(createFlatWorld(), 'bulli', 0);
        car.state.vy = 8;
        let apex = 0, apexTick = 0, backTick = 0;
        drive(car, createFlatWorld(), 110, {}, tick => {
            if (car.state.y > apex) { apex = car.state.y; apexTick = tick + 1; }
            if (!backTick && car.state.y < 20) backTick = tick + 1;
        });
        expect(apex - 20).toBeGreaterThan(8 * 8 / (2 * G) - 0.05);
        expect(apex - 20).toBeLessThan(8 * 8 / (2 * G) + 0.001);
        expect(Math.abs(apexTick * DT - 8 / G)).toBeLessThan(0.03);
        expect(Math.abs(backTick * DT - 16 / G)).toBeLessThan(0.03);
    });

    it('keeps its sideways speed but for the air: v/(1 + c·v·t), whatever the pedals and the boost do', () => {
        // The drag that balances the engine at vtop: a car at 30 m/s loses
        // well under 1 m/s² in the air, and only that
        const world = createFlatWorld();
        const plain = flying(world, 'sport', 30, 40), pushed = flying(world, 'sport', 30, 40);
        pushed.state.boosting = true;
        pushed.state.boostMeter = 1;
        drive(plain, world, 60, {});
        drive(pushed, world, 60, { throttle: 255, buttons: BTN_BOOST });
        expect(plain.state.vz).toBeLessThan(30);
        expect(plain.state.vz).toBeGreaterThan(29);
        // (the nose follows the flight path under throttle, the weight
        // still pulls straight down: no thrust from anywhere)
        expect(Math.hypot(pushed.state.vz, pushed.state.vx)).toBeCloseTo(plain.state.vz, 1);
        expect(plain.state.vx).toBe(0);
    });

    it('turns about the centre of gravity: the pose point swings below it', () => {
        // Tumbling freely, x/y/z is the point cgHeight below the centre of
        // gravity; the centre itself must fall on the parabola
        const world = createFlatWorld();
        const car = flying(world, 'bulli', 0, 60);
        car.state.pitchRate = 3;
        car.state.rollRate = 2;
        const h = car.params.cgHeight;
        const centre = () => {
            const u = axesOf(car.state).u, s = car.state;
            return [s.x + u[0] * h, s.y - h + u[1] * h + h, s.z + u[2] * h] as Vec3;
        };
        const start: Vec3 = [car.state.x, car.state.y + h, car.state.z];
        drive(car, world, 60, {});
        const [x, y, z] = centre();
        expect(x).toBeCloseTo(start[0], 6);
        expect(z).toBeCloseTo(start[2], 6);
        // Fallen g/2 · 1 s², a little less by the drag, a little more by the steps
        expect(start[1] - y).toBeGreaterThan(0.98 * G / 2);
        expect(start[1] - y).toBeLessThan(1.02 * G / 2);
    });
});

describe('free rotation', () => {
    it('keeps the angular momentum in direction and size while tumbling, and gains no energy', () => {
        const world = createFlatWorld();
        for (const classId of CAR_CLASS_IDS) {
            const car = flying(world, classId, 10, 200);
            Object.assign(car.state, { pitchRate: 1.5, yawRate: -2, rollRate: 2.5, roll: 0.4 });
            const before = momentum(car);
            const I = inertiaOf(car.params);
            const spinEnergy = () => (I[0] * car.state.pitchRate ** 2 + I[1] * car.state.yawRate ** 2 + I[2] * car.state.rollRate ** 2) / 2;
            const energy = spinEnergy();
            const size = Math.sqrt(dot(before, before));
            drive(car, world, 180, {});
            const after = momentum(car);
            const off = Math.sqrt(dot(cross(before, after), cross(before, after))) / (size * size);
            expect(off, `${classId}: direction`).toBeLessThan(1e-9);
            expect(Math.sqrt(dot(after, after)) / size, `${classId}: size`).toBeCloseTo(1, 9);
            // The rates themselves change: it tumbles
            expect(Math.abs(car.state.rollRate - 2.5)).toBeGreaterThan(0.05);
            // To first order in the step the energy drifts a little
            expect(spinEnergy() / energy, `${classId}: energy`).toBeGreaterThan(0.95);
            expect(spinEnergy() / energy, `${classId}: energy`).toBeLessThan(1.05);
        }
    });

    it('follows Euler\'s equations through nose down, upside down and back', () => {
        // Reference: dω/dt = I⁻¹(Iω × ω) and dR/dt = R[ω] by a midpoint rule
        // with 1/24000 s
        const world = createFlatWorld();
        const car = flying(world, 'beetle', 0, 300);
        Object.assign(car.state, { pitchRate: 2.4, yawRate: 0.1, rollRate: 0.3 });
        const I = inertiaOf(car.params);
        const start = axesOf(car.state);
        let axes = [start.l, start.u, start.f];
        let w: Vec3 = [2.4, 0.1, 0.3];
        const rate = (v: Vec3): Vec3 => {
            const L: Vec3 = [I[0] * v[0], I[1] * v[1], I[2] * v[2]];
            const m = cross(L, v);
            return [m[0] / I[0], m[1] / I[1], m[2] / I[2]];
        };
        const h = 1 / 24000;
        let steepest = 0, tumbled = 0;
        for (let tick = 1; tick <= 150; tick++) {
            stepVehicle(car, world);
            for (let k = 0; k < 400; k++) {
                const a = rate(w);
                const mid: Vec3 = [w[0] + a[0] * h / 2, w[1] + a[1] * h / 2, w[2] + a[2] * h / 2];
                const b = rate(mid);
                const omega = [0, 1, 2].map(i => axes[0][i] * mid[0] + axes[1][i] * mid[1] + axes[2][i] * mid[2]) as Vec3;
                w = [w[0] + b[0] * h, w[1] + b[1] * h, w[2] + b[2] * h];
                axes = axes.map(axis => {
                    const d = cross(omega, axis);
                    const half: Vec3 = [axis[0] + d[0] * h / 2, axis[1] + d[1] * h / 2, axis[2] + d[2] * h / 2];
                    const e = cross(omega, half);
                    return [axis[0] + e[0] * h, axis[1] + e[1] * h, axis[2] + e[2] * h] as Vec3;
                });
            }
            steepest = Math.max(steepest, Math.abs(car.state.pitch));
            if (Math.abs(car.state.roll) > Math.PI / 2) tumbled++;
            const now = axesOf(car.state);
            for (const [i, axis] of [now.l, now.u, now.f].entries()) {
                expect(dot(axis, axes[i]), `axis ${i} at tick ${tick}`).toBeGreaterThan(Math.cos(3 * DEG));
            }
        }
        // It really went over its nose, where the Euler angles flip
        expect(steepest).toBeGreaterThan(80 * DEG);
        expect(tumbled).toBeGreaterThan(20);
    });

    it('keeps counting the yaw over whole turns', () => {
        const world = createFlatWorld();
        const car = flying(world, 'jeep', 0, 100);
        car.state.yawRate = 3;
        drive(car, world, 180, {});
        expect(car.state.yaw).toBeCloseTo(9, 3);
        expect(car.state.pitch).toBeCloseTo(0, 12);
    });

    it('turns exactly on its nose without a jump of the axes', () => {
        // pitch = 90°: yaw and roll turn about the same axis
        const car = flying(createFlatWorld(), 'bulli', 0);
        const rig = createRig();
        Object.assign(car.state, { yaw: 0.7, pitch: Math.PI / 2, roll: 0.3 });
        const before = axesOf(car.state);
        buildAxes(rig, car.state);
        storeAttitude(rig, car.state);
        const after = axesOf(car.state);
        for (const key of ['l', 'u', 'f'] as const) {
            for (let i = 0; i < 3; i++) expect(after[key][i]).toBeCloseTo(before[key][i], 6);
        }
        car.rig = rig;
        loadBody(rig, car.params, car.state);
        rig.wl = 1;
        moveBody(car, 1 / 240);
        expect(axesOf(car.state).f[1]).toBeLessThan(-0.999);
        expect(Number.isFinite(car.state.yaw + car.state.pitch + car.state.roll)).toBe(true);
    });
});

describe('the player in the air', () => {
    // Change of the angular rates after half a second of an input
    function turn(input: Parameters<typeof drive>[3]) {
        const world = createFlatWorld();
        const car = flying(world, 'sport', 25, 60);
        drive(car, world, 30, input);
        return car.state;
    }

    it('turns the nose with the steering, rolls it with the handbrake, lowers it with the brake', () => {
        const none = turn({}), left = turn({ steer: 127 }), roll = turn({ steer: 127, buttons: BTN_HANDBRAKE }), brake = turn({ brake: 255 });
        expect([none.yawRate, none.pitchRate, none.rollRate]).toEqual([0, 0, 0]);
        expect(left.yaw).toBeGreaterThan(3 * DEG);
        expect(Math.abs(left.roll)).toBeLessThan(1 * DEG);
        expect(roll.roll).toBeLessThan(-5 * DEG);
        expect(Math.abs(roll.yaw)).toBeLessThan(1 * DEG);
        expect(brake.pitch).toBeGreaterThan(3 * DEG);
        // Gentle: in a normal jump of a second nobody turns further than this
        const long = flying(createFlatWorld(), 'sport', 25, 60);
        drive(long, createFlatWorld(), 60, { steer: 127, brake: 255 });
        expect(long.state.yaw).toBeLessThan(45 * DEG);
        expect(long.state.pitch).toBeLessThan(45 * DEG);
        expect(Math.abs(long.state.yawRate)).toBeLessThanOrEqual(T.AIR_RATE_MAX + 0.05);
    });

    it('levels the car out under throttle: from 20° nose up and 15° over within a second', () => {
        const world = createFlatWorld();
        const car = flying(world, 'bulli', 25, 60);
        Object.assign(car.state, { pitch: -20 * DEG, roll: 15 * DEG });
        const idle = flying(world, 'bulli', 25, 60);
        Object.assign(idle.state, { pitch: -20 * DEG, roll: 15 * DEG });
        drive(car, world, 75, { throttle: 255 });
        drive(idle, world, 75, {});
        expect(Math.abs(car.state.roll)).toBeLessThan(6 * DEG);
        expect(car.state.pitch).toBeGreaterThan(-5 * DEG);
        expect(idle.state.roll).toBeCloseTo(15 * DEG, 6);
    });

    it('brings the nose back into the flight path under throttle after an edge taken at an angle', () => {
        // An edge that lifts one side first leaves about 0.35 rad/s: 40° over a jump of 2 s
        const jump = (yawRate: number, input: Parameters<typeof drive>[3]) => {
            const world = createFlatWorld();
            const car = flying(world, 'bulli', 32, 60);
            car.state.yawRate = yawRate;
            drive(car, world, 120, input);
            return car.state.yaw;
        };
        expect(jump(0.35, {})).toBeCloseTo(0.7, 2);
        expect(Math.abs(jump(0.35, { throttle: 255 }))).toBeLessThan(6 * DEG);
        expect(Math.abs(jump(-0.35, { throttle: 255 }))).toBeLessThan(6 * DEG);
        // The player who steers has the say, and a real spin goes on
        expect(jump(0.35, { throttle: 255, steer: 127 })).toBeGreaterThan(40 * DEG);
        expect(jump(4, { throttle: 255 })).toBeGreaterThan(360 * DEG);
    });
});
