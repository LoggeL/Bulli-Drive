import { WHEEL_COUNT } from '../../shared/sim/types.js';
import type { SimWorld } from '../../shared/world/colliders.js';
import { roadStep, type DrawnRoads } from '../world/drawnRoads.js';
import { ROAD_DISTANCE_LIFT, ROAD_LIFT_FROM } from '../world/roadGlsl.js';
import type { CarPose } from './carPose.js';

// A car over a kerb, on screen only: in the sim the road is flat across
// (docs/sim-v3-design.md, 5.5), the drawn sidewalk lies a kerb higher. Each
// wheel is raised to what is drawn under it (world/drawnRoads.ts) and the
// body follows on its springs: up and down, nose and side. Added to the
// car's pose of the frame, after which everything that hangs on the pose -
// camera, shadow, lamps, dust - stands on the pavement as well.

/** The wheels of the drawn car (m, unscaled). */
export interface DrawnWheels {
    /** To the left and ahead of the middle of the axles, FL FR RL RR */
    x: ArrayLike<number>;
    z: ArrayLike<number>;
    radius: number;
    /** How far a wheel goes up into its arch */
    room: number;
}

// Half the width of a tyre with its shoulders (m)
const TYRE_HALF = 0.12;
// The body on its springs: as stiff as the class (suspFreq) times this, and
// damped so that it swings once
const STIFFER = 1.35;
const DAMPING = 0.5;
const STEP = 1 / 120;
const LONGEST = 0.1;
// Below this (cosine of the lean) the car lies on its side or its roof
const UPRIGHT = 0.5;
// A step a wheel took is felt from this height on (m), once it moved up or
// down at least this fast (m/s); a wheel takes at least FASTEST_STEP (s)
const STRIKE_HEIGHT = 0.05;
const STEADY = 0.08;
const FASTEST_STEP = 1 / 30;
const DOWN = 0.6;

/** Up to this distance from the camera (m) a car is seen to stand on a kerb. */
export const KERB_SIGHT = { desktop: 120, mobile: 70, software: 45 } as const;

/** Share of the lift a car shows at a distance: all of it nearby, none from `sight` on. */
export function kerbShare(distance: number, sight: number): number {
    return Math.min(1, Math.max(0, (sight - distance) / (sight * 0.2)));
}

export class KerbRide {
    /** What is drawn under each wheel, over the sim's ground (m) */
    readonly lift = [0, 0, 0, 0];
    /** How far each wheel is raised (m): less than that for one in the air */
    readonly raised = [0, 0, 0, 0];
    // The body: heave, nose up, left side up, each as the lift of a wheel (m), and their speeds
    private heave = 0;
    private nose = 0;
    private side = 0;
    private heaveV = 0;
    private noseV = 0;
    private sideV = 0;
    // The step each wheel is taking: height so far, time, already felt
    private readonly step = [0, 0, 0, 0];
    private readonly stepTime = [0, 0, 0, 0];
    private readonly felt = [false, false, false, false];
    private placed = false;

    /** No road here, or too far away to see: the car stays as the sim has it. */
    rest(pose: CarPose): void {
        for (let i = 0; i < WHEEL_COUNT; i++) {
            this.lift[i] = this.raised[i] = this.step[i] = this.stepTime[i] = pose.wheelLift[i] = 0;
            this.felt[i] = false;
        }
        this.heave = this.nose = this.side = this.heaveV = this.noseV = this.sideV = 0;
        pose.kerb = 0;
        this.placed = false;
    }

    /**
     * Raises the pose of this frame onto the drawn road. distance: to the
     * camera (m), share: 0..1 of the lift that is shown. Returns how hard a
     * wheel took a step (m/s, up or down), 0 = none.
     */
    update(pose: CarPose, wheels: DrawnWheels, roads: DrawnRoads, world: SimWorld, dt: number, distance = 0, share = 1): number {
        const { position: p, orientation: q, geometry: g, scale } = pose;
        // The body's axes: left, up, ahead
        const lx = 1 - 2 * (q.y * q.y + q.z * q.z), ly = 2 * (q.x * q.y + q.w * q.z), lz = 2 * (q.x * q.z - q.w * q.y);
        const ux = 2 * (q.x * q.y - q.w * q.z), uy = 1 - 2 * (q.x * q.x + q.z * q.z), uz = 2 * (q.y * q.z + q.w * q.x);
        const fx = 2 * (q.x * q.z + q.w * q.y), fy = 2 * (q.y * q.z - q.w * q.x), fz = 1 - 2 * (q.x * q.x + q.y * q.y);
        const flat = Math.sqrt(fx * fx + fz * fz) || 1;
        const hx = fx / flat, hz = fz / flat;
        const steerCos = Math.cos(pose.steer), steerSin = Math.sin(pose.steer);
        // The rise of the sim's ground per metre (left is hz, -hx)
        const ahead = -Math.tan(pose.groundPitch), left = Math.tan(pose.groundRoll);
        const slopeX = hx * ahead + hz * left, slopeZ = hz * ahead - hx * left;
        const upright = uy > UPRIGHT;
        // The pose point lies under the centre of gravity
        const cg = g.wheelbase * (g.cgFront - 0.5);
        // Far roads are drawn a little higher (world/roadGlsl.ts)
        const far = Math.max(0, distance - ROAD_LIFT_FROM) * ROAD_DISTANCE_LIFT;
        const snap = pose.jumped || !this.placed;
        let strike = 0;

        for (let i = 0; i < WHEEL_COUNT; i++) {
            const along = (wheels.z[i] + cg) * scale, across = wheels.x[i] * scale;
            const travel = pose.travel[i];
            const x = p.x + fx * along + lx * across + ux * travel;
            const z = p.z + fz * along + lz * across + uz * travel;
            const ground = world.groundHeight(x, z);
            const dirX = i < 2 ? hx * steerCos + hz * steerSin : hx, dirZ = i < 2 ? hz * steerCos - hx * steerSin : hz;
            let lift = roadStep(roads.wheelLift(x, z, dirX, dirZ, wheels.radius * scale, TYRE_HALF * scale, ground, slopeX, slopeZ));
            if (lift > 0) lift = (lift + far) * share;
            this.lift[i] = lift;
            // In the air (the springs all the way out) only what the tyre
            // would sink into it; on its side or roof the body lies on it
            const over = !upright ? pose.airHeight : pose.contact[i] ? 0 : p.y + fy * along + ly * across + uy * travel - ground;
            const raised = Math.max(0, lift - Math.max(0, over));
            const hit = snap || !pose.contact[i] ? this.settle(i) : this.feel(i, raised - this.raised[i], dt);
            if (hit > strike) strike = hit;
            this.raised[i] = raised;
        }
        this.placed = true;
        this.spring(pose, wheels, snap, upright, dt);

        // The body on the plane, seen from the pose point; the wheels do the rest
        const halfBase = Math.abs(wheels.z[0] - wheels.z[2]) / 2 || 1, halfTrack = Math.abs(wheels.x[0] - wheels.x[1]) / 2 || 1;
        for (let i = 0; i < WHEEL_COUNT; i++) pose.wheelLift[i] = upright ? (this.raised[i] - this.bodyAt(i)) * uy : 0;
        pose.raise(
            this.heave - this.nose * cg / halfBase, -Math.atan(this.nose / (halfBase * scale)), Math.atan(this.side / (halfTrack * scale))
        );
        // And the ground it stands on, for the shadow
        const [a, b, c, d] = this.lift;
        const rise = (a + b - c - d) / 4;
        pose.kerb = (a + b + c + d) / 4 - rise * cg / halfBase;
        pose.ground += pose.kerb;
        pose.groundPitch -= rise / (halfBase * scale);
        pose.groundRoll += (a - b + c - d) / 4 / (halfTrack * scale);
        return strike;
    }

    private bodyAt(i: number): number {
        return this.heave + (i < 2 ? this.nose : -this.nose) + (i % 2 === 0 ? this.side : -this.side);
    }

    private spring(pose: CarPose, wheels: DrawnWheels, snap: boolean, upright: boolean, dt: number): void {
        const [a, b, c, d] = this.raised;
        const heave = (a + b + c + d) / 4;
        const nose = upright ? (a + b - c - d) / 4 : 0, side = upright ? (a - b + c - d) / 4 : 0;
        if (snap) {
            this.heave = heave;
            this.nose = nose;
            this.side = side;
            this.heaveV = this.noseV = this.sideV = 0;
            return;
        }
        const w = 2 * Math.PI * pose.geometry.suspFreq * STIFFER, k = w * w, damp = 2 * DAMPING * w;
        const span = Math.min(LONGEST, dt), steps = Math.ceil(span / STEP - 1e-6), h = steps ? span / steps : 0;
        for (let n = 0; n < steps; n++) {
            this.heaveV += ((heave - this.heave) * k - this.heaveV * damp) * h;
            this.noseV += ((nose - this.nose) * k - this.noseV * damp) * h;
            this.sideV += ((side - this.side) * k - this.sideV * damp) * h;
            this.heave += this.heaveV * h;
            this.nose += this.noseV * h;
            this.side += this.sideV * h;
        }
        if (!upright) return;
        // A wheel that is all the way up in its arch takes the body along
        const room = Math.min(pose.geometry.suspTravel, wheels.room) * pose.scale;
        for (let round = 0; round < 2; round++) {
            for (let i = 0; i < WHEEL_COUNT; i++) {
                const over = (Math.max(0, pose.travel[i]) + this.raised[i] - this.bodyAt(i) - room) / 3;
                if (over <= 0 || this.raised[i] === 0) continue;
                this.heave += over;
                this.nose += i < 2 ? over : -over;
                this.side += i % 2 === 0 ? over : -over;
                this.heaveV = Math.max(0, this.heaveV);
            }
        }
    }

    private settle(i: number): number {
        this.step[i] = this.stepTime[i] = 0;
        this.felt[i] = false;
        return 0;
    }

    // Adds up the step a wheel takes; one blow per step, as it is high enough
    private feel(i: number, change: number, dt: number): number {
        if (dt <= 0) return 0;
        if (Math.abs(change) < STEADY * dt || change * this.step[i] < 0) return this.settle(i);
        this.step[i] += change;
        this.stepTime[i] += dt;
        const height = Math.abs(this.step[i]);
        if (this.felt[i] || height < STRIKE_HEIGHT) return 0;
        this.felt[i] = true;
        return height / Math.max(FASTEST_STEP, this.stepTime[i]) * (this.step[i] > 0 ? 1 : DOWN);
    }
}
