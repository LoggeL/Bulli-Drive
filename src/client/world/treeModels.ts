import * as THREE from 'three';
import { rng } from './batch.js';
import { TREE_SIZE, type TreeSpecies } from './treeSpecies.js';

// Models of the trees: a trunk with limbs and a crown of leaf clusters,
// cards of leaf_atlas (tools/textures/landscape.py) on the shells of a few
// blobs at the limbs' ends. Everything of a species is one geometry with
// one material. Metres at size 1, the foot at the origin. Pure and
// deterministic.
//
// Attributes: `color` the leaf's or bark's own colour times its inner shade
// (linear), `sway` (flutter 0..1, 1 for wood), normals of the crown's round
// shape, not of the cards.

type V3 = THREE.Vector3;
const v3 = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z);

// Cells of leaf_atlas, counted from the bottom left
const CELL = { oak: [0, 1], eucalyptus: [2, 3], pine: [4, 5], cypress: [6, 7], spruce: [8, 9], garden: [13], bark: [15] } as const;

type RGB = readonly [number, number, number];

interface Blob {
    c: V3;
    // Half axes
    r: V3;
}

class TreeBuilder {
    readonly position: number[] = [];
    readonly normal: number[] = [];
    readonly uv: number[] = [];
    readonly color: number[] = [];
    readonly sway: number[] = [];
    readonly index: number[] = [];

    // `shape` places the parts of the crown, the same for both models of a
    // species; `random` the details
    constructor(readonly random: () => number, readonly shape: () => number) {}

    get vertices(): number {
        return this.position.length / 3;
    }

    /** One vertex; (u, v) within the atlas cell. */
    vertex(p: V3, n: V3, cell: number, u: number, v: number, tone: RGB, shade: number, flutter: number, wood: number): number {
        const inset = 0.012;
        this.position.push(p.x, p.y, p.z);
        this.normal.push(n.x, n.y, n.z);
        this.uv.push((cell % 4 + inset + u * (1 - 2 * inset)) / 4, (Math.floor(cell / 4) + inset + v * (1 - 2 * inset)) / 4);
        this.color.push(tone[0] * shade, tone[1] * shade, tone[2] * shade);
        this.sway.push(flutter, wood);
        return this.vertices - 1;
    }

    /** A card: its centre, half axes across (a) and up (b); normal and shade per corner. */
    card(c: V3, a: V3, b: V3, cell: number, tone: RGB, normalAt: (p: V3) => V3, shadeAt: (p: V3) => number, flutter = 1): void {
        const first = this.vertices;
        for (const [x, y] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
            const p = c.clone().addScaledVector(a, x).addScaledVector(b, y);
            this.vertex(p, normalAt(p), cell, (x + 1) / 2, (y + 1) / 2, tone, shadeAt(p), flutter, 0);
        }
        this.index.push(first, first + 1, first + 2, first, first + 2, first + 3);
    }

    /** A tapering limb of bark along the points; the bark repeats mirrored along it. */
    limb(points: readonly V3[], radii: readonly number[], sides: number, tone: RGB, shade = 1, flare = 0): void {
        const rows: number[][] = [];
        const t = v3(), side = v3(), up = v3(), n = v3();
        for (let i = 0; i < points.length; i++) {
            t.copy(points[Math.min(points.length - 1, i + 1)]).sub(points[Math.max(0, i - 1)]).normalize();
            side.set(1, 0, 0).addScaledVector(t, -t.x);
            if (side.lengthSq() < 0.05) side.set(0, 0, 1).addScaledVector(t, -t.z);
            side.normalize();
            up.crossVectors(t, side);
            const row: number[] = [];
            for (let k = 0; k <= sides; k++) {
                const a = k / sides * Math.PI * 2;
                n.copy(side).multiplyScalar(Math.cos(a)).addScaledVector(up, Math.sin(a));
                // Buttresses at the foot
                const r = radii[i] * (1 + (i === 0 ? flare * (0.6 + 0.4 * Math.cos(a * 3 + 1)) : 0));
                row.push(this.vertex(points[i].clone().addScaledVector(n, r), n, CELL.bark[0], k / sides, i % 2, tone, shade * (0.72 + 0.28 * Math.min(1, i / 2)), 0, 1));
            }
            if (i > 0) {
                const last = rows[i - 1];
                for (let k = 0; k < sides; k++) this.index.push(last[k], last[k + 1], row[k + 1], last[k], row[k + 1], row[k]);
            }
            rows.push(row);
        }
    }

    build(name: string): THREE.BufferGeometry {
        const g = new THREE.BufferGeometry();
        g.name = name;
        g.setAttribute('position', new THREE.Float32BufferAttribute(this.position, 3));
        g.setAttribute('normal', new THREE.Float32BufferAttribute(this.normal, 3));
        g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
        g.setAttribute('color', new THREE.Float32BufferAttribute(this.color, 3));
        g.setAttribute('sway', new THREE.Float32BufferAttribute(this.sway, 2));
        g.setIndex(this.index);
        return g;
    }
}

// Points of a limb from a to b that rises first and bends over
function arc(a: V3, b: V3, lift: number, steps: number, wobble: number, random: () => number): V3[] {
    const mid = a.clone().add(b).multiplyScalar(0.5);
    mid.y += lift;
    const out: V3[] = [];
    for (let i = 0; i <= steps; i++) {
        const t = i / steps, u = 1 - t;
        const p = a.clone().multiplyScalar(u * u).addScaledVector(mid, 2 * u * t).addScaledVector(b, t * t);
        if (i > 0 && i < steps) p.add(v3(random() - 0.5, (random() - 0.5) * 0.5, random() - 0.5).multiplyScalar(wobble));
        out.push(p);
    }
    return out;
}

const taper = (from: number, to: number, steps: number) => Array.from({ length: steps + 1 }, (_, i) => from + (to - from) * Math.pow(i / steps, 0.8));

interface CrownLook {
    cells: readonly number[];
    tone: RGB;
    // Card size (m, half) and how many per blob
    size: number;
    perBlob: number;
    // Clusters that hang (eucalyptus) stay upright
    upright?: number;
    // Share of the underside that has leaves
    under?: number;
    // Dark cards inside each blob, so no sky shows through its middle
    core?: number;
}

// Leaf clusters on the shells of the blobs
function crown(b: TreeBuilder, blobs: readonly Blob[], look: CrownLook): void {
    const box = new THREE.Box3();
    for (const blob of blobs) box.expandByPoint(blob.c.clone().sub(blob.r)).expandByPoint(blob.c.clone().add(blob.r));
    const centre = box.getCenter(v3()), half = box.getSize(v3()).multiplyScalar(0.5);
    centre.y -= half.y * 0.35;
    const { random } = b;
    for (const blob of blobs) {
        const volume = Math.cbrt(blob.r.x * blob.r.y * blob.r.z);
        const normalAt = (p: V3) => {
            const n = v3((p.x - blob.c.x) / blob.r.x, (p.y - blob.c.y) / blob.r.y + 0.15, (p.z - blob.c.z) / blob.r.z).normalize().multiplyScalar(0.62);
            n.add(v3((p.x - centre.x) / half.x, (p.y - centre.y) / half.y, (p.z - centre.z) / half.z).multiplyScalar(0.5));
            return n.lengthSq() > 1e-4 ? n.normalize() : v3(0, 1, 0);
        };
        const shadeAt = (p: V3) => {
            const own = Math.min(1.15, v3((p.x - blob.c.x) / blob.r.x, (p.y - blob.c.y) / blob.r.y, (p.z - blob.c.z) / blob.r.z).length());
            const whole = Math.min(1.1, v3((p.x - centre.x) / half.x, (p.y - centre.y) / half.y, (p.z - centre.z) / half.z).length());
            const top = Math.min(1, Math.max(0, (p.y - blob.c.y) / blob.r.y * 0.5 + 0.5));
            return (0.3 + 0.45 * own * own + 0.3 * whole) * (0.62 + 0.42 * top);
        };
        for (let k = 0; k < (look.core ?? 0); k++) {
            const a = k * Math.PI / (look.core ?? 1) + random();
            b.card(blob.c, v3(Math.cos(a) * blob.r.x * 0.8, 0, Math.sin(a) * blob.r.z * 0.8), v3(0, blob.r.y * 0.85, 0), CELL.garden[0], look.tone, normalAt, () => 0.36, 0.3);
        }
        const count = Math.max(3, Math.round(look.perBlob));
        const spin = random() * 6;
        for (let k = 0; k < count; k++) {
            const y = 1 - 2 * (k + 0.5) / count;
            if (y < -0.45 && random() > (look.under ?? 0.35)) continue;
            const a = k * 2.399963 + spin, r = Math.sqrt(1 - y * y);
            const d = v3(Math.cos(a) * r, y, Math.sin(a) * r).add(v3(random() - 0.5, random() - 0.5, random() - 0.5).multiplyScalar(0.45)).normalize();
            const out = 0.74 + 0.3 * random();
            const c = v3(blob.c.x + d.x * blob.r.x * out, blob.c.y + d.y * blob.r.y * out, blob.c.z + d.z * blob.r.z * out);
            // Turned between facing out and across: full from every side
            const face = d.clone().add(v3(random() - 0.5, random() - 0.5, random() - 0.5).multiplyScalar(1.5)).normalize();
            const s = look.size * (0.78 + 0.5 * random()) * Math.min(1.25, Math.max(0.75, volume / 1.6));
            const upright = look.upright ?? 0;
            const roll = v3(random() - 0.5, random() - 0.5 + upright * 3, random() - 0.5).normalize();
            const across = v3().crossVectors(roll, face);
            if (across.lengthSq() < 1e-4) across.set(1, 0, 0);
            across.normalize();
            const up = v3().crossVectors(face, across).normalize();
            const cell = look.cells[Math.floor(random() * look.cells.length)];
            b.card(c, across.multiplyScalar(s * (random() < 0.5 ? -1 : 1)), up.multiplyScalar(s), cell, look.tone, normalAt, shadeAt);
        }
    }
}

const BARK = { oak: [0.15, 0.122, 0.095], pale: [0.4, 0.34, 0.27], pine: [0.19, 0.115, 0.075], cypress: [0.19, 0.155, 0.125], spruce: [0.12, 0.095, 0.075], beech: [0.2, 0.19, 0.17] } as const satisfies Record<string, RGB>;

type Build = (b: TreeBuilder, full: boolean) => void;

// Trunk from below the ground up to `height`
function trunk(b: TreeBuilder, full: boolean, height: number, r0: number, r1: number, lean: V3, tone: RGB, flare = 0.5): V3 {
    const steps = full ? Math.max(4, Math.round(height / 1.6)) : 3;
    const points: V3[] = [v3(0, -0.7, 0), v3(0, 0.25, 0)], radii = [r0 * 1.5, r0 * 1.12];
    for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        points.push(v3(lean.x * t * t + (full ? (b.random() - 0.5) * r0 * 0.7 : 0), 0.25 + (height - 0.25) * t, lean.z * t * t + (full ? (b.random() - 0.5) * r0 * 0.7 : 0)));
        radii.push(r0 + (r1 - r0) * Math.pow(t, 0.85));
    }
    b.limb(points, radii, full ? 9 : 5, tone, 1, flare);
    return points[points.length - 1];
}

const MODELS: Record<TreeSpecies, Build> = {
    // Coast live oak: a short stout trunk, limbs that spread low, a broad
    // crown of several rounded parts with gaps
    oak(b, full) {
        const R = b.shape;
        const fork = trunk(b, full, 1.9, 0.42, 0.33, v3(0.15, 0, -0.1), BARK.oak, 0.6);
        const blobs: Blob[] = [];
        const outer = 7;
        for (let k = 0; k < outer; k++) {
            const a = k / outer * Math.PI * 2 + (R() - 0.5) * 0.5, d = 2.5 + 0.85 * R();
            blobs.push({ c: v3(Math.cos(a) * d, 4.1 + 1.2 * R(), Math.sin(a) * d), r: v3(1.75 + 0.4 * R(), 1.15 + 0.35 * R(), 1.75 + 0.4 * R()) });
        }
        for (let k = 0; k < 4; k++) {
            const a = k / 4 * Math.PI * 2 + 0.6 + R() * 0.6, d = 1.1 + 0.6 * R();
            blobs.push({ c: v3(Math.cos(a) * d, 6.1 + 0.9 * R(), Math.sin(a) * d), r: v3(1.75, 1.25, 1.75) });
        }
        blobs.forEach((blob, k) => {
            if (!full && k > 5) return;
            const to = blob.c.clone().add(v3(0, -blob.r.y * 0.35, 0));
            const steps = full ? 4 : 2;
            b.limb(arc(fork.clone().add(v3(0, -0.25 * b.random(), 0)), to, 0.5 - 0.9 * b.random() * (k < outer ? 1 : 0), steps, full ? 0.5 : 0, b.random), taper(k < outer ? 0.24 : 0.2, 0.06, steps), full ? 6 : 3, BARK.oak, 0.75);
        });
        crown(b, blobs, { cells: CELL.oak, tone: [0.072, 0.092, 0.031], size: full ? 0.82 : 1.38, perBlob: full ? 17 : 6, core: full ? 2 : 1, under: 0.45 });
    },
    // Monterey pine: a straight trunk, irregular tiers of flat pads
    pine(b, full) {
        const R = b.shape;
        const top = trunk(b, full, 11.4, 0.36, 0.09, v3(0.35, 0, 0.2), BARK.pine, 0.45);
        const blobs: Blob[] = [];
        const tiers = [[4.6, 3.0, 4], [6.2, 2.9, 5], [7.9, 2.4, 4], [9.5, 1.7, 4], [11.0, 0.8, 3]];
        tiers.forEach(([y, d, n], t) => {
            for (let k = 0; k < n; k++) {
                const a = k / n * Math.PI * 2 + t * 1.3 + (R() - 0.5) * 0.7, reach = d * (0.72 + 0.42 * R());
                const c = v3(Math.cos(a) * reach, y + (R() - 0.35) * 0.9, Math.sin(a) * reach);
                const w = 1.05 + 0.45 * R() - t * 0.06;
                blobs.push({ c, r: v3(w, 0.62 + 0.2 * R(), w) });
                if (!full && k % 2) continue;
                const s = y / 11.4, from = v3(0.35 * s * s, y - 0.7, 0.2 * s * s);
                const steps = full ? 3 : 1;
                b.limb(arc(from, c, 0.15, steps, full ? 0.25 : 0, b.random), taper(0.11 - 0.012 * t, 0.03, steps), full ? 5 : 3, BARK.pine, 0.7);
            }
        });
        blobs.push({ c: top.clone().add(v3(0, 0.3, 0)), r: v3(0.8, 0.95, 0.8) });
        crown(b, blobs, { cells: CELL.pine, tone: [0.07, 0.088, 0.034], size: full ? 0.68 : 1.12, perBlob: full ? 9 : 3.4, core: full ? 1 : 1, under: 0.3 });
    },
    // Blue gum: pale trunks that fork high, open hanging foliage
    eucalyptus(b, full) {
        const R = b.shape;
        const fork = trunk(b, full, 4.4, 0.4, 0.3, v3(0.25, 0, 0.1), BARK.pale, 0.35);
        const blobs: Blob[] = [];
        for (let k = 0; k < 3; k++) {
            const a = k / 3 * Math.PI * 2 + 0.4 + R() * 0.5;
            const tip = v3(Math.cos(a) * (1.3 + R()), 12.6 + 2.2 * R(), Math.sin(a) * (1.3 + R()));
            const steps = full ? 5 : 2;
            const leader = arc(fork, tip, -0.6, steps, full ? 0.35 : 0, b.random);
            b.limb(leader, taper(0.24, 0.05, steps), full ? 7 : 4, BARK.pale, 0.95);
            blobs.push({ c: tip, r: v3(1.35, 1.25, 1.35) });
            for (let j = 0; j < 5; j++) {
                const t = 0.42 + j * 0.12 + R() * 0.06, p = leader[0].clone().lerp(tip, t);
                const e = a + (j % 2 ? 1 : -1) * (0.7 + R()), reach = 1.5 + 1.0 * R() - j * 0.12;
                const c = p.clone().add(v3(Math.cos(e) * reach, 0.7 + 0.5 * R(), Math.sin(e) * reach));
                if (full || j % 2 === 0) b.limb(arc(p, c, 0.4, full ? 3 : 1, 0, b.random), taper(0.09, 0.025, full ? 3 : 1), full ? 4 : 3, BARK.pale, 0.8);
                blobs.push({ c, r: v3(1.15 + 0.4 * R(), 1.05 + 0.35 * R(), 1.15 + 0.4 * R()) });
            }
        }
        crown(b, blobs, { cells: CELL.eucalyptus, tone: [0.104, 0.122, 0.062], size: full ? 0.92 : 1.42, perBlob: full ? 9 : 3.6, upright: 1, under: 0.7 });
    },
    // Monterey cypress: bare limbs that carry flat layers, bent by the wind
    cypress(b, full) {
        const R = b.shape;
        const fork = trunk(b, full, 2.6, 0.38, 0.28, v3(0.4, 0, 0.1), BARK.cypress, 0.55);
        const blobs: Blob[] = [];
        const pads = [[-1.7, 5.4, 0.9, 1.9], [2.6, 5.6, -1.6, 2.0], [1.3, 5.8, 2.6, 1.9], [-1.0, 6.4, -2.0, 1.9], [3.0, 7.1, 0.7, 2.1], [0.5, 7.5, 0.4, 2.3], [1.9, 8.2, -0.7, 1.8], [-1.9, 6.7, -0.4, 1.5]];
        for (const [x, y, z, w] of pads) {
            const c = v3(x + (R() - 0.5) * 0.4, y, z + (R() - 0.5) * 0.4);
            blobs.push({ c, r: v3(w, 0.62 + 0.14 * R(), w * 0.92) });
            const steps = full ? 4 : 2;
            b.limb(arc(fork, c.clone().add(v3(0, -0.3, 0)), -0.5 + b.random(), steps, full ? 0.4 : 0, b.random), taper(0.17, 0.045, steps), full ? 6 : 3, BARK.cypress, 0.8);
        }
        crown(b, blobs, { cells: CELL.cypress, tone: [0.054, 0.07, 0.029], size: full ? 0.8 : 1.35, perBlob: full ? 20 : 7, upright: 0.35, core: full ? 2 : 1, under: 0.2 });
    },
    // Italian cypress: a dense dark column
    column(b, full) {
        const R = b.shape;
        const H = TREE_SIZE.column.height;
        const radius = (y: number) => TREE_SIZE.column.radius * Math.pow(Math.max(0, 1 - Math.pow(Math.abs(y / H - 0.3) / 0.7, 2.1)), 0.75) * (y / H < 0.3 ? 0.72 + 0.28 * (y / H) / 0.3 : 1);
        trunk(b, full, 1.2, 0.16, 0.14, v3(), BARK.cypress, 0.3);
        // The dark inside
        const rows = full ? 6 : 4, points: V3[] = [], radii: number[] = [];
        for (let i = 0; i <= rows; i++) {
            const y = 0.6 + (H - 1.0) * i / rows;
            points.push(v3(0, y, 0));
            radii.push(Math.max(0.03, radius(y) * 0.72));
        }
        b.limb(points, radii, full ? 7 : 5, [0.02, 0.026, 0.012], 1);
        const count = full ? 104 : 30, s = full ? 0.46 : 0.86;
        const tone: RGB = [0.043, 0.06, 0.026];
        for (let k = 0; k < count; k++) {
            const y = 0.45 + (H - 0.75) * Math.pow((k + 0.5) / count, 0.93), a = k * 2.399963 + R() * 0.4, r = Math.max(0.06, radius(y) * (0.8 + 0.2 * R()));
            const d = v3(Math.cos(a), 0, Math.sin(a));
            const face = d.clone().add(v3(R() - 0.5, 0.2 * R(), R() - 0.5).multiplyScalar(1.0)).normalize();
            const across = v3().crossVectors(v3(0, 1, 0), face).normalize();
            const up = v3().crossVectors(face, across).normalize().addScaledVector(d, -0.12).normalize();
            const size = s * (0.75 + 0.45 * R()) * (0.72 + 0.4 * r / TREE_SIZE.column.radius);
            b.card(d.clone().multiplyScalar(r).setY(y), across.multiplyScalar(size), up.multiplyScalar(size * 1.45), CELL.cypress[k % 2], tone,
                p => v3(p.x, 0.25, p.z).normalize(), p => 0.55 + 0.55 * Math.min(1, Math.hypot(p.x, p.z) / Math.max(0.2, r)), 0.6);
        }
    },
    // Beech or maple of the valleys: an egg-shaped dense crown
    beech(b, full) {
        const R = b.shape;
        const fork = trunk(b, full, 3.4, 0.34, 0.24, v3(0.1, 0, 0.1), BARK.beech, 0.4);
        const blobs: Blob[] = [];
        for (const [y, d, n, w] of [[3.9, 2.0, 5, 1.6], [5.9, 2.3, 6, 1.75], [7.8, 1.6, 4, 1.6], [9.2, 0.3, 1, 1.5]]) {
            for (let k = 0; k < n; k++) {
                const a = k / n * Math.PI * 2 + y + (R() - 0.5) * 0.5, reach = d * (0.85 + 0.3 * R());
                const c = v3(Math.cos(a) * reach, y + (R() - 0.5) * 0.7, Math.sin(a) * reach);
                blobs.push({ c, r: v3(w, w * 0.82, w) });
                if (full || k % 2 === 0) b.limb(arc(fork.clone().setY(Math.min(fork.y, y - 1)), c, 0.2, full ? 3 : 1, full ? 0.25 : 0, b.random), taper(0.13, 0.035, full ? 3 : 1), full ? 5 : 3, BARK.beech, 0.7);
            }
        }
        crown(b, blobs, { cells: [...CELL.oak, ...CELL.garden], tone: [0.082, 0.118, 0.034], size: full ? 0.82 : 1.42, perBlob: full ? 12 : 4.6, core: 1, under: 0.4 });
    },
    // Norway spruce: tiers of drooping branches, dense to the ground
    spruce(b, full) {
        const R = b.shape;
        const H = TREE_SIZE.spruce.height;
        trunk(b, full, H - 0.6, 0.26, 0.03, v3(), BARK.spruce, 0.4);
        const tone: RGB = [0.047, 0.068, 0.033];
        const tiers = full ? 20 : 13;
        // Its dark inside: sprays as tall as the tree, crossed on the trunk
        for (let k = 0; k < 3; k++) {
            const a = k * Math.PI / 3 + 0.4, reach = TREE_SIZE.spruce.radius * 0.72;
            b.card(v3(0, 0.7 + (H - 1.6) / 2, 0), v3(Math.cos(a) * reach, 0, Math.sin(a) * reach), v3(0, (H - 1.6) / 2, 0), CELL.spruce[k % 2], tone, p => v3(p.x, 0.6, p.z).normalize(), () => 0.5, 0.2);
        }
        for (let t = 0; t < tiers; t++) {
            const f = t / (tiers - 1), y = 1.0 + (H - 2.0) * Math.pow(f, 0.94);
            const reach = (TREE_SIZE.spruce.radius + 0.25) * Math.pow(1 - f * 0.95, 0.82);
            const n = Math.max(3, Math.round((full ? 8 : 6) * (1 - 0.45 * f)));
            for (let k = 0; k < n; k++) {
                const a = k / n * Math.PI * 2 + t * 1.9 + (R() - 0.5) * 0.5, length = reach * (0.82 + 0.3 * R());
                const droop = 0.55 - 0.75 * f + (R() - 0.5) * 0.2;
                const out = v3(Math.cos(a), 0, Math.sin(a));
                const along = out.clone().multiplyScalar(Math.cos(droop)).setY(-Math.sin(droop)).normalize();
                const side = v3(-Math.sin(a), 0, Math.cos(a));
                const lift = v3().crossVectors(along, side).normalize();
                if (lift.y < 0) lift.negate();
                const c = v3(0, y + 0.15, 0).addScaledVector(along, length / 2);
                const normalAt = (p: V3) => v3(p.x, 0.35 * Math.hypot(p.x, p.z) + 0.25, p.z).normalize();
                const shadeAt = (p: V3) => 0.34 + 0.78 * Math.min(1, Math.hypot(p.x, p.z) / Math.max(0.35, reach));
                // A roof of two sprays per branch
                for (const tilt of [0.7, -0.7]) {
                    const wide = side.clone().multiplyScalar(Math.cos(tilt)).addScaledVector(lift, Math.sin(tilt)).multiplyScalar(length * (full ? 0.38 : 0.44) + 0.14);
                    b.card(c.clone().addScaledVector(lift, -0.08), wide, along.clone().multiplyScalar(length / 2), CELL.spruce[(k + t) % 2], tone, normalAt, shadeAt, 0.7);
                }
            }
        }
        // The top shoot
        for (let k = 0; k < 2; k++) {
            const a = k * Math.PI / 2;
            b.card(v3(0, H - 0.9, 0), v3(Math.cos(a) * 0.5, 0, Math.sin(a) * 0.5), v3(0, 0.95, 0), CELL.spruce[k], tone, p => v3(p.x, 0.5, p.z).normalize(), () => 1, 0.7);
        }
    }
};

const SEEDS: Record<TreeSpecies, number> = { oak: 7, pine: 21, eucalyptus: 34, cypress: 5, column: 9, beech: 12, spruce: 3 };

/** The model of a species: `full` for the near one, else about a third of its triangles with larger clusters. */
export function treeModel(species: TreeSpecies, full: boolean): THREE.BufferGeometry {
    const b = new TreeBuilder(rng(SEEDS[species] + 100), rng(SEEDS[species]));
    MODELS[species](b, full);
    return b.build(`tree-${species}-${full ? 'near' : 'mid'}`);
}
