import type { Plant } from '../../shared/map/plants.js';
import type { MapData } from '../../shared/map/mapData.js';
import { heightAt, zoneAt } from '../../shared/map/heightfield.js';
import { ZONE } from '../../shared/map/types.js';
import { fbm } from './terrainGrid.js';

// Which tree stands on an oak or cypress of the plant list (shared/map/
// plants.ts keeps the positions, sizes and colliders; the look is the
// client's). Species grow in groves: slow noise per species decides, with a
// little chance per tree, so a wood of pines has a few oaks at its edge.

export type TreeSpecies = 'oak' | 'pine' | 'eucalyptus' | 'cypress' | 'column' | 'beech' | 'spruce';
export const TREE_SPECIES: readonly TreeSpecies[] = ['oak', 'pine', 'eucalyptus', 'cypress', 'column', 'beech', 'spruce'];

// Crown radius and height (m) at size 1
export const TREE_SIZE: Record<TreeSpecies, { radius: number; height: number }> = {
    oak: { radius: 5.0, height: 8.4 },
    pine: { radius: 4.0, height: 12.5 },
    eucalyptus: { radius: 3.9, height: 15.5 },
    cypress: { radius: 4.6, height: 9.2 },
    column: { radius: 1.05, height: 10.5 },
    beech: { radius: 4.2, height: 10.5 },
    spruce: { radius: 2.7, height: 15 }
};

/** Height (m) above which the alpine and forge maps carry snow (terrain.ts, the middle of the snow line). */
export const SNOW_HEIGHT: Record<string, number> = { alpine: 35, forge: 74 };

const chance = (seed: number, k: number) => ((Math.imul(seed + 1, 2654435761 + k * 2) >>> 8) % 1000) / 1000;

function grove(options: readonly [TreeSpecies, number][], x: number, z: number, seed: number): TreeSpecies {
    let best: TreeSpecies = options[0][0], top = -Infinity;
    options.forEach(([species, weight], k) => {
        const v = fbm(x / 170 + k * 31.7, z / 170 - k * 17.9, 3) + weight + 0.16 * chance(seed, k);
        if (v > top) {
            top = v;
            best = species;
        }
    });
    return best;
}

export function treeSpecies(plant: Plant, map: MapData): TreeSpecies | null {
    if (plant.kind !== 'oak' && plant.kind !== 'cypress') return null;
    const { biome } = map.atmosphere;
    const { x, z, seed } = plant;
    const y = heightAt(map.hf, x, z);
    if (biome === 'alpine') {
        // Spruces up to the summit, broadleaved trees down in the valley
        if (plant.kind === 'cypress' || y > SNOW_HEIGHT.alpine - 8) return 'spruce';
        return grove([['beech', 0.02], ['spruce', 0]], x, z, seed);
    }
    if (biome === 'forge' && y > SNOW_HEIGHT.forge - 15) return 'spruce';
    const zone = zoneAt(map.hf, x, z);
    const garden = zone === ZONE.residential || zone === ZONE.park || zone === ZONE.downtown;
    if (plant.kind === 'cypress') {
        // Slim columns in the gardens, wide wind-shaped crowns in the wild
        if (garden) return chance(seed, 7) < 0.7 ? 'column' : 'cypress';
        return grove([['cypress', 0.05], ['pine', 0]], x, z, seed);
    }
    if (garden) return grove([['oak', 0.08], ['eucalyptus', -0.05]], x, z, seed);
    return grove([['oak', 0.11], ['pine', 0], ['eucalyptus', 0.0]], x, z, seed);
}
