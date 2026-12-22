import { hashMix, hashUnit } from '../../shared/map/buildings.js';
import { billboardReservedBox, boostPadReservedBox, heroPropReservedBoxes } from '../../shared/map/discoverySchema.js';
import { pointInPolygon, type Vec2 } from '../../shared/map/geometry.js';
import type { Heightfield } from '../../shared/map/heightfield.js';
import { jumpZone, type MapData } from '../../shared/map/mapData.js';
import { junctionRadius } from '../../shared/map/roadNetwork.js';
import { placementBox, type OBox } from '../../shared/map/structures.js';

// What the ground looks like besides its surface layer: how far it is from
// a road's edge (the verge: gravel, earth, then grass), where buildings and
// props keep the grass away, and where water gathers (greener hollows). One
// RGBA texel per grid point of the heightfield, computed from the map when
// the world is built, so a changed map needs nothing by hand. The terrain
// shader, the roads and the ground cover read it (groundGlsl.ts).
//
//   R distance to the outer edge of a paved road, its sidewalk or a paved
//     lot (m, negative on it), as (d + MASK_NEAR) / MASK_RANGE
//   G the same for unpaved tracks (dirt, gravel, sand, snow, ice)
//   B 1 in the open, 0 at a building, landmark or prop
//   A moisture: 0 on ridges, 1 where the slopes drain to
//
// `kerb`: 1 where the nearest road has a kerb or sidewalk (town ground,
// lawns up to the stone), 0 along country roads (a gravel verge).

export const MASK_NEAR = 4;
export const MASK_RANGE = 16;
const FAR = MASK_RANGE - MASK_NEAR;

export interface GroundMask {
    width: number;
    height: number;
    data: Uint8Array;
    kerb: Uint8Array;
}

/** A distance (m) as the texel stores it. */
export function encodeDistance(d: number): number {
    return Math.round(Math.min(1, Math.max(0, (d + MASK_NEAR) / MASK_RANGE)) * 255);
}

export function buildGroundMask(map: MapData, hf: Heightfield = map.hf): GroundMask {
    const { cols, rows, cellSize, originX, originZ } = hf.spec;
    const count = cols * rows;
    const paved = new Float32Array(count).fill(FAR);
    const track = new Float32Array(count).fill(FAR);
    const kerb = new Uint8Array(count);
    const { net } = map;

    // Calls `visit` for the grid points of a box (world coordinates)
    const each = (minX: number, minZ: number, maxX: number, maxZ: number, visit: (p: number, x: number, z: number) => void) => {
        const i0 = Math.max(0, Math.ceil((minX - originX) / cellSize)), i1 = Math.min(cols - 1, Math.floor((maxX - originX) / cellSize));
        const j0 = Math.max(0, Math.ceil((minZ - originZ) / cellSize)), j1 = Math.min(rows - 1, Math.floor((maxZ - originZ) / cellSize));
        for (let j = j0; j <= j1; j++) {
            for (let i = i0; i <= i1; i++) visit(j * cols + i, originX + i * cellSize, originZ + j * cellSize);
        }
    };
    const isPaved = (surface: string) => surface === 'asphalt' || surface === 'concrete' || surface === 'pavers' || surface === 'wood';

    // Roads: distance from the chord between samples about 3 m apart
    for (const edge of net.edges) {
        const p = edge.profile;
        const target = isPaved(p.surface) ? paved : track;
        const walk = (side: 'left' | 'right') => (p.sidewalk[side] > 0 ? p.sidewalk[side] : p.curb[side] ? 0.3 : 0);
        const outerLeft = edge.halfWidth + walk('left'), outerRight = edge.halfWidth + walk('right');
        const hasKerb = walk('left') + walk('right') > 0 ? 1 : 0;
        const reach = Math.max(outerLeft, outerRight) + FAR;
        const samples = edge.samples;
        for (let k = 0; k < samples.length - 1; k += 3) {
            const a = samples[k], b = samples[Math.min(samples.length - 1, k + 3)];
            const dx = b.x - a.x, dz = b.z - a.z;
            const length2 = dx * dx + dz * dz;
            if (length2 < 1e-9) continue;
            const length = Math.sqrt(length2);
            each(Math.min(a.x, b.x) - reach, Math.min(a.z, b.z) - reach, Math.max(a.x, b.x) + reach, Math.max(a.z, b.z) + reach, (q, x, z) => {
                const t = Math.min(1, Math.max(0, ((x - a.x) * dx + (z - a.z) * dz) / length2));
                const ex = x - a.x - dx * t, ez = z - a.z - dz * t;
                // The left normal of (dx, dz) is (dz, -dx): the sign of the side
                const left = (ex * dz - ez * dx) / length >= 0;
                const d = Math.sqrt(ex * ex + ez * ez) - (left ? outerLeft : outerRight);
                if (d < target[q]) {
                    target[q] = d;
                    if (target === paved) kerb[q] = hasKerb;
                }
            });
        }
    }
    // Junctions: the rounded fill between the trimmed roads
    for (const node of net.nodes) {
        const r = junctionRadius(net, node);
        if (r <= 0) continue;
        const surfaces = node.ends.map(end => net.edges[end.edge].profile);
        const target = surfaces.some(p => isPaved(p.surface)) ? paved : track;
        const reach = r + FAR;
        each(node.x - reach, node.z - reach, node.x + reach, node.z + reach, (q, x, z) => {
            const d = Math.sqrt((x - node.x) ** 2 + (z - node.z) ** 2) - r + 0.5;
            if (d < target[q]) target[q] = d;
        });
    }
    // Lots and plazas
    net.areas.forEach((area, k) => {
        const target = isPaved(area.surface) ? paved : track;
        const b = k * 4;
        const bounds = net.areaBounds;
        each(bounds[b] - FAR, bounds[b + 1] - FAR, bounds[b + 2] + FAR, bounds[b + 3] + FAR, (q, x, z) => {
            const outline = outlineDistance(area.polygon, x, z);
            if (outline > FAR && target[q] <= -MASK_NEAR) return;
            const d = pointInPolygon(area.polygon, x, z) ? -outline : outline;
            if (d < target[q]) target[q] = d;
        });
    });

    const data = new Uint8Array(count * 4);
    for (let p = 0; p < count; p++) {
        data[p * 4] = encodeDistance(paved[p]);
        data[p * 4 + 1] = encodeDistance(track[p]);
        data[p * 4 + 2] = 255;
    }
    for (const box of keepClear(map)) {
        const r = Math.sqrt(box.hw * box.hw + box.hd * box.hd) + 3;
        each(box.x - r, box.z - r, box.x + r, box.z + r, (q, x, z) => {
            const dx = x - box.x, dz = z - box.z;
            // Local +z is (ux, uz), local +x is (uz, -ux)
            const lx = Math.abs(dx * box.uz - dz * box.ux) - box.hw, lz = Math.abs(dx * box.ux + dz * box.uz) - box.hd;
            const d = lx > 0 && lz > 0 ? Math.sqrt(lx * lx + lz * lz) : Math.max(lx, lz);
            const open = Math.round(Math.min(1, Math.max(0, (d + 0.6) / 2.2)) * 255);
            if (open < data[q * 4 + 2]) data[q * 4 + 2] = open;
        });
    }
    const moisture = buildMoisture(hf);
    for (let p = 0; p < count; p++) data[p * 4 + 3] = moisture[p];
    return { width: cols, height: rows, data, kerb };
}

// Boxes without vegetation: buildings, landmarks, props, pads and ramps
function keepClear(map: MapData): OBox[] {
    return [
        ...map.buildings.map(placementBox), ...map.structures.map(placementBox),
        ...(map.heroProps ?? []).flatMap(prop => {
            const boxes = heroPropReservedBoxes(prop);
            return boxes.length ? boxes : [{ x: prop.x, z: prop.z, hw: 3, hd: 3, ux: 0, uz: 1 }];
        }),
        ...(map.billboards ?? []).map(billboardReservedBox),
        ...(map.boostPads ?? []).map(boostPadReservedBox),
        ...(map.ramps ?? []).map(ramp => {
            // The ramp itself, not its run-up and landing
            const zone = jumpZone(ramp);
            return { ...zone, x: ramp.x, z: ramp.z, hw: Math.min(zone.hw, 5), hd: Math.min(zone.hd, 8) };
        })
    ];
}

function outlineDistance(polygon: readonly Vec2[], x: number, z: number): number {
    let best = Infinity;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
        const ax = polygon[j][0], az = polygon[j][1];
        const dx = polygon[i][0] - ax, dz = polygon[i][1] - az;
        const l2 = dx * dx + dz * dz;
        const t = l2 > 0 ? Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / l2)) : 0;
        const ex = x - ax - dx * t, ez = z - az - dz * t;
        best = Math.min(best, ex * ex + ez * ez);
    }
    return Math.sqrt(best);
}

// Grid points of the heightfield per cell of the runoff (8 m)
const RUNOFF_STEP = 4;

/**
 * Where the rain gathers, 0..255 per grid point: the water of every 8 m cell
 * runs to its lowest neighbour, cells that collect much of it are gullies
 * and valley floors; hollows add to it, crests take away.
 */
export function buildMoisture(hf: Heightfield): Uint8Array {
    const { cols, rows, heightScale, cellSize } = hf.spec;
    const n = Math.floor((cols - 1) / RUNOFF_STEP) + 1, m = Math.floor((rows - 1) / RUNOFF_STEP) + 1;
    const count = n * m;
    const h = new Float32Array(count);
    for (let j = 0; j < m; j++) {
        for (let i = 0; i < n; i++) h[j * n + i] = hf.q[j * RUNOFF_STEP * cols + i * RUNOFF_STEP] * heightScale + 0.02 * hashUnit(hashMix(i, j));
    }
    const smooth = boxBlur(h, n, m, 4);
    const order = new Uint32Array(count);
    for (let k = 0; k < count; k++) order[k] = k;
    order.sort((a, b) => h[b] - h[a]);
    const water = new Float32Array(count).fill(1);
    for (const k of order) {
        const i = k % n, j = (k - i) / n;
        let best = -1, steepest = 0;
        for (let dj = -1; dj <= 1; dj++) {
            for (let di = -1; di <= 1; di++) {
                const ii = i + di, jj = j + dj;
                if ((!di && !dj) || ii < 0 || jj < 0 || ii >= n || jj >= m) continue;
                const drop = (h[k] - h[jj * n + ii]) / (di && dj ? Math.SQRT2 : 1);
                if (drop > steepest) { steepest = drop; best = jj * n + ii; }
            }
        }
        if (best >= 0) water[best] += water[k];
    }
    const wet = new Float32Array(count);
    const cell = cellSize * RUNOFF_STEP;
    for (let k = 0; k < count; k++) {
        const run = Math.min(1, Math.max(0, (Math.log(water[k]) - 1.4) / 3.6));
        // Metres below the mean of the 72 m around
        const hollow = Math.min(1, Math.max(-1, (smooth[k] - h[k]) / (0.35 * cell)));
        wet[k] = Math.min(1, Math.max(0, 0.32 + 0.62 * run + 0.34 * hollow));
    }
    const soft = boxBlur(boxBlur(wet, n, m, 1), n, m, 1);
    const out = new Uint8Array(cols * rows);
    for (let j = 0; j < rows; j++) {
        const v = Math.min(m - 1.001, j / RUNOFF_STEP), j0 = Math.floor(v), fv = v - j0;
        for (let i = 0; i < cols; i++) {
            const u = Math.min(n - 1.001, i / RUNOFF_STEP), i0 = Math.floor(u), fu = u - i0;
            const k = j0 * n + i0;
            const top = soft[k] + (soft[k + 1] - soft[k]) * fu, bottom = soft[k + n] + (soft[k + n + 1] - soft[k + n]) * fu;
            out[j * cols + i] = Math.round((top + (bottom - top) * fv) * 255);
        }
    }
    return out;
}

function boxBlur(source: Float32Array, width: number, height: number, r: number): Float32Array {
    const mid = new Float32Array(source.length), out = new Float32Array(source.length);
    for (let j = 0; j < height; j++) {
        let sum = 0;
        for (let k = -r; k <= r; k++) sum += source[j * width + Math.min(width - 1, Math.max(0, k))];
        for (let i = 0; i < width; i++) {
            mid[j * width + i] = sum / (2 * r + 1);
            sum += source[j * width + Math.min(width - 1, i + r + 1)] - source[j * width + Math.max(0, i - r)];
        }
    }
    for (let i = 0; i < width; i++) {
        let sum = 0;
        for (let k = -r; k <= r; k++) sum += mid[Math.min(height - 1, Math.max(0, k)) * width + i];
        for (let j = 0; j < height; j++) {
            out[j * width + i] = sum / (2 * r + 1);
            sum += mid[Math.min(height - 1, j + r + 1) * width + i] - mid[Math.max(0, j - r) * width + i];
        }
    }
    return out;
}
