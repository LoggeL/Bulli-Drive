// Passing another car closely at speed (docs/sim-v3-design.md, 3): how close
// and how fast, as one number a game rule can turn into points (the combo
// chain, shared/activities/combo.ts). Pure.

import type { SimCar } from '../sim/types.js';

// Closer than this counts (gap between the collision circles, m; the bodies
// are some 0.8 m further apart), and from this relative speed on (m/s); at
// FULL_SPEED it counts in full. Two cars in their lanes on a road of 8 m
// pass at 1.4 m: that is traffic, not a near miss
export const NEAR_MISS_GAP = 1.2;
export const NEAR_MISS_SPEED = 8;
export const NEAR_MISS_FULL_SPEED = 30;

/** 0 (no near miss) to 1 (a hair's breadth at full speed). gap <= 0 is a touch, not a miss. */
export function nearMiss(gap: number, relativeSpeed: number): number {
    if (!(gap > 0) || gap >= NEAR_MISS_GAP || !(relativeSpeed >= NEAR_MISS_SPEED)) return 0;
    const close = 1 - gap / NEAR_MISS_GAP;
    const fast = Math.min(1, relativeSpeed / NEAR_MISS_FULL_SPEED);
    return close * fast;
}

/** Gap between two cars (m, collision circles; negative when they overlap). */
export function carGap(a: Readonly<SimCar>, b: Readonly<SimCar>): number {
    const sa = a.state, sb = b.state;
    let best = Infinity;
    for (let i = -1; i <= 1; i += 2) {
        const oa = a.params.bodyShift + i * a.params.colliderOffset;
        const ax = sa.x + Math.sin(sa.yaw) * oa, az = sa.z + Math.cos(sa.yaw) * oa;
        for (let j = -1; j <= 1; j += 2) {
            const ob = b.params.bodyShift + j * b.params.colliderOffset;
            const dx = sb.x + Math.sin(sb.yaw) * ob - ax, dz = sb.z + Math.cos(sb.yaw) * ob - az;
            best = Math.min(best, Math.sqrt(dx * dx + dz * dz));
        }
    }
    return best - a.params.colliderRadius - b.params.colliderRadius;
}

/** Speed of two cars against each other (m/s). */
export function relativeSpeed(a: Readonly<SimCar>, b: Readonly<SimCar>): number {
    const dx = a.state.vx - b.state.vx, dz = a.state.vz - b.state.vz;
    return Math.sqrt(dx * dx + dz * dz);
}

/**
 * One pair of cars over time: step() returns the near miss once, when the
 * cars are past each other (the gap grows beyond NEAR_MISS_GAP again), with
 * the best moment of the pass. A touch in between voids it.
 */
export class NearMissWatch {
    private best = 0;
    private touched = false;

    step(gap: number, speed: number): number {
        if (gap < NEAR_MISS_GAP) {
            if (gap <= 0) this.touched = true;
            else this.best = Math.max(this.best, nearMiss(gap, speed));
            return 0;
        }
        const score = this.touched ? 0 : this.best;
        this.best = 0;
        this.touched = false;
        return score;
    }
}
