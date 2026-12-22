import { FETCH_VERTEX, GROUND_DECL } from './groundGlsl.js';
import { HEIGHT_GLSL } from './heightMap.js';

// Vertex shaders of the ground cover (groundCover.ts): each instance finds
// its own place, kind, size and colour from its number in the cell and the
// ground's layers, so the CPU only names the cells in sight.

export const COVER_VERTEX_DECL = /* glsl */`
${FETCH_VERTEX}
uniform sampler2D uNoise;
${GROUND_DECL}
${HEIGHT_GLSL}
attribute vec2 cell;
// Cell size (m), plants per cell, sight (m), start of the sight (m)
uniform vec4 uCover;
// The camera: cameraPosition is the light's in the shadow pass
uniform vec3 uEye;
// A car on the grass: x, z, height of its foot, 1 if there is one
uniform vec4 uPress;
varying vec4 vCoverTone;
varying vec3 vCoverLeaf;
varying vec3 vCoverUv;
uint coverSeed;
float coverDice() {
	coverSeed = coverSeed * 747796405u + 2891336453u;
	uint w = ( ( coverSeed >> ( ( coverSeed >> 28u ) + 4u ) ) ^ coverSeed ) * 277803737u;
	return float( ( ( w >> 22u ) ^ w ) & 0xffffffu ) / 16777216.0;
}
struct CoverSpot {
	vec2 p;
	float y;
	vec3 normal;
	float grade;
	// Order in the cell, 0..1: thins out with the distance
	float rank;
};
// The spot of this instance: a sequence that covers the cell evenly
// however many of its members are drawn, shaken a little
CoverSpot coverSpot( float shake ) {
	int perCell = int( uCover.y );
	int k = gl_InstanceID % perCell;
	ivec2 c = ivec2( floor( cell / uCover.x + 0.5 ) );
	coverSeed = uint( c.x * 73856093 ) ^ uint( c.y * 19349663 ) ^ 0x9e3779b9u;
	vec2 offset = vec2( coverDice(), coverDice() );
	coverSeed ^= uint( k ) * 83492791u;
	coverDice();
	vec2 seat = fract( vec2( 0.7548777, 0.5698403 ) * float( k ) + offset );
	CoverSpot s;
	s.rank = float( k ) / uCover.y;
	s.p = cell + seat * uCover.x + ( vec2( coverDice(), coverDice() ) - 0.5 ) * shake;
	s.y = groundAt( s.p );
	vec2 g = vec2( groundAt( s.p + vec2( 1.0, 0.0 ) ), groundAt( s.p + vec2( 0.0, 1.0 ) ) ) - s.y;
	s.normal = normalize( vec3( -g.x, 1.0, -g.y ) );
	s.grade = length( g );
	return s;
}
// 1 near the camera, 0 at the end of the sight; the members of a cell go
// one after the other, by shrinking
float coverFade( vec2 p, float rank ) {
	float d = distance( p, uEye.xz );
	float end = uCover.z * ( 0.55 + 0.45 * ( 1.0 - rank ) );
	return 1.0 - smoothstep( end * 0.86, end, d );
}
vec2 coverTurn( vec2 v, float angle ) {
	float s = sin( angle ), c = cos( angle );
	return vec2( c * v.x - s * v.y, s * v.x + c * v.y );
}
vec2 coverWind( vec2 p, float phase ) {
	float gust = textureLod( uNoise, p / 41.0 - vec2( uTime * 0.045, uTime * 0.03 ), 0.0 ).r;
	float flutter = sin( uTime * 2.6 + phase * 6.28 + p.x * 0.7 ) * 0.35 + sin( uTime * 4.9 + phase * 11.0 ) * 0.15;
	return vec2( 0.8, 0.6 ) * ( ( gust - 0.36 ) * 1.6 + flutter * ( 0.25 + gust ) ) + vec2( -0.6, 0.8 ) * flutter * 0.4 * gust;
}`;

// The plants are placed in world space; the mesh stands at the origin
const PLACE = /* glsl */`
	vNormal = normalize( normalMatrix * coverNormal );
	transformedNormal = vNormal;`;

/** Tufts of grass, herbs and flowers on the ground (three crossed cards of grass_atlas). */
export const GRASS_VERTEX = /* glsl */`
	{
		CoverSpot s = coverSpot( 0.35 );
		vec2 p = s.p;
		vec4 n29 = textureLod( uNoise, p / 29.0, 0.0 );
		vec4 n7 = textureLod( uNoise, p / 7.5, 0.0 );
		vec2 suv = groundUv( p + groundJitter( n29, n7 ) );
		vec4 sa = textureLod( tGround, vec3( suv, 0.0 ), 0.0 );
		vec4 sb = textureLod( tGround, vec3( suv, 1.0 ), 0.0 );
		vec4 mask = textureLod( tGround, vec3( groundUv( p ), 2.0 ), 0.0 );
		vec4 land = textureLod( tGround, vec3( groundUv( p ), 3.0 ), 0.0 );
		float north = clamp( -s.normal.z * 2.6, -1.0, 1.0 );
		float green = groundGreen( p, mask.a, sb.g, north );
		float bare = groundBare( p, n29, n7, s.grade, green ) * ( 1.0 - sb.g * 0.8 );
		float town = smoothstep( 0.35, 0.65, land.g );
		float fray = groundFray( p ) * ( 1.0 - town );
		float edge = groundDistance( mask.r ) + fray;
		float trackEdge = groundDistance( mask.g ) + fray * 0.8;
		// How likely something grows here
		float grows = mask.b * uClimate.w * smoothstep( mix( 0.5, 0.05, town ), mix( 1.9, 0.4, town ), edge ) * smoothstep( 0.0, 1.5, trackEdge );
		grows *= ( 1.0 - 0.8 * bare ) * ( 1.0 - smoothstep( 0.62, 0.95, s.grade ) ) * ( 1.0 - 0.6 * land.r );
		grows *= 1.0 - 0.75 * clamp( sa.a + sa.b, 0.0, 1.0 );
		// A few dry tufts in a gravel pit and on a paved bank
		float barren = max( groundPit( sa.a ), groundBank( land.a, n29, n7 ) * 1.1 );
		grows *= 1.0 - 0.86 * barren;
		barren = min( 1.0, barren );
		grows *= 1.0 - smoothstep( 0.3, 0.7, sb.r );
		// Tussocks and gaps between them, not on a lawn
		float clump = textureLod( uNoise, p / 3.3, 0.0 ).g;
		grows *= mix( 0.35 + 1.1 * smoothstep( 0.32, 0.66, clump ), 1.0, sb.g );
		float dune = smoothstep( 0.3, 0.8, sa.r );
		grows *= mix( 1.0, 0.2 * smoothstep( 0.45, 0.7, n29.g ) * ( 1.0 - sa.g ) * smoothstep( 1.6, 2.6, s.y ), dune );
		grows *= mix( 1.0, step( 0.6, s.y ), uHasSea );
		float snow = uUseElevSnow > 0.5 ? groundSnow( p, s.y, s.normal.z ) : sb.a;
		grows *= 1.0 - smoothstep( 0.05, 0.45, snow );
		// Lake ice
		grows *= 1.0 - smoothstep( 0.1, 0.4, min( sb.a, sa.g ) );
		float dice = coverDice();
		float keep = step( dice, grows ) * coverFade( p, s.rank );

		// What grows: straw and wild oats where it is dry, broad blades in
		// the green, flowers in drifts
		float pick = coverDice();
		float kind = green * ( 1.0 - barren ) < 0.42 ? ( pick < 0.5 ? 0.0 : ( pick < 0.78 ? 1.0 : 3.0 ) ) : ( green < 0.62 ? ( pick < 0.4 ? 1.0 : ( pick < 0.7 ? 2.0 : 3.0 ) ) : ( pick < 0.86 ? 2.0 : 1.0 ) );
		float drift = textureLod( uNoise, p / 118.0 + 0.7, 0.0 ).g + ( clump - 0.485 ) * 0.35;
		float which = textureLod( uNoise, p / 390.0 + 0.2, 0.0 ).b;
		float flower = 0.0;
		if ( sb.g < 0.4 && dune < 0.3 && barren < 0.5 && coverDice() < smoothstep( 0.64, 0.84, drift ) * 0.5 * uClimate.w ) {
			flower = 1.0;
			kind = which < 0.42 ? 6.0 : ( which < 0.53 ? 4.0 : 5.0 );
		}
		if ( dune > 0.3 ) kind = 7.0;
		float size = coverDice();
		// Heights: mown lawns, meadows, and the tall unmown strip along roads
		float verge = ( 1.0 - smoothstep( 3.5, 7.5, min( edge, trackEdge ) ) ) * ( 1.0 - town );
		float tall = mix( 0.3, 0.62, size * size ) * ( 1.0 + 0.45 * verge ) * mix( 0.8, 1.25, n7.r );
		if ( kind == 3.0 ) tall *= 1.35;
		if ( kind == 7.0 ) tall = mix( 0.5, 0.95, size );
		tall = mix( tall, 0.13 + 0.05 * size, sb.g * ( 1.0 - flower ) );
		tall *= COVER_SCALE * mix( 1.0, 0.6, uUseElevSnow * smoothstep( uSnowLine.x - 22.0, uSnowLine.x, s.y ) );
		float wide = COVER_SCALE * mix( 0.62, 0.95, coverDice() ) * mix( 1.0, 0.8, sb.g );
		keep *= mix( 0.75, 1.0, dice );

		vec3 local = vec3( position.x * wide, position.y * tall, position.z * wide ) * keep;
		local.xz = coverTurn( local.xz, coverDice() * 6.283 );
		// Half upright, half square to the slope
		vec3 up = normalize( vec3( 0.0, 1.0, 0.0 ) + s.normal * 0.8 );
		float bend = position.y * position.y;
		vec2 push = coverWind( p, dice ) * tall * 0.42 * bend * mix( 1.0, 0.35, sb.g );
		// The car presses it down and aside
		vec2 off = p - uPress.xy;
		float press = uPress.w * ( 1.0 - smoothstep( 1.1, 2.3, length( off ) ) ) * ( 1.0 - smoothstep( 0.6, 1.6, abs( s.y - uPress.z ) ) );
		push += normalize( off + 1e-3 ) * tall * 0.8 * press * position.y;
		local.y *= 1.0 - 0.75 * press;
		transformed = vec3( p.x, s.y - 0.03 * keep, p.y ) + vec3( local.x, 0.0, local.z ) + up * local.y + vec3( push.x, -0.35 * dot( push, push ) / max( tall, 0.05 ), push.y ) * step( 0.001, keep );

		float v = clamp( ( n29.b * 0.5 + n7.g * 0.5 - 0.5 ) * 1.5 + 0.5 + ( size - 0.5 ) * 0.5, 0.0, 1.0 );
		float own = clamp( green * ( 1.0 - 0.7 * barren ) + ( coverDice() - 0.5 ) * 0.3, 0.0, 1.0 );
		vec3 tone = grassTone( own, v );
		if ( kind >= 4.0 && kind < 6.5 ) tone = mix( tone, vec3( 0.1, 0.15, 0.045 ), 0.6 );
		if ( kind == 7.0 ) tone = mix( vec3( 0.2, 0.2, 0.09 ), vec3( 0.34, 0.31, 0.17 ), v );
		// Dark at the root close by; far away a tuft is as bright as the ground
		float d = distance( p, uEye.xz );
		float root = mix( mix( 0.5, 1.3, position.y ), 1.0, smoothstep( uCover.z * 0.35, uCover.z * 0.95, d ) );
		vCoverTone = vec4( tone * root * ( 1.0 - 0.2 * land.r ), position.y );
		// California poppies; ox-eye daisies in the mountains
		vCoverLeaf = kind == 4.0 ? mix( vec3( 0.68, 0.205, 0.02 ), vec3( 0.6, 0.59, 0.54 ), uUseElevSnow ) : ( kind == 5.0 ? vec3( 0.17, 0.13, 0.35 ) : ( kind == 6.0 ? vec3( 0.58, 0.44, 0.05 ) : tone * vec3( 1.25, 1.15, 1.0 ) ) );
		vec2 atlasCell = vec2( mod( kind, 4.0 ), floor( kind / 4.0 ) );
		vCoverUv = vec3( ( atlasCell + vec2( clamp( uv.x, 0.012, 0.988 ), clamp( uv.y, 0.02, 0.985 ) ) ) / vec2( 4.0, 2.0 ), smoothstep( 0.25, 0.8, d / uCover.z ) );
		vec3 coverNormal = normalize( s.normal + vec3( push.x, 0.0, push.y ) * 0.25 );
${PLACE}
	}`;

/** Bushes of the chaparral: domes of leaf clusters (leaf_atlas). */
export const BUSH_VERTEX = /* glsl */`
	{
		CoverSpot s = coverSpot( 1.5 );
		vec2 p = s.p;
		vec4 mask = textureLod( tGround, vec3( groundUv( p ), 2.0 ), 0.0 );
		vec4 land = textureLod( tGround, vec3( groundUv( p ), 3.0 ), 0.0 );
		vec4 sa = textureLod( tGround, vec3( groundUv( p ), 0.0 ), 0.0 );
		vec4 sb = textureLod( tGround, vec3( groundUv( p ), 1.0 ), 0.0 );
		float north = clamp( -s.normal.z * 2.6, -1.0, 1.0 );
		float fray = groundFray( p );
		float edge = min( groundDistance( mask.r ), groundDistance( mask.g ) ) + fray;
		float open = mask.b * smoothstep( 1.4, 4.0, edge ) * ( 1.0 - smoothstep( 0.1, 0.4, land.a ) ) * ( 1.0 - clamp( sa.r * 0.6 + sa.a + sa.b + sb.a + sb.g * 2.0, 0.0, 1.0 ) ) * ( 1.0 - smoothstep( 0.95, 1.3, s.grade ) );
		float want = groundBushes( p, land.b, mask.a, north ) * open;
		float level = mix( 0.95, 0.1, want );
		float blob = textureLod( tCover, p / 48.0, 1.0 ).r;
		float dice = coverDice();
		// In the drifts of the texture the terrain shows far away, and a few
		// loners along roads and in the open
		float grows = max( smoothstep( level - 0.12, level + 0.16, blob ) * step( 0.004, want ), 0.26 * step( dice, 0.4 ) * open * land.b * uClimate.z );
		float snow = uUseElevSnow > 0.5 ? groundSnow( p, s.y, s.normal.z ) : 0.0;
		grows *= 1.0 - smoothstep( 0.4, 0.8, snow );
		grows *= mix( 1.0, step( 1.2, s.y ), uHasSea );
		float d = distance( p, uEye.xz );
		float keep = step( dice, grows ) * coverFade( p, s.rank );
		// The near and the far model of a bush take over from each other
		keep *= uCover.w < 0.0 ? step( d + ( dice - 0.5 ) * 12.0, -uCover.w ) : step( uCover.w, d + ( dice - 0.5 ) * 12.0 );
		float size = coverDice();
		float kindDice = coverDice();
		float sage = step( kindDice, 0.42 );
		float brush = step( 0.86, kindDice );
		vec3 shape = vec3( mix( 0.75, 1.75, size * size ), mix( 0.6, 1.35, size ) * mix( 1.0, 0.78, sage ), 0.0 );
		shape.z = shape.x * mix( 0.75, 1.2, coverDice() );
		vec3 local = position * shape * keep * mix( 0.75, 1.1, open );
		float turn = coverDice() * 6.283;
		local.xz = coverTurn( local.xz, turn );
		vec3 up = normalize( vec3( 0.0, 1.0, 0.0 ) + s.normal * 0.6 );
		vec2 push = coverWind( p + local.xz * 3.0, dice ) * 0.05 * position.y;
		transformed = vec3( p.x + local.x + push.x, s.y - 0.12 * keep - dot( local.xz, s.normal.xz ) / max( s.normal.y, 0.3 ) * 0.8, p.y + local.z + push.y ) + up * local.y;
		vec3 coverNormal = normal;
		coverNormal.xz = coverTurn( coverNormal.xz, turn );
		coverNormal = normalize( coverNormal + s.normal * 0.35 );
		vec3 tone = mix( vec3( 0.058, 0.074, 0.026 ), vec3( 0.084, 0.108, 0.036 ), coverDice() );
		tone = mix( tone, vec3( 0.138, 0.15, 0.096 ), sage );
		tone = mix( tone, vec3( 0.2, 0.158, 0.09 ), brush );
		tone = mix( tone, tone * vec3( 1.25, 1.2, 0.95 ), clamp( mask.a - 0.4, 0.0, 1.0 ) );
		vCoverTone = vec4( tone * mix( 1.5 * color.r, 1.15, smoothstep( 90.0, 260.0, d ) ), 1.0 );
		vCoverLeaf = tone * vec3( 1.5, 1.35, 0.95 );
		float leafCell = brush > 0.5 ? 12.0 : ( sage > 0.5 ? 11.0 : 10.0 );
		vCoverUv = vec3( ( vec2( mod( leafCell, 4.0 ), floor( leafCell / 4.0 ) ) + clamp( uv, 0.01, 0.99 ) ) / 4.0, 0.0 );
${PLACE}
	}`;

/** Loose stones: on cuts, between rocks, at the feet of slopes. */
export const STONE_VERTEX = /* glsl */`
	{
		CoverSpot s = coverSpot( 1.0 );
		vec2 p = s.p;
		vec4 n29 = textureLod( uNoise, p / 29.0, 0.0 );
		vec4 n7 = textureLod( uNoise, p / 7.5, 0.0 );
		vec4 mask = textureLod( tGround, vec3( groundUv( p ), 2.0 ), 0.0 );
		vec4 land = textureLod( tGround, vec3( groundUv( p ), 3.0 ), 0.0 );
		vec4 sa = textureLod( tGround, vec3( groundUv( p ), 0.0 ), 0.0 );
		vec4 sb = textureLod( tGround, vec3( groundUv( p ), 1.0 ), 0.0 );
		float green = groundGreen( p, mask.a, sb.g, 0.0 );
		float bare = groundBare( p, n29, n7, s.grade, green );
		float edge = min( groundDistance( mask.r ), groundDistance( mask.g ) );
		float grows = 0.05 + 0.55 * bare + 0.6 * sb.r + 0.4 * sa.a + 0.35 * smoothstep( 0.45, 0.9, s.grade );
		grows *= smoothstep( 0.4, 0.62, n7.g + 0.12 * n29.a );
		grows *= mask.b * step( 0.9, edge ) * ( 1.0 - sb.g ) * ( 1.0 - 0.9 * sa.r ) * ( 1.0 - land.g ) * ( 1.0 - sb.b ) * ( 1.0 - land.a );
		float snow = uUseElevSnow > 0.5 ? groundSnow( p, s.y, s.normal.z ) : sb.a;
		grows *= ( 1.0 - 0.7 * smoothstep( 0.2, 0.7, snow ) ) * ( 1.0 - smoothstep( 0.1, 0.4, min( sb.a, sa.g ) ) );
		float dice = coverDice();
		float keep = step( dice, grows ) * coverFade( p, s.rank );
		float size = coverDice();
		// Few large, many small; small ones only near a road
		float r = mix( 0.05, 0.36, size * size * size ) * mix( 0.45, 1.0, smoothstep( 1.0, 4.0, edge ) );
		vec3 shape = vec3( 1.0, mix( 0.45, 0.85, coverDice() ), mix( 0.6, 1.0, coverDice() ) ) * r * keep;
		float turn = coverDice() * 6.283;
		vec3 local = position * shape;
		local.xz = coverTurn( local.xz, turn );
		transformed = vec3( p.x, s.y + r * 0.12 * keep, p.y ) + local;
		vec3 coverNormal = normal / vec3( 1.0, 0.7, 0.8 );
		coverNormal.xz = coverTurn( coverNormal.xz, turn );
		coverNormal = normalize( coverNormal );
		vec3 tone = mix( uGravel, vec3( dot( uGravel, vec3( 0.33 ) ) ), 0.35 ) * mix( 0.9, 1.6, coverDice() );
		vCoverTone = vec4( tone * mix( 0.62, 1.0, smoothstep( -0.5, 0.25, position.y ) ), 1.0 );
		vCoverLeaf = tone;
		vCoverUv = vec3( 0.0 );
${PLACE}
	}`;

export const COVER_FRAGMENT_DECL = 'varying vec4 vCoverTone;\nvarying vec3 vCoverLeaf;\nvarying vec3 vCoverUv;\nuniform sampler2D tAtlas;\nfloat coverAlpha = 1.0;';

// Atlas of a cut-out: R shade, G mask, B second colour. With MSAA the edge
// goes into the alpha for alpha to coverage
export const coverCutOut = (shadeMean: number, soft: boolean) => /* glsl */`
	{
		vec4 leaf = texture2D( tAtlas, vCoverUv.xy );
		${soft
        ? `coverAlpha = clamp( ( leaf.g - 0.5 ) / max( fwidth( leaf.g ), 1e-4 ) + 0.5, 0.0, 1.0 );
		if ( coverAlpha < 0.02 ) discard;`
        : 'if ( leaf.g < 0.5 ) discard;'}
		diffuseColor.rgb = mix( vCoverTone.rgb, vCoverLeaf, leaf.b ) * mix( leaf.r / ${shadeMean.toFixed(2)}, 1.0, vCoverUv.z * 0.8 );
		diffuseColor.a = coverAlpha;
	}`;
