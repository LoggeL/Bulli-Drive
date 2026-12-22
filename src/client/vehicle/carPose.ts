import * as THREE from 'three';
import { BTN_HANDBRAKE } from '../../shared/sim/constants.js';
import {
    createWheelContacts, WHEEL_COUNT, type CarClassId, type VehicleInput, type VehicleParams, type VehicleState, type WheelContact
} from '../../shared/sim/types.js';
import { probeWheels } from '../../shared/sim/wheels.js';
import type { SimWorld } from '../../shared/world/colliders.js';

// From the sim's rigid body to the picture (docs/sim-v3-design.md, 2 and 5).
// Nothing here invents a motion: the attitude, the travel and the speed of
// every wheel come from the sim, interpolated between its ticks. This only
// carries them over:
// - CarPose: the body's position and attitude, the ground plane under it
//   (contact shadow), the four wheels,
// - the model's place on the pose: the sim's point lies under the centre of
//   gravity, the model's origin near the middle of its axles,
// - the wheels of the model, which stand a little apart from the sim's.
// The one thing the sim does not know is the kerb: vehicle/kerbRide.ts lifts
// the finished pose onto the drawn sidewalk (raise, wheelLift, kerb).

/** The part of the car's parameters that places its wheels. */
export type WheelGeometry = Pick<VehicleParams, 'wheelbase' | 'cgFront' | 'trackWidth' | 'wheelRadius' | 'suspTravel' | 'suspFreq'>;

type Attitude = Pick<VehicleState, 'yaw' | 'pitch' | 'roll'>;
type Placed = Pick<VehicleState, 'x' | 'y' | 'z' | 'yaw' | 'pitch' | 'roll' | 'scale'>;
interface PoseOffset { x: number; y: number; z: number; yaw: number; pitch?: number; roll?: number }

const TWO_PI = Math.PI * 2;
// Height of the body (m, the drawn models), for the height over the ground
// of a car that lies on its side or its roof
const BODY_HEIGHT: Record<CarClassId, number> = { bulli: 2.2, pickup: 2.2, sport: 1.5, beetle: 1.65, jeep: 1.75 };

const _euler = new THREE.Euler(0, 0, 0, 'YXZ');
const _from = new THREE.Quaternion();
const _to = new THREE.Quaternion();
const _axis = new THREE.Vector3();
const _probe = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0 };

export function wrapAngle(angle: number): number {
    return angle - TWO_PI * Math.floor((angle + Math.PI) / TWO_PI);
}

/** The sim's attitude (Euler angles Y-X-Z, pitch + = nose down, roll + = left side up) as a rotation. */
export function attitudeQuaternion(a: Attitude, out: THREE.Quaternion): THREE.Quaternion {
    return out.setFromEuler(_euler.set(a.pitch, a.yaw, a.roll, 'YXZ'));
}

/**
 * The attitude between two ticks, along the shortest turn: also through a
 * rollover, where the Euler angles jump by half a turn.
 */
export function blendAttitude(a: Attitude, b: Attitude, alpha: number, out: THREE.Quaternion): THREE.Quaternion {
    attitudeQuaternion(a, _from);
    attitudeQuaternion(b, _to);
    return out.slerpQuaternions(_from, _to, alpha);
}

/**
 * Where the model's origin lies on the car's long axis, seen from the sim's
 * pose point (m, + = ahead). The pose point is under the centre of gravity,
 * cgFront · L behind the front axle; axleMid is the middle of the model's
 * own axles in its coordinates.
 */
export function modelOffset(geometry: WheelGeometry, axleMid: number): number {
    return geometry.wheelbase * (geometry.cgFront - 0.5) - axleMid;
}

/**
 * Suspension travel (m) at a wheel of the model from the travel of the sim's
 * four wheels (FL, FR, RL, RR), x to the left and z ahead of the middle of
 * the axles. All four lie on the twisted plane through the sim's wheels, so
 * a wheel of the model stands on the ground where its axles stand a little
 * apart from the sim's.
 */
export function travelAt(travel: ArrayLike<number>, geometry: WheelGeometry, x: number, z: number): number {
    const side = x / (geometry.trackWidth / 2), along = z / (geometry.wheelbase / 2);
    return ((1 + along) * ((1 + side) * travel[0] + (1 - side) * travel[1])
        + (1 - along) * ((1 + side) * travel[2] + (1 - side) * travel[3])) / 4;
}

/**
 * Ackermann: both front wheels turn about the same point, so the inner one
 * turns more than the sim's single road wheel angle and the outer one less.
 * side: +1 the left wheel, -1 the right one; steer + = left.
 */
export function ackermann(steer: number, wheelbase: number, track: number, side: number): number {
    const tan = Math.tan(steer);
    return Math.atan2(wheelbase * tan, wheelbase - side * track / 2 * tan);
}

// What a hanging wheel shows of the sim's travel, and how fast it drops
// there (m/s): the sim's wheels follow the ground at once
const DROOP = 0.6;
const DROP_SPEED = 2.4;
// The rear wheels hang on swing axles this long (m): they tuck in under the
// body when they hang and lean in at the top when they are pressed up
const SWING_ARM = 0.95;
const MAX_CAMBER = 0.14;

/** The four wheels of the model: travel, spin, steering and camber. */
export class WheelMotion {
    /** Hub over its rest position on the body (m, + = up into the arch) */
    readonly travel = [0, 0, 0, 0];
    /** Turned so far (rad, + = rolling forwards) */
    readonly spin = [0, 0, 0, 0];
    readonly steer = [0, 0, 0, 0];
    /** Lean of the wheel (rad about the forward axis) */
    readonly camber = [0, 0, 0, 0];
    private placed = false;

    /** Starts over: the wheels stand where the next pose has them. */
    reset(): void {
        this.placed = false;
    }

    /**
     * One frame. target: travel at this wheel (m), hanging: no wheel of that
     * corner touches the ground. Pressed up a wheel follows at once, so no
     * tyre sinks into the ground; down it drops at a finite speed.
     */
    setTravel(i: number, target: number, hanging: boolean, suspTravel: number, dt: number): void {
        const goal = Math.min(suspTravel, Math.max(target, hanging ? -suspTravel * DROOP : -suspTravel));
        this.travel[i] = this.placed ? Math.max(goal, this.travel[i] - DROP_SPEED * dt) : goal;
        if (i >= 2) {
            const lean = Math.max(-MAX_CAMBER, Math.min(MAX_CAMBER, this.travel[i] / SWING_ARM));
            this.camber[i] = i % 2 === 0 ? lean : -lean;
        }
        if (i === WHEEL_COUNT - 1) this.placed = true;
    }

    /** Turns wheel i on by its angular speed (rad/s) over dt. */
    roll(i: number, speed: number, dt: number): void {
        this.spin[i] = (this.spin[i] + speed * dt) % TWO_PI;
    }
}

/**
 * Angular speed of the wheels (FL, FR, RL, RR) of a car known only from its
 * snapshots, which carry the speed over the ground and how hard the tyres
 * slide: the wheels roll, unless the pedals and the slide say that they
 * lock or spin.
 */
export function estimateWheelSpeeds(
    speed: number, skid: number, input: Pick<VehicleInput, 'throttle' | 'brake' | 'buttons'>, geometry: WheelGeometry, scale: number, out: number[]
): number[] {
    const rolling = speed / (geometry.wheelRadius * scale);
    const slide = Math.min(1, Math.max(0, skid / 255));
    out[0] = out[1] = out[2] = out[3] = rolling;
    if (slide < 0.35) return out;
    if ((input.buttons & BTN_HANDBRAKE) !== 0) {
        out[2] = out[3] = rolling * (1 - slide);
    } else if (input.brake > 128 && speed > 1) {
        for (let i = 0; i < WHEEL_COUNT; i++) out[i] = rolling * (1 - slide * 0.85);
    } else if (input.throttle > 128 && speed > -1) {
        out[2] = out[3] = Math.max(rolling, (speed + slide * 9) / (geometry.wheelRadius * scale));
    }
    return out;
}

/** The pose of a car on screen this frame. */
export class CarPose {
    /** The sim's pose point: under the centre of gravity, on the ground at rest (world, m) */
    readonly position = new THREE.Vector3();
    readonly orientation = new THREE.Quaternion();
    /** The same attitude as Euler angles (YXZ) */
    yaw = 0;
    pitch = 0;
    roll = 0;
    scale = 1;
    /** Ground under the car: height at the pose point, tilt along and across the car */
    ground = 0;
    groundPitch = 0;
    groundRoll = 0;
    /** Height of the car over the sim's ground (m), 0 while a wheel touches it */
    airHeight = 0;
    /** What is drawn under the car lies this much over the sim's ground (m, vehicle/kerbRide.ts); part of ground */
    kerb = 0;
    /** What each drawn wheel moves on its springs because of it (m, world), on top of travel */
    readonly wheelLift = [0, 0, 0, 0];
    /** Travel (m, world) and contact of the sim's wheels, FL FR RL RR */
    readonly travel = [0, 0, 0, 0];
    readonly contact = [true, true, true, true];
    /** Angular speed of the wheels (rad/s) and radius of the sim's tyre (m, world) */
    readonly wheelSpeed = [0, 0, 0, 0];
    steer = 0;
    /** Moved somewhere else: no easing from the old place */
    jumped = true;
    private readonly wheels: WheelContact[] = createWheelContacts();

    constructor(readonly classId: CarClassId, readonly geometry: WheelGeometry) {}

    /** The car was placed anew (spawn, reset, teleport). */
    reset(): void {
        this.jumped = true;
    }

    /** Between two ticks of the sim, plus the render offset of the prediction. */
    fromTicks(prev: VehicleState, curr: VehicleState, alpha: number, offset: PoseOffset | null = null): void {
        this.position.set(
            prev.x + (curr.x - prev.x) * alpha,
            prev.y + (curr.y - prev.y) * alpha,
            prev.z + (curr.z - prev.z) * alpha
        );
        blendAttitude(prev, curr, alpha, this.orientation);
        this.scale = prev.scale + (curr.scale - prev.scale) * alpha;
        this.steer = prev.steerAngle + (curr.steerAngle - prev.steerAngle) * alpha;
        const w = this.wheelSpeed;
        w[0] = prev.wFL + (curr.wFL - prev.wFL) * alpha;
        w[1] = prev.wFR + (curr.wFR - prev.wFR) * alpha;
        w[2] = prev.wRL + (curr.wRL - prev.wRL) * alpha;
        w[3] = prev.wRR + (curr.wRR - prev.wRR) * alpha;
        if (offset) this.shift(offset);
        else this.readAngles();
    }

    /** A pose from the snapshots (remote cars). */
    fromPose(p: Placed): void {
        this.position.set(p.x, p.y, p.z);
        attitudeQuaternion(p, this.orientation);
        this.scale = p.scale;
        this.readAngles();
    }

    /** Moves by an offset and adds its angles (net/renderOffset.ts). */
    shift(offset: PoseOffset): void {
        this.position.x += offset.x;
        this.position.y += offset.y;
        this.position.z += offset.z;
        this.readAngles();
        this.yaw = wrapAngle(this.yaw + offset.yaw);
        this.pitch += offset.pitch ?? 0;
        this.roll = wrapAngle(this.roll + (offset.roll ?? 0));
        attitudeQuaternion(this, this.orientation);
    }

    /** Blends towards another pose (0 = this one, 1 = the other). */
    blend(other: CarPose, weight: number): void {
        this.position.lerp(other.position, weight);
        this.orientation.slerp(other.orientation, weight);
        this.readAngles();
    }

    /** Lifts the car by y (m) and turns it a little about its own axes (rad, pitch + = nose down, roll + = left side up). */
    raise(y: number, pitch: number, roll: number): void {
        this.position.y += y;
        if (pitch === 0 && roll === 0) return;
        this.orientation.multiply(_to.set(pitch / 2, 0, roll / 2, 1).normalize());
        this.readAngles();
    }

    private readAngles(): void {
        _euler.setFromQuaternion(this.orientation, 'YXZ');
        this.pitch = _euler.x;
        this.yaw = _euler.y;
        this.roll = _euler.z;
    }

    /**
     * The wheels of the last two ticks (the own car, the sim's telemetry):
     * travel between them; a wheel that lost the ground hangs at once.
     */
    wheelsFromTicks(prevTravel: ArrayLike<number>, wheels: readonly WheelContact[], alpha: number, world: SimWorld): void {
        for (let i = 0; i < WHEEL_COUNT; i++) {
            this.travel[i] = prevTravel[i] + (wheels[i].travel - prevTravel[i]) * alpha;
            this.contact[i] = wheels[i].contact;
        }
        this.readGround(world);
    }

    /** The wheels from the pose and the ground alone (remote cars). Returns them for the effects. */
    probe(params: VehicleParams, world: SimWorld): readonly WheelContact[] {
        const p = _probe;
        p.x = this.position.x; p.y = this.position.y; p.z = this.position.z;
        p.yaw = this.yaw; p.pitch = this.pitch; p.roll = this.roll;
        probeWheels(p, params, this.scale, world, this.wheels);
        for (let i = 0; i < WHEEL_COUNT; i++) {
            this.travel[i] = this.wheels[i].travel;
            this.contact[i] = this.wheels[i].contact;
        }
        this.readGround(world);
        return this.wheels;
    }

    /** The ground plane under the wheels, and how high the car is over it. */
    private readGround(world: SimWorld): void {
        const { x, y, z } = this.position;
        const g = this.geometry, s = this.scale;
        const fx = Math.sin(this.yaw), fz = Math.cos(this.yaw);
        const front = g.wheelbase * g.cgFront * s, rear = -g.wheelbase * (1 - g.cgFront) * s, half = g.trackWidth / 2 * s;
        const ground = world.groundHeight;
        this.ground = ground(x, z);
        this.groundPitch = Math.atan2(ground(x + fx * rear, z + fz * rear) - ground(x + fx * front, z + fz * front), front - rear);
        this.groundRoll = Math.atan2(ground(x + fz * half, z - fx * half) - ground(x - fz * half, z + fx * half), 2 * half);

        if (this.contact[0] || this.contact[1] || this.contact[2] || this.contact[3]) {
            this.airHeight = 0;
            return;
        }
        // The lowest wheel (hanging), or the lowest part of the body when it
        // lies on its side or its roof
        const left = _axis.set(1, 0, 0).applyQuaternion(this.orientation).y;
        const ahead = _axis.set(0, 0, 1).applyQuaternion(this.orientation).y;
        const up = _axis.set(0, 1, 0).applyQuaternion(this.orientation).y;
        let low = Infinity;
        for (let i = 0; i < WHEEL_COUNT; i++) {
            low = Math.min(low, y + ahead * (i < 2 ? front : rear) + left * (i % 2 === 0 ? half : -half) + up * this.travel[i]);
        }
        if (up < 0.5) {
            const height = BODY_HEIGHT[this.classId] * s / 2;
            low = Math.min(low, y + up * height - Math.abs(up) * height - Math.abs(left) * half);
        }
        this.airHeight = Math.max(0, low - this.ground);
    }
}

/** What the lamps show of the pedals and the gear. */
export interface DriveLook {
    braking: boolean;
    reversing: boolean;
}

/** The brake light while a pedal or the handbrake slows the car down, the reversing light in reverse. */
export function driveLook(
    speed: number, input: Pick<VehicleInput, 'throttle' | 'brake' | 'buttons'>, gear: number, grounded: boolean, out: DriveLook
): DriveLook {
    out.braking = grounded && ((input.brake > 20 && speed > 0.5)
        || (input.throttle > 20 && speed < -0.5)
        || ((input.buttons & BTN_HANDBRAKE) !== 0 && Math.abs(speed) > 0.5));
    out.reversing = gear === 0 || speed < -1;
    return out;
}
