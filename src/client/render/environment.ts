import * as THREE from 'three';

// The image based light over the day: a prefiltered environment map (PMREM)
// per stage of the day (daylight.ts), and the blend of the two stages around
// the current time in one more target that every material keeps reading.
//
// Prefiltering a map takes a phone several milliseconds, so the map of the
// next stage is built ahead in small parts, one part a frame. three's
// generator only offers the whole job at once (fromScene); the parts are its
// own private steps, which three.js 0.186.1 (pinned) has. Should an upgrade
// lose them, the map is built in one go again, with a short hitch.

// What the environment needs of THREE.PMREMGenerator (tests hand in a fake)
export type Pmrem = Pick<THREE.PMREMGenerator, 'fromScene' | 'dispose'>;
export interface PmremFactory {
    (renderer: THREE.WebGLRenderer): Pmrem;
}

interface PmremSteps {
    _setSize(size: number): void;
    _allocateTargets(): THREE.WebGLRenderTarget;
    _sceneToCubeUV(scene: THREE.Scene, near: number, far: number, target: THREE.WebGLRenderTarget, position: THREE.Vector3): void;
    _applyGGXFilter(target: THREE.WebGLRenderTarget, lodIn: number, lodOut: number): void;
    _lodMeshes: unknown[];
}

const createPmrem: PmremFactory = renderer => new THREE.PMREMGenerator(renderer);
const NEAR = 0.1, FAR = 200;
const ORIGIN = new THREE.Vector3();

const COPY_VERTEX = /* glsl */`
varying vec2 vUv;
void main() {
	vUv = uv;
	gl_Position = vec4( position.xy, 0.0, 1.0 );
}`;
const COPY_FRAGMENT = /* glsl */`
uniform sampler2D tA;
uniform sampler2D tB;
uniform float uMix;
varying vec2 vUv;
void main() {
	gl_FragColor = mix( texture2D( tA, vUv ), texture2D( tB, vUv ), uMix );
}`;

/** One stage's environment map while it is being built. */
export class EnvironmentJob {
    private target: THREE.WebGLRenderTarget | null = null;
    private lod = 0;

    constructor(private readonly renderer: THREE.WebGLRenderer, private readonly pmrem: Pmrem, private readonly scene: THREE.Scene, private readonly size: number) {}

    /** The next part; the finished map after the last one. */
    step(): THREE.WebGLRenderTarget | null {
        const steps = this.pmrem as unknown as PmremSteps;
        if (typeof steps._applyGGXFilter !== 'function' || typeof steps._sceneToCubeUV !== 'function') {
            return this.pmrem.fromScene(this.scene, 0, NEAR, FAR, { size: this.size });
        }
        const { renderer } = this;
        const target = renderer.getRenderTarget(), autoClear = renderer.autoClear;
        if (!this.target) {
            steps._setSize(this.size);
            this.target = steps._allocateTargets();
            this.target.depthBuffer = true;
            steps._sceneToCubeUV(this.scene, NEAR, FAR, this.target, ORIGIN);
        } else {
            renderer.autoClear = false;
            steps._applyGGXFilter(this.target, this.lod, this.lod + 1);
            this.lod++;
        }
        renderer.setRenderTarget(target);
        renderer.autoClear = autoClear;
        if (this.lod < steps._lodMeshes.length - 1) return null;
        // As three leaves it for the readers of the map
        this.target.scissorTest = false;
        this.target.viewport.set(0, 0, this.target.width, this.target.height);
        return this.target;
    }

    /** All remaining parts at once. */
    finish(): THREE.WebGLRenderTarget {
        for (;;) {
            const done = this.step();
            if (done) return done;
        }
    }

    dispose(): void {
        this.target?.dispose();
        this.target = null;
    }
}

export class EnvironmentBlend {
    private pmrem: Pmrem | null = null;
    private mixed: THREE.WebGLRenderTarget | null = null;
    private readonly scene = new THREE.Scene();
    private readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    private readonly material: THREE.ShaderMaterial;

    constructor(private readonly renderer: THREE.WebGLRenderer, private readonly size: number, private readonly factory: PmremFactory = createPmrem) {
        this.material = new THREE.ShaderMaterial({
            vertexShader: COPY_VERTEX, fragmentShader: COPY_FRAGMENT,
            uniforms: { tA: { value: null }, tB: { value: null }, uMix: { value: 0 } },
            depthTest: false, depthWrite: false, toneMapped: false
        });
        const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.material);
        quad.frustumCulled = false;
        this.scene.add(quad);
    }

    job(scene: THREE.Scene): EnvironmentJob {
        this.pmrem ??= this.factory(this.renderer);
        return new EnvironmentJob(this.renderer, this.pmrem, scene, this.size);
    }

    /**
     * Draws the blend of two maps into the one the materials read. That
     * target stays the same object, so its texture never makes three look
     * the programs of all materials up again.
     */
    blend(a: THREE.WebGLRenderTarget, b: THREE.WebGLRenderTarget, t: number): THREE.Texture {
        if (!this.mixed || this.mixed.width !== a.width || this.mixed.height !== a.height) {
            this.mixed?.dispose();
            this.mixed = new THREE.WebGLRenderTarget(a.width, a.height, {
                type: THREE.HalfFloatType, format: THREE.RGBAFormat, colorSpace: THREE.LinearSRGBColorSpace,
                minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false, depthBuffer: false
            });
            this.mixed.texture.mapping = THREE.CubeUVReflectionMapping;
            this.mixed.texture.name = 'environment';
        }
        const { uniforms } = this.material;
        uniforms.tA.value = a.texture;
        uniforms.tB.value = b.texture;
        uniforms.uMix.value = t;
        const target = this.renderer.getRenderTarget();
        this.renderer.setRenderTarget(this.mixed);
        this.renderer.render(this.scene, this.camera);
        this.renderer.setRenderTarget(target);
        return this.mixed.texture;
    }

    /** After a lost context: every target is empty, start over. */
    reset(): void {
        this.pmrem?.dispose();
        this.pmrem = null;
        this.mixed?.dispose();
        this.mixed = null;
    }
}
