import * as THREE from 'three';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openKit } from '../../src/client/world/kit.js';

// Loading the building kit by group (src/client/world/kit.ts): the maps of
// one page share what has been loaded, and a group that failed may be asked
// for again. The loaders are stand-ins; a "GLB" is a scene with one piece.

const network = vi.hoisted(() => ({ requests: [] as string[], failing: new Set<string>() }));

vi.mock('../../src/client/assets/gltfLoader.js', () => ({ getKTX2Loader: () => Promise.resolve({}) }));
vi.mock('three/examples/jsm/loaders/GLTFLoader.js', () => ({
    GLTFLoader: class {
        setMeshoptDecoder() { /* not needed */ }
        setKTX2Loader() { /* not needed */ }
        loadAsync(url: string) {
            const name = /kit_(\w+)\.glb/.exec(url)![1];
            network.requests.push(name);
            if (network.failing.has(name)) return Promise.reject(new Error('HTTP 503'));
            const scene = new THREE.Group(), piece = new THREE.Group();
            piece.name = `${name}_piece`;
            piece.userData = { kit_piece: piece.name, category: 'building' };
            const mesh = new THREE.Mesh(new THREE.PlaneGeometry(), new THREE.MeshStandardMaterial());
            mesh.name = `${piece.name}_lod0`;
            piece.add(mesh);
            scene.add(piece);
            return Promise.resolve({ scene });
        }
    }
}));

const group = (name: string) => ({ file: `kit_${name}.glb`, hash: 'x', bytes: 1, pieces: { [`${name}_piece`]: {} } });
const manifest = { atlas: {}, groups: { alpine: group('alpine'), arena: group('arena'), spanish: group('spanish') } };

describe('the kit library', () => {
    beforeEach(() => {
        network.requests.length = 0;
        network.failing.clear();
        vi.stubGlobal('fetch', () => Promise.resolve(new Response(JSON.stringify(manifest))));
    });
    const open = () => openKit({} as THREE.WebGLRenderer, 'desktop');

    it('fetches the groups of the pieces asked for, each once, and keeps those of the map before', async () => {
        const kit = await open();
        const first = await kit.load(['arena_piece', 'spanish_piece']);
        expect(network.requests).toEqual(['arena', 'spanish']);
        expect([...first.pieces.keys()].sort()).toEqual(['arena_piece', 'spanish_piece']);
        const second = await kit.load(['alpine_piece', 'arena_piece']);
        expect(network.requests).toEqual(['arena', 'spanish', 'alpine']);
        // The next map's catalogue has its pieces, and the same one material
        expect(second.pieces.get('alpine_piece')!.lods).toHaveLength(1);
        expect(second.pieces.get('arena_piece')!.lods).toHaveLength(1);
        expect(second.material).toBe(first.material);
    });

    it('tries a group that failed again the next time', async () => {
        const kit = await open();
        network.failing.add('alpine');
        await expect(kit.load(['alpine_piece'])).rejects.toThrow('HTTP 503');
        network.failing.clear();
        expect((await kit.load(['alpine_piece'])).pieces.has('alpine_piece')).toBe(true);
        expect(network.requests).toEqual(['alpine', 'alpine']);
    });
});
