import { describe, expect, it } from 'vitest';
import { CORNER_GRIP_MARGIN, speedProfile, type ProfilePoint } from '../../../src/shared/map/drivability.js';
import { heightAt } from '../../../src/shared/map/heightfield.js';
import { routeToTrack, type MapTrackDef } from '../../../src/shared/map/routeToTrack.js';
import type { ResolvedRoute } from '../../../src/shared/map/trackRoute.js';
import { VEHICLE_CLASSES } from '../../../src/shared/sim/vehicleClasses.js';
import type { CarClassId } from '../../../src/shared/sim/types.js';
import { createMapData } from '../../../src/shared/map/mapData.js';
import { driveTrack } from '../../../tools/map/driveTrack.js';
import { loadMapBundle } from '../../../tools/map/mapBundle.js';
import { validateMap } from '../../../tools/map/validateMap.js';

// The race bots with the current sim in the race worlds of Bulli Bay
// (tools/map/driveTrack.ts: the baked ground with its surfaces, every
// collider of the map, the track's ramps and hints): every track, the
// bonus ones too, can be finished, every ramp throws the car into the air,
// and the estimate of drivability.ts matches the sim (review finding 15).
// One bot race takes 10-30 ms.

const bundle = loadMapBundle('bulli-bay');
const map = createMapData(bundle, bundle.hf);
const validation = validateMap(bundle);
const tracks: [string, ResolvedRoute, MapTrackDef][] = validation.routes.map(route =>
    [route.track.id, route, routeToTrack(bundle.net, route, bundle.map.mapVersion)]);

// Profile points of a whole race (circuit: all laps) as the validator builds them
function racePoints(route: ResolvedRoute): ProfilePoint[] {
    const laps = route.closed ? route.track.laps : 1;
    const points: ProfilePoint[] = [];
    for (let lap = 0; lap < laps; lap++) {
        for (const p of route.points) points.push({ s: lap * route.length + p.s, curvature: p.curvature, surface: p.surface, y: heightAt(bundle.hf, p.x, p.z) });
    }
    if (route.closed) {
        const p = route.points[0];
        return [...points, { s: laps * route.length, curvature: p.curvature, surface: p.surface, y: heightAt(bundle.hf, p.x, p.z) }];
    }
    const from = points.findIndex(p => p.s >= route.startS), to = points.findIndex(p => p.s >= route.finishS);
    return points.slice(from, to + 1);
}

const trackOf = (id: string) => tracks.find(([trackId]) => trackId === id)![2];

describe('missed gates', () => {
    it('put the bot back before the gate, as the race room does, and the race goes on', () => {
        // The bots of today miss no gate by themselves (0 in the 630 solo races of scripts/race-sim.ts), so
        // 10 m before the third gate of the Dune Rally the car is pushed
        // 12 m to the side, past the post. The race room holds reset at once
        // and puts it back before the gate: one reset, and the time grows by
        // the way back and the standing start, not by a stuck bot's minutes
        const track = trackOf('dune-rally');
        const gate = track.gates[2];
        const away = (s: { x: number; z: number }) => (gate.x - s.x) * Math.sin(gate.yaw) + (gate.z - s.z) * Math.cos(gate.yaw);
        let pushed = false;
        const result = driveTrack(map, track, 'beetle', 'easy', 1, 900, (s, passed) => {
            if (pushed || passed !== 2 || away(s) > 10) return;
            pushed = true;
            s.x += 12 * Math.cos(gate.yaw);
            s.z -= 12 * Math.sin(gate.yaw);
        });
        const clean = driveTrack(map, track, 'beetle', 'easy', 1);
        expect(clean.missedGates).toBe(0);
        expect(pushed).toBe(true);
        expect(result.missedGates).toBe(1);
        expect(result.resets).toBe(1);
        expect(result.time).not.toBeNull();
        expect(result.time!).toBeGreaterThan(clean.time! + 2);
        expect(result.time!).toBeLessThan(clean.time! + 15);
    });

    it('stay out of the Dune Rally for the easy bots: their plan knows the grip of its dirt bends', () => {
        // Regression lock of review finding (bulli easy, seeds 1-4, beetle
        // easy seed 5): the easy bots came into a 180 m bend at 39 m/s on
        // the dirt road after gate 6, weaved with their reaction delay and
        // missed gate 7. They planned with 70 % of the grip there until the
        // profile followed the surfaces of the current sim: with all of it
        // 960 easy races on eight tracks miss none (docs/sim-v3-design.md, 5.8)
        const dune = trackOf('dune-rally');
        for (const [car, seed] of [['bulli', 1], ['bulli', 2], ['bulli', 3], ['bulli', 4], ['beetle', 5]] as [CarClassId, number][]) {
            const result = driveTrack(map, dune, car, 'easy', seed);
            expect(result.missedGates, `${car} ${seed}`).toBe(0);
            expect(result.resets, `${car} ${seed}`).toBe(0);
        }
    });
});

describe('flights', () => {
    it('count a flight over the finish line: the medium Sport jumps the Ridge Climb\'s last ramp across it', () => {
        // The last ramp stands 33 m before the finish; the Sport is still in
        // the air when it crosses the line and the race ends
        const result = driveTrack(map, trackOf('hill-sprint'), 'sport', 'medium', 1);
        const last = result.flights.filter(f => f.ramp === 2);
        expect(last).toHaveLength(1);
        expect(last[0].ticks).toBeGreaterThanOrEqual(18);
    });
});

describe.each(tracks)('%s', (_id, route, track) => {
    it('is driven to the finish by a medium bot without a reset, never 8 m off the racing line', () => {
        const result = driveTrack(map, track, 'bulli');
        expect(result.time).not.toBeNull();
        expect(result.resets).toBe(0);
        expect(result.missedGates).toBe(0);
        expect(result.maxLineDistance).toBeLessThan(8);
    });

    it('is finished by the easy bots of two more classes, at most one gate missed', () => {
        for (const car of ['beetle', 'jeep'] as CarClassId[]) {
            const result = driveTrack(map, track, car, 'easy');
            expect(result.time, car).not.toBeNull();
            expect(result.missedGates, car).toBeLessThanOrEqual(1);
        }
    });

    it('throws the car into the air at every ramp, on every lap, for at least 0.3 s', () => {
        const result = driveTrack(map, track, 'bulli');
        const laps = route.closed ? route.track.laps : 1;
        track.ramps.forEach((_, i) => {
            const off = result.flights.filter(f => f.ramp === i);
            expect(off, `ramp ${i}`).toHaveLength(laps);
            for (const flight of off) expect(flight.ticks, `ramp ${i}`).toBeGreaterThanOrEqual(18);
        });
        // Crests of the terrain lift the car since the suspension
        // (docs/phase-1a-design.md, 26), the designed crests and bumps of 27
        // for 0.1-0.6 s. A flight over the same crest lasts as long as
        // gravity is weaker: the bound of 39 ticks at 15 m/s² is 39 · 15 / 9.81
        // = 60 now. The longest is the medium Bulli's 0.75 s over the bumps of
        // the Oak Canyon Trail (Grand Tour)
        for (const flight of result.flights.filter(f => f.ramp < 0)) {
            expect(flight.ticks, `terrain at ${flight.x.toFixed(0)}, ${flight.z.toFixed(0)}`).toBeLessThan(60);
        }
    });

    it('takes the time drivability.ts estimates, within 15 %, for the fastest and the slowest class', () => {
        // The estimate is a point mass at 75 % of the grip, with the grip and
        // rolling resistance per surface of the sim; the medium bot drives
        // 92 % of its own speed profile (85 % of the grip, phase 2) with a
        // standing start. The median of three seeds: a crest hop can throw
        // one race off (seed 1 of the Sport on the Ridge Climb landed from
        // the canyon ramp on the grade kink above, hopped again and slid in
        // the next bend: 1.17 of the estimate; since the kink is rounded,
        // docs/phase-1a-design.md 27, all three are 1.09).
        for (const car of ['sport', 'pickup'] as CarClassId[]) {
            const estimate = speedProfile(VEHICLE_CLASSES[car], racePoints(route), 0, CORNER_GRIP_MARGIN).time;
            const times = [1, 2, 3].map(seed => driveTrack(map, track, car, 'medium', seed).time!).sort((a, b) => a - b);
            const time = times[1];
            expect(time / estimate, car).toBeGreaterThan(0.85);
            expect(time / estimate, car).toBeLessThan(1.15);
        }
    });
});
