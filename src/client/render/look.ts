import * as THREE from 'three';
import { lookAzimuth } from '../../shared/map/lighting.js';
import { sunAt } from '../../shared/map/daylight.js';
import { MAP_REGISTRY, type MapAtmosphereSpec } from '../../shared/map/registry.js';
import type { Rgb } from './atmosphere.js';
import type { KeyLight, LightStage } from './daylight.js';

// The look of the world: a calm, natural photo of the Californian coast.
// Sun, sky, haze and shadow light come from one model of the air and follow
// the time of day (daylight.ts, atmosphere.ts); this module hands them to the
// shaders. All of it runs through WORLD_UNIFORMS, so neither a map switch nor
// the passing day recompiles a program.
//
// Colors are linear and may exceed 1 (HDR); tone mapping is AgX with a little
// contrast and saturation, neutral white (docs/world-look.md).

export const LOOK = {
    exposure: 1.4,
    // Tone curve on AgX (installGrade): contrast as a power, saturation, and
    // the highlights (from..to of the curve's 0..1) lifted by a share of what
    // is left up to white: AgX squeezes them so much that sand, concrete and
    // dry grass come out equally bright, and clouds grey
    contrast: 1.2,
    highlights: { lift: 0.6, from: 0.45, to: 0.95 },
    saturation: 1.14,
    // Haze takes the blue of the distance first and the red last, as clear air does
    hazeSpectrum: [0.72, 1, 1.45] as const
};

/** Computes the unit vector from the scene towards the sun for compass azimuth & elevation (degrees). */
export function sunDirectionFor(compassAzimuthDeg: number, elevationDeg: number, target = new THREE.Vector3()): THREE.Vector3 {
    const elevation = THREE.MathUtils.degToRad(elevationDeg);
    const azimuth = THREE.MathUtils.degToRad(lookAzimuth(compassAzimuthDeg));
    return target.set(
        Math.sin(azimuth) * Math.cos(elevation),
        Math.sin(elevation),
        Math.cos(azimuth) * Math.cos(elevation)
    ).normalize();
}

const DEFAULT_SPEC = MAP_REGISTRY['bulli-bay'].atmosphere;
const DEFAULT_SUN = sunAt(DEFAULT_SPEC.sunPath, DEFAULT_SPEC.hour);

/** Unit vector from the scene towards the sun at Bulli Bay's fixed hour. */
export const SUN_DIRECTION = sunDirectionFor(DEFAULT_SUN.azimuth, DEFAULT_SUN.elevation);

const glslFloat = (value: number) => (Number.isInteger(value) ? value.toFixed(1) : String(value));

// Intensity of the sun the world's emissive leaf light was tuned for
const LEAF_LIGHT = 3.9;

/**
 * Uniforms shared by the world materials, height fog and the sky (one object
 * each, so updating the light reaches every compiled program with zero
 * shader recompilation).
 */
export const WORLD_UNIFORMS = {
    // Direction to and color of the key light: the sun, at night the moon.
    // The color is relative to a day's sun, so it dims with the light.
    uSunDir: { value: SUN_DIRECTION.clone() },
    uSunColor: { value: new THREE.Color(1, 0.88, 0.72) },
    uFogColor: { value: new THREE.Color(0.5, 0.62, 0.75) },
    // Haze color looking into the sun (HDR)
    uFogSunColor: { value: new THREE.Color(0.9, 0.95, 1) },
    // Direction to that glow on the horizon, and how narrow it is (daylight.ts LightStage.fogSpread)
    uGlowDir: { value: SUN_DIRECTION.clone() },
    uFogSpread: { value: 9 },
    uFogDensity: { value: 1 / DEFAULT_SPEC.hazeLength },
    uFogHeightFalloff: { value: DEFAULT_SPEC.hazeFalloff },
    uFogStart: { value: DEFAULT_SPEC.hazeStart },
    uFogMax: { value: DEFAULT_SPEC.hazeMax },
    // Tileable macro noise (generated/world_noise), assigned once it loaded
    uNoise: { value: null as THREE.Texture | null },
    uTime: { value: 0 },
    // Lamps, lit windows and headlights: 0 by day, 1 after dusk
    uLamps: { value: 0 },
    // 0 while the sun or its afterglow light the world, 1 once only the moon does
    uNight: { value: 0 },
    // Weight of the sky's light on the ground against how bright the sky looks
    uShade: { value: 1 },
    // Least part of the sky's light that ground and walls take (daylight.ts skyShare)
    uSkyShare: { value: 0 },
    // Light of the whole sky on level ground (irradiance)
    uSkyLight: { value: new THREE.Color(0.3, 0.45, 0.8) }
};

export interface LightContext {
    scene: THREE.Scene;
    sun?: THREE.DirectionalLight;
    hemi?: THREE.HemisphereLight;
    renderer?: THREE.WebGLRenderer;
}

/** The haze of a map: how thick, where it starts, how it thins with height. */
export function applyHaze(spec: MapAtmosphereSpec): void {
    WORLD_UNIFORMS.uFogDensity.value = 1 / spec.hazeLength;
    WORLD_UNIFORMS.uFogHeightFalloff.value = spec.hazeFalloff;
    WORLD_UNIFORMS.uFogStart.value = spec.hazeStart;
    WORLD_UNIFORMS.uFogMax.value = spec.hazeMax;
}

const lerpColor = (target: THREE.Color, a: Rgb, b: Rgb, t: number, scale = 1) => target.setRGB(
    (a[0] + (b[0] - a[0]) * t) * scale, (a[1] + (b[1] - a[1]) * t) * scale, (a[2] + (b[2] - a[2]) * t) * scale
);

/** Splits an HDR color into a light's color (largest channel 1) and intensity. */
export function setLight(light: { color: THREE.Color; intensity: number }, rgb: Rgb): void {
    const peak = Math.max(rgb[0], rgb[1], rgb[2]);
    light.intensity = peak;
    if (peak > 0) light.color.setRGB(rgb[0] / peak, rgb[1] / peak, rgb[2] / peak);
}

/** The glow in the haze stands on the horizon below the sun, also once that has set; it is gone by the time the moon takes over. */
export function placeGlow(key: KeyLight, target: THREE.Vector3): void {
    sunDirectionFor(key.sunAzimuth, 0, target);
}

/**
 * Puts the light of a moment into the uniforms, the lights and the scene:
 * the key light as it is now, sky and haze between two stages of the day.
 */
export function applyLight(key: KeyLight, a: LightStage, b: LightStage, t: number, ctx?: LightContext): void {
    sunDirectionFor(key.azimuth, key.elevation, WORLD_UNIFORMS.uSunDir.value);
    WORLD_UNIFORMS.uSunColor.value.setRGB(...key.light).multiplyScalar(1 / LEAF_LIGHT);
    placeGlow(key, WORLD_UNIFORMS.uGlowDir.value);
    WORLD_UNIFORMS.uFogSpread.value = a.fogSpread + (b.fogSpread - a.fogSpread) * t;
    lerpColor(WORLD_UNIFORMS.uFogColor.value, a.fog, b.fog, t);
    lerpColor(WORLD_UNIFORMS.uFogSunColor.value, a.fogSun, b.fogSun, t);
    lerpColor(WORLD_UNIFORMS.uSkyLight.value, a.ambient, b.ambient, t);
    WORLD_UNIFORMS.uShade.value = a.shade + (b.shade - a.shade) * t;
    WORLD_UNIFORMS.uSkyShare.value = a.skyShare + (b.skyShare - a.skyShare) * t;
    WORLD_UNIFORMS.uLamps.value = key.lamps;
    WORLD_UNIFORMS.uNight.value = key.night;

    if (!ctx) return;
    const fogColor = WORLD_UNIFORMS.uFogColor.value;
    if (ctx.scene.background instanceof THREE.Color) ctx.scene.background.copy(fogColor);
    else ctx.scene.background = fogColor.clone();
    // Materials without the world's uniforms fall back to the scene's fog
    if (!(ctx.scene.fog instanceof THREE.Fog)) ctx.scene.fog = createSceneFog();
    const fog = ctx.scene.fog as THREE.Fog;
    fog.color.copy(fogColor);
    fog.near = WORLD_UNIFORMS.uFogStart.value;
    fog.far = fog.near + 1 / WORLD_UNIFORMS.uFogDensity.value;

    if (ctx.sun) setLight(ctx.sun, key.light);
    if (ctx.hemi) {
        // Irradiance to the light three's hemisphere light means by intensity 1
        const sky: Rgb = [0, 0, 0], ground: Rgb = [0, 0, 0];
        // Brought back to white as in the environment map (skyShader.ts)
        const whitened = ({ ambient, neutral, white }: LightStage, i: number) =>
            ambient[i] + ((0.2126 * ambient[0] + 0.7152 * ambient[1] + 0.0722 * ambient[2]) * white[i] - ambient[i]) * neutral;
        for (let i = 0; i < 3; i++) {
            sky[i] = whitened(a, i) * a.shade * (1 - t) + whitened(b, i) * b.shade * t;
            ground[i] = (a.ground[i] + (b.ground[i] - a.ground[i]) * t) * Math.PI;
        }
        const peak = Math.max(...sky, 1e-6);
        ctx.hemi.intensity = peak;
        ctx.hemi.color.setRGB(sky[0] / peak, sky[1] / peak, sky[2] / peak);
        ctx.hemi.groundColor.setRGB(ground[0] / peak, ground[1] / peak, ground[2] / peak);
    }
    if (ctx.renderer) ctx.renderer.toneMappingExposure = LOOK.exposure;
}

// --- Tone mapping grade ---------------------------------------------------------

const GRADE_MARKER = '// bulli: tone curve';

/**
 * AgX with a little contrast and saturation: AgX rolls highlights off without
 * turning them yellow or cyan and keeps the hues of paint and sky apart, but
 * comes out flat by design. Patched once before any material compiles; the
 * output pass (post/) compiles the same chunk, so both paths look alike.
 */
export function installGrade(): boolean {
    const chunks = THREE.ShaderChunk as unknown as Record<string, string>;
    if (chunks.tonemapping_pars_fragment.includes(GRADE_MARKER)) return true;
    const look = '\tcolor = AgXOutsetMatrix * color;';
    if (!chunks.tonemapping_pars_fragment.includes(look)) {
        console.warn('look: AgX chunk changed, tone curve not patched');
        return false;
    }
    chunks.tonemapping_pars_fragment = chunks.tonemapping_pars_fragment.replace(look, /* glsl */`${GRADE_MARKER}
	color = pow( max( color, vec3( 0.0 ) ), vec3( ${glslFloat(LOOK.contrast)} ) );
	color += ${glslFloat(LOOK.highlights.lift)} * smoothstep( vec3( ${glslFloat(LOOK.highlights.from)} ), vec3( ${glslFloat(LOOK.highlights.to)} ), color ) * ( 1.0 - color );
	color = mix( vec3( dot( color, vec3( 0.2126, 0.7152, 0.0722 ) ) ), color, ${glslFloat(LOOK.saturation)} );
${look}`);
    return true;
}

// --- Height fog -------------------------------------------------------------------

const FOG_MARKER = '// bulli: height fog';

/**
 * Replaces three's distance fog with uniform-driven height fog for every
 * material with fog enabled: denser near the ground, thinning with height,
 * brighter towards the sun, mixed in linear HDR right before tone mapping.
 * World materials bind WORLD_UNIFORMS (uFogDensity, uFogHeightFalloff,
 * uFogStart, uFogMax, uFogColor, uFogSunColor, uGlowDir, uFogSpread); unpatched materials
 * (uFogMax == 0) fall back cleanly to scene.fog's fogColor/fogNear/fogFar.
 */
export function installHeightFog(): void {
    const chunks = THREE.ShaderChunk as unknown as Record<string, string>;
    if (chunks.fog_pars_fragment.includes(FOG_MARKER)) return;

    chunks.fog_pars_vertex = /* glsl */`
#ifdef USE_FOG
	varying float vFogDepth;
	varying vec3 vFogWorldPosition;
#endif`;
    chunks.fog_vertex = /* glsl */`
#ifdef USE_FOG
	vFogDepth = - mvPosition.z;
	// World position from the view space one (view matrix is rigid)
	vFogWorldPosition = ( mvPosition.xyz - viewMatrix[ 3 ].xyz ) * mat3( viewMatrix );
#endif`;
    chunks.fog_pars_fragment = /* glsl */`${FOG_MARKER}
#ifdef USE_FOG
	uniform vec3 fogColor;
	#ifndef BULLI_HAS_SUN_DIR
		uniform vec3 uSunDir;
	#endif
	uniform vec3 uFogColor;
	uniform vec3 uFogSunColor;
	uniform vec3 uGlowDir;
	uniform float uFogSpread;
	uniform float uFogDensity;
	uniform float uFogHeightFalloff;
	uniform float uFogStart;
	uniform float uFogMax;
	varying float vFogDepth;
	varying vec3 vFogWorldPosition;
	#ifdef FOG_EXP2
		uniform float fogDensity;
	#else
		uniform float fogNear;
		uniform float fogFar;
	#endif
	vec3 bulliFogColor( vec3 viewDirection ) {
		if ( uFogMax <= 0.0 ) return fogColor;
		// Shaders that bind the haze uniforms one by one may lack the last two
		bool bound = uFogSpread > 0.0;
		float s = max( dot( viewDirection, bound ? uGlowDir : uSunDir ), 1e-4 );
		float spread = bound ? uFogSpread : 9.0;
		return mix( uFogColor, uFogSunColor, pow( s, spread ) * 0.7 + pow( s, spread * 10.0 ) * 0.3 );
	}
	float bulliFogAmount( vec3 worldPosition ) {
		float d = length( worldPosition - cameraPosition );
		if ( uFogMax <= 0.0 ) {
			#ifdef FOG_EXP2
				return 1.0 - exp( -fogDensity * fogDensity * d * d );
			#else
				return smoothstep( fogNear, fogFar, d ) * 0.85;
			#endif
		}
		float h = 0.5 * ( max( worldPosition.y, 0.0 ) + max( cameraPosition.y, 0.0 ) );
		float dens = uFogDensity * exp( -uFogHeightFalloff * h );
		return min( 1.0 - exp( -dens * max( d - uFogStart, 0.0 ) ), uFogMax );
	}
#endif`;
    // Applied in tonemapping_fragment instead (linear HDR)
    chunks.fog_fragment = '';
    chunks.tonemapping_fragment = /* glsl */`
#ifdef USE_FOG
	{
		// Aerial perspective: haze scatters the blue first, so the distance
		// turns blue before it turns pale
		float haze = bulliFogAmount( vFogWorldPosition );
		vec3 hazeRgb = 1.0 - pow( vec3( 1.0 - haze ), vec3( ${LOOK.hazeSpectrum.map(v => v.toFixed(2)).join(', ')} ) );
		gl_FragColor.rgb = mix( gl_FragColor.rgb, bulliFogColor( normalize( vFogWorldPosition - cameraPosition ) ), hazeRgb );
	}
#endif
` + chunks.tonemapping_fragment;
}

/** Scene fog object that switches the height fog on (see installHeightFog). */
export function createSceneFog(): THREE.Fog {
    // Near/far also drive distance fades of custom shaders (shield rim, unpatched meshes)
    return new THREE.Fog(WORLD_UNIFORMS.uFogColor.value.clone(), 250, 1400);
}
