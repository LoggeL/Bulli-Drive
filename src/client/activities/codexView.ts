import { ACTIVITY_KINDS, type ActivityDef, type ActivityKind } from '../../shared/activities/schema.js';
import { MAX_LEVEL, paintUnlocked, surfboardUnlocked, UNLOCKS } from '../../shared/activities/progress.js';
import { mapDescriptor } from '../../shared/map/registry.js';
import { paintById } from '../../shared/paints.js';
import { goalParts, KIND_LABELS, KIND_PLURALS, unlockText, valueText } from './format.js';
import { starRow } from './hud.js';
import { iconElement, kindCell } from './icons.js';
import { activitySession, paintPicker, trackActivity } from './session.js';
import { activityStore } from './store.js';

// The Activities page of the codex (ui/codex.ts): the driver level with what
// it opens, and every activity of the map with its stars, thresholds, the
// own best, the room's best and a switch to track it on the radar.

export interface CodexParts {
    subtitle: HTMLElement | null;
    fill: HTMLElement | null;
    filters: HTMLElement | null;
    list: HTMLElement;
    rerender(): void;
}

let filter: ActivityKind | 'all' = 'all';

function node<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = ''): HTMLElementTagNameMap[K] {
    const element = document.createElement(tag);
    element.className = className;
    if (text) element.textContent = text;
    return element;
}

export function hasActivities(): boolean {
    return activitySession.data.activities.length > 0;
}

export function renderActivities(parts: CodexParts): void {
    const { mapId, data } = activitySession;
    const summary = activityStore.summary(mapId, data);
    if (parts.subtitle) {
        parts.subtitle.textContent = `${mapDescriptor(mapId).name} · ${summary.stars}/${summary.maxStars} stars · `
            + `${summary.signs}/${summary.maxSigns} boards · ${summary.collectibles}/${summary.maxCollectibles} caps`;
    }
    if (parts.fill) parts.fill.style.transform = `scaleX(${(summary.maxStars ? summary.stars / summary.maxStars : 0).toFixed(4)})`;

    const kinds = ACTIVITY_KINDS.filter(kind => data.activities.some(activity => activity.kind === kind));
    if (filter !== 'all' && !kinds.includes(filter)) filter = 'all';
    parts.filters?.replaceChildren(...(['all', ...kinds] as const).map(kind => {
        const button = node('button', 'codex-filter', kind === 'all' ? 'All' : KIND_PLURALS[kind]);
        button.type = 'button';
        button.dataset.kind = kind;
        button.setAttribute('aria-pressed', String(filter === kind));
        button.addEventListener('click', () => {
            filter = kind;
            parts.rerender();
        });
        return button;
    }));

    const rows = data.activities.filter(activity => filter === 'all' || activity.kind === filter)
        .sort((a, b) => ACTIVITY_KINDS.indexOf(a.kind) - ACTIVITY_KINDS.indexOf(b.kind))
        .map(row);
    parts.list.replaceChildren(driverPanel(parts), ...rows);
}

function row(activity: ActivityDef): HTMLElement {
    const { mapId, records, tracked } = activitySession;
    const best = activityStore.best(mapId, activity);
    const stars = best?.stars ?? 0;
    const isTracked = tracked === activity.id;
    const element = node('article', `activity-row${isTracked ? ' tracked' : ''}`);
    element.dataset.activity = activity.id;

    const text = node('div', 'activity-row-text');
    const goals = node('span', 'activity-row-goals');
    goals.append(node('span', 'activity-row-kind', `${KIND_LABELS[activity.kind]} · `));
    // The next threshold stands out among the three
    const { values, unit } = goalParts(activity);
    values.forEach((value, i) => {
        if (i) goals.append(' / ');
        goals.append(i === stars ? node('b', '', value) : value);
    });
    goals.append(unit);
    text.append(node('h3', 'activity-row-name', activity.name), goals);

    const side = node('div', 'activity-row-best');
    side.append(starRow(stars));
    if (best) side.append(node('strong', '', valueText(activity.kind, best.value)));
    const record = records.get(activity.id);
    if (record) side.append(node('span', 'activity-row-room', `Room: ${valueText(activity.kind, record.value)} ${record.name}`));

    const track = node('button', 'codex-pin-btn');
    track.type = 'button';
    track.innerHTML = '<svg class="ui-icon" aria-hidden="true"><use href="#icon-target"></use></svg>';
    track.append(node('span', '', isTracked ? 'Tracking' : 'Track'));
    track.setAttribute('aria-pressed', String(isTracked));
    track.setAttribute('aria-label', `Track ${activity.name} on the radar`);
    track.addEventListener('click', () => trackActivity(isTracked ? null : activity.id));

    element.append(iconElement(kindCell(activity.kind, stars), 72), text, side, track);
    return element;
}

function driverPanel(parts: CodexParts): HTMLElement {
    const { level, xp, levelShare, toNextLevel } = activityStore;
    const panel = node('section', 'driver-panel');
    const head = node('div', 'driver-level');
    head.append(
        node('strong', '', `Driver level ${level}`), node('span', '', `${xp.toLocaleString('en-US')} XP`),
        node('span', '', level === MAX_LEVEL ? 'Highest level' : `${toNextLevel.toLocaleString('en-US')} XP to level ${level + 1}`)
    );
    const bar = node('div', 'driver-bar');
    const fill = node('i', '');
    fill.style.transform = `scaleX(${levelShare.toFixed(4)})`;
    bar.append(fill);

    const rewards = node('div', 'driver-rewards');
    for (const unlock of UNLOCKS) {
        const button = node('button', 'driver-reward');
        button.type = 'button';
        const swatch = node('i', unlock.kind === 'surfboard' ? 'board' : '');
        button.dataset.reward = unlock.kind === 'paint' ? unlock.paint : 'surfboard';
        const open = unlock.kind === 'paint' ? paintUnlocked(unlock.paint, level) : surfboardUnlocked(level);
        let on = false;
        if (unlock.kind === 'paint') {
            const { paint } = unlock;
            swatch.style.setProperty('--paint', `#${paintById(paint).hex.toString(16).padStart(6, '0')}`);
            on = open && paintPicker.current() === paint;
            button.addEventListener('click', () => {
                paintPicker.pick(paint);
                parts.rerender();
            });
        } else {
            on = activityStore.surfboard;
            button.addEventListener('click', () => activityStore.setSurfboard(!on));
        }
        button.disabled = !open;
        if (open) button.setAttribute('aria-pressed', String(on));
        button.append(swatch, open ? unlockText(unlock) : `Level ${unlock.level}`);
        button.title = open ? unlockText(unlock) : `${unlockText(unlock)}, from level ${unlock.level}`;
        rewards.append(button);
    }
    panel.append(head, bar, rewards);
    return panel;
}
