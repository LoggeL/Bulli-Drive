// The driver level of Free Roam: experience for stars, signs, collectibles
// and combos, and what a level opens. Kept in the browser (client/activities/
// store.ts), so all of it is for show: a colour, a board on the roof. Nothing
// that was free before is behind a level.

import type { UnlockPaintId } from '../paints.js';

export const XP_PER_STAR = 100;
// A result with stars that brings neither a new star nor a new best
export const XP_REPEAT = 10;
export const XP_BEST = 25;
export const XP_SIGN = 60;
export const XP_COLLECTIBLE = 80;
// Combo points per experience point, and the most one chain gives
export const COMBO_XP_RATE = 20;
export const COMBO_XP_MAX = 150;

export function comboXp(points: number): number {
    return Math.min(COMBO_XP_MAX, Math.floor(points / COMBO_XP_RATE));
}

/** Experience for a result: new stars, a better best, or just another go. */
export function resultXp(starsBefore: number, stars: number, better: boolean): number {
    if (stars === 0) return 0;
    const gained = Math.max(0, stars - starsBefore) * XP_PER_STAR;
    return gained > 0 ? gained : better ? XP_BEST : XP_REPEAT;
}

export const MAX_LEVEL = 20;

/** Experience needed to reach a level: 0, 150, 400, 750, 1200, ... */
export function xpForLevel(level: number): number {
    const n = level - 1;
    return 150 * n + 50 * n * (n - 1);
}

export function levelForXp(xp: number): number {
    let level = 1;
    while (level < MAX_LEVEL && xp >= xpForLevel(level + 1)) level++;
    return level;
}

/** Share (0..1) of the way from this level to the next; 1 at the last one. */
export function levelProgress(xp: number): number {
    const level = levelForXp(xp);
    if (level === MAX_LEVEL) return 1;
    const from = xpForLevel(level);
    return (xp - from) / (xpForLevel(level + 1) - from);
}

export type Unlock =
    | { level: number; kind: 'paint'; paint: UnlockPaintId }
    | { level: number; kind: 'surfboard' };

export const UNLOCKS: readonly Unlock[] = [
    { level: 2, kind: 'paint', paint: 'velvet' },
    { level: 3, kind: 'surfboard' },
    { level: 4, kind: 'paint', paint: 'kansas' },
    { level: 6, kind: 'paint', paint: 'niagara' },
    { level: 8, kind: 'paint', paint: 'titian' },
    { level: 10, kind: 'paint', paint: 'turquoise' },
    { level: 13, kind: 'paint', paint: 'aubergine' }
];

/** What the next level with something to open brings, and how many new stars it takes; null with all open. */
export function nextUnlock(xp: number): { unlock: Unlock; stars: number } | null {
    const level = levelForXp(xp);
    const unlock = UNLOCKS.find(entry => entry.level > level);
    return unlock ? { unlock, stars: Math.ceil((xpForLevel(unlock.level) - xp) / XP_PER_STAR) } : null;
}

export function paintUnlocked(paint: string, level: number): boolean {
    const unlock = UNLOCKS.find(entry => entry.kind === 'paint' && entry.paint === paint);
    // A paint without an entry was always free
    return !unlock || level >= unlock.level;
}

export function surfboardUnlocked(level: number): boolean {
    return UNLOCKS.some(entry => entry.kind === 'surfboard' && level >= entry.level);
}
