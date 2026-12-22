import * as THREE from 'three';
import { beforeEach, describe, expect, it } from 'vitest';
import { sunDirectionFor, WORLD_UNIFORMS } from '../../src/client/render/look.js';
import { KeyShadows, SHADOW_UNIFORMS, SHADOWS } from '../../src/client/render/shadows.js';

// The two shadow maps of the key light (src/client/render/shadows.ts), driven
// the way three's shadow pass asks a light: viewports, matrices, frustums.

const NORTH = new THREE.Vector3(0, 0, -1);

// What WebGLShadowMap.render() does with a light, without a GPU: returns the
// names of the meshes that would be drawn into each map
function shadowPass(shadows: KeyShadows, scene: THREE.Scene): string[][] {
    const { shadow } = shadows.light;
    const passes: string[][] = [];
    const count = shadow.getViewportCount();
    for (let i = 0; i < count; i++) {
        if (i === 0) shadow.updateMatrices(shadows.light);
        (shadow as unknown as { getFrustum(i: number): THREE.Frustum }).getFrustum(i);
        const names: string[] = [];
        scene.traverseVisible(o => { if ((o as THREE.Mesh).isMesh && o.castShadow) names.push(o.name); });
        passes.push(names);
    }
    shadows.endFrame();
    return passes;
}

function box(name: string, size: number, cast = true): THREE.Mesh {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(size, size, size));
    mesh.name = name;
    mesh.castShadow = cast;
    return mesh;
}

describe('the shadow maps of the key light', () => {
    let scene: THREE.Scene;
    let car: THREE.Mesh;
    let shadows: KeyShadows;
    beforeEach(() => {
        sunDirectionFor(246, 38, WORLD_UNIFORMS.uSunDir.value);
        scene = new THREE.Scene();
        car = box('car', 4);
        scene.add(car, box('house', 12), box('post', 1), box('kit-0:1:1', 80, false), box('ground', 500, false));
        shadows = new KeyShadows(scene, 'desktop', true, () => [car]);
    });

    it('stand still on their texels while the view moves on', () => {
        // A point of the world, in texels of the near map
        const point = new THREE.Vector3(12.3, 1, -7.7);
        const texels = () => {
            shadowPass(shadows, scene);
            const at = point.clone().applyMatrix4(shadows.light.shadow.matrix);
            return [at.x * 2 * SHADOWS.near.mapSize.desktop, at.y * SHADOWS.near.mapSize.desktop];
        };
        shadows.place(new THREE.Vector3(0, 0, 0), NORTH, 0);
        const before = texels();
        let moved = 0;
        for (let i = 1; i <= 20; i++) {
            shadows.place(new THREE.Vector3(i * 0.137, i * 0.01, i * -0.31), NORTH, i);
            const now = texels();
            for (const axis of [0, 1]) {
                const shift = now[axis] - before[axis];
                expect(Math.abs(shift - Math.round(shift)), `step ${i}`).toBeLessThan(0.01);
                moved = Math.max(moved, Math.abs(shift));
            }
        }
        expect(moved).toBeGreaterThan(20);
    });

    it('hand a point over from the near to the far map at the same place', () => {
        shadows.place(new THREE.Vector3(40, 2, 10), NORTH, 0);
        shadowPass(shadows, scene);
        const far = new THREE.Matrix4().fromArray(SHADOW_UNIFORMS.bulliShadowFar.value);
        const at = (p: THREE.Vector3) => p.clone().applyMatrix4(shadows.light.shadow.matrix).applyMatrix4(far);
        const { ahead, halfExtent } = SHADOWS.far;
        // The far map's middle lies ahead of the car, in the right half
        const middle = new THREE.Vector3(40, 2, 10 - ahead);
        expect(at(middle).x).toBeCloseTo(0.75, 2);
        expect(at(middle).y).toBeCloseTo(0.5, 2);
        // Across the light, its half extent away: the edge of the map
        const across = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), WORLD_UNIFORMS.uSunDir.value).normalize();
        const edge = at(middle.clone().addScaledVector(across, halfExtent));
        expect(edge.x).toBeCloseTo(1, 2);
        // Depth grows away from the light
        const deeper = at(middle.clone().addScaledVector(WORLD_UNIFORMS.uSunDir.value, -50));
        expect(deeper.z).toBeGreaterThan(at(middle).z);
    });

    it('draws the far map when it is due, without cars and small things, with the far blocks of the town', () => {
        shadows.place(new THREE.Vector3(), NORTH, 0);
        expect(shadowPass(shadows, scene)).toEqual([['house', 'kit-0:1:1'], ['car', 'house', 'post']]);
        // The scene is as it was
        expect(scene.children.every(o => o.visible)).toBe(true);
        expect(scene.getObjectByName('kit-0:1:1')!.castShadow).toBe(false);

        // A few meters on, the near map alone
        shadows.place(new THREE.Vector3(5, 0, 0), NORTH, 100);
        expect(shadowPass(shadows, scene)).toEqual([['car', 'house', 'post']]);
        // Far enough, or late enough, or with the sun elsewhere: both again
        shadows.place(new THREE.Vector3(SHADOWS.far.moved + 1, 0, 0), NORTH, 200);
        expect(shadowPass(shadows, scene)).toHaveLength(2);
        shadows.place(new THREE.Vector3(SHADOWS.far.moved + 1, 0, 0), NORTH, 200 + SHADOWS.far.seconds * 1000);
        expect(shadowPass(shadows, scene)).toHaveLength(2);
        sunDirectionFor(247, 37.5, WORLD_UNIFORMS.uSunDir.value);
        shadows.place(new THREE.Vector3(SHADOWS.far.moved + 1, 0, 0), NORTH, 201 + SHADOWS.far.seconds * 1000);
        expect(shadowPass(shadows, scene)).toHaveLength(2);
        // A lost context empties it
        shadows.invalidate();
        shadows.place(new THREE.Vector3(SHADOWS.far.moved + 1, 0, 0), NORTH, 202 + SHADOWS.far.seconds * 1000);
        expect(shadowPass(shadows, scene)).toHaveLength(2);
    });

    it('keeps one map on phones', () => {
        const phone = new KeyShadows(new THREE.Scene(), 'mobile', true, () => []);
        phone.place(new THREE.Vector3(), NORTH, 0);
        expect(phone.light.shadow.getViewportCount()).toBe(1);
        expect(phone.light.shadow.getFrameExtents().x).toBe(1);
    });

    it('covers the ground around the car, whichever way it drives', () => {
        for (let heading = 0; heading < 360; heading += 15) {
            const view = new THREE.Vector3(Math.sin(heading * Math.PI / 180), 0, Math.cos(heading * Math.PI / 180));
            const side = new THREE.Vector3(-view.z, 0, view.x);
            const at = new THREE.Vector3(300, 5, -200);
            shadows.place(at, view, 0);
            shadowPass(shadows, scene);
            for (const [forward, sideways] of SHADOWS.near.mustCover.desktop) {
                for (const sign of [-1, 1]) {
                    const p = at.clone().addScaledVector(view, forward).addScaledVector(side, sign * sideways)
                        .applyMatrix4(shadows.light.shadow.matrix);
                    expect(p.x * 2, `heading ${heading}`).toBeGreaterThan(-0.001);
                    expect(p.x * 2, `heading ${heading}`).toBeLessThan(1.001);
                    expect(p.y, `heading ${heading}`).toBeGreaterThan(-0.001);
                    expect(p.y, `heading ${heading}`).toBeLessThan(1.001);
                }
            }
        }
    });
});
