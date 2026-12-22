// The reward for driving with style anywhere in Free Roam: drifts, jumps,
// near misses, slipstream and top speed link up to one chain as long as
// there are at most a few seconds between them. Every further action raises
// the factor. The chain pays out when it ends cleanly; a crash takes it.

import { SIM_HZ } from '../sim/constants.js';
import type { SimCar, StepEvents, VehicleState } from '../sim/types.js';
import { carGap, NEAR_MISS_GAP, NearMissWatch, relativeSpeed } from '../traffic/nearMiss.js';
import { CAR_BREAK, driftPoints, FLIGHT_MIN_TICKS, onGround, overturned, TELEPORT_STEP, WALL_BREAK } from './rules.js';

export const COMBO_KINDS = ['drift', 'jump', 'nearMiss', 'slipstream', 'topSpeed'] as const;
export type ComboKind = typeof COMBO_KINDS[number];

export interface ComboListener {
    /** The chain ended well: its points, factor included */
    paid(points: number): void;
    /** A crash or reset took the chain */
    lost(points: number): void;
    /** Another action joined the chain */
    action?(kind: ComboKind): void;
}

// The chain ends this long after its last action
export const COMBO_GAP_TICKS = 150;
// The same kind counts as a new action after this long without it
const REPEAT_TICKS = 60;
// A chain worth less than this is not worth a word
export const COMBO_MIN = 200;
export const COMBO_FACTOR_MAX = 5;
const FACTOR_STEP = 0.5;

// A flight pays per metre from this length on
export const JUMP_MIN = 10;
export const JUMP_POINTS = 12;

// For a hair's breadth at full speed; what counts at all says traffic/nearMiss.ts
export const NEAR_MISS_POINTS = 400;
// A car below or above (a bridge, a flight) is not a near one
const NEAR_HEIGHT = 2.5;

const SLIP_MIN = 5;
// No further than the cars the client predicts along with its own
// (CONTACT_RADIUS_BASE in net/constants.ts)
const SLIP_RANGE = 15;
const SLIP_SPEED = 16;
// In the slipstream this long before it counts
const SLIP_HOLD = 45;
const SLIP_POINTS = 100 / SIM_HZ;

export const TOP_SPEED_SHARE = 0.9;
const TOP_SPEED_HOLD = 30;
const TOP_SPEED_POINTS = 80 / SIM_HZ;

interface Pass { watch: NearMissWatch; seen: number }

export class ComboTracker {
    /** Points before the factor. Live, for the display. */
    points = 0;
    actions = 0;
    /** Kind of the latest action, null without a chain */
    kind: ComboKind | null = null;
    /** Ticks until the chain ends */
    left = 0;

    private readonly listener: ComboListener;
    // Ticks since each kind last scored, in the order of COMBO_KINDS
    private readonly idle = new Float64Array(COMBO_KINDS.length).fill(Infinity);
    private readonly passes = new Map<string, Pass>();
    private tick = 0;
    private airTicks = 0;
    private airX = 0;
    private airZ = 0;
    private lastX = NaN;
    private lastZ = NaN;
    private slipTicks = 0;
    private fastTicks = 0;

    constructor(listener: ComboListener) {
        this.listener = listener;
    }

    get factor(): number {
        return this.actions ? Math.min(COMBO_FACTOR_MAX, 1 + FACTOR_STEP * (this.actions - 1)) : 1;
    }

    /** What the chain would pay now. */
    get total(): number {
        return Math.round(this.points * this.factor / 10) * 10;
    }

    /** Forgets everything without a word (another map, the menu). */
    clear(): void {
        this.end();
        this.passes.clear();
        this.airTicks = this.slipTicks = this.fastTicks = 0;
        this.lastX = this.lastZ = NaN;
    }

    /**
     * Once per sim tick with the own car after it and the cars around it, a
     * player's or the traffic's alike.
     */
    step(car: Readonly<SimCar>, others: readonly SimCar[]): void {
        const { state, events } = car;
        this.tick++;
        const dx = state.x - this.lastX, dz = state.z - this.lastZ;
        const jumped = dx * dx + dz * dz > TELEPORT_STEP * TELEPORT_STEP;
        this.lastX = state.x;
        this.lastZ = state.z;
        if (events.reset || jumped || events.wallImpact > WALL_BREAK * 2 || events.carImpact > CAR_BREAK
            || (overturned(state) && onGround(state, events))) {
            this.stepPasses(car, others, true);
            this.crash();
            return;
        }
        for (let i = 0; i < this.idle.length; i++) this.idle[i]++;
        this.score('drift', driftPoints(state));
        this.stepJump(state, events);
        this.stepPasses(car, others, events.carImpact > 0);
        this.stepSlipstream(state, others);
        const speed = Math.sqrt(state.vx * state.vx + state.vz * state.vz);
        this.fastTicks = state.grounded && speed >= car.params.topSpeed * TOP_SPEED_SHARE ? this.fastTicks + 1 : 0;
        if (this.fastTicks > TOP_SPEED_HOLD) this.score('topSpeed', TOP_SPEED_POINTS);

        // In the air the chain waits for the landing
        if (this.left > 0 && state.grounded && --this.left === 0) {
            const total = this.total;
            this.end();
            if (total >= COMBO_MIN) this.listener.paid(total);
        }
    }

    private score(kind: ComboKind, points: number): void {
        if (!(points > 0)) return;
        const index = COMBO_KINDS.indexOf(kind);
        this.points += points;
        this.left = COMBO_GAP_TICKS;
        this.kind = kind;
        const fresh = this.idle[index] > REPEAT_TICKS;
        this.idle[index] = 0;
        if (!fresh) return;
        this.actions++;
        this.listener.action?.(kind);
    }

    private stepJump(state: Readonly<VehicleState>, events: Readonly<StepEvents>): void {
        if (!onGround(state, events)) {
            if (this.airTicks++ === 0) {
                this.airX = state.x;
                this.airZ = state.z;
            }
            return;
        }
        if (this.airTicks >= FLIGHT_MIN_TICKS) {
            const length = Math.hypot(state.x - this.airX, state.z - this.airZ);
            if (length >= JUMP_MIN) this.score('jump', length * JUMP_POINTS);
        }
        this.airTicks = 0;
    }

    // `hit`: this tick ran into something, so nothing passed now is a miss
    private stepPasses(car: Readonly<SimCar>, others: readonly SimCar[], hit: boolean): void {
        for (let i = 0; i < others.length; i++) {
            const other = others[i];
            if (Math.abs(other.state.y - car.state.y) > NEAR_HEIGHT) continue;
            const gap = carGap(car, other);
            let pass = this.passes.get(other.id);
            if (!pass) {
                if (gap >= NEAR_MISS_GAP) continue;
                pass = { watch: new NearMissWatch(), seen: 0 };
                this.passes.set(other.id, pass);
            }
            pass.seen = this.tick;
            this.score('nearMiss', NEAR_MISS_POINTS * pass.watch.step(hit && gap < NEAR_MISS_GAP ? 0 : gap, relativeSpeed(car, other)));
        }
        // A car that is gone in the middle of a pass (left, set back) scores nothing
        for (const [id, pass] of this.passes) if (pass.seen !== this.tick) this.passes.delete(id);
    }

    private stepSlipstream(state: Readonly<VehicleState>, others: readonly SimCar[]): void {
        const sin = Math.sin(state.yaw), cos = Math.cos(state.yaw);
        let towed = false;
        if (state.vx * sin + state.vz * cos >= SLIP_SPEED) {
            for (let i = 0; i < others.length; i++) {
                const other = others[i].state;
                const dx = other.x - state.x, dz = other.z - state.z;
                const ahead = dx * sin + dz * cos, beside = Math.abs(dx * cos - dz * sin);
                if (ahead >= SLIP_MIN && ahead <= SLIP_RANGE && beside < 1.4 && other.vx * sin + other.vz * cos >= SLIP_SPEED) towed = true;
            }
        }
        this.slipTicks = towed ? this.slipTicks + 1 : 0;
        if (this.slipTicks > SLIP_HOLD) this.score('slipstream', SLIP_POINTS);
    }

    private crash(): void {
        const total = this.total;
        const had = this.actions > 0;
        this.end();
        this.airTicks = this.slipTicks = this.fastTicks = 0;
        if (had && total >= COMBO_MIN) this.listener.lost(total);
    }

    private end(): void {
        this.points = this.actions = this.left = 0;
        this.kind = null;
        this.idle.fill(Infinity);
    }
}
