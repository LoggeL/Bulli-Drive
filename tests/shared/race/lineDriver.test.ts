import { describe, expect, it } from 'vitest';
import { SURFACE } from '../../../src/shared/map/types.js';
import { mulberry32 } from '../../../src/shared/math/rng.js';
import { raceInputFilter } from '../../../src/shared/race/inputFilter.js';
import { launchResult } from '../../../src/shared/race/launch.js';
import { BOT_SKILLS, EVADE_OFFSET, LineDriver, PASS_GAP, TRACTION_MIN_SPEED, TRACTION_SLIP } from '../../../src/shared/race/lineDriver.js';
import { advanceProgress, createCourse, createRaceProgress, type Course } from '../../../src/shared/race/progress.js';
import { BACKOFF_TICKS, BACKOFFS_BEFORE_RESET, RESET_TICKS, STUCK_TICKS } from '../../../src/shared/race/pursuit.js';
import { createRaceWorld } from '../../../src/shared/race/raceWorld.js';
import { buildRacingLine, profileTime } from '../../../src/shared/race/racingLine.js';
import { trackDef } from '../../../src/shared/race/tracks/index.js';
import { createProjection, pointAt, projectGlobal } from '../../../src/shared/race/geometry.js';
import type { BotLevel, TrackDef } from '../../../src/shared/race/types.js';
import { BTN_BOOST, BTN_HANDBRAKE, BTN_RESET } from '../../../src/shared/sim/constants.js';
import { createSimCar, spawnVehicle } from '../../../src/shared/sim/vehicle.js';
import { stepWorld } from '../../../src/shared/sim/world.js';
import { FLAT_TERRAIN } from '../../../src/shared/sim/scenarios.js';
import { createSimWorld, type SimWorld } from '../../../src/shared/world/colliders.js';
import { mapFor } from '../../../src/server/maps.js';

// The race bots' driver (docs/phase-2-design.md, 14 and 20.1) in Node on
// the race worlds of both tracks on Bulli Bay, a Bulli from grid slot 0.
// Bounds from the plan of the middle of the road (racingLine.ts, profileTime,
// for the four-wheel car, docs/sim-v3-design.md, 5.8): a flying lap of the
// Downtown Loop 51.7 s, the Ridge Climb 91.4 s. A medium bot drives 0.92 of
// the planned speed, so up to 1/0.92 of that, and starts from a standstill;
// order of the levels instead of exact times.

const map = mapFor();
const DOWNTOWN_LOOP = trackDef(map, 'downtown-loop');
const HILL_SPRINT = trackDef(map, 'hill-sprint');

// The point of the track's racing line at station s, and its heading
function linePose(track: TrackDef, s: number): { x: number; z: number; yaw: number; tx: number; tz: number } {
    const p = pointAt(buildRacingLine(track), s, createProjection());
    return { x: p.x, z: p.z, yaw: Math.atan2(p.tx, p.tz), tx: p.tx, tz: p.tz };
}
const worlds = new Map<TrackDef, SimWorld>();
function worldFor(track: TrackDef): SimWorld {
    let world = worlds.get(track);
    if (!world) worlds.set(track, world = createRaceWorld(map, track));
    return world;
}

const START = 60;

interface Run {
    finishTicks: number | null;
    firstLap: number | null;
    resets: number;
    maxLineDistance: number;
    boosted: boolean;
    topSpeed: number;
    offsetMin: number;
    offsetMax: number;
}

// One bot alone from grid slot 0 until the finish (or the first lap);
// meter: the boost meter at the start (alone, nothing fills it)
function race(track: TrackDef, level: BotLevel, seed: number, laps = 1, meter = 0): Run {
    const world = worldFor(track);
    // Built here, not cached: the mutation run attributes it to the test
    const course: Course = createCourse(track, buildRacingLine(track));
    const car = createSimCar('bot', 'bulli');
    const slot = track.grid[0];
    spawnVehicle(car.state, world, slot.x, slot.z, slot.yaw);
    car.state.boostMeter = meter;
    const driver = new LineDriver(course, car.params, level, mulberry32(seed));
    driver.startRace(START);
    const p = createRaceProgress();
    let resets = 0, boosted = false, topSpeed = 0, offsetMin = Infinity, offsetMax = -Infinity;
    for (let t = 1; t < START + 60 * 150 && p.status === 'racing' && p.lapTimes.length < laps; t++) {
        driver.drive(car.state, car.params, t, START, [], car.input);
        boosted ||= (car.input.buttons & BTN_BOOST) !== 0;
        topSpeed = Math.max(topSpeed, Math.hypot(car.state.vx, car.state.vz));
        offsetMin = Math.min(offsetMin, driver.laneOffset);
        offsetMax = Math.max(offsetMax, driver.laneOffset);
        raceInputFilter(t < START ? 'countdown' : 'racing', t, START, car.input);
        const x0 = car.state.x, z0 = car.state.z;
        stepWorld([car], world);
        if (car.events.reset) resets++;
        if (t >= START) advanceProgress(p, course, t, START, x0, z0, car.state.x, car.state.z, car.state.vx, car.state.vz, car.events.reset);
    }
    return {
        finishTicks: p.finishTicks, firstLap: p.lapTimes[0] ?? null, resets, maxLineDistance: driver.maxLineDistance, boosted,
        topSpeed, offsetMin, offsetMax
    };
}

describe('LineDriver speed plan', () => {
    it('plans with the terrain of its course: a crest before a bend below lift-off (docs/phase-1a-design.md, 27)', () => {
        // 600 m north, a left bend of R 60 (from z = 540), then east; a crest
        // of vertical radius 40 m at z = 504 on the first leg, its end more
        // than 18 m before the bend. The bot's
        // profile there is √(0.8 · GRAVITY · R) = √(0.8 · 9.81 · 40) = 17.7 m/s,
        // the braking for the bend (22.6 m/s) alone allows 33 m/s
        const track: TrackDef = {
            id: 'hill-sprint', name: '', kind: 'sprint', laps: 1, mapVersion: 1, trackVersion: 1,
            centerline: [{ x: 0, z: 0 }, { x: 0, z: 600 }, { x: 600, z: 600 }], lineOptions: { radius: 60, apexShift: 0 },
            gates: [], grid: [], hints: [], minimap: { minX: 0, maxX: 1, minZ: 0, maxZ: 1 }, ramps: []
        };
        const line = buildRacingLine(track);
        // (y = -d²/80 within 20 m of it, the grades ±0.5 beyond; the second
        // leg runs level along z = 600)
        const crest = (_x: number, z: number) => {
            const d = z - 504;
            return Math.abs(d) <= 20 ? -d * d / 80 : -(Math.abs(d) - 10) * 0.5;
        };
        const at = line.points.findIndex(q => q.s === 504);
        const params = createSimCar('bot', 'bulli').params;
        const planned = new LineDriver(createCourse(track, line, () => 0, crest), params, 'medium', mulberry32(1)).profile[at];
        const blind = new LineDriver(createCourse(track, line, () => 0), params, 'medium', mulberry32(1)).profile[at];
        expect(planned).toBeCloseTo(Math.sqrt(0.8 * 9.81 * 40), 6);
        expect(blind).toBeGreaterThan(33);
    });
});

describe('LineDriver', () => {
    it('drives a Downtown Loop lap in a medium Bulli without a reset, in 52-62 s, never 8 m off the line', () => {
        const run = race(DOWNTOWN_LOOP, 'medium', 1);
        expect(run.firstLap).not.toBeNull();
        expect(run.firstLap! / 60).toBeGreaterThan(52);
        expect(run.firstLap! / 60).toBeLessThan(62);
        expect(run.resets).toBe(0);
        expect(run.maxLineDistance).toBeLessThan(8);
    });

    it('cruises a long straight at its level\'s share of the top speed', () => {
        // 2 km straight on flat ground, no boost (the meter stays empty)
        const straight: TrackDef = {
            ...HILL_SPRINT, centerline: [{ x: 0, z: -50 }, { x: 0, z: 2000 }],
            gates: [{ x: 0, z: 0, yaw: 0, width: 16, visual: 'start' }, { x: 0, z: 1990, yaw: 0, width: 16, visual: 'finish' }],
            grid: [{ x: 0, z: -10, yaw: 0 }]
        };
        worlds.set(straight, createSimWorld({ ...FLAT_TERRAIN, size: 8000 }, [], []));
        const vtop = createSimCar('p', 'bulli').params.topSpeed;
        for (const level of ['easy', 'hard'] as const) {
            const run = race(straight, level, 1);
            const cruise = BOT_SKILLS[level].speedScale * vtop;
            // Close to it after 2 km. The pedal is 0.35 + error/5: near the top
            // speed air and rolling take 0.8 of the engine's push (at 46 m/s
            // 1.44 of 1.77 m/s²), so it settles (0.8 - 0.35)·5 = 2.3 below,
            // and the last metres per second come slowly. The mood of the
            // day (skill.mood) may raise the target
            expect(run.topSpeed, level).toBeGreaterThan(cruise - 3.5);
            expect(run.topSpeed, level).toBeLessThan(cruise * (1 + BOT_SKILLS[level].mood));
        }
    });

    it('drifts across its lane by the level\'s noise, within its amplitude', () => {
        const run = race(DOWNTOWN_LOOP, 'easy', 2);
        const amplitude = BOT_SKILLS.easy.noise;
        expect(run.offsetMin).toBeGreaterThanOrEqual(-amplitude);
        expect(run.offsetMax).toBeLessThanOrEqual(amplitude);
        // About a dozen knots in a lap: far more than half the band is used
        expect(run.offsetMax - run.offsetMin).toBeGreaterThan(amplitude);
    });

    it('drives the Ridge Climb in a medium Bulli without a reset, in 90-105 s, never 8 m off the line', () => {
        const run = race(HILL_SPRINT, 'medium', 1);
        expect(run.finishTicks).not.toBeNull();
        expect(run.finishTicks! / 60).toBeGreaterThan(90);
        expect(run.finishTicks! / 60).toBeLessThan(105);
        expect(run.resets).toBe(0);
        expect(run.maxLineDistance).toBeLessThan(8);
    });

    it('is faster hard than medium and medium than easy (mean of three seeds), and boosts only from medium on', () => {
        const mean = (level: BotLevel) => {
            // Seeds 1, 2 and 4: with seed 3 the easy bot's lane noise takes it
            // off the tarmac in the last bend before the finish ramp, and it
            // misses the finish gate; in a race the room's missed-gate reset
            // (docs/phase-2-design.md, 10.3) brings it back, which this
            // driver-only run does not model
            const runs = [1, 2, 4].map(seed => race(HILL_SPRINT, level, seed, 1, 1));
            for (const run of runs) expect(run.finishTicks, level).not.toBeNull();
            return { time: runs.reduce((sum, r) => sum + r.finishTicks!, 0) / 3, boosted: runs.some(r => r.boosted) };
        };
        const easy = mean('easy'), medium = mean('medium'), hard = mean('hard');
        expect(hard.time).toBeLessThan(medium.time);
        expect(medium.time).toBeLessThan(easy.time);
        expect([easy.boosted, medium.boosted, hard.boosted]).toEqual([false, true, true]);
    });

    it('times the start by level: perfect launches in the share of the level', () => {
        const course = createCourse(HILL_SPRINT, buildRacingLine(HILL_SPRINT));
        const params = createSimCar('p', 'bulli').params;
        const share = (level: BotLevel) => {
            const driver = new LineDriver(course, params, level, mulberry32(99));
            const counts = { perfect: 0, early: 0, normal: 0 };
            for (let k = 0; k < 400; k++) {
                const { pressTick } = driver.startRace(1000);
                counts[launchResult(t => (t >= pressTick ? 255 : 0), 1000)]++;
            }
            return { perfect: counts.perfect / 400, early: counts.early / 400, normal: counts.normal / 400 };
        };
        for (const level of ['easy', 'medium', 'hard'] as const) {
            const got = share(level);
            // 400 draws: within 4 standard errors of the level's chance
            const p = BOT_SKILLS[level].launchPerfect;
            expect(Math.abs(got.perfect - p), level).toBeLessThan(4 * Math.sqrt(p * (1 - p) / 400));
            // The misses split between too early and a normal start
            expect(Math.abs(got.early - got.normal), level).toBeLessThan(0.15);
        }
    });

    it('holds the throttle through green after pressing it in the countdown', () => {
        const course = createCourse(HILL_SPRINT, buildRacingLine(HILL_SPRINT));
        const car = createSimCar('bot', 'bulli');
        spawnVehicle(car.state, worldFor(HILL_SPRINT), HILL_SPRINT.grid[0].x, HILL_SPRINT.grid[0].z, HILL_SPRINT.grid[0].yaw);
        // An easy bot (12 ticks of reaction delay) that presses before green
        let seed = 1;
        while (new LineDriver(course, car.params, 'easy', mulberry32(seed)).startRace(START).pressTick > START - 5) seed++;
        const bot = new LineDriver(course, car.params, 'easy', mulberry32(seed));
        const { pressTick } = bot.startRace(START);
        for (let t = START - 60; t <= START + 5; t++) {
            const throttle = bot.drive(car.state, car.params, t, START, [], car.input).throttle;
            expect(throttle, `tick ${t - START}`).toBe(t >= pressTick ? 255 : 0);
        }
    });

    it('drives round a car standing on its line without touching it', () => {
        const track = HILL_SPRINT;
        const world = worldFor(track);
        const course = createCourse(track, buildRacingLine(track));
        const car = createSimCar('a-bot', 'bulli');
        const blocker = createSimCar('b-blocker', 'bulli');
        // On Main Street, the straight after the start: the car at the line's
        // station 20, the blocker 90 m further on, right on the line
        const from = linePose(track, 20), at = linePose(track, 110);
        spawnVehicle(car.state, world, from.x, from.z, from.yaw);
        spawnVehicle(blocker.state, world, at.x, at.z, at.yaw);
        car.state.ghostTicks = blocker.state.ghostTicks = 0;
        const driver = new LineDriver(course, car.params, 'hard', mulberry32(4));
        driver.startRace(0);
        let impact = 0, passed = false;
        const projection = createProjection();
        for (let t = 1; t < 60 * 12 && !passed; t++) {
            driver.drive(car.state, car.params, t, 0, [blocker.state], car.input);
            // No pedal at all: a brake held at a standstill would reverse
            stepWorld([car, blocker], world);
            impact = Math.max(impact, car.events.carImpact);
            projectGlobal(course.line, car.state.x, car.state.z, projection);
            passed = projection.s > 125;
        }
        expect(passed).toBe(true);
        expect(impact).toBe(0);
    });

    describe('in traffic on a straight (the car held at 25 m/s, 100 m along)', () => {
        const straight: TrackDef = {
            ...HILL_SPRINT, centerline: [{ x: 0, z: -50 }, { x: 0, z: 2000 }],
            gates: [{ x: 0, z: 0, yaw: 0, width: 16, visual: 'start' }, { x: 0, z: 1990, yaw: 0, width: 16, visual: 'finish' }],
            grid: [{ x: 0, z: -10, yaw: 0 }], hints: []
        };
        // Facing +z: the left axis is +x, so the lateral offset is plain x
        function offsetAfter(level: BotLevel, other: { x: number; z: number; vz: number }, speed = 25, ticks = 120): LineDriver {
            const course = createCourse(straight, buildRacingLine(straight));
            const car = createSimCar('bot', 'bulli');
            car.state.z = 100;
            car.state.vz = speed;
            const driver = new LineDriver(course, car.params, level, mulberry32(3));
            driver.startRace(0);
            for (let t = 1; t <= ticks; t++) driver.drive(car.state, car.params, t, 0, [{ x: other.x, z: other.z, vx: 0, vz: other.vz }], car.input);
            return driver;
        }

        it('turns a car facing against the line at full lock towards its target (pure pursuit would drive on)', () => {
            // At z = 100, 1 m right of the line (x = +1 is left when facing
            // +z), facing -z at 5 m/s: the target lies behind, to the car's
            // left (its left axis is -x). The pursuit arc alone asks for
            // sin α ≈ 0.03, next to nothing.
            const steerAfter = (yaw: number) => {
                const course = createCourse(straight, buildRacingLine(straight));
                const car = createSimCar('bot', 'bulli');
                car.state.x = 1;
                car.state.z = 100;
                car.state.yaw = yaw;
                car.state.vx = 5 * Math.sin(yaw);
                car.state.vz = 5 * Math.cos(yaw);
                const driver = new LineDriver(course, car.params, 'hard', mulberry32(3));
                driver.startRace(0);
                for (let t = 1; t <= 20; t++) driver.drive(car.state, car.params, t, 0, [], car.input);
                return car.input.steer;
            };
            expect(steerAfter(Math.PI)).toBe(127);
            expect(steerAfter(-Math.PI + 0.2)).toBe(127);
            // Facing along the line: the ordinary pursuit, well short of the lock
            expect(Math.abs(steerAfter(0))).toBeLessThan(60);
        });

        it('pulls out to the nearer side of a slower car ahead, PASS_GAP from its lane, and aims there', () => {
            const right = offsetAfter('hard', { x: 1, z: 112, vz: 10 });
            expect(right.laneOffset).toBeCloseTo(1 - PASS_GAP, 1);
            expect(right.target.x).toBeCloseTo(1 - PASS_GAP, 1);
            expect(offsetAfter('hard', { x: -1, z: 112, vz: 10 }).laneOffset).toBeCloseTo(PASS_GAP - 1, 1);
            // A standing car far ahead: 2.5 s of the speed it means to drive,
            // 2.5 · 0.98 · 50 = 122 m
            expect(offsetAfter('hard', { x: 1, z: 215, vz: 0 }).laneOffset).toBeCloseTo(1 - PASS_GAP, 1);
            // A car behind, beside or far ahead is no obstacle: the offset stays in the noise
            for (const other of [{ x: 0, z: 95, vz: 0 }, { x: 4, z: 110, vz: 0 }, { x: 0, z: 230, vz: 0 }, { x: 0, z: 160, vz: 20 }]) {
                expect(Math.abs(offsetAfter('hard', other).laneOffset), JSON.stringify(other)).toBeLessThanOrEqual(BOT_SKILLS.hard.noise);
            }
        });

        it('takes the slipstream lane of a car 20 m ahead from medium on, not as easy, not of a slow car', () => {
            expect(offsetAfter('medium', { x: 2, z: 120, vz: 25 }).laneOffset).toBeCloseTo(2, 9);
            expect(offsetAfter('hard', { x: -2, z: 120, vz: 25 }).laneOffset).toBeCloseTo(-2, 9);
            // Beyond 25 m, or as easy: only the noise
            expect(Math.abs(offsetAfter('medium', { x: 2, z: 130, vz: 25 }).laneOffset)).toBeLessThanOrEqual(BOT_SKILLS.medium.noise);
            expect(Math.abs(offsetAfter('easy', { x: 2.4, z: 120, vz: 25 }).laneOffset - 2.4)).toBeGreaterThan(0.5);
            // Lanes farther out than the evasion offset are clamped to it
            expect(offsetAfter('medium', { x: 5, z: 120, vz: 25 }).laneOffset).toBe(EVADE_OFFSET);
            // Below 15 m/s there is no slipstream to take
            expect(offsetAfter('medium', { x: 2.8, z: 120, vz: 15 }, 15).laneOffset).toBeCloseTo(2.8, 9);
            expect(Math.abs(offsetAfter('medium', { x: 2.8, z: 120, vz: 14.9 }, 15).laneOffset)).toBeLessThanOrEqual(BOT_SKILLS.medium.noise);
        });
    });

    it('swings into tight paved bends with a tap on the handbrake, from medium on, never on sand', () => {
        // 60 m straight, a left bend of `radius`, 60 m straight on flat ground
        function presses(level: BotLevel, radius: number, surface: number): number[] {
            const track: TrackDef = {
                ...HILL_SPRINT, centerline: [{ x: 0, z: 0 }, { x: 0, z: 90 }, { x: 90, z: 90 }], lineOptions: { radius, apexShift: 0 },
                gates: [{ x: 0, z: 2, yaw: 0, width: 16, visual: 'start' }, { x: 88, z: 90, yaw: Math.PI / 2, width: 16, visual: 'finish' }],
                grid: [{ x: 0, z: 0, yaw: 0 }], hints: []
            };
            const world = { ...createSimWorld({ ...FLAT_TERRAIN, size: 2000 }, [], []), surfaceAt: () => surface };
            const car = createSimCar('bot', 'bulli');
            spawnVehicle(car.state, world, 0, 10, 0);
            car.state.vz = 12;
            const driver = new LineDriver(createCourse(track, buildRacingLine(track), world.surfaceAt), car.params, level, mulberry32(1));
            driver.startRace(0);
            const ticks: number[] = [];
            for (let t = 1; t <= 600 && car.state.x < 60; t++) {
                driver.drive(car.state, car.params, t, 0, [], car.input);
                if (car.input.buttons & BTN_HANDBRAKE) ticks.push(t);
                stepWorld([car], world);
            }
            return ticks;
        }
        for (const level of ['medium', 'hard'] as const) {
            const ticks = presses(level, 11, SURFACE.asphalt);
            // One tap, a sixth of a second at most
            expect(ticks.length, level).toBeGreaterThan(3);
            expect(ticks[ticks.length - 1] - ticks[0], level).toBeLessThanOrEqual(10);
        }
        expect(presses('easy', 11, SURFACE.asphalt)).toEqual([]);
        expect(presses('hard', 11, SURFACE.sand)).toEqual([]);
        expect(presses('hard', 25, SURFACE.asphalt)).toEqual([]);
    });

    it('matches its pace to the cars it races: a quarter of the difference between the classes is left', () => {
        const course = createCourse(HILL_SPRINT, buildRacingLine(HILL_SPRINT));
        // No form of its own: the draw in the middle
        const driver = (id: 'sport' | 'bulli', rivals: readonly ('sport' | 'bulli')[]) => {
            const params = createSimCar('p', id).params;
            const bot = new LineDriver(course, params, 'medium', () => 0.5, rivals);
            return { pace: bot.pace, time: profileTime(bot.path, params, bot.profile, bot.pace) };
        };
        const bulli = driver('bulli', []), sport = driver('sport', []);
        expect([bulli.pace, sport.pace]).toEqual([0.92, 0.92]);
        // In its own class nothing changes
        expect(driver('bulli', ['bulli']).pace).toBeCloseTo(0.92, 2);
        const held = driver('sport', ['bulli']);
        expect(held.pace).toBeLessThan(0.92);
        expect((bulli.time - held.time) / (bulli.time - sport.time)).toBeCloseTo(0.25, 1);
        // Against a mixed field: half of the way towards the slower one
        expect(driver('sport', ['bulli', 'sport']).time).toBeCloseTo((held.time + sport.time) / 2, 0);
        // A slower car may drive closer to its limit, never beyond the plan
        const pushed = driver('bulli', ['sport']);
        expect(pushed.pace).toBeGreaterThan(0.92);
        expect(pushed.pace).toBeLessThanOrEqual(1);
    });

    describe('behind a slower car (docs/sim-v3-design.md, 5.8)', () => {
        // Flat ground, a straight of 2 km with `room` metres on either side
        function straightCourse(room: number): Course {
            const track: TrackDef = {
                ...HILL_SPRINT, centerline: [{ x: 0, z: -50 }, { x: 0, z: 2000 }],
                gates: [{ x: 0, z: 0, yaw: 0, width: 16, visual: 'start' }, { x: 0, z: 1990, yaw: 0, width: 16, visual: 'finish' }],
                grid: [{ x: 0, z: -10, yaw: 0 }], hints: []
            };
            const course = createCourse(track, buildRacingLine(track));
            const n = course.line.points.length;
            const side = () => new Float64Array(n).fill(room);
            course.lane = { left: side(), right: side(), best: new Float64Array(n) };
            return course;
        }
        // The bot at 35 m/s, `gap` m behind a car that keeps 12 m/s in the
        // middle of the road. Smallest distance of the centres, hardest
        // contact, and when the bot was past it
        function approach(level: BotLevel, room: number, gap: number, seconds: number) {
            const world = createSimWorld({ ...FLAT_TERRAIN, size: 8000 }, [], []);
            const bot = createSimCar('bot', 'bulli'), slow = createSimCar('slow', 'bulli');
            spawnVehicle(bot.state, world, 0, 0, 0);
            spawnVehicle(slow.state, world, 0, gap, 0);
            bot.state.ghostTicks = slow.state.ghostTicks = 0;
            bot.state.vz = 35;
            const driver = new LineDriver(straightCourse(room), bot.params, level, mulberry32(5));
            driver.startRace(0);
            let nearest = Infinity, impact = 0, passed = -1, speed = 0;
            for (let t = 1; t <= seconds * 60; t++) {
                slow.state.x = 0;
                slow.state.vx = 0;
                slow.state.vz = 12;
                slow.state.yaw = slow.state.yawRate = 0;
                driver.drive(bot.state, bot.params, t, 0, [slow.state], bot.input);
                stepWorld([bot, slow], world);
                impact = Math.max(impact, bot.events.carImpact);
                nearest = Math.min(nearest, Math.hypot(bot.state.x - slow.state.x, bot.state.z - slow.state.z));
                if (passed < 0 && bot.state.z > slow.state.z + 6) passed = t / 60;
                speed = bot.state.vz;
            }
            return { nearest, impact, passed, speed, bot };
        }

        it.each(['easy', 'medium', 'hard'] as const)('%s: brakes behind it on a road without room to pass and never touches it', level => {
            // From 35 to 12 m/s at 0.45 of the brakes (5 m/s²): 23²/(2·5) = 53 m
            const { impact, passed, speed } = approach(level, 1, 90, 15);
            expect(impact).toBe(0);
            expect(passed).toBe(-1);
            expect(speed).toBeGreaterThan(9);
            expect(speed).toBeLessThan(15);
        });

        it.each(['easy', 'medium', 'hard'] as const)('%s: passes it without touching where the road is wide enough', level => {
            // 90 m at 23 m/s closing speed: past it after about 5 s
            const { impact, passed, nearest } = approach(level, 5, 90, 10);
            expect(impact).toBe(0);
            expect(passed).toBeGreaterThan(3);
            expect(passed).toBeLessThan(8);
            // Beside it with the gap it plans, less the lag of the steering
            expect(nearest).toBeGreaterThan(PASS_GAP - 0.5);
        });
    });

    it('drops to the plan of the road\'s middle once it has run wide in a bend (docs/sim-v3-design.md, 5.8)', () => {
        // A long left arc of R 60 on flat ground, 6 m of room; the line is
        // the middle, so both plans are the same: 22.6 m/s, hard 0.98 of it = 22.1, and
        // 0.93 of that for a car beside its line = 20.6
        const track: TrackDef = {
            ...HILL_SPRINT, centerline: [{ x: 0, z: 0 }, { x: 0, z: 200 }, { x: 200, z: 200 }], lineOptions: { radius: 60, apexShift: 0 },
            gates: [{ x: 0, z: 5, yaw: 0, width: 16, visual: 'start' }, { x: 190, z: 200, yaw: Math.PI / 2, width: 16, visual: 'finish' }],
            grid: [{ x: 0, z: 0, yaw: 0 }], hints: []
        };
        // Pedals at 21.3 m/s in the middle of the arc, `out` m outside the
        // line; another car far behind, so the driver is in traffic
        function pedals(out: number): { throttle: number; brake: number } {
            const course = createCourse(track, buildRacingLine(track));
            const n = course.line.points.length;
            course.lane = { left: new Float64Array(n).fill(6), right: new Float64Array(n).fill(6), best: new Float64Array(n) };
            const p = pointAt(course.line, 140 + 47, createProjection());
            const car = createSimCar('bot', 'bulli');
            // The arc turns left (+x), so its outside is the right: (-tz, tx)
            car.state.x = p.x - out * p.tz;
            car.state.z = p.z + out * p.tx;
            car.state.yaw = Math.atan2(p.tx, p.tz);
            car.state.vx = 21.3 * p.tx;
            car.state.vz = 21.3 * p.tz;
            const driver = new LineDriver(course, car.params, 'hard', mulberry32(3));
            driver.startRace(0);
            for (let t = 1; t <= 10; t++) driver.drive(car.state, car.params, t, 0, [{ x: 0, z: 1, vx: 0, vz: 0 }], car.input);
            return car.input;
        }
        // Below its plan of 22.1: more throttle than the 60 of coasting
        expect(pedals(0).throttle).toBeGreaterThan(90);
        expect(pedals(1.5).throttle).toBeGreaterThan(90);
        // Above 20.6: off it
        expect(pedals(2.5).throttle).toBeLessThanOrEqual(60);
    });

    it('holds reset on request (a missed gate) and after 2 s far off the line', () => {
        const course = createCourse(HILL_SPRINT, buildRacingLine(HILL_SPRINT));
        const car = createSimCar('bot', 'bulli');
        const on = linePose(HILL_SPRINT, 60);
        spawnVehicle(car.state, worldFor(HILL_SPRINT), on.x, on.z, on.yaw);
        const driver = new LineDriver(course, car.params, 'medium', mulberry32(1));
        driver.startRace(0);
        driver.requestReset();
        const held: number[] = [];
        for (let t = 1; t <= 40; t++) {
            // Asked again while holding: no new, longer hold
            if (t === 10) driver.requestReset();
            held.push(driver.drive(car.state, car.params, t, 0, [], car.input).buttons & BTN_RESET);
        }
        // Held 34 ticks (longer than the sim's 30), requested twice counts once
        expect(held.filter(Boolean)).toHaveLength(34);
        expect(held.slice(0, 34).every(Boolean)).toBe(true);
        expect(driver.stuck.resets).toBe(1);

        // 40 m beside the line, standing: after 120 ticks the reset button
        const lost = new LineDriver(course, car.params, 'medium', mulberry32(1));
        lost.startRace(0);
        // 40 m along the line's left normal (tz, -tx)
        car.state.x = on.x + 40 * on.tz;
        car.state.z = on.z - 40 * on.tx;
        const buttons: number[] = [];
        for (let t = 1; t <= 125; t++) buttons.push(lost.drive(car.state, car.params, t, 0, [], car.input).buttons & BTN_RESET);
        // The 120th tick off the line holds it already (backing off meanwhile)
        expect(buttons.slice(0, 119).some(Boolean)).toBe(false);
        expect(buttons.slice(119).every(Boolean)).toBe(true);
    });

    it('lifts off the throttle while the car slides (traction control), not while it grips', () => {
        const course = createCourse(HILL_SPRINT, buildRacingLine(HILL_SPRINT));
        const on = linePose(HILL_SPRINT, 60);
        // The pedal after the reaction delay, the car held at speed v with
        // its velocity turned by `slip` (rad) off the nose
        function throttle(slip: number, v: number): number {
            const car = createSimCar('bot', 'bulli');
            spawnVehicle(car.state, worldFor(HILL_SPRINT), on.x, on.z, on.yaw);
            const driver = new LineDriver(course, car.params, 'medium', mulberry32(1));
            driver.startRace(0);
            let last = 0;
            for (let t = 1; t <= BOT_SKILLS.medium.delayTicks + 2; t++) {
                car.state.vx = v * Math.sin(on.yaw + slip);
                car.state.vz = v * Math.cos(on.yaw + slip);
                last = driver.drive(car.state, car.params, t, 0, [], car.input).throttle;
            }
            return last;
        }
        // 12 m/s on the straight after the start: the bot wants more
        expect(throttle(0, 12)).toBeGreaterThan(100);
        expect(throttle(TRACTION_SLIP - 0.02, 12)).toBeGreaterThan(100);
        expect(throttle(TRACTION_SLIP + 0.02, 12)).toBe(0);
        expect(throttle(-(TRACTION_SLIP + 0.02), 12)).toBe(0);
        // Pulling away (slower than TRACTION_MIN_SPEED) a slide is no matter
        expect(throttle(0.5, TRACTION_MIN_SPEED - 1)).toBeGreaterThan(100);
    });

    it('backs off twice and then holds reset when the car does not move (against a wall)', () => {
        const course = createCourse(HILL_SPRINT, buildRacingLine(HILL_SPRINT));
        const car = createSimCar('bot', 'bulli');
        const on = linePose(HILL_SPRINT, 60);
        spawnVehicle(car.state, worldFor(HILL_SPRINT), on.x, on.z, on.yaw);
        const driver = new LineDriver(course, car.params, 'medium', mulberry32(1));
        driver.startRace(0);
        // The car never moves, whatever the input: a wall in front of it
        const outs = [];
        const ticks = STUCK_TICKS + BACKOFFS_BEFORE_RESET * (BACKOFF_TICKS + STUCK_TICKS) + RESET_TICKS;
        for (let t = 1; t <= ticks; t++) outs.push({ ...driver.drive(car.state, car.params, t, 0, [], car.input) });
        expect(outs[20].throttle).toBeGreaterThan(100);
        // STUCK_TICKS racing without speed, from the first tick on (a race
        // bot always means to move, whatever its pedal after the reaction
        // delay of the level): the back-off, full brake and full lock
        const backoff = outs.findIndex(o => o.brake === 255 && o.throttle === 0);
        expect(backoff).toBe(STUCK_TICKS);
        expect(Math.abs(outs[backoff].steer)).toBe(127);
        // Twice, each followed by STUCK_TICKS stuck again; then the reset
        const reset = outs.findIndex(o => (o.buttons & BTN_RESET) !== 0);
        expect(reset).toBe(backoff + BACKOFFS_BEFORE_RESET * (BACKOFF_TICKS + STUCK_TICKS));
        expect(outs.slice(reset).every(o => (o.buttons & BTN_RESET) !== 0)).toBe(true);
        expect(outs.slice(reset)).toHaveLength(RESET_TICKS);
        expect(driver.stuck.backoffCount).toBe(BACKOFFS_BEFORE_RESET);
        expect(driver.stuck.resets).toBe(1);
    });
});
