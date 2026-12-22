// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createStepEvents, createVehicleState } from '../../../src/shared/sim/types.js';
import type { MapData } from '../../../src/shared/map/mapData.js';
import type { LocalVehicle } from '../../../src/client/vehicle/LocalVehicle.js';
import { createSimCar } from '../../../src/shared/sim/vehicle.js';
import { mapFor } from '../../../src/server/maps.js';
import type { ActivityDef, MapActivities } from '../../../src/shared/activities/schema.js';
import type { RadarLayer } from '../../../src/client/ui/minimap.js';
import { RUN, SET, TRAP } from './fixtures.js';

// The wiring of the activities (src/client/activities/activities.ts): the
// own car's ticks end in the store and on the card, in Free Roam only.
// The signs and the radar are stand-ins that note what they are told; how
// they look is checked in the browser.

const drawn = vi.hoisted(() => ({ run: null as { id: string; gate: number } | null, radar: null as unknown }));
vi.mock('../../../src/client/activities/markers.js', () => ({
    ActivityMarkers: class {
        group = { visible: false };
        sync({ run }: { run: typeof drawn.run }): void { drawn.run = run; }
        update(): void { /* drawn by three */ }
        dispose(): void { /* nothing held */ }
    }
}));
vi.mock('../../../src/client/ui/minimap.js', () => ({ setRadarLayer: (layer: unknown) => { drawn.radar = layer; } }));

let activities: typeof import('../../../src/client/activities/activities.js');
let store: (typeof import('../../../src/client/activities/store.js'))['activityStore'];
let session: (typeof import('../../../src/client/activities/session.js'))['activitySession'];
let state: (typeof import('../../../src/client/state.js'))['state'];
let hooks: (typeof import('../../../src/client/game/hooks.js'))['gameHooks'];

const car = { state: createVehicleState(), events: createStepEvents(), params: { topSpeed: 50 } };

// What the server was told about the surfboard
const told: [string, boolean][] = [];

/** Straight north from z = 60 to 140 at 40 m/s: over the trap at z = 100. */
function drivePast(): void {
    Object.assign(car.state, createVehicleState(), { z: 60, vz: 40, wallTicks: 255 });
    for (let i = 0; i < 120; i++) {
        car.state.z += 40 / 60;
        for (const hook of hooks.afterTick) hook({ car, net: null } as unknown as LocalVehicle);
    }
}

beforeEach(async () => {
    vi.resetModules();
    localStorage.clear();
    document.body.innerHTML = '<div id="activity-hud"></div><div id="activity-hint" hidden></div>';
    ({ state } = await import('../../../src/client/state.js'));
    state.inMenu = false;
    state.dead = false;
    ({ gameHooks: hooks } = await import('../../../src/client/game/hooks.js'));
    ({ activityStore: store } = await import('../../../src/client/activities/store.js'));
    ({ activitySession: session } = await import('../../../src/client/activities/session.js'));
    activities = await import('../../../src/client/activities/activities.js');
    told.length = 0;
    activities.initActivities({ current: () => 'sea', pick: () => { /* not here */ } }, (paint, surfboard) => told.push([paint, surfboard]));
    activities.mountActivities({ ...mapFor('bulli-bay'), activities: SET } as MapData);
});

describe('the own car past a speed trap', () => {
    it('gets its result in Free Roam', () => {
        activities.enterActivityRoom('freeroam');
        drivePast();
        expect(store.best('bulli-bay', TRAP)).toEqual({ value: 144, stars: 2 });
        expect(document.querySelector('.activity-card-title')!.textContent).toBe('Quay');
        expect(store.level).toBeGreaterThan(1);
    });

    it('gets none in the Party or a race, in the menu or while wrecked', () => {
        activities.enterActivityRoom('party');
        drivePast();
        activities.enterActivityRoom('race');
        drivePast();
        activities.enterActivityRoom('freeroam');
        state.inMenu = true;
        drivePast();
        state.inMenu = false;
        state.dead = true;
        drivePast();
        expect(store.xp).toBe(0);
    });

    it('forgets the records of the room before in the next one', () => {
        activities.enterActivityRoom('freeroam', [{ activity: 'trap', value: 150, stars: 3, name: 'Ada' }]);
        activities.onActivityRecord('other', { activity: 'trap', value: 160, stars: 3, name: 'Kalle' });
        expect(session.records.get('trap')).toMatchObject({ value: 160, name: 'Kalle' });
        expect(document.querySelector('.activity-card-title')!.textContent).toBe('Kalle: 160 km/h');
        activities.enterActivityRoom('freeroam');
        expect(session.records.size).toBe(0);
        expect(document.querySelector<HTMLElement>('.activity-card')!.hidden).toBe(true);
    });
});

describe('the cars around the own one', () => {
    /** Past an oncoming car with half a metre between them; what the combo shows then. */
    function meet(ghostTicks: number): string {
        const own = createSimCar('me', 'bulli'), other = createSimCar('car', 'beetle');
        Object.assign(own.state, { x: 40, vz: 20 });
        Object.assign(other.state, { x: 43, z: 30, vz: -20, yaw: Math.PI, ghostTicks });
        const prediction = { spawned: true, tick: 0, remotes: new Map([[3, { car: other, tick: 0 }]]) };
        for (let i = 0; i < 90; i++) {
            own.state.z += 20 / 60;
            other.state.z -= 20 / 60;
            prediction.tick++;
            prediction.remotes.get(3)!.tick++;
            for (const hook of hooks.afterTick) hook({ car: own, net: { prediction } } as unknown as LocalVehicle);
        }
        for (let i = 0; i < 200; i++) for (const hook of hooks.afterTick) hook({ car: own, net: null } as unknown as LocalVehicle);
        return document.querySelector('.activity-combo-value')!.textContent!;
    }

    it('give a near miss, but not one the own car would drive through', () => {
        activities.enterActivityRoom('freeroam');
        expect(meet(60)).toBe('');
        expect(meet(0)).toMatch(/\d/);
    });
});

describe('the surfboard', () => {
    const frame = () => { for (const hook of hooks.frame) hook(1 / 60); };

    it('goes on the car and to the server once it is unlocked, and again in every room', () => {
        const setSurfboard = vi.fn();
        state.bulli = { setSurfboard, vehicle: null } as unknown as typeof state.bulli;
        activities.enterActivityRoom('freeroam');
        frame();
        expect(told).toEqual([]);
        while (!store.surfboard) store.combo(1e6);
        frame();
        frame();
        expect(told).toEqual([['sea', true]]);
        expect(setSurfboard.mock.calls.at(-1)).toEqual([true]);
        activities.enterActivityRoom('party');
        expect(told).toHaveLength(2);
        store.setSurfboard(false);
        frame();
        activities.enterActivityRoom('freeroam');
        expect(told).toEqual([['sea', true], ['sea', true], ['sea', false]]);
        // Another car gets it from the start
        store.setSurfboard(true);
        const next = vi.fn();
        state.bulli = { setSurfboard: next, vehicle: null } as unknown as typeof state.bulli;
        frame();
        expect(next.mock.calls).toEqual([[true]]);
    });
});

describe('the line at the radar', () => {
    it('names the goal and what a star takes there, and goes on once it is done', () => {
        const text = (part: string) => document.querySelector(`.activity-hint-${part}`)!.textContent;
        const look = () => { for (const hook of hooks.frame) hook(0.5); };
        activities.enterActivityRoom('freeroam');
        state.bulli = { setSurfboard() { /* not here */ }, group: { position: car.state }, vehicle: { car } } as unknown as typeof state.bulli;
        session.tracked = 'trap';
        Object.assign(car.state, createVehicleState(), { z: 60, vz: 40, wallTicks: 255 });
        for (const hook of hooks.afterTick) hook({ car, net: null } as unknown as LocalVehicle);
        look();
        expect(text('name')).toMatch(/^Quay · \d+ m$/);
        expect(text('task')).toBe('Pass at 90 km/h for ★');
        session.tracked = null;
        look();
        expect(text('name')).toContain('Quay');
        vi.useFakeTimers();
        drivePast();
        vi.advanceTimersByTime(60_000);
        vi.useRealTimers();
        look();
        expect(text('name')).not.toContain('Quay');
    });
});

describe('a time run with the start of another one on its way', () => {
    const gate = (z: number) => ({ x: 0, z, yaw: 0, width: 12 });
    const run = (id: string, ...at: number[]): ActivityDef => ({ id, kind: 'timeRun', name: id, stars: [60, 45, 30], gates: at.map(gate) });
    const RUNS: MapActivities = { activities: [run('first', 100, 300, 500), run('second', 200, 900)], signs: [], collectibles: [] };

    /** Straight north at 40 m/s; returns what the display, the signs and the radar show then. */
    function northTo(z: number): { hud: string | null; signs: typeof drawn.run; radar: number | null } {
        while (car.state.z < z) {
            car.state.z += 40 / 60;
            for (const hook of hooks.afterTick) hook({ car, net: null } as unknown as LocalVehicle);
        }
        return shown();
    }

    function shown(): ReturnType<typeof northTo> {
        state.bulli = { setSurfboard() { /* not here */ }, group: { position: car.state }, vehicle: { car } } as unknown as typeof state.bulli;
        for (const hook of hooks.frame) hook(1 / 60);
        // The next gate is the only full circle of this size on the radar
        let radar: number | null = null;
        const ctx = new Proxy({}, { get: (_t, key) => key === 'arc' ? (_x: number, y: number, r: number) => { if (r === 3.4) radar = y; } : () => { /* no canvas */ }, set: () => true });
        (drawn.radar as RadarLayer)(ctx as unknown as CanvasRenderingContext2D, (x, z) => ({ x, y: z, offMap: false }) as ReturnType<Parameters<RadarLayer>[1]>, 0);
        const live = document.querySelector<HTMLElement>('.activity-live')!;
        return { hud: live.hidden ? null : live.querySelector('.activity-live-name')!.textContent, signs: drawn.run, radar };
    }

    const quiet = () => document.querySelector('.activity-live')!.classList.contains('quiet');
    const hint = () => document.querySelector<HTMLElement>('#activity-hint')!;
    const card = () => document.querySelector<HTMLElement>('.activity-card')!;
    const stop = () => {
        car.events.reset = true;
        for (const hook of hooks.afterTick) hook({ car, net: null } as unknown as LocalVehicle);
        car.events.reset = false;
    };

    beforeEach(() => {
        state.scene = { add() { /* no scene */ } } as unknown as typeof state.scene;
        activities.mountActivities({ ...mapFor('bulli-bay'), activities: RUNS } as MapData);
        activities.enterActivityRoom('freeroam');
        Object.assign(car.state, createVehicleState(), { z: 60, vz: 40, wallTicks: 255 });
    });

    it('stays the one on the display, the signs and the radar, to its last gate', () => {
        expect(northTo(90)).toEqual({ hud: null, signs: null, radar: null });
        expect(northTo(150)).toEqual({ hud: 'first', signs: { id: 'first', gate: 1 }, radar: 300 });
        expect(northTo(250)).toEqual({ hud: 'first', signs: { id: 'first', gate: 1 }, radar: 300 });
        expect(northTo(310)).toEqual({ hud: 'first', signs: { id: 'first', gate: 2 }, radar: 500 });
        expect(northTo(520)).toEqual({ hud: null, signs: null, radar: null });
        expect(document.querySelector('.activity-card-title')!.textContent).toBe('first');
    });

    it('keeps the display while a zone on the way comes and goes', () => {
        const zone: ActivityDef = { id: 'zone', kind: 'speedZone', name: 'zone', path: [[0, 120], [0, 400]], width: 10, stars: [50, 70, 90] };
        activities.mountActivities({ ...mapFor('bulli-bay'), activities: { ...RUNS, activities: [...RUNS.activities, zone] } } as MapData);
        activities.enterActivityRoom('freeroam');
        session.tracked = 'first';
        expect(northTo(150).hud).toBe('first');
        // Beside the road: out of the zone, not off the way of the run
        for (let i = 0; i < 6; i++) {
            car.state.x += 2;
            northTo(car.state.z + 1);
        }
        expect(shown().hud).toBe('first');
        expect(document.querySelector<HTMLElement>('.activity-card')!.hidden).toBe(true);
    });

    it('has the whole display from its start on as the goal, and says why it ended', () => {
        northTo(70);
        northTo(150);
        for (const hook of hooks.frame) hook(0.5);
        expect(quiet()).toBe(false);
        expect(hint().hidden).toBe(true);
        stop();
        expect(shown()).toEqual({ hud: null, signs: null, radar: null });
        expect(card().querySelector('.activity-card-eyebrow')!.textContent).toBe('Ended by the reset');
    });

    it('is no more than a line beside the goal when driven into by chance, and goes without a word', () => {
        session.tracked = 'second';
        expect(northTo(150)).toEqual({ hud: 'first', signs: { id: 'first', gate: 1 }, radar: null });
        expect(quiet()).toBe(true);
        for (const hook of hooks.frame) hook(0.5);
        expect(hint().hidden).toBe(false);
        expect(hint().textContent).toContain('second');
        stop();
        expect(shown().hud).toBeNull();
        expect(card().hidden).toBe(true);
    });

    it('is taken for meant from its second gate on, until it is over', () => {
        session.tracked = 'second';
        expect(northTo(310)).toEqual({ hud: 'first', signs: { id: 'first', gate: 2 }, radar: 500 });
        expect(quiet()).toBe(false);
        stop();
        expect(card().hidden).toBe(false);
        // By chance once more
        car.state.z = 60;
        northTo(150);
        expect(quiet()).toBe(true);
    });
});

describe('a zone the car passes on its way to another goal', () => {
    const zone: ActivityDef = { id: 'zone', kind: 'speedZone', name: 'zone', path: [[0, 100], [0, 300]], width: 10, stars: [50, 90, 200] };
    const live = () => document.querySelector<HTMLElement>('.activity-live')!;
    const card = () => document.querySelector<HTMLElement>('.activity-card')!;

    /** North at this speed (m/s) from z = 60; the live field in the zone and the card behind it. */
    function pass(speed: number, out = false): { quiet: boolean; card: string | null } {
        vi.useFakeTimers();
        Object.assign(car.state, createVehicleState(), { z: 60, vz: speed, wallTicks: 255 });
        let quiet = false;
        while (car.state.z < 320) {
            car.state.z += speed / 60;
            if (out && car.state.z > 200) car.state.x = 60;
            for (const hook of hooks.afterTick) hook({ car, net: null } as unknown as LocalVehicle);
            for (const hook of hooks.frame) hook(1 / 60);
            if (Math.abs(car.state.z - 180) < 1) quiet = live().classList.contains('quiet');
        }
        const shown = card().hidden ? null : card().querySelector('.activity-card-value')?.textContent ?? 'ended';
        vi.advanceTimersByTime(60_000);
        vi.useRealTimers();
        return { quiet, card: shown };
    }

    it('has the whole display until its first star, and is a line from then on', () => {
        activities.mountActivities({ ...mapFor('bulli-bay'), activities: { ...SET, activities: [RUN, zone] } } as MapData);
        activities.enterActivityRoom('freeroam');
        session.tracked = 'run';
        state.bulli = { setSurfboard() { /* not here */ }, group: { position: car.state }, vehicle: { car } } as unknown as typeof state.bulli;
        expect(pass(20, true)).toEqual({ quiet: false, card: 'ended' });
        expect(pass(20)).toEqual({ quiet: false, card: '72 km/h' });
        // Left without a word, but a better result is one
        expect(pass(20, true)).toEqual({ quiet: true, card: null });
        expect(pass(30)).toEqual({ quiet: true, card: '108 km/h' });
        session.tracked = 'zone';
        expect(pass(20, true)).toEqual({ quiet: false, card: 'ended' });
    });
});

describe('a record of the own car', () => {
    const eyebrow = () => document.querySelector('.activity-card-eyebrow')!.textContent;

    function recordAfter(prepare: () => void): string | null {
        activities.enterActivityRoom('freeroam');
        prepare();
        drivePast();
        activities.onActivityRecord('me', { activity: 'trap', value: 144, stars: 2, name: 'Kalle' });
        return eyebrow();
    }

    beforeEach(() => {
        state.myId = 'me';
        state.myName = 'Kalle';
        state.remotePlayers = {};
    });

    it('is none alone in the room, with traffic only or over an own one', () => {
        expect(recordAfter(() => { state.remotePlayers = { t1: { traffic: true } } as never; })).toBe('Speed trap');
        expect(recordAfter(() => activities.enterActivityRoom('freeroam', [{ activity: 'trap', value: 100, stars: 1, name: 'Kalle' }]))).toBe('Speed trap');
        // It counts in the codex all the same
        expect(session.records.get('trap')).toMatchObject({ value: 144 });
    });

    it('is one with somebody else there, or over the one of a driver who left', () => {
        expect(recordAfter(() => { state.remotePlayers = { ada: {} } as never; })).toBe('Room record');
        state.remotePlayers = {};
        expect(recordAfter(() => activities.enterActivityRoom('freeroam', [{ activity: 'trap', value: 100, stars: 1, name: 'Ada' }]))).toBe('Room record');
    });
});
