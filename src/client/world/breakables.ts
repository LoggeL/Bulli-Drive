import * as THREE from 'three';
import type { PartHost } from './chunkedInstances.js';

// What gives way to a car (docs/sim-v3-design.md, 5): fences, mailboxes,
// pallets, sunshades and nets have no collider, so the sim drives through
// them. Here they break. Only a look: every client works it out for itself
// from the cars it draws, nothing of it reaches the sim or the server.
//
// An item stands until a car's body touches it. Above BREAK_SPEED it comes
// apart and flies, below it tips over. Its pieces are sticks: two ends
// joined by a fixed length, which fall, bounce, are pushed out of the cars'
// bodies and come to rest lying flat on the ground. They sink into the
// ground after a while, and the item stands again a minute later, when
// nobody sees it come back.
//
// The pieces are loose copies in the meshes the standing ones are drawn
// with (PartHost), so nothing here costs a draw call. Found through a grid;
// nothing is allocated per frame.

/** Slower than this (m/s) a car tips things over instead of breaking them. */
export const BREAK_SPEED = 3;
/** Things stand again after this long (s), long after their pieces are gone ... */
export const RETURN_S = 60;
/** ... out of the picture, or at least this far from the camera (m). */
export const RETURN_FAR = 180;
/** Pieces lie this long before they sink into the ground (s). */
export const LIE_S = 9;

// Pieces at once
export const PIECES = { desktop: 96, mobile: 56, software: 32 } as const;

const CELL = 8;
const GRAVITY = 9.81;
const STEP_S = 1 / 60;
const MAX_STEPS = 4;
const BOUNCE = 0.32;
// Sliding wood digs into the ground (m/s²), and a hard landing takes this share of its way
const FRICTION = 15;
const LANDING = 0.35;
// Struck again later than this (s) a piece goes under the car, not ahead of it
const THROWN_S = 0.6;
// Off the ground a piece hops up at this speed at most (m/s), and its ends
// move at this speed at most against each other
const HOP = 2.6;
const SPIN = 8;
// Under a car's body (m)
const CLEARANCE = 0.24;
// Pieces keep this far off its sides and its roof (m)
const SKIN = 0.06;
const SINK_S = 1.6;
// Farther from the camera than this nobody sees the pieces fly (m)
const PIECES_WITHIN = 160;
// Things that came back this many per frame at most, looked at in turn
const LOOK_PER_FRAME = 48;
// A bush rustles again after (s)
const RUSTLE_S = 1.5;

type Vec3 = readonly [number, number, number];

export type BreakableKind = 'post' | 'rail' | 'mailbox' | 'pallet' | 'sunshade' | 'net' | 'bush';

interface Style {
    // The ends of its long axis in its own frame, the lower one first
    foot: Vec3;
    head: Vec3;
    // Half its thickness at both ends (m), lying on its flat side and on its edge
    flat: readonly [number, number];
    edge: readonly [number, number];
    // Its own axis that points up once it lies flat (0 = x, 1 = y, 2 = z); square: any of its four sides will do
    up: 0 | 1 | 2;
    square: boolean;
    // Share of the weight at the foot
    footShare: number;
    // Its foot holds in the ground: against a slow car, or always
    rooted: 'slow' | 'always' | 'never';
    // Breaks in two where it is hit (its own x axis runs along it from 0 to 1)
    splits: boolean;
}

const STYLES: Record<Exclude<BreakableKind, 'bush'>, Style> = {
    post: { foot: [0, -0.05, 0], head: [0, 1.25, 0], flat: [0.06, 0.06], edge: [0.085, 0.085], up: 0, square: true, footShare: 0.5, rooted: 'slow', splits: false },
    rail: { foot: [0, 0, 0], head: [1, 0, 0], flat: [0.025, 0.025], edge: [0.05, 0.05], up: 2, square: false, footShare: 0.5, rooted: 'never', splits: true },
    mailbox: { foot: [0, 0, 0], head: [0, 1.3, 0], flat: [0.05, 0.13], edge: [0.05, 0.24], up: 0, square: false, footShare: 0.25, rooted: 'slow', splits: false },
    pallet: { foot: [-0.6, 0.075, 0], head: [0.6, 0.075, 0], flat: [0.075, 0.075], edge: [0.5, 0.5], up: 1, square: false, footShare: 0.5, rooted: 'never', splits: false },
    sunshade: { foot: [0, 0, 0], head: [0, 2.2, 0], flat: [0.03, 1.1], edge: [0.03, 1.1], up: 0, square: true, footShare: 0.4, rooted: 'slow', splits: false },
    net: { foot: [0, 0, 0], head: [0, 2.46, 0], flat: [0.05, 0.05], edge: [0.05, 0.05], up: 2, square: false, footShare: 0.5, rooted: 'always', splits: false }
};

/** A car as the breakables see it: the middle of its body on the ground (m), its velocity and its size. */
export interface BreakerCar {
    x: number; y: number; z: number; yaw: number;
    vx: number; vz: number;
    halfLength: number; halfWidth: number; height: number;
    own: boolean;
}

/** What add() takes: where a thing stands and how it is drawn. */
export interface BreakableSpec {
    kind: BreakableKind;
    // Its line on the ground from a to b (the same point twice for a post), its half width, its foot and its top (m)
    ax: number; az: number;
    bx: number; bz: number;
    radius: number;
    y: number;
    top: number;
    // Where it is drawn (bushes only rustle)
    host?: PartHost;
    part?: number;
    // Drawn elsewhere too, moved along with it
    also?: { host: PartHost; part: number };
    // What must stand before it can come back (a rail's posts)
    needs?: readonly BreakableItem[];
}

export interface BreakableItem extends BreakableSpec {
    gone: boolean;
    // When it broke or last rustled (s of the breakables' own clock)
    since: number;
}

/** A thing was hit. Reused: read it at once. */
export interface BreakEvent {
    kind: BreakableKind;
    x: number; y: number; z: number;
    // Velocity and speed of the car (m/s)
    vx: number; vz: number;
    speed: number;
    // Broken, not just tipped over
    broken: boolean;
    own: boolean;
}

interface Piece {
    item: BreakableItem | null;
    style: Style;
    // Taken in this order: the oldest makes room
    order: number;
    // The share of the item's length it is (rails)
    from: number; to: number;
    rooted: boolean;
    length: number;
    // Both ends, their velocities
    px: number; py: number; pz: number;
    qx: number; qy: number; qz: number;
    ux: number; uy: number; uz: number;
    vx: number; vy: number; vz: number;
    // Its foot when it stood, and how it has turned since
    x0: number; y0: number; z0: number;
    readonly turn: THREE.Quaternion;
    // From foot to head, as `turn` has it
    readonly axis: THREE.Vector3;
    // The axis that ends up on top, when it stood
    readonly up: THREE.Vector3;
    roll: number;
    // No end gets faster than this (m/s)
    limit: number;
    age: number;
    calm: number;
    // Lying still for this long (s), -1 = still moving
    rest: number;
    sink: number;
}

const _m = new THREE.Matrix4();
const _piece = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _old = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _up = new THREE.Vector3();
const _want = new THREE.Vector3();
const _cross = new THREE.Vector3();
const _view = new THREE.Matrix4();
const _sphere = new THREE.Sphere();
const _hit = { t: 0 };

function emptyPiece(): Piece {
    return {
        item: null, style: STYLES.post, order: 0, from: 0, to: 1, rooted: false, length: 1,
        px: 0, py: 0, pz: 0, qx: 0, qy: 0, qz: 0, ux: 0, uy: 0, uz: 0, vx: 0, vy: 0, vz: 0,
        x0: 0, y0: 0, z0: 0, turn: new THREE.Quaternion(), axis: new THREE.Vector3(), up: new THREE.Vector3(),
        roll: 0, limit: 0, age: 0, calm: 0, rest: -1, sink: 0
    };
}

/**
 * Whether the line of an item, `radius` wide, lies under a car's body whose
 * middle is at (x, z); then _hit.t is where along the line (0 at a, 1 at b).
 */
function under(item: BreakableItem, car: BreakerCar, x: number, z: number): boolean {
    const fx = Math.sin(car.yaw), fz = Math.cos(car.yaw);
    const ax = item.ax - x, az = item.az - z, dx = item.bx - item.ax, dz = item.bz - item.az;
    // Along the car and to its left
    const along = ax * fx + az * fz, side = ax * fz - az * fx;
    const dAlong = dx * fx + dz * fz, dSide = dx * fz - dz * fx;
    let from = 0, to = 1;
    for (let k = 0; k < 2; k++) {
        const at = k ? side : along, d = k ? dSide : dAlong, half = (k ? car.halfWidth : car.halfLength) + item.radius;
        if (Math.abs(d) < 1e-6) {
            if (Math.abs(at) > half) return false;
            continue;
        }
        const one = (-half - at) / d, two = (half - at) / d;
        from = Math.max(from, Math.min(one, two));
        to = Math.min(to, Math.max(one, two));
        if (from > to) return false;
    }
    _hit.t = (from + to) / 2;
    return true;
}

export class Breakables {
    readonly items: BreakableItem[] = [];
    /** The items that do not stand (tests, e2e hook). */
    readonly gone: BreakableItem[] = [];
    private readonly pieces: Piece[];
    private readonly hosts: PartHost[] = [];
    // Items of cell c: cellItems[cellStart[c]] up to cellStart[c + 1]
    private cellStart = new Int32Array(1);
    private cellItems = new Int32Array(0);
    private originX = 0;
    private originZ = 0;
    private cols = 0;
    private rows = 0;
    private time = 0;
    private orders = 0;
    private flying = 0;
    private next = 0;
    // The pieces changed since the hosts got them
    private moved = false;
    private readonly frustum = new THREE.Frustum();
    private readonly event: BreakEvent = { kind: 'post', x: 0, y: 0, z: 0, vx: 0, vz: 0, speed: 0, broken: false, own: false };
    /** Called for everything a car hits. */
    onBreak: ((event: Readonly<BreakEvent>) => void) | null = null;

    constructor(private readonly ground: (x: number, z: number) => number, pieces: number, private readonly random: () => number = Math.random) {
        this.pieces = Array.from({ length: pieces }, emptyPiece);
    }

    /** Pieces flying or lying about now. */
    get loose(): number {
        return this.flying;
    }

    add(spec: BreakableSpec): BreakableItem {
        const item: BreakableItem = { ...spec, gone: false, since: -Infinity };
        this.items.push(item);
        for (const host of [spec.host, spec.also?.host]) if (host && !this.hosts.includes(host)) this.hosts.push(host);
        return item;
    }

    /** Sorts the items into the grid, once all are added. */
    seal(): void {
        if (!this.items.length) return;
        let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
        for (const item of this.items) {
            minX = Math.min(minX, item.ax - item.radius, item.bx - item.radius);
            minZ = Math.min(minZ, item.az - item.radius, item.bz - item.radius);
            maxX = Math.max(maxX, item.ax + item.radius, item.bx + item.radius);
            maxZ = Math.max(maxZ, item.az + item.radius, item.bz + item.radius);
        }
        this.originX = minX;
        this.originZ = minZ;
        this.cols = Math.floor((maxX - minX) / CELL) + 1;
        this.rows = Math.floor((maxZ - minZ) / CELL) + 1;
        this.cellStart = new Int32Array(this.cols * this.rows + 1);
        const visit = (item: BreakableItem, into: (cell: number) => void) => {
            const i0 = this.col(Math.min(item.ax, item.bx) - item.radius), i1 = this.col(Math.max(item.ax, item.bx) + item.radius);
            const j0 = this.row(Math.min(item.az, item.bz) - item.radius), j1 = this.row(Math.max(item.az, item.bz) + item.radius);
            for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) into(j * this.cols + i);
        };
        for (const item of this.items) visit(item, cell => { this.cellStart[cell + 1]++; });
        for (let c = 0; c < this.cols * this.rows; c++) this.cellStart[c + 1] += this.cellStart[c];
        this.cellItems = new Int32Array(this.cellStart[this.cols * this.rows]);
        const next = this.cellStart.slice();
        this.items.forEach((item, n) => visit(item, cell => { this.cellItems[next[cell]++] = n; }));
    }

    private col(x: number): number {
        return Math.min(this.cols - 1, Math.max(0, Math.floor((x - this.originX) / CELL)));
    }

    private row(z: number): number {
        return Math.min(this.rows - 1, Math.max(0, Math.floor((z - this.originZ) / CELL)));
    }

    /** One frame with the first `count` of the cars, seen through `camera`. */
    update(dt: number, cars: readonly BreakerCar[], count: number, camera: THREE.Camera): void {
        if (!this.items.length) return;
        this.time += dt;
        const eye = camera.position;
        for (let c = 0; c < count; c++) this.hitBy(cars[c], dt, eye);
        if (!this.gone.length && !this.flying) return;

        this.frustum.setFromProjectionMatrix(_view.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
        if (this.flying) this.movePieces(dt, cars, count);
        if (this.moved) this.listPieces();
        this.bringBack(cars, count, eye);
    }

    // ---- What a car hits ----

    private hitBy(car: BreakerCar, dt: number, eye: THREE.Vector3): void {
        const speed = Math.hypot(car.vx, car.vz);
        // Its way since the last frame, looked at every half metre
        const way = Math.min(speed * dt, 4);
        const steps = Math.ceil(way / 0.5);
        const reach = Math.hypot(car.halfLength, car.halfWidth) + way;
        if (car.x + reach < this.originX || car.z + reach < this.originZ
            || car.x - reach > this.originX + this.cols * CELL || car.z - reach > this.originZ + this.rows * CELL) return;
        const i0 = this.col(car.x - reach), i1 = this.col(car.x + reach), j0 = this.row(car.z - reach), j1 = this.row(car.z + reach);
        for (let j = j0; j <= j1; j++) {
            for (let i = i0; i <= i1; i++) {
                const cell = j * this.cols + i;
                for (let k = this.cellStart[cell]; k < this.cellStart[cell + 1]; k++) {
                    const item = this.items[this.cellItems[k]];
                    if (item.gone || car.y + CLEARANCE > item.top || car.y + car.height < item.y) continue;
                    for (let n = steps; n >= 0; n--) {
                        const back = steps ? way * n / steps / Math.max(speed, 1e-6) : 0;
                        if (!under(item, car, car.x - car.vx * back, car.z - car.vz * back)) continue;
                        this.hit(item, car, speed, _hit.t, eye);
                        break;
                    }
                }
            }
        }
    }

    private hit(item: BreakableItem, car: BreakerCar, speed: number, t: number, eye: THREE.Vector3): void {
        const broken = speed > BREAK_SPEED;
        if (item.kind === 'bush') {
            const again = this.time - item.since > RUSTLE_S;
            // Noted as long as the car is in it
            if (broken) item.since = this.time;
            if (!broken || !again) return;
        }
        const event = this.event;
        event.kind = item.kind;
        event.x = item.ax + (item.bx - item.ax) * t;
        event.z = item.az + (item.bz - item.az) * t;
        event.y = (item.y + item.top) / 2;
        event.vx = car.vx;
        event.vz = car.vz;
        event.speed = speed;
        event.broken = broken;
        event.own = car.own;
        if (item.kind !== 'bush') this.takeApart(item, STYLES[item.kind], car, speed, t, eye);
        this.onBreak?.(event);
    }

    private takeApart(item: BreakableItem, style: Style, car: BreakerCar, speed: number, t: number, eye: THREE.Vector3): void {
        item.gone = true;
        item.since = this.time;
        this.gone.push(item);
        this.setAway(item, true);
        if ((item.ax - eye.x) ** 2 + (item.az - eye.z) ** 2 > PIECES_WITHIN ** 2) return;
        if (!style.splits || speed <= BREAK_SPEED) {
            // What stands in the ground falls over ahead of a slow car; a fast one takes its foot away
            this.breakOff(item, style, car, speed, 0, 1, style.rooted === 'slow' && speed < 10 ? 1 : 0);
            return;
        }
        // Across where it was hit, and hard hits break what is left once more
        const cuts = 1 + (this.random() < speed / 22 ? 1 : 0) + (this.random() < speed / 40 ? 1 : 0);
        let from = 0;
        for (let n = 1; n <= cuts + 1; n++) {
            const cut = n > cuts ? 1 : Math.min(1, Math.max(from + 0.12, t + (n - (cuts + 1) / 2) * 0.32 + (this.random() - 0.5) * 0.2));
            if (cut - from > 0.08) this.breakOff(item, style, car, speed, from, cut, cut <= t ? 1 : 0);
            from = Math.max(from, cut);
        }
    }

    // A piece from `from` to `to` along the item; `struck`: where on the piece the car hit it (0 its foot, 1 its head)
    private breakOff(item: BreakableItem, style: Style, car: BreakerCar, speed: number, from: number, to: number, struck: number): void {
        const piece = this.freePiece();
        const between = (a: number, b: number) => a + this.random() * (b - a);
        const broken = speed > BREAK_SPEED;
        piece.item = item;
        piece.style = style;
        piece.order = ++this.orders;
        piece.from = from;
        piece.to = to;
        piece.rooted = style.rooted === 'always' || (style.rooted === 'slow' && !broken);
        this.standing(piece, item.host!, item.part!, _m);
        _old.fromArray(style.foot as [number, number, number]).applyMatrix4(_m);
        _dir.fromArray(style.head as [number, number, number]).applyMatrix4(_m);
        piece.px = piece.x0 = _old.x; piece.py = piece.y0 = _old.y; piece.pz = piece.z0 = _old.z;
        piece.qx = _dir.x; piece.qy = _dir.y; piece.qz = _dir.z;
        piece.length = _old.distanceTo(_dir);
        piece.up.setFromMatrixColumn(_m, style.up).normalize();
        piece.turn.identity();
        piece.axis.subVectors(_dir, _old).normalize();
        piece.age = piece.calm = piece.sink = 0;
        piece.rest = -1;
        piece.limit = speed * 1.15 + 4;

        if (piece.rooted) {
            piece.ux = piece.uy = piece.uz = 0;
            piece.vx = car.vx; piece.vy = 0; piece.vz = car.vz;
            piece.roll = 0;
        } else {
            // To the side it stands on, seen from the car, the harder the hit the farther
            const force = Math.min(1, speed / 22);
            const mx = (piece.px + piece.qx) / 2 - car.x, mz = (piece.pz + piece.qz) / 2 - car.z;
            const fx = Math.sin(car.yaw), fz = Math.cos(car.yaw);
            const side = Math.max(-1, Math.min(1, (mx * fz - mz * fx) / car.halfWidth + between(-0.35, 0.35)));
            const out = broken ? side * between(1.5, 6.5) * (0.3 + 0.7 * force) : side * 0.3;
            const lift = broken ? between(1, 2.4) * Math.min(1, 0.25 + 1.5 * force) + between(0, 3.6) * force : 0;
            const carry = broken ? between(0.25, 0.95) : 1;
            // The end that was struck runs ahead, the other one stays behind
            const lag = !broken ? 1 : style.rooted === 'slow' && struck > 0.5 ? between(0.05, 0.3) : between(0.4, 0.95);
            const foot = struck < 0.5 ? 1 : lag, head = struck < 0.5 ? lag : 1;
            piece.ux = (car.vx * carry + fz * out) * foot;
            piece.uz = (car.vz * carry - fx * out) * foot;
            piece.uy = lift * between(0.1, 1.5);
            piece.vx = (car.vx * carry + fz * out) * head;
            piece.vz = (car.vz * carry - fx * out) * head;
            piece.vy = lift * between(0.1, 1.5);
            piece.roll = broken ? between(-7, 7) * (0.3 + force) : 0;
        }
        this.flying++;
        this.moved = true;
    }

    private freePiece(): Piece {
        let oldest = this.pieces[0];
        for (const piece of this.pieces) {
            if (!piece.item) return piece;
            if (piece.order < oldest.order) oldest = piece;
        }
        this.dropPiece(oldest);
        return oldest;
    }

    private dropPiece(piece: Piece): void {
        piece.item = null;
        this.flying--;
        this.moved = true;
    }

    // Where the piece was drawn when its item stood
    private standing(piece: Piece, host: PartHost, part: number, out: THREE.Matrix4): void {
        host.matrixOf(part, out);
        const { from, to } = piece;
        if (from === 0 && to === 1) return;
        const e = out.elements;
        for (let k = 0; k < 3; k++) {
            e[12 + k] += e[k] * from;
            e[k] *= to - from;
        }
    }

    // ---- The pieces ----

    private movePieces(dt: number, cars: readonly BreakerCar[], count: number): void {
        const steps = Math.min(MAX_STEPS, Math.max(1, Math.ceil(dt / STEP_S - 0.01)));
        const h = Math.min(dt / steps, 1 / 30);
        for (const piece of this.pieces) {
            if (!piece.item) continue;
            piece.age += dt;
            if (piece.rest < 0) {
                for (let n = 0; n < steps; n++) this.step(piece, h, cars, count);
                this.moved = true;
            } else {
                piece.rest += dt;
                // What lies high is run over and pushed on
                if (piece.style.flat[1] > CLEARANCE / 2) {
                    for (let c = 0; c < count; c++) {
                        if (this.reaches(cars[c], piece) && this.pushOut(piece, cars[c])) {
                            piece.rest = -1;
                            piece.calm = 0;
                        }
                    }
                }
            }
            if (piece.rest > LIE_S || piece.age > LIE_S * 2.5) {
                piece.sink += dt / SINK_S;
                this.moved = true;
                if (piece.sink >= 1) this.dropPiece(piece);
            } else if (piece.rest > 3 && !this.seen((piece.px + piece.qx) / 2, piece.py, (piece.pz + piece.qz) / 2, piece.length / 2 + 0.5)) this.dropPiece(piece);
        }
    }

    private reaches(car: BreakerCar, piece: Piece): boolean {
        const reach = car.halfLength + car.halfWidth + piece.length;
        return Math.abs(car.x - piece.px) < reach && Math.abs(car.z - piece.pz) < reach;
    }

    private step(piece: Piece, dt: number, cars: readonly BreakerCar[], count: number): void {
        for (let c = 0; c < count; c++) if (this.reaches(cars[c], piece)) this.pushOut(piece, cars[c]);
        const { style, rooted, length } = piece;
        this.follow(piece);

        // How far it is turned out of its flat side decides how high it lies
        const lying = this.untwist(piece);
        const flat = Math.abs(Math.cos(lying)), edge = Math.abs(Math.sin(lying));
        const footHigh = style.flat[0] * flat + style.edge[0] * edge, headHigh = style.flat[1] * flat + style.edge[1] * edge;

        piece.uy -= GRAVITY * dt;
        piece.vy -= GRAVITY * dt;
        let px = piece.px, py = piece.py, pz = piece.pz;
        if (!rooted) { px += piece.ux * dt; py += piece.uy * dt; pz += piece.uz * dt; }
        let qx = piece.qx + piece.vx * dt, qy = piece.qy + piece.vy * dt, qz = piece.qz + piece.vz * dt;
        const footGround = rooted ? -Infinity : this.ground(px, pz) + footHigh, headGround = this.ground(qx, qz) + headHigh;
        const footFall = piece.uy, headFall = piece.vy;
        const footPull = rooted ? 0 : 1 - style.footShare, headPull = rooted ? 1 : style.footShare;
        let footDown = false, headDown = false;
        for (let k = 0; k < 3; k++) {
            if (py < footGround) { py = footGround; footDown = true; }
            if (qy < headGround) { qy = headGround; headDown = true; }
            const dx = qx - px, dy = qy - py, dz = qz - pz;
            const d = Math.max(1e-6, Math.sqrt(dx * dx + dy * dy + dz * dz)), off = (d - length) / d;
            px += dx * off * footPull; py += dy * off * footPull; pz += dz * off * footPull;
            qx -= dx * off * headPull; qy -= dy * off * headPull; qz -= dz * off * headPull;
        }

        piece.ux = (px - piece.px) / dt; piece.uy = (py - piece.py) / dt; piece.uz = (pz - piece.pz) / dt;
        piece.vx = (qx - piece.qx) / dt; piece.vy = (qy - piece.qy) / dt; piece.vz = (qz - piece.qz) / dt;
        if (footDown) {
            const slide = Math.hypot(piece.ux, piece.uz);
            let kept = slide > 1e-6 ? Math.max(0, 1 - FRICTION * dt / slide) : 0;
            if (footFall < -1) { piece.uy = -footFall * BOUNCE; kept *= 1 - LANDING; }
            piece.ux *= kept; piece.uz *= kept;
        }
        if (headDown) {
            const slide = Math.hypot(piece.vx, piece.vz);
            let kept = slide > 1e-6 ? Math.max(0, 1 - FRICTION * dt / slide) : 0;
            if (headFall < -1) { piece.vy = -headFall * BOUNCE; kept *= 1 - LANDING; }
            piece.vx *= kept; piece.vz *= kept;
        }
        if (footDown || headDown) {
            // A spinning post must not catapult itself off the ground
            piece.uy = Math.min(piece.uy, HOP);
            piece.vy = Math.min(piece.vy, HOP);
        }
        this.limitSpeed(piece);
        piece.px = px; piece.py = py; piece.pz = pz;
        piece.qx = qx; piece.qy = qy; piece.qz = qz;

        this.follow(piece);
        // It rolls about its axis: free in the air, onto its flat side on the ground
        const down = footDown || headDown;
        if (down) piece.roll = -lying * 9;
        if (piece.roll) piece.turn.premultiply(_q.setFromAxisAngle(piece.axis, piece.roll * dt)).normalize();

        const fastest = Math.max(piece.ux * piece.ux + piece.uy * piece.uy + piece.uz * piece.uz, piece.vx * piece.vx + piece.vy * piece.vy + piece.vz * piece.vz);
        piece.calm = headDown && (rooted || footDown) && fastest < 0.09 && edge < 0.06 ? piece.calm + dt : 0;
        if (piece.calm > 0.2) piece.rest = 0;
    }

    // Turns the piece to where its ends are now
    private follow(piece: Piece): void {
        _dir.set(piece.qx - piece.px, piece.qy - piece.py, piece.qz - piece.pz).normalize();
        piece.turn.premultiply(_q.setFromUnitVectors(piece.axis, _dir)).normalize();
        piece.axis.copy(_dir);
    }

    private limitSpeed(piece: Piece): void {
        const foot = Math.hypot(piece.ux, piece.uy, piece.uz), head = Math.hypot(piece.vx, piece.vy, piece.vz);
        if (foot > piece.limit) {
            const f = piece.limit / foot;
            piece.ux *= f; piece.uy *= f; piece.uz *= f;
        }
        if (head > piece.limit) {
            const f = piece.limit / head;
            piece.vx *= f; piece.vy *= f; piece.vz *= f;
        }
        const dx = piece.vx - piece.ux, dy = piece.vy - piece.uy, dz = piece.vz - piece.uz, spin = Math.hypot(dx, dy, dz);
        if (spin > SPIN && !piece.rooted) {
            const f = (1 - SPIN / spin) / 2;
            piece.ux += dx * f; piece.uy += dy * f; piece.uz += dz * f;
            piece.vx -= dx * f; piece.vy -= dy * f; piece.vz -= dz * f;
        }
    }

    // How far the piece is rolled about its axis out of lying flat (rad); 0 while it stands upright
    private untwist(piece: Piece): number {
        const { axis } = piece;
        _want.set(0, 1, 0).addScaledVector(axis, -axis.y);
        if (_want.lengthSq() < 0.05) return 0;
        _up.copy(piece.up).applyQuaternion(piece.turn);
        const angle = Math.atan2(_cross.crossVectors(_want, _up).dot(axis), _up.dot(_want));
        const step = piece.style.square ? Math.PI / 2 : Math.PI;
        return angle - step * Math.round(angle / step);
    }

    // Moves the piece out of the car's body, on the shortest way, and lets it run ahead of it
    private pushOut(piece: Piece, car: BreakerCar): boolean {
        const fx = Math.sin(car.yaw), fz = Math.cos(car.yaw);
        const carAlong = car.vx * fx + car.vz * fz, carSide = car.vx * fz - car.vz * fx;
        let pushed = false;
        const samples = piece.length > 1.6 ? 6 : 3;
        for (let n = 0; n <= samples; n++) {
            const t = n / samples;
            if (piece.rooted && t < 0.3) continue;
            const x = piece.px + (piece.qx - piece.px) * t - car.x, z = piece.pz + (piece.qz - piece.pz) * t - car.z;
            const y = piece.py + (piece.qy - piece.py) * t - car.y;
            const along = x * fx + z * fz, side = x * fz - z * fx;
            // The end the car drives with
            const nose = carAlong < -0.5 ? -1 : 1;
            const toNose = car.halfLength + SKIN - nose * along, toTail = car.halfLength + SKIN + nose * along;
            const beside = car.halfWidth + SKIN - Math.abs(side), above = car.height + SKIN - y, below = y - CLEARANCE;
            if (toNose <= 0 || toTail <= 0 || beside <= 0 || above <= 0 || below <= 0) continue;
            pushed = true;
            // Over the roof and down to the ground go easier than along with the car
            let nx = nose * fx, ny = 0, nz = nose * fz, depth = toNose, speed = Math.abs(carAlong) + 0.6, thrown = !piece.rooted && Math.abs(carAlong) > BREAK_SPEED;
            if (toTail < depth) { nx = -nx; nz = -nz; depth = toTail; speed = 0.3 - Math.abs(carAlong); thrown = false; }
            if (beside < depth) {
                const left = side < 0 ? -1 : 1;
                nx = left * fz; nz = -left * fx;
                depth = beside;
                speed = left * carSide + 0.8;
                thrown = false;
            }
            if (above * 0.6 < depth) { nx = nz = 0; ny = 1; depth = above; speed = 0.8; thrown = false; }
            if (below * (piece.age > THROWN_S ? 0.25 : 1) < depth) { nx = nz = 0; ny = -1; depth = below; speed = 0.5; thrown = false; }
            // Nothing rides along on the nose: up and off to the side
            if (thrown) {
                const left = side < 0 ? -1 : 1, drift = (piece.ux + piece.vx) / 2 * fz - (piece.uz + piece.vz) / 2 * fx;
                const more = left * Math.max(0, 4 + left * (carSide - drift));
                piece.ux += fz * more; piece.uz -= fx * more;
                piece.vx += fz * more; piece.vz -= fx * more;
                piece.uy = Math.max(piece.uy, 1 + t); piece.vy = Math.max(piece.vy, 2 - t);
            }
            const foot = piece.rooted ? 0 : 1 - t, head = piece.rooted ? 1 : t;
            const share = piece.rooted ? 1 / t : 1 / (foot * foot + head * head);
            piece.px += nx * depth * foot * share; piece.py += ny * depth * foot * share; piece.pz += nz * depth * foot * share;
            piece.qx += nx * depth * head * share; piece.qy += ny * depth * head * share; piece.qz += nz * depth * head * share;
            const now = (piece.ux * nx + piece.uy * ny + piece.uz * nz) * (1 - t) + (piece.vx * nx + piece.vy * ny + piece.vz * nz) * t;
            if (now < speed) {
                const add = (speed - now) * share;
                piece.ux += nx * add * foot; piece.uy += ny * add * foot; piece.uz += nz * add * foot;
                piece.vx += nx * add * head; piece.vy += ny * add * head; piece.vz += nz * add * head;
            }
        }
        if (!pushed) return false;
        piece.limit = Math.max(piece.limit, Math.hypot(car.vx, car.vz) * 1.15 + 4);
        // As long as before again, here and not in step(): there it would count as speed
        const dx = piece.qx - piece.px, dy = piece.qy - piece.py, dz = piece.qz - piece.pz;
        const d = Math.max(1e-6, Math.sqrt(dx * dx + dy * dy + dz * dz)), off = (d - piece.length) / d;
        const foot = piece.rooted ? 0 : off / 2, head = off - foot;
        piece.px += dx * foot; piece.py += dy * foot; piece.pz += dz * foot;
        piece.qx -= dx * head; piece.qy -= dy * head; piece.qz -= dz * head;
        return true;
    }

    /** Puts every piece where it is now into the meshes. */
    private listPieces(): void {
        this.moved = false;
        for (const host of this.hosts) host.beginLoose();
        for (const piece of this.pieces) {
            const item = piece.item;
            if (!item) continue;
            this.list(piece, item.host!, item.part!);
            if (item.also) this.list(piece, item.also.host, item.also.part);
        }
        for (const host of this.hosts) host.endLoose();
    }

    private list(piece: Piece, host: PartHost, part: number): void {
        this.standing(piece, host, part, _piece);
        const e = _piece.elements;
        e[12] -= piece.x0; e[13] -= piece.y0; e[14] -= piece.z0;
        _piece.premultiply(_m.makeRotationFromQuaternion(piece.turn));
        const { flat } = piece.style;
        e[12] += piece.px; e[13] += piece.py - piece.sink * (2.2 * Math.max(flat[0], flat[1]) + 0.05); e[14] += piece.pz;
        host.addLoose(part, _piece);
    }

    // ---- Standing again ----

    private bringBack(cars: readonly BreakerCar[], count: number, eye: THREE.Vector3): void {
        for (let n = Math.min(LOOK_PER_FRAME, this.gone.length); n > 0; n--) {
            if (this.next >= this.gone.length) this.next = 0;
            const item = this.gone[this.next];
            if (this.time - item.since < RETURN_S || !this.mayReturn(item, cars, count, eye)) {
                this.next++;
                continue;
            }
            item.gone = false;
            this.setAway(item, false);
            this.gone[this.next] = this.gone[this.gone.length - 1];
            this.gone.pop();
        }
    }

    private mayReturn(item: BreakableItem, cars: readonly BreakerCar[], count: number, eye: THREE.Vector3): boolean {
        if (item.needs) for (const other of item.needs) if (other.gone) return false;
        const x = (item.ax + item.bx) / 2, z = (item.az + item.bz) / 2, half = Math.hypot(item.bx - item.ax, item.bz - item.az) / 2;
        for (let c = 0; c < count; c++) {
            const reach = cars[c].halfLength + half + 3;
            if (Math.abs(cars[c].x - x) < reach && Math.abs(cars[c].z - z) < reach) return false;
        }
        if ((x - eye.x) ** 2 + (z - eye.z) ** 2 > RETURN_FAR ** 2) return true;
        // Neither the thing nor its shadow may pop into the picture
        return !this.seen(x, (item.y + item.top) / 2, z, half + 5);
    }

    private seen(x: number, y: number, z: number, radius: number): boolean {
        _sphere.center.set(x, y, z);
        _sphere.radius = radius;
        return this.frustum.intersectsSphere(_sphere);
    }

    private setAway(item: BreakableItem, away: boolean): void {
        item.host!.setAway(item.part!, away);
        item.also?.host.setAway(item.also.part, away);
    }
}
