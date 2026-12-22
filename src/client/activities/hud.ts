import type { ComboTracker } from '../../shared/activities/combo.js';
import { starsFor } from '../../shared/activities/rules.js';
import type { ActivityDef } from '../../shared/activities/schema.js';
import type { AbortReason, ActivityAttempt, ActivityResult } from '../../shared/activities/tracker.js';
import type { Unlock } from '../../shared/activities/progress.js';
import type { ActivityRecord } from '../../shared/protocol.js';
import { clock, COMBO_LABELS, distanceText, endText, KIND_LABELS, nextGoal, points, unlockText, valueText } from './format.js';
import { drawIcon, kindCell } from './icons.js';
import type { ResultGain } from './store.js';

// The activities while driving: one narrow column at the top centre
// (#activity-hud in index.html, activities.css) with the attempt under way,
// the card of a result and the combo, and a quiet line at the radar with
// the next thing to do. Nothing of it takes a touch.

const CARD_MS = 3600;
// With more waiting, and for a pass without a star
const CARD_SHORT_MS = 1900;
// A combo worth less than this is not shown yet
const COMBO_SHOWN = 120;
const COMBO_END_MS = 1500;
// The live numbers change at most this often
const LIVE_MS = 80;
// A drift zone with less than this share of its first star: driven through, not tried
const PASSED_BY = 0.15;

export function passedBy(activity: ActivityDef, value: number): boolean {
    return activity.kind === 'driftZone' && value < activity.stars[0] * PASSED_BY;
}

interface Card {
    activity: ActivityDef | null;
    cell: number | null;
    eyebrow: string;
    title: string;
    value: string;
    note: string;
    /** null: no stars on this card */
    stars: number | null;
    /** Stars that are new with this result */
    fresh: number;
    short: boolean;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, parent?: Element): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    node.className = className;
    parent?.append(node);
    return node;
}

function setText(node: Element, text: string): void {
    if (node.textContent !== text) node.textContent = text;
}

/** "★★☆" as elements, so the ones won stand out. */
export function starRow(stars: number, fresh = 0): HTMLElement {
    const row = el('span', 'activity-stars');
    row.setAttribute('role', 'img');
    row.setAttribute('aria-label', `${stars} of 3 stars`);
    for (let i = 0; i < 3; i++) {
        const star = el('i', i < stars ? 'won' : '', row);
        star.textContent = '★';
        if (i < stars && i >= stars - fresh) star.classList.add('fresh');
    }
    return row;
}

export class ActivityHud {
    private readonly column: HTMLElement;
    private readonly live: HTMLElement;
    private readonly liveName: HTMLElement;
    private readonly liveValue: HTMLElement;
    private readonly liveNote: HTMLElement;
    private readonly liveBar: HTMLElement;
    private readonly card: HTMLElement;
    private readonly combo: HTMLElement;
    private readonly comboLabel: HTMLElement;
    private readonly comboValue: HTMLElement;
    private readonly comboBar: HTMLElement;
    private readonly hint: HTMLElement | null;
    private readonly hintIcon: HTMLCanvasElement;
    private readonly hintText: HTMLElement;
    private readonly hintArrow: HTMLElement;
    private hintCell = -1;

    private readonly waiting: Card[] = [];
    private shown: Card | null = null;
    private cardTimer = 0;
    private comboTimer = 0;
    private liveAt = -Infinity;

    constructor() {
        this.column = document.getElementById('activity-hud') ?? el('div', '');
        this.column.replaceChildren();
        this.live = el('div', 'activity-live', this.column);
        const head = el('div', 'activity-live-head', this.live);
        this.liveName = el('span', 'activity-live-name', head);
        this.liveNote = el('span', 'activity-live-note', head);
        this.liveValue = el('strong', 'activity-live-value', this.live);
        this.liveBar = el('i', '', el('span', 'activity-live-bar', this.live));
        this.card = el('div', 'activity-card', this.column);
        this.card.setAttribute('role', 'status');
        this.combo = el('div', 'activity-combo', this.column);
        this.comboLabel = el('span', 'activity-combo-label', this.combo);
        this.comboValue = el('strong', 'activity-combo-value', this.combo);
        this.comboBar = el('i', '', el('span', 'activity-combo-bar', this.combo));
        this.hint = document.getElementById('activity-hint');
        this.hintIcon = el('canvas', 'activity-icon');
        this.hintIcon.width = this.hintIcon.height = 40;
        this.hintText = el('span', 'activity-hint-text');
        this.hintArrow = el('i', 'activity-hint-arrow');
        this.hint?.replaceChildren(this.hintIcon, this.hintText, this.hintArrow);
        this.clear();
    }

    /** Nothing on screen (another room, the menu). */
    clear(): void {
        this.waiting.length = 0;
        this.shown = null;
        window.clearTimeout(this.cardTimer);
        window.clearTimeout(this.comboTimer);
        this.comboTimer = 0;
        for (const node of [this.live, this.card, this.combo, this.hint]) if (node) node.hidden = true;
    }

    // ---- Result cards ----

    result({ activity, value, stars, clean, ended }: ActivityResult, gain: ResultGain): void {
        const best = gain.best;
        const goal = nextGoal(activity, Math.max(stars, best?.stars ?? 0));
        const note = !clean ? 'Rough landing, no stars'
            : passedBy(activity, value) ? 'Slide through the bends to score'
            : gain.better && gain.before ? `New best, was ${valueText(activity.kind, gain.before.value)}`
                : gain.better && stars > 0 ? 'First best'
                    : best && !gain.better ? `Your best ${valueText(activity.kind, best.value)}` : '';
        this.push({
            activity, cell: kindCell(activity.kind, best?.stars ?? 0),
            eyebrow: ended ? endText(activity.kind, ended) : KIND_LABELS[activity.kind], title: activity.name, value: valueText(activity.kind, value),
            note: [note, goal && `next star ${goal}`].filter(Boolean).join(' · '),
            stars, fresh: Math.max(0, stars - (gain.before?.stars ?? 0)), short: stars === 0
        });
    }

    /** An attempt is over without a result: the reason first, phones have no room for the note. */
    ended({ activity, value, chain }: ActivityAttempt, reason: AbortReason): void {
        const slid = activity.kind === 'driftZone' ? Math.floor((value + chain) / 10) * 10 : 0;
        this.push({
            activity, cell: null, eyebrow: endText(activity.kind, reason), title: activity.name, value: '',
            note: slid > 0 ? `${points(slid)} pts not counted` : '', stars: null, fresh: 0, short: true
        });
    }

    pickup(kind: 'sign' | 'collectible', count: number, total: number): void {
        const sign = kind === 'sign';
        this.push({
            activity: null, cell: null, eyebrow: sign ? 'Board smashed' : 'Hubcap found',
            title: count === total ? (sign ? 'That was the last board' : 'The set is complete') : (sign ? 'One board less' : 'One more for the wall'),
            value: `${count} / ${total}`, note: '', stars: null, fresh: 0, short: true
        });
    }

    levelUp(level: number, unlocks: readonly Unlock[]): void {
        this.push({
            activity: null, cell: null, eyebrow: `Driver level ${level}`,
            title: unlocks.length ? unlocks.map(unlockText).join(', ') : 'Well driven',
            value: '', note: unlocks.length ? 'Unlocked, find it in the codex' : '', stars: null, fresh: 0, short: false
        });
    }

    /** The room's best is now someone's: on the own card, or a card of its own for another driver. */
    record(record: ActivityRecord, activity: ActivityDef, own: boolean): void {
        if (own) {
            const card = [this.shown, ...this.waiting].find(entry => entry?.activity?.id === activity.id && entry.stars);
            // Why the drift zone ended early is the more useful line
            if (!card || card.eyebrow !== KIND_LABELS[activity.kind]) return;
            card.eyebrow = 'Room record';
            if (card === this.shown) this.render(card);
            return;
        }
        this.push({
            activity, cell: kindCell(activity.kind, record.stars), eyebrow: `Room record · ${activity.name}`,
            title: `${record.name || 'A driver'}: ${valueText(activity.kind, record.value)}`,
            value: '', note: '', stars: null, fresh: 0, short: false
        });
    }

    private push(card: Card): void {
        // The same place again: the newer result is the one that counts
        const old = this.waiting.findIndex(entry => entry.activity && entry.activity === card.activity && entry.stars !== null && card.stars !== null);
        if (old >= 0) this.waiting.splice(old, 1);
        this.waiting.push(card);
        if (!this.shown) this.next();
    }

    private next(): void {
        window.clearTimeout(this.cardTimer);
        const card = this.waiting.shift() ?? null;
        this.shown = card;
        if (!card) {
            this.card.hidden = true;
            return;
        }
        this.render(card);
        this.card.hidden = false;
        // Starts the entrance again for the next card
        this.card.classList.remove('enter');
        void this.card.offsetWidth;
        this.card.classList.add('enter');
        this.cardTimer = window.setTimeout(() => this.next(), card.short || this.waiting.length ? CARD_SHORT_MS : CARD_MS);
    }

    private render(card: Card): void {
        const parts: HTMLElement[] = [];
        if (card.cell !== null) {
            const icon = el('canvas', 'activity-icon');
            icon.width = icon.height = 72;
            drawIcon(icon, card.cell);
            parts.push(icon);
        }
        const text = el('span', 'activity-card-text');
        el('span', 'activity-card-eyebrow', text).textContent = card.eyebrow;
        el('strong', 'activity-card-title', text).textContent = card.title;
        if (card.note) el('span', 'activity-card-note', text).textContent = card.note;
        parts.push(text);
        if (card.stars !== null || card.value) {
            const side = el('span', 'activity-card-side');
            if (card.stars !== null) side.append(starRow(card.stars, card.fresh));
            if (card.value) el('strong', 'activity-card-value', side).textContent = card.value;
            parts.push(side);
        }
        this.card.replaceChildren(...parts);
    }

    // ---- Every frame ----

    /** The attempt under way, or null. */
    attempt(attempt: ActivityAttempt | null, now: number): void {
        this.live.hidden = !attempt;
        if (!attempt) {
            this.liveAt = -Infinity;
            return;
        }
        if (now - this.liveAt < LIVE_MS) return;
        this.liveAt = now;
        const { activity, value, chain } = attempt;
        setText(this.liveName, activity.name);
        const total = activity.kind === 'driftZone' ? value + chain : value;
        const stars = starsFor(activity.kind, total, activity.stars);
        const goal = activity.kind === 'timeRun'
            // The best star still in reach
            ? stars > 0 ? `${'★'.repeat(stars)} until ${nextGoal(activity, stars - 1)}` : 'Out of time'
            : attempt.outside > 0 ? 'Back to the road'
                : stars < 3 ? `${'★'.repeat(stars + 1)} at ${nextGoal(activity, stars)}` : '★★★';
        setText(this.liveNote, activity.kind === 'timeRun' && activity.gates.length > 2
            ? `${goal} · ${attempt.gate}/${activity.gates.length - 1}` : goal);
        setText(this.liveValue, activity.kind === 'timeRun' ? clock(value).slice(0, -1)
            : activity.kind === 'speedZone' ? `Ø ${valueText('speedZone', value)}` : valueText(activity.kind, total));
        this.liveBar.style.transform = `scaleX(${attempt.progress.toFixed(3)})`;
    }

    /** The combo under way; `quiet` hides it (a drift zone counts the same drift). */
    comboFrame(combo: ComboTracker, quiet: boolean, gapTicks: number): void {
        if (this.comboTimer) return;
        const on = !quiet && combo.kind !== null && combo.total >= COMBO_SHOWN;
        this.combo.hidden = !on;
        if (!on) return;
        this.combo.dataset.end = '';
        setText(this.comboLabel, COMBO_LABELS[combo.kind!]);
        setText(this.comboValue, `${points(combo.points)}${combo.factor > 1 ? ` × ${combo.factor}` : ''}`);
        this.comboBar.style.transform = `scaleX(${(combo.left / gapTicks).toFixed(3)})`;
    }

    comboEnd(total: number, xp: number): void {
        const paid = xp > 0;
        setText(this.comboLabel, paid ? 'Combo' : 'Combo lost');
        setText(this.comboValue, paid ? `${points(total)} · +${xp} XP` : points(total));
        this.combo.dataset.end = paid ? 'paid' : 'lost';
        this.comboBar.style.transform = 'scaleX(0)';
        this.combo.hidden = false;
        window.clearTimeout(this.comboTimer);
        this.comboTimer = window.setTimeout(() => {
            this.comboTimer = 0;
            this.combo.hidden = true;
        }, COMBO_END_MS);
    }

    /** The next thing to do close by; `turn` is the way there, relative to the car (rad, + = left). */
    target(target: { activity: ActivityDef; stars: number; distance: number; turn: number } | null): void {
        if (!this.hint) return;
        // One thing at a time: not while a result or an attempt is on screen
        const on = target !== null && this.live.hidden && !this.shown;
        this.hint.hidden = !on;
        if (!on) return;
        const cell = kindCell(target.activity.kind, target.stars);
        if (cell !== this.hintCell) {
            this.hintCell = cell;
            drawIcon(this.hintIcon, cell);
        }
        setText(this.hintText, `${target.activity.name} · ${distanceText(target.distance)}`);
        this.hintArrow.style.transform = `rotate(${(-target.turn * 180 / Math.PI).toFixed(0)}deg)`;
    }
}
