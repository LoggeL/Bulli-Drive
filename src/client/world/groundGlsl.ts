import * as THREE from 'three';
import type { GridSpec } from '../../shared/map/heightfield.js';
import type { MapAtmosphereSpec } from '../../shared/map/registry.js';
import type { GroundLayers } from './groundLayers.js';
import { MASK_NEAR, MASK_RANGE } from './groundMask.js';

// The shared knowledge of the ground in GLSL: the layers of groundLayers.ts,
// how green the grass is, its colour, where bushes grow. The terrain, the
// grass standing on it, the bushes and the frayed edges of the roads all ask
// the same functions, so a tuft has the colour of the ground it fades into.
//
// GROUND_FETCH is texture2D in a fragment shader and an explicit level 0 in
// a vertex shader. All colours are linear albedo.

/** How the vegetation of a biome looks: base greenness, how much of it hollows and noise change, bushes, tint of the green. */
export interface GroundClimate {
    green: number;
    contrast: number;
    bushes: number;
    grass: number;
    // Bare earth; the loose gravel of verges, tracks and quarries: broken
    // stone under its own dust, lighter than the earth
    soil: readonly [number, number, number];
    gravel: readonly [number, number, number];
}

export const GROUND_CLIMATE: Record<MapAtmosphereSpec['biome'], GroundClimate> = {
    // Late spring on the coast: gold on the ridges, green in the hollows
    coastal: { green: 0.36, contrast: 1, bushes: 0.74, grass: 1, soil: [0.212, 0.156, 0.104], gravel: [0.36, 0.326, 0.275] },
    alpine: { green: 0.86, contrast: 0.45, bushes: 0.35, grass: 0.9, soil: [0.15, 0.115, 0.08], gravel: [0.21, 0.205, 0.2] },
    quarry: { green: 0.05, contrast: 0.5, bushes: 0.24, grass: 0.2, soil: [0.33, 0.232, 0.15], gravel: [0.36, 0.268, 0.18] },
    forge: { green: 0.5, contrast: 0.85, bushes: 0.5, grass: 1, soil: [0.17, 0.115, 0.08], gravel: [0.17, 0.155, 0.145] }
};

export interface GroundUniforms {
    [name: string]: THREE.IUniform;
    tGround: { value: THREE.DataArrayTexture };
    uGroundFrame: { value: THREE.Vector4 };
    uClimate: { value: THREE.Vector4 };
    uSnowLine: { value: THREE.Vector2 };
    uUseElevSnow: { value: number };
    uHasSea: { value: number };
    uSoil: { value: THREE.Vector3 };
    uGravel: { value: THREE.Vector3 };
}

/** The layers as an array texture (one sampler for all of them). */
export function groundTexture(layers: GroundLayers, mipmaps: boolean): THREE.DataArrayTexture {
    const texture = new THREE.DataArrayTexture(layers.data, layers.width, layers.height, layers.data.length / (layers.width * layers.height * 4));
    texture.name = 'ground-layers';
    texture.format = THREE.RGBAFormat;
    texture.type = THREE.UnsignedByteType;
    texture.colorSpace = THREE.NoColorSpace;
    texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
    texture.magFilter = THREE.LinearFilter;
    // Far rings sample a smooth average (no flicker); software WebGL would
    // build the mip chain on the CPU at every page load
    texture.minFilter = mipmaps ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
    texture.generateMipmaps = mipmaps;
    texture.needsUpdate = true;
    return texture;
}

export function groundUniforms(texture: THREE.DataArrayTexture, spec: GridSpec, atmosphere?: MapAtmosphereSpec): GroundUniforms {
    const biome = atmosphere?.biome ?? 'coastal';
    const climate = GROUND_CLIMATE[biome];
    const snowLine = biome === 'alpine' ? new THREE.Vector2(26, 44) : biome === 'forge' ? new THREE.Vector2(65, 83) : new THREE.Vector2(9999, 10000);
    return {
        tGround: { value: texture },
        uGroundFrame: { value: new THREE.Vector4(spec.originX, spec.originZ, 1 / spec.cellSize, spec.cols) },
        uClimate: { value: new THREE.Vector4(climate.green, climate.contrast, climate.bushes, climate.grass) },
        uSnowLine: { value: snowLine },
        uUseElevSnow: { value: biome === 'alpine' || biome === 'forge' ? 1 : 0 },
        uHasSea: { value: (atmosphere?.hasSea ?? true) ? 1 : 0 },
        uSoil: { value: new THREE.Vector3(...climate.soil) },
        uGravel: { value: new THREE.Vector3(...climate.gravel) }
    };
}

export const GROUND_DECL = /* glsl */`
uniform highp sampler2DArray tGround;
uniform vec4 uGroundFrame;
uniform vec4 uClimate;
uniform vec2 uSnowLine;
uniform float uUseElevSnow;
uniform float uHasSea;
uniform vec3 uSoil;
uniform vec3 uGravel;
// A tiling map as detail around 1: its lightness, a little of its colour
vec3 groundDetail( vec3 texel, vec3 mean ) {
	const vec3 weight = vec3( 0.3, 0.59, 0.11 );
	return mix( vec3( dot( texel, weight ) / dot( mean, weight ) ), texel / mean, 0.3 );
}
// How far verge and roadway reach into each other here (m): the same on
// both sides of the edge, so gravel lies across it
float groundFray( vec2 p ) {
	return ( GROUND_FETCH( uNoise, p / 7.5 ).g - 0.485 ) * 1.5 + ( GROUND_FETCH( uNoise, p / 29.0 ).r - 0.44 ) * 1.3;
}
vec2 groundUv( vec2 p ) {
	return ( ( p - uGroundFrame.xy ) * uGroundFrame.z + 0.5 ) / uGroundFrame.w;
}
// Metres to the edge of a road or lot (negative on it)
float groundDistance( float texel ) {
	return texel * ${MASK_RANGE.toFixed(1)} - ${MASK_NEAR.toFixed(1)};
}
// Snow on the ground at height y: a wavering line, lower on the shaded
// north side (north = -z)
float groundSnow( vec2 p, float y, float normalZ ) {
	float snowNoise = ( GROUND_FETCH( uNoise, p / 170.0 ).r - 0.5 ) * 12.0 + ( GROUND_FETCH( uNoise, p / 43.0 ).g - 0.5 ) * 4.5;
	return smoothstep( uSnowLine.x, uSnowLine.y, y + snowNoise - normalZ * 5.0 );
}
// 0 straw .. 1 lush. wet: moisture 0..1, lawn: watered gardens, north: 1 on
// slopes that face away from the sun at noon
float groundGreen( vec2 p, float wet, float lawn, float north ) {
	float slow = GROUND_FETCH( uNoise, p / 330.0 ).r - 0.44;
	float mid = GROUND_FETCH( uNoise, p / 77.0 + 0.31 ).g - 0.485;
	float g = uClimate.x + uClimate.y * ( ( wet - 0.46 ) * 1.5 + slow * 0.75 + mid * 0.5 + north * 0.16 );
	return clamp( max( g, lawn * ( 0.82 + mid * 0.5 ) ), 0.0, 1.0 );
}
// Mean colour of grass, blades and thatch together
vec3 grassTone( float green, float v ) {
	vec3 straw = mix( vec3( 0.32, 0.258, 0.142 ), vec3( 0.44, 0.372, 0.225 ), v );
	vec3 fading = mix( vec3( 0.2, 0.19, 0.075 ), vec3( 0.265, 0.245, 0.105 ), v );
	vec3 fresh = mix( vec3( 0.078, 0.112, 0.032 ), vec3( 0.13, 0.168, 0.052 ), v );
	return green < 0.5 ? mix( straw, fading, green * 2.0 ) : mix( fading, fresh, green * 2.0 - 1.0 );
}
// Where the surface layers are read for a point: noise moves it a little,
// against the staircases of the 2 m grid
vec2 groundJitter( vec4 n29, vec4 n7 ) {
	return ( n29.rg - 0.45 ) * 2.6 + ( n7.bg - 0.49 ) * 0.7;
}
// Share of bare earth: where it is steep, dry or thin
float groundBare( vec2 p, vec4 n29, vec4 n7, float grade, float green ) {
	float slow = GROUND_FETCH( uNoise, p / 140.0 + 0.3 ).g;
	float thin = slow * 0.5 + n29.r * 0.42 + n7.b * 0.2;
	// Where a biome grows little, earth is the rule and grass comes in patches
	return max( smoothstep( 0.52, 0.86, thin + grade * 0.34 - green * 0.22 ), smoothstep( 0.4, 0.58, thin ) * ( 1.0 - uClimate.w ) * 1.1 ) * 0.88;
}
// Paved ground beside the roads (a flood channel's banks), 0..1: its rim
// is worn, earth from above lies over it
float groundBank( float texel, vec4 n29, vec4 n7 ) {
	return smoothstep( 0.4, 0.5, texel + ( n7.g - 0.485 ) * 0.34 + ( n29.r - 0.44 ) * 0.3 );
}
// Dry concrete: slow noise a, b, fine grain around 1
vec3 groundConcrete( float a, float b, vec3 grain ) {
	return vec3( 0.398, 0.388, 0.365 ) * mix( vec3( 1.0 ), grain, 0.4 ) * mix( 0.82, 1.14, a ) * mix( 0.9, 1.08, b );
}
// Open gravel (a quarry floor), not the narrow strip along a track
float groundPit( float gravelTexel ) {
	return smoothstep( 0.6, 0.95, gravelTexel );
}
// Share of the ground under chaparral, 0..1: thick on north slopes and in
// gullies, open on ridges and pasture
float groundBushes( vec2 p, float wild, float wet, float north ) {
	float slow = GROUND_FETCH( uNoise, p / 270.0 + 0.17 ).b - 0.49;
	float mid = GROUND_FETCH( uNoise, p / 61.0 + 0.53 ).r - 0.44;
	return clamp( wild * uClimate.z * ( 0.5 + slow * 1.9 + mid * 0.9 + north * 0.35 + ( wet - 0.46 ) * 1.1 ), 0.0, 1.0 );
}`;

export const FETCH_FRAGMENT = '#define GROUND_FETCH( t, uv ) texture2D( t, uv )\n';
export const FETCH_VERTEX = '#define GROUND_FETCH( t, uv ) textureLod( t, uv, 0.0 )\n';
