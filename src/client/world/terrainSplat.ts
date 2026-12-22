import type { Heightfield } from '../../shared/map/heightfield.js';
import { zoneCols } from '../../shared/map/heightfield.js';
import { SURFACE, ZONE } from '../../shared/map/types.js';

// Splat maps of the terrain shading (docs/phase-3-design.md 8.1, "Optik"):
// the baked surface layer (one ID per 2 m grid point) turned into blend
// weights, one texel per grid point, filtered and mip-mapped by the GPU, so
// a sand patch fades into the grass over a grid cell and far rings sample a
// smooth average instead of flickering between IDs.
//
//   A: R sand (dry or wet, also the sea floor), G wet (wet sand, sea
//      floor), B dirt, A gravel
//   B: R rock, G lush grass (lawns of the residential streets and the
//      park; elsewhere the dry golden grass of the base), B paved (under
//      roads and lots: packed earth), A 0
//
// Grass is what is left: 1 - (sand + dirt + gravel + rock + paved).

export interface TerrainSplat {
    width: number;
    height: number;
    a: Uint8Array;
    b: Uint8Array;
}

const LUSH_ZONES = new Set<number>([ZONE.residential, ZONE.park]);
const YARD_ZONES = new Set<number>([ZONE.downtown, ZONE.industrial]);

/** Weights (0..255) per grid point for one surface ID and zone, into a[k..k+3] and b[k..k+3]. */
export function splatTexel(surface: number, zone: number, a: Uint8Array, b: Uint8Array, k: number): void {
    a[k] = a[k + 1] = a[k + 2] = a[k + 3] = 0;
    b[k] = b[k + 1] = b[k + 2] = b[k + 3] = 0;
    switch (surface) {
        case SURFACE.sand: a[k] = 255; break;
        case SURFACE.wetSand: a[k] = 255; a[k + 1] = 255; break;
        case SURFACE.water: a[k] = 255; a[k + 1] = 255; break;
        case SURFACE.dirt: a[k + 2] = 255; break;
        case SURFACE.gravel: a[k + 3] = 255; break;
        case SURFACE.rock: b[k] = 255; break;
        case SURFACE.snow: b[k + 3] = 255; break;
        case SURFACE.ice: b[k + 3] = 255; a[k + 1] = 255; break;
        case SURFACE.asphalt:
        case SURFACE.concrete:
        case SURFACE.wood:
            b[k + 2] = 255;
            break;
        default:
            if (LUSH_ZONES.has(zone)) b[k + 1] = 255;
            else if (YARD_ZONES.has(zone)) {
                // Between houses and sheds: trodden earth and gravel, weeds
                a[k + 2] = 105;
                a[k + 3] = 95;
            }
    }
}

export function buildTerrainSplat(hf: Heightfield): TerrainSplat {
    const { cols, rows, cellSize, zoneCell } = hf.spec;
    const a = new Uint8Array(cols * rows * 4);
    const b = new Uint8Array(cols * rows * 4);
    const zc = zoneCols(hf.spec);
    const perZone = zoneCell / cellSize;
    for (let j = 0; j < rows; j++) {
        const zj = Math.min(zc - 1, Math.floor(j / perZone));
        for (let i = 0; i < cols; i++) {
            const zi = Math.min(zc - 1, Math.floor(i / perZone));
            const p = j * cols + i;
            splatTexel(hf.surface[p], hf.zones[zj * zc + zi], a, b, p * 4);
        }
    }
    // Smoothly feather all terrain splat channels so 2 m heightfield cells never
    // show binary staircase edges on beaches, wet sand, snow/ice, rock or road verges
    blurChannel(a, cols, rows, 0, SPLAT_BLUR); // sand
    blurChannel(a, cols, rows, 1, SPLAT_BLUR); // wetSand / ice flag
    blurChannel(a, cols, rows, 2, VERGE_BLUR); // dirt
    blurChannel(a, cols, rows, 3, VERGE_BLUR); // gravel
    blurChannel(b, cols, rows, 0, SPLAT_BLUR); // rock
    blurChannel(b, cols, rows, 1, LAWN_BLUR);  // lush grass / lawn
    blurChannel(b, cols, rows, 2, VERGE_BLUR); // paved earth under roads/lots
    blurChannel(b, cols, rows, 3, SPLAT_BLUR); // snow / ice

    // Preserve total exclusive surface weight <= 255 where different blur radii overlap
    const count = cols * rows;
    for (let p = 0; p < count; p++) {
        const k = p * 4;
        const total = a[k] + a[k + 2] + a[k + 3] + b[k] + b[k + 1] + b[k + 2] + b[k + 3];
        if (total > 255) {
            const s = 255 / total;
            a[k] = Math.floor(a[k] * s);
            a[k + 2] = Math.floor(a[k + 2] * s);
            a[k + 3] = Math.floor(a[k + 3] * s);
            b[k] = Math.floor(b[k] * s);
            b[k + 1] = Math.floor(b[k + 1] * s);
            b[k + 2] = Math.floor(b[k + 2] * s);
            b[k + 3] = Math.floor(b[k + 3] * s);
        }
    }
    return { width: cols, height: rows, a, b };
}

// Lawns fade out over this many grid points (the zones' edges are the 8 m
// steps of the zone layer, which would show as straight lines)
const LAWN_BLUR = 5;
// Natural biome layers (sand, wet sand, rock, snow/ice) feather over 2 texels (4 m);
// narrower road-verge layers (dirt, gravel, paved earth) feather over 1 texel (2 m)
export const SPLAT_BLUR = 2;
export const VERGE_BLUR = 1;

/** Box blur (radius r texels, two passes) of one channel of an RGBA array, in place. */
export function blurChannel(data: Uint8Array, width: number, height: number, channel: number, r: number): void {
    blurLines(data, height, width, width * 4, 4, channel, r);
    blurLines(data, width, height, 4, width * 4, channel, r);
}

// `count` lines of `length` texels: `line` and `step` are the byte strides
// between lines and between the texels of one
function blurLines(data: Uint8Array, count: number, length: number, line: number, step: number, channel: number, r: number): void {
    const window = 2 * r + 1;
    const source = new Uint8Array(length + window);
    for (let i = 0; i < count; i++) {
        const base = i * line + channel;
        // The line with its ends repeated r texels outwards
        const first = data[base], last = data[base + (length - 1) * step];
        for (let k = 0; k < r; k++) source[k] = first;
        let any = 0;
        for (let k = 0, p = base; k < length; k++, p += step) any |= source[k + r] = data[p];
        // Most channels are empty on most lines
        if (!any) continue;
        for (let k = length + r; k < length + window; k++) source[k] = last;
        let sum = 0;
        for (let k = 0; k < window; k++) sum += source[k];
        for (let k = 0, p = base; k < length; k++, p += step) {
            data[p] = Math.round(sum / window);
            sum += source[k + window] - source[k];
        }
    }
}
