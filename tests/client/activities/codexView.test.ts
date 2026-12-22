// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DiscoveryDef } from '../../../src/shared/map/discoverySchema.js';
import { DiscoveryTracker } from '../../../src/client/ui/discoveryTracker.js';
import { UNLOCKS, xpForLevel } from '../../../src/shared/activities/progress.js';
import { JUMP, SET, TRAP } from './fixtures.js';

// The Activities page of the codex (src/client/activities/codexView.ts with
// src/client/ui/codex.ts), on the real index.html.

const INDEX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../index.html');
const BODY = /<body>([\s\S]*)<\/body>/.exec(readFileSync(INDEX, 'utf8'))![1].replace(/<script[\s\S]*?<\/script>/g, '');

const DISCOVERY: DiscoveryDef = {
    id: 'arch', title: 'Arch', subtitle: 'Old', alloy: 'forge', x: 0, z: 0, hint: 'Look up.', codexEntry: 'An arch.', toast: 'Found!',
    rewardEffect: 'sparks', trigger: { kind: 'proximity', radius: 15 }
};

const $ = (selector: string) => document.querySelector<HTMLElement>(selector)!;
const names = () => [...document.querySelectorAll('.activity-row-name')].map(node => node.textContent);

let codex: typeof import('../../../src/client/ui/codex.js');
let session: typeof import('../../../src/client/activities/session.js');
let store: (typeof import('../../../src/client/activities/store.js'))['activityStore'];

async function open(discoveries: readonly DiscoveryDef[], xp = 0): Promise<void> {
    vi.resetModules();
    document.body.innerHTML = BODY;
    window.localStorage.clear();
    if (xp) window.localStorage.setItem('bulli-activities-v1', JSON.stringify({ version: 1, xp, maps: {} }));
    const { state } = await import('../../../src/client/state.js');
    state.inMenu = false;
    state.isModalOpen = false;
    state.ws = null;
    store = (await import('../../../src/client/activities/store.js')).activityStore;
    session = await import('../../../src/client/activities/session.js');
    codex = await import('../../../src/client/ui/codex.js');
    Object.assign(session.activitySession, { mapId: 'bulli-bay', data: SET, on: true, records: new Map(), tracked: null });
    const tracker = new DiscoveryTracker(null);
    tracker.setMap('bulli-bay', discoveries);
    codex.initCodex(tracker);
    codex.openCodex();
}

beforeEach(() => { vi.useFakeTimers(); });

afterEach(() => {
    codex.disposeCodex();
    vi.useRealTimers();
});

describe('the Activities page', () => {
    it('comes first in Free Roam and switches to the discoveries and back', async () => {
        await open([DISCOVERY]);
        expect($('#codex-tabs').hidden).toBe(false);
        expect(names()).toEqual(['Quay', 'Dune', 'Loop']);
        $('.codex-tab[data-tab="discoveries"]').click();
        expect(names()).toEqual([]);
        expect($('#codex-list').textContent).toContain('Look up.');
        $('.codex-tab[data-tab="activities"]').click();
        expect(names()).toHaveLength(3);
    });

    it('is the only page on a map without discoveries', async () => {
        await open([]);
        expect($('#codex-tabs').hidden).toBe(true);
        expect(names()).toHaveLength(3);
    });

    it('shows best, stars, the next threshold and the record of the room, a name as text', async () => {
        await open([]);
        store.enter('bulli-bay', { activity: TRAP, value: 125, stars: 2, clean: true });
        session.activitySession.records.set('trap', { activity: 'trap', value: 162, stars: 3, name: '<i>Kalle</i>' });
        session.activitySessionChanged();
        const row = document.querySelector('.activity-row')!;
        expect(row.querySelectorAll('.won')).toHaveLength(2);
        expect(row.querySelector('.activity-row-goals')!.textContent).toBe('Speed trap · 90 / 120 / 150 km/h');
        expect(row.querySelector('.activity-row-goals b')!.textContent).toBe('150');
        expect(row.querySelector('.activity-row-best strong')!.textContent).toBe('125 km/h');
        expect(row.querySelector('.activity-row-room')!.textContent).toBe('Room: 162 km/h <i>Kalle</i>');
        expect($('#codex-map-subtitle').textContent).toBe('Bulli Bay · 2/9 stars · 0/2 boards · 0/1 caps');
    });

    it('filters by kind and tracks one activity at a time', async () => {
        await open([]);
        $('.codex-filter[data-kind="stuntJump"]').click();
        expect(names()).toEqual(['Dune']);
        $('.activity-row .codex-pin-btn').click();
        expect(session.activitySession.tracked).toBe(JUMP.id);
        expect($('.activity-row .codex-pin-btn').getAttribute('aria-pressed')).toBe('true');
        $('.activity-row .codex-pin-btn').click();
        expect(session.activitySession.tracked).toBeNull();
    });

    it('opens rewards with the level: a paint to pick, the board on or off the roof', async () => {
        const board = UNLOCKS.find(unlock => unlock.kind === 'surfboard')!;
        await open([], xpForLevel(board.level));
        const rewards = [...document.querySelectorAll<HTMLButtonElement>('.driver-reward')];
        expect(rewards.map(button => button.disabled)).toEqual(UNLOCKS.map(unlock => unlock.level > board.level));
        const pick = vi.fn();
        Object.assign(session.paintPicker, { pick });
        $('.driver-reward[data-reward="velvet"]').click();
        expect(pick).toHaveBeenCalledWith('velvet');
        expect($('.driver-reward[data-reward="surfboard"]').getAttribute('aria-pressed')).toBe('true');
        $('.driver-reward[data-reward="surfboard"]').click();
        expect(store.surfboard).toBe(false);
        expect($('.driver-reward[data-reward="surfboard"]').getAttribute('aria-pressed')).toBe('false');
    });
});
