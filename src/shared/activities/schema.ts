// The activities of a map (docs/sim-v3-design.md, 4): what there is to do in
// Free Roam while driving past. activities.json stands next to the other map
// sources and names world coordinates only (no road edges), so a road that
// is split or renamed does not break it. The star thresholds are data too:
// scripts/activities-calibrate.ts proposes them from the current sim.
//
// Nothing in here is part of the sim world: an activity has no collider and
// does not enter the world hash.

import * as v from 'valibot';
import { Finite, Id, Point, Positive, schemaErrors, type ParseResult } from '../map/roadSchema.js';

const Name = v.pipe(v.string(), v.minLength(1), v.maxLength(28));

// The values for one, two and three stars. More is better, except for a time
export const StarsSchema = v.tuple([Positive, Positive, Positive]);
export type StarThresholds = v.InferOutput<typeof StarsSchema>;

const Path = v.pipe(v.array(Point), v.minLength(2));

// Speed at one line across the road, in both directions (km/h)
export const SpeedTrapSchema = v.strictObject({
    id: Id, kind: v.literal('speedTrap'), name: Name,
    x: Finite, z: Finite, yaw: Finite, width: Positive,
    stars: StarsSchema
});

// Average speed between the two ends of a stretch of road (km/h). It can be
// driven from either end, unless `oneWay` (a ramp or boost pad on it works in
// one direction only); leaving the corridor of `width` round the path ends it
export const SpeedZoneSchema = v.strictObject({
    id: Id, kind: v.literal('speedZone'), name: Name,
    path: Path, width: Positive, oneWay: v.optional(v.boolean()),
    stars: StarsSchema
});

// Drift points between the two ends of a stretch of road
export const DriftZoneSchema = v.strictObject({
    id: Id, kind: v.literal('driftZone'), name: Name,
    path: Path, width: Positive, oneWay: v.optional(v.boolean()),
    stars: StarsSchema
});

// Length of a flight (m) that takes off inside the box, heading along yaw
export const StuntJumpSchema = v.strictObject({
    id: Id, kind: v.literal('stuntJump'), name: Name,
    x: Finite, z: Finite, yaw: Finite, width: Positive, length: Positive,
    // The ramp of pois.json or map area it belongs to; without one it is a crest
    ramp: v.optional(Id),
    // The shortest flight (m) that makes it over the gap: no star below it
    clear: v.optional(Positive),
    stars: StarsSchema
});

// Time through the gates in order (s, fewer is better); the first gate starts it
export const TimeRunSchema = v.strictObject({
    id: Id, kind: v.literal('timeRun'), name: Name,
    gates: v.pipe(v.array(v.strictObject({ x: Finite, z: Finite, yaw: Finite, width: Positive })), v.minLength(2)),
    stars: StarsSchema
});

export const ActivitySchema = v.variant('kind', [
    SpeedTrapSchema, SpeedZoneSchema, DriftZoneSchema, StuntJumpSchema, TimeRunSchema
]);
export type ActivityDef = v.InferOutput<typeof ActivitySchema>;
export type ActivityKind = ActivityDef['kind'];
export type SpeedTrapDef = v.InferOutput<typeof SpeedTrapSchema>;
export type SpeedZoneDef = v.InferOutput<typeof SpeedZoneSchema>;
export type DriftZoneDef = v.InferOutput<typeof DriftZoneSchema>;
export type StuntJumpDef = v.InferOutput<typeof StuntJumpSchema>;
export type TimeRunDef = v.InferOutput<typeof TimeRunSchema>;

export const ACTIVITY_KINDS = ['speedTrap', 'speedZone', 'driftZone', 'stuntJump', 'timeRun'] as const satisfies readonly ActivityKind[];

// A plywood board to drive through; `yaw` is the side its face looks to
export const SmashSignSchema = v.strictObject({ id: Id, x: Finite, z: Finite, yaw: Finite });
export type SmashSignDef = v.InferOutput<typeof SmashSignSchema>;

// A hidden piece to pick up
export const CollectibleSchema = v.strictObject({ id: Id, x: Finite, z: Finite });
export type CollectibleDef = v.InferOutput<typeof CollectibleSchema>;

export const ActivitiesFileSchema = v.strictObject({
    format: v.literal('bulli-activities'),
    version: v.literal(1),
    mapId: Id,
    activities: v.array(ActivitySchema),
    signs: v.array(SmashSignSchema),
    collectibles: v.array(CollectibleSchema)
});
export type ActivitiesFile = v.InferOutput<typeof ActivitiesFileSchema>;

/** The activities of a map as MapData carries them. */
export type MapActivities = Pick<ActivitiesFile, 'activities' | 'signs' | 'collectibles'>;

export const NO_ACTIVITIES: MapActivities = { activities: [], signs: [], collectibles: [] };

/** True when a smaller value is the better one. */
export function lowerIsBetter(kind: ActivityKind): boolean {
    return kind === 'timeRun';
}

export function parseActivitiesFile(value: unknown): ParseResult<ActivitiesFile> {
    const parsed = v.safeParse(ActivitiesFileSchema, value);
    if (!parsed.success) return { ok: false, errors: schemaErrors(parsed.issues) };
    const file = parsed.output;
    const errors: string[] = [];
    // One name space: the stored progress keeps them in one record per map
    const seen = new Set<string>();
    for (const { id } of [...file.activities, ...file.signs, ...file.collectibles]) {
        if (seen.has(id)) errors.push(`activity ${id}: duplicate id`);
        seen.add(id);
    }
    for (const activity of file.activities) {
        const [one, two, three] = activity.stars;
        const rising = lowerIsBetter(activity.kind) ? one > two && two > three : one < two && two < three;
        if (!rising) errors.push(`activity ${activity.id}: every star must be harder than the one before`);
        if (activity.kind === 'stuntJump' && activity.clear !== undefined && one < activity.clear) errors.push(`activity ${activity.id}: a star for a flight that falls short`);
    }
    return errors.length ? { ok: false, errors } : { ok: true, value: file };
}
