// Valibot schemas and deterministic collider builders for per-map discoveries,
// hero monuments/props, custom billboards/decals, and boost pads.
// Everything placed into SimWorld colliders uses exact arithmetic (toMillimetre
// and yawAxis) so client and server produce identical worldHash across engines.

import * as v from 'valibot';
import type { ColliderInput } from '../world/colliders.js';
import { Finite, Id, NonNegative, Positive, schemaErrors, type ParseResult } from './roadSchema.js';
import { toMillimetre, yawAxis, type OBox } from './structures.js';

export const HERO_PROP_MODELS = [
    // Hero Monuments (12)
    'lmf_forge_arch',
    'lmf_red_knopf',
    'lmf_jet_loop_reactor',
    'lmf_arcanum_tower',
    'lmf_selantis_arch',
    'lmf_theater_facade',
    'lmf_melodai_arch',
    'lmf_codex_monolith',
    'lmf_festival_stage',
    'lmf_sailboat_ijsselmeer',
    'lmf_alpine_chalet',
    'lmf_ski_gondola_pylon',
    // Easter-Egg Props (12)
    'prop_fi_toaster_shrine',
    'prop_kniffel_die',
    'prop_sudsblaster',
    'prop_nether_portal',
    'prop_stadtpin_marker',
    'prop_embedding_cube',
    'prop_oilbert_icons',
    'prop_jp_whirlpool_tent',
    'prop_win98_frame',
    'prop_vertical_frame_916',
    'prop_billboard_gantry',
    'prop_roadside_billboard'
] as const;
export type HeroPropModelId = typeof HERO_PROP_MODELS[number];

/** Horizontal XZ footprints of all 24 hero-prop GLBs (matches public/models/props/manifest.json). */
export const HERO_PROP_FOOTPRINTS: Readonly<Record<HeroPropModelId, { minX: number; maxX: number; minZ: number; maxZ: number }>> = {
    lmf_alpine_chalet: { minX: -7.414, maxX: 7.414, minZ: -5.9, maxZ: 6.6 },
    lmf_arcanum_tower: { minX: -4.574, maxX: 4.574, minZ: -4.558, maxZ: 4.809 },
    lmf_codex_monolith: { minX: -3.3, maxX: 7.325, minZ: -1.9, maxZ: 1.907 },
    lmf_festival_stage: { minX: -10.375, maxX: 10.375, minZ: -5.1, maxZ: 6.14 },
    lmf_forge_arch: { minX: -10.913, maxX: 10.913, minZ: -2.2, maxZ: 2.2 },
    lmf_jet_loop_reactor: { minX: -4.1, maxX: 4.1, minZ: -4.1, maxZ: 4.1 },
    lmf_melodai_arch: { minX: -8.25, maxX: 8.25, minZ: -2.405, maxZ: 2.405 },
    lmf_red_knopf: { minX: -3.479, maxX: 3.479, minZ: -3.3, maxZ: 3.3 },
    lmf_sailboat_ijsselmeer: { minX: -1.88, maxX: 1.88, minZ: -6.65, maxZ: 6.75 },
    lmf_selantis_arch: { minX: -8.9, maxX: 8.9, minZ: -2.3, maxZ: 2.764 },
    lmf_ski_gondola_pylon: { minX: -4.975, maxX: 4.3, minZ: -5.818, maxZ: 5.818 },
    lmf_theater_facade: { minX: -10.263, maxX: 10.263, minZ: -2.4, maxZ: 4.204 },
    prop_billboard_gantry: { minX: -8, maxX: 8, minZ: -1, maxZ: 2.081 },
    prop_embedding_cube: { minX: -3.485, maxX: 3.485, minZ: -3.188, maxZ: 3.188 },
    prop_fi_toaster_shrine: { minX: -1.7, maxX: 1.969, minZ: -1.1, maxZ: 1.1 },
    prop_jp_whirlpool_tent: { minX: -4.85, maxX: 4.85, minZ: -3.85, maxZ: 3.85 },
    prop_kniffel_die: { minX: -2.545, maxX: 2.545, minZ: -2.545, maxZ: 2.545 },
    prop_nether_portal: { minX: -4.97, maxX: 4.97, minZ: -0.925, maxZ: 0.925 },
    prop_oilbert_icons: { minX: -3.9, maxX: 3.9, minZ: -1.6, maxZ: 1.6 },
    prop_roadside_billboard: { minX: -4.45, maxX: 4.45, minZ: -1.433, maxZ: 1.567 },
    prop_stadtpin_marker: { minX: -3.27, maxX: 3.27, minZ: -3.25, maxZ: 3.25 },
    prop_sudsblaster: { minX: -1.8, maxX: 1.8, minZ: -1.8, maxZ: 4.416 },
    prop_vertical_frame_916: { minX: -3.775, maxX: 3.775, minZ: -1.924, maxZ: 1.2 },
    prop_win98_frame: { minX: -9.01, maxX: 9.01, minZ: -1.7, maxZ: 1.7 }
};

export const MODELS_WITH_BILLBOARD_FACE: ReadonlySet<HeroPropModelId> = new Set([
    'prop_roadside_billboard',
    'prop_billboard_gantry',
    'prop_win98_frame'
]);

/** Rotated horizontal footprint box of a HeroPropDef in world coordinates. */
export function heroPropFootprintBox(prop: HeroPropDef): OBox {
    const f = HERO_PROP_FOOTPRINTS[prop.model];
    const scale = prop.scale ?? 1;
    const [ux, uz] = yawAxis(prop.yaw);
    const cx = ((f.minX + f.maxX) / 2) * scale;
    const cz = ((f.minZ + f.maxZ) / 2) * scale;
    return {
        x: toMillimetre(prop.x + cx * uz + cz * ux),
        z: toMillimetre(prop.z - cx * ux + cz * uz),
        hw: toMillimetre(((f.maxX - f.minX) / 2) * scale),
        hd: toMillimetre(((f.maxZ - f.minZ) / 2) * scale),
        ux, uz
    };
}

/** Model and scale of the stand a standalone roadside/gantry billboard is drawn on. */
export function billboardStand(b: BillboardDef): { model: 'prop_billboard_gantry' | 'prop_roadside_billboard'; scale: number } {
    const gantry = b.kind === 'gantry';
    return {
        model: gantry ? 'prop_billboard_gantry' : 'prop_roadside_billboard',
        scale: Math.max(0.55, Math.min(1.6, b.width / (gantry ? 12 : 8)))
    };
}

/** Rotated horizontal footprint box of a standalone roadside/gantry billboard stand. */
export function billboardStandFootprintBox(b: BillboardDef): OBox {
    const { model, scale } = billboardStand(b);
    const f = HERO_PROP_FOOTPRINTS[model];
    const [ux, uz] = yawAxis(b.yaw);
    const cx = ((f.minX + f.maxX) / 2) * scale;
    const cz = ((f.minZ + f.maxZ) / 2) * scale;
    return {
        x: toMillimetre(b.x + cx * uz + cz * ux),
        z: toMillimetre(b.z - cx * ux + cz * uz),
        hw: toMillimetre(((f.maxX - f.minX) / 2) * scale),
        hd: toMillimetre(((f.maxZ - f.minZ) / 2) * scale),
        ux, uz
    };
}

/** Returns IDs of billboards paired onto heroProp billboard_face nodes or mounted high on arches. */
export function classifyMountedBillboards(
    heroProps: readonly HeroPropDef[],
    billboards: readonly BillboardDef[]
): { pairedIds: Set<string>; mountedOnArchIds: Set<string> } {
    const pairedPropIds = new Set<string>();
    const pairedIds = new Set<string>();
    const mountedOnArchIds = new Set<string>();
    for (const b of billboards) {
        if (b.kind === 'decal') continue;
        let matched: HeroPropDef | null = null;
        let bestDistSq = 16; // 4.0 m squared
        for (const p of heroProps) {
            const dx = p.x - b.x, dz = p.z - b.z;
            const d2 = dx * dx + dz * dz;
            if (d2 < bestDistSq && MODELS_WITH_BILLBOARD_FACE.has(p.model) && !pairedPropIds.has(p.id)) {
                bestDistSq = d2;
                matched = p;
            }
        }
        if (matched) {
            pairedPropIds.add(matched.id);
            pairedIds.add(b.id);
            continue;
        }
        if (b.kind === 'gantry' && (b.yOffset ?? 0) > 1.0) {
            const onMonument = heroProps.some(p => {
                if (MODELS_WITH_BILLBOARD_FACE.has(p.model)) return false;
                const dx = p.x - b.x, dz = p.z - b.z;
                return dx * dx + dz * dz < 9; // 3.0 m squared
            });
            if (onMonument) mountedOnArchIds.add(b.id);
        }
    }
    return { pairedIds, mountedOnArchIds };
}

export const BILLBOARD_TEXTURES = [
    // Signs & Posters (15)
    'sign_lmf_welcome',
    'sign_ppk_bulli',
    'sign_ppk_trio',
    'sign_kolpingtheater',
    'sign_oilbert_ad',
    'sign_win98_desktop',
    'sign_codex_widget',
    'sign_bands_marquee',
    'sign_reactor_safety',
    'sign_arcanum_note',
    'sign_voll_o_meter',
    'sign_selantis_poster',
    'sign_jp_poolparty',
    'sign_abseits_contact',
    'sign_werkzeugwand',
    // Ground Decals (5)
    'decal_saalplan_ag',
    'decal_bomberman_grid',
    'decal_sudoku_grid',
    'decal_geogames_map',
    'decal_kniffel_pips'
] as const;
export type BillboardTextureId = typeof BILLBOARD_TEXTURES[number];

export const DISCOVERY_ALLOYS = ['forge', 'web', 'games', 'ai', 'film', 'alpine', 'stunt', 'coastal'] as const;
export type DiscoveryAlloy = typeof DISCOVERY_ALLOYS[number];

export const REWARD_EFFECTS = ['sparks', 'confetti', 'bubbles', 'runes', 'music', 'laser', 'flash', 'shockwave'] as const;
export type RewardEffect = typeof REWARD_EFFECTS[number];

export const DiscoveryTriggerSchema = v.variant('kind', [
    v.strictObject({ kind: v.literal('proximity'), radius: Positive }),
    v.strictObject({ kind: v.literal('horn'), radius: Positive }),
    v.strictObject({
        kind: v.literal('park'),
        radius: Positive,
        holdSec: Positive,
        maxSpeed: v.optional(Positive)
    }),
    v.strictObject({
        kind: v.literal('airtime'),
        radius: Positive,
        minAirSec: Positive
    }),
    v.strictObject({
        kind: v.literal('speed'),
        radius: Positive,
        minSpeedKmh: Positive
    })
]);
export type DiscoveryTrigger = v.InferOutput<typeof DiscoveryTriggerSchema>;

export const DiscoveryDefSchema = v.strictObject({
    id: Id,
    title: v.pipe(v.string(), v.minLength(1)),
    subtitle: v.pipe(v.string(), v.minLength(1)),
    alloy: v.picklist(DISCOVERY_ALLOYS),
    projectRef: v.optional(v.string()),
    x: Finite,
    z: Finite,
    yOffset: v.optional(Finite),
    hint: v.pipe(v.string(), v.minLength(1)),
    codexEntry: v.pipe(v.string(), v.minLength(1)),
    toast: v.pipe(v.string(), v.minLength(1)),
    rewardEffect: v.picklist(REWARD_EFFECTS),
    trigger: DiscoveryTriggerSchema,
    heroPropId: v.optional(Id),
    secret: v.optional(v.boolean())
});
export type DiscoveryDef = v.InferOutput<typeof DiscoveryDefSchema>;

// JSON cannot encode Infinity, so top accepts a positive finite height or
// 'infinity' (omitted also defaults to Infinity when converting to ColliderInput).
const ColliderTopSchema = v.optional(v.union([Positive, v.literal('infinity')]));

export const HeroPropColliderSchema = v.variant('kind', [
    v.strictObject({
        kind: v.literal('circle'),
        r: Positive,
        top: ColliderTopSchema,
        dx: v.optional(Finite),
        dz: v.optional(Finite)
    }),
    v.strictObject({
        kind: v.literal('obox'),
        hw: Positive,
        hd: Positive,
        top: ColliderTopSchema,
        dx: v.optional(Finite),
        dz: v.optional(Finite)
    })
]);
export type HeroPropCollider = v.InferOutput<typeof HeroPropColliderSchema>;

export const HeroPropDefSchema = v.strictObject({
    id: Id,
    model: v.picklist(HERO_PROP_MODELS),
    x: Finite,
    z: Finite,
    yOffset: v.optional(Finite),
    yaw: Finite,
    scale: v.optional(Positive),
    collider: v.optional(HeroPropColliderSchema),
    colliders: v.optional(v.array(HeroPropColliderSchema)),
    discoveryId: v.optional(Id),
    // Footprint kept clear of procedural buildings & trees even when the prop is
    // drive-through (e.g. arches, portals, recessed pads)
    clearRadius: v.optional(Positive)
});
export type HeroPropDef = v.InferOutput<typeof HeroPropDefSchema>;

export const BillboardDefSchema = v.strictObject({
    id: Id,
    texture: v.picklist(BILLBOARD_TEXTURES),
    kind: v.picklist(['roadside', 'gantry', 'wall', 'decal']),
    x: Finite,
    z: Finite,
    yOffset: v.optional(Finite),
    yaw: Finite,
    width: Positive,
    height: Positive,
    emissive: v.optional(v.boolean()),
    discoveryId: v.optional(Id)
});
export type BillboardDef = v.InferOutput<typeof BillboardDefSchema>;

export const BoostPadDefSchema = v.strictObject({
    id: Id,
    x: Finite,
    z: Finite,
    yaw: Finite,
    width: Positive,
    length: Positive,
    impulseSpeed: Positive,
    boostFill: NonNegative,
    cooldownTicks: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1)))
});
export type BoostPadDef = v.InferOutput<typeof BoostPadDefSchema>;

export const DiscoveriesFileSchema = v.strictObject({
    format: v.literal('bulli-discoveries'),
    version: v.literal(1),
    mapId: Id,
    discoveries: v.array(DiscoveryDefSchema),
    heroProps: v.array(HeroPropDefSchema),
    billboards: v.array(BillboardDefSchema),
    boostPads: v.array(BoostPadDefSchema)
});
export type DiscoveriesFile = v.InferOutput<typeof DiscoveriesFileSchema>;

function checkUnique(kind: string, ids: readonly string[], errors: string[]): Set<string> {
    const seen = new Set<string>();
    for (const id of ids) {
        if (seen.has(id)) errors.push(`${kind} ${id}: duplicate id`);
        seen.add(id);
    }
    return seen;
}

export function parseDiscoveriesFile(value: unknown): ParseResult<DiscoveriesFile> {
    const parsed = v.safeParse(DiscoveriesFileSchema, value);
    if (!parsed.success) return { ok: false, errors: schemaErrors(parsed.issues) };
    const file = parsed.output;
    const errors: string[] = [];
    const discoveryIds = checkUnique('discovery', file.discoveries.map(d => d.id), errors);
    const propIds = checkUnique('heroProp', file.heroProps.map(p => p.id), errors);
    checkUnique('billboard', file.billboards.map(b => b.id), errors);
    checkUnique('boostPad', file.boostPads.map(b => b.id), errors);

    for (const d of file.discoveries) {
        if (d.heroPropId && !propIds.has(d.heroPropId)) {
            errors.push(`discovery ${d.id}: unknown heroPropId ${d.heroPropId}`);
        }
    }
    for (const p of file.heroProps) {
        if (p.discoveryId && !discoveryIds.has(p.discoveryId)) {
            errors.push(`heroProp ${p.id}: unknown discoveryId ${p.discoveryId}`);
        }
    }
    for (const b of file.billboards) {
        if (b.discoveryId && !discoveryIds.has(b.discoveryId)) {
            errors.push(`billboard ${b.id}: unknown discoveryId ${b.discoveryId}`);
        }
    }
    return errors.length ? { ok: false, errors } : { ok: true, value: file };
}

function resolveTop(top: number | 'infinity' | undefined): number {
    return top === undefined || top === 'infinity' ? Infinity : top;
}

/** Deterministic world colliders for a HeroPropDef (supports local offsets for arch pillars). */
export function heroPropColliders(prop: HeroPropDef): ColliderInput[] {
    const shapes: HeroPropCollider[] = [];
    if (prop.collider) shapes.push(prop.collider);
    if (prop.colliders) shapes.push(...prop.colliders);
    if (!shapes.length) return [];

    const scale = prop.scale ?? 1;
    const [ux, uz] = yawAxis(prop.yaw);
    // Local +x is right-handed perpendicular (uz, -ux), matching structures.ts
    const out: ColliderInput[] = [];
    for (const shape of shapes) {
        const dx = (shape.dx ?? 0) * scale;
        const dz = (shape.dz ?? 0) * scale;
        const x = toMillimetre(prop.x + dx * uz + dz * ux);
        const z = toMillimetre(prop.z - dx * ux + dz * uz);
        const top = resolveTop(shape.top);
        if (shape.kind === 'circle') {
            out.push({
                kind: 'circle', x, z,
                r: toMillimetre(shape.r * scale),
                top: top === Infinity ? Infinity : toMillimetre(top * scale)
            });
        } else {
            out.push({
                kind: 'obox', x, z,
                hw: toMillimetre(shape.hw * scale),
                hd: toMillimetre(shape.hd * scale),
                ux, uz,
                top: top === Infinity ? Infinity : toMillimetre(top * scale)
            });
        }
    }
    return out;
}

// The two legs of each stand in the model's own axes (m, measured on the
// GLBs, tests/tools/models/heroPropColliders.test.ts): concrete feet, posts and the
// struts behind them. Between them a car fits under the board.
const leg = (dx: number, dz: number, hw: number, hd: number, top: number): HeroPropCollider => ({ kind: 'obox', dx, dz, hw, hd, top });
export const STAND_LEGS: Readonly<Record<ReturnType<typeof billboardStand>['model'], readonly HeroPropCollider[]>> = {
    prop_roadside_billboard: [leg(-2.6, -0.55, 0.65, 1.35, 7.7), leg(2.6, -0.55, 0.65, 1.35, 7.7)],
    prop_billboard_gantry: [leg(-7.2, 0, 0.8, 1, 10.5), leg(7.2, 0, 0.8, 1, 10.5)]
};

/**
 * World colliders of the billboards standing on their own legs. Wall signs
 * and decals have none, signs on a hero prop or arch leave it to that.
 */
export function billboardColliders(heroProps: readonly HeroPropDef[], billboards: readonly BillboardDef[]): ColliderInput[] {
    const { pairedIds, mountedOnArchIds } = classifyMountedBillboards(heroProps, billboards);
    return billboards
        .filter(b => (b.kind === 'roadside' || b.kind === 'gantry') && !pairedIds.has(b.id) && !mountedOnArchIds.has(b.id))
        .flatMap(b => {
            const { model, scale } = billboardStand(b);
            return heroPropColliders({ id: b.id, model, x: b.x, z: b.z, yaw: b.yaw, scale, colliders: [...STAND_LEGS[model]] });
        });
}

/** Reserved keep-out boxes for a HeroPropDef so procedural buildings/trees never clip it. */
export function heroPropReservedBoxes(prop: HeroPropDef): OBox[] {
    const [ux, uz] = yawAxis(prop.yaw);
    const scale = prop.scale ?? 1;
    const boxes: OBox[] = [];
    if (prop.clearRadius !== undefined) {
        const r = toMillimetre(prop.clearRadius * scale);
        boxes.push({ x: toMillimetre(prop.x), z: toMillimetre(prop.z), hw: r, hd: r, ux, uz });
    }
    for (const c of heroPropColliders(prop)) {
        if (c.kind === 'circle') {
            boxes.push({ x: c.x, z: c.z, hw: c.r + 1, hd: c.r + 1, ux: 0, uz: 1 });
        } else if (c.kind === 'obox') {
            boxes.push({ x: c.x, z: c.z, hw: c.hw + 1, hd: c.hd + 1, ux: c.ux, uz: c.uz });
        }
    }
    return boxes;
}

// Extra clear corridor (m) kept in front of a billboard's face so trees never obscure it
export const BILLBOARD_FRONT_CLEAR = 8;

/** Reserved keep-out box for a roadside/gantry billboard so trees do not block its face. */
export function billboardReservedBox(b: BillboardDef): OBox {
    const [ux, uz] = yawAxis(b.yaw);
    if (b.kind === 'decal') {
        return { x: toMillimetre(b.x), z: toMillimetre(b.z), hw: toMillimetre(b.width / 2), hd: toMillimetre(b.height / 2), ux, uz };
    }
    // Back extends 2.5 m behind the sign; front extends 2.5 + BILLBOARD_FRONT_CLEAR m in front (+z)
    const back = 2.5;
    const front = 2.5 + BILLBOARD_FRONT_CLEAR;
    const shift = (front - back) / 2;
    return {
        x: toMillimetre(b.x + ux * shift),
        z: toMillimetre(b.z + uz * shift),
        hw: toMillimetre(b.width / 2 + 2.5),
        hd: toMillimetre((front + back) / 2),
        ux, uz
    };
}

/** Reserved keep-out box for a boost pad so trees/buildings do not obstruct approach/exit. */
export function boostPadReservedBox(pad: BoostPadDef): OBox {
    const [ux, uz] = yawAxis(pad.yaw);
    return {
        x: toMillimetre(pad.x), z: toMillimetre(pad.z),
        hw: toMillimetre(pad.width / 2 + 2),
        hd: toMillimetre(pad.length / 2 + 4),
        ux, uz
    };
}
