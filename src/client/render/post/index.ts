import type * as THREE from 'three';
import type { RenderTier } from '../../effects/renderQuality.js';
import { motionBlurSetting } from '../safeMode.js';
import { state } from '../../state.js';
import { WORLD_UNIFORMS } from '../look.js';
import { createPost } from './pipeline.js';
import { activePost, setPost } from './sceneTarget.js';

// The page's post-processing: main.ts sets it up after the lights and draws
// every frame through drawScene(), with or without the pipeline.

export function setupPost(renderer: THREE.WebGLRenderer, tier: RenderTier): void {
    const post = createPost(renderer, tier);
    if (post) post.motionBlur = motionBlurSetting();
    setPost(post);
}

/** Whether the scene goes through the pipeline (its target blends in linear light). */
export function postRunning(): boolean {
    return activePost() !== null;
}

/** Takes effect at once, unlike the graphics setting. */
export function setMotionBlur(on: boolean): void {
    const post = activePost();
    if (post) post.motionBlur = on;
}

/** The GPU struggles: no more ambient occlusion, bloom and blur. */
export function reducePost(): void {
    activePost()?.reduce();
}

export function drawScene(dt: number): void {
    const { renderer, scene, camera, bulli } = state;
    const post = activePost();
    if (!post) {
        renderer.render(scene, camera);
        return;
    }
    const sim = bulli?.vehicle?.car.state;
    post.render(scene, camera, {
        dt,
        speed: sim ? Math.hypot(sim.vx, sim.vz) : 0,
        car: state.inMenu || !bulli ? null : bulli.bodyGroup,
        lamps: WORLD_UNIFORMS.uLamps.value
    });
}
