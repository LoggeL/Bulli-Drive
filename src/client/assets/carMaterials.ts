import * as THREE from 'three';
import { paintByHex } from '../../shared/paints.js';
import { WORLD_UNIFORMS } from '../render/look.js';
import { NIGHT_DECLARATION, SKY_WEIGHT } from '../render/nightLights.js';

// Shader patches of the car GLB materials (tools/models/README.md). They are
// installed on the cached templates (ModelCache.prepareTemplate), so the
// warmup compiles the very programs the cars use, and again on every per-car
// clone (three.js does not copy onBeforeCompile with Material.clone). The
// program cache keys are constant, so all clones share one program each.

const patched = new WeakSet<THREE.Material>();

/**
 * Lamp state of one car, uniforms of its atlas material clone:
 * lamps = (brake, blink left, blink right), 0..1 each; carLeft = the car's
 * left axis in world space (xyz) and -dot(left, origin) (w), so the shader
 * can tell the left from the right blinker.
 */
export interface LampUniforms {
    lamps: { value: THREE.Vector3 };
    carLeft: { value: THREE.Vector4 };
}

const lampUniforms = new WeakMap<THREE.Material, LampUniforms>();

/** The lamp uniforms of an atlas material (null for the other materials). */
export function lampUniformsOf(material: THREE.Material): LampUniforms | null {
    return lampUniforms.get(material) ?? null;
}

export function isAtlasMaterial(material: THREE.Material): boolean {
    return /_atlas(_lod\d)?$/.test(material.name);
}

type Shader = Parameters<THREE.Material['onBeforeCompile']>[0];

// What a polished car mirrors besides the sky. The environment map only knows
// air and an even ground; lacquer and chrome live from the dark line of
// houses, trees and hills between the two and from the road under the car.
// Its outline is noise on a wall around the mirroring point, so it glides
// over the body as the car drives. Rough parts blur it away.
const MIRROR = {
    // The wall stands this far away (m); its outline reaches up to here
    // (tangent of the elevation)
    distance: 13, low: 0.07, high: 0.5,
    // How much of the horizon's light comes back from it, and from the road
    wall: 0.3, road: 0.62,
    // Two sides of the clear coat and the paint under it mirror more than
    // the one surface of the model
    coat: 1.9
};
const MIRROR_GLSL = /* glsl */`
uniform sampler2D uNoise;
vec3 carMirror( vec3 light, vec3 dir, float roughness ) {
	float flat2 = max( length( dir.xz ), 1e-3 );
	float rise = dir.y / flat2;
	vec3 at = cameraPosition - inverseTransformDirection( vViewPosition, viewMatrix ) * length( vViewPosition );
	vec2 wall = at.xz + dir.xz / flat2 * ${MIRROR.distance.toFixed(1)};
	float outline = textureLod( uNoise, wall * 0.021, 0.0 ).r * 0.65 + textureLod( uNoise, wall * 0.083, 0.0 ).g * 0.35;
	outline = mix( ${MIRROR.low}, ${MIRROR.high}, smoothstep( 0.32, 0.7, outline ) );
	float soft = 0.025 + roughness * 0.9;
	float below = 1.0 - smoothstep( outline - soft, outline + soft, rise );
	float road = 1.0 - smoothstep( -soft - 0.05, soft - 0.02, rise );
	float share = 1.0 - smoothstep( 0.35, 0.8, roughness );
	vec3 tint = mix( vec3( ${MIRROR.wall} ) * vec3( 1.1, 1.0, 0.86 ), vec3( ${MIRROR.road} ), road );
	// The wall is as bright as the ground, not held back like the sky behind it
	light *= mix( vec3( 1.0 ), tint / bulliSkyWeight( dir.y, roughness ), below * share );
	return light * ( roughness < 0.12 ? ${MIRROR.coat} : 1.0 );
}`;

function patchMirror(shader: Shader): void {
    shader.uniforms.uNoise = WORLD_UNIFORMS.uNoise;
    // The paint stays recognizable by moonlight (nightLights.ts patchNightColors)
    shader.fragmentShader = `#define BULLI_NIGHT_COLOR 0.75\n${shader.fragmentShader}`;
    // The first radiance read is the one of the plain reflection
    const chunk = THREE.ShaderChunk.envmap_physical_pars_fragment;
    shader.fragmentShader = shader.fragmentShader.replace('#include <envmap_physical_pars_fragment>', `${NIGHT_DECLARATION}
${SKY_WEIGHT}
#ifdef USE_ENVMAP
${MIRROR_GLSL}
#endif
${chunk.replace('return envMapColor.rgb *', 'return carMirror( envMapColor.rgb, reflectVec, roughness ) *')}`);
}

function patchPaint(material: THREE.Material): void {
    material.onBeforeCompile = patchMirror;
    material.customProgramCacheKey = () => 'bulli-car-paint-v2';
}

/**
 * Glass: real glass gets more opaque at grazing angles (Fresnel), which keeps
 * the reflections on side windows strong. The "glass" material shares one
 * small texture between the window tint (left half, u < 0.5) and the soft
 * contact blob under the car (right half). The game draws its own contact
 * shadow (render/lighting.ts), which fades while the car is in the air, so
 * the baked blob is discarded here - it would jump with the car.
 */
function patchGlass(material: THREE.Material): void {
    material.onBeforeCompile = shader => {
        patchMirror(shader);
        shader.fragmentShader = shader.fragmentShader.replace('#include <opaque_fragment>', `#include <opaque_fragment>
            #ifdef USE_MAP
            if ( vMapUv.x >= 0.5 ) discard;
            float fresnelGlass = pow( 1.0 - saturate( dot( normal, normalize( vViewPosition ) ) ), 3.0 );
            gl_FragColor.a = mix( gl_FragColor.a, 1.0, fresnelGlass * 0.8 );
            #endif`);
    };
    material.customProgramCacheKey = () => 'bulli-car-glass-v4';
}

// The coloured lenses alight, and how bright they get at most. The tone curve
// (AgX) mixes a bright pure colour with white: sRGB red comes out orange, then
// pink. The bit of negative green and blue takes that share out again, so a
// brake light is red. Beyond the caps nothing helps
export const LENS = {
    tail: { color: [1, -0.055, -0.05], max: 0.7 },
    turn: { color: [1, 0.2, -0.02], max: 1.3 }
} as const;
const glsl = (values: readonly number[]) => `vec3( ${values.map(value => value.toFixed(3)).join(', ')} )`;

/**
 * Atlas: the lamps are emissive cells of the atlas. Tail lamps (red) light
 * up with the brake, the amber cells blink per side. The kind of lamp comes
 * from the hue of the emissive texel (tail g/r ~0.02, amber ~0.25, head
 * lamps and the faint cabin glow > 0.7), so no extra UVs are needed.
 */
function patchAtlas(material: THREE.Material): void {
    const uniforms: LampUniforms = {
        lamps: { value: new THREE.Vector3() },
        carLeft: { value: new THREE.Vector4(1, 0, 0, 0) }
    };
    lampUniforms.set(material, uniforms);
    material.onBeforeCompile = shader => {
        patchMirror(shader);
        shader.uniforms.uLamps = uniforms.lamps;
        shader.uniforms.uCarLeft = uniforms.carLeft;
        shader.vertexShader = shader.vertexShader
            .replace('#include <common>', `#include <common>
                uniform vec4 uCarLeft;
                varying float vCarSide;`)
            .replace('#include <project_vertex>', `#include <project_vertex>
                vCarSide = dot( ( modelMatrix * vec4( transformed, 1.0 ) ).xyz, uCarLeft.xyz ) + uCarLeft.w;`);
        shader.fragmentShader = shader.fragmentShader
            .replace('#include <common>', `#include <common>
                uniform vec3 uLamps;
                varying float vCarSide;`)
            // Software WebGL has no environment map: with nothing to mirror,
            // chrome would be black. It is grey paint there
            .replace('#include <metalnessmap_fragment>', `#include <metalnessmap_fragment>
                #ifndef USE_ENVMAP
                metalnessFactor *= 0.25;
                #endif`)
            .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
                {
                    vec3 lampEmit = totalEmissiveRadiance;
                    float lampHue = lampEmit.g / max( lampEmit.r, 1e-4 );
                    if ( lampEmit.r > 0.004 ) {
                        // At dusk (bulliNight.x, render/nightLights.ts) the head
                        // lamps are on and the tail lamps glow under the brake
                        if ( lampHue < 0.12 ) totalEmissiveRadiance = ${glsl(LENS.tail.color)}
                            * min( lampEmit.r * ( 1.0 + bulliNight.x * 1.2 + uLamps.x * 14.0 ), ${LENS.tail.max.toFixed(2)} );
                        else if ( lampHue > 0.6 ) totalEmissiveRadiance *= 1.0 + bulliNight.x * 7.0;
                        else if ( lampHue < 0.5 ) totalEmissiveRadiance = ${glsl(LENS.turn.color)}
                            * min( lampEmit.r * ( 1.0 + ( vCarSide > 0.0 ? uLamps.y : uLamps.z ) * 16.0 ), ${LENS.turn.max.toFixed(2)} );
                    }
                }`);
    };
    material.customProgramCacheKey = () => 'bulli-car-atlas-lamps-v5';
}

/** Installs the game's shader patch of a car material (once per material object). */
export function patchCarMaterial(material: THREE.Material): void {
    if (patched.has(material)) return;
    patched.add(material);
    if (material.name === 'glass') patchGlass(material);
    else if (isAtlasMaterial(material)) patchAtlas(material);
    else if (material.name.startsWith('paint_')) patchPaint(material);
}

/** A per-car copy of a shared car material, with the same shader patch. */
export function cloneCarMaterial(material: THREE.Material): THREE.Material {
    const clone = material.clone();
    patchCarMaterial(clone);
    return clone;
}

const _hsl = { h: 0, s: 0, l: 0 };

/**
 * A player's colour as car paint. The palette paints of the menu
 * (shared/paints.ts) are paints already, tuned against the showroom light
 * and the Blender renders, and pass as they are. Any other colour (an older
 * resume ticket, a test car) is pulled into a paint range: real paints (and
 * the calm, natural look of the world) are less saturated and never neon
 * or pitch black, while the hue - the player's identity - stays.
 */
export function carPaintColor(colorCode: number, target = new THREE.Color()): THREE.Color {
    target.setHex(colorCode, THREE.SRGBColorSpace);
    if (paintByHex(colorCode)) return target;
    target.getHSL(_hsl, THREE.SRGBColorSpace);
    const saturation = Math.min(_hsl.s * 0.8, 0.58);
    const lightness = 0.2 + _hsl.l * 0.42;
    return target.setHSL(_hsl.h, saturation, lightness, THREE.SRGBColorSpace);
}
