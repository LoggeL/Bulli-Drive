// The car in the air and in the wind (docs/sim-v3-design.md, 5): drag and
// downforce, and the gentle turning by the player during a jump. Without
// input a flying car keeps its angular momentum.

import { SIM_TUNING as T } from './constants.js';
import type { Rig } from './rig.js';
import type { VehicleState } from './types.js';

// The throttle lifts the nose at most this far above the flight path (rad)
const NOSE_UP = 0.12;
// Easing of the levelling, 1/s² per rad and 1/s
const LEVEL_STIFFNESS = 5;
const LEVEL_DAMPING = 2.5;
// Speed over the ground (m/s) and angle to the flight path (rad) of a jump
// in which the nose turns back into it
const ALIGN_FROM = 5;
const ALIGN_WITHIN = 1;

function clamp(value: number, min: number, max: number): number {
    return value < min ? min : value > max ? max : value;
}

// Acceleration towards a rate, at most `most` and only up to the rate
function towards(rate: number, now: number, most: number): number {
    return clamp((rate - now) * 6, -most, most);
}

/**
 * What the player does in the air: the steering turns the nose (with the
 * handbrake it rolls the car), the brake lowers the nose, the throttle keeps
 * the car lined up with its flight path, nose ahead and wheels down. Writes the angular
 * acceleration into the rig.
 */
export function flyControl(rig: Rig, s: VehicleState): void {
    rig.turnL = rig.turnU = rig.turnF = 0;
    if (rig.steer !== 0) {
        if (rig.handbrake) rig.turnF = towards(-rig.steer * T.AIR_ROLL_RATE_MAX, s.rollRate, T.AIR_ROLL);
        else rig.turnU = towards(rig.steer * T.AIR_RATE_MAX, s.yawRate, T.AIR_YAW);
    }
    if (rig.brakePedal > 0) {
        rig.turnL = towards(rig.brakePedal * T.AIR_RATE_MAX, s.pitchRate, T.AIR_PITCH);
    } else if (rig.throttle > 0 && rig.uy > 0.3) {
        // Angle of the flight path under the nose, + = the nose is too low
        const flat = Math.sqrt(s.vx * s.vx + s.vz * s.vz);
        const path = Math.atan2(-s.vy, flat > 1 ? flat : 1);
        const wanted = clamp(path, -0.35, 0.5) - NOSE_UP;
        const share = rig.throttle;
        rig.turnL = clamp(LEVEL_STIFFNESS * (wanted - s.pitch) - LEVEL_DAMPING * s.pitchRate, -T.AIR_PITCH, T.AIR_PITCH) * share;
        if (rig.steer === 0 && flat > ALIGN_FROM) {
            // An edge taken at an angle leaves the car turning slowly for the
            // whole jump; the nose finds back to where the car flies. Too
            // weak to stop a spin, and flying sideways or backwards stays
            const sin = Math.sin(s.yaw), cos = Math.cos(s.yaw);
            const off = Math.atan2(s.vx * cos - s.vz * sin, s.vx * sin + s.vz * cos);
            if (Math.abs(off) < ALIGN_WITHIN) {
                rig.turnU = clamp(LEVEL_STIFFNESS * off - LEVEL_DAMPING * s.yawRate, -T.AIR_YAW, T.AIR_YAW) * share * 0.6;
            }
        }
        if (!(rig.handbrake && rig.steer !== 0)) {
            rig.turnF = clamp(-LEVEL_STIFFNESS * s.roll - LEVEL_DAMPING * s.rollRate, -T.AIR_ROLL, T.AIR_ROLL) * share * 0.6;
        }
    }
}

/** Weight, drag, downforce and the boost for a substep (velocity in body axes). */
export function pushAir(rig: Rig, dt: number, carried: boolean): void {
    const g = T.GRAVITY * dt;
    const v = Math.sqrt(rig.vl * rig.vl + rig.vu * rig.vu + rig.vf * rig.vf);
    const drag = 1 / (1 + rig.dragFactor * v * dt);
    rig.vl = rig.vl * drag - rig.ly * g;
    rig.vu = rig.vu * drag - rig.uy * g;
    rig.vf = rig.vf * drag - rig.fy * g;
    if (!carried) return;
    rig.vu -= rig.downforce * rig.vf * rig.vf * dt;
    rig.vf += rig.thrust * dt;
}
