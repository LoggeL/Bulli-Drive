import type { RenderTier } from '../effects/renderQuality.js';
import type { CoverQuality } from './groundCover.js';
import type { CellDistances } from './kitCells.js';
import { TERRAIN_GRID } from './terrain.js';
import type { RoadSight } from './roads.js';
import type { TerrainGridConfig } from './terrainGrid.js';
import type { TreeQuality } from './trees.js';

// Detail levels of the map world (docs/phase-3-design.md 10; the fourth
// level, mid, is deviation A60): high on desktops, low on phones (tier
// low), software for CPU rasterizers (the E2E runs), and mid for desktops
// whose GPU cannot hold the frame rate at the lowest pixel ratio (the
// adaptive quality steps down to it) or with ?detail=mid. The render tier
// (lighting, materials) stays what it is; mid only shortens distances and
// thins out the scatter.

export type WorldDetail = 'high' | 'mid' | 'low' | 'software';

export interface WorldQuality {
    detail: WorldDetail;
    terrain: TerrainGridConfig;
    kit: CellDistances;
    // Sight of the road layers (m); without an entry a layer is always drawn
    roads: RoadSight;
    // Sight per instanced kind (m); street furniture, rocks and rails have
    // their full model up to the near distance, a lighter one beyond
    sight: { trees: number; scatter: number; rocks: number; rocksNear: number; rails: number; railsNear: number; furniture: number; furnitureNear: number };
    // Share of the client's scatter that is drawn
    scatter: number;
    // Grass, bushes and stones around the camera (null: none)
    cover: CoverQuality | null;
    // Models and pictures of the trees (software WebGL: crossed cards)
    trees: TreeQuality;
}

export const WORLD_QUALITY: Record<WorldDetail, WorldQuality> = {
    high: {
        detail: 'high',
        terrain: TERRAIN_GRID.high,
        kit: { lod0: 60, lod1: 180, sight: 4000, hysteresis: 8, shadowReach: 110, nearLod: 0 },
        roads: {},
        sight: { trees: 1200, scatter: 260, rocks: 700, rocksNear: 95, rails: 900, railsNear: 60, furniture: 300, furnitureNear: 70 },
        scatter: 1,
        cover: {
            grass: { cell: 5, sight: 30, perCell: 250 },
            meadow: { cell: 12, sight: 88, perCell: 300, scale: 1.45 },
            bushes: { cell: 40, sight: 250, perCell: 72 }, bushNear: 70,
            stones: { cell: 10, sight: 45, perCell: 44 }
        },
        trees: { near: 62, mid: 140, sight: 2400 }
    },
    mid: {
        detail: 'mid',
        terrain: TERRAIN_GRID.mid,
        kit: { lod0: 45, lod1: 140, sight: 1600, hysteresis: 8, shadowReach: 90, nearLod: 0 },
        roads: { walk: 1000 },
        sight: { trees: 700, scatter: 180, rocks: 450, rocksNear: 60, rails: 500, railsNear: 40, furniture: 220, furnitureNear: 50 },
        scatter: 0.75,
        cover: {
            grass: { cell: 5, sight: 22, perCell: 160 },
            meadow: { cell: 12, sight: 60, perCell: 190, scale: 1.5 },
            bushes: { cell: 40, sight: 170, perCell: 56 }, bushNear: 45,
            stones: null
        },
        trees: { near: 40, mid: 95, sight: 1500 }
    },
    low: {
        detail: 'low',
        terrain: TERRAIN_GRID.low,
        // Phones: LOD1 up close (no cornices), LOD2 beyond (design 10); the
        // near cells are the small ones, so fewer pieces cast shadows
        kit: { lod0: 50, lod1: 110, sight: 650, hysteresis: 6, shadowReach: 60, nearLod: 1, midLod: 2, shadowLod: 2, coarseFrom: 55 },
        roads: { walk: 420, pavers: 420, dirt: 700, gravel: 700, sand: 700 },
        sight: { trees: 500, scatter: 120, rocks: 300, rocksNear: 45, rails: 320, railsNear: 0, furniture: 160, furnitureNear: 35 },
        scatter: 0.55,
        cover: {
            grass: { cell: 5, sight: 18, perCell: 110, scale: 1.1 },
            meadow: { cell: 10, sight: 52, perCell: 84, scale: 1.55, open: true },
            bushes: { cell: 40, sight: 130, perCell: 40 }, bushNear: 28,
            stones: null
        },
        trees: { near: 0, mid: 62, sight: 900 }
    },
    software: {
        detail: 'software',
        terrain: TERRAIN_GRID.software,
        // Software WebGL: boxes with the atlas everywhere (LOD2), in 125 m
        // cells up to the sight of 220 m (design 10), where a CPU
        // rasterizer pays for every vertex
        kit: { lod0: -1, lod1: 250, sight: 220, hysteresis: 6, shadowReach: 0, nearLod: 2 },
        roads: {},
        sight: { trees: 220, scatter: 60, rocks: 160, rocksNear: 0, rails: 200, railsNear: 0, furniture: 90, furnitureNear: 0 },
        scatter: 0.3,
        cover: null,
        trees: { near: 0, mid: 0, sight: 220 }
    }
};

const DETAIL_OVERRIDE = new Set<WorldDetail>(['high', 'mid', 'low', 'software']);

/** The detail level for a render tier; ?detail=high|mid|low|software overrides it. */
export function worldDetailFor(tier: RenderTier, search = ''): WorldDetail {
    const forced = new URLSearchParams(search).get('detail');
    if (forced && DETAIL_OVERRIDE.has(forced as WorldDetail)) return forced as WorldDetail;
    return tier === 'desktop' ? 'high' : tier === 'mobile' ? 'low' : 'software';
}
