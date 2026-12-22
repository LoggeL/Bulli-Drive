// What one car does with the activities of the map: fed with its state after
// every sim tick, it reports results, pickups and running attempts. Pure and
// the same on both sides: the client runs it for the display and the stored
// bests, the server for the records of the room (server/activities).
//
// Nothing is allocated while driving; a result is a small object.

import { SIM_HZ } from '../sim/constants.js';
import type { StepEvents, VehicleState } from '../sim/types.js';
import { crossGate } from '../race/gates.js';
import type { GateDef } from '../race/types.js';
import {
    chainFactor, COLLECT_REACH, CORRIDOR_SLACK, DRIFT_CHAIN_GAP_TICKS, driftPoints, FLIGHT_MIN_TICKS,
    LANDING_SLIP_MAX, LANDING_TICKS, LANDING_UPRIGHT, PICKUP_HEIGHT, roundResult, RUN_GRACE_TICKS, RUN_SPEED_MIN,
    RUN_STRAY, SIGN_REACH, slipAngle, starsFor, TELEPORT_STEP, uprightness, WALL_BREAK, type Stars
} from './rules.js';
import type {
    ActivityDef, CollectibleDef, DriftZoneDef, MapActivities, SmashSignDef, SpeedTrapDef, SpeedZoneDef, StuntJumpDef,
    TimeRunDef
} from './schema.js';
import { createZoneLine, followZone, type ZoneLine, type ZonePosition } from './zoneLine.js';

// ---- The map's part, shared by all cars ----

interface Reach { x: number; z: number; r2: number }

interface CompiledTrap { def: SpeedTrapDef; reach: Reach; gate: GateDef; back: GateDef }
interface CompiledZone { def: SpeedZoneDef | DriftZoneDef; reach: Reach; line: ZoneLine; limitTicks: number }
interface CompiledJump { def: StuntJumpDef; reach: Reach; sin: number; cos: number }
interface CompiledRun { def: TimeRunDef; reach: Reach; gates: GateDef[]; stray2: Float64Array; limitTicks: number; loop: boolean }
interface CompiledPickup<T> { def: T; x: number; y: number; z: number }

export interface CompiledActivities {
    readonly traps: readonly CompiledTrap[];
    readonly zones: readonly CompiledZone[];
    readonly jumps: readonly CompiledJump[];
    readonly runs: readonly CompiledRun[];
    readonly signs: readonly CompiledPickup<SmashSignDef>[];
    readonly collectibles: readonly CompiledPickup<CollectibleDef>[];
}

const MARGIN = 6;
// A run that ends this close (m) to its start is a lap
const LOOP_ENDS = 40;

function reachOf(points: readonly (readonly [number, number])[], extra: number): Reach {
    let x = 0, z = 0;
    for (const p of points) { x += p[0]; z += p[1]; }
    x /= points.length;
    z /= points.length;
    let r = 0;
    for (const p of points) r = Math.max(r, Math.hypot(p[0] - x, p[1] - z));
    return { x, z, r2: (r + extra + MARGIN) ** 2 };
}

function gateDef(g: { x: number; z: number; yaw: number; width: number }, turn = 0): GateDef {
    return { x: g.x, z: g.z, yaw: g.yaw + turn, width: g.width, visual: 'arch' };
}

/** Prepares the activities of a map once for all trackers; `groundAt` gives the height pickups stand on. */
export function compileActivities(map: MapActivities, groundAt: (x: number, z: number) => number): CompiledActivities {
    const traps: CompiledTrap[] = [], zones: CompiledZone[] = [], jumps: CompiledJump[] = [], runs: CompiledRun[] = [];
    for (const def of map.activities) {
        switch (def.kind) {
            case 'speedTrap':
                traps.push({ def, reach: reachOf([[def.x, def.z]], def.width / 2), gate: gateDef(def), back: gateDef(def, Math.PI) });
                break;
            case 'speedZone':
            case 'driftZone': {
                const line = createZoneLine(def.path, def.width);
                zones.push({
                    def, line, reach: reachOf(def.path, def.width / 2),
                    limitTicks: Math.ceil(line.length / RUN_SPEED_MIN * SIM_HZ) + RUN_GRACE_TICKS
                });
                break;
            }
            case 'stuntJump':
                jumps.push({
                    def, reach: reachOf([[def.x, def.z]], Math.hypot(def.width, def.length) / 2),
                    sin: Math.sin(def.yaw), cos: Math.cos(def.yaw)
                });
                break;
            case 'timeRun': {
                const gates = def.gates.map(g => gateDef(g));
                // How far from gate i a car may be on the way to it
                const stray2 = new Float64Array(gates.length);
                for (let i = 1; i < gates.length; i++) {
                    stray2[i] = (Math.hypot(gates[i].x - gates[i - 1].x, gates[i].z - gates[i - 1].z) + RUN_STRAY) ** 2;
                }
                const last = gates[gates.length - 1];
                runs.push({
                    def, gates, stray2, loop: Math.hypot(last.x - gates[0].x, last.z - gates[0].z) < LOOP_ENDS, reach: reachOf([[gates[0].x, gates[0].z]], gates[0].width / 2),
                    limitTicks: Math.ceil(def.stars[0] * 2 * SIM_HZ) + RUN_GRACE_TICKS
                });
                break;
            }
        }
    }
    return {
        traps, zones, jumps, runs,
        signs: map.signs.map(def => ({ def, x: def.x, y: groundAt(def.x, def.z), z: def.z })),
        collectibles: map.collectibles.map(def => ({ def, x: def.x, y: groundAt(def.x, def.z), z: def.z }))
    };
}

// ---- What a tracker reports ----

export interface ActivityResult {
    activity: ActivityDef;
    /** km/h, points, metres or seconds, rounded as shown */
    value: number;
    stars: Stars;
    /** A jump that ended in a crash earns no stars */
    clean: boolean;
}

export type AbortReason = 'left' | 'timeout' | 'reset';

/** A zone or time run under way, for the display. Live: read it, do not keep it. */
export interface ActivityAttempt {
    readonly activity: ActivityDef;
    running: boolean;
    ticks: number;
    /** Share of the way done, 0..1 */
    progress: number;
    /** Average km/h so far, drift points, or seconds */
    value: number;
    /** Drift points that a wall would still take */
    chain: number;
    /** Next gate of a time run */
    gate: number;
}

export interface ActivityListener {
    result(result: ActivityResult): void;
    started?(attempt: ActivityAttempt): void;
    aborted?(attempt: ActivityAttempt, reason: AbortReason): void;
    /** A time run's gate was passed (not the first and not the last) */
    gate?(attempt: ActivityAttempt): void;
    /** A drift chain broke at a wall and took this many points along */
    chainLost?(attempt: ActivityAttempt, points: number): void;
    sign?(sign: SmashSignDef): void;
    collectible?(collectible: CollectibleDef): void;
}

interface Attempt extends ActivityAttempt {
    activity: ActivityDef;
    /** Fraction of the first tick at which the start line was crossed */
    startAt: number;
    /** Driven from the far end of the path */
    back: boolean;
    position: ZonePosition;
    chainTicks: number;
    gapTicks: number;
}

function createAttempt(activity: ActivityDef): Attempt {
    return {
        activity, running: false, ticks: 0, progress: 0, value: 0, chain: 0, gate: 0, startAt: 0, back: false,
        position: { segment: 0, s: 0, distance: 0 }, chainTicks: 0, gapTicks: 0
    };
}

const KMH = 3.6;

export class ActivityTracker {
    /** One per zone and time run, running or not. */
    readonly attempts: readonly ActivityAttempt[];
    private readonly map: CompiledActivities;
    private readonly listener: ActivityListener;
    private readonly zoneAttempts: Attempt[];
    private readonly runAttempts: Attempt[];
    private readonly takenSigns: Uint8Array;
    private readonly takenCollectibles: Uint8Array;

    private primed = false;
    private lastX = 0;
    private lastZ = 0;
    private wasGrounded = true;
    // The flight under way: where it took off and from which jump (-1: none)
    private flightJump = -1;
    private flightTicks = 0;
    private flightX = 0;
    private flightZ = 0;
    private flightHit = false;
    // The landing under watch (ticks left, 0: none) and the distance flown
    private landingTicks = 0;
    private landingJump = -1;
    private landingDistance = 0;

    constructor(map: CompiledActivities, listener: ActivityListener) {
        this.map = map;
        this.listener = listener;
        this.zoneAttempts = map.zones.map(zone => createAttempt(zone.def));
        this.runAttempts = map.runs.map(run => createAttempt(run.def));
        this.attempts = [...this.zoneAttempts, ...this.runAttempts];
        this.takenSigns = new Uint8Array(map.signs.length);
        this.takenCollectibles = new Uint8Array(map.collectibles.length);
    }

    /** A sign or collectible this player already has is not reported again. */
    markTaken(isTaken: (id: string) => boolean): void {
        this.map.signs.forEach((sign, i) => { this.takenSigns[i] = isTaken(sign.def.id) ? 1 : 0; });
        this.map.collectibles.forEach((piece, i) => { this.takenCollectibles[i] = isTaken(piece.def.id) ? 1 : 0; });
    }

    /** Forgets where the car was (respawn, new car): every attempt ends. */
    interrupt(): void {
        this.primed = false;
        this.flightJump = this.landingJump = -1;
        this.landingTicks = 0;
        for (const attempt of this.zoneAttempts) if (attempt.running) this.abort(attempt, 'reset');
        for (const attempt of this.runAttempts) if (attempt.running) this.abort(attempt, 'reset');
    }

    /** Once per sim tick, with the car's state and events after it. */
    step(state: Readonly<VehicleState>, events: Readonly<StepEvents>): void {
        const x = state.x, z = state.z;
        const dx = x - this.lastX, dz = z - this.lastZ;
        if (events.reset || (this.primed && dx * dx + dz * dz > TELEPORT_STEP * TELEPORT_STEP)) this.interrupt();
        if (!this.primed) {
            this.primed = true;
            this.lastX = x;
            this.lastZ = z;
            this.wasGrounded = state.grounded;
            return;
        }
        this.stepTraps(state);
        this.stepZones(state, events);
        this.stepRuns(state);
        this.stepFlight(state, events);
        this.stepPickups(state);
        this.lastX = x;
        this.lastZ = z;
        this.wasGrounded = state.grounded;
    }

    private report(activity: ActivityDef, raw: number, clean = true): void {
        const value = roundResult(activity.kind, raw);
        this.listener.result({ activity, value, stars: clean ? starsFor(activity.kind, value, activity.stars) : 0, clean });
    }

    private abort(attempt: Attempt, reason: AbortReason): void {
        attempt.running = false;
        this.listener.aborted?.(attempt, reason);
    }

    private begin(attempt: Attempt, t: number, back: boolean): void {
        attempt.running = true;
        attempt.ticks = 0;
        attempt.progress = 0;
        attempt.value = 0;
        attempt.chain = 0;
        attempt.gate = 1;
        attempt.startAt = t;
        attempt.back = back;
        attempt.chainTicks = 0;
        attempt.gapTicks = 0;
        this.listener.started?.(attempt);
    }

    private near(reach: Reach, state: Readonly<VehicleState>): boolean {
        const dx = state.x - reach.x, dz = state.z - reach.z;
        return dx * dx + dz * dz <= reach.r2;
    }

    // ---- Speed traps ----

    private stepTraps(state: Readonly<VehicleState>): void {
        const traps = this.map.traps;
        for (let i = 0; i < traps.length; i++) {
            const trap = traps[i];
            if (!this.near(trap.reach, state)) continue;
            if (crossGate(trap.gate, this.lastX, this.lastZ, state.x, state.z) < 0
                && crossGate(trap.back, this.lastX, this.lastZ, state.x, state.z) < 0) continue;
            this.report(trap.def, Math.sqrt(state.vx * state.vx + state.vz * state.vz) * KMH);
        }
    }

    // ---- Speed and drift zones ----

    private stepZones(state: Readonly<VehicleState>, events: Readonly<StepEvents>): void {
        const zones = this.map.zones;
        for (let i = 0; i < zones.length; i++) {
            const attempt = this.zoneAttempts[i];
            if (attempt.running) this.stepZone(zones[i], attempt, state, events);
            else if (this.near(zones[i].reach, state)) this.enterZone(zones[i], attempt, state);
        }
    }

    private enterZone(zone: CompiledZone, attempt: Attempt, state: Readonly<VehicleState>): void {
        const { line } = zone;
        let t = crossGate(line.start, this.lastX, this.lastZ, state.x, state.z);
        const back = t < 0;
        if (back && !zone.def.oneWay) t = crossGate(line.endBack, this.lastX, this.lastZ, state.x, state.z);
        if (t < 0) return;
        attempt.position.segment = back ? line.x.length - 2 : 0;
        this.begin(attempt, t, back);
    }

    private stepZone(zone: CompiledZone, attempt: Attempt, state: Readonly<VehicleState>, events: Readonly<StepEvents>): void {
        const { line } = zone;
        const x0 = this.lastX, z0 = this.lastZ;
        attempt.ticks++;
        followZone(line, state.x, state.z, attempt.position);
        attempt.progress = attempt.back ? 1 - attempt.position.s / line.length : attempt.position.s / line.length;
        const drift = zone.def.kind === 'driftZone';
        if (drift) this.stepDrift(attempt, state, events);

        const done = crossGate(attempt.back ? line.startBack : line.end, x0, z0, state.x, state.z);
        // Half way at least: the two ends of a hairpin can lie side by side
        if (done >= 0 && attempt.progress > 0.5) {
            attempt.running = false;
            if (drift) this.report(zone.def, attempt.value + attempt.chain * chainFactor(attempt.chainTicks));
            else this.report(zone.def, line.length / this.seconds(attempt, done) * KMH);
            return;
        }
        if (!drift) {
            const seconds = attempt.ticks / SIM_HZ;
            attempt.value = attempt.progress * line.length / seconds * KMH;
        }
        const turned = crossGate(attempt.back ? line.end : line.startBack, x0, z0, state.x, state.z) >= 0;
        if (turned || attempt.position.distance > line.halfWidth + CORRIDOR_SLACK) this.abort(attempt, 'left');
        else if (attempt.ticks > zone.limitTicks) this.abort(attempt, 'timeout');
    }

    // Points collect in the chain while the car slides; a pause banks them,
    // a wall takes them away
    private stepDrift(attempt: Attempt, state: Readonly<VehicleState>, events: Readonly<StepEvents>): void {
        if (events.wallImpact > WALL_BREAK) {
            if (attempt.chain > 0) this.listener.chainLost?.(attempt, roundResult('driftZone', attempt.chain * chainFactor(attempt.chainTicks)));
            attempt.chain = 0;
            attempt.chainTicks = attempt.gapTicks = 0;
            return;
        }
        const points = driftPoints(state);
        if (points > 0) {
            attempt.chain += points;
            attempt.chainTicks++;
            attempt.gapTicks = 0;
        } else if (attempt.chain > 0 && ++attempt.gapTicks > DRIFT_CHAIN_GAP_TICKS) {
            attempt.value += attempt.chain * chainFactor(attempt.chainTicks);
            attempt.chain = 0;
            attempt.chainTicks = attempt.gapTicks = 0;
        }
    }

    /** Time (s) from the crossing of the start line to a crossing at fraction t of this tick. */
    private seconds(attempt: Attempt, t: number): number {
        return (attempt.ticks - attempt.startAt + t) / SIM_HZ;
    }

    // ---- Time runs ----

    private stepRuns(state: Readonly<VehicleState>): void {
        const runs = this.map.runs;
        for (let i = 0; i < runs.length; i++) {
            const run = runs[i], attempt = this.runAttempts[i];
            if (attempt.running && this.stepRun(run, attempt, state)) continue;
            if (!this.near(run.reach, state)) continue;
            // Through the start again: the clock starts over, but not for the
            // car that comes round to finish its lap
            if (attempt.running && run.loop && attempt.gate === run.gates.length - 1) continue;
            const t = crossGate(run.gates[0], this.lastX, this.lastZ, state.x, state.z);
            if (t >= 0) this.begin(attempt, t, false);
        }
    }

    /** True when the run ended in this tick. */
    private stepRun(run: CompiledRun, attempt: Attempt, state: Readonly<VehicleState>): boolean {
        const gate = run.gates[attempt.gate];
        attempt.ticks++;
        attempt.value = this.seconds(attempt, 1);
        const t = crossGate(gate, this.lastX, this.lastZ, state.x, state.z);
        if (t >= 0) {
            attempt.gate++;
            attempt.progress = attempt.gate / run.gates.length;
            if (attempt.gate < run.gates.length) {
                this.listener.gate?.(attempt);
                return false;
            }
            attempt.running = false;
            this.report(run.def, this.seconds(attempt, t));
            return true;
        }
        const dx = state.x - gate.x, dz = state.z - gate.z;
        if (dx * dx + dz * dz > run.stray2[attempt.gate]) this.abort(attempt, 'left');
        else if (attempt.ticks > run.limitTicks) this.abort(attempt, 'timeout');
        return !attempt.running;
    }

    // ---- Jumps ----

    private stepFlight(state: Readonly<VehicleState>, events: Readonly<StepEvents>): void {
        const hit = events.wallImpact > WALL_BREAK;
        if (this.landingTicks > 0) this.watchLanding(state, hit);
        if (state.grounded) {
            if (this.flightJump >= 0) this.land(state);
            return;
        }
        if (this.wasGrounded) {
            this.flightJump = this.jumpAt(state);
            this.flightTicks = 0;
            this.flightX = this.lastX;
            this.flightZ = this.lastZ;
            this.flightHit = false;
        }
        if (this.flightJump < 0) return;
        this.flightTicks++;
        if (hit) this.flightHit = true;
    }

    // The jump whose take-off box the car leaves the ground in, heading its way
    private jumpAt(state: Readonly<VehicleState>): number {
        const jumps = this.map.jumps;
        for (let i = 0; i < jumps.length; i++) {
            const { def, sin, cos, reach } = jumps[i];
            if (!this.near(reach, state)) continue;
            const dx = state.x - def.x, dz = state.z - def.z;
            if (Math.abs(dx * sin + dz * cos) > def.length / 2 || Math.abs(dx * cos - dz * sin) > def.width / 2) continue;
            if ((state.vx * sin + state.vz * cos) * 2 > Math.sqrt(state.vx * state.vx + state.vz * state.vz)) return i;
        }
        return -1;
    }

    private land(state: Readonly<VehicleState>): void {
        const jump = this.flightJump;
        this.flightJump = -1;
        if (this.flightTicks < FLIGHT_MIN_TICKS) return;
        // Down from the next jump already: the one before was landed well
        if (this.landingTicks > 0) this.finishLanding(true);
        this.landingJump = jump;
        this.landingDistance = Math.hypot(state.x - this.flightX, state.z - this.flightZ);
        this.landingTicks = LANDING_TICKS;
        if (this.flightHit) this.finishLanding(false);
    }

    private watchLanding(state: Readonly<VehicleState>, hit: boolean): void {
        if (hit) {
            this.finishLanding(false);
            return;
        }
        if (--this.landingTicks > 0) return;
        this.finishLanding(uprightness(state) >= LANDING_UPRIGHT && slipAngle(state) <= LANDING_SLIP_MAX);
    }

    private finishLanding(clean: boolean): void {
        const jump = this.landingJump;
        this.landingTicks = 0;
        this.landingJump = -1;
        this.report(this.map.jumps[jump].def, this.landingDistance, clean);
    }

    // ---- Signs and collectibles ----

    private stepPickups(state: Readonly<VehicleState>): void {
        const { signs, collectibles } = this.map;
        for (let i = 0; i < signs.length; i++) {
            if (this.takenSigns[i] || !this.passes(signs[i], state, SIGN_REACH)) continue;
            this.takenSigns[i] = 1;
            this.listener.sign?.(signs[i].def);
        }
        for (let i = 0; i < collectibles.length; i++) {
            if (this.takenCollectibles[i] || !this.passes(collectibles[i], state, COLLECT_REACH)) continue;
            this.takenCollectibles[i] = 1;
            this.listener.collectible?.(collectibles[i].def);
        }
    }

    // Did the way of this tick lead past the spot?
    private passes(spot: { x: number; y: number; z: number }, state: Readonly<VehicleState>, reach: number): boolean {
        const px = spot.x - state.x, pz = spot.z - state.z;
        if (px * px + pz * pz > (reach + TELEPORT_STEP) ** 2 || Math.abs(state.y - spot.y) > PICKUP_HEIGHT) return false;
        const dx = this.lastX - state.x, dz = this.lastZ - state.z;
        const length2 = dx * dx + dz * dz;
        const t = length2 > 0 ? Math.max(0, Math.min(1, (px * dx + pz * dz) / length2)) : 0;
        return (px - t * dx) ** 2 + (pz - t * dz) ** 2 <= reach * reach;
    }
}
