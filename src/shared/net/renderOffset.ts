// Render offset of a corrected car (docs/phase-1b-design.md, 8.4 and 8.6).
// A correction moves the sim state at once; what is on screen must not
// jump. The offset holds the difference between the pose shown before the
// correction and the new sim pose at the same render time, and fades out:
// τ = 100 ms + 100 ms · clamp(|offset| / 2 m, 0, 1), gone below 1 mm. The
// offset of a correction with car contact is gone at the latest 300 ms
// after that correction: on top of the fade it may be at most a linear ramp
// from its size at the correction down to 0 at the deadline, so it never
// vanishes in one frame. Only the picture uses it, never the sim.

import { CONTACT_SMOOTH_MAX_MS, SMOOTH_TAU_MAX_MS, SMOOTH_TAU_MIN_MS, SNAP_DISTANCE, SNAP_YAW } from './constants.js';
import type { VehicleState } from '../sim/types.js';

const TWO_PI = Math.PI * 2;
// Below this the offset counts as gone (m, rad)
export const OFFSET_EPSILON = 1e-3;

export interface Pose {
    x: number;
    y: number;
    z: number;
    yaw: number;
    pitch: number;
    roll: number;
}

export type Attitude = Pick<Pose, 'yaw' | 'pitch' | 'roll'>;

export function createPose(): Pose {
    return { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0 };
}

export function wrapAngle(angle: number): number {
    return angle - TWO_PI * Math.floor((angle + Math.PI) / TWO_PI);
}

/**
 * True when the Euler angles jump although the car hardly turns: going over
 * its nose or tail (pitch ±90°) turns yaw and roll by half a turn at once.
 */
export function attitudeFlips(yawA: number, yawB: number): boolean {
    return Math.abs(wrapAngle(yawB - yawA)) > Math.PI / 2;
}

/** The angle (rad) between two attitudes, by the shortest turn about any axis. */
export function attitudeAngle(a: Attitude, b: Attitude): number {
    // Dot product of the two quaternions of the Euler order YXZ
    const ax = Math.cos(a.pitch / 2), bx = Math.sin(a.pitch / 2), ay = Math.cos(a.yaw / 2), by = Math.sin(a.yaw / 2);
    const az = Math.cos(a.roll / 2), bz = Math.sin(a.roll / 2);
    const cx = Math.cos(b.pitch / 2), dx = Math.sin(b.pitch / 2), cy = Math.cos(b.yaw / 2), dy = Math.sin(b.yaw / 2);
    const cz = Math.cos(b.roll / 2), dz = Math.sin(b.roll / 2);
    const dot = (bx * ay * az + ax * by * bz) * (dx * cy * cz + cx * dy * dz)
        + (ax * by * az - bx * ay * bz) * (cx * dy * cz - dx * cy * dz)
        + (ax * ay * bz - bx * by * az) * (cx * cy * dz - dx * dy * cz)
        + (ax * ay * az + bx * by * bz) * (cx * cy * cz + dx * dy * dz);
    return 2 * Math.acos(Math.min(1, Math.abs(dot)));
}

/** The pose between the states before and after a tick, alpha in 0..1 (no offset). */
export function interpolatePose(prev: VehicleState, curr: VehicleState, alpha: number, out: Pose): Pose {
    out.x = prev.x + (curr.x - prev.x) * alpha;
    out.y = prev.y + (curr.y - prev.y) * alpha;
    out.z = prev.z + (curr.z - prev.z) * alpha;
    if (attitudeFlips(prev.yaw, curr.yaw)) {
        out.yaw = curr.yaw;
        out.pitch = curr.pitch;
        out.roll = curr.roll;
        return out;
    }
    out.yaw = prev.yaw + wrapAngle(curr.yaw - prev.yaw) * alpha;
    out.pitch = prev.pitch + (curr.pitch - prev.pitch) * alpha;
    out.roll = prev.roll + wrapAngle(curr.roll - prev.roll) * alpha;
    return out;
}

function limit(angle: number, most: number): number {
    return angle > most ? most : angle < -most ? -most : angle;
}

export class RenderOffset implements Pose {
    x = 0;
    y = 0;
    z = 0;
    yaw = 0;
    pitch = 0;
    roll = 0;
    // Deadline of the last contact correction (ms), -1 = none, and the
    // size and angles the offset had at that correction (the top of the ramp)
    private contactUntil = -1;
    private rampSize = 0;
    private rampYaw = 0;
    private rampPitch = 0;
    private rampRoll = 0;
    // Tau the offset used last (ms), for the debug numbers
    tauMs = 0;

    get size(): number {
        return Math.hypot(this.x, this.y, this.z);
    }

    get active(): boolean {
        return this.size >= OFFSET_EPSILON || Math.abs(this.yaw) >= OFFSET_EPSILON
            || Math.abs(this.pitch) >= OFFSET_EPSILON || Math.abs(this.roll) >= OFFSET_EPSILON;
    }

    clear(): void {
        this.x = this.y = this.z = this.yaw = this.pitch = this.roll = 0;
        this.contactUntil = -1;
    }

    /**
     * A correction: shown is the pose on screen before it (sim pose plus
     * this offset), after the new sim pose at the same render time. The
     * offset takes the difference, so the picture stays where it was.
     * Returns false (and clears) when the difference is too large to
     * smooth: then the car jumps (4 m or 45° about any axis).
     */
    correct(shown: Pose, after: Pose, contact: boolean, now: number): boolean {
        const x = shown.x - after.x, y = shown.y - after.y, z = shown.z - after.z;
        let yaw = wrapAngle(shown.yaw - after.yaw);
        let pitch = wrapAngle(shown.pitch - after.pitch), roll = wrapAngle(shown.roll - after.roll);
        // On either side of ±90° pitch the angles differ by half a turn though
        // the car hardly turned: an offset of theirs would spin it round while
        // it fades. The small turn shows at once, only the place is smoothed
        if (attitudeFlips(after.yaw, shown.yaw) && attitudeAngle(shown, after) < SNAP_YAW) yaw = pitch = roll = 0;
        if (!Number.isFinite(x + y + z + yaw + pitch + roll) || Math.hypot(x, y, z) >= SNAP_DISTANCE
            || Math.max(Math.abs(yaw), Math.abs(pitch), Math.abs(roll)) >= SNAP_YAW) {
            this.clear();
            return false;
        }
        this.x = x; this.y = y; this.z = z; this.yaw = yaw; this.pitch = pitch; this.roll = roll;
        if (contact) {
            // Each contact correction gets its own 300 ms
            this.contactUntil = now + CONTACT_SMOOTH_MAX_MS;
            this.rampSize = this.size;
            this.rampYaw = Math.abs(yaw);
            this.rampPitch = Math.abs(pitch);
            this.rampRoll = Math.abs(roll);
        } else {
            // A correction without contact takes over the whole offset,
            // with what is left of an earlier one: it fades normally
            this.contactUntil = -1;
        }
        if (!this.active) this.clear();
        return true;
    }

    /** Fades the offset for a frame of dtMs at time now (ms). */
    decay(dtMs: number, now: number): void {
        if (!this.active) {
            this.clear();
            return;
        }
        if (this.contactUntil >= 0 && now >= this.contactUntil) {
            // The ramp ends here: what is left is at most one frame of it
            this.clear();
            return;
        }
        const tau = SMOOTH_TAU_MIN_MS + (SMOOTH_TAU_MAX_MS - SMOOTH_TAU_MIN_MS) * Math.min(1, this.size / 2);
        this.tauMs = tau;
        const k = Math.exp(-Math.max(0, dtMs) / tau);
        this.x *= k; this.y *= k; this.z *= k; this.yaw *= k; this.pitch *= k; this.roll *= k;
        if (this.contactUntil >= 0) {
            const left = Math.min(1, (this.contactUntil - now) / CONTACT_SMOOTH_MAX_MS);
            const size = this.size, maxSize = this.rampSize * left;
            if (size > maxSize) {
                const f = size > 0 ? maxSize / size : 0;
                this.x *= f; this.y *= f; this.z *= f;
            }
            this.yaw = limit(this.yaw, this.rampYaw * left);
            this.pitch = limit(this.pitch, this.rampPitch * left);
            this.roll = limit(this.roll, this.rampRoll * left);
        }
        if (!this.active) this.clear();
    }

    /** Adds the offset to a pose. */
    applyTo(pose: Pose): Pose {
        pose.x += this.x; pose.y += this.y; pose.z += this.z; pose.yaw += this.yaw;
        pose.pitch += this.pitch; pose.roll += this.roll;
        return pose;
    }
}
