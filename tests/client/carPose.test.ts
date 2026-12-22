import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
    ackermann, attitudeQuaternion, blendAttitude, CarPose, driveLook, estimateWheelSpeeds, modelOffset, travelAt, WheelMotion
} from '../../src/client/vehicle/carPose.js';
import { BTN_HANDBRAKE } from '../../src/shared/sim/constants.js';
import { createFlatWorld, createGroundWorld } from '../../src/shared/sim/scenarios.js';
import { createVehicleState, createWheelContacts, type VehicleState } from '../../src/shared/sim/types.js';
import { createVehicleParams } from '../../src/shared/sim/vehicleClasses.js';

// From the sim's rigid body to the picture (src/client/vehicle/carPose.ts,
// docs/sim-v3-design.md 2): signs of pitch and roll, the way between two
// ticks, the wheels of the model on the ground. Expectations by hand from
// the contract: yaw 0 looks along +z, left is +x, pitch > 0 = nose down,
// roll > 0 = left side up.

const DT = 1 / 60;
const NOSE = new THREE.Vector3(0, 0, 1);
const LEFT = new THREE.Vector3(1, 0, 0);
const UP = new THREE.Vector3(0, 1, 0);

const bulli = createVehicleParams('bulli');

function state(over: Partial<VehicleState>): VehicleState {
    return Object.assign(createVehicleState(), over);
}

const turned = (axis: THREE.Vector3, q: THREE.Quaternion) => axis.clone().applyQuaternion(q);

describe('the attitude', () => {
    it('puts the nose down with + pitch and the left side up with + roll, at any heading', () => {
        for (const yaw of [0, 1.1, -2.6]) {
            const nose = turned(NOSE, attitudeQuaternion({ yaw, pitch: 0.2, roll: 0 }, new THREE.Quaternion()));
            expect(nose.y, `yaw ${yaw}`).toBeCloseTo(-Math.sin(0.2), 9);
            expect(Math.atan2(nose.x, nose.z), `yaw ${yaw}`).toBeCloseTo(yaw, 9);
            const left = turned(LEFT, attitudeQuaternion({ yaw, pitch: 0, roll: 0.3 }, new THREE.Quaternion()));
            expect(left.y, `yaw ${yaw}`).toBeCloseTo(Math.sin(0.3), 9);
        }
    });

    it('goes the short way between two ticks, over the ±π seam and through a rollover', () => {
        const q = new THREE.Quaternion();
        // 3.1 and -3.1 rad lie 0.083 apart, on both sides of the seam
        const seam = turned(NOSE, blendAttitude({ yaw: 3.1, pitch: 0, roll: 0 }, { yaw: -3.1, pitch: 0, roll: 0 }, 0.5, q));
        expect(seam.z).toBeCloseTo(-1, 9);
        // Pitching over the nose: 85° and 95° (Euler: 85° with yaw and roll
        // turned by half a turn). Halfway the nose points straight down;
        // blending the angles themselves would turn the car sideways
        const before = { yaw: 0, pitch: 85 * Math.PI / 180, roll: 0 };
        const after = { yaw: Math.PI, pitch: 85 * Math.PI / 180, roll: Math.PI };
        const half = blendAttitude(before, after, 0.5, q);
        expect(turned(NOSE, half).y).toBeCloseTo(-1, 9);
        expect(Math.abs(turned(LEFT, half).x)).toBeCloseTo(1, 9);
    });

    it('stands between the ticks, moved and turned by the offset of a correction', () => {
        const pose = new CarPose('bulli', bulli);
        const prev = state({ x: 10, y: 1, z: 4, yaw: 0.2, pitch: 0.1, wFL: 40, wRR: 60, steerAngle: 0.1 });
        const curr = state({ x: 12, y: 2, z: 8, yaw: 0.4, pitch: 0.1, wFL: 60, wRR: 20, steerAngle: 0.3 });
        pose.fromTicks(prev, curr, 0.25);
        expect(pose.position.toArray()).toEqual([10.5, 1.25, 5]);
        expect(pose.wheelSpeed).toEqual([45, 0, 0, 50]);
        expect(pose.steer).toBeCloseTo(0.15, 12);
        const yaw = pose.yaw;
        expect(yaw).toBeCloseTo(0.25, 3);
        pose.fromTicks(prev, curr, 0.25, { x: 0.5, y: 0, z: -1, yaw: 0.05 });
        expect(pose.position.toArray()).toEqual([11, 1.25, 4]);
        expect(pose.yaw - yaw).toBeCloseTo(0.05, 9);
        expect(pose.pitch).toBeCloseTo(0.1, 2);
        // A correction of the attitude fades out as well
        pose.fromTicks(curr, curr, 1, { x: 0, y: 0, z: 0, yaw: 0, pitch: 0.2, roll: -0.3 });
        expect(pose.pitch).toBeCloseTo(0.3, 9);
        expect(pose.roll).toBeCloseTo(-0.3, 9);
        const nose = new THREE.Vector3(0, 0, 1).applyQuaternion(pose.orientation);
        expect(nose.y).toBeCloseTo(-Math.sin(0.3), 9);
    });
});

describe('the model on the pose', () => {
    it("puts the middle of the model's axles over the sim's", () => {
        // 2.4 m wheelbase, the centre of gravity 55 % behind the front axle:
        // front axle 1.32 m ahead of the pose point, rear one 1.08 m behind,
        // middle 0.12 m ahead. A model with its axles' middle 0.05 m ahead of
        // its origin has to stand 0.07 m ahead
        expect(modelOffset({ ...bulli, wheelbase: 2.4, cgFront: 0.55 }, 0.05)).toBeCloseTo(0.07, 12);
        // The heavy tail of the pickup: behind
        expect(modelOffset({ ...bulli, wheelbase: 3.2, cgFront: 0.45 }, 0)).toBeCloseTo(-0.16, 12);
    });

    it('keeps drawn wheels on the ground of the sim wheels, also where they stand farther out', () => {
        // Nose 0.05 rad down over flat ground, the body turning about the
        // middle of the axles: each metre ahead the body is 0.05 m lower,
        // so the wheels there are pressed up by as much
        const g = { ...bulli, wheelbase: 2.4, trackWidth: 1.4 };
        const travel = [0.06, 0.06, -0.06, -0.06];
        expect(travelAt(travel, g, 0.7, 1.2)).toBeCloseTo(0.06, 12);
        expect(travelAt(travel, g, -0.75, 1.38)).toBeCloseTo(0.05 * 1.38, 12);
        expect(travelAt(travel, g, 0.7, -1.38)).toBeCloseTo(-0.05 * 1.38, 12);
        // One wheel up on a kerb: only its corner follows
        const kerb = [0.1, 0, 0, 0];
        expect(travelAt(kerb, g, 0.7, 1.2)).toBeCloseTo(0.1, 12);
        expect(travelAt(kerb, g, -0.7, 1.2)).toBeCloseTo(0, 12);
        expect(travelAt(kerb, g, 0.7, -1.2)).toBeCloseTo(0, 12);
    });

    it('turns the inner front wheel more: both axles of the wheels meet in one point', () => {
        const L = 2.76, track = 1.58, steer = 0.4;
        const left = ackermann(steer, L, track, 1), right = ackermann(steer, L, track, -1);
        // A left turn: distance of the turning point from each wheel along the rear axle
        const fromLeft = L / Math.tan(left), fromRight = L / Math.tan(right);
        expect(left).toBeGreaterThan(right);
        expect(fromRight - fromLeft).toBeCloseTo(track, 9);
        expect((fromLeft + fromRight) / 2).toBeCloseTo(L / Math.tan(steer), 9);
        // Mirrored in a right turn, straight ahead both straight
        expect(ackermann(-steer, L, track, -1)).toBeCloseTo(-left, 12);
        expect(ackermann(0, L, track, 1)).toBe(0);
    });
});

describe('the wheels in their arches', () => {
    const step = (wheels: WheelMotion, target: number, hanging: boolean) => {
        for (let i = 0; i < 4; i++) wheels.setTravel(i, target, hanging, 0.27, DT);
    };

    it('follows the ground up at once and drops at a finite speed', () => {
        const wheels = new WheelMotion();
        step(wheels, 0, false);
        step(wheels, 0.12, false);
        expect(wheels.travel).toEqual([0.12, 0.12, 0.12, 0.12]);
        // Off the ground: one frame later still near the old place, later
        // hanging, and never as far as the sim's bump stop
        step(wheels, -0.27, true);
        expect(wheels.travel[0]).toBeGreaterThan(0.05);
        for (let i = 0; i < 60; i++) step(wheels, -0.27, true);
        expect(wheels.travel[0]).toBeLessThan(-0.1);
        expect(wheels.travel[0]).toBeGreaterThan(-0.2);
        // A wheel in a hollow reaches down to its ground
        for (let i = 0; i < 60; i++) step(wheels, -0.25, false);
        expect(wheels.travel[0]).toBeCloseTo(-0.25, 12);
        // Placed anew it stands there without dropping
        wheels.reset();
        step(wheels, 0, false);
        step(wheels, -0.1, false);
        expect(wheels.travel[0]).toBeGreaterThan(-0.1);
        wheels.reset();
        step(wheels, -0.1, false);
        expect(wheels.travel[0]).toBe(-0.1);
    });

    it('leans the rear wheels in at the top when pressed up (swing axles), the front ones never', () => {
        const wheels = new WheelMotion();
        step(wheels, 0.1, false);
        // About the forward axis (+z) a positive turn moves the top (+y) to
        // the right (-x): the left wheel leans in with +, the right one with -
        expect(wheels.camber[2]).toBeGreaterThan(0.05);
        expect(wheels.camber[3]).toBe(-wheels.camber[2]);
        expect(wheels.camber.slice(0, 2)).toEqual([0, 0]);
    });

    it('spins every wheel by its own speed', () => {
        const wheels = new WheelMotion();
        for (let i = 0; i < 6; i++) {
            wheels.roll(0, 10, DT);
            wheels.roll(2, 0, DT);
            wheels.roll(3, 30, DT);
        }
        expect(wheels.spin[0]).toBeCloseTo(1, 9);
        expect(wheels.spin[2]).toBe(0);
        expect(wheels.spin[3]).toBeCloseTo(3, 9);
    });
});

describe('the pose over the ground', () => {
    const flat = createFlatWorld();

    it('probes the wheels of a remote car onto a slope', () => {
        // 10 % uphill ahead; the car lies in the slope: nose up by atan(0.1)
        const world = createGroundWorld((_x, z) => 0.1 * z);
        const pose = new CarPose('bulli', bulli);
        pose.fromPose({ x: 0, y: 0, z: 0, yaw: 0, pitch: -Math.atan(0.1), roll: 0, scale: 1 });
        const wheels = pose.probe(bulli, world);
        for (const wheel of wheels) {
            expect(wheel.contact).toBe(true);
            expect(wheel.travel).toBeCloseTo(0, 6);
            expect(wheel.y).toBeCloseTo(0.1 * wheel.z, 6);
        }
        expect(pose.groundPitch).toBeCloseTo(-Math.atan(0.1), 6);
        expect(pose.airHeight).toBe(0);
    });

    it('measures the height in the air from the hanging wheels, and lies low on its roof', () => {
        const pose = new CarPose('bulli', bulli);
        pose.fromPose({ x: 0, y: 3, z: 0, yaw: 0.3, pitch: 0, roll: 0, scale: 1 });
        pose.probe(bulli, flat);
        // The wheels hang by the whole travel
        expect(pose.airHeight).toBeCloseTo(3 - bulli.suspTravel, 6);
        // On its roof: the pose point is the car's height above the ground
        pose.fromPose({ x: 0, y: 2.2, z: 0, yaw: 0, pitch: 0, roll: Math.PI, scale: 1 });
        pose.probe(bulli, flat);
        expect(pose.contact).toEqual([false, false, false, false]);
        expect(pose.airHeight).toBeLessThan(0.05);
        expect(turned(UP, pose.orientation).y).toBeCloseTo(-1, 9);
    });

    it("takes the own car's travel between the last two ticks from the sim", () => {
        const pose = new CarPose('bulli', bulli);
        const wheels = createWheelContacts();
        wheels[0].travel = 0.1;
        wheels[3].travel = -0.27;
        wheels[3].contact = false;
        pose.fromTicks(state({}), state({}), 0.5);
        pose.wheelsFromTicks([0, 0, 0, -0.07], wheels, 0.5, flat);
        expect(pose.travel[0]).toBeCloseTo(0.05, 12);
        expect(pose.travel[3]).toBeCloseTo(-0.17, 12);
        expect(pose.contact).toEqual([true, true, true, false]);
    });
});

describe('the wheels and lamps of a car known from its snapshots', () => {
    const r = bulli.wheelRadius;
    const pedals = { throttle: 0, brake: 0, buttons: 0 };

    it('rolls while the tyres hold, whatever the pedals say', () => {
        for (const skid of [0, 60]) {
            const w = estimateWheelSpeeds(17, skid, { throttle: 255, brake: 255, buttons: BTN_HANDBRAKE }, bulli, 1, [0, 0, 0, 0]);
            for (const speed of w) expect(speed).toBeCloseTo(17 / r, 9);
        }
        // Twice the size: the wheels turn half as fast
        expect(estimateWheelSpeeds(17, 0, pedals, bulli, 2, [0, 0, 0, 0])[0]).toBeCloseTo(17 / r / 2, 9);
    });

    it('locks the rear with the handbrake, all four under the brake, and spins the driven ones under power', () => {
        const locked = estimateWheelSpeeds(17, 255, { ...pedals, buttons: BTN_HANDBRAKE }, bulli, 1, [0, 0, 0, 0]);
        expect(locked[0]).toBeCloseTo(17 / r, 9);
        expect(locked[2]).toBe(0);
        const braked = estimateWheelSpeeds(17, 255, { ...pedals, brake: 255 }, bulli, 1, [0, 0, 0, 0]);
        for (const speed of braked) expect(speed).toBeLessThan(0.3 * 17 / r);
        const burnout = estimateWheelSpeeds(0, 255, { ...pedals, throttle: 255 }, bulli, 1, [0, 0, 0, 0]);
        expect(burnout[0]).toBe(0);
        expect(burnout[3] * r).toBeGreaterThan(5);
    });

    it('lights the brake lamps against the motion only, the reversing lamp in reverse', () => {
        const look = { braking: false, reversing: false };
        const lamps = (speed: number, over: Partial<typeof pedals>, gear = 1, grounded = true) =>
            ({ ...driveLook(speed, { ...pedals, ...over }, gear, grounded, look) });
        expect(lamps(10, { brake: 255 })).toEqual({ braking: true, reversing: false });
        expect(lamps(10, { throttle: 255 })).toEqual({ braking: false, reversing: false });
        // The brake pedal drives backwards from a standstill
        expect(lamps(-4, { brake: 255 }, 0)).toEqual({ braking: false, reversing: true });
        expect(lamps(-4, { throttle: 255 }, 0)).toEqual({ braking: true, reversing: true });
        expect(lamps(10, { buttons: BTN_HANDBRAKE })).toEqual({ braking: true, reversing: false });
        expect(lamps(10, { brake: 255 }, 1, false).braking).toBe(false);
    });
});
