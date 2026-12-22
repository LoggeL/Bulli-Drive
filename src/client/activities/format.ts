import type { Unlock } from '../../shared/activities/progress.js';
import type { ActivityDef, ActivityKind } from '../../shared/activities/schema.js';
import type { ComboKind } from '../../shared/activities/combo.js';
import type { AbortReason } from '../../shared/activities/tracker.js';
import { paintById } from '../../shared/paints.js';

// The words and numbers of the activities on screen, in one place for the
// drive display, the codex and the radar.

export const KIND_LABELS: Readonly<Record<ActivityKind, string>> = {
    speedTrap: 'Speed trap',
    speedZone: 'Speed zone',
    driftZone: 'Drift zone',
    stuntJump: 'Stunt jump',
    timeRun: 'Time run'
};

export const KIND_PLURALS: Readonly<Record<ActivityKind, string>> = {
    speedTrap: 'Traps',
    speedZone: 'Zones',
    driftZone: 'Drifts',
    stuntJump: 'Jumps',
    timeRun: 'Runs'
};

export const COMBO_LABELS: Readonly<Record<ComboKind, string>> = {
    drift: 'Drift',
    jump: 'Air',
    nearMiss: 'Near miss',
    slipstream: 'Slipstream',
    topSpeed: 'Top speed'
};

// Enamel colours of the signs, the same on the road, the radar and the codex
export const KIND_COLORS: Readonly<Record<ActivityKind, string>> = {
    speedTrap: '#24404f',
    speedZone: '#1f5956',
    driftZone: '#9a5f1c',
    stuntJump: '#873223',
    timeRun: '#3d5b2c'
};

/** Why an attempt ended without a result. */
export function endText(kind: ActivityKind, reason: AbortReason): string {
    switch (reason) {
        case 'left': return kind === 'timeRun' ? 'Left the route' : 'Left the zone';
        case 'timeout': return 'Time\'s up';
        case 'reset': return 'Ended by the reset';
    }
}

/** 1240 → "1,240" */
export function points(value: number): string {
    return Math.round(value).toLocaleString('en-US');
}

/** Seconds as m:ss.cc */
export function clock(seconds: number): string {
    const hundredths = Math.max(0, Math.round(seconds * 100));
    const minutes = Math.floor(hundredths / 6000);
    return `${minutes}:${((hundredths - minutes * 6000) / 100).toFixed(2).padStart(5, '0')}`;
}

/** A result with its unit. */
export function valueText(kind: ActivityKind, value: number): string {
    switch (kind) {
        case 'speedTrap':
        case 'speedZone': return `${Math.floor(value + 1e-6)} km/h`;
        case 'driftZone': return `${points(value)} pts`;
        case 'stuntJump': return `${value.toFixed(1)} m`;
        case 'timeRun': return clock(value);
    }
}

/** A threshold: like a result, without decimals nobody needs. */
export function goalText(kind: ActivityKind, value: number): string {
    if (kind === 'stuntJump') return `${value} m`;
    if (kind === 'timeRun') return `${Math.floor(value / 60)}:${String(Math.round(value % 60)).padStart(2, '0')}`;
    return valueText(kind, value);
}

/** All three thresholds with their unit once: "90 / 125 / 150 km/h" as its parts. */
export function goalParts(activity: ActivityDef): { values: string[]; unit: string } {
    const texts = activity.stars.map(goal => goalText(activity.kind, goal));
    const unit = / \D+$/.exec(texts[0])?.[0] ?? '';
    return { values: texts.map(text => text.slice(0, text.length - unit.length)), unit };
}

/** What the next star asks for, null with all three. */
export function nextGoal(activity: ActivityDef, stars: number): string | null {
    return stars >= 3 ? null : goalText(activity.kind, activity.stars[stars]);
}

/** What to do for the next star: the task itself, or with a star what is still missing; null with all three. */
export function starTask(activity: ActivityDef, stars: number, best: number | null): string | null {
    if (stars >= 3) return null;
    const { kind } = activity, goal = activity.stars[stars], row = '★'.repeat(stars + 1);
    if (stars === 0 || best === null) {
        const text = goalText(kind, goal);
        switch (kind) {
            case 'speedTrap': return `Pass at ${text} for ${row}`;
            case 'speedZone': return `Average ${text} for ${row}`;
            case 'driftZone': return `Drift ${text} for ${row}`;
            case 'stuntJump': return `Jump ${text} for ${row}`;
            case 'timeRun': return `Finish in ${text} for ${row}`;
        }
    }
    switch (kind) {
        case 'speedTrap':
        case 'speedZone': return `${Math.ceil(goal - best)} km/h faster for ${row}`;
        case 'driftZone': return `${points(Math.ceil(goal - best))} pts more for ${row}`;
        case 'stuntJump': return `${(Math.ceil((goal - best) * 10 - 1e-6) / 10).toFixed(1)} m further for ${row}`;
        case 'timeRun': return `${(Math.ceil((best - goal) * 10 - 1e-6) / 10).toFixed(1)} s faster for ${row}`;
    }
}

export function distanceText(metres: number): string {
    return `${Math.round(metres / 10) * 10} m`;
}

/** An unlock in as few words as a card has room for. */
export function unlockName(unlock: Unlock): string {
    return unlock.kind === 'surfboard' ? 'Surfboard' : paintById(unlock.paint).name;
}

export function unlockText(unlock: Unlock): string {
    return unlock.kind === 'surfboard' ? 'Surfboard on the roof' : `${paintById(unlock.paint).name} paint`;
}
