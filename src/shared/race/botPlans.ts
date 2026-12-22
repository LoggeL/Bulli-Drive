// What the race bots plan with on a course: the driving line of a level, the
// speed profile of a car on it and the pace that matches a car to its rivals.
// Each is worked out once per course and shared by every bot on it: a grid of
// seven planned afresh in the tick of the countdown held up every room of the
// server by up to 14 ms. The results are never written to.

import { VEHICLE_CLASSES } from '../sim/vehicleClasses.js';
import type { LimitParams } from '../sim/limits.js';
import type { CarClassId } from '../sim/types.js';
import { drivingPath } from './drivingLine.js';
import type { Polyline } from './geometry.js';
import type { Course } from './progress.js';
import { profileTime, speedProfile } from './racingLine.js';

// The cars of a field differ by up to a tenth in their race time. A bot in a
// quicker car than the players' holds back and one in a slower car drives
// closer to its limit, so this share of the difference is gone; the rest
// stays, a sports car is still the one to beat. Set once at the start from
// the plan of the whole track: nothing during a race depends on where the
// players are.
const CLASS_LEVELLING = 0.75;
// Groups of rivals kept per course; the players' cars make over a thousand
const MATCHES_KEPT = 500;

interface Plans {
    paths: Map<number, Polyline>;
    // By the share of the road the line uses and the car
    profiles: Map<string, Float64Array>;
    matches: Map<string, number>;
}

const plans = new WeakMap<Course, Plans>();

function plansOf(course: Course): Plans {
    let p = plans.get(course);
    if (!p) plans.set(course, p = { paths: new Map(), profiles: new Map(), matches: new Map() });
    return p;
}

/** The line of a level that uses this share of the road. */
export function plannedPath(course: Course, use: number): Polyline {
    const { paths } = plansOf(course);
    let path = paths.get(use);
    if (!path) paths.set(use, path = drivingPath(course, use));
    return path;
}

// Every number of the car counts: a tuned one plans for itself
const carKey = (params: LimitParams): string => JSON.stringify(params);

function profileOf(course: Course, use: number, params: LimitParams, car: string): Float64Array {
    const { profiles } = plansOf(course), key = `${use} ${car}`;
    let profile = profiles.get(key);
    if (!profile) profiles.set(key, profile = speedProfile(plannedPath(course, use), params, course.surfaces, course.heights));
    return profile;
}

/** The speeds of a car on that line. */
export function plannedProfile(course: Course, use: number, params: LimitParams): Float64Array {
    return profileOf(course, use, params, carKey(params));
}

/**
 * Factor on the pace that takes CLASS_LEVELLING of the difference between
 * the car's race time and the rivals' (at the same level) away.
 */
export function matchedPace(course: Course, use: number, pace: number, params: LimitParams, rivals: readonly CarClassId[]): number {
    const { matches } = plansOf(course), car = carKey(params);
    const group = [...rivals].sort();
    const key = `${use} ${pace} ${group.join()} ${car}`;
    const known = matches.get(key);
    if (known !== undefined) return known;
    const { surfaces, heights } = course, path = plannedPath(course, use);
    const time = (p: LimitParams, profile: Float64Array, scale: number) => profileTime(path, p, profile, scale, surfaces, heights);
    const profile = profileOf(course, use, params, car);
    const own = time(params, profile, pace);
    let target = 0;
    group.forEach((id, i) => {
        // Cars of one class stand next to each other
        const same = group.indexOf(id);
        if (same < i) return;
        const rival = VEHICLE_CLASSES[id];
        target += time(rival, plannedProfile(course, use, rival), pace) * (group.lastIndexOf(id) - i + 1) / group.length;
    });
    target = own + CLASS_LEVELLING * (target - own);
    // Slower for a higher target: halve the interval
    let low = 0.6, high = 1.5;
    for (let i = 0; i < 10; i++) {
        const mid = (low + high) / 2;
        if (time(params, profile, pace * mid) > target) low = mid;
        else high = mid;
    }
    const match = (low + high) / 2;
    if (matches.size >= MATCHES_KEPT) matches.clear();
    matches.set(key, match);
    return match;
}
