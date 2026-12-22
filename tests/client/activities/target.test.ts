import { describe, expect, it } from 'vitest';
import { GoalKeeper, type GoalCar, type Target } from '../../../src/client/activities/target.js';
import { mapFor } from '../../../src/server/maps.js';
import type { ActivityDef } from '../../../src/shared/activities/schema.js';
import type { MapData } from '../../../src/shared/map/mapData.js';
import { MAP_IDS } from '../../../src/shared/map/registry.js';
import { buildRoadNetwork } from '../../../src/shared/map/roadNetwork.js';
import { pointAt } from '../../../src/shared/map/spline.js';
import { edge, network, node } from '../../shared/map/fixtures.js';

// Where the line under the radar points to (src/client/activities/target.ts):
// a goal by what lies ahead, and then the same one until it is done or left.

// One road, straight north for 3 km, and one that crosses it at the origin
const net = buildRoadNetwork(network(
    [node('s', 0, -1000), node('o', 0, 0, 'junction'), node('n', 0, 2000), node('w', -600, 0), node('e', 600, 0)],
    [edge('south', 's', 'o'), edge('north', 'o', 'n'), edge('west', 'w', 'o'), edge('east', 'o', 'e')]
));
const trap = (id: string, z: number, x = 0, yaw = 0): ActivityDef => ({ id, kind: 'speedTrap', name: id, x, z, yaw, width: 10, stars: [1, 2, 3] });
const zone = (id: string, z: number): ActivityDef => ({ id, kind: 'speedZone', name: id, path: [[0, z], [0, z + 200]], width: 10, stars: [1, 2, 3] });

const DT = 0.4;

class Drive {
    readonly car: GoalCar = { x: 0, z: 100, yaw: 0, vx: 0, vz: 0 };
    readonly keeper: GoalKeeper;
    stars: Record<string, number> = {};
    tracked: string | null = null;

    constructor(...activities: ActivityDef[]) {
        this.keeper = new GoalKeeper({ net, activities: { activities, signs: [], collectibles: [] } } as unknown as MapData);
    }

    look(): Target | null {
        return this.keeper.step(DT, this.car, activity => this.stars[activity.id] ?? 0, this.tracked);
    }

    /** Straight on at this speed; the goals on the way, each once. */
    go(seconds: number, speed: number, yaw = this.car.yaw): string[] {
        const { car } = this, seen: string[] = [];
        car.yaw = yaw;
        car.vx = Math.sin(yaw) * speed;
        car.vz = Math.cos(yaw) * speed;
        for (let t = 0; t < seconds; t += DT) {
            car.x += car.vx * DT;
            car.z += car.vz * DT;
            const id = this.look()?.activity.id ?? '-';
            if (id !== seen[seen.length - 1]) seen.push(id);
        }
        return seen;
    }

    get id(): string | null {
        return this.look()?.activity.id ?? null;
    }
}

describe('the goal chosen', () => {
    it('is the next one ahead by road, with a star left', () => {
        expect(new Drive(trap('behind', 50), trap('far', 900), trap('ahead', 500)).id).toBe('ahead');
        const drive = new Drive(trap('far', 900), trap('won', 500));
        drive.stars = { won: 3 };
        expect(drive.id).toBe('far');
        // Straight across the field is nearer, but no way for a car
        expect(new Drive(trap('field', 0, -300, Math.PI / 2), trap('ahead', 600)).id).toBe('ahead');
    });

    it('is not so close at speed that nobody can read it any more', () => {
        const drive = new Drive(trap('near', 260), trap('far', 600));
        expect(drive.id).toBe('near');
        const fast = new Drive(trap('near', 260), trap('far', 600));
        fast.car.vz = 40;
        expect(fast.id).toBe('far');
    });

    it('is another kind of thing from time to time, never the same one three times', () => {
        const drive = new Drive(trap('t1', 300), trap('t2', 600), trap('t3', 900), trap('t4', 1200), zone('z', 1500));
        const kinds: string[] = [];
        for (let i = 0; i < 4; i++) {
            const { activity } = drive.look()!;
            kinds.push(activity.kind);
            drive.car.z += 300;
            drive.keeper.started(activity.id);
        }
        expect(kinds.join()).not.toContain('speedTrap,speedTrap,speedTrap');
        expect(kinds).toContain('speedZone');
    });

    it('is rather something else after a go without a star, and no tour of minutes', () => {
        const next = (stars: number) => {
            const drive = new Drive(trap('t1', 250), trap('t2', 600), zone('z', 700));
            drive.car.z = 300;
            drive.keeper.finished(trap('t1', 250), stars);
            return drive.id;
        };
        expect(next(1)).toBe('t2');
        expect(next(0)).toBe('z');
        const run = (id: string, z: number, seconds: number): ActivityDef => ({
            id, kind: 'timeRun', name: id, stars: [seconds, seconds - 10, seconds - 20], gates: [z, z + 300].map(at => ({ x: 0, z: at, yaw: 0, width: 12 }))
        });
        expect(new Drive(run('tour', 500, 300), run('sprint', 800, 60)).id).toBe('sprint');
    });

    it('is the tracked one, wherever it is and whatever it has', () => {
        const drive = new Drive(trap('near', 300), trap('tracked', -900));
        drive.stars = { tracked: 3 };
        drive.tracked = 'tracked';
        // Away from it, too
        expect(drive.go(30, 20)).toEqual(['tracked']);
        drive.tracked = null;
        expect(drive.id).toBe('near');
    });

    it('is never behind a new player, at any start of any map', () => {
        for (const mapId of MAP_IDS) {
            const map = mapFor(mapId);
            for (const { group, x, z, yaw } of map.spawns.freeRoam) {
                const first = new GoalKeeper(map).step(DT, { x, z, yaw, vx: 0, vz: 0 }, () => 0, null);
                expect(first, `${mapId} ${group} (${x}, ${z})`).not.toBeNull();
                expect(Math.abs(first!.turn) * 180 / Math.PI, `${mapId} ${group} (${x}, ${z}): ${first!.activity.name}`).toBeLessThanOrEqual(100);
            }
        }
    });
});

describe('the goal kept', () => {
    it('stays while others come nearer and while the car turns round', () => {
        const drive = new Drive(trap('goal', 900), trap('won', 500));
        drive.stars = { won: 3 };
        expect(drive.id).toBe('goal');
        // Now this one is nearer
        drive.stars = {};
        expect(drive.go(12, 20)).toEqual(['goal']);
        expect(drive.go(6, 3, Math.PI)).toEqual(['goal']);
        expect(drive.go(1, 3, 0)).toEqual(['goal']);
    });

    it('goes when the car drives away from it, and does not come straight back', () => {
        const drive = new Drive(trap('north', 900), trap('further', 1500), trap('south', -600));
        expect(drive.go(4, 20)).toEqual(['north']);
        // Gone within a few seconds: it never points backwards for long
        expect(drive.go(3.6, 20, Math.PI)).toEqual(['north', 'south']);
        expect(drive.go(6, 20, 0)).toEqual(['south', 'further']);
    });

    it('goes when the car comes no nearer for long, but waits for one that stands', () => {
        const drive = new Drive(trap('goal', 900), trap('other', 1500));
        expect(drive.id).toBe('goal');
        expect(drive.go(120, 0)).toEqual(['goal']);
        // Round and round in sight of it
        const seen = new Set<string>();
        for (let i = 0; i < 60; i++) for (const id of drive.go(1, 8, i % 6 * Math.PI / 3)) seen.add(id);
        expect([...seen]).toEqual(['goal', 'other']);
    });

    it('goes when it has begun, and with its third star', () => {
        const drive = new Drive(trap('first', 500), trap('second', 900));
        expect(drive.id).toBe('first');
        drive.keeper.started('first');
        expect(drive.id).toBe('second');
        drive.stars = { second: 3 };
        expect(drive.id).toBe('first');
    });

    it('changes seldom on a free drive about Bulli Bay, and not back to the one just left', () => {
        const map = mapFor('bulli-bay');
        let seed = 7;
        const random = () => (seed = seed * 16807 % 2147483647) / 2147483647;
        let changes = 0, back = 0, backwards = 0, longest = 0, seconds = 0;
        for (let drive = 0; drive < 40; drive++) {
            const keeper = new GoalKeeper(map);
            let edge = map.net.edges[Math.floor(random() * map.net.edges.length)], along = random() > 0.5, s = along ? 0 : edge.length;
            let goal: string | null = null, before: string | null = null;
            // Wherever the road leads, at 60 km/h
            for (let t = 0; t < 90; t += DT) {
                s += (along ? 1 : -1) * 16.7 * DT;
                if (s < 0 || s > edge.length) {
                    const { ends } = map.net.nodes[along ? edge.to : edge.from], on = ends.filter(end => end.edge !== edge.index);
                    const next = on.length ? on[Math.floor(random() * on.length)] : ends[0];
                    edge = map.net.edges[next.edge];
                    along = next.atStart;
                    s = along ? 0 : edge.length;
                }
                const p = pointAt(edge.samples, s), way = along ? 1 : -1;
                const target = keeper.step(DT, { x: p.x, z: p.z, yaw: Math.atan2(p.tx * way, p.tz * way), vx: p.tx * way * 16.7, vz: p.tz * way * 16.7 }, () => 0, null)!;
                seconds += DT;
                backwards = Math.abs(target.turn) > Math.PI * 100 / 180 ? backwards + DT : 0;
                longest = Math.max(longest, backwards);
                if (target.activity.id === goal) continue;
                if (goal) changes++;
                if (target.activity.id === before) back++;
                before = goal;
                goal = target.activity.id;
            }
        }
        expect(changes / (seconds / 60)).toBeLessThan(6);
        expect(back / changes).toBeLessThan(0.03);
        expect(longest).toBeLessThan(10);
    });
});

describe('a goal behind a card', () => {
    it('is chosen when it can be read, one that is there stays', () => {
        const drive = new Drive(trap('near', 300), trap('far', 900));
        const step = (free: boolean) => drive.keeper.step(DT, drive.car, () => 0, null, free)?.activity.id ?? null;
        expect(step(false)).toBeNull();
        drive.car.z = 320;
        expect(step(true)).toBe('far');
        expect(step(false)).toBe('far');
    });
});

describe('the way to the goal', () => {
    it('leads to the run-up first and to the start from there, counting down all the way', () => {
        const drive = new Drive(trap('goal', 900));
        const from = drive.look()!;
        expect(from.onLead).toBe(false);
        expect(from.z).toBeLessThan(850);
        expect(from.distance).toBeCloseTo(800, -1);
        let last = Infinity;
        for (let i = 0; i < 76; i++) {
            drive.go(DT, 25);
            const { distance } = drive.look()!;
            expect(distance).toBeLessThan(last);
            last = distance;
        }
        expect(drive.look()).toMatchObject({ onLead: true, x: 0, z: 900 });
    });

    it('takes the side of a zone the car comes from, but the start of a one-way one', () => {
        const from = (activity: ActivityDef) => {
            const drive = new Drive(activity);
            Object.assign(drive.car, { z: 1500, yaw: Math.PI });
            return drive.look()!.z;
        };
        expect(from(zone('z', 600))).toBeGreaterThan(800);
        expect(from({ ...zone('z', 600), oneWay: true } as ActivityDef)).toBeLessThan(600);
    });

    it('leads a car that stands before a ramp back to the run-up, but not one with the speed', () => {
        const map = mapFor('stunt-forge');
        const jump = map.activities.activities.find(({ kind }) => kind === 'stuntJump') as Extract<ActivityDef, { kind: 'stuntJump' }>;
        const at = (speed: number) => new GoalKeeper(map).step(DT, {
            x: jump.x - Math.sin(jump.yaw) * 25, z: jump.z - Math.cos(jump.yaw) * 25, yaw: jump.yaw, vx: Math.sin(jump.yaw) * speed, vz: Math.cos(jump.yaw) * speed
        }, () => 0, jump.id)!;
        expect(at(0).onLead).toBe(false);
        expect(Math.abs(at(0).turn)).toBeGreaterThan(3);
        expect(at(26)).toMatchObject({ onLead: true });
        expect(Math.abs(at(26).turn)).toBeLessThan(0.1);
    });
});
