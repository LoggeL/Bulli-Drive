// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActivityHud } from '../../../src/client/activities/hud.js';
import { ActivityStore } from '../../../src/client/activities/store.js';
import type { ActivityDef } from '../../../src/shared/activities/schema.js';
import { JUMP, RUN, TRAP } from './fixtures.js';

// What stands on the screen while driving (src/client/activities/hud.ts):
// one card at a time, the attempt under way and the line at the radar.

let hud: ActivityHud;
let store: ActivityStore;

const $ = (selector: string) => document.querySelector<HTMLElement>(selector)!;
const card = () => ({
    shown: !$('.activity-card').hidden,
    eyebrow: $('.activity-card-eyebrow')?.textContent, title: $('.activity-card-title')?.textContent,
    note: $('.activity-card-note')?.textContent, value: $('.activity-card-value')?.textContent,
    stars: document.querySelectorAll('.activity-card .won').length, fresh: document.querySelectorAll('.activity-card .fresh').length
});

function drive(activity: ActivityDef, value: number, stars: 0 | 1 | 2 | 3, clean = true): void {
    hud.result(activity, value, stars, clean, store.enter('bulli-bay', { activity, value, stars, clean }));
}

beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '<div id="activity-hud"></div><div id="activity-hint" hidden></div>';
    store = new ActivityStore(null);
    hud = new ActivityHud();
});

afterEach(() => {
    hud.clear();
    vi.useRealTimers();
});

describe('the card of a result', () => {
    it('shows value, stars, the best before and what the next star asks for, then goes', () => {
        drive(TRAP, 95, 1);
        expect(card()).toEqual({ shown: true, eyebrow: 'Speed trap', title: 'Quay', note: 'First best · next star 120 km/h', value: '95 km/h', stars: 1, fresh: 1 });
        vi.advanceTimersByTime(10_000);
        expect(card().shown).toBe(false);
        drive(TRAP, 151, 3);
        expect(card()).toMatchObject({ note: 'New best, was 95 km/h', stars: 3, fresh: 2 });
        vi.advanceTimersByTime(10_000);
        drive(TRAP, 121, 2);
        expect(card()).toMatchObject({ note: 'Your best 151 km/h', stars: 2, fresh: 0 });
    });

    it('says why a crashed jump has no stars', () => {
        drive(JUMP, 35, 0, false);
        expect(card()).toMatchObject({ note: 'Rough landing, no stars · next star 10 m', value: '35.0 m', stars: 0 });
    });

    it('waits for the one before it, and of the same place only the newest does', () => {
        drive(TRAP, 95, 1);
        drive(JUMP, 12, 1);
        drive(JUMP, 21, 2);
        hud.levelUp(4, []);
        expect(card().title).toBe('Quay');
        vi.advanceTimersByTime(3_700);
        expect(card()).toMatchObject({ title: 'Dune', value: '21.0 m' });
        vi.advanceTimersByTime(2_000);
        expect(card()).toMatchObject({ eyebrow: 'Driver level 4', title: 'Well driven' });
    });

    it('turns into the room record, and tells of the records of others', () => {
        drive(JUMP, 21, 2);
        hud.record({ activity: 'jump', value: 21, stars: 2, name: 'Ada' }, JUMP, true);
        expect(card()).toMatchObject({ eyebrow: 'Room record', title: 'Dune', value: '21.0 m' });
        vi.advanceTimersByTime(10_000);
        // The own one without a card on screen is no news
        hud.record({ activity: 'jump', value: 21, stars: 2, name: 'Ada' }, JUMP, true);
        expect(card().shown).toBe(false);
        hud.record({ activity: 'jump', value: 41, stars: 3, name: '<b>Kalle</b>' }, JUMP, false);
        // A name is text, whatever is in it
        expect(card()).toMatchObject({ shown: true, eyebrow: 'Room record · Dune', title: '<b>Kalle</b>: 41.0 m' });
    });
});

describe('while driving', () => {
    const attempt = (value: number, gate = 1) => ({ activity: RUN, value, chain: 0, gate, progress: 0.25, running: true, ticks: 60 });

    it('the clock of a run names the best star still in reach', () => {
        hud.attempt(attempt(12.34), 1_000);
        expect($('.activity-live').hidden).toBe(false);
        expect($('.activity-live-value').textContent).toBe('0:12.3');
        expect($('.activity-live-note').textContent).toBe('★★★ until 0:30 · 1/2');
        hud.attempt(attempt(31), 2_000);
        expect($('.activity-live-note').textContent).toBe('★★ until 0:45 · 1/2');
        hud.attempt(attempt(61, 2), 3_000);
        expect($('.activity-live-note').textContent).toBe('Out of time · 2/2');
        hud.attempt(null, 4_000);
        expect($('.activity-live').hidden).toBe(true);
    });

    it('the next goal stands at the radar only while nothing else does', () => {
        const target = { activity: TRAP, stars: 0, distance: 143, turn: Math.PI / 2 };
        hud.target(target);
        expect($('#activity-hint').hidden).toBe(false);
        expect($('.activity-hint-text').textContent).toBe('Quay · 140 m');
        // To the left, so the arrow turns against the clock
        expect($('.activity-hint-arrow').style.transform).toBe('rotate(-90deg)');
        drive(TRAP, 95, 1);
        hud.target(target);
        expect($('#activity-hint').hidden).toBe(true);
    });
});
