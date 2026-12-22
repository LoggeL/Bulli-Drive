import { hashMix, hashString, hashUnit } from '../../shared/map/buildings.js';
import type { BuildingLot } from '../../shared/map/buildings.js';
import { KIT_FOOTPRINTS } from '../../shared/map/structures.js';
import {
    GROUND_FLOOR, PARAPET, SIDE_WINDOW, SIGN_HIGH, SIGN_LOW, UPPER_FLOOR, WALL_BASE, WALL_KIND, WALL_SEEDS, WALL_SIDE, WALL_SIGNS,
    type WallLook
} from '../render/kitWalls.js';

// What hangs and stands on the side and rear walls of downtown, and how each
// wall looks (render/kitWalls.ts). The kit's houses have a front; their
// other walls are bare, and at a gap in the row, at a corner or above a lower
// neighbour they show. Every wall that shows gets a look and some fittings,
// drawn by lot from the lot's place in its row, so a wall is the same on
// every device. Looks only: nothing here is a collider, and nothing reaches
// further out than 15 cm below 2.6 m.
// Pure: no scene (the fittings' models are in wallParts.ts).

/** Styles of the downtown pieces that are plastered (the others are brick all round). */
const BRICK_PIECES = ['downtown_b3_f2_a', 'downtown_b3_f2_corner', 'downtown_b6_f3_corner'];

export type Fitting =
    // Sill and lintel of a window the house has (arched ones: the sill)
    | { kind: 'sill'; at: number; y: number; arched: boolean }
    // A window or one with its blind down, on a fire wall
    | { kind: 'window'; at: number; y: number; blind: boolean }
    // An air conditioner in the lower half of a window, `width` and sill of the window
    | { kind: 'cooler'; at: number; y: number }
    // Down from the roof's gutter
    | { kind: 'pipe'; at: number; top: number }
    // A kitchen's exhaust over the roof
    | { kind: 'duct'; at: number; top: number }
    | { kind: 'meters'; at: number }
    | { kind: 'door'; at: number }
    // Landings at the upper floors, stairs between, ladders to the roof and down
    | { kind: 'escape'; at: number; floors: number; ladder: 1 | -1 };

export interface WallFace {
    side: number;
    look: WallLook;
    fittings: Fitting[];
}

export interface WallPlan {
    floors: number;
    footprint: { minX: number; maxX: number; minZ: number; maxZ: number };
    // Tint of the trims: the plaster's light one, or stone on brick
    trim: 'cream' | 'stone';
    // Only the walls that show
    faces: WallFace[];
}

const DOWNTOWN = /^(?:downtown|revival)_b\d_f(\d)/;

/** Storeys of a downtown piece, 0 for every other piece. */
export function downtownFloors(piece: string): number {
    return Number(DOWNTOWN.exec(piece)?.[1] ?? 0);
}

/** Height of a downtown piece's walls, up to the parapet's edge (m). */
export function wallHeight(floors: number): number {
    return GROUND_FLOOR + UPPER_FLOOR * (floors - 1) + PARAPET;
}

interface Placed extends BuildingLot { y: number }

// How high the neighbours stand before a wall: samples along it
interface Outlook {
    // Meters along the wall from its start, and the highest neighbour there above this lot's ground, close by and 2.2 m out
    samples: { at: number; close: number; out: number }[];
}

const SAMPLE_STEP = 0.5;
// Which series of the dice's numbers. This one paints the wall beside the
// spawn at Bulli Bay's plaza, the first thing a new player sees
const SERIES = 1270;
// Coordinates along a wall as in kitWalls.ts: growing to the right of who looks at it
function wallFrame(lot: Placed, side: number): { start: number; length: number; point: (at: number, out: number) => [number, number] } {
    const foot = KIT_FOOTPRINTS[lot.piece];
    const world = (x: number, z: number): [number, number] => [lot.x + x * lot.uz + z * lot.ux, lot.z - x * lot.ux + z * lot.uz];
    const depth = foot.maxZ - foot.minZ;
    if (side === WALL_SIDE.right) return { start: 0, length: depth, point: (at, out) => world(foot.maxX + out, -at) };
    if (side === WALL_SIDE.left) return { start: -depth, length: depth, point: (at, out) => world(foot.minX - out, at) };
    return { start: 0, length: foot.maxX - foot.minX, point: (at, out) => world(foot.maxX - at, foot.minZ - out) };
}

function outlook(lot: Placed, side: number, near: readonly Placed[]): Outlook {
    const frame = wallFrame(lot, side);
    const height = (x: number, z: number) => {
        let top = -Infinity;
        for (const other of near) {
            const foot = KIT_FOOTPRINTS[other.piece];
            const dx = x - other.x, dz = z - other.z;
            const lx = dx * other.uz - dz * other.ux, lz = dx * other.ux + dz * other.uz;
            if (lx <= foot.minX || lx >= foot.maxX || lz <= foot.minZ || lz >= foot.maxZ) continue;
            const floors = downtownFloors(other.piece);
            top = Math.max(top, other.y - lot.y + (floors ? wallHeight(floors) : foot.height));
        }
        return top;
    };
    const samples: Outlook['samples'] = [];
    for (let s = SAMPLE_STEP / 2; s < frame.length; s += SAMPLE_STEP) {
        const at = frame.start + s;
        samples.push({ at, close: height(...frame.point(at, 0.5)), out: height(...frame.point(at, 2.2)) });
    }
    return { samples };
}

// The plan's dice: the same lot gives the same numbers
class Dice {
    private n = 0;
    constructor(private readonly seed: number) {}
    next(): number { return hashUnit(hashMix(this.seed, ++this.n)); }
    chance(p: number): boolean { return this.next() < p; }
    pick(n: number): number { return Math.floor(this.next() * n); }
}

/** Highest neighbour before the stretch from..to of a wall (m above the lot's ground). */
function screen(view: Outlook, from: number, to: number, out = false): number {
    let top = -Infinity;
    for (const s of view.samples) if (s.at > from - 0.5 && s.at < to + 0.5) top = Math.max(top, out ? Math.max(s.close, s.out) : s.close);
    return top;
}

function planFace(lot: Placed, side: number, view: Outlook, floors: number, backBase: number, frontBase: number): WallFace | null {
    const top = wallHeight(floors);
    const length = view.samples.length * SAMPLE_STEP;
    // Not a hand's breadth of it over the neighbour: nobody will see it
    if (view.samples.every(s => s.close > top - 0.4)) return null;
    const dice = new Dice(hashMix(hashString(`${lot.edge}/${lot.side}/${lot.index}`), side + SERIES));
    const corner = lot.piece.endsWith('_corner'), rear = side === WALL_SIDE.rear;
    const kind = rear ? WALL_KIND.rear : corner ? WALL_KIND.corner : WALL_KIND.party;
    const base = kind === WALL_KIND.corner ? frontBase : backBase;
    // Along the wall from the front; on the left side that runs to the left
    const mirror = side === WALL_SIDE.left ? -1 : 1;
    const clear = (at: number, half: number, y: number, out = false) => screen(view, at - half, at + half, out) < y;
    const fittings: Fitting[] = [];

    // ---- A painted sign: beside the shop window of a corner house, high up on a fire wall
    let sign = 0, signFrom = Infinity, signTo = -Infinity;
    if (!rear) {
        const box = corner ? SIGN_LOW : SIGN_HIGH;
        const bottom = corner ? SIGN_LOW.bottom : top - SIGN_HIGH.top - SIGN_HIGH.height;
        const [a, b] = mirror > 0 ? [box.from, box.from + box.width] : [-box.from - box.width, -box.from];
        if (box.from + box.width < length - 0.6 && bottom > 0.4 && screen(view, a, b) < bottom && dice.chance(corner ? 0.5 : 0.8)) {
            sign = 1 + dice.pick(WALL_SIGNS);
            [signFrom, signTo] = [box.from, box.from + box.width];
        }
    }
    const underSign = (s: number, half: number, low: boolean) => sign > 0 && low === corner && s + half > signFrom - 0.1 && s - half < signTo + 0.1;

    // ---- Windows of the upper floors, by columns; one of them for the fire escape
    const columns: number[] = [];
    if (rear) for (let s = 2; s < length; s += 4) columns.push(s);
    // As many as the kit gives a corner house's side (downtown.py, side_openings)
    else for (let i = 0; i < Math.floor((length - 1.5) / SIDE_WINDOW.step); i++) columns.push(SIDE_WINDOW.first + SIDE_WINDOW.step * i);
    // The rear wall is measured from its other end (its tiles do not start there)
    const along = (s: number) => (rear ? s : s * mirror);
    const sillOf = (floor: number) => GROUND_FLOOR + UPPER_FLOOR * (floor - 1) + SIDE_WINDOW.sill + (rear ? 0.2 : 0);
    let escape = -1;
    if (floors > 1 && dice.chance(rear ? 0.4 : corner ? 0.34 : 0.45)) {
        const free = columns.filter((s, i) => (rear || i > 0) && s + 1.9 < length && s > 1.9 && !underSign(s, 1.7, false) && clear(along(s), 1.8, 2.4, true));
        if (free.length) {
            escape = free[dice.pick(free.length)];
            fittings.push({ kind: 'escape', at: along(escape), floors: floors - 1, ladder: dice.chance(0.5) ? 1 : -1 });
        }
    }
    for (let floor = 1; floor < floors; floor++) {
        const y = sillOf(floor);
        for (const s of columns) {
            if (!clear(along(s), 0.7, y) || underSign(s, 0.7, false)) continue;
            const escaped = Math.abs(s - escape) < 0.1;
            // A fire wall has few windows, let in later; behind the landings there is one
            const own = kind !== WALL_KIND.party;
            if (!own && !dice.chance(0.3) && !escaped) continue;
            if (own) fittings.push({ kind: 'sill', at: along(s), y, arched: !rear && lot.piece.includes('mission') });
            else fittings.push({ kind: 'window', at: along(s), y, blind: dice.chance(0.4) });
            if (!escaped && Math.abs(s - escape) > 2 && dice.chance(rear ? 0.34 : 0.2)) fittings.push({ kind: 'cooler', at: along(s), y });
        }
    }

    // ---- Between the windows and at the far end: pipes, a duct, and at the ground a door and the meters
    const taken: [number, number][] = [];
    const fits = (s: number, half: number, y: number) => clear(along(s), half, y)
        && taken.every(([a, b]) => s + half < a || s - half > b) && Math.abs(s - escape) > 1.8 + half && !underSign(s, half, true) && !underSign(s, half, false);
    const take = (s: number, half: number) => taken.push([s - half, s + half]);
    const pipe = rear ? 0.35 : length - 0.45;
    if (fits(pipe, 0.2, 0) && dice.chance(0.85)) {
        take(pipe, 0.2);
        fittings.push({ kind: 'pipe', at: along(pipe), top: top - PARAPET - 0.1 });
    }
    // Middles of the gaps between the columns of windows
    const gaps = columns.map(s => s + (rear ? 2 : SIDE_WINDOW.step / 2)).filter(s => s < length - 1);
    if (gaps.length && dice.chance(rear ? 0.5 : kind === WALL_KIND.party ? 0.35 : 0.16)) {
        const s = gaps[gaps.length - 1 - dice.pick(Math.min(2, gaps.length))];
        if (fits(s, 0.3, 2.6)) {
            take(s, 0.3);
            fittings.push({ kind: 'duct', at: along(s), top: top + 0.9 });
        }
    }
    // Doors of the houses' rears are in the kit
    if (!rear && dice.chance(corner ? 0.55 : 0.4)) {
        const free = gaps.filter(s => s > 4.6 && fits(s, 0.75, 0));
        if (free.length) {
            const s = free[dice.pick(free.length)];
            take(s, 0.75);
            fittings.push({ kind: 'door', at: along(s) });
        }
    }
    if (dice.chance(rear ? 0.7 : 0.4)) {
        const free = [...gaps, length - 1.3].filter(s => (rear ? s < length - 3 : s > 4.6) && fits(s, 0.6, 0));
        if (free.length) {
            const s = free[free.length - 1];
            take(s, 0.6);
            fittings.push({ kind: 'meters', at: along(s) });
        }
    }
    return { side, look: { kind, base, sign, seed: dice.pick(WALL_SEEDS) }, fittings };
}

/** What the walls of the downtown buildings look like: per lot (by its place in the list), only where a wall shows. */
export function planWalls(lots: readonly BuildingLot[], ground: (x: number, z: number) => number): Map<number, WallPlan> {
    const placed: Placed[] = lots.map(lot => ({ ...lot, y: ground(lot.x, lot.z) }));
    const plans = new Map<number, WallPlan>();
    placed.forEach((lot, i) => {
        const floors = downtownFloors(lot.piece);
        if (!floors) return;
        const footprint = KIT_FOOTPRINTS[lot.piece];
        const near = placed.filter(other => other !== lot && Math.abs(other.x - lot.x) < 45 && Math.abs(other.z - lot.z) < 45);
        const dice = new Dice(hashMix(hashString(`${lot.edge}/${lot.side}/${lot.index}`), 0));
        const brick = BRICK_PIECES.includes(lot.piece);
        // Behind the front the plaster was spared, or it is coming off
        const backBase = brick ? (dice.chance(0.3) ? WALL_BASE.painted : WALL_BASE.brick)
            : [WALL_BASE.peeling, WALL_BASE.painted, WALL_BASE.painted, WALL_BASE.brick, WALL_BASE.brick][dice.pick(5)];
        const frontBase = brick ? WALL_BASE.brick : dice.chance(0.6) ? WALL_BASE.peeling : WALL_BASE.painted;
        const faces = [WALL_SIDE.right, WALL_SIDE.left, WALL_SIDE.rear]
            .map(side => planFace(lot, side, outlook(lot, side, near), floors, backBase, frontBase))
            .filter(face => face !== null);
        if (faces.length) plans.set(i, { floors, footprint, trim: brick ? 'stone' : 'cream', faces });
    });
    return plans;
}
