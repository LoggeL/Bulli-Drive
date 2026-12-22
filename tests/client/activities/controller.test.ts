// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createStepEvents, createVehicleState } from '../../../src/shared/sim/types.js';
import type { MapData } from '../../../src/shared/map/mapData.js';
import type { LocalVehicle } from '../../../src/client/vehicle/LocalVehicle.js';
import { createSimCar } from '../../../src/shared/sim/vehicle.js';
import { mapFor } from '../../../src/server/maps.js';
import { SET, TRAP } from './fixtures.js';

// The wiring of the activities (src/client/activities/activities.ts): the
// own car's ticks end in the store and on the card, in Free Roam only.
// Without a scene: the signs are looked at in the browser.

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
