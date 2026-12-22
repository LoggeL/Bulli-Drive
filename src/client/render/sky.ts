import * as THREE from 'three';
import type { MapAtmosphereSpec } from '../../shared/map/registry.js';
import { SKY_TABLE, type Rgb } from './atmosphere.js';
import { LightModel, stagesAround, type KeyLight, type LightStage, type LightStageBuilder } from './daylight.js';
import { EnvironmentBlend, type EnvironmentJob, type PmremFactory } from './environment.js';
import { placeGlow, sunDirectionFor, WORLD_UNIFORMS } from './look.js';
import { CLOUD_NOISE_FRAGMENT, FULLSCREEN_VERTEX, SKY_FRAGMENT, SKY_VERTEX } from './skyShader.js';

// The sky dome and the image based light, for every time of day.
//
// The day is divided into stages (daylight.ts). A stage holds the radiance of
// its sky as a small texture and, on desktops and phones, the environment map
// rendered from that same sky (environment.ts), so reflections and shadow
// light always fit what is overhead. The current time lies between two
// stages; the dome and the materials read their blend. The stage after them
// is prepared ahead in small slices.

export interface SkyOptions {
    /** Image based light (scene.environment); off on the software tier */
    environment: boolean;
    /** Gradient and sun only, no clouds, no stars (software tier) */
    simple: boolean;
    /** Desktop: more cloud steps, sharper reflections */
    rich: boolean;
    pmrem?: PmremFactory;
}

/** What the scene is lit with right now (look.ts applyLight). */
export interface LightNow {
    key: KeyLight;
    a: LightStage;
    b: LightStage;
    t: number;
}

interface ReadyStage {
    stage: LightStage;
    texture: THREE.DataTexture;
    environment: THREE.WebGLRenderTarget | null;
}

// Rows of the sky's table per frame while a stage is prepared ahead
const ROWS_PER_FRAME = { rich: 3, lean: 1 };
// The blended environment map follows the clock in steps of this share of a stage
const BLEND_STEP = 1 / 40;

const color = (rgb: Rgb) => new THREE.Color().setRGB(...rgb);

function tableTexture(stage: LightStage): THREE.DataTexture {
    const { data } = stage.table;
    const half = new Uint16Array(data.length);
    for (let i = 0; i < data.length; i++) half[i] = THREE.DataUtils.toHalfFloat(Math.min(data[i], 60000));
    const texture = new THREE.DataTexture(half, SKY_TABLE.width, SKY_TABLE.height, THREE.RGBAFormat, THREE.HalfFloatType);
    texture.minFilter = texture.magFilter = THREE.LinearFilter;
    texture.needsUpdate = true;
    return texture;
}

function skyMaterial(options: SkyOptions, environment: boolean, noise: THREE.Texture | null): THREE.ShaderMaterial {
    const defines: Record<string, string> = {};
    if (options.simple) defines.SKY_SIMPLE = '';
    else {
        // Overhead and low over the horizon
        const [steps, low] = environment ? [3, 3] : options.rich ? [9, 36] : [4, 10];
        defines.CLOUD_STEPS = String(steps);
        defines.CLOUD_STEPS_LOW = String(low);
    }
    if (options.rich && !environment) defines.CLOUD_DETAIL = '';
    if (environment) defines.SKY_ENVIRONMENT = '';
    return new THREE.ShaderMaterial({
        defines,
        vertexShader: SKY_VERTEX,
        fragmentShader: SKY_FRAGMENT,
        side: THREE.BackSide,
        depthWrite: false,
        fog: false,
        // The environment is lit linear HDR; the visible sky is tone mapped
        toneMapped: !environment,
        uniforms: {
            uSkyA: { value: null }, uSkyB: { value: null }, uSkyMix: { value: 0 },
            // The dome shares the world's; the environment has its stage's own
            uSunDir: environment ? { value: new THREE.Vector3() } : WORLD_UNIFORMS.uSunDir,
            uFogColor: environment ? { value: new THREE.Color() } : WORLD_UNIFORMS.uFogColor,
            uGlowDir: environment ? { value: new THREE.Vector3() } : WORLD_UNIFORMS.uGlowDir,
            uFogSpread: environment ? { value: 9 } : WORLD_UNIFORMS.uFogSpread,
            uFogSunColor: environment ? { value: new THREE.Color() } : WORLD_UNIFORMS.uFogSunColor,
            uTime: environment ? { value: 0 } : WORLD_UNIFORMS.uTime,
            uSunPlace: { value: new THREE.Vector3(0, 1, 0) }, uSunDisc: { value: new THREE.Color() },
            uMoonPlace: { value: new THREE.Vector3(0, 1, 0) }, uMoonDisc: { value: new THREE.Color(1, 1, 1) },
            uNight: { value: 0 },
            uCloudNoise: { value: noise },
            uClouds: { value: new THREE.Vector2(0.4, 0.5) },
            uCloudSun: { value: new THREE.Color() },
            uCloudSky: { value: new THREE.Color() },
            uGround: { value: new THREE.Color() },
            uShade: { value: 1 },
            uNeutral: { value: 0.35 },
            uWhite: { value: new THREE.Color(1, 1, 1) }
        }
    });
}

function placeLights(uniforms: Record<string, THREE.IUniform>, key: KeyLight): void {
    sunDirectionFor(key.sunAzimuth, key.sunElevation, uniforms.uSunPlace.value);
    sunDirectionFor(key.moonAzimuth, key.moonElevation, uniforms.uMoonPlace.value);
    (uniforms.uSunDisc.value as THREE.Color).setRGB(...key.sunLight);
    uniforms.uNight.value = key.night;
    // Pale against the last daylight, bright at night
    (uniforms.uMoonDisc.value as THREE.Color).setRGB(1.5, 1.55, 1.6).multiplyScalar(0.25 + 0.75 * key.night);
}

export class Sky {
    readonly dome: THREE.Mesh;
    private readonly material: THREE.ShaderMaterial;
    private readonly environment: EnvironmentBlend | null;
    private readonly environmentScene = new THREE.Scene();
    private readonly environmentMaterial: THREE.ShaderMaterial | null = null;
    private noise: THREE.WebGLRenderTarget | null = null;
    private model: LightModel | null = null;
    private readonly stages = new Map<number, ReadyStage>();
    private ahead: { clock: number; builder: LightStageBuilder; job: EnvironmentJob | null; ready: ReadyStage | null } | null = null;
    private environmentTexture: THREE.Texture | null = null;
    private blended: { a: ReadyStage; b: ReadyStage; t: number } | null = null;
    private now: LightNow | null = null;

    constructor(private readonly renderer: THREE.WebGLRenderer, private readonly scene: THREE.Scene, private readonly options: SkyOptions) {
        this.material = skyMaterial(options, false, null);
        this.dome = new THREE.Mesh(new THREE.SphereGeometry(1, options.simple ? 24 : 48, options.simple ? 12 : 24), this.material);
        this.dome.name = 'sky-dome';
        this.dome.scale.setScalar(500);
        this.dome.renderOrder = 1000;
        this.dome.frustumCulled = false;
        this.dome.matrixAutoUpdate = false;
        scene.add(this.dome);

        this.environment = options.environment ? new EnvironmentBlend(renderer, options.rich ? 256 : 128, options.pmrem) : null;
        if (this.environment) {
            this.environmentMaterial = skyMaterial(options, true, null);
            this.environmentScene.add(new THREE.Mesh(new THREE.SphereGeometry(50, 48, 24), this.environmentMaterial));
        }
        this.bakeNoise();

        // A lost context takes everything that was rendered with it; three.js
        // restores its own state first (its listener was registered earlier).
        renderer.domElement.addEventListener('webglcontextrestored', () => this.restore());
    }

    /** The air and the sun's path of another map; the next update() builds its light. */
    setMap(spec: MapAtmosphereSpec): void {
        this.model = new LightModel(spec);
        for (const material of [this.material, this.environmentMaterial]) {
            material?.uniforms.uClouds.value.set(spec.clouds, spec.cirrus);
        }
        this.clear();
    }

    /**
     * The light at a clock. `running`: the clock goes on (Free Roam), so the
     * light is blended between stages and the next one is prepared ahead;
     * otherwise the one stage of the clock itself is enough.
     */
    update(clock: number, running: boolean): LightNow | null {
        if (!this.model) return null;
        const around = running ? stagesAround(clock) : { from: clock, to: clock, next: clock, t: 0 };
        const a = this.stage(around.from), b = this.stage(around.to);
        if (running) this.prepare(around.next);
        for (const [at, ready] of this.stages) {
            if (at === around.from || at === around.to || at === around.next) continue;
            this.stages.delete(at);
            this.free(ready);
        }
        const key = this.model.key(clock);
        const { uniforms } = this.material;
        uniforms.uSkyA.value = a.texture;
        uniforms.uSkyB.value = b.texture;
        uniforms.uSkyMix.value = around.t;
        placeLights(uniforms, key);
        (uniforms.uCloudSun.value as THREE.Color).copy(color(a.stage.cloudSun)).lerp(color(b.stage.cloudSun), around.t);
        (uniforms.uCloudSky.value as THREE.Color).copy(color(a.stage.cloudSky)).lerp(color(b.stage.cloudSky), around.t);

        if (this.environment && a.environment && b.environment) {
            const last = this.blended;
            if (!last || last.a !== a || last.b !== b || Math.abs(last.t - around.t) >= BLEND_STEP) {
                const texture = this.environment.blend(a.environment, b.environment, around.t);
                // Always the same texture until the context is lost; the GPU
                // bisect (debug/gpuDiag.ts) may have taken it off the scene
                if (texture !== this.environmentTexture) this.scene.environment = this.environmentTexture = texture;
                this.blended = { a, b, t: around.t };
            }
        }
        this.now = { key, a: a.stage, b: b.stage, t: around.t };
        return this.now;
    }

    /** The light of the last update(). */
    get light(): LightNow | null {
        return this.now;
    }

    dispose(): void {
        this.clear();
        this.environment?.reset();
        this.noise?.dispose();
    }

    private stage(clock: number): ReadyStage {
        let ready = this.stages.get(clock);
        if (ready) return ready;
        if (this.ahead?.clock === clock) {
            // Started ahead, needed now: finish it
            ready = this.advance(Infinity)!;
            this.ahead = null;
        } else {
            const stage = this.model!.stage(clock).complete();
            ready = { stage, texture: tableTexture(stage), environment: null };
            ready.environment = this.environmentJob(ready)?.finish() ?? null;
        }
        this.stages.set(clock, ready);
        return ready;
    }

    // Works on the stage the clock reaches next, one slice a frame
    private prepare(clock: number): void {
        if (this.stages.has(clock)) return;
        if (this.ahead && this.ahead.clock !== clock) this.dropAhead();
        this.ahead ??= { clock, builder: this.model!.stage(clock), job: null, ready: null };
        const ready = this.advance(this.options.rich ? ROWS_PER_FRAME.rich : ROWS_PER_FRAME.lean);
        if (!ready) return;
        this.stages.set(clock, ready);
        this.ahead = null;
    }

    private advance(rows: number): ReadyStage | null {
        const ahead = this.ahead!;
        if (!ahead.ready) {
            const stage = ahead.builder.step(rows);
            if (!stage) return null;
            ahead.ready = { stage, texture: tableTexture(stage), environment: null };
            ahead.job = this.environmentJob(ahead.ready);
        }
        // The job's first part follows its start at once: it renders the sky
        // with the uniforms environmentJob() has just set for this stage
        if (!ahead.job) return ahead.ready;
        ahead.ready.environment = rows === Infinity ? ahead.job.finish() : ahead.job.step();
        return ahead.ready.environment ? ahead.ready : null;
    }

    // The environment map of a stage from its own sky
    private environmentJob(ready: ReadyStage): EnvironmentJob | null {
        if (!this.environment || !this.environmentMaterial) return null;
        const { uniforms } = this.environmentMaterial;
        const { stage } = ready;
        uniforms.uSkyA.value = uniforms.uSkyB.value = ready.texture;
        placeLights(uniforms, stage.key);
        sunDirectionFor(stage.key.azimuth, stage.key.elevation, uniforms.uSunDir.value);
        placeGlow(stage.key, uniforms.uGlowDir.value);
        uniforms.uFogSpread.value = stage.fogSpread;
        (uniforms.uFogColor.value as THREE.Color).setRGB(...stage.fog);
        (uniforms.uFogSunColor.value as THREE.Color).setRGB(...stage.fogSun);
        (uniforms.uCloudSun.value as THREE.Color).setRGB(...stage.cloudSun);
        (uniforms.uCloudSky.value as THREE.Color).setRGB(...stage.cloudSky);
        (uniforms.uGround.value as THREE.Color).setRGB(...stage.ground);
        uniforms.uShade.value = stage.shade;
        uniforms.uNeutral.value = stage.neutral;
        (uniforms.uWhite.value as THREE.Color).setRGB(...stage.white);
        return this.environment.job(this.environmentScene);
    }

    private bakeNoise(): void {
        if (this.options.simple) return;
        const { renderer } = this;
        const size = this.options.rich ? 512 : 256;
        this.noise?.dispose();
        this.noise = new THREE.WebGLRenderTarget(size, size, {
            wrapS: THREE.RepeatWrapping, wrapT: THREE.RepeatWrapping,
            minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: true, depthBuffer: false
        });
        const material = new THREE.ShaderMaterial({
            vertexShader: FULLSCREEN_VERTEX, fragmentShader: CLOUD_NOISE_FRAGMENT, depthTest: false, depthWrite: false, toneMapped: false
        });
        const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
        quad.frustumCulled = false;
        const target = renderer.getRenderTarget();
        renderer.setRenderTarget(this.noise);
        renderer.render(new THREE.Scene().add(quad), new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1));
        renderer.setRenderTarget(target);
        quad.geometry.dispose();
        material.dispose();
        this.material.uniforms.uCloudNoise.value = this.noise.texture;
        if (this.environmentMaterial) this.environmentMaterial.uniforms.uCloudNoise.value = this.noise.texture;
    }

    private restore(): void {
        this.environment?.reset();
        this.noise = null;
        this.bakeNoise();
        this.clear();
    }

    private free(ready: ReadyStage): void {
        ready.texture.dispose();
        ready.environment?.dispose();
    }

    private dropAhead(): void {
        if (!this.ahead) return;
        this.ahead.job?.dispose();
        if (this.ahead.ready) this.free(this.ahead.ready);
        this.ahead = null;
    }

    private clear(): void {
        this.dropAhead();
        for (const ready of this.stages.values()) this.free(ready);
        this.stages.clear();
        this.blended = null;
    }
}

export function updateSkyDome(dome: THREE.Mesh, camera: THREE.Camera): void {
    dome.position.copy(camera.position);
    dome.updateMatrix();
}
