import {
    comboXp, levelForXp, levelProgress, nextUnlock, resultXp, surfboardUnlocked, UNLOCKS, xpForLevel, XP_COLLECTIBLE, XP_SIGN,
    type Unlock
} from '../../shared/activities/progress.js';
import { isBetter, starsFor, type Stars } from '../../shared/activities/rules.js';
import type { ActivityDef, MapActivities } from '../../shared/activities/schema.js';
import type { ActivityResult } from '../../shared/activities/tracker.js';
import { isMapId, type MapId } from '../../shared/map/registry.js';

// What this player has done in the open world (docs/sim-v3-design.md, 4):
// the best result per activity, signs, collectibles, experience and the
// surfboard switch, per browser. Everything is kept in memory first, so
// blocked or full storage only costs the next visit.

export const ACTIVITY_STORAGE_KEY = 'bulli-activities-v1';

type Store = Pick<Storage, 'getItem' | 'setItem'> | null;

export interface Best { value: number; stars: Stars }

interface MapProgress {
    best: Map<string, Best>;
    /** Signs and collectibles, their IDs are unique per map */
    taken: Set<string>;
}

/** What a result, pickup or combo brought. */
export interface Gain {
    xp: number;
    /** The level reached by it, null without a new one */
    levelUp: number | null;
    unlocks: readonly Unlock[];
}

export interface ResultGain extends Gain {
    /** The best before, null on the first go */
    before: Best | null;
    best: Best | null;
    /** Better than before (a first result counts) */
    better: boolean;
}

export interface MapSummary {
    stars: number;
    maxStars: number;
    signs: number;
    maxSigns: number;
    collectibles: number;
    maxCollectibles: number;
}

function browserStorage(): Store {
    try {
        return typeof window !== 'undefined' ? window.localStorage : null;
    } catch {
        return null;
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class ActivityStore {
    private readonly storage: Store;
    private readonly maps = new Map<MapId, MapProgress>();
    private experience = 0;
    private board = true;
    private readonly listeners = new Set<() => void>();

    constructor(storage?: Store) {
        this.storage = storage === undefined ? browserStorage() : storage;
        this.load();
    }

    get xp(): number {
        return this.experience;
    }

    get level(): number {
        return levelForXp(this.experience);
    }

    /** Share of the way to the next level. */
    get levelShare(): number {
        return levelProgress(this.experience);
    }

    /** Experience still missing for the next level. */
    get toNextLevel(): number {
        return Math.max(0, xpForLevel(this.level + 1) - this.experience);
    }

    /** The next thing a level opens and the new stars it takes, null with all of it open. */
    get nextUnlock(): { unlock: Unlock; stars: number } | null {
        return nextUnlock(this.experience);
    }

    /** The surfboard is on the roof: unlocked and not taken off. */
    get surfboard(): boolean {
        return this.board && surfboardUnlocked(this.level);
    }

    setSurfboard(on: boolean): void {
        if (on === this.board) return;
        this.board = on;
        this.changed();
    }

    /**
     * The best result. Its stars never drop, even when the thresholds were
     * set anew since; they do rise with them.
     */
    best(mapId: MapId, activity: ActivityDef): Best | null {
        const best = this.maps.get(mapId)?.best.get(activity.id);
        if (!best) return null;
        const now = starsFor(activity.kind, best.value, activity.stars);
        return now > best.stars ? { value: best.value, stars: now } : best;
    }

    /** Enters a result. One without a star counts as a first best too, but brings no experience. */
    enter(mapId: MapId, { activity, value, stars, clean }: ActivityResult): ResultGain {
        const before = this.best(mapId, activity);
        // A jump that ended in a crash is no best, nor is a drift zone without a drift
        const better = clean && value > 0 && isBetter(activity.kind, value, before?.value ?? null);
        const best = better ? { value, stars: Math.max(stars, before?.stars ?? 0) as Stars } : before;
        if (better) this.progress(mapId).best.set(activity.id, best!);
        return { ...this.earn(resultXp(before?.stars ?? 0, stars, better)), before, best, better };
    }

    isTaken(mapId: MapId, id: string): boolean {
        return this.maps.get(mapId)?.taken.has(id) ?? false;
    }

    /** A sign smashed or a collectible found; null when the player had it. */
    take(mapId: MapId, id: string, kind: 'sign' | 'collectible'): Gain | null {
        const { taken } = this.progress(mapId);
        if (taken.has(id)) return null;
        taken.add(id);
        return this.earn(kind === 'sign' ? XP_SIGN : XP_COLLECTIBLE);
    }

    combo(points: number): Gain {
        return this.earn(comboXp(points));
    }

    summary(mapId: MapId, { activities, signs, collectibles }: MapActivities): MapSummary {
        const count = (list: readonly { id: string }[]) => list.reduce((sum, entry) => sum + (this.isTaken(mapId, entry.id) ? 1 : 0), 0);
        return {
            stars: activities.reduce((sum, activity) => sum + (this.best(mapId, activity)?.stars ?? 0), 0),
            maxStars: activities.length * 3,
            signs: count(signs), maxSigns: signs.length,
            collectibles: count(collectibles), maxCollectibles: collectibles.length
        };
    }

    onChange(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    private progress(mapId: MapId): MapProgress {
        let entry = this.maps.get(mapId);
        if (!entry) {
            entry = { best: new Map(), taken: new Set() };
            this.maps.set(mapId, entry);
        }
        return entry;
    }

    private earn(xp: number): Gain {
        const from = this.level;
        this.experience += xp;
        const to = this.level;
        this.changed();
        return { xp, levelUp: to > from ? to : null, unlocks: UNLOCKS.filter(unlock => unlock.level > from && unlock.level <= to) };
    }

    private changed(): void {
        this.save();
        for (const listener of this.listeners) listener();
    }

    private save(): void {
        if (!this.storage) return;
        const maps = Object.fromEntries([...this.maps].map(([mapId, { best, taken }]) => [mapId, {
            best: Object.fromEntries([...best].map(([id, { value, stars }]) => [id, [value, stars]])),
            taken: [...taken].sort()
        }]));
        try {
            this.storage.setItem(ACTIVITY_STORAGE_KEY, JSON.stringify({ version: 1, xp: this.experience, board: this.board, maps }));
        } catch { /* blocked or full: kept in memory for this visit */ }
    }

    // Whatever is not as written here is left out, entry by entry
    private load(): void {
        let data: unknown = null;
        try {
            data = JSON.parse(this.storage?.getItem(ACTIVITY_STORAGE_KEY) ?? 'null');
        } catch { /* blocked, or not ours */ }
        if (!isRecord(data) || data.version !== 1) return;
        if (typeof data.xp === 'number' && Number.isFinite(data.xp) && data.xp > 0) this.experience = Math.floor(data.xp);
        this.board = data.board !== false;
        if (!isRecord(data.maps)) return;
        for (const [mapId, entry] of Object.entries(data.maps)) {
            if (!isMapId(mapId) || !isRecord(entry)) continue;
            const { best, taken } = this.progress(mapId);
            for (const [id, pair] of Object.entries(isRecord(entry.best) ? entry.best : {})) {
                if (!Array.isArray(pair)) continue;
                const [value, stars] = pair as unknown[];
                if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) continue;
                best.set(id, { value, stars: stars === 1 || stars === 2 || stars === 3 ? stars : 0 });
            }
            for (const id of Array.isArray(entry.taken) ? entry.taken as unknown[] : []) if (typeof id === 'string') taken.add(id);
        }
    }
}

/** This browser's progress. */
export const activityStore = new ActivityStore();
