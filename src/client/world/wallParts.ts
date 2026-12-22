import { numberWindows } from '../render/kitGlass.js';
import { SIDE_WINDOW, UPPER_FLOOR, GROUND_FLOOR, WALL_SIDE } from '../render/kitWalls.js';
import type { KitGeometry } from './kit.js';
import { wallHeight, type Fitting, type WallFace, type WallPlan } from './wallPlan.js';

// Models of what hangs on the walls of downtown (wallPlan.ts): boxes and
// flat pictures on the kit's own atlas, in the frame of the building, so
// they are merged into its cell and drawn with it - no bytes to load, no
// draw call. Three levels like the kit's pieces: all of it up close, without
// the fine bars and brackets at LOD1 (what phones draw up close), the shapes
// that show from afar at LOD2.

// Cells of the kit's atlas (tools/models/buildings/atlas.json, the test
// compares them): the palette's colours by place, decals as [x, y, w, h] in
// texels of 2048, 8 of them padding on each side
const ATLAS = 2048, PAD = 8;
export const PALETTE_AT = { x: 1536, y: 1536, cell: 64, columns: 8 };
export const PALETTE = {
    trim_white: 0, trim_cream: 1, bronze: 3, steel_dark: 4, galvanized: 5, rust: 7, concrete: 8, wood_grey: 10, lamp_warm: 13, iron: 16, paint_green: 24
} as const;
export const DECALS = {
    win_sash: [0, 1536, 256, 256], win_blind: [256, 1536, 256, 256], door_steel: [512, 1792, 256, 256]
} as const;
type Colour = keyof typeof PALETTE;
type Vec3 = readonly [number, number, number];

// Faces of a box: right, left, up, down, out (away from the wall)
type Faces = string;
const ALL = 'rludo';
// Undersides and what faces the wall get less of the sky
const SHADE = { r: 0.94, l: 0.94, u: 1.0, d: 0.55, o: 1.0, i: 0.6 } as const;

class Shapes {
    private readonly positions: number[] = [];
    private readonly normals: number[] = [];
    private readonly uvs: number[] = [];
    private readonly colors: number[] = [];
    private readonly index: number[] = [];

    /** `place`: from wall coordinates (right, up, out) to the building's frame; `turn`: the same for directions. */
    constructor(private readonly place: (p: Vec3) => Vec3, private readonly turn: (d: Vec3) => Vec3) {}

    private quad(corners: readonly Vec3[], normal: Vec3, uv: readonly (readonly [number, number])[], tint: number): void {
        const start = this.positions.length / 3;
        const n = this.turn(normal);
        corners.forEach((corner, i) => {
            this.positions.push(...this.place(corner));
            this.normals.push(...n);
            this.uvs.push(...uv[i]);
            this.colors.push(tint, tint, tint);
        });
        this.index.push(start, start + 1, start + 2, start, start + 2, start + 3);
    }

    private static flat(colour: Colour): [number, number] {
        const i = PALETTE[colour], { x, y, cell, columns } = PALETTE_AT;
        return [(x + (i % columns + 0.5) * cell) / ATLAS, (y + (Math.floor(i / columns) + 0.5) * cell) / ATLAS];
    }

    /** A box from (x0, y0, z0) to (x1, y1, z1); `tint` scales its colour. */
    box(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, colour: Colour, faces: Faces = ALL, tint = 1): void {
        const uv = Shapes.flat(colour), uvs = [uv, uv, uv, uv];
        const face = (name: keyof typeof SHADE, normal: Vec3, ...corners: Vec3[]) => {
            if (faces.includes(name)) this.quad(corners, normal, uvs, tint * SHADE[name]);
        };
        face('o', [0, 0, 1], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]);
        face('i', [0, 0, -1], [x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0]);
        face('r', [1, 0, 0], [x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1]);
        face('l', [-1, 0, 0], [x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]);
        face('u', [0, 1, 0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0]);
        face('d', [0, -1, 0], [x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]);
    }

    /** A bar along x that climbs from (x0, y0) to (x1, y1), `h` high and from z0 to z1 deep. */
    slope(x0: number, y0: number, x1: number, y1: number, h: number, z0: number, z1: number, colour: Colour, faces: Faces = 'udoi', tint = 1): void {
        if (x1 < x0) { this.slope(x1, y1, x0, y0, h, z0, z1, colour, faces, tint); return; }
        const uv = Shapes.flat(colour), uvs = [uv, uv, uv, uv];
        const length = Math.hypot(x1 - x0, y1 - y0), up: Vec3 = [-(y1 - y0) / length, (x1 - x0) / length, 0], down: Vec3 = [-up[0], -up[1], 0];
        if (faces.includes('o')) this.quad([[x0, y0, z1], [x1, y1, z1], [x1, y1 + h, z1], [x0, y0 + h, z1]], [0, 0, 1], uvs, tint);
        if (faces.includes('i')) this.quad([[x1, y1, z0], [x0, y0, z0], [x0, y0 + h, z0], [x1, y1 + h, z0]], [0, 0, -1], uvs, tint * SHADE.i);
        if (faces.includes('u')) this.quad([[x0, y0 + h, z1], [x1, y1 + h, z1], [x1, y1 + h, z0], [x0, y0 + h, z0]], up, uvs, tint);
        if (faces.includes('d')) this.quad([[x0, y0, z0], [x1, y1, z0], [x1, y1, z1], [x0, y0, z1]], down, uvs, tint * SHADE.d);
    }

    /** A picture of the atlas, flat on the wall at `z`. */
    picture(x0: number, y0: number, x1: number, y1: number, z: number, decal: keyof typeof DECALS, tint = 1): void {
        const [x, y, w, h] = DECALS[decal];
        const u0 = (x + PAD) / ATLAS, u1 = (x + w - PAD) / ATLAS, v0 = (y + PAD) / ATLAS, v1 = (y + h - PAD) / ATLAS;
        this.quad([[x0, y0, z], [x1, y0, z], [x1, y1, z], [x0, y1, z]], [0, 0, 1], [[u0, v1], [u1, v1], [u1, v0], [u0, v0]], tint);
    }

    geometry(): KitGeometry {
        return {
            positions: Float32Array.from(this.positions), normals: Float32Array.from(this.normals),
            uvs: Float32Array.from(this.uvs), colors: Float32Array.from(this.colors), index: Uint32Array.from(this.index)
        };
    }
}

type Trim = { trim: Colour; lod: number };

function sill(s: Shapes, x: number, y: number, { trim, lod }: Trim, lintel: boolean, height: number = SIDE_WINDOW.height): void {
    if (lod > 1) return;
    const w = SIDE_WINDOW.width / 2;
    s.box(x - w - 0.1, y - 0.1, 0, x + w + 0.1, y, 0.09, trim, lod ? 'uo' : ALL);
    if (lintel) s.box(x - w - 0.1, y + height, 0, x + w + 0.1, y + height + 0.22, 0.05, trim, lod ? 'o' : 'rldo');
}

function window(s: Shapes, x: number, y: number, blind: boolean, t: Trim): void {
    const w = SIDE_WINDOW.width / 2, h = SIDE_WINDOW.height;
    s.picture(x - w, y, x + w, y + h, 0.02, blind ? 'win_blind' : 'win_sash');
    if (t.lod === 0) {
        // The wall's edge round it, so the pane lies behind something
        s.box(x - w - 0.07, y, 0, x - w, y + h, 0.06, t.trim, 'rlo', 0.92);
        s.box(x + w, y, 0, x + w + 0.07, y + h, 0.06, t.trim, 'rlo', 0.92);
    }
    sill(s, x, y, t, true);
}

function cooler(s: Shapes, x: number, y: number, lod: number): void {
    if (lod > 1) return;
    s.box(x - 0.33, y + 0.02, -0.1, x + 0.33, y + 0.44, 0.4, 'galvanized', ALL, 0.86);
    s.box(x - 0.27, y + 0.08, 0.38, x + 0.27, y + 0.38, 0.405, 'steel_dark', 'o', 0.8);
    if (lod) return;
    for (const side of [-0.26, 0.24]) s.box(x + side, y - 0.26, 0, x + side + 0.03, y + 0.02, 0.05, 'iron', 'rlo');
    s.slope(x - 0.26, y - 0.02, x + 0.27, y - 0.02, 0.03, 0.05, 0.36, 'iron', 'do');
}

function pipe(s: Shapes, x: number, top: number, lod: number, colour: Colour): void {
    const r = 0.06;
    if (lod > 1) { s.box(x - r, 0.1, 0.02, x + r, top, 0.13, colour, 'o', 0.85); return; }
    s.box(x - r, 0.12, 0.02, x + r, top, 0.14, colour, 'rlo', 0.85);
    // Rainwater head under the roof's outlet, shoe at the foot
    s.box(x - 0.17, top - 0.05, 0, x + 0.17, top + 0.28, 0.24, colour, ALL, 0.85);
    s.box(x - 0.05, top + 0.3, -0.02, x + 0.13, top + 0.46, 0.012, 'rust', 'o', 0.35);
    if (lod) return;
    s.box(x - r, 0.04, 0.02, x + r, 0.16, 0.3, colour, 'rluo', 0.8);
    for (let y = 1.2; y < top - 0.5; y += 2.3) s.box(x - 0.1, y, 0, x + 0.1, y + 0.05, 0.155, 'iron', ALL);
}

function duct(s: Shapes, x: number, top: number, lod: number): void {
    const w = 0.24, foot = 2.95;
    s.box(x - w, foot, 0.1, x + w, top, 0.5, 'galvanized', lod > 1 ? 'rlo' : ALL, 0.8);
    s.box(x - w - 0.06, top + 0.12, 0.02, x + w + 0.06, top + 0.2, 0.58, 'galvanized', lod > 1 ? 'uo' : ALL, 0.7);
    if (lod > 1) return;
    // Out of the wall at its foot
    s.box(x - w, foot, 0, x + w, foot + 0.45, 0.1, 'galvanized', 'rlud', 0.75);
    if (lod) return;
    for (const side of [-1, 1]) s.box(x + side * w - 0.02, top, 0.28, x + side * w + 0.02, top + 0.12, 0.32, 'iron', 'rlo');
    for (let y = foot + 1.1; y < top - 0.6; y += 1.9) s.box(x - w - 0.03, y, 0, x + w + 0.03, y + 0.06, 0.53, 'steel_dark', ALL, 0.8);
}

function meters(s: Shapes, x: number, lod: number): void {
    if (lod > 1) return;
    s.box(x - 0.55, 0.95, 0, x - 0.08, 1.75, 0.15, 'steel_dark', 'rluo', 1.3);
    for (const [i, at] of [0.08, 0.36].entries()) {
        s.box(x + at, 1.1 + i * 0.04, 0, x + at + 0.22, 1.5 + i * 0.04, 0.12, 'galvanized', 'rluo', 0.8);
        if (!lod) s.box(x + at + 0.05, 1.27 + i * 0.04, 0.1, x + at + 0.17, 1.42 + i * 0.04, 0.14, 'steel_dark', 'rluo', 0.7);
    }
    s.box(x - 0.34, 1.75, 0, x - 0.29, 4.3, 0.06, 'galvanized', 'rlo', 0.75);
    if (lod) return;
    s.box(x + 0.17, 1.5, 0, x + 0.21, 2.6, 0.05, 'galvanized', 'rlo', 0.75);
    s.box(x - 0.29, 2.56, 0, x + 0.21, 2.6, 0.05, 'galvanized', 'udo', 0.75);
}

function door(s: Shapes, x: number, { trim, lod }: Trim): void {
    s.picture(x - 0.5, 0.06, x + 0.5, 2.2, 0.02, 'door_steel');
    if (lod > 1) return;
    s.box(x - 0.58, 0, 0, x - 0.5, 2.2, 0.07, trim, 'rlo', 0.7);
    s.box(x + 0.5, 0, 0, x + 0.58, 2.2, 0.07, trim, 'rlo', 0.7);
    s.box(x - 0.58, 2.2, 0, x + 0.58, 2.32, 0.07, trim, 'rldo', 0.75);
    // A lamp under a tin hood
    s.box(x - 0.12, 2.62, 0, x + 0.12, 2.68, 0.3, 'steel_dark');
    s.box(x - 0.05, 2.54, 0.14, x + 0.05, 2.62, 0.24, 'lamp_warm', lod ? 'do' : 'rldo');
    s.box(x - 0.58, 0, 0, x + 0.58, 0.06, 0.14, 'concrete', 'uo', 0.7);
}

const LANDING = { half: 1.55, deep: 1.05, rail: 1.0 };
function escape(s: Shapes, x: number, floors: number, ladder: 1 | -1, top: number, lod: number, colour: Colour): void {
    const { half, deep, rail } = LANDING, bar = 0.022;
    const level = (floor: number) => GROUND_FLOOR + UPPER_FLOOR * floor + 0.42;
    for (let floor = 0; floor < floors; floor++) {
        const y = level(floor);
        if (lod) s.box(x - half, y - 0.05, 0.02, x + half, y, deep, colour, lod > 1 ? 'udo' : ALL, 0.85);
        else {
            // Slats, so the sky shows between them from below
            for (let k = 0; k < 6; k++) s.box(x - half, y - 0.03, 0.06 + k * 0.17, x + half, y, 0.06 + k * 0.17 + 0.09, colour, 'ud', 0.85);
            for (const side of [-half, -0.02, half - 0.04]) s.box(x + side, y - 0.09, 0, x + side + 0.04, y - 0.03, deep, colour, 'rld', 0.85);
            s.box(x - half, y - 0.09, deep - 0.03, x + half, y + 0.01, deep, colour, 'udoi', 0.95);
        }
        // Brackets to the wall
        if (lod < 2) for (const side of [-half + 0.1, half - 0.14]) s.box(x + side, y - 0.75, 0, x + side + 0.04, y - 0.05, 0.05, colour, 'rlo');
        for (const h of lod > 1 ? [rail] : [rail, 0.52]) {
            s.box(x - half, y + h - 0.035, deep - 0.035, x + half, y + h, deep, colour, lod > 1 ? 'oi' : 'udoi');
            if (lod < 2) for (const side of [-half, half - 0.035]) s.box(x + side, y + h - 0.035, 0, x + side + 0.035, y + h, deep, colour, lod ? 'rl' : 'rlud');
        }
        if (lod < 2) for (const side of [-half, -half / 3, half / 3 - 0.04, half - 0.04]) s.box(x + side, y, deep - 0.04, x + side + 0.04, y + rail, deep, colour, 'rloi');
        if (!lod) {
            for (let k = 1; k < 18; k++) if (k % 6) s.box(x - half + k * (2 * half / 18), y, deep - 0.03, x - half + k * (2 * half / 18) + bar, y + rail - 0.03, deep - 0.01, colour, 'oi', 0.9);
        }
        // Stairs up to the next landing, along the outer half
        if (floor + 1 < floors) {
            const x0 = x - 1.15 * ladder, x1 = x + 1.15 * ladder, up = level(floor + 1);
            for (const z of [0.5, 0.96]) s.slope(x0, y - 0.1, x1, up - 0.12, 0.14, z, z + 0.04, colour, lod > 1 ? 'oi' : 'udoi');
            if (lod < 2) {
                const steps = lod ? 6 : 11;
                for (let k = 1; k < steps; k++) {
                    const cx = x0 + (x1 - x0) * k / steps, cy = y + (up - y) * k / steps;
                    s.box(cx - 0.11, cy - 0.03, 0.54, cx + 0.11, cy, 0.96, colour, 'ud', 0.95);
                }
                s.slope(x0, y + 0.75, x1, up + 0.75, 0.035, 0.97, 1.0, colour, 'udoi');
            }
        }
    }
    // Ladders: to the roof, and one hung up above the street
    const rungs = (at: number, y0: number, y1: number, z: number) => {
        for (const side of [-0.21, 0.18]) s.box(at + side, y0, z, at + side + 0.03, y1, z + 0.04, colour, lod ? 'oi' : 'rloi');
        if (lod < 2) for (let y = y0 + 0.2; y < y1 - 0.1; y += lod ? 0.6 : 0.32) s.box(at - 0.18, y, z + 0.005, at + 0.18, y + 0.025, z + 0.03, colour, 'oi', 0.95);
    };
    rungs(x + (half - 0.32) * ladder, level(floors - 1), top + 0.85, 0.12);
    rungs(x - (half - 0.32) * ladder, 2.75, level(0) + 0.1, deep - 0.1);
}

const IRONS: readonly Colour[] = ['iron', 'steel_dark', 'rust'];
const PIPES: readonly Colour[] = ['galvanized', 'wood_grey', 'bronze', 'paint_green'];

function draw(s: Shapes, fitting: Fitting, face: WallFace, plan: WallPlan, lod: number): void {
    const t: Trim = { trim: plan.trim === 'stone' ? 'concrete' : 'trim_cream', lod };
    const pick = <T>(of: readonly T[]): T => of[(face.look.seed + face.side + plan.floors) % of.length];
    switch (fitting.kind) {
        case 'sill': sill(s, fitting.at, fitting.y, t, !fitting.arched, face.side === WALL_SIDE.rear ? 1.3 : SIDE_WINDOW.height); break;
        case 'window': window(s, fitting.at, fitting.y, fitting.blind, t); break;
        case 'cooler': cooler(s, fitting.at, fitting.y, lod); break;
        case 'pipe': pipe(s, fitting.at, fitting.top, lod, pick(PIPES)); break;
        case 'duct': duct(s, fitting.at, fitting.top, lod); break;
        case 'meters': meters(s, fitting.at, lod); break;
        case 'door': door(s, fitting.at, t); break;
        case 'escape': escape(s, fitting.at, fitting.floors, fitting.ladder, wallHeight(plan.floors), lod, pick(IRONS)); break;
    }
}

/** The fittings of one building's walls at a level of detail, in the building's frame (null: none). */
export function wallParts(plan: WallPlan, lod: number): KitGeometry | null {
    const { footprint: foot } = plan;
    const parts: KitGeometry[] = [];
    for (const face of plan.faces) {
        if (!face.fittings.length) continue;
        const [place, turn]: ((v: Vec3) => Vec3)[] = face.side === WALL_SIDE.right
            ? [([x, y, z]) => [foot.maxX + z, y, -x], ([x, y, z]) => [z, y, -x]]
            : face.side === WALL_SIDE.left
                ? [([x, y, z]) => [foot.minX - z, y, x], ([x, y, z]) => [-z, y, x]]
                : [([x, y, z]) => [foot.maxX - x, y, foot.minZ - z], ([x, y, z]) => [-x, y, -z]];
        const shapes = new Shapes(place, turn);
        for (const fitting of face.fittings) draw(shapes, fitting, face, plan, lod);
        const geometry = shapes.geometry();
        if (geometry.index.length) parts.push(geometry);
    }
    if (!parts.length) return null;
    const count = parts.reduce((sum, p) => sum + p.positions.length / 3, 0);
    const out: KitGeometry = {
        positions: new Float32Array(count * 3), normals: new Float32Array(count * 3), uvs: new Float32Array(count * 2), colors: new Float32Array(count * 3),
        index: new Uint32Array(parts.reduce((sum, p) => sum + p.index.length, 0))
    };
    let v = 0, i = 0;
    for (const p of parts) {
        out.positions.set(p.positions, v * 3);
        out.normals.set(p.normals, v * 3);
        out.uvs.set(p.uvs, v * 2);
        out.colors.set(p.colors, v * 3);
        for (const corner of p.index) out.index[i++] = v + corner;
        v += p.positions.length / 3;
    }
    // Their panes light up on their own at night, like the kit's
    numberWindows(out);
    return out;
}
