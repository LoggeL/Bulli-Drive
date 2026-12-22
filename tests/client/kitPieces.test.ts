// @vitest-environment happy-dom
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { groupsOf, type KitCatalog, type KitPieceData } from '../../src/client/world/kit.js';
import { kitPiecesOf } from '../../src/client/world/kitPieces.js';
import { createWorldMaterials } from '../../src/client/world/materials.js';
import { MapWorld } from '../../src/client/world/mapWorld.js';
import { WORLD_QUALITY } from '../../src/client/world/worldQuality.js';
import { MAP_IDS } from '../../src/shared/map/registry.js';
import { loadTestMap } from './loadTestMap.js';

// Which part of the building kit a map loads (src/client/world/kitPieces.ts):
// the kit's groups come by the pieces listed there, so a piece missing from
// the list would be a building missing from the map, without an error.

const ROOT = path.resolve(__dirname, '../..');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'public/models/kit/manifest.json'), 'utf8')) as {
    groups: Record<string, { pieces: Record<string, unknown> }>;
};

vi.mock('../../src/client/world/textures.js', async () => {
    const { Texture } = await import('three');
    return {
        worldTexture: () => new Texture(),
        cloneWorldTexture: (source: InstanceType<typeof Texture>) => source.clone(),
        whenWorldTextureLoaded: () => Promise.resolve()
    };
});

// A catalogue that has every piece (one triangle each) and notes which are asked for
function recordingCatalog(): { catalog: KitCatalog; asked: Set<string> } {
    const asked = new Set<string>();
    const lod = {
        positions: new Float32Array(9), normals: new Float32Array(9), uvs: new Float32Array(6),
        colors: new Float32Array(9), index: new Uint32Array([0, 1, 2])
    };
    const get = (id: string): KitPieceData => {
        asked.add(id);
        return { id, category: 'building', lods: [lod, lod, lod], lodDistances: [60, 180] };
    };
    return { catalog: { pieces: { get } as unknown as KitCatalog['pieces'], material: new THREE.MeshBasicMaterial(), textures: [] }, asked };
}

describe('the kit pieces of a map', () => {
    it.each(MAP_IDS)('are exactly those the world of %s draws, all of them in the kit', mapId => {
        const map = loadTestMap(mapId);
        const world = new MapWorld(map, 'desktop', createWorldMaterials('desktop'), WORLD_QUALITY.high, null);
        const { catalog, asked } = recordingCatalog();
        world.attachKit(catalog);
        world.dispose();
        const pieces = kitPiecesOf(map);
        expect([...pieces].sort()).toEqual([...asked].sort());
        const inKit = new Set(Object.values(manifest.groups).flatMap(group => Object.keys(group.pieces)));
        expect([...pieces].filter(piece => !inKit.has(piece))).toEqual([]);
    }, 20_000);

    it('load the chalets for the Alps only, and no Californian houses there', () => {
        const groups = (mapId: 'alpen-pass' | 'bulli-bay') => groupsOf(manifest, kitPiecesOf(loadTestMap(mapId)));
        expect(groups('alpen-pass')).toContain('alpine');
        for (const group of ['spanish', 'downtown', 'beach']) {
            expect(groups('alpen-pass')).not.toContain(group);
            expect(groups('bulli-bay')).toContain(group);
        }
        expect(groups('bulli-bay')).not.toContain('alpine');
    }, 20_000);
});
