import * as THREE from 'three';
import { beforeEach, describe, expect, it } from 'vitest';
import { POST, PostPipeline, shutterAt, type PostFrame } from '../../src/client/render/post/pipeline.js';

// The post-processing of the desktop tier (src/client/render/post): which
// passes run into which target, without a GPU. What they look like is
// compared by eye (docs/world-look.md).

interface Draw {
    target: THREE.WebGLRenderTarget | null;
    scene: THREE.Object3D;
    material: THREE.ShaderMaterial | undefined;
    /** The textures the pass read (its uniforms change from pass to pass) */
    reads: unknown[];
}

function fakeRenderer(width: number, height: number, ratio = 1) {
    const draws: Draw[] = [];
    let target: THREE.WebGLRenderTarget | null = null;
    return {
        draws, width, height, ratio,
        autoClear: true,
        getPixelRatio() { return this.ratio; },
        getDrawingBufferSize(out: THREE.Vector2) { return out.set(this.width * this.ratio, this.height * this.ratio); },
        getRenderTarget: () => target,
        setRenderTarget: (next: THREE.WebGLRenderTarget | null) => { target = next; },
        render: (scene: THREE.Object3D) => {
            const material = (scene.children[0] as THREE.Mesh | undefined)?.material as THREE.ShaderMaterial | undefined;
            const reads = Object.values(material?.uniforms ?? {}).map(uniform => uniform.value).filter(value => value?.isTexture);
            draws.push({ target, scene, material, reads });
        }
    };
}

const still: PostFrame = { dt: 1 / 60, speed: 0, car: null, lamps: 0 };

describe('the post-processing', () => {
    let renderer: ReturnType<typeof fakeRenderer>;
    let post: PostPipeline;
    let world: THREE.Scene;
    let camera: THREE.PerspectiveCamera;
    beforeEach(() => {
        renderer = fakeRenderer(1600, 900);
        post = new PostPipeline(renderer as unknown as THREE.WebGLRenderer);
        world = new THREE.Scene();
        camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 2600);
        camera.updateMatrixWorld();
    });
    const frame = (moment: PostFrame = still) => {
        renderer.draws.length = 0;
        post.render(world, camera, moment);
        return renderer.draws;
    };
    const output = () => renderer.draws.at(-1)!.material!.uniforms;

    it('draws the world once into the HDR target and one picture onto the canvas', () => {
        const draws = frame();
        expect(draws[0].scene).toBe(world);
        expect(draws[0].target!.texture.type).toBe(THREE.HalfFloatType);
        expect(draws[0].target!.depthTexture).not.toBeNull();
        expect(draws.filter(draw => draw.scene === world)).toHaveLength(1);
        expect(draws.filter(draw => draw.target === null)).toEqual([draws.at(-1)]);
        // Only the last pass applies the tone curve
        expect(draws.at(-1)!.material!.toneMapped).toBe(true);
        expect(draws.slice(1, -1).every(draw => !draw.material!.toneMapped)).toBe(true);
        // A pass never reads the target it draws into
        for (const { target, reads } of draws.slice(1)) {
            expect(reads.length).toBeGreaterThan(0);
            expect(reads.some(texture => texture === target?.texture)).toBe(false);
        }
        expect(renderer.autoClear).toBe(true);
    });

    it('follows the drawing buffer: window size and the adaptive pixel ratio', () => {
        const sceneSize = () => {
            const { target } = frame()[0];
            return [target!.width, target!.height, target!.samples];
        };
        expect(sceneSize()).toEqual([1600, 900, POST.samples.normal]);
        renderer.ratio = 0.75;
        expect(sceneSize()).toEqual([1200, 675, POST.samples.normal]);
        renderer.width = 1000;
        expect(sceneSize()).toEqual([750, 675, POST.samples.normal]);
        // A dense screen: fewer samples, and occlusion no finer than at ratio 1
        renderer.width = 1600;
        renderer.ratio = 2;
        expect(sceneSize()).toEqual([3200, 1800, POST.samples.dense]);
        const [, occlusion] = renderer.draws;
        expect([occlusion.target!.width, occlusion.target!.height]).toEqual([800, 450]);
        // The passes read the depth of the new target, not of the one it replaced
        expect(output().tDepth.value).toBe(renderer.draws[0].target!.depthTexture);
    });

    it('drops occlusion, bloom and blur on a struggling GPU, not the picture', () => {
        const full = frame().length;
        post.reduce();
        const draws = frame({ ...still, speed: 60, car: new THREE.Object3D() });
        expect(full).toBeGreaterThan(8);
        expect(draws).toHaveLength(2);
        expect(draws[1].target).toBeNull();
        expect(output().uAoStrength.value).toBe(0);
        expect(output().uBloom.value).toBe(0);
        expect(output().uBlur.value).toBe(0);
    });

    it('blurs a fast drive, not a cut of the camera, the menu or with the switch off', () => {
        const car = new THREE.Object3D();
        const fast: PostFrame = { ...still, speed: 40, car };
        const blurAfter = (move: number, moment: PostFrame) => {
            camera.position.x += move;
            camera.updateMatrixWorld();
            frame(moment);
            return output().uBlur.value;
        };
        // The first frame has none before it
        expect(blurAfter(0, fast)).toBe(0);
        expect(blurAfter(0.7, fast)).toBeCloseTo(POST.blur.shutter, 6);
        expect(blurAfter(300, fast)).toBe(0);
        expect(blurAfter(0.7, fast)).toBeGreaterThan(0);
        expect(blurAfter(0.7, { ...fast, car: null })).toBe(0);
        expect(blurAfter(0.1, { ...fast, speed: 5 })).toBe(0);
        post.motionBlur = false;
        expect(blurAfter(0.7, fast)).toBe(0);
    });

    it('takes a point of the world to where it was in the last frame', () => {
        const fast: PostFrame = { ...still, speed: 40, car: new THREE.Object3D() };
        const point = new THREE.Vector3(3, 1, -20);
        camera.position.set(0, 2, 0);
        camera.updateMatrixWorld();
        frame(fast);
        const before = point.clone().project(camera);
        camera.position.set(0.3, 2, -0.6);
        camera.rotation.y = 0.02;
        camera.updateMatrixWorld();
        frame(fast);
        const view = point.clone().applyMatrix4(camera.matrixWorldInverse);
        const taken = new THREE.Vector4(view.x, view.y, view.z, 1).applyMatrix4(output().uToPrevious.value);
        expect(taken.x / taken.w).toBeCloseTo(before.x, 5);
        expect(taken.y / taken.w).toBeCloseTo(before.y, 5);
    });

    it('compiles for the scene target and gives the old one back, also after an error', () => {
        const other = new THREE.WebGLRenderTarget(4, 4);
        renderer.setRenderTarget(other);
        expect(post.compiling(() => renderer.getRenderTarget())).toBe(frame()[0].target);
        renderer.setRenderTarget(other);
        expect(() => post.compiling(() => { throw new Error('no'); })).toThrow('no');
        expect(renderer.getRenderTarget()).toBe(other);
    });
});

describe('the shutter', () => {
    it('opens with the speed and blurs as far at 30 fps as at 120', () => {
        expect(shutterAt(0, 1 / 60)).toBe(0);
        expect(shutterAt(POST.blur.from, 1 / 60)).toBe(0);
        expect(shutterAt(24, 1 / 60)).toBeGreaterThan(0);
        expect(shutterAt(24, 1 / 60)).toBeLessThan(shutterAt(38, 1 / 60));
        expect(shutterAt(-38, 1 / 60)).toBe(shutterAt(38, 1 / 60));
        // Per frame the world moves speed * dt: the streak is that times the shutter
        const streak = (dt: number) => dt * shutterAt(38, dt);
        expect(streak(1 / 30)).toBeCloseTo(streak(1 / 60), 8);
        expect(streak(1 / 120)).toBeCloseTo(streak(1 / 60), 8);
    });
});
