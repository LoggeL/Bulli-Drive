// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActivityHud } from '../../../src/client/activities/hud.js';
import { ActivityStore } from '../../../src/client/activities/store.js';
import type { ActivityDef } from '../../../src/shared/activities/schema.js';
import type { AbortReason } from '../../../src/shared/activities/tracker.js';
import { JUMP, RUN, TRAP } from './fixtures.js';

const zone: ActivityDef = { id: 'slide', kind: 'driftZone', name: 'Bend', path: [[0, 0], [0, 100]], width: 12, stars: [100, 300, 600] };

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

function drive(activity: ActivityDef, value: number, stars: 0 | 1 | 2 | 3, clean = true, ended?: AbortReason): void {
    const result = { activity, value, stars, clean, ...(ended ? { ended } : {}) };
    hud.result(result, store.enter('bulli-bay', result));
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
        expect(card()).toEqual({ shown: true, eyebrow: 'Speed trap', title: 'Quay', note: 'Next star 120 km/h', value: '95 km/h', stars: 1, fresh: 1 });
        vi.advanceTimersByTime(10_000);
        expect(card().shown).toBe(false);
        drive(TRAP, 151, 3);
        expect(card()).toMatchObject({ note: 'New best, was 95 km/h', stars: 3, fresh: 2 });
        vi.advanceTimersByTime(10_000);
        drive(TRAP, 121, 2);
        expect(card()).toMatchObject({ note: 'Your best 151 km/h', stars: 2, fresh: 0 });
    });

    it('says first why there is no star, and what the first one takes', () => {
        const first = () => $('.activity-card-note > span').textContent;
        drive(TRAP, 70, 0);
        expect(first()).toBe('First star at 90 km/h');
        // The kind is on the icon: phones sideways show the reason in its place
        expect($('.activity-card-eyebrow').className).toContain('plain');
        vi.advanceTimersByTime(5_000);
        drive(RUN, 71, 0);
        expect(first()).toBe('First star in 1:00');
        vi.advanceTimersByTime(5_000);
        drive(JUMP, 35, 0, false);
        expect(first()).toBe('Rough landing, no stars');
        vi.advanceTimersByTime(5_000);
        drive(zone, 40, 0, true, 'left');
        expect($('.activity-card-eyebrow').textContent).toBe('Left the zone');
        expect($('.activity-card-eyebrow').className).not.toContain('plain');
    });

    it('names the next thing to open when it is only a few stars away', () => {
        const result = (stars: 1 | 2 | 3, left: number) => {
            const entry = { activity: TRAP, value: [95, 121, 151][stars - 1], stars, clean: true };
            hud.result(entry, store.enter('bulli-bay', entry), { unlock: { level: 3, kind: 'surfboard' }, stars: left });
            const { note } = card();
            vi.advanceTimersByTime(5_000);
            return note;
        };
        expect(result(1, 4)).toBe('Next star 120 km/h');
        expect(result(2, 2)).toBe('2 more stars: Surfboard · New best, was 95 km/h · next star 150 km/h');
        // No new star, nothing nearer
        expect(result(2, 2)).toBe('Your best 121 km/h · next star 150 km/h');
        expect(result(3, 1)).toContain('1 more star: Surfboard');
    });

    it('says why a crashed jump has no stars', () => {
        drive(JUMP, 35, 0, false);
        expect(card()).toMatchObject({ note: 'Rough landing, no stars · next star 10 m', value: '35.0 m', stars: 0 });
    });

    it('asks for a slide where someone drove straight through a drift zone', () => {
        drive(zone, 10, 0);
        expect(card()).toMatchObject({ title: 'Bend', value: '10 pts', note: 'Slide through the bends to score · next star 100 pts' });
        vi.advanceTimersByTime(5_000);
        drive(zone, 90, 0);
        expect(card().note).not.toContain('Slide');
    });

    it('says in its first line why an attempt ended, and what a drift is short of', () => {
        const attempt = (activity: ActivityDef, value = 0) => ({ activity, value, chain: 14, gate: 1, progress: 0.4, running: false, ticks: 60, outside: 0 });
        hud.ended(attempt(zone, 40), 'left');
        expect(card()).toMatchObject({ shown: true, eyebrow: 'Left the zone', title: 'Bend', note: '50 pts not counted' });
        vi.advanceTimersByTime(2_000);
        expect(card().shown).toBe(false);
        hud.ended(attempt(RUN), 'left');
        expect(card()).toMatchObject({ eyebrow: 'Left the route', title: RUN.name, note: undefined });
        vi.advanceTimersByTime(2_000);
        hud.ended(attempt(RUN), 'timeout');
        expect(card().eyebrow).toBe("Time's up");
        vi.advanceTimersByTime(2_000);
        // The slide was good for its first star
        drive(zone, 290, 1, true, 'left');
        hud.record({ activity: 'slide', value: 290, stars: 1, name: 'Ada' }, zone, true);
        expect(card()).toMatchObject({ eyebrow: 'Left the zone', value: '290 pts', stars: 1 });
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
    const attempt = (value: number, gate = 1) => ({ activity: RUN, value, chain: 0, gate, progress: 0.25, running: true, ticks: 60, outside: 0 });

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

    it('a drift zone calls a car back that slid out', () => {
        const drift = { activity: zone, value: 120, chain: 0, gate: 1, progress: 0.25, running: true, ticks: 60, outside: 0 };
        hud.attempt(drift, 1_000);
        expect($('.activity-live-note').textContent).toBe('★★ at 300 pts');
        hud.attempt({ ...drift, outside: 5 }, 2_000);
        expect($('.activity-live-note').textContent).toBe('Back to the road');
    });

    it('the next goal stands at the radar only while nothing else does', () => {
        const target = { activity: TRAP, stars: 0, distance: 143, turn: Math.PI / 2 };
        hud.target(target);
        expect($('#activity-hint').hidden).toBe(false);
        expect($('.activity-hint-name').textContent).toBe('Quay · 140 m');
        expect($('.activity-hint-task').textContent).toBe('Pass at 90 km/h for ★');
        // To the left, so the arrow turns against the clock
        expect($('.activity-hint-arrow').style.transform).toBe('rotate(-90deg)');
        // With a star it says what is missing, and what the next one opens
        hud.target({ ...target, stars: 1 }, 112, { unlock: { level: 3, kind: 'surfboard' }, stars: 1 });
        expect($('.activity-hint-task').textContent).toBe('8 km/h faster for ★★ · Surfboard');
        hud.target({ ...target, stars: 3 }, 160, { unlock: { level: 3, kind: 'surfboard' }, stars: 1 });
        expect($('.activity-hint-task').textContent).toBe('');
        drive(TRAP, 95, 1);
        hud.target(target);
        expect($('#activity-hint').hidden).toBe(true);
    });
});
