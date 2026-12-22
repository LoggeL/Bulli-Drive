import * as THREE from 'three';
import { heightAt, type Heightfield } from '../../shared/map/heightfield.js';
import type { MapAtmosphereSpec } from '../../shared/map/registry.js';
import { SURFACE } from '../../shared/map/types.js';
import type { RenderTier } from '../effects/renderQuality.js';
import type { MapData } from '../../shared/map/mapData.js';
import { biomeTexture } from './biomeTextures.js';
import { FETCH_FRAGMENT, GROUND_DECL, groundTexture, groundUniforms } from './groundGlsl.js';
import { buildGroundLayers, type GroundLayers } from './groundLayers.js';
import { patchWorldMaterial } from './materials.js';
import {
    cellSectors, createLevelArrays, fillLevelIndex, fillLevelVertices, horizonHeight, levelCentre, levelSpacing, levelSquare,
    sectorRange, SECTORS, sortIndexBySector, viewWedge, type HeightFn, type LevelArrays, type TerrainGridConfig, type Wedge
} from './terrainGrid.js';
import { worldTexture } from './textures.js';

// The ground of the curated map (docs/phase-3-design.md E7, 8.1 and 9): the
// clipmap rings of terrainGrid.ts as one mesh per level, re-filled on the
// CPU when the camera has moved a few spacings, and the terrain material:
// straw to green grass by moisture and slope, bare earth, rock where it is
// steep, the verges of the roads, sand and lawns, from the layers of
// groundLayers.ts; bushes and gullies far away, darker under the water.

// Rings per detail level (world/quality.ts names them): level 0 spacing,
// cells from the centre to the border, levels. The outermost level reaches
// 3 to 4 km, past the camera's far plane.
export const TERRAIN_GRID: Record<'high' | 'mid' | 'low' | 'software', TerrainGridConfig> = {
    high: { base: 0.5, half: 52, levels: 8 },
    mid: { base: 0.5, half: 44, levels: 8 },
    low: { base: 0.5, half: 28, levels: 9 },
    software: { base: 1, half: 24, levels: 8 }
};

// Metres per repeat of the grass texture (the uv attribute)
const UV_PERIOD = 6;

// Linear RGB of the flat colours of the software tier (sRGB hex)
const lin = (hex: number) => new THREE.Color(hex).toArray().map(v => v.toFixed(4)).join(', ');

// Mean linear albedo of the tiling maps: a map divided by its mean is pure
// detail, the colour comes from the ground functions (groundGlsl.ts)
const TERRAIN_DECL = (biome: string, lean: boolean, banks: boolean) => /* glsl */`
${FETCH_FRAGMENT}${GROUND_DECL}
#define GROUND_${biome.toUpperCase()}
${lean ? '#define GROUND_LEAN' : ''}
${banks ? '#define GROUND_BANKS' : ''}
#define GROUND_ROCK_GREY ${biome === 'quarry' ? '0.62' : '0.45'}
varying vec3 vWNormal;
uniform sampler2D tThatch;
uniform sampler2D tSand;
uniform sampler2D tGrass;
uniform sampler2D tGravel;
uniform sampler2D tRock;
uniform sampler2D tCover;
uniform sampler2D tRelief;
#ifndef GROUND_LEAN
uniform sampler2D tThatchNormal;
#endif
#if defined( GROUND_ALPINE ) || defined( GROUND_FORGE )
uniform sampler2D tSnow;
uniform sampler2D tIce;
#endif
uniform vec3 uRockTint;
uniform vec2 uCanopyShade;
uniform vec2 uBushRange;
float terrainWet = 0.0;
float terrainIce = 0.0;
float terrainRough = 0.94;
// Tilt of the normal, world space (x, z)
vec2 terrainTilt = vec2( 0.0 );
vec2 groundTurn( vec2 p ) {
	return vec2( 0.819 * p.x - 0.574 * p.y, 0.574 * p.x + 0.819 * p.y );
}`;

// The full shading (desktop and phones): what grows and lies on the ground
// from its layers, slope, height and moisture; bushes and gullies far away
// from two textures seen from above, where no geometry stands for them
const TERRAIN_COLOR = /* glsl */`
	{
		vec3 nw = normalize( vWNormal );
		float slope = 1.0 - abs( nw.y );
		float grade = length( nw.xz ) / max( 0.15, abs( nw.y ) );
		vec2 p = vWPos.xz;
		float viewD = length( vWPos - cameraPosition );
		float close = 1.0 - smoothstep( 14.0, 60.0, viewD );
		// Organic noise perturbation breaks up 2 m splat grid staircases
		vec4 n29 = texture2D( uNoise, p / 29.0 );
		vec4 n7 = texture2D( uNoise, p / 7.5 );
		vec4 n140 = texture2D( uNoise, p / 140.0 + 0.3 );
		vec2 splatJitter = groundJitter( n29, n7 );
		vec2 suv = groundUv( p + splatJitter );
		vec4 sa = texture( tGround, vec3( suv, 0.0 ) );
		vec4 sb = texture( tGround, vec3( suv, 1.0 ) );
		vec2 guv = groundUv( p );
		vec4 mask = texture( tGround, vec3( guv, 2.0 ) );
		vec4 land = texture( tGround, vec3( guv, 3.0 ) );
		float north = clamp( -nw.z * 2.6, -1.0, 1.0 );

		// Slopes cut by water, at two sizes: the light finds the gullies,
		// the green follows them
		vec4 relief = texture2D( tRelief, p / 780.0 );
		vec2 cut = ( relief.rg - 0.5 ) * 1.7;
		float runs = relief.b;
		#ifndef GROUND_LEAN
		vec4 relief2 = texture2D( tRelief, groundTurn( p ) / 233.0 + 0.41 );
		cut += ( vec2( 0.819 * relief2.r + 0.574 * relief2.g, -0.574 * relief2.r + 0.819 * relief2.g ) - vec2( 0.6965, 0.1225 ) ) * 0.9;
		runs = max( runs, relief2.b * 0.6 );
		#endif
		float road = smoothstep( 1.0, 7.0, min( groundDistance( mask.r ), groundDistance( mask.g ) ) );
		float hill = smoothstep( 0.05, 0.3, grade ) * road * ( 1.0 - sb.g );
		terrainTilt = cut * hill * mix( 0.42, 0.95, smoothstep( 60.0, 500.0, viewD ) );
		float wet = clamp( mask.a + runs * hill * 0.3, 0.0, 1.0 );

		// Grass: straw to lush, over thatch
		float green = groundGreen( p, wet, sb.g, north );
		float shade = n29.b * 0.5 + n7.g * 0.5;
		vec3 grass = grassTone( green, clamp( ( shade - 0.5 ) * 1.5 + 0.5, 0.0, 1.0 ) );
		vec3 dry = texture2D( tThatch, p / 4.6 ).rgb;
		vec3 dryFar = texture2D( tThatch, groundTurn( p ) / 15.0 ).rgb;
		dry = groundDetail( mix( dryFar, dry, 0.25 + 0.75 * close ), vec3( 0.422, 0.3, 0.2 ) );
		vec3 lush = groundDetail( texture2D( tGrass, p / 3.7 ).rgb, vec3( 0.316, 0.233, 0.103 ) );
		grass *= mix( dry, lush, smoothstep( 0.35, 0.8, green ) );

		// Bare earth where it is steep, trodden or thin
		vec3 sandTex = groundDetail( texture2D( tSand, p / 3.1 ).rgb, vec3( 0.276, 0.24, 0.19 ) );
		vec3 soil = uSoil * sandTex * mix( 0.78, 1.18, n7.r ) * mix( 1.0, 0.72, wet * wet );
		float bare = groundBare( p, n29, n7, grade, green );
		diffuseColor.rgb = mix( grass, soil, bare * ( 1.0 - sb.g * 0.8 ) );

		// Under a crown: litter, thin grass
		float crown = land.r;
		vec3 litter = soil * vec3( 0.72, 0.66, 0.6 );
		diffuseColor.rgb = mix( diffuseColor.rgb, litter, crown * 0.6 * smoothstep( 0.2, 0.6, n7.g + crown * 0.3 ) * close );

		// Trodden earth and gravel of the surface layer
		vec3 gravel = uGravel * groundDetail( texture2D( tGravel, p / 1.9 ).rgb, vec3( 0.407, 0.285, 0.179 ) );
		diffuseColor.rgb = mix( diffuseColor.rgb, soil * 1.25, smoothstep( 0.15, 0.75, sa.b + ( n7.r - 0.44 ) * 0.4 * step( 0.02, sa.b ) ) * min( 1.0, sa.b * 3.0 ) );
		// A pit's floor: driven to dust in wide sweeps, coarser between them
		float pit = groundPit( sa.a );
		vec3 broken = gravel * mix( 0.85, 1.12, n29.g );
		broken = mix( broken, uGravel * mix( 1.02, 1.22, n7.r ) * mix( vec3( 1.0 ), sandTex, 0.5 ), pit * 0.75 * smoothstep( 0.42, 0.62, n29.r * 0.5 + n140.g * 0.5 ) );
		diffuseColor.rgb = mix( diffuseColor.rgb, broken, smoothstep( 0.2, 0.7, sa.a + ( n7.b - 0.49 ) * 0.4 * step( 0.02, sa.a ) ) * min( 1.0, sa.a * 3.0 ) );

		// The verge: gravel off the road's edge, then earth, then grass that
		// comes in and out; along a kerb only a line of dust
		float town = smoothstep( 0.35, 0.65, land.g );
		float fray = groundFray( p );
		float edge = groundDistance( mask.r ) + fray * ( 1.0 - town );
		float dust = 1.0 - smoothstep( mix( 1.0, 0.15, town ), mix( 3.0, 0.5, town ), edge );
		float stones = ( 1.0 - smoothstep( 0.25, 1.35, edge ) ) * ( 1.0 - town );
		float trackEdge = groundDistance( mask.g ) + fray * 0.8;
		dust = max( dust, 0.85 * ( 1.0 - smoothstep( 0.2, 1.7, trackEdge ) ) );
		#ifdef GROUND_BANKS
		float bank = groundBank( land.a, n29, n7 );
		#else
		const float bank = 0.0;
		#endif
		float natural = ( 1.0 - clamp( sa.r + sb.a, 0.0, 1.0 ) ) * ( 1.0 - bank );
		// On a gravel road's own bed the dust is that of the gravel
		diffuseColor.rgb = mix( diffuseColor.rgb, mix( soil * 1.12, broken, smoothstep( 0.25, 0.6, sa.a ) ), dust * 0.8 * natural );
		diffuseColor.rgb = mix( diffuseColor.rgb, gravel, stones * 0.85 * natural );

		// Dry and wet sand, the sea floor (ignored on ice and dry maps)
		vec3 sand = vec3( 0.53, 0.445, 0.33 ) * sandTex * mix( 0.9, 1.06, n29.b );
		diffuseColor.rgb = mix( diffuseColor.rgb, sand, smoothstep( 0.12, 0.88, sa.r + ( n7.g - 0.485 ) * 0.5 * step( 0.02, sa.r ) * step( sa.r, 0.98 ) ) );
		float iceMask = min( sb.a, sa.g );
		float wetFlag = sa.g * ( 1.0 - iceMask );
		terrainWet = wetFlag * smoothstep( 1.25, -0.1, vWPos.y + ( n29.r - 0.44 ) * 0.9 );
		terrainWet = clamp( terrainWet * uHasSea, 0.0, 1.0 );
		diffuseColor.rgb *= mix( vec3( 1.0 ), vec3( 0.46, 0.46, 0.47 ), terrainWet );
		float under = smoothstep( 0.0, -7.0, vWPos.y ) * uHasSea;
		diffuseColor.rgb = mix( diffuseColor.rgb, diffuseColor.rgb * vec3( 0.42, 0.56, 0.55 ), under );

		// Rock where it is steep and where the surface layer has it: side
		// projections in two sizes, beds that dip and wander over the face
		float rockEdge = grade + ( n29.g - 0.485 ) * 0.7 + ( n7.r - 0.44 ) * 0.3;
		#ifdef GROUND_QUARRY
		float rockMask = smoothstep( 0.42, 0.8, rockEdge );
		#else
		float rockMask = smoothstep( 0.8, 1.15, rockEdge );
		rockMask = max( rockMask, smoothstep( 0.35, 0.75, sb.r + ( n7.g - 0.485 ) * 0.8 ) * step( 0.02, sb.r ) * smoothstep( 0.15, 0.5, rockEdge ) );
		#endif
		rockMask *= 1.0 - sa.r * 0.7;
		float along = smoothstep( 0.35, 0.65, abs( nw.x ) / ( abs( nw.x ) + abs( nw.z ) + 1e-4 ) );
		vec2 face = vec2( mix( p.x, p.y, along ), vWPos.y );
		vec3 rockColor = mix( texture2D( tRock, vec2( p.x, vWPos.y ) / 13.0 ).rgb, texture2D( tRock, vec2( p.y, vWPos.y ) / 13.0 ).rgb, along );
		#ifndef GROUND_LEAN
		vec3 rockFine = mix( texture2D( tRock, vec2( p.x, vWPos.y ) / 4.1 ).rgb, texture2D( tRock, vec2( p.y, vWPos.y ) / 4.1 ).rgb, along );
		rockColor = mix( rockColor, rockFine, 0.45 );
		#endif
		rockColor = mix( rockColor, vec3( dot( rockColor, vec3( 0.3, 0.59, 0.11 ) ) ), GROUND_ROCK_GREY ) * uRockTint;
		float beds = texture2D( uNoise, vec2( vWPos.y / 38.0 + n140.r * 0.22, ( p.x - p.y ) / 1300.0 ) ).r;
		rockColor *= mix( 0.7, 1.24, smoothstep( 0.25, 0.7, beds ) ) * mix( 0.8, 1.15, n140.b ) * ( 1.0 - 0.3 * runs );
		vec4 crag = texture2D( tRelief, vec2( face.x, face.y * 0.7 ) / 61.0 );
		terrainTilt += ( crag.r - 0.5 ) * 1.5 * rockMask * mix( vec2( 1.0, 0.0 ), vec2( 0.0, 1.0 ), along );
		diffuseColor.rgb = mix( diffuseColor.rgb, rockColor, rockMask );
		terrainRough = mix( terrainRough, 0.88, rockMask );

		// Chaparral from above: round bushes with a lit and a shaded side,
		// woods of them far away; near the camera real bushes stand there
		// (groundCover.ts) and only their dark footing is left
		float open = natural * ( 1.0 - clamp( sa.a + sa.b, 0.0, 1.0 ) ) * smoothstep( 0.6, 4.0, edge ) * smoothstep( 0.3, 2.0, trackEdge ) * mask.b * ( 1.0 - rockMask * 0.75 );
		float want = groundBushes( p, land.b, wet, north ) * open;
		float level = mix( 0.95, 0.1, want );
		vec2 away = uSunDir.xz / max( 0.3, uSunDir.y );
		vec4 bush = texture2D( tCover, p / 48.0 );
		float bushMask = smoothstep( level, level + 0.2, bush.r );
		float bushShade = smoothstep( level, level + 0.25, texture2D( tCover, ( p + away * 0.75 ) / 48.0 ).r );
		vec4 wood = texture2D( tCover, groundTurn( p ) / 290.0 + 0.23 );
		float woodMask = smoothstep( level, level + 0.22, wood.r + ( bush.r - 0.2 ) * 0.35 );
		float small = 1.0 - smoothstep( 260.0, 900.0, viewD );
		float far = smoothstep( 90.0, 420.0, viewD );
		float bushes = max( bushMask * small, woodMask * far );
		// Where a bush is smaller than a pixel only their share is left
		bushes = mix( want * 0.5, bushes, 0.35 + 0.65 * max( small, 0.7 ) );
		float standIn = smoothstep( uBushRange.x, uBushRange.y, viewD );
		vec3 leaves = mix( vec3( 0.052, 0.066, 0.026 ), vec3( 0.092, 0.1, 0.043 ), n29.b * 0.6 + bush.r * 0.5 );
		float step1 = step( 0.001, want );
		diffuseColor.rgb *= 1.0 - 0.42 * bushShade * ( 1.0 - bushMask ) * small * mix( 0.35, 1.0, standIn ) * step1;
		diffuseColor.rgb = mix( diffuseColor.rgb, leaves, bushes * mix( 0.3, 0.94, standIn ) * step1 );
		vec2 domes = ( bush.gb - 0.5 ) * bushMask * small * 1.6 + ( vec2( 0.819 * wood.g + 0.574 * wood.b, -0.574 * wood.g + 0.819 * wood.b ) - vec2( 0.6965, 0.1225 ) ) * woodMask * far * 1.5;
		terrainTilt += domes * standIn * step1;

		// Paved banks: concrete slabs, rain streaks down the slope, silt at
		// the foot
		#ifdef GROUND_BANKS
		if ( bank > 0.0 ) {
			// Along the bank: square to the way off the road (beyond the
			// mask's reach to the fall), to the nearest eighth of a turn
			vec2 off = vec2( textureLod( tGround, vec3( groundUv( p + vec2( 3.0, 0.0 ) ), 2.0 ), 0.0 ).r - textureLod( tGround, vec3( groundUv( p - vec2( 3.0, 0.0 ) ), 2.0 ), 0.0 ).r,
				textureLod( tGround, vec3( groundUv( p + vec2( 0.0, 3.0 ) ), 2.0 ), 0.0 ).r - textureLod( tGround, vec3( groundUv( p - vec2( 0.0, 3.0 ) ), 2.0 ), 0.0 ).r );
			off = length( off ) > 0.06 ? off : nw.xz;
			float turn = floor( atan( off.y, off.x ) * 1.27324 + 0.5 ) * 0.785398;
			float along = dot( p, vec2( -sin( turn ), cos( turn ) ) );
			float sloped = smoothstep( 0.08, 0.2, grade );
			float foot = groundDistance( mask.r );
			vec3 slab = groundConcrete( texture2D( uNoise, vec2( along, vWPos.y * 2.0 ) / 11.0 ).r, n29.g, sandTex );
			slab *= mix( 0.92, 1.06, fract( sin( floor( along / 6.0 ) * 12.9898 ) * 43758.5 ) );
			vec4 rain = texture2D( uNoise, vec2( along / 2.9, vWPos.y / 31.0 ) );
			float rain2 = texture2D( uNoise, vec2( along / 0.9 + 0.4, vWPos.y / 17.0 ) ).g;
			slab *= 1.0 - sloped * ( 0.3 * smoothstep( 0.5, 0.85, rain.g ) * smoothstep( 0.3, 0.6, n29.b ) + 0.12 * smoothstep( 0.4, 0.9, rain2 ) );
			// Joints: every 6 m along, one halfway up; weeds and dirt in them
			float fw = fwidth( along ) + 1e-4, fh = fwidth( foot ) + 1e-4;
			float gapA = abs( mod( along, 6.0 ) - 3.0 ), gapB = abs( mod( foot, 4.0 ) - 2.6 );
			float seam = ( 1.0 - smoothstep( 0.02, 0.02 + fw, gapA ) ) * sloped * step( fw, 1.0 ) + 0.8 * ( 1.0 - smoothstep( 0.02, 0.02 + fh, gapB ) ) * step( foot, 11.5 ) * step( fh, 1.0 );
			slab *= 1.0 - 0.5 * clamp( seam, 0.0, 1.0 );
			float weeds = ( 1.0 - smoothstep( 0.03, 0.22, min( gapA + 1.0 - sloped, gapB ) - ( n7.r - 0.44 ) * 0.2 ) ) * smoothstep( 0.5, 0.68, n7.g );
			slab = mix( slab, grassTone( 0.3, n7.b ) * 0.8, weeds * 0.75 * close );
			float silt = 1.0 - smoothstep( 0.0, 1.5, foot + ( n7.g - 0.485 ) * 2.2 + ( rain.r - 0.44 ) * 1.4 );
			slab = mix( slab, uGravel * 0.92 * sandTex, 0.55 * silt );
			// Earth washed over the rim
			float rim = 1.0 - smoothstep( 0.55, 0.95, land.a + ( rain.r - 0.44 ) * 0.7 );
			slab = mix( slab, soil * 1.1, 0.5 * rim );
			diffuseColor.rgb = mix( diffuseColor.rgb, slab, bank );
			terrainTilt *= 1.0 - bank;
			terrainRough = mix( terrainRough, 0.88, bank );
			bare = max( bare, bank );
		}
		#endif

		// Snow and frozen lake ice
		#if defined( GROUND_ALPINE ) || defined( GROUND_FORGE )
		{
			float elevSnow = groundSnow( p, vWPos.y, nw.z );
			float snowOnly = uUseElevSnow > 0.5 ? elevSnow : sb.a * ( 1.0 - sa.g );
			// It slides off steep rock and lies on ledges
			snowOnly *= 1.0 - 0.85 * smoothstep( 0.75, 1.25, rockEdge + ( beds - 0.44 ) * 0.8 );
			// Bushes, tufts and stones break through a thin cover
			snowOnly = smoothstep( 0.08, 0.7, snowOnly - ( n7.g - 0.485 ) * 0.5 * ( 1.0 - snowOnly ) - bushes * 0.35 );
			float snowIce = clamp( max( snowOnly, iceMask ), 0.0, 1.0 );
			float iceFrac = snowIce > 0.004 ? clamp( iceMask / snowIce, 0.0, 1.0 ) : 0.0;
			terrainIce = iceMask;
			vec3 snowCol = mix( vec3( 0.8, 0.83, 0.87 ), vec3( 0.88, 0.9, 0.92 ), n29.r ) * mix( vec3( 1.0 ), texture2D( tSnow, p / 4.0 ).rgb / vec3( 0.71, 0.78, 0.87 ), 0.6 );
			vec3 iceCol = texture2D( tIce, p / 4.0 ).rgb * mix( vec3( 0.55, 0.68, 0.76 ), vec3( 0.95, 0.98, 1.0 ), smoothstep( 0.35, 0.75, n29.g + ( n7.r - 0.44 ) * 0.5 ) );
			diffuseColor.rgb = mix( diffuseColor.rgb, mix( snowCol, iceCol, iceFrac ), snowIce );
			terrainTilt *= 1.0 - 0.6 * snowIce;
			terrainRough = mix( terrainRough, 0.72, snowIce );
			bare *= 1.0 - snowIce;
		}
		#else
		float elevSnow = 0.0;
		#endif

		// Trees shade the ground beyond the shadow map: their crowns, moved
		// along the sun
		float canopy = texture( tGround, vec3( groundUv( p + away * 6.0 ), 3.0 ) ).r;
		float shadeFar = smoothstep( uCanopyShade.x, uCanopyShade.y, viewD ) * step( 0.02, uSunDir.y );
		diffuseColor.rgb *= 1.0 - ( 0.55 * canopy * shadeFar + 0.22 * crown );

		// Coarse grain close to the camera
		#ifndef GROUND_LEAN
		if ( viewD < 45.0 ) {
			vec2 grain = texture2D( tThatchNormal, p / 2.3 ).xy * 2.0 - 1.0;
			terrainTilt += grain * vec2( 1.0, 1.0 ) * 0.55 * ( 1.0 - smoothstep( 15.0, 45.0, viewD ) ) * ( 1.0 - terrainWet );
		}
		#endif
	}`;

// Software WebGL (a CPU rasterizer): the same layers as flat colours
function softwareColor(banks: boolean): string {
    return /* glsl */`
	{
		vec2 suv = groundUv( vWPos.xz );
		vec4 sa = texture( tGround, vec3( suv, 0.0 ) );
		vec4 sb = texture( tGround, vec3( suv, 1.0 ) );
		${banks ? 'float bank = smoothstep( 0.35, 0.5, texture( tGround, vec3( suv, 3.0 ) ).a );' : ''}
		float iceMask = min( sb.a, sa.g );
		float snowOnly = uUseElevSnow > 0.5 ? smoothstep( uSnowLine.x, uSnowLine.y, vWPos.y ) : sb.a * ( 1.0 - sa.g );
		float snowIce = clamp( max( snowOnly, iceMask ), 0.0, 1.0 );
		float iceFrac = snowIce > 0.004 ? clamp( iceMask / snowIce, 0.0, 1.0 ) : 0.0;
		vec3 c = vec3( ${lin(0x9c8c62)} );
		c = mix( c, vec3( ${lin(0x6f7a44)} ), sb.g );
		c = mix( c, vec3( ${lin(0x86684b)} ), clamp( sa.b + sb.b * 0.85, 0.0, 1.0 ) );
		c = mix( c, vec3( ${lin(0xa39d92)} ), sa.a );
		c = mix( c, vec3( ${lin(0xe4dcc4)} ), sa.r );
		c = mix( c, c * 0.62, sa.g * ( 1.0 - snowIce ) * uHasSea );
		c = mix( c, c * vec3( 0.42, 0.56, 0.55 ), smoothstep( 0.0, -7.0, vWPos.y ) * uHasSea );
		c = mix( c, mix( vec3( ${lin(0xdce6f0)} ), vec3( ${lin(0xa2cde4)} ), iceFrac ), snowIce );
		c = mix( c, vec3( ${lin(0x8d8478)} ), sb.r * 0.9 );
		${banks ? `c = mix( c, vec3( ${lin(0xa4a19b)} ), bank );` : ''}
		diffuseColor.rgb = c;
	}`;
}

export interface TerrainTextures {
    ground: THREE.DataArrayTexture;
    layers: GroundLayers;
}

/** The ground's layers of the map (groundLayers.ts) on the GPU. */
export function createTerrainTextures(map: MapData, hf: Heightfield, tier: RenderTier): TerrainTextures {
    const layers = buildGroundLayers(map, hf);
    return { ground: groundTexture(layers, tier !== 'software'), layers };
}

// Tint of the rock per biome
const ROCK_TINT: Record<MapAtmosphereSpec['biome'], [number, number, number]> = {
    coastal: [0.96, 0.94, 0.95], alpine: [0.9, 0.92, 0.96], quarry: [1.02, 0.92, 0.84], forge: [0.7, 0.68, 0.7]
};

// Where the shade of the trees comes from their crowns in the ground layers
// instead of the shadow map: fades in over these camera distances (m), the
// counterpart of LIGHTING.terrainShadowFade (render/lighting.ts)
export const CANOPY_SHADE = { from: 55, to: 110 };

export function createTerrainMaterial(
    tier: RenderTier,
    hf: Heightfield,
    textures: TerrainTextures,
    atmosphere?: MapAtmosphereSpec,
    // Where the bushes of groundCover.ts thin out (m): there the painted
    // ones take over
    bushRange = { from: 55, to: 150 }
): THREE.Material {
    const biome = atmosphere?.biome ?? 'coastal';
    const uniforms: Record<string, THREE.IUniform> = groundUniforms(textures.ground, hf.spec, atmosphere);
    if (tier === 'software') {
        const material = new THREE.MeshLambertMaterial({ color: 0xffffff });
        return patchWorldMaterial(material, { uniforms, decl: FETCH_FRAGMENT + GROUND_DECL, color: softwareColor(textures.layers.banks) });
    }
    const desktop = tier === 'desktop';
    Object.assign(uniforms, {
        tThatch: { value: worldTexture('pbr/grass_dry_albedo', { fallback: 0x9c8c62 }) },
        tSand: { value: worldTexture('pbr/sand_albedo', { fallback: 0xc9b596 }) },
        tGrass: { value: worldTexture('pbr/grass_albedo', { fallback: 0x6f7a44 }) },
        tGravel: { value: biomeTexture('quarry_gravel_albedo') },
        tRock: {
            value: biome === 'quarry' ? biomeTexture('quarry_red_rock_albedo')
                : biome === 'coastal' ? worldTexture('generated/rock_albedo') : biomeTexture('alpine_rock_albedo')
        },
        tCover: { value: worldTexture('generated/ground_cover') },
        tRelief: { value: worldTexture('generated/ground_relief') },
        uRockTint: { value: new THREE.Vector3(...ROCK_TINT[biome]) },
        uBushRange: { value: new THREE.Vector2(bushRange.from, bushRange.to) },
        uCanopyShade: { value: new THREE.Vector2(CANOPY_SHADE.from, CANOPY_SHADE.to) }
    });
    if (desktop) uniforms.tThatchNormal = { value: worldTexture('pbr/grass_dry_normal') };
    if (biome === 'alpine' || biome === 'forge') {
        uniforms.tSnow = { value: biomeTexture('alpine_snow_albedo') };
        uniforms.tIce = { value: biomeTexture('alpine_ice_albedo') };
    }
    const material = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 0, envMapIntensity: biome === 'alpine' ? 0.7 : 0.6 });
    const patched = patchWorldMaterial(material, {
        uniforms,
        vertexDecl: 'varying vec3 vWNormal;',
        vertex: 'vWNormal = normalize( mat3( modelMatrix ) * objectNormal );',
        decl: TERRAIN_DECL(biome, !desktop, textures.layers.banks),
        color: TERRAIN_COLOR,
        // Wet sand mirrors the sky; frozen lake ice is slick
        rough: 'roughnessFactor = mix( mix( terrainRough, 0.12, terrainWet ), 0.18, terrainIce );',
        normal: 'normal = normalize( normal + ( viewMatrix * vec4( terrainTilt.x, 0.0, terrainTilt.y, 0.0 ) ).xyz );'
    });
    // Tree shadows fade on grazing slopes and in the distance (lighting.ts)
    patched.defines = { ...patched.defines, BULLI_GRAZING_SHADOW_FADE: '' };
    return patched;
}

interface Level {
    spacing: number;
    arrays: LevelArrays;
    mesh: THREE.Mesh;
    // The rings: the index sorted by sector, twice, with the first index of
    // every sector, and how near to the centre the ring begins (m)
    sorted: Uint32Array | null;
    starts: Uint32Array;
    inner: number;
    cx: number | null;
    cz: number | null;
    // Centre of the level inside at the last index fill
    innerX: number | null;
    innerZ: number | null;
}

/**
 * The heightfield under the decks for the terrain mesh and ocean shader: every
 * pier grid point (surface wood, baked at the deck's height) takes the lowest
 * height and surface of the non-wood ground around it (searching radius 1..5
 * cells, covering the center of 10–14 m wide piers), so both the beach and the
 * seabed/ocean render seamlessly underneath every pier. Only the looks: the sim
 * keeps the baked deck heightfield.
 */
export function groundUnderDecks(hf: Heightfield): Heightfield {
    let hasWood = false;
    for (let k = 0; k < hf.surface.length; k++) {
        if (hf.surface[k] === SURFACE.wood) { hasWood = true; break; }
    }
    if (!hasWood) return hf;
    const { cols, rows } = hf.spec;
    const q = hf.q.slice();
    const surface = hf.surface.slice();
    for (let k = 0; k < hf.surface.length; k++) {
        if (hf.surface[k] !== SURFACE.wood) continue;
        const i = k % cols, j = (k - i) / cols;
        for (const r of [1, 2, 3, 4, 5]) {
            let low = Infinity;
            let lowSurface: number = SURFACE.sand;
            for (let dj = -r; dj <= r; dj++) {
                for (let di = -r; di <= r; di++) {
                    const ii = i + di, jj = j + dj;
                    if (ii < 0 || jj < 0 || ii >= cols || jj >= rows) continue;
                    const n = jj * cols + ii;
                    if (hf.surface[n] !== SURFACE.wood && hf.q[n] < low) {
                        low = hf.q[n];
                        lowSurface = hf.surface[n];
                    }
                }
            }
            if (low < Infinity) {
                q[k] = low;
                surface[k] = lowSurface;
                break;
            }
        }
    }
    return { ...hf, q, surface };
}

/**
 * The terrain rings around the camera. `ground` is the sim's ground; the
 * rendered ground continues it beyond the map's data (horizonHeight).
 */
export class TerrainField {
    readonly group = new THREE.Group();
    readonly height: HeightFn;
    // The mesh's heights: the ground without the decks (groundUnderDecks)
    private readonly meshHeight: HeightFn;
    private readonly levels: Level[] = [];
    private readonly scratch: Float64Array;
    private readonly sectors: Uint8Array;
    private readonly wedge: Wedge = { from: 0, width: 0 };
    private readonly range: [number, number] = [0, 0];
    // Rebuilds since the start (e2e hook, tests)
    rebuilds = 0;

    constructor(hf: Heightfield, readonly config: TerrainGridConfig, material: THREE.Material, decks: Heightfield = groundUnderDecks(hf)) {
        this.group.name = 'terrain';
        const spec = hf.spec;
        const extentX = (spec.cols - 1) * spec.cellSize, extentZ = (spec.rows - 1) * spec.cellSize;
        const frame = { minX: spec.originX, maxX: spec.originX + extentX, minZ: spec.originZ, maxZ: spec.originZ + extentZ, landFrom: 1 };
        this.height = horizonHeight((x, z) => heightAt(hf, x, z), frame);
        this.meshHeight = horizonHeight((x, z) => heightAt(decks, x, z), frame);
        const m = 2 * config.half + 3;
        this.scratch = new Float64Array(m * m);
        this.sectors = cellSectors(config.half);
        for (let l = 0; l < config.levels; l++) {
            const arrays = createLevelArrays(config.half);
            const geometry = new THREE.BufferGeometry();
            const position = new THREE.BufferAttribute(arrays.positions, 3).setUsage(THREE.DynamicDrawUsage);
            const normal = new THREE.BufferAttribute(arrays.normals, 3).setUsage(THREE.DynamicDrawUsage);
            const uv = new THREE.BufferAttribute(arrays.uvs, 2).setUsage(THREE.DynamicDrawUsage);
            geometry.setAttribute('position', position);
            geometry.setAttribute('normal', normal);
            geometry.setAttribute('uv', uv);
            // The first level lies under the camera and is drawn whole, the
            // rings round it sorted by direction (terrainGrid.ts)
            const sorted = l > 0 ? new Uint32Array(arrays.index.length * 2) : null;
            geometry.setIndex(new THREE.BufferAttribute(sorted ?? arrays.index, 1).setUsage(THREE.DynamicDrawUsage));
            geometry.setDrawRange(0, 0);
            const mesh = new THREE.Mesh(geometry, material);
            mesh.name = `terrain-${l}`;
            mesh.receiveShadow = true;
            mesh.castShadow = false;
            // Always around the camera
            mesh.frustumCulled = false;
            mesh.matrixAutoUpdate = false;
            this.group.add(mesh);
            this.levels.push({ spacing: levelSpacing(config, l), arrays, mesh, sorted, starts: new Uint32Array(SECTORS + 1), inner: 0, cx: null, cz: null, innerX: null, innerZ: null });
        }
    }

    /** Re-centres the levels on the camera (x, z); returns the number of levels rebuilt. */
    update(x: number, z: number): number {
        let rebuilt = 0;
        const { half } = this.config;
        for (let l = 0; l < this.levels.length; l++) {
            const level = this.levels[l];
            const cx = levelCentre(level.spacing, x, level.cx);
            const cz = levelCentre(level.spacing, z, level.cz);
            const moved = cx !== level.cx || cz !== level.cz;
            const inner = l > 0 ? this.levels[l - 1] : null;
            const innerMoved = inner !== null && (inner.cx !== level.innerX || inner.cz !== level.innerZ);
            if (!moved && !innerMoved) continue;
            const geometry = level.mesh.geometry;
            if (moved) {
                level.cx = cx;
                level.cz = cz;
                fillLevelVertices(this.meshHeight, level.spacing, half, cx, cz, level.arrays, UV_PERIOD, this.scratch);
                geometry.attributes.position.needsUpdate = true;
                geometry.attributes.normal.needsUpdate = true;
                geometry.attributes.uv.needsUpdate = true;
            }
            rebuilt++;
            // The first level has no hole, so its index never changes
            if (!inner && level.arrays.indexCount) continue;
            const hole = inner ? levelSquare(inner.spacing, half, inner.cx!, inner.cz!) : null;
            fillLevelIndex(level.spacing, half, cx, cz, hole, level.arrays);
            if (hole && level.sorted) {
                sortIndexBySector(level.arrays, half, this.sectors, level.sorted, level.starts);
                level.inner = Math.min(hole.maxX - cx, cx - hole.minX, hole.maxZ - cz, cz - hole.minZ);
            }
            level.innerX = inner?.cx ?? null;
            level.innerZ = inner?.cz ?? null;
            geometry.index!.needsUpdate = true;
            geometry.setDrawRange(0, level.arrays.indexCount);
        }
        this.rebuilds += rebuilt;
        return rebuilt;
    }

    /** Leaves out the directions of the rings that the camera does not see (its matrices up to date, after update()). */
    look(camera: THREE.Camera): void {
        const wedge = (camera as THREE.PerspectiveCamera).isPerspectiveCamera
            ? viewWedge(camera.projectionMatrix.elements, camera.projectionMatrixInverse.elements, camera.matrixWorld.elements, this.wedge) : null;
        const { x, z } = camera.position;
        for (const level of this.levels) {
            if (!level.sorted || level.cx === null || level.cz === null) continue;
            const dx = x - level.cx, dz = z - level.cz;
            sectorRange(level.starts, wedge, Math.sqrt(dx * dx + dz * dz), level.inner, level.spacing, this.range);
            level.mesh.geometry.setDrawRange(this.range[0], this.range[1]);
        }
    }

    /** Triangles of all levels, in view or not. */
    triangles(): number {
        return this.levels.reduce((sum, level) => sum + level.arrays.indexCount / 3, 0);
    }

    /** Frees every clipmap geometry and the terrain material. */
    dispose(): void {
        const materials = new Set<THREE.Material>();
        for (const level of this.levels) {
            level.mesh.geometry.dispose();
            const mat = level.mesh.material;
            if (Array.isArray(mat)) mat.forEach(m => materials.add(m));
            else materials.add(mat);
        }
        for (const mat of materials) mat.dispose();
        this.levels.length = 0;
        this.group.clear();
    }
}
