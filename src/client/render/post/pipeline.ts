import * as THREE from 'three';
import { wantsPost, type RenderTier } from '../../effects/renderQuality.js';
import {
    AO_BLUR_FRAGMENT, AO_FRAGMENT, BLOOM_DOWN_FRAGMENT, BLOOM_THRESHOLD_FRAGMENT, BLOOM_UP_FRAGMENT, OUTPUT_FRAGMENT, PASS_VERTEX
} from './shaders.js';

// Post-processing of the desktop tier: the scene goes into a multisampled HDR
// target with depth, then ambient occlusion at reduced resolution, bloom of
// real lights, motion blur, vignette, and one output pass with the same tone
// curve as the direct path. Phones, software WebGL and lite graphics draw
// straight to the canvas as before (createPost returns null).
//
// The targets follow the drawing buffer, so window resizes and the adaptive
// pixel ratio (effects/renderQuality.ts) need no hook of their own, and three
// builds them again by itself after a lost context.

export const POST = {
    // Samples of the scene target; high density screens hide edges themselves
    samples: { normal: 4, dense: 2, denseFrom: 1.75 },
    ao: {
        strength: 0.85,
        // Reach of the occlusion (m) and where it fades out into the haze (m)
        radius: 2.2,
        fade: [60, 150] as const,
        slices: 2,
        steps: 4
    },
    bloom: {
        strength: 0.1,
        // Scene brightness it starts at: above sunlit white by day, lower at
        // night, when the lamps are the brightest things around
        thresholdDay: 3.2,
        thresholdNight: 1.15,
        levels: 5,
        spread: 0.85
    },
    vignette: 0.13,
    blur: {
        // Share of a 60 Hz frame the shutter stays open at full speed
        shutter: 0.55,
        // Speed of the car (m/s) it starts and is complete at
        from: 10,
        full: 38,
        // A camera that moved farther than this in a frame has jumped (m)
        jump: 6
    }
};

/** What the output pass needs to know about the moment. */
export interface PostFrame {
    /** Seconds since the last frame */
    dt: number;
    /** Speed of the own car (m/s) */
    speed: number;
    /** The own car's body: it stays sharp; null in the menu */
    car: THREE.Object3D | null;
    /** 0 by day, 1 at night */
    lamps: number;
}

const _size = new THREE.Vector2();
const _matrix = new THREE.Matrix4();
const _viewProjection = new THREE.Matrix4();
const _position = new THREE.Vector3();
const CAR_HALF_SIZE = new THREE.Vector3(1.15, 1.3, 2.5);
const CAR_CENTER = new THREE.Matrix4().makeTranslation(0, -1.1, 0);

/** How open the shutter is at a speed (m/s) and frame time (s): 0 no motion blur. */
export function shutterAt(speed: number, dt: number): number {
    const { shutter, from, full } = POST.blur;
    const t = Math.min(1, Math.max(0, (Math.abs(speed) - from) / (full - from)));
    // The blur of a 60 Hz film at any frame rate: a long frame moved farther
    return t * t * (3 - 2 * t) * shutter * Math.min(2, (1 / 60) / Math.max(dt, 1 / 240));
}

function passMaterial(fragmentShader: string, uniforms: Record<string, THREE.IUniform>, options: THREE.ShaderMaterialParameters = {}): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
        vertexShader: PASS_VERTEX, fragmentShader, uniforms, depthTest: false, depthWrite: false, toneMapped: false, fog: false, ...options
    });
}

const hdrTarget = (options: THREE.RenderTargetOptions = {}) => new THREE.WebGLRenderTarget(1, 1, {
    type: THREE.HalfFloatType, format: THREE.RGBAFormat, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
    generateMipmaps: false, depthBuffer: false, ...options
});

export class PostPipeline {
    /** Motion blur on or off (settings) */
    motionBlur = true;
    private samples = 0;
    private scene: THREE.WebGLRenderTarget;
    private readonly ao = hdrTarget({ format: THREE.RGFormat, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
    private readonly aoBlurred = hdrTarget({ format: THREE.RGFormat, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
    private readonly bloom = Array.from({ length: POST.bloom.levels }, () => hdrTarget());
    private readonly quad: THREE.Mesh;
    private readonly quadScene = new THREE.Scene();
    private readonly quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    private readonly projection = { value: new THREE.Matrix4() };
    private readonly projectionInverse = { value: new THREE.Matrix4() };
    private readonly depth: { value: THREE.Texture | null } = { value: null };
    private readonly aoPass: THREE.ShaderMaterial;
    private readonly aoBlurPass: THREE.ShaderMaterial;
    private readonly thresholdPass: THREE.ShaderMaterial;
    private readonly downPass: THREE.ShaderMaterial;
    private readonly upPass: THREE.ShaderMaterial;
    private readonly outputPass: THREE.ShaderMaterial;
    private readonly previous = new THREE.Matrix4();
    private readonly previousPosition = new THREE.Vector3(Infinity, 0, 0);
    private frame = 0;
    private reduced = false;

    /** `showOcclusion` (?post=ao): the ambient occlusion alone, for tuning. */
    constructor(private readonly renderer: THREE.WebGLRenderer, showOcclusion = false) {
        this.scene = this.sceneTarget(POST.samples.normal);
        const view = { tDepth: this.depth, uProjection: this.projection, uProjectionInverse: this.projectionInverse };
        this.aoPass = passMaterial(AO_FRAGMENT, {
            ...view, uTexel: { value: new THREE.Vector2() }, uRadius: { value: POST.ao.radius }, uPixelsPerMeter: { value: 1 },
            uFade: { value: new THREE.Vector2(...POST.ao.fade) }, uDepthSize: { value: new THREE.Vector2(1, 1) }
        }, { defines: { AO_SLICES: POST.ao.slices, AO_STEPS: POST.ao.steps } });
        this.aoBlurPass = passMaterial(AO_BLUR_FRAGMENT, { tAo: { value: this.ao.texture }, uTexel: { value: new THREE.Vector2() } });
        const step = () => ({ tColor: { value: null as THREE.Texture | null }, uTexel: { value: new THREE.Vector2() } });
        this.thresholdPass = passMaterial(BLOOM_THRESHOLD_FRAGMENT, { ...step(), uThreshold: { value: POST.bloom.thresholdDay } });
        this.downPass = passMaterial(BLOOM_DOWN_FRAGMENT, step());
        this.upPass = passMaterial(BLOOM_UP_FRAGMENT, { ...step(), uSpread: { value: POST.bloom.spread } }, {
            transparent: true, blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor
        });
        this.outputPass = passMaterial(OUTPUT_FRAGMENT, {
            ...view, tColor: { value: null }, tAo: { value: this.aoBlurred.texture }, uAoSize: { value: new THREE.Vector2(1, 1) },
            uAoStrength: { value: POST.ao.strength }, tBloom: { value: this.bloom[0].texture }, uBloom: { value: POST.bloom.strength },
            uVignette: { value: POST.vignette }, uFrame: { value: 0 }, uBlur: { value: 0 }, uToPrevious: { value: new THREE.Matrix4() },
            uToCar: { value: new THREE.Matrix4() }, uCarSize: { value: CAR_HALF_SIZE }, uAspect: { value: 1 }
        }, { toneMapped: true, defines: showOcclusion ? { SHOW_OCCLUSION: '' } : {} });
        this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.outputPass);
        this.quad.frustumCulled = false;
        this.quadScene.add(this.quad);
    }

    /**
     * Runs `compile` as if the scene's target were bound: three builds a
     * program per output (tone mapped sRGB on the canvas, linear here), so a
     * warmup for the canvas would leave every program to the first frame.
     */
    compiling<T>(compile: () => T): T {
        const target = this.renderer.getRenderTarget();
        this.renderer.setRenderTarget(this.scene);
        try {
            return compile();
        } finally {
            this.renderer.setRenderTarget(target);
        }
    }

    /** The GPU struggles at the lowest resolution: only light and tone remain. */
    reduce(): void {
        this.reduced = true;
    }

    render(scene: THREE.Scene, camera: THREE.PerspectiveCamera, moment: PostFrame): void {
        const { renderer } = this;
        this.resize();
        renderer.setRenderTarget(this.scene);
        renderer.render(scene, camera);

        // The camera as the scene was drawn with it (screenshots move it in render())
        this.projection.value.copy(camera.projectionMatrix);
        this.projectionInverse.value.copy(camera.projectionMatrixInverse);
        const { uniforms } = this.outputPass;
        const occlusion = !this.reduced;
        if (occlusion) this.renderOcclusion(camera);
        if (!this.reduced) this.renderBloom(moment.lamps);
        uniforms.uAoStrength.value = occlusion ? POST.ao.strength : 0;
        uniforms.uBloom.value = this.reduced ? 0 : POST.bloom.strength;
        this.aimBlur(camera, moment);
        uniforms.tColor.value = this.scene.texture;
        uniforms.uAspect.value = camera.aspect;
        uniforms.uFrame.value = this.frame = (this.frame + 1) % 64;
        this.pass(this.outputPass, null);
    }

    dispose(): void {
        for (const target of [this.scene, this.ao, this.aoBlurred, ...this.bloom]) target.dispose();
        for (const pass of [this.aoPass, this.aoBlurPass, this.thresholdPass, this.downPass, this.upPass, this.outputPass]) pass.dispose();
        this.quad.geometry.dispose();
    }

    private sceneTarget(samples: number): THREE.WebGLRenderTarget {
        this.samples = samples;
        const target = hdrTarget({ samples, depthBuffer: true, depthTexture: new THREE.DepthTexture(1, 1, THREE.UnsignedIntType) });
        target.texture.name = 'post-scene';
        this.depth.value = target.depthTexture;
        return target;
    }

    // Every target after the drawing buffer; ambient occlusion and bloom in
    // CSS pixels, so a dense screen does not pay four times for them
    private resize(): void {
        const { renderer } = this;
        const { x: width, y: height } = renderer.getDrawingBufferSize(_size);
        const ratio = renderer.getPixelRatio();
        const samples = this.reduced || ratio >= POST.samples.denseFrom ? POST.samples.dense : POST.samples.normal;
        if (samples !== this.samples) {
            this.scene.dispose();
            this.scene.depthTexture?.dispose();
            this.scene = this.sceneTarget(samples);
        }
        if (this.scene.width === width && this.scene.height === height) return;
        this.scene.setSize(width, height);
        const half = 2 * Math.max(1, ratio);
        const w = Math.max(1, Math.ceil(width / half)), h = Math.max(1, Math.ceil(height / half));
        this.ao.setSize(w, h);
        this.aoBlurred.setSize(w, h);
        this.outputPass.uniforms.uAoSize.value.set(w, h);
        this.bloom.forEach((target, i) => target.setSize(Math.max(1, w >> i), Math.max(1, h >> i)));
    }

    private renderOcclusion(camera: THREE.PerspectiveCamera): void {
        const { width, height } = this.ao;
        const { uniforms } = this.aoPass;
        uniforms.uTexel.value.set(1 / width, 1 / height);
        uniforms.uDepthSize.value.set(this.scene.width, this.scene.height);
        uniforms.uPixelsPerMeter.value = camera.projectionMatrix.elements[5] * height / 2;
        this.pass(this.aoPass, this.ao);
        this.aoBlurPass.uniforms.uTexel.value.set(1 / width, 1 / height);
        this.pass(this.aoBlurPass, this.aoBlurred);
    }

    private renderBloom(lamps: number): void {
        const { bloom } = this;
        const from = (pass: THREE.ShaderMaterial, source: THREE.WebGLRenderTarget) => {
            pass.uniforms.tColor.value = source.texture;
            pass.uniforms.uTexel.value.set(1 / source.width, 1 / source.height);
            return pass;
        };
        const { thresholdDay, thresholdNight } = POST.bloom;
        this.thresholdPass.uniforms.uThreshold.value = thresholdDay * (thresholdNight / thresholdDay) ** lamps;
        this.pass(from(this.thresholdPass, this.scene), bloom[0]);
        for (let i = 1; i < bloom.length; i++) this.pass(from(this.downPass, bloom[i - 1]), bloom[i]);
        for (let i = bloom.length - 1; i > 0; i--) this.pass(from(this.upPass, bloom[i]), bloom[i - 1], false);
    }

    private aimBlur(camera: THREE.PerspectiveCamera, { dt, speed, car }: PostFrame): void {
        const { uniforms } = this.outputPass;
        _position.setFromMatrixPosition(camera.matrixWorld);
        const jumped = _position.distanceTo(this.previousPosition) > POST.blur.jump;
        this.previousPosition.copy(_position);
        uniforms.uBlur.value = this.motionBlur && !this.reduced && car && !jumped ? shutterAt(speed, dt) : 0;
        if (uniforms.uBlur.value > 0) {
            // From this frame's view space to the last frame's screen
            uniforms.uToPrevious.value.multiplyMatrices(this.previous, camera.matrixWorld);
            _matrix.copy(car!.matrixWorld).invert().premultiply(CAR_CENTER);
            uniforms.uToCar.value.multiplyMatrices(_matrix, camera.matrixWorld);
        }
        this.previous.copy(_viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    }

    private pass(material: THREE.ShaderMaterial, target: THREE.WebGLRenderTarget | null, clear = true): void {
        const { renderer } = this;
        const { autoClear } = renderer;
        renderer.autoClear = clear;
        this.quad.material = material;
        renderer.setRenderTarget(target);
        renderer.render(this.quadScene, this.quadCamera);
        renderer.autoClear = autoClear;
    }
}

/** The pipeline for a renderer, or null where it cannot or should not run. */
export function createPost(renderer: THREE.WebGLRenderer, tier: RenderTier): PostPipeline | null {
    // HDR targets: every desktop GPU with WebGL2 has them
    if (!wantsPost(tier) || !renderer.extensions.has('EXT_color_buffer_float')) return null;
    return new PostPipeline(renderer, new URLSearchParams(window.location.search).get('post') === 'ao');
}
