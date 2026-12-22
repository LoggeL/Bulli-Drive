import { SKY_TABLE } from './atmosphere.js';

// GLSL of the sky (sky.ts): the air's radiance from the table, sun and moon,
// stars, two cloud layers, and the haze at the horizon in exactly the color
// the world fades into (look.ts bulliFogColor).

export const SKY_VERTEX = /* glsl */`
varying vec3 vSkyDirection;
void main() {
	vSkyDirection = normalize( ( modelMatrix * vec4( position, 0.0 ) ).xyz );
	vec4 p = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
	// On the far plane: drawn after the opaque scene, only visible sky is shaded
	gl_Position = p.xyww;
}`;

// Cumulus is marched through a slab from 1.3 to 2.3 km: flat bases, lumpy
// tops, one look towards the light per step for the shaded side. Cirrus is a
// single thin sheet at 9 km. The noise (CLOUD_NOISE_FRAGMENT) tiles.
const CLOUDS = /* glsl */`
uniform sampler2D uCloudNoise;
uniform vec2 uClouds;
uniform vec3 uCloudSun;
uniform vec3 uCloudSky;
uniform float uTime;

const float CLOUD_BASE = 1.3;
const float CLOUD_DEPTH = 1.0;

float cumulus( vec2 p, float h, float lod, float edge ) {
	vec2 uv = p / 14.0 + vec2( 0.35, 0.12 ) * uTime * 0.0009;
	float large = textureLod( uCloudNoise, uv * 0.21 + 0.37, max( lod - 2.0, 0.0 ) ).a;
	vec4 n = textureLod( uCloudNoise, uv, lod );
	// Fields of cloud with open sky between them
	float cover = uClouds.x + ( large - 0.5 ) * 0.75;
	float shape = n.r - ( 1.0 - cover );
	// Flat base, round top
	shape -= h * h * 0.34;
	#ifdef CLOUD_DETAIL
	shape -= ( 1.0 - textureLod( uCloudNoise, uv * 5.7, lod + 2.0 ).g ) * 0.2 * ( 0.35 + h );
	#else
	shape -= 0.05;
	#endif
	return clamp( shape * edge, 0.0, 1.0 ) * smoothstep( 0.0, 0.1, h );
}

// rgb: light of the clouds times their cover, a: what is left of the sky
vec4 clouds( vec3 d, vec3 light, vec3 sky ) {
	vec4 result = vec4( 0.0, 0.0, 0.0, 1.0 );
	if ( d.y < 0.03 ) return result;
	float toLight = dot( d, light );

	// Cirrus: streaks combed by the wind, bright around the sun
	vec2 c = d.xz / ( d.y + 0.08 ) * 9.0;
	c = mat2( 0.83, -0.56, 0.56, 0.83 ) * c;
	float veil = textureLod( uCloudNoise, c / vec2( 95.0, 34.0 ) + uTime * 0.00004, 0.0 ).b;
	float sheet = smoothstep( 1.02 - uClouds.y * 0.75, 1.25 - uClouds.y * 0.5, veil + texture2D( uCloudNoise, c / 260.0 ).a * 0.35 );
	sheet *= 0.42 * smoothstep( 0.03, 0.22, d.y );
	vec3 thin = uCloudSun * ( 0.16 + 0.5 * pow( max( toLight, 0.0 ), 12.0 ) ) + uCloudSky * 1.1;
	result.rgb = thin * sheet;
	result.a = 1.0 - sheet;

	// Cumulus
	float t0 = CLOUD_BASE / d.y;
	// Far banks sink into the haze
	float clear = exp( -max( t0 - 4.0, 0.0 ) * 0.06 );
	if ( clear < 0.02 ) return result;
	// Low over the horizon a look runs through far more cloud: more steps in
	// that narrow band, or their layers show as stripes. Not a whole number:
	// where it changed, there would be a line across the sky
	float steps = mix( float( CLOUD_STEPS_LOW ), float( CLOUD_STEPS ), smoothstep( 0.06, 0.42, d.y ) );
	float stepLength = CLOUD_DEPTH / d.y / steps;
	// Four starts for the steps in a square of 2 x 2 pixels, averaged over it
	// in main(): as good as four times the steps, and no pattern to see
	vec2 place = mod( floor( gl_FragCoord.xy ), 2.0 );
	float dither = place.x == place.y ? 0.125 + 0.75 * place.x : 0.375 + 0.25 * place.x;
	dither += 0.25 * ( fract( 52.9829189 * fract( dot( floor( gl_FragCoord.xy * 0.5 ), vec2( 0.06711056, 0.00583715 ) ) ) ) - 0.5 );
	// The noise is read as coarse as the steps are and the edges are drawn
	// softer there
	float lod = log2( max( t0 * 0.14 + stepLength * 3.0, 1.0 ) );
	float edge = 5.0 / ( 1.0 + stepLength * 2.2 );
	// Forward scattering lights the rims in front of the sun
	float phase = 0.55 + 0.9 * pow( max( toLight * 0.5 + 0.5, 0.0 ), 12.0 ) + 0.9 * pow( max( toLight, 0.0 ), 60.0 );
	vec2 sunward = light.xz / max( light.y, 0.25 );
	vec3 sum = vec3( 0.0 );
	float through = 1.0;
	for ( int i = 0; i < CLOUD_STEPS_LOW; i ++ ) {
		float h = ( float( i ) + dither ) / steps;
		if ( h >= 1.0 ) break;
		vec2 p = d.xz * ( t0 + h * CLOUD_DEPTH / d.y );
		float density = cumulus( p, h, lod, edge );
		if ( density <= 0.0 ) continue;
		// The way out of the cloud towards the light
		float above = cumulus( p + sunward * 0.22, min( h + 0.22, 1.0 ), lod + 0.5, edge ) * 0.9 + density * ( 1.0 - h ) * 0.9;
		float lit = exp( -above * 1.9 ) * 0.86 + 0.14 * exp( -above * 0.45 );
		float extinct = exp( -density * min( stepLength, 1.4 ) * 5.5 );
		vec3 light3 = uCloudSun * lit * phase * 0.31 + uCloudSky * ( 0.55 + 0.65 * h );
		sum += through * ( 1.0 - extinct ) * light3;
		through *= extinct;
		if ( through < 0.03 ) break;
	}
	float cover = ( 1.0 - through ) * clear;
	vec3 body = through < 0.999 ? sum / ( 1.0 - through ) : vec3( 0.0 );
	// Air between here and the cloud
	body = mix( sky, body, exp( -t0 * 0.035 ) );
	result.rgb = mix( result.rgb, body, cover );
	result.a *= 1.0 - cover;
	return result;
}`;

export const SKY_FRAGMENT = /* glsl */`
uniform sampler2D uSkyA;
uniform sampler2D uSkyB;
uniform float uSkyMix;
uniform vec3 uSunDir;
uniform vec3 uFogColor;
uniform vec3 uFogSunColor;
uniform vec3 uGlowDir;
uniform float uFogSpread;
// The sun and the moon themselves (uSunDir is the one that lights the scene)
uniform vec3 uSunPlace;
uniform vec3 uSunDisc;
uniform vec3 uMoonPlace;
uniform vec3 uMoonDisc;
uniform float uNight;
#ifdef SKY_ENVIRONMENT
uniform vec3 uGround;
uniform float uShade;
uniform float uNeutral;
uniform vec3 uWhite;
#endif
varying vec3 vSkyDirection;

vec3 fogDirColor( vec3 vd ) {
	float s = max( dot( vd, uGlowDir ), 1e-4 );
	return mix( uFogColor, uFogSunColor, pow( s, uFogSpread ) * 0.7 + pow( s, uFogSpread * 10.0 ) * 0.3 );
}

// The mapping of atmosphere.ts (tableAzimuth, tableElevation)
vec3 skyTable( vec3 d ) {
	vec2 h = normalize( d.xz + vec2( 1e-5, 0.0 ) );
	vec2 s = normalize( uSunPlace.xz + vec2( 1e-5, 0.0 ) );
	float azimuth = acos( clamp( dot( h, s ), -1.0, 1.0 ) ) * 0.3183098862;
	float elevation = asin( clamp( d.y, 0.0, 1.0 ) ) * 0.6366197724;
	const vec2 size = vec2( ${SKY_TABLE.width.toFixed(1)}, ${SKY_TABLE.height.toFixed(1)} );
	vec2 uv = ( vec2( pow( azimuth, 0.6666667 ), sqrt( elevation ) ) * ( size - 1.0 ) + 0.5 ) / size;
	return mix( texture2D( uSkyA, uv ).rgb, texture2D( uSkyB, uv ).rgb, uSkyMix );
}
#ifndef SKY_SIMPLE
${CLOUDS}

float starHash( vec3 p ) {
	p = fract( p * vec3( 0.1031, 0.1130, 0.0973 ) );
	p += dot( p, p.yzx + 33.33 );
	return fract( ( p.x + p.y ) * p.z );
}
vec3 stars( vec3 d ) {
	vec3 p = d * 190.0;
	vec3 cell = floor( p );
	float n = starHash( cell );
	if ( n < 0.9935 ) return vec3( 0.0 );
	vec3 off = fract( p ) - 0.5;
	float size = 0.10 + 0.18 * fract( n * 7919.0 );
	float glow = 1.0 - smoothstep( size * 0.4, size + 0.12, length( off ) );
	float tint = fract( n * 3571.0 );
	return mix( vec3( 0.75, 0.85, 1.0 ), vec3( 1.0, 0.86, 0.7 ), tint * tint ) * glow * ( 0.15 + 0.9 * pow( fract( n * 6131.0 ), 6.0 ) );
}
#endif

void main() {
	vec3 d = normalize( vSkyDirection );
	vec3 c;
	#ifdef SKY_ENVIRONMENT
	if ( d.y < 0.0 ) {
		// Below the horizon the lit ground, hazy in the distance
		c = mix( uGround, fogDirColor( d ), exp( d.y * 14.0 ) * 0.75 );
	} else
	#endif
	{
		vec3 haze = fogDirColor( vec3( d.x, max( d.y, 0.0 ), d.z ) );
		vec3 air = skyTable( vec3( d.x, max( d.y, 0.0 ), d.z ) );
		c = air;
		float toSun = dot( d, uSunPlace );
		#ifndef SKY_SIMPLE
		vec4 cloud = clouds( d, uSunDir, air );
		vec2 inner = 0.5 - mod( floor( gl_FragCoord.xy ), 2.0 );
		cloud += dFdx( cloud ) * inner.x + dFdy( cloud ) * inner.y;
		if ( uNight > 0.0 ) {
			c += stars( d ) * uNight * smoothstep( 0.02, 0.3, d.y );
			// The moon with its seas
			float toMoon = dot( d, uMoonPlace );
			float disc = smoothstep( 0.99990, 0.99992, toMoon );
			vec3 side = normalize( cross( uMoonPlace, vec3( 0.0, 1.0, 0.0 ) ) );
			vec2 face = vec2( dot( d, side ), dot( d, cross( side, uMoonPlace ) ) ) * 34.0;
			float seas = texture2D( uCloudNoise, face * 0.23 + 0.6 ).a;
			c = mix( c, uMoonDisc * ( 0.55 + 0.6 * smoothstep( 0.35, 0.6, seas ) ), disc );
			c += uMoonDisc * ( pow( max( toMoon, 0.0 ), 900.0 ) * 0.05 + pow( max( toMoon, 0.0 ), 60.0 ) * 0.008 );
		}
		#endif
		#ifndef SKY_ENVIRONMENT
		// The disc (a little larger than life) and the glare right around it
		c += uSunDisc * ( smoothstep( 0.999945, 0.999965, toSun ) * 7.0 + pow( max( toSun, 0.0 ), 2200.0 ) * 0.35 );
		#endif
		#ifndef SKY_SIMPLE
		c = c * cloud.a + cloud.rgb;
		#endif
		// The horizon is the haze the world fades into
		c = mix( haze, c, smoothstep( 0.0, 0.055, d.y ) );
		#ifdef SKY_ENVIRONMENT
		// In the open, walls and trees send warm light into the shade; the
		// bare sky alone would turn it deep blue, and red clouds the whole
		// evening red: the eye goes along with the light
		c = mix( c, uWhite * dot( c, vec3( 0.2126, 0.7152, 0.0722 ) ), uNeutral ) * uShade;
		#endif
	}
	gl_FragColor = vec4( c, 1.0 );
	#include <tonemapping_fragment>
	#include <colorspace_fragment>
}`;

// --- Cloud noise ------------------------------------------------------------------

export const FULLSCREEN_VERTEX = /* glsl */`
varying vec2 vUv;
void main() {
	vUv = uv;
	gl_Position = vec4( position.xy, 0.0, 1.0 );
}`;

// Tileable noise, drawn once: R billows (cumulus), G fine billows, B combed
// streaks (cirrus), A large soft fields
export const CLOUD_NOISE_FRAGMENT = /* glsl */`
varying vec2 vUv;
vec2 hash2( vec2 p, float period ) {
	p = mod( p, period );
	vec3 q = fract( vec3( p.xyx ) * vec3( 0.1031, 0.1030, 0.0973 ) + period * 0.0137 );
	q += dot( q, q.yzx + 33.33 );
	return fract( ( q.xx + q.yz ) * q.zy );
}
float gradientNoise( vec2 p, float period ) {
	vec2 i = floor( p ), f = fract( p );
	vec2 u = f * f * f * ( f * ( f * 6.0 - 15.0 ) + 10.0 );
	float a = dot( hash2( i, period ) * 2.0 - 1.0, f );
	float b = dot( hash2( i + vec2( 1.0, 0.0 ), period ) * 2.0 - 1.0, f - vec2( 1.0, 0.0 ) );
	float c = dot( hash2( i + vec2( 0.0, 1.0 ), period ) * 2.0 - 1.0, f - vec2( 0.0, 1.0 ) );
	float d = dot( hash2( i + 1.0, period ) * 2.0 - 1.0, f - 1.0 );
	return mix( mix( a, b, u.x ), mix( c, d, u.x ), u.y );
}
float cells( vec2 p, float period ) {
	vec2 i = floor( p ), f = fract( p );
	float nearest = 1.0;
	for ( int y = -1; y <= 1; y ++ ) for ( int x = -1; x <= 1; x ++ ) {
		vec2 o = vec2( float( x ), float( y ) );
		vec2 r = o + hash2( i + o, period ) - f;
		nearest = min( nearest, dot( r, r ) );
	}
	return sqrt( nearest );
}
float fbm( vec2 p, float period, int octaves ) {
	float sum = 0.0, weight = 0.5;
	for ( int i = 0; i < 6; i ++ ) {
		if ( i >= octaves ) break;
		sum += weight * gradientNoise( p * period, period );
		period *= 2.0;
		weight *= 0.5;
	}
	return sum;
}
float billows( vec2 p, float period ) {
	float sum = ( 1.0 - cells( p * period, period ) ) * 0.55;
	sum += ( 1.0 - cells( p * period * 2.0, period * 2.0 ) ) * 0.27;
	sum += ( 1.0 - cells( p * period * 4.0, period * 4.0 ) ) * 0.18;
	return sum;
}
void main() {
	vec2 p = vUv;
	float soft = clamp( 0.5 + fbm( p, 5.0, 5 ) * 0.95, 0.0, 1.0 );
	float puff = billows( p + fbm( p + 0.3, 6.0, 3 ) * 0.03, 9.0 );
	// Billows carve the soft fields (Perlin-Worley)
	float r = clamp( ( soft - ( 1.0 - puff ) * 0.42 ) / 0.62 + 0.12, 0.0, 1.0 );
	float g = billows( p, 16.0 );
	vec2 comb = vec2( p.x, p.y + fbm( p, 3.0, 3 ) * 0.10 );
	float b = clamp( 0.5 + fbm( comb * vec2( 1.0, 3.0 ), 4.0, 6 ) * 1.05 + gradientNoise( comb * vec2( 6.0, 54.0 ), 6.0 ) * 0.10, 0.0, 1.0 );
	float a = clamp( 0.5 + fbm( p + 0.61, 3.0, 4 ) * 1.15, 0.0, 1.0 );
	gl_FragColor = vec4( r, g, b, a );
}`;
