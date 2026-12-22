// Remote cars outside the contact set (docs/phase-1b-design.md, 8.6): a
// short buffer of snapshot samples per car, shown a little in the past
// with cubic Hermite interpolation (the velocities are the tangents), a
// short linear extrapolation when the samples run out, then a hold. When a
// sample arrives after the pose ran past the newest one, the difference to
// what was shown fades out as a render offset instead of a jump.

import { DT } from '../sim/constants.js';
import { CAR_GROUNDED, type CompactCar } from './codec.js';
import { EXTRAPOLATE_MAX_TICKS, INTERP_DELAY_MAX_TICKS, INTERP_DELAY_TICKS } from './constants.js';
import { attitudeFlips, RenderOffset } from './renderOffset.js';

const BUFFER = 8;
const TWO_PI = Math.PI * 2;
// A jump farther than this between two samples is a teleport: no blending
export const TELEPORT_DISTANCE = 20;
// Leaning less than this (cos) a car counts as standing on its wheels
const UPRIGHT = 0.7;

export interface RemoteSample {
    tick: number;
    car: CompactCar;
}

export interface RemotePose {
    x: number; y: number; z: number;
    yaw: number;
    // Speed along the heading (m/s), for wheels and sound
    speed: number;
    // Vertical speed (m/s)
    vy: number;
    // Attitude (sim v3), same convention as VehicleState
    pitch: number;
    roll: number;
    // The newest sample at or before the render time (flags, input, scale ...)
    car: CompactCar | null;
    // Past the newest sample (extrapolated or held)
    extrapolated: boolean;
}

function wrapAngle(angle: number): number {
    return angle - TWO_PI * Math.floor((angle + Math.PI) / TWO_PI);
}

// Cubic Hermite between p0 and p1 with tangents m0, m1 (per unit of s), s in 0..1
function hermite(p0: number, m0: number, p1: number, m1: number, s: number): number {
    const s2 = s * s, s3 = s2 * s;
    return (2 * s3 - 3 * s2 + 1) * p0 + (s3 - 2 * s2 + s) * m0 + (-2 * s3 + 3 * s2) * p1 + (s3 - s2) * m1;
}

// Vertical speed to go on with past the newest sample: all of it in the air.
// On its wheels a car follows the grade it stands on (its pitch), and only a
// little of what is left is not the springs' swing (a landing at 8 m/s would
// go on into the ground)
const SWING_MAX = 1;
function climb(c: CompactCar): number {
    if ((c.flags & CAR_GROUNDED) === 0) return c.vy;
    const ahead = c.vx * Math.sin(c.yaw) + c.vz * Math.cos(c.yaw);
    const grade = -ahead * Math.tan(Math.max(-1, Math.min(1, c.pitch)));
    return Math.max(grade - SWING_MAX, Math.min(grade + SWING_MAX, c.vy));
}

export function createRemotePose(): RemotePose {
    return { x: 0, y: 0, z: 0, yaw: 0, speed: 0, vy: 0, pitch: 0, roll: 0, car: null, extrapolated: false };
}

export class RemoteTrack {
    private readonly samples: RemoteSample[] = [];
    // Set when the last sample jumped (teleport, respawn): show it at once
    teleported = false;
    // Difference between the extrapolated pose shown and the one the late
    // sample gives, fading out (decay per frame)
    readonly offset = new RenderOffset();
    // Render time of the last sample() call, -Infinity before one
    private lastR = -Infinity;
    private readonly before = createRemotePose();
    private readonly after = createRemotePose();

    get newest(): RemoteSample | null {
        return this.samples.length ? this.samples[this.samples.length - 1] : null;
    }

    clear(): void {
        this.samples.length = 0;
        this.offset.clear();
        this.lastR = -Infinity;
    }

    push(tick: number, car: CompactCar): void {
        const last = this.newest;
        if (last && tick <= last.tick) return;
        if (last && Math.hypot(car.x - last.car.x, car.z - last.car.z) > TELEPORT_DISTANCE) {
            this.samples.length = 0;
            this.offset.clear();
            this.teleported = true;
        }
        // The last frame ran past the newest sample: keep its picture
        const extrapolated = last !== null && this.samples.length > 0 && this.lastR > last.tick;
        if (extrapolated) {
            this.rawSample(this.lastR, this.before);
            this.offset.applyTo(this.before);
        }
        this.samples.push({ tick, car });
        if (this.samples.length > BUFFER) this.samples.shift();
        if (extrapolated) {
            this.rawSample(this.lastR, this.after);
            this.offset.correct(this.before, this.after, false, 0);
        }
    }

    /** Fades the offset of a late sample for a frame of dtMs. */
    decay(dtMs: number): void {
        this.offset.decay(dtMs, 0);
    }

    /** The pose at server tick r (with fraction) plus the offset; false before the first sample. */
    sample(r: number, out: RemotePose): boolean {
        if (!this.rawSample(r, out)) return false;
        this.lastR = r;
        this.offset.applyTo(out);
        return true;
    }

    // The pose from the samples alone
    private rawSample(r: number, out: RemotePose): boolean {
        const samples = this.samples;
        if (samples.length === 0) return false;
        const newest = samples[samples.length - 1];
        if (r >= newest.tick || samples.length === 1) {
            const ahead = Math.min(Math.max(0, r - newest.tick), EXTRAPOLATE_MAX_TICKS) * DT;
            const c = newest.car;
            out.x = c.x + c.vx * ahead;
            out.y = c.y + climb(c) * ahead;
            out.z = c.z + c.vz * ahead;
            out.yaw = wrapAngle(c.yaw + c.yawRate * ahead);
            out.speed = c.vx * Math.sin(c.yaw) + c.vz * Math.cos(c.yaw);
            out.vy = c.vy;
            out.pitch = c.pitch;
            out.roll = c.roll;
            out.car = c;
            out.extrapolated = r > newest.tick;
            return true;
        }
        let i = samples.length - 2;
        while (i > 0 && samples[i].tick > r) i--;
        const a = samples[i], b = samples[i + 1];
        if (r <= a.tick) {
            const c = a.car;
            out.x = c.x; out.y = c.y; out.z = c.z; out.yaw = c.yaw;
            out.speed = c.vx * Math.sin(c.yaw) + c.vz * Math.cos(c.yaw);
            out.vy = c.vy;
            out.pitch = c.pitch;
            out.roll = c.roll;
            out.car = c;
            out.extrapolated = false;
            return true;
        }
        const span = b.tick - a.tick;
        const s = (r - a.tick) / span;
        const h = span * DT;   // seconds between the samples: tangent scale
        const ca = a.car, cb = b.car;
        out.x = hermite(ca.x, ca.vx * h, cb.x, cb.vx * h, s);
        out.z = hermite(ca.z, ca.vz * h, cb.z, cb.vz * h, s);
        out.y = hermite(ca.y, ca.vy * h, cb.y, cb.vy * h, s);
        // On its wheels the car turns about the world's up axis, so the yaw
        // rate is the yaw's tangent; tumbling it is not, and over the nose
        // the Euler angles even jump
        const upright = Math.cos(ca.pitch) * Math.cos(ca.roll) > UPRIGHT && Math.cos(cb.pitch) * Math.cos(cb.roll) > UPRIGHT;
        const turn = wrapAngle(cb.yaw - ca.yaw);
        const flips = attitudeFlips(ca.yaw, cb.yaw) && !upright;
        out.yaw = flips ? cb.yaw
            : wrapAngle(upright ? hermite(ca.yaw, ca.yawRate * h, ca.yaw + turn, cb.yawRate * h, s) : ca.yaw + turn * s);
        const ua = ca.vx * Math.sin(ca.yaw) + ca.vz * Math.cos(ca.yaw);
        const ub = cb.vx * Math.sin(cb.yaw) + cb.vz * Math.cos(cb.yaw);
        out.speed = ua + (ub - ua) * s;
        out.vy = ca.vy + (cb.vy - ca.vy) * s;
        out.pitch = flips ? cb.pitch : wrapAngle(ca.pitch + wrapAngle(cb.pitch - ca.pitch) * s);
        out.roll = flips ? cb.roll : wrapAngle(ca.roll + wrapAngle(cb.roll - ca.roll) * s);
        out.car = s < 1 ? ca : cb;
        out.extrapolated = false;
        return true;
    }
}

/**
 * Interpolation delay that grows while too many frames run out of samples
 * (jitter, TCP stalls) and shrinks again after a calm while (8.6).
 */
export class AdaptiveDelay {
    delay = INTERP_DELAY_TICKS;
    private frames = 0;
    private extrapolated = 0;
    private calmMs = 0;

    /** One rendered frame of dt seconds; extrapolated: some remote ran past its samples. */
    frame(dtMs: number, extrapolated: boolean): void {
        this.frames++;
        if (extrapolated) this.extrapolated++;
        this.calmMs += dtMs;
        if (this.frames < 60) return;
        const share = this.extrapolated / this.frames;
        if (share > 0.05 && this.delay < INTERP_DELAY_MAX_TICKS) {
            this.delay++;
            this.calmMs = 0;
        } else if (share === 0 && this.calmMs > 10_000 && this.delay > INTERP_DELAY_TICKS) {
            this.delay--;
            this.calmMs = 0;
        }
        if (share > 0) this.calmMs = 0;
        this.frames = 0;
        this.extrapolated = 0;
    }
}
