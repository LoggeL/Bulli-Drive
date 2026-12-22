import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { CarPose } from '../../src/client/vehicle/carPose.js';
import { KerbRide, kerbShare, type DrawnWheels } from '../../src/client/vehicle/kerbRide.js';
import { DrawnRoads } from '../../src/client/world/drawnRoads.js';
import { createFlatWorld } from '../../src/shared/sim/scenarios.js';
import { createVehicleParams, CAR_CLASS_IDS } from '../../src/shared/sim/vehicleClasses.js';
import type { CarClassId } from '../../src/shared/sim/types.js';

// A car over drawn kerbs (vehicle/kerbRide.ts) on a flat sim world: a
// sidewalk 0.15 m high from x = 0 to 3 along z, the ground everywhere else.
// What counts is what one sees: every tyre on what is drawn under it, and a
// body that follows on its springs.

const KERB = 0.15, WALK = 3;
const world = createFlatWorld();
const slab = (x0: number, x1: number, y: number) => ({
    positions: [x0, y, -500, x1, y, -500, x1, y, 500, x0, y, 500], index: [0, 1, 2, 0, 2, 3]
});
const sidewalk = new DrawnRoads([slab(0, WALK, KERB)]);
const EAST = Math.PI / 2;

function car(classId: CarClassId = 'bulli', room = 0.18) {
    const params = createVehicleParams(classId);
    const pose = new CarPose(classId, params);
    // The drawn axles, a little shorter than the sim's
    const l = params.wheelbase / 2 - 0.03, t = params.trackWidth / 2 - 0.02;
    const wheels: DrawnWheels = { x: [t, -t, t, -t], z: [l, l, -l, -l], radius: params.wheelRadius, room };
    const ride = new KerbRide();
    /** One frame with the car at (x, z); y: of its pose point over the ground. */
    const show = (at: { x: number; z?: number; y?: number; yaw?: number; roll?: number }, dt = 1 / 60, roads = sidewalk, distance = 0, share = 1) => {
        pose.fromPose({ z: 0, y: 0, yaw: EAST, pitch: 0, roll: 0, scale: 1, ...at });
        pose.probe(params, world);
        const strike = ride.update(pose, wheels, roads, world, dt, distance, share);
        pose.jumped = false;
        return strike;
    };
    const point = new THREE.Vector3();
    /** The lowest point of drawn wheel i, as CarModel puts it there. */
    const tyre = (i: number) => point.set(wheels.x[i], pose.travel[i] + pose.wheelLift[i], wheels.z[i] + params.wheelbase * (params.cgFront - 0.5))
        .applyQuaternion(pose.orientation).add(pose.position).clone();
    /** Across the sidewalk at a speed, from x = -4 on; each: after every frame. */
    const cross = (speed: number, dt: number, to: number, each: (strike: number, x: number) => void, yaw = EAST) => {
        for (let x = -4; x < to; x += speed * dt) each(show({ x, yaw }, dt), x);
    };
    return { params, pose, wheels, ride, show, tyre, cross };
}
const degrees = (rad: number) => rad * 180 / Math.PI;

describe('a car standing', () => {
    it('is a kerb higher with all four wheels on the sidewalk, level, its shadow under it', () => {
        const { pose, show, tyre } = car();
        show({ x: 1.5, yaw: 0 });
        expect(pose.position.y).toBeCloseTo(KERB, 5);
        expect([pose.pitch, pose.roll, ...pose.wheelLift].every(v => Math.abs(v) < 1e-6)).toBe(true);
        expect(pose.ground).toBeCloseTo(KERB, 5);
        for (let i = 0; i < 4; i++) expect(tyre(i).y, `wheel ${i}`).toBeCloseTo(KERB, 5);
    });

    it('leans with two wheels up, to the side they are not on, and so does its shadow', () => {
        const { pose, show, wheels, tyre } = car();
        // Heading along +z, left is +x: the left wheels are up
        show({ x: 0, yaw: 0 });
        const lean = Math.atan(KERB / (2 * wheels.x[0]));
        expect(pose.roll).toBeCloseTo(lean, 3);
        expect(pose.groundRoll).toBeCloseTo(lean, 2);
        expect(pose.pitch).toBeCloseTo(0, 6);
        expect([0, 1, 2, 3].map(i => tyre(i).y)).toEqual([KERB, 0, KERB, 0].map(y => expect.closeTo(y, 3)));
        // The other way round
        show({ x: 0, yaw: Math.PI });
        for (let k = 0; k < 120; k++) show({ x: 0, yaw: Math.PI });
        expect(pose.roll).toBeCloseTo(-lean, 3);
    });

    it('lifts its nose with the front wheels up; the pose point, behind the middle, by less than half', () => {
        const { pose, show, wheels } = car();
        // Front axle 1.46 m ahead of the pose point, rear one 1.24 m behind it
        show({ x: 0 });
        expect(degrees(pose.pitch)).toBeCloseTo(-degrees(Math.atan(KERB / (2 * wheels.z[0]))), 2);
        expect(pose.groundPitch).toBeLessThan(-0.05);
        expect(pose.position.y).toBeCloseTo(KERB * 1.24 / 2.7, 4);
        // The ground of its shadow on the same slope
        expect(pose.kerb).toBeCloseTo(KERB * 1.24 / 2.7, 4);
        expect(pose.ground).toBeCloseTo(pose.kerb, 9);
    });

    it('stands on the kerb with a steered front wheel sooner, the way it is steered', () => {
        const { params, pose, ride, show, wheels } = car();
        // At 45° to the kerb, the front right wheel's middle 0.2 m before it
        const l = wheels.z[1] + params.wheelbase * (params.cgFront - 0.5), t = wheels.x[1];
        const x = -0.2 - (l + t) * Math.SQRT1_2;
        const steered = (steer: number) => {
            pose.reset();
            pose.steer = steer;
            show({ x, yaw: Math.PI / 4 });
            return [...ride.raised];
        };
        // Left: straight at the kerb. Right: along it, only the tyre's width counts
        const [left, right] = [steered(Math.PI / 4), steered(-Math.PI / 4)];
        expect(left[1]).toBeCloseTo(KERB - params.wheelRadius + Math.sqrt(params.wheelRadius ** 2 - 0.2 ** 2), 4);
        expect(right[1]).toBe(0);
        // The rear wheels do not steer
        expect(left.slice(2)).toEqual(right.slice(2));
    });

    it('stays as the sim has it off the road, and with the share it has far away', () => {
        const { pose, ride, show } = car();
        show({ x: 40 });
        for (const value of [pose.position.y, pose.kerb, pose.pitch, pose.roll]) expect(value).toBeCloseTo(0, 9);
        // Far roads are drawn higher, by 2.5 mm per metre beyond 40 m
        show({ x: 1.5, yaw: 0 }, 1 / 60, sidewalk, 80, 0.5);
        for (let k = 0; k < 200; k++) show({ x: 1.5, yaw: 0 }, 1 / 60, sidewalk, 80, 0.5);
        expect(pose.position.y).toBeCloseTo((KERB + 0.1) / 2, 3);
        ride.rest(pose);
        expect([pose.kerb, ...pose.wheelLift]).toEqual([0, 0, 0, 0, 0]);
        expect([kerbShare(0, 100), kerbShare(80, 100), kerbShare(90, 100), kerbShare(100, 100), kerbShare(Infinity, 100)]).toEqual([1, 1, 0.5, 0, 0]);
    });
});

describe('a car driving over the sidewalk', () => {
    it.each([...CAR_CLASS_IDS])('keeps every tyre of the %s on what is drawn, slowly and at 60 km/h, straight and at an angle', classId => {
        for (const speed of [2, 16.7]) {
            for (const yaw of [EAST, EAST - 0.9]) {
                // The arches of the 356 and the Käfer leave the wheels least room
                const { cross, tyre, ride, pose, wheels } = car(classId, classId === 'beetle' ? 0.08 : 0.17);
                let worst = 0, up = 0;
                cross(speed, 1 / 60, 8, () => {
                    for (let i = 0; i < 4; i++) {
                        worst = Math.max(worst, Math.abs(tyre(i).y - ride.raised[i]));
                        up = Math.max(up, pose.travel[i] + pose.wheelLift[i]);
                    }
                }, yaw);
                expect(worst, `${speed} m/s, yaw ${yaw}`).toBeLessThan(0.004);
                // No wheel goes farther into its arch than there is room
                expect(up, `${speed} m/s, yaw ${yaw}`).toBeLessThan(wheels.room + 0.012);
            }
        }
    });

    it('takes the wheels up at once and the body after them, gently: it swings once and rests', () => {
        const { show, pose, ride } = car();
        // Along the kerb, then 0.6 m to the left in no time: all wheels are up
        show({ x: -1.2, yaw: 0 });
        show({ x: 1.5, yaw: 0 });
        expect(ride.raised.every(y => Math.abs(y - KERB) < 1e-6)).toBe(true);
        const heights: number[] = [pose.position.y];
        for (let k = 0; k < 90; k++) {
            show({ x: 1.5, yaw: 0 });
            heights.push(pose.position.y);
        }
        expect(heights[0]).toBeLessThan(KERB * 0.1);
        const top = Math.max(...heights), risen = heights.findIndex(y => y > KERB * 0.9);
        // Up within a tenth to a quarter of a second, a little too far, then still
        expect(risen).toBeGreaterThan(6);
        expect(risen).toBeLessThan(16);
        expect(top).toBeGreaterThan(KERB * 1.05);
        expect(top).toBeLessThan(KERB * 1.25);
        expect(heights.slice(60).every(y => Math.abs(y - KERB) < 0.003)).toBe(true);
    });

    it('moves the same at 30, 60 and 144 frames a second', () => {
        const at = (rate: number) => {
            const { show, pose } = car();
            show({ x: -1.2, yaw: 0 });
            for (let k = 0; k < rate * 0.2; k++) show({ x: 1.5, yaw: 0 }, 1 / rate);
            return pose.position.y;
        };
        expect(at(30)).toBeCloseTo(at(60), 2);
        expect(at(144)).toBeCloseTo(at(60), 2);
    });

    it('stands there at once after a jump to another place', () => {
        const { show, pose, ride } = car();
        show({ x: -20, yaw: 0 });
        pose.reset();
        expect(show({ x: 1.5, yaw: 0 })).toBe(0);
        expect(pose.position.y).toBeCloseTo(KERB, 5);
        // Also when it comes into sight there
        ride.rest(pose);
        expect(show({ x: 1.5, yaw: 0 })).toBe(0);
        expect(pose.position.y).toBeCloseTo(KERB, 5);
    });
});

describe('a car in the air or on its roof', () => {
    it('is raised only by what its tyres would sink into the sidewalk', () => {
        const { params, pose, ride, show } = car();
        show({ x: 1.5, yaw: 0, y: 1 });
        expect(ride.raised).toEqual([0, 0, 0, 0]);
        expect(pose.position.y).toBe(1);
        expect(pose.ground).toBeCloseTo(KERB, 5);
        // The springs all the way out, the tyres 5 cm over the sim's ground
        pose.reset();
        show({ x: 1.5, yaw: 0, y: params.suspTravel + 0.05 });
        for (const raised of ride.raised) expect(raised).toBeCloseTo(KERB - 0.05, 5);
    });

    it('lies on the sidewalk on its roof, turned as the sim has it', () => {
        const { pose, show } = car();
        // Roof on the ground: the height of the body over it (carPose.ts BODY_HEIGHT)
        show({ x: 1.5, yaw: 0, y: 2.2, roll: Math.PI });
        expect(pose.airHeight).toBeCloseTo(0, 6);
        expect(pose.position.y).toBeCloseTo(2.2 + KERB, 5);
        expect(Math.abs(pose.roll)).toBeCloseTo(Math.PI, 5);
        expect(pose.wheelLift).toEqual([0, 0, 0, 0]);
        // Half on it, across: still turned as the sim has it
        pose.reset();
        show({ x: 0.3, yaw: 0.7, y: 2.2, roll: Math.PI });
        const turned = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0.7, Math.PI, 'YXZ'));
        expect(pose.kerb).toBeGreaterThan(0.02);
        expect(pose.orientation.angleTo(turned)).toBeLessThan(1e-6);
    });
});

describe('the blow of a kerb', () => {
    const strikes = (speed: number, rate = 60) => {
        const { cross, show } = car();
        show({ x: -4 });
        const blows: { x: number; blow: number }[] = [];
        cross(speed, 1 / rate, 8, (blow, x) => { if (blow > 0) blows.push({ x, blow }); });
        return blows;
    };

    it('is felt once per axle, up and down', () => {
        // Axles 1.46 m ahead and 1.24 m behind, the sidewalk 3 m wide; a
        // wheel is halfway up or down some 0.2 m before or after the edge
        const blows = strikes(8);
        expect(blows).toHaveLength(4);
        [-1.66, 1.04, 3 - 1.26, 3 + 1.44].forEach((x, i) => expect(Math.abs(blows[i].x - x), `blow ${i}`).toBeLessThan(0.2));
    });

    it('is two on a narrow ridge: up, and down again', () => {
        const ridge = new DrawnRoads([slab(0, 0.02, KERB)]);
        const { show } = car();
        let blows = 0;
        show({ x: -4 });
        for (let x = -4; x < 5; x += 4 / 60) if (show({ x }, 1 / 60, ridge) > 0) blows++;
        expect(blows).toBe(4);
    });

    it('is harder at speed, and about as hard at any frame rate', () => {
        const front = (speed: number, rate?: number) => strikes(speed, rate)[0].blow;
        expect(front(1)).toBeLessThan(front(4) * 0.5);
        expect(front(4)).toBeLessThan(front(16));
        // Off the kerb the wheel falls onto its tyre: softer than up it
        const [up, , down] = strikes(16.7);
        expect(down.blow).toBeLessThan(up.blow * 0.7);
        // 5 to 15 cm within a thirtieth of a second at most
        for (const rate of [30, 60, 144]) {
            expect(front(16, rate), `${rate} Hz`).toBeGreaterThan(1.4);
            expect(front(16, rate), `${rate} Hz`).toBeLessThanOrEqual(KERB * 30 + 1e-3);
        }
    });

    it('comes neither from the edge of the asphalt nor from a landing', () => {
        const asphalt = new DrawnRoads([slab(0, WALK, 0.035)]);
        const { show, params } = car();
        let blow = 0;
        show({ x: -4 });
        for (let x = -4; x < 8; x += 0.2) blow = Math.max(blow, show({ x }, 1 / 60, asphalt));
        expect(blow).toBe(0);
        show({ x: 1.5, yaw: 0, y: 0.6 });
        for (let y = 0.6; y > 0; y -= 0.06) blow = Math.max(blow, show({ x: 1.5, yaw: 0, y: Math.max(0, y) }));
        expect(params.suspTravel).toBeLessThan(0.6);
        expect(blow).toBe(0);
    });
});
