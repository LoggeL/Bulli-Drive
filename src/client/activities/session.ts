import { NO_ACTIVITIES, type ActivityDef, type MapActivities } from '../../shared/activities/schema.js';
import { DEFAULT_MAP_ID, type MapId } from '../../shared/map/registry.js';
import type { PaintId } from '../../shared/paints.js';
import type { ActivityRecord } from '../../shared/protocol.js';

// The activities of the room the player is in: which map, the room's best
// results and the one tracked on the radar. Its own small module, so the
// codex, the radar and the drive code share it without knowing each other.

export interface ActivitySession {
    mapId: MapId;
    data: MapActivities;
    /** A Free Roam room: only there the activities run */
    on: boolean;
    records: Map<string, ActivityRecord>;
    tracked: string | null;
}

export const activitySession: ActivitySession = {
    mapId: DEFAULT_MAP_ID, data: NO_ACTIVITIES, on: false, records: new Map(), tracked: null
};

// How the codex paints the car, set by main.ts (the menu keeps the choice)
export const paintPicker: { current(): PaintId | null; pick(paint: PaintId): void } = {
    current: () => null, pick: () => { /* no menu */ }
};

const listeners = new Set<() => void>();

export function onActivitySession(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

export function activitySessionChanged(): void {
    for (const listener of listeners) listener();
}

export function trackActivity(id: string | null): void {
    if (activitySession.tracked === id) return;
    activitySession.tracked = id;
    activitySessionChanged();
}

/** Where a driver goes to start it. */
export function startOf(activity: ActivityDef): { x: number; z: number } {
    switch (activity.kind) {
        case 'speedZone':
        case 'driftZone': return { x: activity.path[0][0], z: activity.path[0][1] };
        case 'timeRun': return activity.gates[0];
        default: return activity;
    }
}

/** The nearer end, where it can be started from both. */
export function nearestStart(activity: ActivityDef, x: number, z: number): { x: number; z: number } {
    const start = startOf(activity);
    if ((activity.kind !== 'speedZone' && activity.kind !== 'driftZone') || activity.oneWay) return start;
    const [ex, ez] = activity.path[activity.path.length - 1];
    return Math.hypot(ex - x, ez - z) < Math.hypot(start.x - x, start.z - z) ? { x: ex, z: ez } : start;
}
