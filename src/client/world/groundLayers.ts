import type { Heightfield } from '../../shared/map/heightfield.js';
import { zoneCols } from '../../shared/map/heightfield.js';
import type { MapData } from '../../shared/map/mapData.js';
import { ZONE } from '../../shared/map/types.js';
import { buildGroundMask } from './groundMask.js';
import { blurChannel, buildTerrainSplat } from './terrainSplat.js';
import { TREE_SIZE, treeSpecies } from './treeSpecies.js';

// Everything the shaders know about the ground, one texel per grid point of
// the heightfield, in four RGBA layers of one array texture (one sampler):
//
//   0, 1  surface weights (terrainSplat.ts)
//   2     distances to the roads, open ground, moisture (groundMask.ts)
//   3     R crowns of the trees from above (their shade beyond the shadow
//         map, sparse grass below them), G town: 1 where the nearest road has
//         a kerb, B wild land that carries chaparral, A 255

export const GROUND_LAYERS = 4;

export interface GroundLayers {
    width: number;
    height: number;
    data: Uint8Array;
}

// Share of the ground that bushes may cover per zone
const WILD: Record<number, number> = {
    [ZONE.wild]: 1, [ZONE.hills]: 1, [ZONE.cliffs]: 0.75, [ZONE.ranch]: 0.35, [ZONE.dunes]: 0.25
};

export function buildGroundLayers(map: MapData, hf: Heightfield = map.hf): GroundLayers {
    const { cols, rows, cellSize, zoneCell, originX, originZ } = hf.spec;
    const count = cols * rows;
    const data = new Uint8Array(count * 4 * GROUND_LAYERS);
    const splat = buildTerrainSplat(hf);
    data.set(splat.a, 0);
    data.set(splat.b, count * 4);
    const mask = buildGroundMask(map, hf);
    data.set(mask.data, count * 8);

    const land = data.subarray(count * 12);
    const zc = zoneCols(hf.spec), perZone = zoneCell / cellSize;
    for (let j = 0; j < rows; j++) {
        const zj = Math.min(zc - 1, Math.floor(j / perZone)) * zc;
        for (let i = 0; i < cols; i++) {
            const p = j * cols + i;
            land[p * 4 + 1] = mask.kerb[p] * 255;
            land[p * 4 + 2] = Math.round(255 * (WILD[hf.zones[zj + Math.min(zc - 1, Math.floor(i / perZone))]] ?? 0));
            land[p * 4 + 3] = 255;
        }
    }
    // The zones are 8 m squares
    blurChannel(land, cols, rows, 2, 6);
    for (const plant of map.plants) {
        const species = treeSpecies(plant, map);
        if (!species) continue;
        const r = TREE_SIZE[species].radius * plant.size, reach = r * 1.15;
        const i0 = Math.max(0, Math.ceil((plant.x - reach - originX) / cellSize)), i1 = Math.min(cols - 1, Math.floor((plant.x + reach - originX) / cellSize));
        const j0 = Math.max(0, Math.ceil((plant.z - reach - originZ) / cellSize)), j1 = Math.min(rows - 1, Math.floor((plant.z + reach - originZ) / cellSize));
        for (let j = j0; j <= j1; j++) {
            for (let i = i0; i <= i1; i++) {
                const dx = originX + i * cellSize - plant.x, dz = originZ + j * cellSize - plant.z;
                const t = Math.min(1, Math.max(0, (1.15 - Math.sqrt(dx * dx + dz * dz) / r) / 0.55));
                const v = Math.round(235 * t * t * (3 - 2 * t)), k = (j * cols + i) * 4;
                if (v > land[k]) land[k] = v;
            }
        }
    }
    return { width: cols, height: rows, data };
}
