import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { buildRoadNetwork } from '../../src/shared/map/roadNetwork.js';
import { chunkOf, ChunkView, SHADOW_REACH } from '../../src/client/world/chunkedInstances.js';
import { ChunkedMesh } from '../../src/client/world/chunkedMesh.js';
import { buildRoadGeometry } from '../../src/client/world/roadGeometry.js';
import { Roads } from '../../src/client/world/roads.js';
import { edge, network, node, PROFILE } from '../shared/map/fixtures.js';

// Merged geometry of the whole map with culling per 250 m chunk
// (src/client/world/chunkedMesh.ts): the roads and railings

vi.mock('../../src/client/world/textures.js', async () => {
    const { Texture } = await import('three');
    return { worldTexture: () => new Texture() };
});

// The centroids (x, z) of the triangles a mesh draws (into the shadow map)
function drawn(mesh: THREE.Mesh, shadow = false): string[] {
    if (!mesh.visible) return [];
    // three.js calls these round the shadow pass of a mesh
    if (shadow) (mesh.onBeforeShadow as unknown as () => void)();
    const { index, drawRange, attributes: { position: p } } = mesh.geometry;
    const out: string[] = [];
    for (let t = drawRange.start; t < drawRange.start + drawRange.count; t += 3) {
        const v = [0, 1, 2].map(k => index!.getX(t + k));
        out.push([v.reduce((sum, i) => sum + p.getX(i) / 3, 0), v.reduce((sum, i) => sum + p.getZ(i) / 3, 0)].map(Math.round).join());
    }
    if (shadow) (mesh.onAfterShadow as unknown as () => void)();
    return out.sort();
}

// One small triangle round each spot
function triangles(spots: readonly (readonly [number, number])[]): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(spots.flatMap(([x, z]) => [x - 3, 0, z - 3, x, 0, z + 6, x + 3, 0, z - 3]), 3));
    return g;
}

// Sees the chunks `see` picks, from (x, z)
function viewFrom(x: number, z: number, see: (chunk: number) => boolean = () => true): ChunkView {
    const view = new ChunkView(-20, 200);
    const camera = new THREE.PerspectiveCamera();
    camera.position.set(x, 5, z);
    view.update(camera);
    view.inFrustum.forEach((_, c) => { view.inFrustum[c] = see(c) ? 1 : 0; });
    return view;
}

describe('a mesh in chunks', () => {
    // In several chunks, unsorted
    const spots = [[-900, -900], [10, 10], [600, 300], [240, 20], [-60, 10], [990, 990], [20, 240]] as const;
    const names = (list: readonly (readonly [number, number])[]) => list.map(([x, z]) => [x, z].join()).sort();

    it('draws every triangle of the chunks in view exactly once, in one draw call', () => {
        const chunked = new ChunkedMesh(triangles(spots), new THREE.MeshBasicMaterial(), 'test');
        // Nothing before the first look
        expect(drawn(chunked.mesh)).toEqual([]);
        chunked.update(viewFrom(0, 0));
        expect(drawn(chunked.mesh)).toEqual(names(spots));
        expect(chunked.mesh.geometry.groups).toEqual([]);
        const chunk = chunkOf(10, 10);
        chunked.update(viewFrom(0, 0, c => c !== chunk));
        // (240, 20) and (20, 240) lie in the chunk of (10, 10) too
        expect(drawn(chunked.mesh)).toEqual(names([[-900, -900], [600, 300], [-60, 10], [990, 990]]));
        chunked.update(viewFrom(0, 0, () => false));
        expect(chunked.mesh.visible).toBe(false);
    });

    it('leaves out the chunks beyond its sight', () => {
        const chunked = new ChunkedMesh(triangles(spots), new THREE.MeshBasicMaterial(), 'test', 400);
        chunked.update(viewFrom(0, 0));
        // The chunk of (600, 300) begins at (500, 250): 559 m away
        expect(drawn(chunked.mesh)).toEqual(names([[10, 10], [240, 20], [-60, 10], [20, 240]]));
        chunked.sight = 600;
        chunked.update(viewFrom(0, 0));
        expect(drawn(chunked.mesh)).toContain('600,300');
    });

    it('casts shadows from the chunks near the camera only', () => {
        const chunked = new ChunkedMesh(triangles(spots), new THREE.MeshBasicMaterial(), 'test');
        // 100 m from the chunks west of x = 0, 150 m from those beyond x = 250
        chunked.update(viewFrom(100, 100));
        expect(SHADOW_REACH).toBeGreaterThan(100);
        expect(SHADOW_REACH).toBeLessThan(150);
        expect(drawn(chunked.mesh, true)).toEqual(names([[10, 10], [240, 20], [-60, 10], [20, 240]]));
        // The picture has all of them again afterwards
        expect(drawn(chunked.mesh)).toEqual(names(spots));
        // The same chunks in view, others near: driven on to the far corner
        chunked.update(viewFrom(900, 900));
        expect(drawn(chunked.mesh)).toEqual(names(spots));
        expect(drawn(chunked.mesh, true)).toEqual(names([[990, 990]]));
    });

    it('uploads its index only when other chunks come into view, and only the used part', () => {
        const chunked = new ChunkedMesh(triangles(spots), new THREE.MeshBasicMaterial(), 'test');
        chunked.update(viewFrom(0, 0));
        const index = chunked.mesh.geometry.index!, { version } = index;
        chunked.update(viewFrom(5, 5));
        expect(index.version).toBe(version);
        chunked.update(viewFrom(0, 0, c => c === chunkOf(10, 10)));
        expect(index.version).toBe(version + 1);
        expect(index.updateRanges).toEqual([{ start: 0, count: 9 }]);
    });

    it('needs 32 bit only for many vertices', () => {
        const many = triangles(Array.from({ length: 22000 }, (_, k) => [k % 1000, 0] as const));
        for (const [geometry, bytes] of [[triangles(spots), 2], [many, 4]] as const) {
            const chunked = new ChunkedMesh(geometry, new THREE.MeshBasicMaterial(), 'test');
            chunked.update(viewFrom(0, 0));
            expect(chunked.mesh.geometry.index!.array.BYTES_PER_ELEMENT).toBe(bytes);
        }
    });
});

describe('the roads', () => {
    const uniforms = { uSoil: { value: new THREE.Vector3(1, 1, 1) }, uGravel: { value: new THREE.Vector3(1, 1, 1) } } as unknown as ConstructorParameters<typeof Roads>[3];
    const flat = () => 0;
    // An asphalt road along the whole map, a gravel road beside it
    const net = buildRoadNetwork(network(
        [node('a', -900, 0), node('b', 900, 0), node('c', -900, 60), node('d', 900, 60)],
        [edge('ab', 'a', 'b', [], { profile: 'street' }), edge('cd', 'c', 'd', [], { profile: 'gravel' })],
        { profiles: { street: PROFILE, gravel: { ...PROFILE, surface: 'gravel' } } }
    ));

    it('are one mesh per surface with all their triangles, tracks drawn as far as their sight', () => {
        const roads = new Roads(net, flat, 'desktop', uniforms);
        const mesh = (name: string) => roads.group.children.find(child => child.name === name) as THREE.Mesh;
        expect(roads.group.children.map(child => child.name).sort()).toEqual(['road-asphalt', 'road-gravel']);
        const source = buildRoadGeometry(net, flat);
        roads.update(viewFrom(-1000, 0), {});
        expect(mesh('road-asphalt').geometry.drawRange.count).toBe(source.asphalt.index.length);
        expect(mesh('road-gravel').geometry.drawRange.count).toBe(source.gravel.index.length);
        roads.update(viewFrom(-1000, 0), { gravel: 400 });
        expect(mesh('road-asphalt').geometry.drawRange.count).toBe(source.asphalt.index.length);
        const reach = Math.max(...drawn(mesh('road-gravel')).map(spot => Number(spot.split(',')[0])));
        // The last chunk that begins within 400 m of x = -1000 ends at -500
        expect(reach).toBeGreaterThan(-520);
        expect(reach).toBeLessThan(-480);
    });
});
