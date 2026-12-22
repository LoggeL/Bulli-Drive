// GLSL of the post-processing passes (pipeline.ts). All of them work on the
// scene's linear HDR image and its depth; only OUTPUT writes display colors.

export const PASS_VERTEX = /* glsl */`
varying vec2 vUv;
void main() {
	vUv = uv;
	gl_Position = vec4( position.xy, 0.0, 1.0 );
}`;

// View space from depth, for any projection matrix (the menu shifts it)
const VIEW_POSITION = /* glsl */`
uniform highp sampler2D tDepth;
uniform mat4 uProjection;
uniform mat4 uProjectionInverse;

float viewZ( float depth ) {
	// Perspective only: z' = ( P22 z + P32 ) / -z
	return -uProjection[ 3 ][ 2 ] / ( depth * 2.0 - 1.0 + uProjection[ 2 ][ 2 ] );
}
vec3 viewPosition( vec2 uv, float z ) {
	vec2 ndc = uv * 2.0 - 1.0;
	return vec3( ( ndc.x + uProjection[ 2 ][ 0 ] ) / uProjection[ 0 ][ 0 ], ( ndc.y + uProjection[ 2 ][ 1 ] ) / uProjection[ 1 ][ 1 ], -1.0 ) * -z;
}
`;

/**
 * Ambient occlusion: ground truth AO (Jimenez et al. 2016), two slices of
 * eight samples per pixel at reduced resolution, the noise a 4 x 4 tile that
 * AO_BLUR takes out again. r: visibility, g: distance along the view.
 */
export const AO_FRAGMENT = /* glsl */`
varying vec2 vUv;
uniform vec2 uTexel;
uniform float uRadius;
uniform float uPixelsPerMeter;
uniform vec2 uFade;
uniform vec2 uDepthSize;
${VIEW_POSITION}
const float PI = 3.14159265;

// Position at the middle of the depth texel a point falls into: the depth
// there belongs to that place only, anything else shows as stripes
vec3 viewPositionAt( vec2 uv ) {
	uv = ( floor( uv * uDepthSize ) + 0.5 ) / uDepthSize;
	return viewPosition( uv, viewZ( texture2D( tDepth, uv ).r ) );
}

void main() {
	vec2 at = ( floor( vUv * uDepthSize - 0.25 ) + 0.5 ) / uDepthSize;
	float depth = texture2D( tDepth, at ).r;
	float z = viewZ( depth );
	float fade = 1.0 - smoothstep( uFade.x, uFade.y, -z );
	if ( depth >= 1.0 || fade <= 0.0 ) {
		gl_FragColor = vec4( 1.0, -z, 0.0, 1.0 );
		return;
	}
	vec3 p = viewPosition( at, z );
	// Normal from the depth of the nearer neighbor on each axis
	vec3 l = viewPositionAt( at - vec2( uTexel.x, 0.0 ) ), r = viewPositionAt( at + vec2( uTexel.x, 0.0 ) );
	vec3 b = viewPositionAt( at - vec2( 0.0, uTexel.y ) ), t = viewPositionAt( at + vec2( 0.0, uTexel.y ) );
	vec3 dx = abs( l.z - p.z ) < abs( r.z - p.z ) ? p - l : r - p;
	vec3 dy = abs( b.z - p.z ) < abs( t.z - p.z ) ? p - b : t - p;
	vec3 n = normalize( cross( dx, dy ) );
	vec3 v = normalize( -p );
	// Depth is a step function: lift the point off its own surface
	p += n * ( 0.006 - z * 0.0012 );

	// Close up the radius would span half the picture: fewer pixels, less reach
	float reach = min( uRadius * uPixelsPerMeter / -z, 90.0 );
	float radius = reach * -z / uPixelsPerMeter;
	vec2 cell = mod( floor( gl_FragCoord.xy ), 4.0 );
	float turn = fract( ( cell.x + cell.y * 4.0 ) * 0.4375 + cell.y * 0.1875 );
	float jitter = fract( cell.x * 0.75 + cell.y * 0.3125 + 0.125 );
	float visible = 0.0;
	for ( int slice = 0; slice < AO_SLICES; slice ++ ) {
		float phi = ( float( slice ) + turn ) * PI / float( AO_SLICES );
		vec2 omega = vec2( cos( phi ), sin( phi ) );
		vec3 direction = vec3( omega, 0.0 );
		vec3 axis = normalize( cross( direction, v ) );
		vec3 projected = n - axis * dot( n, axis );
		float weight = length( projected );
		float cosN = clamp( dot( projected, v ) / max( weight, 1e-4 ), 0.0, 1.0 );
		float gamma = sign( dot( direction - v * dot( direction, v ), projected ) ) * acos( cosN );
		vec2 low = vec2( cos( gamma + PI * 0.5 ), cos( gamma - PI * 0.5 ) );
		vec2 horizon = low;
		for ( int i = 0; i < AO_STEPS; i ++ ) {
			float s = ( float( i ) + jitter ) / float( AO_STEPS );
			vec2 offset = omega * ( s * s * reach + 1.0 ) * uTexel;
			vec3 a = viewPositionAt( at + offset ) - p, c = viewPositionAt( at - offset ) - p;
			float la = length( a ), lc = length( c );
			horizon.x = max( horizon.x, mix( low.x, dot( a, v ) / la, clamp( 2.0 - 2.0 * la / radius, 0.0, 1.0 ) ) );
			horizon.y = max( horizon.y, mix( low.y, dot( c, v ) / lc, clamp( 2.0 - 2.0 * lc / radius, 0.0, 1.0 ) ) );
		}
		float h0 = -acos( clamp( horizon.y, -1.0, 1.0 ) ), h1 = acos( clamp( horizon.x, -1.0, 1.0 ) );
		float sinN = sin( gamma );
		visible += weight * 0.25 * ( 2.0 * cosN + 2.0 * ( h0 + h1 ) * sinN - cos( 2.0 * h0 - gamma ) - cos( 2.0 * h1 - gamma ) );
	}
	visible = clamp( visible / float( AO_SLICES ), 0.0, 1.0 );
	gl_FragColor = vec4( mix( 1.0, visible, fade ), -z, 0.0, 1.0 );
}`;

/** One 4 x 4 box over the noise tile, held back at edges in depth. */
export const AO_BLUR_FRAGMENT = /* glsl */`
varying vec2 vUv;
uniform sampler2D tAo;
uniform vec2 uTexel;
void main() {
	vec2 middle = texture2D( tAo, vUv ).rg;
	float sum = 0.0, weights = 0.0;
	for ( int y = 0; y < 4; y ++ ) for ( int x = 0; x < 4; x ++ ) {
		vec2 s = texture2D( tAo, vUv + ( vec2( float( x ), float( y ) ) - 1.5 ) * uTexel ).rg;
		float w = exp( -abs( s.g - middle.g ) / ( 0.06 + middle.g * 0.02 ) ) + 1e-4;
		sum += s.r * w;
		weights += w;
	}
	gl_FragColor = vec4( sum / weights, middle.g, 0.0, 1.0 );
}`;

/** First step of the bloom: only what is brighter than sunlit white paint. */
export const BLOOM_THRESHOLD_FRAGMENT = /* glsl */`
varying vec2 vUv;
uniform sampler2D tColor;
uniform vec2 uTexel;
uniform float uThreshold;
vec4 bright( vec2 uv ) {
	vec3 c = min( texture2D( tColor, uv ).rgb, vec3( 24.0 ) );
	float peak = max( c.r, max( c.g, c.b ) );
	float over = max( peak - uThreshold, 0.0 );
	c *= over * over / ( over + 0.5 ) / max( peak, 1e-4 );
	// Single sparkling pixels count for less (Karis), or they flicker
	float w = 1.0 / ( 1.0 + max( c.r, max( c.g, c.b ) ) );
	return vec4( c * w, w );
}
void main() {
	vec4 sum = bright( vUv + uTexel * vec2( -1.0, -1.0 ) ) + bright( vUv + uTexel * vec2( 1.0, -1.0 ) )
		+ bright( vUv + uTexel * vec2( -1.0, 1.0 ) ) + bright( vUv + uTexel * vec2( 1.0, 1.0 ) );
	gl_FragColor = vec4( sum.rgb / sum.a, 1.0 );
}`;

export const BLOOM_DOWN_FRAGMENT = /* glsl */`
varying vec2 vUv;
uniform sampler2D tColor;
uniform vec2 uTexel;
void main() {
	vec3 c = texture2D( tColor, vUv ).rgb * 4.0;
	c += texture2D( tColor, vUv + uTexel * vec2( -1.0, -1.0 ) ).rgb + texture2D( tColor, vUv + uTexel * vec2( 1.0, -1.0 ) ).rgb;
	c += texture2D( tColor, vUv + uTexel * vec2( -1.0, 1.0 ) ).rgb + texture2D( tColor, vUv + uTexel * vec2( 1.0, 1.0 ) ).rgb;
	gl_FragColor = vec4( c * 0.125, 1.0 );
}`;

// Added onto the next larger step (blending)
export const BLOOM_UP_FRAGMENT = /* glsl */`
varying vec2 vUv;
uniform sampler2D tColor;
uniform vec2 uTexel;
uniform float uSpread;
void main() {
	vec3 c = ( texture2D( tColor, vUv + uTexel * vec2( -0.5, -0.5 ) ).rgb + texture2D( tColor, vUv + uTexel * vec2( 0.5, -0.5 ) ).rgb
		+ texture2D( tColor, vUv + uTexel * vec2( -0.5, 0.5 ) ).rgb + texture2D( tColor, vUv + uTexel * vec2( 0.5, 0.5 ) ).rgb ) * 0.125;
	c += ( texture2D( tColor, vUv + uTexel * vec2( -1.0, 0.0 ) ).rgb + texture2D( tColor, vUv + uTexel * vec2( 1.0, 0.0 ) ).rgb
		+ texture2D( tColor, vUv + uTexel * vec2( 0.0, -1.0 ) ).rgb + texture2D( tColor, vUv + uTexel * vec2( 0.0, 1.0 ) ).rgb ) * 0.125;
	gl_FragColor = vec4( c * uSpread, 1.0 );
}`;

/**
 * The picture: ambient occlusion on the scene, motion blur, bloom, vignette,
 * then the same tone curve and color space as the direct path (look.ts
 * patches the chunk), and a little noise against bands in the sky.
 */
export const OUTPUT_FRAGMENT = /* glsl */`
varying vec2 vUv;
uniform sampler2D tColor;
uniform sampler2D tAo;
uniform vec2 uAoSize;
uniform float uAoStrength;
uniform sampler2D tBloom;
uniform float uBloom;
uniform float uVignette;
uniform float uFrame;
uniform float uBlur;
uniform mat4 uToPrevious;
uniform mat4 uToCar;
uniform vec3 uCarSize;
uniform float uAspect;
${VIEW_POSITION}

float noise( vec2 p ) {
	return fract( 52.9829189 * fract( dot( p, vec2( 0.06711056, 0.00583715 ) ) ) );
}

float occlusion( vec2 uv, float distance ) {
	// The four AO texels around the pixel, those at its own depth first
	vec2 at = uv * uAoSize - 0.5;
	vec2 base = floor( at ), f = at - base;
	float sum = 0.0, weights = 0.0;
	for ( int i = 0; i < 4; i ++ ) {
		vec2 corner = vec2( i == 1 || i == 3 ? 1.0 : 0.0, i > 1 ? 1.0 : 0.0 );
		vec2 s = texture2D( tAo, ( base + corner + 0.5 ) / uAoSize ).rg;
		vec2 w2 = mix( 1.0 - f, f, corner );
		float w = ( w2.x * w2.y + 0.02 ) / ( 0.02 + abs( s.g - distance ) / ( 0.1 + 0.03 * distance ) );
		sum += s.r * w;
		weights += w;
	}
	return sum / weights;
}

vec3 scene( vec2 uv, float distance ) {
	vec3 c = texture2D( tColor, uv ).rgb;
	if ( uAoStrength > 0.0 ) {
		float ao = occlusion( uv, distance );
		// It dims the light of the sky, not the sun's: bright surfaces are sunlit
		float lit = smoothstep( 0.12, 0.9, dot( c, vec3( 0.2126, 0.7152, 0.0722 ) ) );
		ao = mix( 1.0, ao, uAoStrength * mix( 1.0, 0.45, lit ) );
		// Light that bounces in a corner takes the color of its walls
		vec3 tint = c / max( max( c.r, max( c.g, c.b ) ), 1e-4 );
		c *= mix( vec3( ao ), vec3( 1.0 ), ( 1.0 - ao ) * 0.3 * tint );
	}
	return c;
}

// 0 on the own car, which moves with the camera, 1 a little away from it
float offCar( vec3 view ) {
	vec3 q = abs( ( uToCar * vec4( view, 1.0 ) ).xyz ) - uCarSize;
	return smoothstep( 0.05, 1.2, length( max( q, 0.0 ) ) );
}

void main() {
	float depth = texture2D( tDepth, vUv ).r;
	float z = viewZ( depth );
	vec3 color = scene( vUv, -z );
	float dither = noise( gl_FragCoord.xy + mod( uFrame, 8.0 ) * 5.588238 );

	if ( uBlur > 0.0 ) {
		// Where this point of the world was in the last frame
		vec3 view = viewPosition( vUv, max( z, -400.0 ) );
		vec4 before = uToPrevious * vec4( view, 1.0 );
		vec2 velocity = before.w > 0.1 ? ( vUv - ( before.xy / before.w * 0.5 + 0.5 ) ) * uBlur : vec2( 0.0 );
		velocity *= offCar( view );
		float reach = length( velocity * vec2( uAspect, 1.0 ) );
		velocity *= min( 1.0, 0.035 / max( reach, 1e-5 ) );
		if ( reach > 0.0012 ) {
			float weights = 1.0;
			for ( int i = 0; i < 7; i ++ ) {
				vec2 uv = vUv + velocity * ( ( float( i ) + dither ) / 7.0 - 0.5 );
				float sz = viewZ( texture2D( tDepth, uv ).r );
				float w = offCar( viewPosition( uv, max( sz, -400.0 ) ) );
				color += min( texture2D( tColor, uv ).rgb, vec3( 24.0 ) ) * w;
				weights += w;
			}
			color /= weights;
		}
	}

	color += texture2D( tBloom, vUv ).rgb * uBloom;
	vec2 off = ( vUv - 0.5 ) * vec2( mix( 1.0, uAspect, 0.5 ), 1.0 );
	color *= 1.0 - uVignette * smoothstep( 0.12, 0.85, dot( off, off ) * 2.0 );
	// A little below zero is a colour purer than sRGB (the red lenses of the
	// cars, assets/carMaterials.ts); the tone curve brings it back into range
	gl_FragColor = vec4( max( color, vec3( - 0.2 ) ), 1.0 );
	#include <tonemapping_fragment>
	#include <colorspace_fragment>
	gl_FragColor.rgb += ( dither - 0.5 ) / 255.0;
	#ifdef SHOW_OCCLUSION
	gl_FragColor.rgb = vec3( occlusion( vUv, -z ) );
	#endif
}`;
