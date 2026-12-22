import * as THREE from 'three';
import { CONFIG } from '../config.js';
import type { SimWorld } from '../../shared/world/colliders.js';
import { CAMERA_MODES, type CameraMode } from './cameraModes.js';
import { besideAwnings, liftOverAwnings, type ShopFront } from './awnings.js';
import { sightLine } from './occlusion.js';

// The camera on the car. It hangs behind it on springs: it swings in behind
// the way the car travels, falls back when the car pulls away and closes in
// when it brakes, leans a little in corners, widens with the speed, trembles
// on rough ground, and stays out of the ground and the houses. In flight and
// while the car rolls over it holds its heading. Three views (near, far, on
// the hood), and the player can look around in each of them; it swings back
// on its own. The numbers of a view live in its profile.

export interface ChaseProfile {
    height: number;
    distance: number;
    lookAtY: number;
    lookAhead: number;
    speedLookAhead: number;
    // Distance grows with the speed ratio and while boosting
    distanceSpeedGain: number;
    distanceBoostGain: number;
    baseFov: number;
    mobileFov: number;
    speedFov: number;
    boostFov: number;
    maxFov: number;
    // Distance and height in a portrait window (narrower than high), where
    // the car would otherwise fill half the width; the height at most
    // portraitMaxHeight
    portraitScale: number;
    portraitMaxHeight: number;
    // ... and how much lower it looks there (m): the car stands higher in the
    // picture, clear of the thumb controls
    portraitLookDrop: number;
    // Spring of the heading (rad/s, critically damped): the camera trails a
    // steady turn by 2 · rate / spring
    yawSpring: number;
    // The camera moves along with the car's filtered speed (followDamping,
    // 1/s) and closes the rest of the gap at positionDamping (1/s): no lag
    // at a steady speed, but a crash throws it on towards the car
    followDamping: number;
    positionDamping: number;
    // Weight: metres the camera falls back per m/s² of acceleration, and
    // how far it leans per m/s² sideways (rad)
    surge: number;
    lean: number;
    // Vertical follow (docs/phase-1a-design.md, 26.8): the height the rig
    // follows moves with a filtered vertical speed (verticalSpeedDamping,
    // 1/s) and closes the remaining gap at verticalDamping (1/s). No lag on
    // a steady climb, while take-off and landing (the vertical speed jumps)
    // ease in and out instead of jolting the picture.
    verticalSpeedDamping: number;
    verticalDamping: number;
    lookDamping: number;
    fovDamping: number;
}

// Close and low (docs/sim-v3-design.md, 5): the car fills about a fifth of
// a 16:9 screen's width
export const RACE_CAMERA: ChaseProfile = {
    height: 3.1,
    distance: 8.3,
    lookAtY: 1.35,
    lookAhead: 4,
    speedLookAhead: 6,
    distanceSpeedGain: 0.24,
    distanceBoostGain: 0.08,
    baseFov: 58,
    mobileFov: 60,
    speedFov: 14,
    boostFov: 5,
    maxFov: 80,
    portraitScale: 1.55,
    // Below the heads of the signal arms over the lanes (5.06 m and up,
    // streetFurniture.ts) with something to spare: at 5 m one hung right
    // before the lens where the street falls away
    portraitMaxHeight: 4.4,
    portraitLookDrop: 0.35,
    yawSpring: 8,
    followDamping: 8,
    positionDamping: 14,
    surge: 0.075,
    lean: 0.003,
    verticalSpeedDamping: 10,
    verticalDamping: 5,
    lookDamping: 12,
    fovDamping: 5
};

// Farther back and higher, for the overview
export const FAR_CAMERA: ChaseProfile = { ...RACE_CAMERA, height: 4.7, distance: 12.5, lookAtY: 1.5, portraitScale: 1.4, surge: 0.06, lean: 0.002 };

// Field of view on the hood: wider, the road is close
const HOOD_FOV = { base: 66, speed: 9, max: 82 };
// Share of the car's attitude the view on the hood takes on
const HOOD_ATTITUDE = 0.8;

// Share of the slip angle the camera swings towards the travel direction
// while drifting (full from 10 m/s)
export const RACE_CAMERA_SLIP_BLEND = 0.5;
// Seconds a change of the view takes
const BLEND_S = 0.4;
// After looking around: seconds until the camera swings back, and how fast (1/s)
const LOOK_HOLD_S = 0.9;
const LOOK_RETURN = 2.6;
const LOOK_UP = -0.28;
const LOOK_DOWN = 1.15;
// Clear of the ground and of walls (m)
const GROUND_CLEARANCE = 0.6;
const WALL_CLEARANCE = 0.35;
// The point on the car that must stay in sight (m over its origin)
const SIGHT_HEIGHT = 1.5;
const NO_FRONTS: readonly ShopFront[] = [];
const _aside = { x: 0, z: 0 };

export interface ChaseTarget {
    position: THREE.Vector3;
    // Heading the camera swings in behind (chaseHeading)
    yaw: number;
    // 0..1, speed relative to the current top speed
    speedRatio: number;
    boost: boolean;
    // Optional lateral slip angle (rad) for gentle drift counter-framing
    slipAngle?: number;
    // Optional wheel height above terrain (m) for crest/airtime downward look bias
    airHeight?: number;
    // Optional reverse flag for smooth reverse peek
    reverse?: boolean;
    // How rough the ground under the wheels is at this speed (0..1)
    rough?: number;
    // The place on the hood and the car's attitude; without it the view on
    // the hood falls back to the near one
    hood?: { position: THREE.Vector3; orientation: THREE.Quaternion } | null;
    // What the camera must not go into, and what hangs in its way
    world?: SimWorld | null;
    fronts?: readonly ShopFront[];
}

function dampingFactor(rate: number, dt: number): number {
    return 1 - Math.exp(-rate * Math.min(dt, 0.1));
}

function wrap(angle: number): number {
    return Math.atan2(Math.sin(angle), Math.cos(angle));
}

function clamp(v: number, lo: number, hi: number): number {
    return v < lo ? lo : v > hi ? hi : v;
}

/**
 * The heading the camera swings in behind: the car's, turned towards the
 * way it slides. In flight and while the car lies on its side or roof the
 * way it travels, however the body turns; standing there, the last heading.
 * upright: height of the car's up axis (1 = on its wheels).
 */
export function chaseHeading(previous: number, yaw: number, vx: number, vz: number, airHeight: number, upright: number): number {
    if (airHeight > 0.35 || upright < 0.6) {
        if (vx * vx + vz * vz < 9) return previous;
        const travel = Math.atan2(vx, vz);
        // Never swing round to the other side for a car flying backwards
        return Math.abs(wrap(travel - previous)) < 1.7 ? travel : previous;
    }
    const u = vx * Math.sin(yaw) + vz * Math.cos(yaw);
    if (u <= 1) return yaw;
    const slip = Math.atan2(vx * Math.cos(yaw) - vz * Math.sin(yaw), u);
    return yaw + RACE_CAMERA_SLIP_BLEND * slip * Math.min(1, u / 10);
}

let activeChaseCamera: ChaseCamera | null = null;

/** Triggers subtle micro-shake / FOV punch on the active ChaseCamera (no-op if none active). */
export function kickActiveChaseCamera(shake: number, fovDeg = 0): void {
    if (!activeChaseCamera) return;
    if (shake > 0) activeChaseCamera.kickShake(shake);
    if (fovDeg > 0) activeChaseCamera.kickBoostFov(fovDeg);
}

const HALF_TURN = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI);
const _level = new THREE.Quaternion();
const _turn = new THREE.Quaternion();
const _euler = new THREE.Euler();
const _matrix = new THREE.Matrix4();
const _up = new THREE.Vector3(0, 1, 0);

export class ChaseCamera {
    mode: CameraMode = 'near';
    // Phones and narrow windows get a wider picture
    mobile = false;
    // No trembling, leaning and punches (prefers-reduced-motion)
    calm = false;
    private readonly profiles: { near: ChaseProfile; far: ChaseProfile };
    private readonly base = new THREE.Vector3();
    private readonly cameraTarget = new THREE.Vector3();
    private readonly desiredLookAt = new THREE.Vector3();
    private readonly smoothedLookAt = new THREE.Vector3();
    private readonly lastCarPosition = new THREE.Vector3();
    private readonly eye = new THREE.Vector3();
    private readonly view = new THREE.Quaternion();
    private cameraYaw = 0;
    private yawRate = 0;
    private rigReady = false;
    // The height the rig follows and its vertical speed
    private followY = 0;
    private followVy = 0;
    // The speed it follows across the ground
    private followVx = 0;
    private followVz = 0;
    // Forward speed and acceleration of the car as the camera feels them
    private speed = 0;
    private accel = 0;
    // Dynamic feel layers (zero effect when idle)
    private shakeAmp = 0;
    private shakePhase = 0;
    private rumble = 0;
    private fovKick = 0;
    private driftShift = 0;
    private reverseBlend = 0;
    private airLookBias = 0;
    // Share of the way to its place the camera can go before a wall, and
    // how far the ground lifts it
    private clear = 1;
    private lift = 0;
    // How far it moved aside from the awnings along a shop front
    private readonly aside = { x: 0, z: 0 };
    // Looking around: angles from the view's own direction
    private lookYaw = 0;
    private lookPitch = 0;
    private lookHeld = false;
    private lookIdle = 0;
    private stickYaw = 0;
    private stickPitch = 0;
    private stickOn = false;
    // Change of view: from which one, where it was seen from, how far on
    private shown: CameraMode = 'near';
    private blend = 1;
    private readonly fromOffset = new THREE.Vector3();
    private readonly fromView = new THREE.Quaternion();
    private fromFov = 60;

    constructor(near: ChaseProfile, far: ChaseProfile = FAR_CAMERA) {
        this.profiles = { near, far };
        this.refreshEnvelope();
    }

    refreshEnvelope() {
        const matches = (query: string) => typeof window.matchMedia === 'function' && window.matchMedia(query).matches;
        this.mobile = matches('(max-width: 768px), (pointer: coarse)');
        this.calm = matches('(prefers-reduced-motion: reduce)');
    }

    get baseFov(): number {
        return this.mobile ? this.profiles.near.mobileFov : this.profiles.near.baseFov;
    }

    /** The next view: near, far, on the hood. */
    cycleMode(): CameraMode {
        this.mode = CAMERA_MODES[(CAMERA_MODES.indexOf(this.mode) + 1) % CAMERA_MODES.length];
        return this.mode;
    }

    /** Looking around with a drag: turns the view by these angles (rad, + = left / from above). */
    lookBy(yaw: number, pitch: number): void {
        this.lookHeld = true;
        this.lookIdle = 0;
        this.lookYaw = wrap(this.lookYaw + yaw);
        this.lookPitch = clamp(this.lookPitch + pitch, LOOK_UP, LOOK_DOWN);
    }

    /** The drag ended: the view swings back after a moment. */
    lookRelease(): void {
        this.lookHeld = false;
    }

    /** Looking around with the right stick (x right, y down, -1..1): as far as it is pushed. */
    lookStick(x: number, y: number): void {
        const on = x !== 0 || y !== 0;
        if (on) {
            this.stickYaw = -x * Math.PI * 0.85;
            this.stickPitch = y < 0 ? -y * LOOK_UP : y * LOOK_DOWN * 0.8;
        } else if (this.stickOn) {
            // Let go: back at once
            this.lookIdle = LOOK_HOLD_S;
        }
        this.stickOn = on;
    }

    /** Adds a brief, damped micro-shake impulse (e.g. boost pad, drift mini-turbo, hard landing). */
    kickShake(intensity: number): void {
        this.shakeAmp = Math.min(0.14, Math.max(this.shakeAmp, Math.max(0, intensity)));
    }

    /** Adds a temporary FOV punch (degrees) that smoothly settles back to target FOV. */
    kickBoostFov(degrees = 4.5): void {
        this.fovKick = Math.min(8, Math.max(this.fovKick, Math.max(0, degrees)));
    }

    /**
     * Moves the camera towards its place on the target. With snap (spawn,
     * teleport) or a jump of more than CONFIG.cameraTeleportDistance it jumps
     * there directly. Returns whether it snapped.
     */
    update(dt: number, camera: THREE.PerspectiveCamera, target: ChaseTarget, snap: boolean): boolean {
        activeChaseCamera = this;
        const mode: CameraMode = this.mode === 'hood' && !target.hood ? 'near' : this.mode;
        const teleportSq = CONFIG.cameraTeleportDistance * CONFIG.cameraTeleportDistance;
        const jump = !this.rigReady || snap || this.lastCarPosition.distanceToSquared(target.position) > teleportSq;
        const step = Math.min(Math.max(dt, 0), 0.1);

        if (jump) this.settle(target, mode);
        else this.follow(step, target, mode === 'far' ? this.profiles.far : this.profiles.near);
        this.lookAround(step);

        // The chase rig keeps running under the view on the hood, so the
        // change back finds it in place
        let fov = this.chase(jump, step, camera.aspect, target, mode === 'far' ? this.profiles.far : this.profiles.near);
        if (mode === 'hood') {
            this.onHood(target);
            fov = Math.min(HOOD_FOV.max, HOOD_FOV.base + target.speedRatio * HOOD_FOV.speed + (target.boost ? 3 : 0) + this.fovKick * 0.6);
        }

        if (mode !== this.shown) {
            this.shown = mode;
            this.blend = jump ? 1 : 0;
            this.fromOffset.copy(camera.position).sub(this.lastCarPosition);
            this.fromView.copy(camera.quaternion);
            this.fromFov = camera.fov;
        }
        const punch = this.profiles.near.fovDamping;
        if (jump) {
            this.blend = 1;
            camera.fov = fov;
        } else if (this.blend < 1) {
            this.blend = Math.min(1, this.blend + step / BLEND_S);
            const t = this.blend * this.blend * (3 - 2 * this.blend);
            this.eye.sub(target.position).lerpVectors(this.fromOffset, this.eye, t).add(target.position);
            this.view.slerpQuaternions(this.fromView, this.view, t);
            camera.fov = this.fromFov + (fov - this.fromFov) * t;
        } else {
            camera.fov += (fov - camera.fov) * dampingFactor(punch, dt);
        }
        camera.position.copy(this.eye);
        camera.quaternion.copy(this.view);
        if (!jump && !this.calm) this.tremble(camera, mode === 'hood' ? 0.35 : 1);
        camera.updateProjectionMatrix();
        this.lastCarPosition.copy(target.position);
        this.rigReady = true;
        return jump;
    }

    // Everything at rest behind the target
    private settle(target: ChaseTarget, mode: CameraMode): void {
        this.cameraYaw = target.yaw;
        this.followY = target.position.y;
        this.yawRate = this.followVx = this.followVy = this.followVz = this.speed = this.accel = 0;
        this.shakeAmp = this.rumble = this.fovKick = this.driftShift = this.airLookBias = 0;
        this.lookYaw = this.lookPitch = 0;
        this.reverseBlend = target.reverse ? 1 : 0;
        this.lift = 0;
        this.shown = mode;
    }

    // The springs and filters of one frame
    private follow(dt: number, target: ChaseTarget, p: ChaseProfile): void {
        const car = target.position, last = this.lastCarPosition;
        // Critically damped, in substeps that stay stable at 10 fps
        for (let n = Math.ceil(dt / 0.02), h = dt / Math.max(1, n); n > 0; n--) {
            const w = p.yawSpring;
            this.yawRate += (w * w * wrap(target.yaw - this.cameraYaw) - 2 * w * this.yawRate) * h;
            this.cameraYaw += this.yawRate * h;
        }
        if (dt > 0) {
            const vy = (car.y - last.y) / dt;
            this.followVy += (vy - this.followVy) * dampingFactor(p.verticalSpeedDamping, dt);
            this.followY += this.followVy * dt;
            this.followY += (car.y - this.followY) * dampingFactor(p.verticalDamping, dt);

            const vx = (car.x - last.x) / dt, vz = (car.z - last.z) / dt;
            const pull = dampingFactor(p.followDamping, dt);
            this.followVx += (vx - this.followVx) * pull;
            this.followVz += (vz - this.followVz) * pull;
            const dx = this.followVx * dt, dz = this.followVz * dt;
            this.base.set(this.base.x + dx, this.base.y, this.base.z + dz);
            this.smoothedLookAt.set(this.smoothedLookAt.x + dx, this.smoothedLookAt.y, this.smoothedLookAt.z + dz);

            const v = vx * Math.sin(this.cameraYaw) + vz * Math.cos(this.cameraYaw);
            const before = this.speed;
            this.speed += (v - before) * dampingFactor(9, dt);
            this.accel += (clamp((this.speed - before) / dt, -14, 14) - this.accel) * dampingFactor(4, dt);
        }
        this.shakeAmp *= Math.exp(-11 * dt);
        if (this.shakeAmp < 1e-4) this.shakeAmp = 0;
        this.shakePhase += dt * 58;
        this.rumble += ((target.rough ?? 0) - this.rumble) * dampingFactor(6, dt);
        this.fovKick *= Math.exp(-4.5 * dt);
        if (this.fovKick < 1e-3) this.fovKick = 0;

        const drift = target.slipAngle ? clamp(-target.slipAngle * 1.15, -0.9, 0.9) : 0;
        this.driftShift += (drift - this.driftShift) * dampingFactor(5.5, dt);
        this.reverseBlend += ((target.reverse ? 1 : 0) - this.reverseBlend) * dampingFactor(4.5, dt);
        const airH = target.airHeight ?? 0;
        const bias = airH > 1.2 ? -Math.min(1.6, (airH - 1.2) * 0.28) : 0;
        this.airLookBias += (bias - this.airLookBias) * dampingFactor(5, dt);
    }

    private lookAround(dt: number): void {
        if (this.stickOn) {
            const pull = dampingFactor(9, dt);
            this.lookYaw = wrap(this.lookYaw + wrap(this.stickYaw - this.lookYaw) * pull);
            this.lookPitch += (this.stickPitch - this.lookPitch) * pull;
            this.lookIdle = 0;
        } else if (!this.lookHeld) {
            this.lookIdle += dt;
            if (this.lookIdle < LOOK_HOLD_S) return;
            const back = Math.exp(-LOOK_RETURN * dt);
            this.lookYaw *= back;
            this.lookPitch *= back;
        }
    }

    // The view from behind into eye and view; returns its field of view
    private chase(jump: boolean, dt: number, aspect: number, target: ChaseTarget, p: ChaseProfile): number {
        const car = target.position, ratio = target.speedRatio;
        const portrait = aspect < 1 ? p.portraitScale : 1;
        const surge = this.calm ? 0 : clamp(this.accel * p.surge, -1, 1);
        const distance = p.distance * portrait
            * (1 + ratio * p.distanceSpeedGain + (target.boost ? p.distanceBoostGain : 0) + (this.fovKick / 8) * 0.04) + surge;
        let height = p.height * portrait + this.reverseBlend * 0.75;
        if (portrait !== 1) height = Math.min(height, p.portraitMaxHeight);

        // Around the car: the same distance, turned and from higher up
        const yaw = this.cameraYaw + this.lookYaw;
        const forwardX = Math.sin(yaw), forwardZ = Math.cos(yaw);
        // To the left of the view
        const leftX = forwardZ, leftZ = -forwardX;
        const rise = height - p.lookAtY;
        const reach = Math.hypot(distance, rise);
        const pitch = clamp(Math.atan2(rise, distance) + this.lookPitch, 0.02, 1.35);
        const back = reach * Math.cos(pitch);
        // Looking around, the car is the middle of the picture
        const around = Math.min(1, (Math.abs(this.lookYaw) + Math.abs(this.lookPitch) * 0.5) / 0.7);
        const ahead = (p.lookAhead + p.speedLookAhead * ratio) * (1 - this.reverseBlend * 1.4) * (1 - around);

        this.cameraTarget.set(
            car.x - forwardX * back + leftX * this.driftShift,
            this.followY + p.lookAtY + reach * Math.sin(pitch),
            car.z - forwardZ * back + leftZ * this.driftShift
        );
        this.desiredLookAt.set(
            car.x + forwardX * ahead + leftX * (this.driftShift * 0.45),
            // The nose of the picture dips under the brakes
            this.followY + p.lookAtY - (portrait !== 1 ? p.portraitLookDrop : 0) + this.airLookBias + surge * 0.35,
            car.z + forwardZ * ahead + leftZ * (this.driftShift * 0.45)
        );
        if (jump) {
            this.base.copy(this.cameraTarget);
            this.smoothedLookAt.copy(this.desiredLookAt);
        } else {
            this.base.lerp(this.cameraTarget, dampingFactor(p.positionDamping, dt));
            this.smoothedLookAt.lerp(this.desiredLookAt, dampingFactor(p.lookDamping, dt));
        }
        this.eye.copy(this.base);
        if (target.world) this.keepClear(jump, dt, car, target.world, target.fronts ?? NO_FRONTS);

        _matrix.lookAt(this.eye, this.smoothedLookAt, _up);
        this.view.setFromRotationMatrix(_matrix);
        if (!this.calm) {
            // Heavy: it leans out of the corner like the car (+ yaw = left)
            const lean = clamp(this.speed * this.yawRate * p.lean, -0.04, 0.04);
            this.view.multiply(_turn.setFromEuler(_euler.set(0, 0, -lean)));
        }
        return Math.min(p.maxFov, (this.mobile ? p.mobileFov : p.baseFov) + ratio * p.speedFov + (target.boost ? p.boostFov : 0) + this.fovKick);
    }

    // Out of the houses and the ground between the camera and the car
    private keepClear(jump: boolean, dt: number, car: THREE.Vector3, world: SimWorld, fronts: readonly ShopFront[]): void {
        const eye = this.eye;
        const ax = car.x, ay = car.y + SIGHT_HEIGHT, az = car.z;
        besideAwnings(fronts, ax, az, eye.x, eye.z, _aside);
        const follow = jump ? 1 : dampingFactor(3, dt);
        this.aside.x += (_aside.x - this.aside.x) * follow;
        this.aside.z += (_aside.z - this.aside.z) * follow;
        eye.x += this.aside.x;
        eye.z += this.aside.z;
        const free = sightLine(world, ax, ay, az, eye.x, eye.y, eye.z, WALL_CLEARANCE);
        // In at once, before the wall is in the picture; out again slowly
        if (jump) this.clear = free;
        else this.clear += (free - this.clear) * dampingFactor(free < this.clear ? 22 : 2.2, dt);
        const reach = Math.max(0.12, this.clear);
        eye.set(ax + (eye.x - ax) * reach, ay + (eye.y - ay) * reach + (1 - reach) * 1.1, az + (eye.z - az) * reach);

        // Over the ground under it and over every crest and awning on the way
        let lift = liftOverAwnings(fronts, ax, ay, az, eye.x, eye.y, eye.z);
        for (let i = 1; i <= 5; i++) {
            const t = i / 5;
            const ground = world.groundHeight(ax + (eye.x - ax) * t, az + (eye.z - az) * t);
            const clearance = i === 5 ? GROUND_CLEARANCE : GROUND_CLEARANCE * 0.5;
            lift = Math.max(lift, (ground + clearance - (ay + (eye.y - ay) * t)) / t);
        }
        lift = Math.min(lift, 6);
        if (jump) this.lift = lift;
        else this.lift += (lift - this.lift) * dampingFactor(lift > this.lift ? 16 : 3, dt);
        eye.y = Math.max(eye.y + this.lift, world.groundHeight(eye.x, eye.z) + GROUND_CLEARANCE * 0.5);
    }

    // On the hood: with the car, a little calmer than its body
    private onHood(target: ChaseTarget): void {
        const { position, orientation } = target.hood!;
        this.eye.copy(position);
        // The heading alone, then most of the way to the full attitude
        _euler.setFromQuaternion(orientation, 'YXZ');
        _level.setFromEuler(_euler.set(0, _euler.y, 0, 'YXZ'));
        this.view.slerpQuaternions(_level, orientation, HOOD_ATTITUDE);
        // The camera looks along its -z, the car along its +z
        this.view.multiply(HALF_TURN);
        this.view.multiply(_turn.setFromEuler(_euler.set(-0.035 - this.lookPitch * 0.6, this.lookYaw, 0, 'YXZ')));
    }

    // Impacts and rough ground, on top of the smooth pose
    private tremble(camera: THREE.PerspectiveCamera, share: number): void {
        const amplitude = (this.shakeAmp + this.rumble * 0.018) * share;
        if (amplitude < 1e-4) return;
        const t = this.shakePhase;
        camera.position.y += Math.cos(t * 1.37) * amplitude * 0.7;
        camera.translateX(Math.sin(t) * amplitude * 0.8);
        camera.rotateX(Math.sin(t * 0.83 + 1) * amplitude * 0.035);
        camera.rotateZ(Math.sin(t * 0.61 + 2) * amplitude * 0.045);
    }
}
