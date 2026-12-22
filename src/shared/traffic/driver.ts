// Drives one traffic car (docs/sim-v3-design.md, 5): along the lane graph at
// a calm pace, behind the car ahead, by the rules at junctions, round a
// player who stands in the way, and back to its lane after a bump. It writes
// only pedals and steering, like a player, so it works with whatever physics
// the sim has; all its plans stay far below the grip (rules.ts). Pure: the
// randomness is handed in, no allocation per tick.

import type { RandomSource } from '../math/rng.js';
import { forwardSpeed, steerForAngle, StuckWatch, wrapAngle } from '../race/pursuit.js';
import { BTN_HANDBRAKE, DT, SIM_HZ } from '../sim/constants.js';
import type { SimCar, VehicleInput } from '../sim/types.js';
import { frontReach, hullReach } from '../sim/vehicleClasses.js';
import type { JunctionBook } from './junctions.js';
import type { Lane, LaneGraph } from './laneGraph.js';
import { ACCEL, DECEL, DECEL_MAX, STANDSTILL_GAP, steerLimit, stopSpeed, TIME_GAP, travelTime } from './rules.js';
import { signalPhase, signalSeconds } from './signals.js';

// Why a car cannot go on by itself; the manager puts it somewhere else
export type LostReason = 'stuck' | 'flipped' | 'water' | 'off-road' | 'blocked';

/** What a driver sees of the room. */
export interface TrafficScene {
    graph: LaneGraph;
    junctions: JunctionBook;
    tick: number;
    // Every car of the room; the ones driven by traffic drivers
    cars: readonly SimCar[];
    isTraffic(car: SimCar): boolean;
    random: RandomSource;
}

// Speed and junctions are planned at 20 Hz, the drivers one after another
const PLAN_EVERY = 3;
// The route is known this far ahead (m), in at most so many lanes
const ROUTE_AHEAD = 130;
const ROUTE_LANES = 12;
// The car steers for the point of its way it reaches in this time (s), at
// least and at most so far ahead (m)
const AIM_SECONDS = 0.6;
const AIM_MIN = 3;
const AIM_MAX = 14;
// Tight bends are looked for this far ahead (m)
const STEER_AHEAD = 32;
// Look for cars ahead this far (m) plus the braking distance
const SCAN_BASE = 28;
const SCAN_MAX = 95;
// Sideways room to a car passing in its own lane (m between body centres)
const ONCOMING_WIDTH = 1.9;
const SIDE_MARGIN = 0.2;
// More room to a car that stands: enough to drive round it
const ROUND_GAP = 5;
// Off the lane by this much, or facing elsewhere: look for a lane again
const OFF_LANE = 3.6;
const OFF_ANGLE = 75 * Math.PI / 180;
// Blocked by a player: honk after, honk again after, drive round after (s)
const HONK_AFTER = 3;
const HONK_AGAIN = 5;
const ROUND_AFTER = 5.5;
// Give up on a standing car ahead (s), also when it is another traffic car
const GIVE_UP_AFTER = 45;
// A junction that stays taken this long is entered all the same when free (s)
const IMPATIENT_AFTER = 25;
// A player this close (m) to the way through a junction is in it. The car's
// own way past a point: its length, the moment it needs to get going (s),
// and the pace it takes at least
const COMING_WIDTH = 3;
const CAR_LENGTH = 4.5;
const START_LAG = 0.7;
const MIN_CROSSING_SPEED = 4;
const ROUND_SPEED = 4;
// ... slower until it is beside the lane it leaves, and how fast the way
// shifts out and back (m/s)
const ROUND_START_SPEED = 2;
const SIDE_OUT = 4;
const SIDE_BACK = 1.2;
// Room beside the car it drives round: at least, and more where there is some (m)
const ROUND_MARGIN = 0.4;
const ROUND_EXTRA = 0.7;
const FLIPPED = 1.1;
// Braking (m/s²) per unit of the speed control: the pedal follows from the
// brakes of the car, so weak and strong ones slow down alike
const BRAKE_GAIN = 12;
// More throttle (0-255) than moving off on a flat road takes (up to 80); a car
// held by something reaches it after a second
const PUSHING = 110;
const ROLLING = 0.5;

// The nearest thing ahead on the way
interface Ahead { car: SimCar | null; gap: number; speed: number; lateralMin: number; lateralMax: number; along: number }

export class TrafficDriver {
    /** The lanes to drive, the current one first */
    readonly route: number[] = [];
    /** Point of the current lane next to the car, and the station there (m) */
    k = 0;
    station = 0;
    /** Sideways shift from the lane's middle while driving round something (m, + = left) */
    side = 0;
    /** Speed the driver is going for (m/s) */
    target = 0;
    /** True in the tick the driver honks */
    honk = false;
    lost: LostReason | null = null;

    private readonly stuck = new StuckWatch();
    private stuckBefore = 0;
    private sideWanted = 0;
    private roundCar: SimCar | null = null;
    private backing = 0;
    private speedRef = 0;
    private integral = 0;
    private blocked = 0;
    private lastHonk = -Infinity;
    private bumpedAt = -Infinity;
    private waited = 0;
    private halted = false;
    private offTicks = 0;
    private flippedTicks = 0;
    private waterTicks = 0;
    private reserved = -1;
    private leaving = -1;
    private readonly ahead: Ahead = { car: null, gap: Infinity, speed: 0, lateralMin: 0, lateralMax: 0, along: 0 };
    // Result of walk() and project()
    private wx = 0;
    private wz = 0;
    private wtx = 0;
    private wtz = 0;
    private along = 0;
    private lateral = 0;

    constructor(
        /** Its number in the junction book (0..30) */
        readonly number: number,
        /** Drives a little faster or slower than the others (about 1) */
        readonly pace = 1
    ) {}

    /** Starts at a point of a lane, rolling at `speed`. */
    start(scene: TrafficScene, lane: number, k: number, speed: number): void {
        scene.junctions.releaseAll(this.number);
        this.route.length = 0;
        this.route.push(lane);
        this.k = k;
        this.station = scene.graph.lanes[lane].s[k];
        this.side = this.sideWanted = 0;
        this.roundCar = null;
        this.backing = 0;
        this.speedRef = this.target = speed;
        this.integral = 0;
        this.blocked = this.waited = this.offTicks = this.flippedTicks = this.waterTicks = 0;
        this.halted = false;
        this.reserved = this.leaving = -1;
        this.lastHonk = this.bumpedAt = -Infinity;
        this.stuck.restart();
        this.stuckBefore = this.stuck.resets;
        this.lost = null;
        this.honk = false;
        this.extendRoute(scene);
    }

    /** Gives up its reservations (the car leaves the room). */
    stop(scene: TrafficScene): void {
        scene.junctions.releaseAll(this.number);
    }

    /** Writes the input for this tick. */
    drive(car: SimCar, scene: TrafficScene, out: VehicleInput): void {
        this.honk = false;
        const s = car.state, u = forwardSpeed(s);
        out.steer = out.throttle = out.brake = out.buttons = 0;
        if (this.route.length === 0) return;
        this.notice(car, scene);
        this.follow(car, scene);
        if ((scene.tick + this.number) % PLAN_EVERY === 0) {
            this.extendRoute(scene);
            this.plan(car, u, scene);
        }
        if (this.stuck.override(out) !== 'drive') return;
        if (this.backing > 0) {
            this.backing--;
            if (this.roomBehind(car, scene)) {
                out.brake = u < -2 ? 0 : 140;
                return;
            }
            this.backing = 0;
        }

        // Steering: towards a point of the way ahead
        const sideStep = this.roundCar ? SIDE_OUT : SIDE_BACK;
        this.side += Math.max(-sideStep * DT, Math.min(sideStep * DT, this.sideWanted - this.side));
        this.walk(scene.graph, Math.max(AIM_MIN, Math.min(AIM_MAX, AIM_SECONDS * u)));
        const dx = this.wx + this.wtz * this.side - s.x, dz = this.wz - this.wtx * this.side - s.z;
        const toTarget = Math.atan2(dx, dz);
        const behind = Math.abs(wrapAngle(toTarget - s.yaw)) > Math.PI / 2;
        if (behind) out.steer = wrapAngle(toTarget - s.yaw) > 0 ? 127 : -127;
        else {
            // The arc from the way the car moves, not from where its nose
            // points: in a tight bend its middle moves towards the inside,
            // and aimed by the nose it would cut every corner
            const course = u > 1.5 ? Math.atan2(s.vx, s.vz) : s.yaw;
            const curvature = 2 * Math.sin(wrapAngle(toTarget - course)) / Math.max(AIM_MIN, Math.hypot(dx, dz));
            out.steer = steerForAngle(Math.atan(car.params.wheelbase * curvature), u, car.params);
        }
        this.pedals(car, u, behind ? Math.min(this.target, 3) : this.target, out);

        // Stuck is a car that stands though it is given real throttle. Moving
        // off gently is not, nor creeping up to a line or up a steep track
        this.stuck.watch(s, u, out, this.target > 1.5 && out.throttle > PUSHING && u < ROLLING);
        if (this.stuck.resetting) {
            // The button would put the car in front of everybody's eyes: the
            // manager moves it when nobody looks, until then it tries again
            this.stuck.restart();
            this.lost ??= 'stuck';
        }
    }

    /** Distance from the lane's middle at the car (m, + = left of it). */
    offset(car: SimCar, graph: LaneGraph): number {
        const lane = graph.lanes[this.route[0]], k = this.k;
        return (car.state.x - lane.x[k]) * lane.tz[k] - (car.state.z - lane.z[k]) * lane.tx[k];
    }

    // ---- What happened to the car ----

    private notice(car: SimCar, scene: TrafficScene): void {
        const s = car.state;
        this.flippedTicks = Math.abs(s.roll) > FLIPPED || Math.abs(s.pitch) > FLIPPED ? this.flippedTicks + 1 : 0;
        this.waterTicks = s.waterTicks > 0 ? this.waterTicks + 1 : 0;
        if (this.flippedTicks > 1.5 * SIM_HZ) this.lost ??= 'flipped';
        if (this.waterTicks > SIM_HZ / 2) this.lost ??= 'water';
        // Going again: whatever was wrong is over
        if ((this.lost === 'stuck' || this.lost === 'blocked') && forwardSpeed(s) > 5) this.lost = null;
        // A push answers itself with the horn, a moment later
        if (car.events.carImpact > 1.5 && scene.tick - this.bumpedAt > 4 * SIM_HZ) this.bumpedAt = scene.tick;
        if (scene.tick - this.bumpedAt === 24) this.sound(scene);
        if (car.events.reset) this.offTicks = SIM_HZ;
    }

    private sound(scene: TrafficScene): void {
        this.honk = true;
        this.lastHonk = scene.tick;
    }

    // ---- Where the car is on its way ----

    private follow(car: SimCar, scene: TrafficScene): void {
        const { x, z, yaw } = car.state;
        const lanes = scene.graph.lanes;
        for (let guard = 0; guard < 8; guard++) {
            const lane = lanes[this.route[0]];
            while (this.k + 1 < lane.count
                && (x - lane.x[this.k + 1]) * lane.tx[this.k + 1] + (z - lane.z[this.k + 1]) * lane.tz[this.k + 1] > -(lane.s[this.k + 1] - lane.s[this.k]) / 2) this.k++;
            this.station = lane.s[this.k] + (x - lane.x[this.k]) * lane.tx[this.k] + (z - lane.z[this.k]) * lane.tz[this.k];
            if (this.k < lane.count - 1 || this.station < lane.length || this.route.length < 2) break;
            this.leave(lane, scene);
        }
        // The tail is out of the junction
        if (this.leaving >= 0 && this.station > 3) {
            scene.junctions.release(this.leaving, this.number);
            this.leaving = -1;
        }
        const lane = lanes[this.route[0]], k = this.k;
        const dx = x - lane.x[k], dz = z - lane.z[k];
        const lateral = dx * lane.tz[k] - dz * lane.tx[k];
        const heading = Math.abs(wrapAngle(yaw - Math.atan2(lane.tx[k], lane.tz[k])));
        // Driving round something the car is anywhere between lane and side
        const beside = Math.min(Math.abs(lateral), Math.abs(lateral - this.side));
        const off = beside > OFF_LANE || heading > OFF_ANGLE || Math.abs(this.station - lane.s[k]) > 8;
        this.offTicks = off ? this.offTicks + 1 : 0;
        // Pushed off: the lane that fits best now (after a moment, and again
        // from time to time while that is not reached)
        if (this.offTicks === SIM_HZ / 2 || (this.offTicks > 0 && this.offTicks % (4 * SIM_HZ) === 0)) this.findLane(car, scene);
    }

    private leave(lane: Lane, scene: TrafficScene): void {
        if (this.leaving >= 0) scene.junctions.release(this.leaving, this.number);
        this.leaving = lane.kind === 'junction' ? lane.index : -1;
        if (this.reserved === lane.index) this.reserved = -1;
        this.route.shift();
        this.k = 0;
        this.halted = false;
        this.waited = 0;
    }

    private findLane(car: SimCar, scene: TrafficScene): void {
        const hit = scene.graph.grid.nearest(car.state.x, car.state.z, car.state.yaw);
        if (!hit) {
            this.lost ??= 'off-road';
            return;
        }
        if (this.route.includes(hit.lane) && hit.lane !== this.route[0]) {
            while (this.route[0] !== hit.lane) this.leave(scene.graph.lanes[this.route[0]], scene);
        } else if (hit.lane !== this.route[0]) {
            scene.junctions.releaseAll(this.number);
            this.reserved = this.leaving = -1;
            this.route.length = 0;
            this.route.push(hit.lane);
            this.halted = false;
        }
        this.k = hit.k;
        this.side = this.sideWanted = 0;
        this.roundCar = null;
        this.extendRoute(scene);
    }

    private extendRoute(scene: TrafficScene): void {
        const lanes = scene.graph.lanes;
        let known = -this.station;
        for (const index of this.route) known += lanes[index].length;
        while (known < ROUTE_AHEAD && this.route.length < ROUTE_LANES) {
            const next = chooseNext(scene.graph, lanes[this.route[this.route.length - 1]], scene.random);
            if (next < 0) return;
            this.route.push(next);
            known += lanes[next].length;
        }
    }

    /** The point `d` metres ahead on the way, into wx, wz, wtx, wtz. */
    private walk(graph: LaneGraph, d: number): void {
        let at = Math.max(0, this.station) + d;
        for (let i = 0; i < this.route.length; i++) {
            const lane = graph.lanes[this.route[i]];
            if (at > lane.length && i + 1 < this.route.length) {
                at -= lane.length;
                continue;
            }
            const f = Math.min(at, lane.length) / lane.length * (lane.count - 1);
            const k = Math.max(0, Math.min(lane.count - 2, Math.floor(f))), t = f - k;
            this.wx = lane.x[k] + (lane.x[k + 1] - lane.x[k]) * t;
            this.wz = lane.z[k] + (lane.z[k + 1] - lane.z[k]) * t;
            this.wtx = lane.tx[k];
            this.wtz = lane.tz[k];
            // Past the end of the last lane: straight on
            if (at > lane.length) {
                this.wx += lane.tx[lane.count - 1] * (at - lane.length);
                this.wz += lane.tz[lane.count - 1] * (at - lane.length);
            }
            return;
        }
    }

    // ---- Speed ----

    private plan(car: SimCar, u: number, scene: TrafficScene): void {
        const lanes = scene.graph.lanes, first = lanes[this.route[0]];
        let v = first.speed[this.k] * this.pace;
        // The lanes to come, braked for at DECEL
        let ahead = first.length - this.station;
        for (let i = 1; i < this.route.length && ahead < ROUTE_AHEAD; i++) {
            const lane = lanes[this.route[i]];
            const start = lane.speed[0] * this.pace;
            v = Math.min(v, Math.sqrt(start * start + 2 * DECEL * Math.max(0, ahead)));
            ahead += lane.length;
        }
        v = Math.min(v, this.steerSpeed(car, scene.graph));
        // No way on (a bump put the car on a dead end): stop before it
        if (ahead < ROUTE_AHEAD) {
            v = Math.min(v, stopSpeed(ahead - 4));
            if (ahead < 6) this.lost ??= 'blocked';
        }
        this.scan(car, u, scene);
        v = Math.min(v, this.followSpeed(car, scene));
        const line = Math.min(this.junctionSpeed(car, u, scene), this.nextLineSpeed(car, u, scene));
        const waiting = line < v;
        v = Math.min(v, line);
        this.block(car, u, scene, waiting);
        if (this.sideWanted !== 0) {
            const beside = Math.abs(this.offset(car, scene.graph) - this.sideWanted) < ROUND_EXTRA + 0.2;
            v = Math.min(v, beside ? ROUND_SPEED : ROUND_START_SPEED);
        } else if (Math.abs(this.side) > 0.5) v = Math.min(v, ROUND_SPEED);
        if (this.offTicks > 0) v = Math.min(v, 6);
        this.target = v;
    }

    // Slow enough for the tight bends ahead with the lock of this car
    private steerSpeed(car: SimCar, graph: LaneGraph): number {
        let v = Infinity, base = -this.station;
        for (let i = 0; i < this.route.length; i++) {
            const lane = graph.lanes[this.route[i]];
            for (let k = i === 0 ? this.k : 0; k < lane.count; k++) {
                const distance = base + lane.s[k];
                if (distance > STEER_AHEAD) return v;
                const limit = steerLimit(car.params, lane.bend[k]);
                if (limit < 12) v = Math.min(v, Math.sqrt(limit * limit + 2 * DECEL * Math.max(0, distance - 3)));
            }
            base += lane.length;
        }
        return v;
    }

    // Behind the car ahead: Gipps' safe speed, which keeps TIME_GAP behind a
    // moving car and stops in front of a standing one
    private followSpeed(car: SimCar, scene: TrafficScene): number {
        const a = this.ahead;
        if (!a.car) return Infinity;
        const standing = a.speed < 0.5 && !scene.isTraffic(a.car);
        const rest = a.gap - (standing && this.sideWanted === 0 ? ROUND_GAP : STANDSTILL_GAP);
        if (rest <= 0) return Math.max(0, a.speed - 0.5);
        const b = DECEL * 1.2;
        return Math.max(0, -b * TIME_GAP + Math.sqrt(b * b * TIME_GAP * TIME_GAP + Math.max(0, a.speed) ** 2 + 2 * b * rest));
    }

    /** The nearest car on the way ahead, into this.ahead. */
    private scan(car: SimCar, u: number, scene: TrafficScene): void {
        const a = this.ahead, s = car.state;
        a.car = null;
        a.gap = Infinity;
        const reach = Math.min(SCAN_MAX, SCAN_BASE + Math.max(0, u) * Math.max(0, u) / (2 * DECEL));
        const front = frontReach(car.params);
        for (let i = 0; i < scene.cars.length; i++) {
            const other = scene.cars[i], o = other.state;
            if (other === car || other.mods.ghost) continue;
            if (Math.abs(o.x - s.x) > reach + 6 || Math.abs(o.z - s.z) > reach + 6 || Math.abs(o.y - s.y) > 5) continue;
            const traffic = scene.isTraffic(other);
            this.consider(other, 0, front, reach, car, scene, traffic);
            // Where a player will be in a moment
            if (!traffic) this.consider(other, 0.7, front, reach, car, scene, traffic);
        }
    }

    private consider(other: SimCar, seconds: number, front: number, reach: number, car: SimCar, scene: TrafficScene, traffic: boolean): void {
        const o = other.state, a = this.ahead;
        const fx = Math.sin(o.yaw), fz = Math.cos(o.yaw), shift = other.params.bodyShift, offset = other.params.colliderOffset;
        let gap = Infinity, speed = 0, min = Infinity, max = -Infinity, near = Infinity, hit = false;
        for (let end = -1; end <= 1; end += 2) {
            const at = shift + offset * end;
            const x = o.x + fx * at + o.vx * seconds, z = o.z + fz * at + o.vz * seconds;
            if (!this.project(x, z, reach, scene.graph)) continue;
            const v = o.vx * this.wtx + o.vz * this.wtz;
            const oncoming = traffic && fx * this.wtx + fz * this.wtz < -0.5;
            const width = oncoming ? ONCOMING_WIDTH : car.params.colliderRadius + other.params.colliderRadius + SIDE_MARGIN;
            min = Math.min(min, this.lateral);
            max = Math.max(max, this.lateral);
            near = Math.min(near, this.along);
            if (Math.abs(this.lateral - this.side) > width) continue;
            hit = true;
            const g = this.along - front - other.params.colliderRadius;
            if (g < gap) {
                gap = g;
                speed = v;
            }
        }
        if (!hit) return;
        // Coming the other way in this lane: it covers a part of the gap itself
        if (speed < -0.5) {
            gap += speed;
            speed = 0;
        }
        if (gap >= a.gap) return;
        a.car = other;
        a.gap = gap;
        a.speed = speed;
        a.lateralMin = min;
        a.lateralMax = max;
        a.along = near;
    }

    /**
     * A point's place on the way ahead, into along (m from the car),
     * lateral (m, + = left) and wtx, wtz. False: behind the car or far away.
     */
    private project(x: number, z: number, reach: number, graph: LaneGraph): boolean {
        let best = 64, base = -this.station, found = false;
        for (let i = 0; i < this.route.length; i++) {
            const lane = graph.lanes[this.route[i]];
            for (let k = i === 0 ? this.k : 0; k < lane.count; k++) {
                if (base + lane.s[k] > reach) return found;
                const dx = x - lane.x[k], dz = z - lane.z[k], d2 = dx * dx + dz * dz;
                if (d2 >= best) continue;
                const along = base + lane.s[k] + dx * lane.tx[k] + dz * lane.tz[k];
                if (along < 0) continue;
                best = d2;
                found = true;
                this.along = along;
                this.lateral = dx * lane.tz[k] - dz * lane.tx[k];
                this.wtx = lane.tx[k];
                this.wtz = lane.tz[k];
            }
            base += lane.length;
        }
        return found;
    }

    // ---- Junctions ----

    // The speed for the line ahead: Infinity when the way through is free
    private junctionSpeed(car: SimCar, u: number, scene: TrafficScene): number {
        const lanes = scene.graph.lanes, lane = lanes[this.route[0]];
        if (lane.kind === 'junction' || this.route.length < 2) return Infinity;
        const curve = lanes[this.route[1]];
        if (curve.kind !== 'junction') return Infinity;
        const front = frontReach(car.params) - car.params.colliderRadius * 0.4;
        const distance = lane.stopAt - this.station - front;
        const braking = u * u / (2 * DECEL);
        // ... and braking as hard as one does for a light that changes
        const hard = u * u / (2 * DECEL_MAX * 0.6);
        const control = lane.control;
        // Past the line: through
        if (this.reserved === curve.index && distance < 0.5) return Infinity;
        if (distance > braking + (control === 'free' ? 14 : 6)) return Infinity;
        const stopping = stopSpeed(distance);
        if (u < 0.6 && distance < 4) {
            this.halted = true;
            this.waited += PLAN_EVERY;
        }
        // Held but not used (a player stands in front): others may go
        if (this.reserved === curve.index && u < 0.3 && this.ahead.car && this.ahead.gap < 6) {
            scene.junctions.release(curve.index, this.number);
            this.reserved = -1;
            return stopping;
        }
        if (control === 'signal') {
            const phase = signalPhase(signalSeconds(scene.tick), lane.axis);
            // Yellow: on, when stopping would be too hard by now
            const late = phase === 'yellow' && distance < hard;
            if (phase !== 'green' && !late && !(this.reserved === curve.index && distance < 1)) {
                if (this.reserved === curve.index) scene.junctions.release(curve.index, this.number);
                this.reserved = -1;
                return stopping;
            }
        }
        const impatient = this.waited > IMPATIENT_AFTER * SIM_HZ;
        const toCurve = lane.length - this.station;
        // On the bigger road only a turn to the left crosses somebody's way
        const crosses = !impatient && (control !== 'free' || curve.turn > 0.5);
        if (this.reserved === curve.index) {
            // Players do as they like: looked at again as long as it can stop
            if (!crosses || distance < hard || !this.playerComing(car, u, curve, toCurve, scene)) return Infinity;
            scene.junctions.release(curve.index, this.number);
            this.reserved = -1;
            return stopping;
        }
        if (control === 'stop' && !this.halted) return stopping;
        if (!this.exitFree(curve, toCurve, scene)) return stopping;
        if (crosses && this.playerComing(car, u, curve, toCurve, scene)) return stopping;
        if (!scene.junctions.reserve(curve.index, this.number) && !impatient) return stopping;
        this.reserved = curve.index;
        return Infinity;
    }

    // The speed for a red light or a stop sign at the end of a lane further
    // on: a short one leaves no room to brake once the car is on it
    private nextLineSpeed(car: SimCar, u: number, scene: TrafficScene): number {
        const lanes = scene.graph.lanes;
        const reach = u * u / (2 * DECEL) + 6, hard = u * u / (2 * DECEL_MAX * 0.6);
        let start = lanes[this.route[0]].length - this.station - frontReach(car.params) + car.params.colliderRadius * 0.4;
        for (let i = 1; i < this.route.length - 1 && start < reach; i++) {
            const lane = lanes[this.route[i]], distance = start + lane.stopAt;
            start += lane.length;
            if (lane.kind !== 'road' || lanes[this.route[i + 1]].kind !== 'junction' || distance > reach) continue;
            if (lane.control === 'stop') return stopSpeed(distance);
            if (lane.control !== 'signal') continue;
            const phase = signalPhase(signalSeconds(scene.tick), lane.axis);
            if (phase === 'red' || (phase === 'yellow' && distance > hard)) return stopSpeed(distance);
        }
        return Infinity;
    }

    // Room for this car behind the junction: nobody waits inside
    private exitFree(curve: Lane, toCurve: number, scene: TrafficScene): boolean {
        const a = this.ahead;
        return !(a.car && scene.isTraffic(a.car) && a.speed < 1.5 && a.gap < toCurve + curve.length + 3);
    }

    // A player gets to a point of the way through before this car is past it
    // (toCurve: metres to its start). Players are taken to drive straight on.
    private playerComing(car: SimCar, u: number, curve: Lane, toCurve: number, scene: TrafficScene): boolean {
        const s = car.state, fx = Math.sin(s.yaw), fz = Math.cos(s.yaw);
        const top = Math.max(MIN_CROSSING_SPEED, curve.speed[curve.count >> 1]);
        for (let i = 0; i < scene.cars.length; i++) {
            const other = scene.cars[i], o = other.state;
            if (scene.isTraffic(other) || other.mods.ghost) continue;
            const speed = Math.hypot(o.vx, o.vz);
            if (speed < 3) continue;
            // Somebody who only drives along behind
            if ((o.x - s.x) * fx + (o.z - s.z) * fz < 0 && o.vx * fx + o.vz * fz > 0.7 * speed) continue;
            for (let k = 0; k < curve.count; k++) {
                const dx = curve.x[k] - o.x, dz = curve.z[k] - o.z;
                const t = Math.max(0, (dx * o.vx + dz * o.vz) / (speed * speed));
                if ((dx - o.vx * t) ** 2 + (dz - o.vz * t) ** 2 > COMING_WIDTH * COMING_WIDTH) continue;
                const past = travelTime(toCurve, curve.s[k] + CAR_LENGTH, Math.max(0, u), top) + START_LAG;
                if (t - COMING_WIDTH / speed < past) return true;
            }
        }
        return false;
    }

    // ---- Somebody in the way ----

    private block(car: SimCar, u: number, scene: TrafficScene, waiting: boolean): void {
        const a = this.ahead;
        // Round it: back into the lane once it is behind
        if (this.roundCar) {
            const o = this.roundCar.state;
            const dx = o.x - car.state.x, dz = o.z - car.state.z;
            const along = dx * Math.sin(car.state.yaw) + dz * Math.cos(car.state.yaw);
            if (along < -4.5 || dx * dx + dz * dz > 400 || Math.hypot(o.vx, o.vz) > 2.5 || !scene.cars.includes(this.roundCar)) {
                this.roundCar = null;
                this.sideWanted = 0;
            }
        }
        const standing = a.car !== null && a.speed < 0.7 && a.gap < 8 && u < 0.7;
        if (!standing || (waiting && a.gap > 5)) {
            this.blocked = Math.max(0, this.blocked - 2 * PLAN_EVERY);
            return;
        }
        this.blocked += PLAN_EVERY;
        const player = !scene.isTraffic(a.car!);
        const seconds = this.blocked / SIM_HZ;
        if (player && seconds > HONK_AFTER && scene.tick - this.lastHonk > HONK_AGAIN * SIM_HZ) this.sound(scene);
        if (seconds > (player ? ROUND_AFTER : GIVE_UP_AFTER / 2) && !this.roundCar) this.driveRound(car, scene);
        if (seconds > GIVE_UP_AFTER) this.lost ??= 'blocked';
    }

    // Shifts the way to the side with room, when nobody comes there
    private driveRound(car: SimCar, scene: TrafficScene): void {
        const a = this.ahead, other = a.car!;
        const need = car.params.colliderRadius + other.params.colliderRadius + ROUND_MARGIN;
        const left = a.lateralMax + need, right = a.lateralMin - need;
        const lane = scene.graph.lanes[this.route[0]];
        // Half the body stays on the road
        const roomLeft = lane.roomLeft - 1, roomRight = lane.roomRight - 1;
        const leftFits = left < roomLeft && this.sideFree(car, other, left, scene);
        const rightFits = right > -roomRight && this.sideFree(car, other, right, scene);
        if (!leftFits && !rightFits) return;
        // A little more where there is room: the car swings out late
        this.sideWanted = leftFits && (!rightFits || left < -right)
            ? Math.min(roomLeft, left + ROUND_EXTRA)
            : Math.max(-roomRight, right - ROUND_EXTRA);
        this.roundCar = other;
        // Too close to steer past it: back a little first
        const missing = 2 + 0.9 * Math.abs(this.sideWanted) - a.gap;
        if (missing > 0) this.backing = Math.round((1 + missing / 2) * SIM_HZ);
    }

    private sideFree(car: SimCar, obstacle: SimCar, side: number, scene: TrafficScene): boolean {
        for (let i = 0; i < scene.cars.length; i++) {
            const other = scene.cars[i];
            if (other === car || other === obstacle || other.mods.ghost) continue;
            if (!this.project(other.state.x, other.state.z, 55, scene.graph)) continue;
            if (Math.abs(this.lateral - side) < car.params.colliderRadius + other.params.colliderRadius + SIDE_MARGIN) return false;
        }
        return true;
    }

    private roomBehind(car: SimCar, scene: TrafficScene): boolean {
        const s = car.state, fx = Math.sin(s.yaw), fz = Math.cos(s.yaw);
        const reach = hullReach(car.params);
        for (let i = 0; i < scene.cars.length; i++) {
            const other = scene.cars[i];
            if (other === car) continue;
            const dx = other.state.x - s.x, dz = other.state.z - s.z;
            const back = -(dx * fx + dz * fz), across = Math.abs(dx * fz - dz * fx);
            if (back > 0 && back < reach + hullReach(other.params) + 1.2 && across < 2.6) return false;
        }
        return true;
    }

    // ---- Pedals ----

    // Speed control without knowing the engine: a reference that changes
    // gently, and a proportional and an integral part on the error
    private pedals(car: SimCar, u: number, target: number, out: VehicleInput): void {
        // The pedal of the hardest braking a driver wants
        const hardest = Math.min(0.7, DECEL_MAX / Math.max(1, car.params.brakeDecel));
        if (target < 0.4 && u < 1.5) {
            this.speedRef = 0;
            this.integral = 0;
            if (u > 0.6) out.brake = Math.round(255 * hardest * 0.6);
            else if (u < -0.6) out.throttle = 120;
            else out.buttons = BTN_HANDBRAKE;
            return;
        }
        this.speedRef = target > this.speedRef
            ? Math.min(target, this.speedRef + ACCEL * DT)
            : Math.max(target, this.speedRef - DECEL_MAX * DT);
        // Never far from the real speed (after a push, on a steep hill)
        this.speedRef = Math.max(u - 2, Math.min(u + 2, this.speedRef));
        const error = this.speedRef - u;
        this.integral = Math.max(-0.4, Math.min(0.9, this.integral + 0.35 * error * DT));
        const pedal = 0.28 * error + this.integral;
        if (pedal >= 0) out.throttle = Math.round(255 * Math.min(0.9, pedal));
        else if (pedal < -0.06) out.brake = Math.round(255 * Math.min(hardest, -BRAKE_GAIN * pedal / Math.max(1, car.params.brakeDecel)));
    }
}

/**
 * The way on from a lane, drawn at random: rather straight on than off, and
 * rather a big road than a track. -1 at an end.
 */
export function chooseNext(graph: LaneGraph, lane: Lane, random: RandomSource): number {
    let total = 0;
    for (let i = 0; i < lane.next.length; i++) total += wayWeight(graph.lanes[lane.next[i]]);
    if (total <= 0) return -1;
    let pick = random() * total;
    for (let i = 0; i < lane.next.length; i++) {
        const w = wayWeight(graph.lanes[lane.next[i]]);
        if (w <= 0) continue;
        pick -= w;
        if (pick <= 0) return lane.next[i];
    }
    for (let i = lane.next.length - 1; i >= 0; i--) if (graph.lanes[lane.next[i]].through) return lane.next[i];
    return -1;
}

function wayWeight(lane: Lane): number {
    if (!lane.through) return 0;
    if (lane.kind === 'turnaround') return 0.05;
    const road = lane.rank >= 100 ? 1 : 0.25;
    return road * (lane.kind === 'junction' && Math.abs(lane.turn) > 0.6 ? 0.5 : 1);
}
