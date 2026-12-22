import * as THREE from 'three';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MAP_REGISTRY } from '../../src/shared/map/registry.js';
import { Sky } from '../../src/client/render/sky.js';
import { createPalms, palmStats, updatePalms, type PalmSpot } from '../../src/client/world/palms.js';
import { createWorldMaterials } from '../../src/client/world/materials.js';
import { TreeField } from '../../src/client/world/trees.js';
import type { TreeSpot } from '../../src/client/world/treeSpecies.js';
import { WORLD_QUALITY } from '../../src/client/world/worldQuality.js';

// Blank textures instead of the KTX2 files of the client build
vi.mock('../../src/client/world/textures.js', async () => {
    const { Texture } = await import('three');
    return {
        worldTexture: () => new Texture(),
        cloneWorldTexture: (source: InstanceType<typeof Texture>) => source.clone(),
        whenWorldTextureLoaded: () => Promise.resolve()
    };
});

// A lost WebGL context takes whatever the page rendered into its own targets
// with it; three.js restores its GL state, the world has to render these
// again on 'webglcontextrestored' (graphics G1): the PMREM environment map
// of the sky (render/sky.ts) and the palm impostor atlas (world/palms.ts),
// which falls back to the near palms while it is gone. The picture after a
// real restore is compared in tests/e2e/desktop.spec.ts.

// The renderer calls the world makes, recorded; domElement carries the
// context events like the real canvas
function fakeRenderer() {
    const domElement = new EventTarget();
    let target: THREE.WebGLRenderTarget | null = null;
    const renderer = {
        domElement,
        renders: 0,
        // Geometries it has on the GPU
        geometries: new Set<THREE.BufferGeometry>(),
        autoClear: true,
        shadowMap: { autoUpdate: true },
        getRenderTarget: () => target,
        setRenderTarget: (next: THREE.WebGLRenderTarget | null) => { target = next; },
        getClearColor: (out: THREE.Color) => out.set(0),
        getClearAlpha: () => 1,
        setClearColor: () => {},
        clear: () => {},
        render: (scene: THREE.Scene) => {
            renderer.renders++;
            scene.traverse(object => {
                const { geometry } = object as THREE.Mesh;
                if (!geometry || renderer.geometries.has(geometry)) return;
                renderer.geometries.add(geometry);
                geometry.addEventListener('dispose', () => renderer.geometries.delete(geometry));
            });
        }
    };
    return renderer;
}

const fire = (renderer: { domElement: EventTarget }, type: 'webglcontextlost' | 'webglcontextrestored') =>
    renderer.domElement.dispatchEvent(new Event(type));

describe('the sky after a lost context', () => {
    function pmremFake() {
        const targets: Array<THREE.WebGLRenderTarget & { disposed: boolean }> = [];
        const factory = () => ({
            fromScene: () => {
                const target = Object.assign(new THREE.WebGLRenderTarget(4, 4), { disposed: false });
                target.addEventListener('dispose', () => { target.disposed = true; });
                targets.push(target);
                return target;
            },
            dispose: () => {}
        });
        return { targets, factory };
    }

    // Bulli Bay in a race: one stage of the day, one environment map
    const { atmosphere } = MAP_REGISTRY['bulli-bay'];

    it('renders the environment map again on the restored context', () => {
        const renderer = fakeRenderer();
        const scene = new THREE.Scene();
        const pmrem = pmremFake();
        const sky = new Sky(renderer as unknown as THREE.WebGLRenderer, scene,
            { environment: true, simple: false, rich: true, pmrem: pmrem.factory });
        sky.setMap(atmosphere);
        sky.update(atmosphere.hour, false);
        expect(pmrem.targets).toHaveLength(1);
        const before = scene.environment;
        expect(before).not.toBeNull();
        // The clock stands: nothing is drawn again
        const drawn = renderer.renders;
        sky.update(atmosphere.hour, false);
        expect(renderer.renders).toBe(drawn);

        fire(renderer, 'webglcontextrestored');
        // The cloud noise at once, the light with the next frame
        expect(renderer.renders).toBe(drawn + 1);
        sky.update(atmosphere.hour, false);
        expect(pmrem.targets).toHaveLength(2);
        expect(pmrem.targets[0].disposed).toBe(true);
        expect(scene.environment).not.toBeNull();
        expect(scene.environment).not.toBe(before);
        expect(scene.getObjectByName('sky-dome')).toBeDefined();
    });

    it('has no environment map on the software tier, also after a restore', () => {
        const renderer = fakeRenderer();
        const scene = new THREE.Scene();
        const pmrem = pmremFake();
        const sky = new Sky(renderer as unknown as THREE.WebGLRenderer, scene,
            { environment: false, simple: true, rich: false, pmrem: pmrem.factory });
        sky.setMap(atmosphere);
        sky.update(atmosphere.hour, false);
        fire(renderer, 'webglcontextrestored');
        expect(sky.update(atmosphere.hour, false)).not.toBeNull();
        expect(pmrem.targets).toHaveLength(0);
        expect(scene.environment).toBeNull();
    });

    it('has the next stage of the running day ready before the clock gets there', () => {
        const renderer = fakeRenderer();
        const scene = new THREE.Scene();
        const pmrem = pmremFake();
        const sky = new Sky(renderer as unknown as THREE.WebGLRenderer, scene,
            { environment: true, simple: false, rich: true, pmrem: pmrem.factory });
        sky.setMap(atmosphere);
        // Stages at 14 and 15.2, then 16.2
        sky.update(14.5, true);
        expect(pmrem.targets).toHaveLength(2);
        const texture = scene.environment;
        for (let frame = 0; frame < 60; frame++) sky.update(14.5 + frame / 1e4, true);
        expect(pmrem.targets).toHaveLength(3);
        // Over the border: no new map is built in that frame, the old one is
        // freed, and the materials keep their texture
        const now = sky.update(15.21, true)!;
        expect([now.a.clock, now.b.clock]).toEqual([15.2, 16.2]);
        expect(pmrem.targets).toHaveLength(3);
        expect(pmrem.targets[0].disposed).toBe(true);
        expect(pmrem.targets[1].disposed).toBe(false);
        expect(scene.environment).toBe(texture);
    });
});

describe('the palm impostors after a lost context', () => {
    // One palm next to the camera, two far beyond the impostor distance
    // (80 m on the software tier)
    const spots: PalmSpot[] = [
        { kind: 'date', x: 5, y: 0, z: 0, scale: 1, yaw: 0 },
        { kind: 'fan', x: 300, y: 0, z: 0, scale: 1, yaw: 1 },
        { kind: 'date', x: 0, y: 0, z: -400, scale: 1.1, yaw: 2 }
    ];
    const camera = new THREE.PerspectiveCamera();
    const renderer = fakeRenderer();

    beforeAll(async () => {
        vi.stubGlobal('document', { createElement: () => ({ width: 0, height: 0, getContext: () => null }) });
        createPalms(createWorldMaterials('software'), spots, 'software', renderer as unknown as THREE.WebGLRenderer);
        await vi.waitFor(() => expect(palmStats()?.baked).toBe(true));
    });
    afterAll(() => vi.unstubAllGlobals());

    it('draws far palms as impostors once baked, near geometry while the atlas is lost, impostors again after the restore', () => {
        updatePalms(camera);
        expect(palmStats()).toEqual({ near: 1, impostors: 2, baked: true });
        const bakes = renderer.renders;
        expect(bakes).toBe(2);

        fire(renderer, 'webglcontextlost');
        updatePalms(camera);
        expect(palmStats()).toEqual({ near: 3, impostors: 0, baked: false });

        fire(renderer, 'webglcontextrestored');
        // Both kinds baked again into the atlas
        expect(renderer.renders).toBe(bakes + 2);
        updatePalms(camera);
        expect(palmStats()).toEqual({ near: 1, impostors: 2, baked: true });
    });
});

describe('the pictures of the trees', () => {
    const spots = (['oak', 'pine'] as const).map((species, i) => ({ species, x: 300 + 20 * i, y: 0, z: 0, size: 1, yaw: 0, tint: 0.5, snow: 0 } as TreeSpot));
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 2000);
    camera.lookAt(1, 0, 0);
    camera.updateMatrixWorld();

    it('stand for the far trees, models while a lost context is without them, and are baked again', async () => {
        const renderer = fakeRenderer();
        const trees = new TreeField(spots, WORLD_QUALITY.high.trees, 'desktop');
        const stats = () => {
            trees.update(camera);
            const { near, mid, pictures } = trees.stats();
            return { models: near + mid, pictures };
        };
        expect(stats()).toEqual({ models: 2, pictures: 0 });
        await trees.prepare(renderer as unknown as THREE.WebGLRenderer);
        const baked = renderer.renders;
        expect(baked).toBeGreaterThan(0);
        expect(stats()).toEqual({ models: 0, pictures: 2 });
        fire(renderer, 'webglcontextlost');
        expect(stats()).toEqual({ models: 2, pictures: 0 });
        fire(renderer, 'webglcontextrestored');
        expect(renderer.renders).toBe(2 * baked);
        expect(stats()).toEqual({ models: 0, pictures: 2 });
        trees.dispose();
    });

    it('leave nothing on the GPU and in the page when the world goes', async () => {
        const renderer = fakeRenderer();
        const added = vi.spyOn(renderer.domElement, 'addEventListener'), removed = vi.spyOn(renderer.domElement, 'removeEventListener');
        const trees = new TreeField(spots, WORLD_QUALITY.high.trees, 'desktop');
        await trees.prepare(renderer as unknown as THREE.WebGLRenderer);
        trees.update(camera);
        renderer.render(new THREE.Scene().add(trees.group));
        expect(renderer.geometries.size).toBeGreaterThan(spots.length);
        trees.dispose();
        expect(renderer.geometries.size).toBe(0);
        // The canvas outlives the world: a listener would keep all of it
        for (const type of ['webglcontextlost', 'webglcontextrestored']) {
            expect(added.mock.calls.filter(call => call[0] === type).length).toBe(1);
            expect(removed.mock.calls.filter(call => call[0] === type)).toEqual(added.mock.calls.filter(call => call[0] === type));
        }
    });
});
