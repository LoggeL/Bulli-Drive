import type { ActivityDef, ActivityKind } from '../../shared/activities/schema.js';
import type { MapData } from '../../shared/map/mapData.js';
import { pointAt } from '../../shared/map/spline.js';
import { compileEntries, type Entry } from './entries.js';
import { RoadCost, turnCost } from './roadCost.js';

// The next thing to do, for the line under the radar. A goal is chosen by
// what lies ahead by road, and then it stays: until the car starts it, has
// clearly left it behind or the player tracks another one in the codex. The
// line leads to the run-up first and to the start from there.

const RAD = Math.PI / 180;

// ---- Choosing ----

// Closer than this and so many seconds of driving it is over before it is read
const NEAR = 40;
const NEAR_S = 6;
const NEAR_COST = 400;
// As the crow flies behind the car, though the road leads there
const BEHIND = 100 * RAD;
const BEHIND_COST = 700;
// The same kind as the last goal, and as the last two
const AGAIN_COST = 90;
const THIRD_COST = 2000;
// By the stars won there: the third one is work
const STARS_COST = [0, 80, 200, 0];
// Per second a time run may take: a tour of five minutes is no next thing
const RUN_COST = 2;
// A kind the last go of which brought no star comes less often for a while
const HARD_S = 180;
const HARD_COST = 300;
// Started or left behind a moment ago
const LATELY_S = 60;
const LATELY_COST = 3000;
// Over open ground a way counts longer than it is; not tried from further
const OPEN_GROUND = 1.3;
const OPEN_REACH = 160;

// ---- Keeping ----

// Slower than this (m/s) a car may be turning round
const TURNING_SPEED = 5;
// Behind the car for this long, and that much farther than it was: left
const LEFT_S = 2.5;
const LEFT_M = 30;
// No nearer for this long while driving
const STALE_S = 45;

// ---- The run-up ----

// On it: this near the line, heading its way
const LEAD_ASIDE = 14;
const LEAD_HEADING = 60 * RAD;
const LEAD_REACHED = 18;
const LEAD_LOST = 40;
// With this speed (m/s) a jump needs no run-up any more
const JUMP_SPEED = 24;

export interface Target {
    activity: ActivityDef;
    stars: number;
    /** Metres to the start, the run-up included */
    distance: number;
    /** The way to `x, z`, relative to the car (rad, + = left) */
    turn: number;
    /** Where to drive now: to the run-up or, on it, to the start */
    x: number;
    z: number;
    onLead: boolean;
}

export interface GoalCar { x: number; z: number; yaw: number; vx: number; vz: number }

const turnTo = (car: GoalCar, x: number, z: number): number => {
    const angle = Math.atan2(x - car.x, z - car.z) - car.yaw;
    return Math.atan2(Math.sin(angle), Math.cos(angle));
};

/** Where on the run-up the car is: metres left to the start, or -1 off it or heading elsewhere. */
function leftOnLead({ lead, left, needsRunUp, length }: Entry, car: GoalCar): number {
    let best = LEAD_ASIDE * LEAD_ASIDE, at = -1;
    for (let i = 0; i < lead.length; i++) {
        const d = (lead[i][0] - car.x) ** 2 + (lead[i][1] - car.z) ** 2;
        if (d < best) {
            best = d;
            at = i;
        }
    }
    if (at < 0) return -1;
    const [a, b] = [Math.min(at, lead.length - 2), Math.min(at + 1, lead.length - 1)];
    const way = Math.atan2(lead[b][0] - lead[a][0], lead[b][1] - lead[a][1]) - car.yaw;
    if (Math.abs(Math.atan2(Math.sin(way), Math.cos(way))) > LEAD_HEADING) return -1;
    if (!needsRunUp) return left[at];
    // Rolling already it takes less of it, by the energy it has
    const share = Math.min(1, (car.vx * car.vx + car.vz * car.vz) / (JUMP_SPEED * JUMP_SPEED));
    return left[at] >= length * 0.85 * (1 - share) ? left[at] : -1;
}

export class GoalKeeper {
    private readonly entries: Entry[];
    private readonly byActivity = new Map<string, Entry[]>();
    private readonly roads: RoadCost;
    private entry: Entry | null = null;
    private onLead = false;
    private clock = 0;
    private nearest = Infinity;
    private nearestAt = 0;
    private behind = 0;
    // When an activity was last started or left, by its ID
    private readonly lately = new Map<string, number>();
    private readonly kinds: ActivityKind[] = [];
    // When a kind last went without a star
    private readonly hard = new Map<ActivityKind, number>();

    constructor(private readonly map: MapData) {
        this.entries = compileEntries(map);
        for (const entry of this.entries) {
            const { id } = entry.activity;
            this.byActivity.set(id, [...this.byActivity.get(id) ?? [], entry]);
        }
        this.roads = new RoadCost(map.net);
    }

    /** The activity the line points to. */
    get goal(): ActivityDef | null {
        return this.entry?.activity ?? null;
    }

    /** The car is somewhere else now: nothing holds the old goal. */
    clear(): void {
        this.entry = null;
    }

    /** An activity began: its turn is over for a while. */
    started(id: string): void {
        this.lately.set(id, this.clock);
        if (this.goal?.id === id) this.entry = null;
    }

    /** An activity has a result. */
    finished({ id, kind }: ActivityDef, stars: number): void {
        this.started(id);
        if (stars > 0) this.hard.delete(kind);
        else this.hard.set(kind, this.clock);
    }

    /** `dt` seconds on; `starsOf`: the stars the player has there; `tracked`: picked in the codex; `free`: a new goal would be seen. */
    step(dt: number, car: GoalCar, starsOf: (activity: ActivityDef) => number, tracked: string | null, free = true): Target | null {
        this.clock += dt;
        const own = tracked !== null && this.byActivity.has(tracked);
        if (own) {
            if (this.goal?.id !== tracked) this.take(this.closest(this.byActivity.get(tracked)!, car), false);
        } else if (this.entry && (starsOf(this.entry.activity) === 3 || this.isLeft(dt, car))) {
            this.lately.set(this.entry.activity.id, this.clock);
            this.entry = null;
        }
        if (!this.entry && free) this.take(this.choose(car, starsOf), true);
        if (!this.entry) return null;
        this.follow(car);
        return this.target(car, starsOf);
    }

    private take(entry: Entry | null, count: boolean): void {
        this.entry = entry;
        this.onLead = false;
        this.nearest = Infinity;
        this.nearestAt = this.clock;
        this.behind = 0;
        if (entry && count) this.kinds.push(entry.activity.kind);
        if (this.kinds.length > 2) this.kinds.shift();
    }

    // Which way in, and whether the car is on it
    private follow(car: GoalCar): void {
        const entry = this.entry!;
        for (const other of this.byActivity.get(entry.activity.id)!) {
            if (leftOnLead(other, car) < 0) continue;
            if (!this.onLead || other !== entry) this.nearest = Infinity;
            this.entry = other;
            this.onLead = true;
            return;
        }
        const start = entry.lead[entry.lead.length - 1];
        if (!this.onLead) {
            if (this.reached(entry, car)) {
                this.onLead = true;
                this.nearest = Infinity;
            }
            return;
        }
        // Off the run-up again and not just short of the start: back to its beginning
        const aside = Math.min(...entry.lead.map(([x, z]) => Math.hypot(x - car.x, z - car.z)));
        if (aside > LEAD_LOST && Math.hypot(start[0] - car.x, start[1] - car.z) > LEAD_LOST) {
            this.onLead = false;
            this.nearest = Infinity;
        }
    }

    private reached(entry: Entry, car: GoalCar): boolean {
        const [x, z] = entry.lead[0];
        return leftOnLead(entry, car) >= 0 || Math.hypot(x - car.x, z - car.z) < LEAD_REACHED;
    }

    private point(): readonly [number, number] {
        const { lead } = this.entry!;
        return this.onLead ? lead[lead.length - 1] : lead[0];
    }

    private isLeft(dt: number, car: GoalCar): boolean {
        const [x, z] = this.point();
        const distance = Math.hypot(x - car.x, z - car.z);
        if (distance < this.nearest) {
            this.nearest = distance;
            this.nearestAt = this.clock;
        }
        const moving = Math.hypot(car.vx, car.vz) > TURNING_SPEED;
        if (!moving) this.nearestAt += dt;
        if (Math.abs(turnTo(car, x, z)) < BEHIND) this.behind = 0;
        else if (moving) this.behind += dt;
        return (this.behind > LEFT_S && distance - this.nearest > LEFT_M) || this.clock - this.nearestAt > STALE_S;
    }

    private target(car: GoalCar, starsOf: (activity: ActivityDef) => number): Target {
        const { activity, length } = this.entry!;
        const [x, z] = this.point();
        const distance = Math.hypot(x - car.x, z - car.z) + (this.onLead ? 0 : length);
        return { activity, stars: starsOf(activity), distance, turn: turnTo(car, x, z), x, z, onLead: this.onLead };
    }

    private closest(entries: readonly Entry[], car: GoalCar): Entry {
        this.roads.from(car.x, car.z, car.yaw);
        return entries.reduce((best, entry) => this.way(entry, car) < this.way(best, car) ? entry : best);
    }

    private choose(car: GoalCar, starsOf: (activity: ActivityDef) => number): Entry | null {
        this.roads.from(car.x, car.z, car.yaw);
        const near = NEAR + NEAR_S * Math.hypot(car.vx, car.vz);
        const [last, before] = [this.kinds[this.kinds.length - 1], this.kinds[this.kinds.length - 2]];
        let best: Entry | null = null, bestScore = Infinity;
        for (const entry of this.entries) {
            const { activity } = entry;
            const stars = starsOf(activity);
            if (stars === 3) continue;
            const way = this.way(entry, car);
            const [x, z] = entry.lead[this.reached(entry, car) ? entry.lead.length - 1 : 0];
            const score = way + STARS_COST[stars]
                + (activity.kind === 'timeRun' ? activity.stars[0] * RUN_COST : 0)
                + (this.clock - (this.hard.get(activity.kind) ?? -Infinity) < HARD_S ? HARD_COST : 0)
                + (way < near ? NEAR_COST : 0)
                + (Math.abs(turnTo(car, x, z)) > BEHIND ? BEHIND_COST : 0)
                + (activity.kind !== last ? 0 : last === before ? THIRD_COST : AGAIN_COST)
                + (this.clock - (this.lately.get(activity.id) ?? -Infinity) < LATELY_S ? LATELY_COST : 0);
            if (score < bestScore) {
                bestScore = score;
                best = entry;
            }
        }
        return best;
    }

    // Metres to drive to the start through this entry; `roads.from` was called for the car
    private way(entry: Entry, car: GoalCar): number {
        const left = leftOnLead(entry, car);
        if (left >= 0) return left;
        const { lead, road, yawIn, length } = entry;
        const [x, z] = lead[0];
        const straight = Math.hypot(x - car.x, z - car.z);
        const bearing = Math.atan2(x - car.x, z - car.z);
        const open = straight * OPEN_GROUND + turnCost(bearing - car.yaw) + turnCost(yawIn - bearing);
        // Beside the road one drives straight there, on it only from close by
        let way = road?.way && straight > LEAD_REACHED ? Infinity : straight < OPEN_REACH ? open : Infinity;
        if (road) {
            for (const side of [1, -1] as const) {
                if (road.way === -side) continue;
                way = Math.min(way, this.roads.to(road.edge, road.s, side) + road.distance * OPEN_GROUND
                    + (road.way ? 0 : turnCost(yawIn - this.arrival(entry, side))));
            }
        }
        // Far from any road there is still a direction to go
        return (way < Infinity ? way : open) + length;
    }

    // The heading a car has on the road by the far end of the run-up
    private arrival({ road }: Entry, side: 1 | -1): number {
        const p = pointAt(this.map.net.edges[road!.edge].samples, road!.s);
        return Math.atan2(p.tx * side, p.tz * side);
    }
}
