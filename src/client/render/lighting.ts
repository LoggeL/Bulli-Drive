import * as THREE from 'three';
import { DRAW_ORDER } from './drawOrder.js';
import { roomClock } from '../../shared/map/daylight.js';
import { DEFAULT_MAP_ID, MAP_REGISTRY, type MapAtmosphereSpec } from '../../shared/map/registry.js';
import { state } from '../state.js';
import { gameHooks } from '../game/hooks.js';
import { detectRenderTier, glRendererName, shadowMapAllowed, type RenderTier } from '../effects/renderQuality.js';
import { Sky, updateSkyDome } from './sky.js';
import { applyHaze, applyLight, createSceneFog, installGrade, installHeightFog, LOOK, SUN_DIRECTION, WORLD_UNIFORMS } from './look.js';
import { NightLights, patchNightLights, type StreetLight } from './nightLights.js';
import { activePost } from './post/sceneTarget.js';
import { KeyShadows, patchShadowChunks, patchShadowFilter, SHADOWS } from './shadows.js';
import { initWorldTextures, worldTexture, whenWorldTextureLoaded } from '../world/textures.js';

// The light of the scene over the day: the clock (shared/map/daylight.ts)
// decides where the sun stands, the sky (sky.ts) what the air makes of it,
// look.ts hands it to the shaders, shadows.ts draws the shadows. This module
// ties them together and adds the contact shadows under every car and the
// shield rim. main.ts calls setupLighting() once and updateLighting() every
// frame.

export { SUN_DIRECTION };

export const LIGHTING = {
    // Anisotropic filtering of the world textures per tier
    anisotropy: { desktop: 8, mobile: 4, software: 1 } as Record<RenderTier, number>,
    contactShadow: {
        opacity: 0.8,
        // Footprint growth over the car's body
        spread: 1.42,
        color: 0x0b0a0a
    }
};

let shadows: KeyShadows | null = null;
let night: NightLights | null = null;
let hemi: THREE.HemisphereLight | null = null;
let sky: Sky | null = null;
let activeScene: THREE.Scene | null = null;
let activeRenderer: THREE.WebGLRenderer | null = null;
let activeSpec: MapAtmosphereSpec = MAP_REGISTRY[DEFAULT_MAP_ID].atmosphere;
let renderTier: RenderTier = 'desktop';
let resolveSkyReady: () => void = () => {};
const skyReady = new Promise<void>(resolve => { resolveSkyReady = resolve; });
let serverTick: () => number | null = () => null;
let fixedClock: number | null = null;

const _focus = new THREE.Vector3();
const _viewDirection = new THREE.Vector3();

/** Where the time of day comes from: the room's tick on the server, null while unknown (main.ts). */
export function setTickSource(source: () => number | null): void {
    serverTick = source;
}

/** Holds the clock at an hour (0..24) for screenshots and tests; null lets it go on. */
export function setTimeOfDay(clock: number | null): void {
    fixedClock = clock;
}

/** The clock the scene is lit for: 6 sunrise, 12 noon, 18 sunset. */
export function timeOfDay(): number {
    if (fixedClock !== null) return fixedClock;
    // The menu shows its map at the map's own hour
    return roomClock(state.inMenu ? undefined : state.room?.kind, serverTick(), activeSpec.hour);
}

/** Lights the scene for a map: its air, its sun's path, its haze. */
export function applyMapAtmosphere(spec: MapAtmosphereSpec): void {
    activeSpec = spec;
    applyHaze(spec);
    sky?.setMap(spec);
    shadows?.invalidate();
    updateLight();
    if (sky) resolveSkyReady();
}

/** The street lights of the map that was built (world/mapScene.ts). */
export function setStreetLights(lamps: readonly StreetLight[]): void {
    night?.setLamps(lamps);
}

/** The render tier the lighting (and the world materials) were set up for. */
export function lightingTier(): RenderTier {
    return renderTier;
}

/** Resolves once the first map's sky and its environment map are drawn. */
export function whenSkyReady(): Promise<void> {
    return skyReady;
}

/**
 * Configures tone mapping, sky, fog, environment and lights. Call once after
 * the renderer exists.
 */
export function setupLighting(scene: THREE.Scene, renderer: THREE.WebGLRenderer): void {
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.AgXToneMapping;
    renderer.toneMappingExposure = LOOK.exposure;
    const tier = renderTier = detectRenderTier(renderer);
    // Some phone GPUs crash on the shadow pass (effects/renderQuality.ts)
    renderer.shadowMap.enabled = SHADOWS.enabled[tier] && shadowMapAllowed(glRendererName(renderer.getContext()));
    // One filter for every tier (three r186 has no PCFSoftShadowMap): PCF
    // with the smooth 3 x 3 kernel of patchShadowFilter
    renderer.shadowMap.type = THREE.PCFShadowMap;
    // Shader chunk patches, before any material compiles
    installGrade();
    installHeightFog();
    patchShadowFilter();
    patchShadowChunks();
    patchReflectionBend();
    patchNightLights(tier);

    initWorldTextures(renderer, LIGHTING.anisotropy[tier]);
    const noise = worldTexture('generated/world_noise');
    noise.colorSpace = THREE.NoColorSpace;
    WORLD_UNIFORMS.uNoise.value = noise;

    scene.background = new THREE.Color();
    scene.fog = createSceneFog();
    // Software WebGL renders without the environment map: sampling it in
    // every lit pixel costs a CPU rasterizer about a quarter of its frame
    // rate. A hemisphere light in the sky's colors takes over.
    const useEnvironment = tier !== 'software';
    activeScene = scene;
    activeRenderer = renderer;
    sky = new Sky(renderer, scene, { environment: useEnvironment, simple: tier === 'software', rich: tier === 'desktop' });
    hemi = null;
    if (!useEnvironment) {
        hemi = new THREE.HemisphereLight();
        scene.add(hemi);
    }
    night = new NightLights(scene, tier);
    shadows = new KeyShadows(scene, tier, renderer.shadowMap.enabled, carGroups, () => renderer.state.setScissorTest(false));
    renderer.domElement.addEventListener('webglcontextrestored', () => shadows?.invalidate());
    const { onAfterRender } = scene;
    scene.onAfterRender = (...args) => {
        shadows?.endFrame();
        onAfterRender.apply(scene, args);
    };
    initContactShadows(scene);
    applyMapAtmosphere(activeSpec);
}

// Everything that drives: the own car, the other players', dummies
function* cars(): Generator<any> {
    if (state.bulli) yield state.bulli;
    for (const id in state.remotePlayers) yield state.remotePlayers[id];
    // Sandbox dummies (?sandbox=1), traffic and showroom cars
    yield* gameHooks.extraModels;
}
function* carGroups(): Generator<THREE.Object3D> {
    for (const car of cars()) if (car?.group) yield car.group;
}

function updateLight(): void {
    const now = sky?.update(timeOfDay(), fixedClock === null && !state.inMenu && state.room?.kind === 'freeroam');
    if (!now || !activeScene || !shadows) return;
    applyLight(now.key, now.a, now.b, now.t, {
        scene: activeScene, sun: shadows.light, hemi: hemi ?? undefined, renderer: activeRenderer ?? undefined
    });
}

/**
 * Per-frame update before rendering: the time of day, sky dome and shadow
 * maps follow the view, contact shadows follow the cars.
 */
export function updateLighting(): void {
    const camera = state.camera;
    if (!camera || !shadows) return;
    updateLight();
    if (sky) updateSkyDome(sky.dome, camera);

    if (state.bulli) _focus.copy(state.bulli.group.position);
    else _focus.copy(camera.position).setY(0);
    camera.getWorldDirection(_viewDirection).setY(0);
    const level = _viewDirection.lengthSq() > 1e-6;
    if (level) _viewDirection.normalize();
    shadows.place(_focus, level ? _viewDirection : null, performance.now());
    night?.update(camera, _focus, cars());

    updateCars();
}

/**
 * Re-centers sky dome and shadows on a camera that was moved after
 * updateLighting() ran (fixed screenshot views, see e2eHook.ts): the dome on
 * the camera, the shadow maps on `focus`.
 */
export function focusLightingOn(camera: THREE.Camera, focus: THREE.Vector3): void {
    if (sky) updateSkyDome(sky.dome, camera);
    shadows?.place(_focus.copy(focus), null, performance.now());
    night?.update(camera, _focus, cars());
}

// --- Reflection direction ------------------------------------------------------

const REFLECTION_PATCH_MARKER = '// bulli: reflection bend';

/**
 * Keeps the bend of the environment reflection towards the normal at
 * roughness^2, as in three r160 (r186 bends by roughness^4, as Filament).
 * The look (look.ts) and the per-material envMapIntensity values were tuned
 * on it: with the weaker bend, rough surfaces seen at a grazing angle mirror
 * the bright horizon, so the palm crowns got a pale sheen and the road
 * markings lost their sunset gloss.
 */
export function patchReflectionBend(): boolean {
    const chunks = THREE.ShaderChunk as unknown as Record<string, string>;
    if (chunks.envmap_physical_pars_fragment.includes(REFLECTION_PATCH_MARKER)) return true;
    const bend = 'reflectVec = normalize( mix( reflectVec, normal, pow4( roughness ) ) );';
    if (!chunks.envmap_physical_pars_fragment.includes(bend)) {
        console.warn('lighting: environment reflection chunk changed, reflection bend not patched');
        return false;
    }
    chunks.envmap_physical_pars_fragment = chunks.envmap_physical_pars_fragment.replace(
        bend,
        `${REFLECTION_PATCH_MARKER}\n\t\t\treflectVec = normalize( mix( reflectVec, normal, pow2( roughness ) ) );`
    );
    return true;
}

// --- Contact shadows --------------------------------------------------------

const MAX_CONTACT_SHADOWS = 32;
// Body footprint (width x length) per car type, see CarModel.build*()
const CAR_FOOTPRINT: Record<string, [number, number]> = {
    bulli: [2.8, 4.0],
    pickup: [3.0, 5.0],
    sport: [2.6, 4.5],
    beetle: [2.4, 3.5],
    jeep: [3.0, 4.2]
};
const DEFAULT_FOOTPRINT: [number, number] = [2.8, 4.2];

let contactShadows: THREE.InstancedMesh | null = null;
let contactOpacity: THREE.InstancedBufferAttribute | null = null;
const _matrix = new THREE.Matrix4();
const _position = new THREE.Vector3();
const _scale = new THREE.Vector3();

function initContactShadows(scene: THREE.Scene): void {
    const geometry = new THREE.PlaneGeometry(1, 1);
    geometry.rotateX(-Math.PI / 2);
    contactOpacity = new THREE.InstancedBufferAttribute(new Float32Array(MAX_CONTACT_SHADOWS), 1);
    contactOpacity.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('blobOpacity', contactOpacity);

    const material = new THREE.ShaderMaterial({
        uniforms: THREE.UniformsUtils.merge([
            THREE.UniformsLib.fog,
            { uColor: { value: new THREE.Color(LIGHTING.contactShadow.color) }, uLinear: { value: 0 } }
        ]),
        vertexShader: /* glsl */`
            attribute float blobOpacity;
            varying float vOpacity;
            varying vec2 vUv;
            #include <fog_pars_vertex>

            void main() {
                vUv = uv;
                vOpacity = blobOpacity;
                vec4 mvPosition = modelViewMatrix * instanceMatrix * vec4(position, 1.0);
                gl_Position = projectionMatrix * mvPosition;
                #include <fog_vertex>
            }
        `,
        fragmentShader: /* glsl */`
            uniform vec3 uColor;
            uniform float uLinear;
            varying float vOpacity;
            varying vec2 vUv;
            #include <fog_pars_fragment>

            void main() {
                // Rounded rectangle (superellipse) that matches a car body
                // better than a circle, dark up to the body edge, then soft
                vec2 p = abs(vUv * 2.0 - 1.0);
                p *= p;
                float r = sqrt(sqrt(dot(p, p)));
                float falloff = 1.0 - smoothstep(0.55, 1.0, r);
                // A darker core right under the floor
                float core = 1.0 - 0.25 * smoothstep(0.0, 0.7, r);
                float cover = vOpacity * falloff * core;
                // The canvas blends display values, the HDR target of the
                // post-processing linear light: the same darkness in both
                cover = mix(cover, 1.0 - pow(1.0 - cover, 2.2), uLinear);
                gl_FragColor = vec4(uColor, cover);
                #include <colorspace_fragment>
                #include <fog_fragment>
            }
        `,
        // Blended, yet drawn among the solid things (drawOrder.ts)
        transparent: false,
        blending: THREE.CustomBlending,
        blendSrc: THREE.SrcAlphaFactor,
        blendDst: THREE.OneMinusSrcAlphaFactor,
        blendSrcAlpha: THREE.OneFactor,
        depthWrite: false,
        fog: true
    });

    contactShadows = new THREE.InstancedMesh(geometry, material, MAX_CONTACT_SHADOWS);
    contactShadows.name = 'contact-shadows';
    contactShadows.count = 0;
    contactShadows.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    contactShadows.frustumCulled = false;
    contactShadows.renderOrder = DRAW_ORDER.contactShadow;
    scene.add(contactShadows);
}

/**
 * The contact shadow of a car whose wheels are `lift` m over the ground:
 * its opacity and size relative to standing. It gets paler and smaller as
 * the car rises (the car leaves its shadow behind on the ground), gone at
 * about 10 m; on the ground and on the springs it stays whole.
 */
export function contactShadowLook(lift: number): { fade: number; size: number } {
    const h = Math.max(0, lift);
    return { fade: 1 / (1 + h * 0.6 + h * h * 0.05), size: 1 - 0.4 * h / (h + 3) };
}

function writeContactShadow(index: number, car: any): boolean {
    const bodyGroup: THREE.Object3D = car.bodyGroup;
    const group: THREE.Object3D = car.group;
    if (!bodyGroup?.visible || !group.visible) return false;

    // Paler and smaller while the car is in the air (vehicle/carPose.ts
    // sets the height of the wheels over the ground)
    const look = contactShadowLook(car.airHeight ?? 0);
    const ghostFade = car.powerups?.ghost?.active ? 0.2 : 1;
    const opacity = LIGHTING.contactShadow.opacity * look.fade * ghostFade;
    if (opacity < 0.01) return false;

    // The car model knows its body size (GLB or procedural)
    const [width, length] = car.footprint ?? CAR_FOOTPRINT[car.carType] ?? DEFAULT_FOOTPRINT;
    const spread = LIGHTING.contactShadow.spread * (group.scale.x || 1) * look.size;
    // Just above road markings and curbs, tilted with the car on slopes
    _position.copy(group.position);
    _position.y += 0.1;
    _scale.set(width * spread, 1, length * spread);
    _matrix.compose(_position, group.quaternion, _scale);
    contactShadows!.setMatrixAt(index, _matrix);
    contactOpacity!.setX(index, opacity);
    return true;
}

// --- Shield rim ---------------------------------------------------------------

const rimShields = new WeakSet<THREE.Material>();

/**
 * Turns the car's shield bubble into a Fresnel rim: nearly clear over the car,
 * a saturated cyan edge at the silhouette plus a little additive glow. The
 * material stays a MeshStandardMaterial, so the existing
 * opacity/emissiveIntensity animation in main.ts, Bulli.ts and websocket.ts
 * keeps driving it.
 *
 * Blending is premultiplied (ONE, ONE_MINUS_SRC_ALPHA): the rim covers the
 * background with cyan instead of only adding to it, so it stays cyan over
 * the bright, warm sky and facades (pure additive blending turned it white).
 * Fog fades the whole contribution out rather than mixing in the fog color,
 * which would otherwise add a bright disc for far-away cars.
 */
function applyShieldRim(material: THREE.Material): void {
    if (rimShields.has(material)) return;
    rimShields.add(material);
    material.transparent = true;
    material.depthWrite = false;
    material.side = THREE.FrontSide;
    material.blending = THREE.CustomBlending;
    material.blendEquation = THREE.AddEquation;
    material.blendSrc = THREE.OneFactor;
    material.blendDst = THREE.OneMinusSrcAlphaFactor;
    material.premultipliedAlpha = false;
    // The rim color is used as is (tone mapping would wash out the cyan)
    material.toneMapped = false;
    material.onBeforeCompile = shader => {
        shader.fragmentShader = shader.fragmentShader
            .replace(
                '#include <opaque_fragment>',
                /* glsl */`
float shieldFacing = abs(dot(normalize(normal), normalize(vViewPosition)));
float shieldRim = pow(1.0 - shieldFacing, 2.0);
vec3 shieldColor = diffuseColor.rgb + totalEmissiveRadiance;
// Keep the hue, but no channel above 1 (the colors are not tone mapped)
shieldColor /= max(1.0, max(shieldColor.r, max(shieldColor.g, shieldColor.b)));
float shieldCover = clamp(diffuseColor.a * (0.15 + shieldRim * 2.4), 0.0, 0.85);
float shieldGlow = diffuseColor.a * shieldRim * (0.6 + length(totalEmissiveRadiance));
gl_FragColor = vec4(shieldColor, shieldCover);`
            )
            .replace(
                '#include <fog_fragment>',
                /* glsl */`
// Premultiply (after the color space conversion) and add the glow
gl_FragColor.rgb *= gl_FragColor.a + shieldGlow;
#ifdef USE_FOG
    #ifdef FOG_EXP2
        float shieldFog = 1.0 - exp(-fogDensity * fogDensity * vFogDepth * vFogDepth);
    #else
        float shieldFog = smoothstep(fogNear, fogFar, vFogDepth);
    #endif
    gl_FragColor *= 1.0 - shieldFog;
#endif`
            );
    };
    material.customProgramCacheKey = () => 'bulli-shield-rim-v2';
    material.needsUpdate = true;
}

function updateCars(): void {
    let count = 0;
    const visit = (car: any) => {
        if (!car?.group) return;
        const shield: THREE.Mesh | undefined = car.shieldMesh;
        if (shield) applyShieldRim(shield.material as THREE.Material);
        if (contactShadows && count < MAX_CONTACT_SHADOWS && writeContactShadow(count, car)) count++;
    };
    for (const car of cars()) visit(car);

    if (!contactShadows) return;
    contactShadows.count = count;
    (contactShadows.material as THREE.ShaderMaterial).uniforms.uLinear.value = activePost() ? 1 : 0;
    if (count > 0) {
        contactShadows.instanceMatrix.needsUpdate = true;
        contactOpacity!.needsUpdate = true;
    }
}
