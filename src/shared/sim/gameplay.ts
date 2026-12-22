// The game on top of the physics (docs/sim-v3-design.md, 5): water, boost
// pads, drifting and what it earns, the boost meter and the timers.

import { MEGA_SCALE } from '../constants.js';
import { DRAFT_FILL } from '../race/rules.js';
import { insideBoostPad, type BoostPadVolume, type SimWorld } from '../world/colliders.js';
import { BTN_BOOST, DEG, DT, SIM_TUNING as T, V_ABS } from './constants.js';
import { surfaceDriftFill } from './surfaces.js';
import type { DriftTier, SimCar, VehicleState } from './types.js';

const DRIFT_ENTER = 10 * DEG;
const DRIFT_HOLD = 6 * DEG;
const DRIFT_EXIT_TICKS = 10;
const DRIFT_MIN_SPEED = 8;
// The fill grows from DRIFT_ENTER over this much slip angle and this much speed
const DRIFT_FILL_ANGLE = 15 * DEG;
const DRIFT_FILL_SPEED = 8;
// How long a drift was held: tiers of the bonus at its end (ticks)
export const DRIFT_TIER1_TICKS = 36;  // 0.6 s
export const DRIFT_TIER2_TICKS = 72;  // 1.2 s
export const DRIFT_TIER3_TICKS = 120; // 2.0 s
// Share of the boost meter a clean drift earns as it ends, per tier
export const DRIFT_BONUS: readonly number[] = [0, 0.08, 0.16, 0.28];
const WALL_FILL_BLOCK_TICKS = 20;
const AIR_FILL_AFTER_TICKS = 18;
const SCALE_RATE = 6;
export const TICK_COUNTER_MAX = 255;
const DRIFT_TICKS_MAX = 65535;
// Water (docs/phase-3-design.md, 7): a car whose underside is this far
// below the water level is in the water: no drive, no boost and a
// strong drag (1/s); after WATER_RESET_TICKS there it is reset onto the
// road (the racing line in a race). Shallower water drives like sand.
export const WATER_DEPTH = 0.6;
export const WATER_DRAG = 2.5;
export const WATER_RESET_TICKS = 60;
// Maximum clearance above ground for a car to trigger a boost pad (m)
const BOOST_PAD_MAX_ALTITUDE = 1.5;

/** Tier (0..3) of a drift held for this many ticks. */
export function driftTier(driftTicks: number): DriftTier {
    if (driftTicks >= DRIFT_TIER3_TICKS) return 3;
    if (driftTicks >= DRIFT_TIER2_TICKS) return 2;
    if (driftTicks >= DRIFT_TIER1_TICKS) return 1;
    return 0;
}

/** True while the car is in the water (section 7). */
export function inWater(s: VehicleState, world: SimWorld): boolean {
    return world.waterLevel - s.y >= WATER_DEPTH;
}

function clamp(value: number, min: number, max: number): number {
    return value < min ? min : value > max ? max : value;
}

function findBoostPad(pads: readonly BoostPadVolume[], x: number, z: number): number {
    for (let i = 0; i < pads.length; i++) {
        if (insideBoostPad(pads[i], x, z)) return i;
    }
    return -1;
}

// A boost pad pushes a car within 60° of its arrows (cosine); the nose counts
// like this much speed (m/s)
const PAD_WAY = 0.5;
const PAD_NOSE = 2;

/**
 * Evaluates deterministic boost pads for a car. Applies forward speed impulse
 * along the pad's direction up to min(impulseSpeed, V_ABS), refills boostMeter,
 * emits boostPadId/boostPadTriggered, and starts per-pad cooldown so the car
 * does not re-trigger every tick while crossing the pad.
 */
export function stepBoostPads(car: SimCar, world: SimWorld): void {
    const pads = world.boostPads;
    if (!pads || pads.length === 0) return;
    const s = car.state;
    if (inWater(s, world)) return;
    if (!s.grounded && s.y - world.groundHeight(s.x, s.z) > BOOST_PAD_MAX_ALTITUDE) return;
    const idx = world.boostPadAt ? world.boostPadAt(s.x, s.z) : findBoostPad(pads, s.x, s.z);
    if (idx < 0) return;
    const pad = pads[idx];
    if (car.boostPadCooldown > 0 && car.lastBoostPadId === pad.id) return;

    const px = Math.sin(pad.yaw), pz = Math.cos(pad.yaw);
    const targetSpeed = Math.min(Math.max(0, pad.impulseSpeed), V_ABS);
    const vAlong = s.vx * px + s.vz * pz;
    // Only for a car that comes roughly the arrows' way: nobody is thrown
    // back or off the road sideways. A standing one goes by its nose
    const along = vAlong + PAD_NOSE * (car.rig.hx * px + car.rig.hz * pz);
    if (along < PAD_WAY * (Math.sqrt(s.vx * s.vx + s.vz * s.vz) + PAD_NOSE)) return;
    if (vAlong < targetSpeed) {
        const dv = targetSpeed - vAlong;
        s.vx += px * dv;
        s.vz += pz * dv;
        const speed = Math.sqrt(s.vx * s.vx + s.vz * s.vz);
        if (speed > V_ABS) {
            s.vx *= V_ABS / speed;
            s.vz *= V_ABS / speed;
        }
        // The wheels come along, or they would brake the car like locked ones
        const gain = dv * (px * car.rig.hx + pz * car.rig.hz) / car.params.wheelRadius;
        s.wFL += gain; s.wFR += gain; s.wRL += gain; s.wRR += gain;
    }
    if (pad.boostFill > 0) {
        s.boostMeter = Math.min(1, s.boostMeter + pad.boostFill);
    }
    const cd = pad.cooldownTicks !== undefined ? Math.max(0, pad.cooldownTicks | 0) : T.BOOST_PAD_COOLDOWN_TICKS;
    car.boostPadCooldown = cd;
    car.lastBoostPadId = cd > 0 ? pad.id : '';
    car.events.boostPadId = pad.id;
    car.events.boostPadTriggered = true;
}

/** Drift, boost and timers with the final motion of the tick. */
export function finishTick(car: SimCar): void {
    const s = car.state, p = car.params, ev = car.events, rig = car.rig;

    // Drift, with hysteresis; a clean one earns boost when it ends
    const u = s.vx * rig.hx + s.vz * rig.hz;
    const w = s.vx * rig.hz - s.vz * rig.hx;
    const absBeta = u > 1 && s.overTicks === 0 ? Math.abs(Math.atan2(w, u)) : 0;
    let earned: DriftTier = 0;
    if (s.grounded && u > DRIFT_MIN_SPEED && absBeta > DRIFT_ENTER) {
        s.driftTicks = Math.min(s.driftTicks + 1, DRIFT_TICKS_MAX);
        s.driftLowTicks = 0;
    } else if (s.driftTicks > 0) {
        if (absBeta >= DRIFT_HOLD) s.driftLowTicks = 0;
        else s.driftLowTicks++;
        if (s.driftLowTicks >= DRIFT_EXIT_TICKS) {
            const tier = driftTier(s.driftTicks);
            // Clean: still driving, and not along a wall
            if (tier > 0 && s.grounded && u > DRIFT_MIN_SPEED && s.wallTicks >= WALL_FILL_BLOCK_TICKS) {
                earned = tier;
                ev.driftKick = DRIFT_BONUS[tier];
                s.boostMeter = Math.min(1, s.boostMeter + DRIFT_BONUS[tier]);
            }
            s.driftTicks = 0;
            s.driftLowTicks = 0;
        } else {
            s.driftTicks = Math.min(s.driftTicks + 1, DRIFT_TICKS_MAX);
        }
    }
    ev.drifting = s.driftTicks > 0;
    ev.driftTier = ev.drifting ? driftTier(s.driftTicks) : earned;

    let fill = s.grounded
        ? T.DRIFT_FILL * p.driftFill * (ev.surface >= 0 ? surfaceDriftFill(ev.surface) : 1)
            * clamp((absBeta - DRIFT_ENTER) / DRIFT_FILL_ANGLE, 0, 1)
            * clamp((u - DRIFT_MIN_SPEED) / DRIFT_FILL_SPEED, 0, 1)
        : 0;
    // Scrubbing along a wall does not count
    if (s.wallTicks < WALL_FILL_BLOCK_TICKS) fill = 0;
    if (!s.grounded && s.airTicks > AIR_FILL_AFTER_TICKS) fill += T.AIR_FILL;
    // The slipstream fills the meter too (docs/phase-2-design.md, 13)
    fill += DRAFT_FILL * s.draft;
    s.boostMeter = Math.min(1, s.boostMeter + fill * DT);
    const wasBoosting = s.boosting;
    // In the air the boost gives no thrust: it cannot start there and
    // drains nothing; one held through a flight carries on after the landing
    s.boosting = (car.input.buttons & BTN_BOOST) !== 0 && u > 0 && s.waterTicks === 0 && s.overTicks === 0
        && (wasBoosting ? s.boostMeter > 0 : s.grounded && s.boostMeter >= T.BOOST_MIN);
    ev.boostStarted = s.boosting && !wasBoosting;
    if (s.boosting && s.grounded) s.boostMeter = Math.max(0, s.boostMeter - T.BOOST_DRAIN * DT);

    if (s.ghostTicks > 0) s.ghostTicks--;
    if (s.ghostExit > 0) s.ghostExit--;
    s.wallTicks = Math.min(TICK_COUNTER_MAX, s.wallTicks + 1);
    const targetScale = car.mods.mega ? MEGA_SCALE : 1;
    s.scale += (targetScale - s.scale) * (1 - Math.exp(-SCALE_RATE * DT));
    if (Math.abs(targetScale - s.scale) < 1e-4) s.scale = targetScale;
    s.wasGhost = car.mods.ghost;
}
