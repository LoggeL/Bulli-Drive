// The race bots' driver (docs/phase-2-design.md, 14; docs/sim-v3-design.md,
// 5.8): pure pursuit along the driving line, the speed from the class's
// speed profile, a seeded slowly drifting lane offset (so the bots do not
// drive like a train), a safe distance to the car ahead and a lane past it
// where the road has the room (more of it past a car that stands across the
// road, none past a contact ghost), the slipstream, boost out of the corners,
// the stuck logic of the road bots and the throttle timing of the start.
// Three levels. Pure: the caller supplies the car, the tick and the other
// cars; the randomness comes from a seeded RandomSource. The server runs it
// for its bots, the WebSocket bots of the tests on their own prediction.

import type { RandomSource } from '../math/rng.js';
import { isPaved, SURFACE } from '../map/types.js';
import { BTN_BOOST, BTN_HANDBRAKE } from '../sim/constants.js';
import { brakeLimit, driveLimit, type LimitParams } from '../sim/limits.js';
import { VEHICLE_CLASSES } from '../sim/vehicleClasses.js';
import type { CarClassId, VehicleInput, VehicleParams, VehicleState } from '../sim/types.js';
import { drivingPath } from './drivingLine.js';
import { createProjection, lineDelta, pointAt, projectGlobal, projectNear, type Polyline, type Projection } from './geometry.js';
import type { Course } from './progress.js';
import { forwardSpeed, pursuitSteer, StuckWatch, wrapAngle } from './pursuit.js';
import { profileTime, speedProfile } from './racingLine.js';
import { DRAFT_MIN_SPEED, LAUNCH_WINDOW_TICKS, START_GHOST_TICKS } from './rules.js';
import type { BotLevel } from './types.js';

export interface BotSkill {
    // Share of the class's speed profile the bot drives
    speedScale: number;
    // How far it uses the road: 0 the middle, 1 the smoothest line (drivingLine.ts)
    lineUse: number;
    // Look-ahead time of the pursuit point (s)
    lookaheadTime: number;
    // Amplitude of the drifting lane offset (m)
    noise: number;
    // Its pace comes and goes by up to this share, over some seconds and
    // whatever the others do: bots catch each other, and a player finds an
    // opening
    mood: number;
    // Reaction delay of the steering and the pedals (ticks)
    delayTicks: number;
    boost: boolean;
    // Pulls the handbrake into the tightest bends
    handbrake: boolean;
    // Seeks the slipstream of the car ahead on straights
    draft: boolean;
    // Chance of a perfect start
    launchPerfect: number;
}

// Start values (14)
export const BOT_SKILLS: Readonly<Record<BotLevel, BotSkill>> = {
    easy: { speedScale: 0.82, lineUse: 0.3, lookaheadTime: 0.55, noise: 1.5, mood: 0.04, delayTicks: 12, boost: false, handbrake: false, draft: false, launchPerfect: 0.1 },
    medium: { speedScale: 0.92, lineUse: 0.7, lookaheadTime: 0.45, noise: 0.8, mood: 0.03, delayTicks: 6, boost: true, handbrake: true, draft: true, launchPerfect: 0.4 },
    hard: { speedScale: 0.98, lineUse: 1, lookaheadTime: 0.4, noise: 0.3, mood: 0.015, delayTicks: 2, boost: true, handbrake: true, draft: true, launchPerfect: 0.8 }
};

// The cars of a field differ by up to a tenth in their race time. A bot in a
// quicker car than the players' holds back and one in a slower car drives
// closer to its limit, so this share of the difference is gone; the rest
// stays, a sports car is still the one to beat. Set once at the start from
// the plan of the whole track: nothing during a race depends on where the
// players are.
export const CLASS_LEVELLING = 0.75;
// No bot is asked for more than this share of its speed profile
const MAX_SCALE = 1;
// Every bot's own form: its pace differs by up to this share
export const FORM_SPREAD = 0.015;

// Pursuit point: LOOKAHEAD_BASE + lookaheadTime · speed ahead on the line (m)
export const LOOKAHEAD_BASE = 6;
// The speed target looks this far ahead: SPEED_PREVIEW_BASE + time · speed (m, s)
const SPEED_PREVIEW_BASE = 2;
const SPEED_PREVIEW_TIME = 0.3;
// Lane offset: knots every NOISE_PERIOD_TICKS (3 s), smoothly blended
export const NOISE_PERIOD_TICKS = 180;
// The pace of the moment: a knot every 12 s
const MOOD_PERIOD_TICKS = 720;
// Traffic: a car this far ahead on the line (m) counts, and farther ones
// while the bot closes in on them: this many seconds of the closing speed.
// For a car far slower than the bot and than the plan where it drives
// (TRAFFIC_CRAWLS, m/s) it is the speed the bot means to drive that counts:
// its own shrinks as it brakes for the car, and it would pull out too late
export const TRAFFIC_AHEAD = 14;
const TRAFFIC_TIME = 2.5;
const TRAFFIC_CRAWLS = 6;
// Slower by this much (m/s) counts as in the way; closer than
// TRAFFIC_CLOSE (m) any car in the lane does
const TRAFFIC_SLOWER = 1;
const TRAFFIC_CLOSE = 9;
// Two cars this far apart across the road (m) pass each other: the contact
// circles take up to 2.8 m (two pickups), the rest is for the swing of the
// steering. Swept from 2.7 to 3.3 over all tracks: the fewest contacts
export const PASS_GAP = 3.3;
// The road may be this much too narrow for it (m)
const ROOM_SHORT = 0.4;
// Closer across the road than this (m), the bot would run into the car
// ahead: it brakes for it
const LANE_OVERLAP = 2.3;
// A car standing at an angle takes up to this much more of the road (m) to
// either side: its contact circles lie this far ahead of and behind its middle
export const HULL_OFFSET = 1.2;
// Bumper to bumper: distance of two cars' centres (m), and what the bot
// keeps on top
const CAR_LENGTH = 5;
const FOLLOW_GAP = 1.2;
// Past a car that all but stands (CRAWL, m/s) the bot always gets on, at
// NUDGE (m/s) even where the road is too narrow: beside it as far as there
// is room, pushing its end aside if need be. Standing behind it, it could
// not even steer round it
const CRAWL = 2;
const NUDGE = 5;
// ... and how far before and behind it the road has to have the room (m)
const PASS_STRETCH = 12;
// Past a car in its way the bot is at most this much faster (m/s): at more
// it does not hold the lane past it to the half metre there is
const PASS_FASTER = 18;
// Share of the braking the bot counts on behind another car: it keeps the
// distance from which this is enough
const FOLLOW_BRAKE = 0.45;
// Alongside: a car whose centre is at most this far ahead or behind (m),
// or that will be within this time (s): a car being passed keeps its lane
const ALONGSIDE = 6;
const ALONGSIDE_TIME = 1.2;
// The lane past a car on a course without its room (m), and how fast the
// lane may change (m/s)
export const EVADE_OFFSET = 3;
const OFFSET_RATE = 4;
// ... and how quickly that rate itself may change (m/s²): a sudden swerve
// swings past its lane
const OFFSET_ACCEL = 12;
// Share of the plan for the middle of the road a bot drives in a bend
// while it is beside its line
const BESIDE_SHARE = 0.93;
// This far off its place (m) a car has run wide
const RUN_WIDE = 2;
// A side once chosen is kept this long (ticks), so the bot does not weave
const SIDE_TICKS = 60;
// Curvature (1/m) above which a stretch counts as a corner
const CORNER_CURVATURE = 1 / 150;
// Slipstream: a car ahead within this range (m), on a straight of STRAIGHT_AHEAD m
const DRAFT_SEEK_RANGE = 25;
const STRAIGHT_AHEAD = 60;
// Boost with the meter this full, where the plan stays BOOST_REACH m/s
// above the speed for BOOST_AHEAD s: out of a corner, not into the next
const BOOST_METER = 0.3;
const BOOST_REACH = 6;
const BOOST_AHEAD = 2.5;
// A jump farther than this between two ticks is a reset or a teleport (m)
const TELEPORT_DISTANCE = 10;
// Traction control: no throttle while the velocity points more than this
// (rad, about 7°) away from the nose, above TRACTION_MIN_SPEED (m/s). On
// Bulli Bay five medium bots per race spun about half as often with it
// (192 against 92 resets in 120 races, tests/integration/trackRaces.test.ts)
// and were 1-2 % slower.
export const TRACTION_SLIP = 0.12;
export const TRACTION_MIN_SPEED = 5;
// Handbrake: on paved bends tighter than 14 m, once the way ahead points
// this far (rad) off the nose, for a sixth of a second or until the tail is
// out. Swept over 11 tracks (radius 14-25 m, 10-25 ticks): this one costs
// 0-0.7 % of the race time and looks alive, more of it 1-2 %, on loose
// ground always
const SWING_CURVATURE = 1 / 14;
const SWING_TURN = 0.25;
const SWING_SPEED = 8;
const SWING_SLIP = 0.2;
const SWING_TICKS = 10;
// Longer than the car is in such a bend: one tap for each
const SWING_REST = 150;
// Farther off the line than this (m) for OFF_LINE_RESET_TICKS: reset
const OFF_LINE_RESET = 25;
const OFF_LINE_RESET_TICKS = 120;

const DT = 1 / 60;

// Another car as the bot sees it: position, velocity and heading (m, m/s,
// rad) and the ticks left as a contact ghost
export interface TrafficCar {
    x: number;
    z: number;
    vx: number;
    vz: number;
    yaw: number;
    ghostTicks: number;
}

// How much more of the road than one driving along it a car takes to either side (m)
function hullAcross(o: TrafficCar, road: { tx: number; tz: number }): number {
    return HULL_OFFSET * Math.abs(Math.sin(o.yaw) * road.tz - Math.cos(o.yaw) * road.tx);
}

// Smooth value noise in [-1, 1], one knot every `period` ticks
class Wander {
    private index = -1;
    private from = 0;
    private to = 0;

    constructor(private readonly random: RandomSource, private readonly period: number) {}

    at(tick: number): number {
        const k = Math.floor(tick / this.period);
        if (k !== this.index) {
            this.from = k === this.index + 1 ? this.to : this.random() * 2 - 1;
            this.to = this.random() * 2 - 1;
            this.index = k;
        }
        const f = tick / this.period - k;
        const w = (1 - Math.cos(Math.PI * f)) / 2;
        return this.from + (this.to - this.from) * w;
    }
}

export interface LaunchPlan {
    // The tick the bot presses the throttle in the countdown (held from then on)
    pressTick: number;
}

export class LineDriver {
    readonly skill: BotSkill;
    // The line it drives, one point per point of the course's line, and the
    // speed it plans on it
    readonly path: Polyline;
    readonly profile: Float64Array;
    // Share of the profile it drives: the level's, matched to the rivals' cars
    readonly pace: number;
    readonly stuck = new StuckWatch();
    private readonly projection: Projection = createProjection();
    private readonly ahead: Projection = createProjection();
    private readonly other: Projection = createProjection();
    // The cars it takes into account this tick
    private readonly solid: TrafficCar[] = [];
    private middle: Float64Array | null = null;
    private lineIndex = -1;
    private sLine = 0;
    private lastX = NaN;
    private lastZ = NaN;
    private offset = 0;
    private offsetRate = 0;
    // Place of its line at the last tick it was passing a car, else NaN
    private lastOwn = NaN;
    private readonly lane: Wander;
    private readonly mood: Wander;
    private pressTick = Infinity;
    private readonly delaySteer: Int16Array;
    private readonly delayThrottle: Int16Array;
    private readonly delayBrake: Int16Array;
    private delayAt = 0;
    private offLineTicks = 0;
    private side = 0;
    private sideTicks = 0;
    private swingTicks = -SWING_REST;
    private readonly follow: number;
    // For tests and reports
    readonly target = { x: 0, z: 0 };
    maxLineDistance = 0;

    constructor(
        readonly course: Course,
        private readonly params: VehicleParams,
        readonly level: BotLevel,
        private readonly random: RandomSource,
        // The cars the bot is matched to (the players'); none: its car's own pace
        rivals: readonly CarClassId[] = []
    ) {
        this.skill = BOT_SKILLS[level];
        this.lane = new Wander(random, NOISE_PERIOD_TICKS);
        this.mood = new Wander(random, MOOD_PERIOD_TICKS);
        this.path = drivingPath(course, this.skill.lineUse);
        this.profile = speedProfile(this.path, params, course.surfaces, course.heights);
        this.pace = this.skill.speedScale;
        if (rivals.length > 0) this.pace = Math.min(MAX_SCALE, this.pace * this.levelling(rivals)) * (1 + FORM_SPREAD * (2 * random() - 1));
        // Reaction of the pedals behind another car (s)
        this.follow = (this.skill.delayTicks + 6) * DT;
        const size = this.skill.delayTicks + 1;
        this.delaySteer = new Int16Array(size);
        this.delayThrottle = new Int16Array(size);
        this.delayBrake = new Int16Array(size);
    }

    /**
     * A new race: draws when the bot presses the throttle in the countdown.
     * A perfect start with the level's chance (an edge within the launch
     * window), otherwise half the time too early (held from well before the
     * window: a bogged start) and half the time a tick after green.
     */
    startRace(startTick: number): LaunchPlan {
        const r = this.random();
        if (r < this.skill.launchPerfect) {
            this.pressTick = startTick - 2 - Math.floor(this.random() * (LAUNCH_WINDOW_TICKS - 4));
        } else if (this.random() < 0.5) {
            this.pressTick = startTick - LAUNCH_WINDOW_TICKS - 10 - Math.floor(this.random() * 25);
        } else {
            this.pressTick = startTick + 1;
        }
        this.restart();
        return { pressTick: this.pressTick };
    }

    /** The lane offset from the driving line (m, + = left): noise, evasion, slipstream. */
    get laneOffset(): number {
        return this.offset;
    }

    /**
     * Holds reset (a missed gate: the race's reset puts the car back before
     * it, 10.3). Ignored while a reset is already held.
     */
    requestReset(): void {
        this.stuck.forceReset();
    }

    /** Forgets the place on the line (after a spawn or a teleport). */
    restart(): void {
        this.lineIndex = -1;
        this.offLineTicks = 0;
        this.lastX = this.lastZ = NaN;
        this.offset = this.offsetRate = 0;
        this.lastOwn = NaN;
        this.side = this.sideTicks = 0;
        this.swingTicks = -SWING_REST;
        this.stuck.restart();
        this.delaySteer.fill(0);
        this.delayThrottle.fill(0);
        this.delayBrake.fill(0);
    }

    /**
     * One tick: writes the input for the car state s at tick (the race
     * starts at startTick; null = no race running, the car stands). traffic:
     * the other cars of the race.
     */
    drive(s: VehicleState, p: VehicleParams, tick: number, startTick: number | null, traffic: readonly TrafficCar[], out: VehicleInput): VehicleInput {
        out.buttons = 0;
        if (startTick === null || tick < startTick) {
            // Countdown: standing, throttle from the planned tick on; the
            // reaction delay holds the same, so the pedal stays down at green
            out.steer = 0;
            out.brake = 0;
            out.throttle = startTick !== null && tick >= this.pressTick ? 255 : 0;
            this.delaySteer.fill(0);
            this.delayThrottle.fill(out.throttle);
            this.delayBrake.fill(0);
            this.lastX = s.x;
            this.lastZ = s.z;
            return out;
        }
        const u = forwardSpeed(s);

        // Where on the line: windowed around the last index, globally after a jump
        const jumped = !Number.isFinite(this.lastX) || Math.hypot(s.x - this.lastX, s.z - this.lastZ) > TELEPORT_DISTANCE;
        this.lastX = s.x;
        this.lastZ = s.z;
        const line = this.course.line;
        const hit = this.lineIndex < 0 || jumped
            ? projectGlobal(line, s.x, s.z, this.projection, this.lineIndex < 0 ? undefined : this.sLine)
            : projectNear(line, s.x, s.z, this.lineIndex, this.projection);
        this.lineIndex = hit.index;
        this.sLine = hit.s;
        this.maxLineDistance = Math.max(this.maxLineDistance, hit.dist);
        // Spun far off the line (a crash), also while backing off: back onto it
        this.offLineTicks = hit.dist > OFF_LINE_RESET ? this.offLineTicks + 1 : 0;
        if (this.offLineTicks >= OFF_LINE_RESET_TICKS) {
            this.offLineTicks = 0;
            this.stuck.forceReset();
        }

        const stuck = this.stuck.override(out);
        if (stuck === 'resetDone') this.lineIndex = -1;
        if (stuck !== 'drive') return out;

        const lx = hit.tz, lz = -hit.tx;

        // Speed target from the profile a little ahead
        const preview = SPEED_PREVIEW_BASE + SPEED_PREVIEW_TIME * Math.max(0, u);
        const pace = this.pace * (1 + this.skill.mood * this.mood.at(tick));
        const planned = this.profileMin(hit.s, hit.s + preview) * pace;
        let limit = planned;

        // Lane: drifting noise, then traffic and slipstream. Places across
        // the road are from its middle (+ = left)
        const ld = LOOKAHEAD_BASE + this.skill.lookaheadTime * Math.max(0, u);
        const own = this.pathOffset(hit.s + ld);
        let wanted = this.lane.at(tick) * this.skill.noise;
        // blocked: a car in the way; held: and no lane past it
        let blocked = false, held = false;
        const lastOwn = this.lastOwn;
        this.lastOwn = NaN;
        if (this.sideTicks > 0) this.sideTicks--;
        if (traffic.length > 0) {
            const carLat = (s.x - hit.x) * lx + (s.z - hit.z) * lz;
            const straight = this.maxCurvature(hit.s, hit.s + STRAIGHT_AHEAD) < CORNER_CURVATURE;
            const brake = FOLLOW_BRAKE * brakeLimit(this.params, this.course.surfaces?.[hit.index] ?? SURFACE.asphalt, Math.max(0, u));
            let nearest = Infinity, lane = 0, room = PASS_GAP, speed = Infinity, draftLat = NaN;
            let least = -Infinity, most = Infinity;
            const solid = this.solid;
            solid.length = 0;
            // Contact ghosts drive through each other: the start, a reset
            const ghost = Math.max(s.ghostTicks, startTick + START_GHOST_TICKS - tick);
            for (const o of traffic) {
                const dx = o.x - s.x, dz = o.z - s.z;
                const range = Math.max(TRAFFIC_AHEAD, DRAFT_SEEK_RANGE, TRAFFIC_TIME * Math.max(u, planned)) + CAR_LENGTH;
                const d2 = dx * dx + dz * dz;
                if (d2 === 0 || d2 > range * range) continue;
                const other = projectNear(line, o.x, o.z, hit.index, this.other);
                const gap = lineDelta(line, hit.s, other.s);
                const uo = o.vx * other.tx + o.vz * other.tz;
                if (gap < -ALONGSIDE - ALONGSIDE_TIME * Math.max(0, uo - u)) continue;
                // Through it before the two can touch: nothing in the way
                const wait = Math.max(ghost, o.ghostTicks) * DT;
                if (wait > 0 && gap > 0 && this.travel(u, planned, wait) > gap + uo * wait + CAR_LENGTH + FOLLOW_GAP) continue;
                solid.push(o);
                const lat = (o.x - other.x) * other.tz - (o.z - other.z) * other.tx;
                const wide = hullAcross(o, other);
                if (gap < ALONGSIDE && Math.abs(lat - carLat) > LANE_OVERLAP - 0.8 + wide) {
                    // Side by side: leave it its room
                    if (lat > carLat) most = Math.min(most, lat - PASS_GAP - wide);
                    else least = Math.max(least, lat + PASS_GAP + wide);
                    continue;
                }
                if (gap <= 0) continue;
                // The plan where it drives: it brakes for the next bend too
                const there = this.profileMin(other.s, other.s + 0.5 * Math.max(0, uo)) * this.pace;
                // What braking FOLLOW_BRAKE still gets down to its speed before the bumper
                const free = gap - CAR_LENGTH - FOLLOW_GAP - Math.max(0, u - uo) * this.follow;
                if (Math.abs(lat - carLat) < LANE_OVERLAP + wide || (gap < TRAFFIC_AHEAD && Math.abs(lat - own - this.offset) < LANE_OVERLAP - 0.8 + wide)) {
                    const slow = Math.max(0, Math.min(uo, there + 1));
                    const behind = free > 0 ? Math.sqrt(slow * slow + 2 * brake * free) : Math.max(0, slow - 1 + free);
                    limit = Math.min(limit, uo < CRAWL ? Math.max(NUDGE, behind) : behind);
                }
                const crawls = uo < Math.min(u, there) - TRAFFIC_CRAWLS;
                const reach = Math.max(TRAFFIC_AHEAD, TRAFFIC_TIME * ((crawls ? Math.max(u, planned) : u) - uo));
                const inTheWay = uo < u - TRAFFIC_SLOWER || uo < planned - TRAFFIC_SLOWER || gap < TRAFFIC_CLOSE;
                // From where the bot aims now, and from where its line meets a far slower car
                const meet = crawls ? this.pathOffset(hit.s + gap * u / (u - uo)) : own + this.offset;
                const across = Math.min(Math.abs(lat - own - this.offset), Math.abs(lat - meet));
                // The nearest, but one that stands before those that drive past it too
                const first = (uo < CRAWL) === (speed < CRAWL) ? gap < nearest : uo < CRAWL;
                if (gap <= reach && inTheWay && across < PASS_GAP + wide && first) {
                    nearest = gap;
                    lane = lat;
                    room = PASS_GAP + wide;
                    speed = uo;
                    blocked = true;
                } else if (this.skill.draft && straight && uo >= DRAFT_MIN_SPEED && gap <= DRAFT_SEEK_RANGE && Math.abs(lat - carLat) < 2 * EVADE_OFFSET) {
                    draftLat = lat;
                }
            }
            if (blocked) {
                // One that stands is passed on the spot, one that drives over a stretch
                const from = speed < CRAWL ? Math.max(0, nearest - PASS_STRETCH) : 0;
                const pass = this.passLane(hit.s, from, nearest + (speed < CRAWL ? PASS_STRETCH : Math.max(0, u)), lane, room, carLat, hit.index, speed);
                // No room on either side: stay behind it
                if (!Number.isNaN(pass)) {
                    wanted = pass - own;
                    const over = Math.max(0, speed) + (Math.abs(pass - lane) < room - ROOM_SHORT ? NUDGE : PASS_FASTER);
                    limit = Math.min(limit, Math.sqrt(over * over + 2 * brake * Math.max(0, nearest - CAR_LENGTH)));
                    // The lane past it stays where it is while the line moves across the road
                    if (!Number.isNaN(lastOwn)) this.offset += lastOwn - own;
                    this.lastOwn = own;
                } else {
                    held = true;
                    const free = Math.max(0, nearest - CAR_LENGTH - FOLLOW_GAP);
                    const its = Math.max(speed < CRAWL ? NUDGE : 0, speed);
                    limit = Math.min(limit, its + free);
                }
            } else if (!Number.isNaN(draftLat)) {
                wanted = Math.max(-EVADE_OFFSET, Math.min(EVADE_OFFSET, draftLat - own));
            }
            if (least < most) wanted = Math.max(least - own, Math.min(most - own, wanted));
            // Beside the line the plan of the line does not hold: in a bend
            // the middle of the road at most, and grip left for the change of
            // lane. The same for a car that has run wide of its line
            if (Math.abs(this.offset) > 1 || Math.abs(carLat - this.pathOffset(hit.s) - this.offset) > RUN_WIDE) {
                const bend = this.maxCurvature(hit.s, hit.s + preview) > CORNER_CURVATURE / 2;
                limit = Math.min(limit, this.middleMin(hit.s, hit.s + preview) * pace * (bend ? BESIDE_SHARE : 1));
            }
        }
        // Towards the lane, slowing down in time to stop on it
        const away = wanted - this.offset;
        const rate = Math.sign(away) * Math.min(OFFSET_RATE, Math.sqrt(OFFSET_ACCEL * Math.abs(away)));
        const change = OFFSET_ACCEL * DT;
        this.offsetRate += Math.max(-change, Math.min(change, rate - this.offsetRate));
        if (Math.abs(away) <= Math.abs(this.offsetRate) * DT) { this.offset = wanted; this.offsetRate = 0; }
        else this.offset += this.offsetRate * DT;
        const place = this.inRoom(hit.s + ld, own + this.offset);

        // Pure pursuit on the shifted line
        const at = pointAt(line, hit.s + ld, this.ahead);
        this.target.x = at.x + place * at.tz;
        this.target.z = at.z - place * at.tx;
        let steer = pursuitSteer(s, p, u, this.target.x, this.target.z, ld);
        // Facing against the line with the target behind (spun, or backed
        // off the wrong way): full lock towards it, where the pursuit arc
        // would drive on straight, away from the course
        const dx = this.target.x - s.x, dz = this.target.z - s.z;
        const fx = Math.sin(s.yaw), fz = Math.cos(s.yaw);
        if (fx * hit.tx + fz * hit.tz < 0 && dx * fx + dz * fz < 0) steer = dx * fz - dz * fx > 0 ? 127 : -127;

        // Pedals like the road bots, a little lighter: at part throttle the
        // engine pulls well, and the car ahead must not be run into
        let throttle: number, brake: number;
        const error = limit - u;
        if (error >= 0) {
            throttle = Math.round(255 * Math.max(0, Math.min(1, 0.22 + error / 4.2)));
            brake = 0;
        } else if (error < -1.5 && u > 2) {
            throttle = 0;
            brake = Math.round(255 * Math.max(0, Math.min(1, -error / 6)));
        } else {
            throttle = 60;
            brake = 0;
        }
        this.delayed(steer, throttle, brake, out);
        // A tap on the handbrake turns the nose into the tightest bends
        const slip = u > TRACTION_MIN_SPEED ? Math.abs(wrapAngle(Math.atan2(s.vx, s.vz) - s.yaw)) : 0;
        if (this.skill.handbrake && this.swing(s, u, slip, hit.s, hit.s + ld)) out.buttons |= BTN_HANDBRAKE;
        // Traction control: off the throttle while the car slides (the
        // delayed pedal would otherwise spin a Beetle out of a corner exit)
        if (slip > TRACTION_SLIP) out.throttle = 0;
        if (this.skill.boost && (s.boosting || s.boostMeter >= BOOST_METER) && !held && out.brake === 0 && out.throttle > 0
            && this.profileMin(hit.s, hit.s + BOOST_AHEAD * Math.max(0, u) + STRAIGHT_AHEAD) * this.pace > u + (s.boosting ? 1 : BOOST_REACH)) {
            out.buttons |= BTN_BOOST;
        }
        // Racing, the bot never means to stand: stuck is stuck, whatever it asks for
        this.stuck.watch(s, u, out, true);
        return out;
    }

    // Whether to pull the handbrake now, on the way into the bend between
    // stations s0 and s1: SWING_TICKS at most, then not for SWING_REST ticks
    private swing(s: VehicleState, u: number, slip: number, s0: number, s1: number): boolean {
        if (this.swingTicks > 0 && slip > SWING_SLIP) this.swingTicks = 0;
        if (this.swingTicks > -SWING_REST) this.swingTicks--;
        if (this.swingTicks >= 0) return true;
        if (this.swingTicks > -SWING_REST || !s.grounded || u < SWING_SPEED || slip > SWING_SLIP / 2) return false;
        if (this.maxCurvature(s0, s1) < SWING_CURVATURE || !isPaved(this.course.surfaces?.[this.lineIndex] ?? SURFACE.asphalt)) return false;
        const turn = wrapAngle(Math.atan2(this.target.x - s.x, this.target.z - s.z) - s.yaw);
        if (Math.abs(turn) < SWING_TURN) return false;
        this.swingTicks = SWING_TICKS;
        return true;
    }

    // The outputs of delayTicks ticks ago (reaction delay)
    private delayed(steer: number, throttle: number, brake: number, out: VehicleInput): void {
        const n = this.delaySteer.length;
        this.delaySteer[this.delayAt] = steer;
        this.delayThrottle[this.delayAt] = throttle;
        this.delayBrake[this.delayAt] = brake;
        const read = (this.delayAt + 1) % n;
        this.delayAt = read;
        out.steer = this.delaySteer[read];
        out.throttle = this.delayThrottle[read];
        out.brake = this.delayBrake[read];
    }

    private indexAt(s: number): number {
        return pointAt(this.course.line, s, this.ahead).index;
    }

    // Lowest speed of a profile on the line from s0 to s1
    private profileMin(s0: number, s1: number, profile = this.profile): number {
        const n = profile.length;
        const i0 = this.indexAt(s0), i1 = this.indexAt(s1);
        let min = profile[i0];
        for (let i = i0; i !== i1; i = (i + 1) % n) if (profile[i] < min) min = profile[i];
        return Math.min(min, profile[i1]);
    }

    // The same on the middle of the road, planned when first needed
    private middleMin(s0: number, s1: number): number {
        if (this.path === this.course.line) return Infinity;
        this.middle ??= speedProfile(this.course.line, this.params, this.course.surfaces, this.course.heights);
        return this.profileMin(s0, s1, this.middle);
    }

    // Factor on the pace that takes CLASS_LEVELLING of the difference
    // between the car's race time and the rivals' (at the same level) away
    private levelling(rivals: readonly CarClassId[]): number {
        const { surfaces, heights } = this.course;
        const time = (params: LimitParams, profile: Float64Array, scale: number) => profileTime(this.path, params, profile, scale, surfaces, heights);
        const own = time(this.params, this.profile, this.pace);
        let target = 0;
        for (const id of rivals) {
            const car = VEHICLE_CLASSES[id];
            target += time(car, speedProfile(this.path, car, surfaces, heights), this.pace) / rivals.length;
        }
        target = own + CLASS_LEVELLING * (target - own);
        // Slower for a higher target: halve the interval
        let low = 0.6, high = 1.5;
        for (let i = 0; i < 10; i++) {
            const mid = (low + high) / 2;
            if (time(this.params, this.profile, this.pace * mid) > target) low = mid;
            else high = mid;
        }
        return (low + high) / 2;
    }

    // Place of the driving line across the road at station s (m, + = left)
    private pathOffset(s: number): number {
        const lane = this.course.lane;
        return lane ? this.skill.lineUse * lane.best[this.indexAt(s)] : 0;
    }

    // A place across the road, kept within the room at station s
    private inRoom(s: number, lat: number): number {
        const lane = this.course.lane;
        if (!lane) return lat;
        const i = this.indexAt(s);
        return Math.max(-lane.right[i], Math.min(lane.left[i], lat));
    }

    /**
     * The lane past a car in lane `lat` that drives at `speed`, `room` m
     * from it, over the stretch from `from` to `reach` m ahead; NaN without
     * room: the nearer side, or the one chosen a moment ago, unless the
     * road is too narrow there or another car drives in it. Past one that
     * all but stands half of the room will do.
     */
    private passLane(s: number, from: number, reach: number, lat: number, room: number, carLat: number, hint: number, speed: number): number {
        const line = this.course.line, lane = this.course.lane;
        let left = EVADE_OFFSET, right = EVADE_OFFSET;
        if (lane) {
            left = right = Infinity;
            const n = lane.left.length, i1 = this.indexAt(s + reach);
            for (let i = this.indexAt(s + from); ; i = (i + 1) % n) {
                left = Math.min(left, lane.left[i]);
                right = Math.min(right, lane.right[i]);
                if (i === i1) break;
            }
        }
        let best = NaN, cost = Infinity, chosen = 0;
        for (const side of [1, -1]) {
            const place = lat + side * room;
            // On a course without its room the lane may end short of the gap
            const kept = Math.max(-right, Math.min(left, place));
            const short = Math.abs(kept - place);
            if (short > (!lane ? room : speed < CRAWL ? room / 2 : ROOM_SHORT)) continue;
            let taken = false;
            for (const o of this.solid) {
                const other = projectNear(line, o.x, o.z, hint, this.other);
                const gap = lineDelta(line, s, other.s);
                if (gap < -ALONGSIDE || gap > reach) continue;
                // One ahead that drives past it as well leaves the lane free
                if (gap > (speed < CRAWL ? 0 : TRAFFIC_CLOSE) && o.vx * other.tx + o.vz * other.tz > speed + TRAFFIC_SLOWER) continue;
                const at = (o.x - other.x) * other.tz - (o.z - other.z) * other.tx;
                if (Math.abs(at - kept) < LANE_OVERLAP - 0.3 + hullAcross(o, other) && Math.abs(at - lat) > 0.01 && (gap > 0 || Math.abs(at - carLat) > 0.5)) { taken = true; break; }
            }
            if (taken) continue;
            const c = Math.abs(kept - carLat) + 10 * short + (this.sideTicks > 0 && side !== this.side ? 4 : 0);
            if (c < cost) {
                cost = c;
                best = kept;
                chosen = side;
            }
        }
        if (chosen !== 0 && (chosen !== this.side || this.sideTicks === 0)) {
            this.side = chosen;
            this.sideTicks = SIDE_TICKS;
        }
        return best;
    }

    // How far the car gets in t s towards the speed v (m), pulling away as it can at u
    private travel(u: number, v: number, t: number): number {
        const speed = Math.max(0, u);
        const gain = Math.max(0, v - speed);
        const push = Math.max(1, driveLimit(this.params, SURFACE.asphalt, speed));
        const until = Math.min(t, gain / push);
        return speed * t + push * until * (t - until / 2);
    }

    private maxCurvature(s0: number, s1: number): number {
        const pts = this.course.line.points;
        const n = pts.length;
        const i0 = this.indexAt(s0), i1 = this.indexAt(s1);
        let max = 0;
        for (let i = i0; ; i = (i + 1) % n) {
            max = Math.max(max, Math.abs(pts[i].curvature));
            if (i === i1) break;
        }
        return max;
    }
}
