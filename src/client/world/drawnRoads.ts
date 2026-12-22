import type { SimWorld } from '../../shared/world/colliders.js';
import type { MeshArrays } from './roadGeometry.js';

// How high the roads are drawn. The sim drives on the baked heightfield; the
// asphalt lies a little above it and the sidewalks a kerb higher (kerbs are
// only drawn, docs/phase-3-design.md 5.4). Whoever draws a car on them needs
// the drawn height, so this reads it off the very triangles that
// roadGeometry.ts built for the meshes: sidewalks, their corners round the
// junctions, lots, the plaza's rim - no second calculation beside it.
//
// A grid of the triangles seen from above; every cell lists the triangles in
// it and within REACH around it, so a wheel looks into one cell only.

// Side of a grid cell (m), and how far a wheel reaches (m, a Mega car's too)
const CELL = 4;
const REACH = 0.9;
// Steeper than this (rise per metre) is a wall, not a road
const STEEPEST = 1;
// Floats per triangle: three corners (x, z), height at the first one, slope along x and z
const STRIDE = 9;

// Higher than this over the sim's ground (m) no road is one a car stands
// on: the coping of a retaining wall, under which the sim's ground already
// falls away. The car sinks back to the sim's ground up to GIVE_UP
const HIGHEST = 0.3;
const GIVE_UP = 0.8;

type Triangles = Pick<MeshArrays, 'positions' | 'index'>;

export class DrawnRoads {
    private readonly tris: Float32Array;
    // Triangles of cell c: refs[start[c]] .. refs[start[c + 1] - 1]
    private readonly start: Uint32Array;
    private readonly refs: Uint32Array;
    private readonly minX: number;
    private readonly minZ: number;
    private readonly cols: number;
    private readonly rows: number;
    readonly triangles: number;

    constructor(layers: Iterable<Triangles>) {
        const tris: number[] = [];
        let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
        for (const { positions: P, index } of layers) {
            for (let t = 0; t < index.length; t += 3) {
                const a = index[t] * 3, b = index[t + 1] * 3, c = index[t + 2] * 3;
                const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
                const vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
                // Twice the area seen from above; 0 for the faces of the kerbs
                const area = ux * vz - uz * vx;
                if (Math.abs(area) < 1e-6) continue;
                const slopeX = (uy * vz - vy * uz) / area, slopeZ = (vy * ux - uy * vx) / area;
                if (slopeX * slopeX + slopeZ * slopeZ > STEEPEST * STEEPEST) continue;
                tris.push(P[a], P[a + 2], P[b], P[b + 2], P[c], P[c + 2], P[a + 1], slopeX, slopeZ);
                minX = Math.min(minX, P[a], P[b], P[c]);
                maxX = Math.max(maxX, P[a], P[b], P[c]);
                minZ = Math.min(minZ, P[a + 2], P[b + 2], P[c + 2]);
                maxZ = Math.max(maxZ, P[a + 2], P[b + 2], P[c + 2]);
            }
        }
        this.tris = Float32Array.from(tris);
        this.triangles = tris.length / STRIDE;
        this.minX = this.triangles ? minX - REACH : 0;
        this.minZ = this.triangles ? minZ - REACH : 0;
        this.cols = this.triangles ? Math.floor((maxX + REACH - this.minX) / CELL) + 1 : 0;
        this.rows = this.triangles ? Math.floor((maxZ + REACH - this.minZ) / CELL) + 1 : 0;

        // Counted first, then filled in
        this.start = new Uint32Array(this.cols * this.rows + 1);
        this.eachCell((_, cell) => { this.start[cell + 1]++; });
        for (let c = 0; c < this.cols * this.rows; c++) this.start[c + 1] += this.start[c];
        this.refs = new Uint32Array(this.start[this.cols * this.rows]);
        const next = this.start.slice();
        this.eachCell((triangle, cell) => { this.refs[next[cell]++] = triangle * STRIDE; });
    }

    // Every cell a triangle reaches into, REACH around the cell included
    private eachCell(visit: (triangle: number, cell: number) => void): void {
        const T = this.tris;
        const pad = CELL / 2 + REACH;
        for (let t = 0; t < this.triangles; t++) {
            const o = t * STRIDE;
            const x0 = T[o] - this.minX, z0 = T[o + 1] - this.minZ;
            const x1 = T[o + 2] - this.minX, z1 = T[o + 3] - this.minZ;
            const x2 = T[o + 4] - this.minX, z2 = T[o + 5] - this.minZ;
            const i0 = Math.max(0, Math.floor((Math.min(x0, x1, x2) - REACH) / CELL));
            const i1 = Math.min(this.cols - 1, Math.floor((Math.max(x0, x1, x2) + REACH) / CELL));
            const j0 = Math.max(0, Math.floor((Math.min(z0, z1, z2) - REACH) / CELL));
            const j1 = Math.min(this.rows - 1, Math.floor((Math.max(z0, z1, z2) + REACH) / CELL));
            const turn = (x1 - x0) * (z2 - z0) - (z1 - z0) * (x2 - x0) > 0 ? 1 : -1;
            // Outside of an edge: the whole padded cell lies beyond it
            const beyond = (ax: number, az: number, bx: number, bz: number, cx: number, cz: number) => {
                const nx = (bz - az) * turn, nz = (ax - bx) * turn;
                return (cx - ax) * nx + (cz - az) * nz > pad * (Math.abs(nx) + Math.abs(nz));
            };
            for (let j = j0; j <= j1; j++) {
                for (let i = i0; i <= i1; i++) {
                    const cx = (i + 0.5) * CELL, cz = (j + 0.5) * CELL;
                    if (beyond(x0, z0, x1, z1, cx, cz) || beyond(x1, z1, x2, z2, cx, cz) || beyond(x2, z2, x0, z0, cx, cz)) continue;
                    visit(t, j * this.cols + i);
                }
            }
        }
    }

    /** Height (m) of the highest road surface drawn at (x, z), -Infinity where there is none. */
    heightAt(x: number, z: number): number {
        const i = Math.floor((x - this.minX) / CELL), j = Math.floor((z - this.minZ) / CELL);
        if (!(i >= 0 && j >= 0 && i < this.cols && j < this.rows)) return -Infinity;
        const T = this.tris, cell = j * this.cols + i;
        let best = -Infinity;
        for (let k = this.start[cell], end = this.start[cell + 1]; k < end; k++) {
            const o = this.refs[k];
            const ax = T[o] - x, az = T[o + 1] - z, bx = T[o + 2] - x, bz = T[o + 3] - z, cx = T[o + 4] - x, cz = T[o + 5] - z;
            const ab = ax * bz - az * bx, bc = bx * cz - bz * cx, ca = cx * az - cz * ax;
            if (!((ab >= 0 && bc >= 0 && ca >= 0) || (ab <= 0 && bc <= 0 && ca <= 0))) continue;
            const y = T[o + 6] - T[o + 7] * ax - T[o + 8] * az;
            if (y > best) best = y;
        }
        return best;
    }

    /**
     * How much higher a wheel stands on what is drawn than on the sim's
     * ground (m, 0 = not). The wheel rolls along (dirX, dirZ) with this
     * radius; it touches the edge of a kerb before its middle is over it and
     * so climbs it on an arc, as a wheel does. Sideways the tyre is `half`
     * wide from its middle, with round shoulders. ground: height of the
     * sim's ground under it, slopeX, slopeZ: its rise per metre.
     */
    wheelLift(
        x: number, z: number, dirX: number, dirZ: number, radius: number, half: number, ground: number, slopeX: number, slopeZ: number
    ): number {
        const i = Math.floor((x - this.minX) / CELL), j = Math.floor((z - this.minZ) / CELL);
        if (!(i >= 0 && j >= 0 && i < this.cols && j < this.rows)) return 0;
        const T = this.tris, cell = j * this.cols + i;
        const r = Math.min(radius, REACH), rr = r * r, wide = r / half;
        let best = 0;
        for (let k = this.start[cell], end = this.start[cell + 1]; k < end; k++) {
            const o = this.refs[k];
            const x0 = T[o] - x, z0 = T[o + 1] - z, x1 = T[o + 2] - x, z1 = T[o + 3] - z, x2 = T[o + 4] - x, z2 = T[o + 5] - z;
            if ((x0 > r && x1 > r && x2 > r) || (x0 < -r && x1 < -r && x2 < -r)
                || (z0 > r && z1 > r && z2 > r) || (z0 < -r && z1 < -r && z2 < -r)) continue;
            // Along and across the wheel, across stretched so that the tyre's
            // outline is a circle; then the point of the triangle nearest to
            // its middle is the one that carries it
            const u0 = x0 * dirX + z0 * dirZ, v0 = (x0 * dirZ - z0 * dirX) * wide;
            const u1 = x1 * dirX + z1 * dirZ, v1 = (x1 * dirZ - z1 * dirX) * wide;
            const u2 = x2 * dirX + z2 * dirZ, v2 = (x2 * dirZ - z2 * dirX) * wide;
            const a = u0 * v1 - v0 * u1, b = u1 * v2 - v1 * u2, c = u2 * v0 - v2 * u0;
            let u = 0, v = 0, dd = 0;
            if (!((a >= 0 && b >= 0 && c >= 0) || (a <= 0 && b <= 0 && c <= 0))) {
                dd = Infinity;
                for (let e = 0; e < 3; e++) {
                    const pu = e === 0 ? u0 : e === 1 ? u1 : u2, pv = e === 0 ? v0 : e === 1 ? v1 : v2;
                    const eu = (e === 0 ? u1 : e === 1 ? u2 : u0) - pu, ev = (e === 0 ? v1 : e === 1 ? v2 : v0) - pv;
                    let t = -(pu * eu + pv * ev) / (eu * eu + ev * ev);
                    t = t < 0 ? 0 : t > 1 ? 1 : t;
                    const qu = pu + eu * t, qv = pv + ev * t, d = qu * qu + qv * qv;
                    if (d < dd) { dd = d; u = qu; v = qv; }
                }
                if (dd >= rr) continue;
            }
            const across = v / wide;
            const dx = u * dirX + across * dirZ, dz = u * dirZ - across * dirX;
            const lift = T[o + 6] + T[o + 7] * (dx - x0) + T[o + 8] * (dz - z0)
                - ground - slopeX * dx - slopeZ * dz + Math.sqrt(rr - dd) - r;
            if (lift > best) best = lift;
        }
        return best;
    }
}

/** How far a wheel stands over the sim's ground where a road is drawn this far over it (m). */
export function roadStep(lift: number): number {
    if (lift <= HIGHEST) return Math.max(0, lift);
    return HIGHEST * Math.max(0, 1 - (lift - HIGHEST) / (GIVE_UP - HIGHEST));
}

let current: DrawnRoads | null = null;

/** The roads of the map on screen (world/mapScene.ts), null without one. */
export function setDrawnRoads(roads: DrawnRoads | null): void {
    current = roads;
}

export function drawnRoads(): DrawnRoads | null {
    return current;
}

/** Height of what is drawn under a car at (x, z): the road, or the sim's ground where there is none. */
export function drawnGround(world: SimWorld, x: number, z: number): number {
    const ground = world.groundHeight(x, z);
    return current ? ground + roadStep(current.heightAt(x, z) - ground) : ground;
}
