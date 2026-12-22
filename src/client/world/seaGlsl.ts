// The water in GLSL (sea.ts puts it into the materials): a flat plane whose
// normal is the sum of waves from several directions. A wave too short for
// a pixel leaves the normal and widens the highlight instead, so the sun's
// path on the far sea is a smooth band and never a pattern.

interface Wave {
    // Wavelength (m), slope (height over length), degrees off the main direction
    length: number;
    slope: number;
    turn: number;
}

// Swell, wind waves on it, ripples
const WAVES: readonly Wave[] = [
    { length: 41, slope: 0.034, turn: -8 },
    { length: 27, slope: 0.036, turn: 21 },
    { length: 17.3, slope: 0.042, turn: -34 },
    { length: 10.9, slope: 0.05, turn: 12 },
    { length: 6.7, slope: 0.056, turn: 47 },
    { length: 4.3, slope: 0.06, turn: -23 },
    { length: 2.7, slope: 0.064, turn: -61 },
    { length: 1.7, slope: 0.066, turn: 33 },
    { length: 1.05, slope: 0.066, turn: 74 },
    { length: 0.64, slope: 0.062, turn: -12 },
    { length: 0.41, slope: 0.056, turn: -83 }
];
// Phones take every other one, a little steeper
const LEAN_WAVES = WAVES.filter((_, i) => i % 2 === 0).map(wave => ({ ...wave, slope: wave.slope * 1.4 }));

/** The waves of a tier. */
export function seaWaves(lean: boolean): readonly Wave[] {
    return lean ? LEAN_WAVES : WAVES;
}

const f = (n: number) => (Number.isInteger(n) ? n.toFixed(1) : n.toPrecision(6));

/** Adds every wave to `seaSlope` (x, z) and its share too fine for a pixel to `seaLost` (slope variance). */
export function wavesGlsl(waves: readonly Wave[]): string {
    return waves.map(({ length, slope, turn }) => {
        const k = 2 * Math.PI / length, a = turn * Math.PI / 180;
        // Deep water: long waves run faster
        const speed = Math.sqrt(9.81 * k);
        return `	seaWave( p, vec2( ${f(Math.cos(a))}, ${f(Math.sin(a))} ), ${f(k)}, ${f(speed)}, ${f(slope)} );`;
    }).join('\n');
}

export const SEA_DECL = (waves: readonly Wave[]) => /* glsl */`
uniform sampler2D tFoam;
uniform vec3 uSeaShallow;
uniform vec3 uSeaDeep;
// Main direction of the waves (unit), their height, height of the surf
uniform vec4 uSeaWaves;
float seaFoam = 0.0;
float seaRough = 0.1;
vec2 seaSlope = vec2( 0.0 );
float seaLost = 0.0;
float seaCrest = 0.0;
vec2 seaDx, seaDy;
void seaWave( vec2 p, vec2 turn, float k, float speed, float slope ) {
	vec2 dir = vec2( uSeaWaves.x * turn.x - uSeaWaves.y * turn.y, uSeaWaves.x * turn.y + uSeaWaves.y * turn.x );
	// Phase from one pixel to the next: from half a wave on it is noise
	float step = ( abs( dot( seaDx, dir ) ) + abs( dot( seaDy, dir ) ) ) * k;
	float seen = 1.0 - smoothstep( 0.7, 2.4, step );
	float phase = dot( p, dir ) * k - uTime * speed;
	// Sharper crests, flat troughs
	float crest = exp( sin( phase ) - 1.0 );
	float g = slope * uSeaWaves.z;
	seaSlope += dir * ( cos( phase ) * crest * 2.1 * g * seen );
	seaCrest += ( crest - 0.47 ) * g * seen;
	seaLost += g * g * 0.62 * ( 1.0 - seen * seen );
}
void seaSurface( vec2 p ) {
${wavesGlsl(waves)}
}
// Foam of a density 0..1 at p: a net that closes to a sheet
float seaLace( vec2 p, float density, float soft ) {
	vec2 lace = texture2D( tFoam, p ).rg;
	return clamp( ( lace.r - 1.0 + density ) / soft + 0.5 * density, 0.0, 1.0 ) * mix( lace.g, 0.8, soft );
}`;

export const SEA_COLOR = /* glsl */`
	{
		vec2 p = vWPos.xz;
		vec3 toEye = cameraPosition - vWPos;
		float d = length( toEye );
		toEye /= d;
		seaDx = dFdx( p );
		seaDy = dFdy( p );
		vec4 slow = texture2D( uNoise, p / 210.0 + uTime * 0.0013 );
		vec4 mid = texture2D( uNoise, p / 47.0 - uTime * 0.004 );
		// Gusts roughen the water in patches; the waves are bent a little,
		// so their sum never shows a grid
		seaSurface( p + ( mid.rg - 0.46 ) * 6.0 + ( slow.gb - 0.49 ) * 24.0 );
		float gust = mix( 0.62, 1.35, smoothstep( 0.25, 0.7, slow.r * 0.7 + mid.g * 0.3 ) );
		seaSlope *= gust;
		seaLost *= gust * gust;

		// The wash: the edge of the water runs up and down the beach
		float ground = groundAt( p );
		float surge = uTime * 0.62 + slow.g * 9.0 + mid.r * 3.0;
		float wash = uSeaWaves.w * ( 0.07 + 0.07 * sin( surge ) );
		float depth = vWPos.y - ground - wash;
		float shore = max( 0.0, depth );
		// Waves flatten where it is shallow
		float calm = smoothstep( 0.0, 0.9, shore );
		seaSlope *= mix( 0.25, 1.0, calm );

		// Breakers follow the depth lines inwards; behind the front the foam
		// thins out to a net
		float set = shore / 0.56 + uTime * 0.14 + ( slow.b - 0.49 ) * 4.0 + ( mid.g - 0.485 ) * 1.1;
		float back = fract( set );
		float height = smoothstep( 1.2, 0.6, shore + ( slow.r - 0.44 ) * 1.6 ) * smoothstep( 0.02, 0.25, shore );
		float surf = height * pow( 1.0 - back, 4.0 ) * smoothstep( 0.0, 0.05, back ) * uSeaWaves.w;
		float edge = ( 1.0 - smoothstep( 0.0, 0.2, shore ) ) * ( 0.45 + 0.4 * cos( surge ) ) * uSeaWaves.w;
		float drift = smoothstep( 1.6, 0.2, shore ) * 0.17 * smoothstep( 0.45, 0.75, mid.b ) * uSeaWaves.w;
		float density = clamp( surf * 1.15 + edge + drift, 0.0, 0.96 );
		float soft = mix( 0.16, 1.0, smoothstep( 20.0, 170.0, d ) );
		vec2 foamAt = p + seaSlope * 0.6;
		seaFoam = density < 0.015 ? 0.0 : max( seaLace( foamAt / 5.3 + uTime * vec2( 0.006, 0.003 ), density, soft ), 0.8 * seaLace( foamAt.yx / 2.1 - uTime * 0.008, density * 0.7, soft ) );
		// The steep front of a breaker
		seaSlope -= normalize( uSeaWaves.xy ) * height * 0.35 * smoothstep( 0.86, 0.98, back );

		// Body colour: water takes the red first; sand shines through in the
		// shallows, light through the crests
		vec3 clear = exp( -shore * vec3( 0.62, 0.2, 0.24 ) );
		vec3 body = uSeaDeep + uSeaShallow * clear;
		float glow = pow( max( 0.0, dot( -toEye, normalize( uSunDir * vec3( 1.0, 0.25, 1.0 ) ) ) ), 3.0 );
		body += uSeaShallow * ( max( 0.0, seaCrest ) * ( 2.0 + 9.0 * glow ) + height * smoothstep( 0.75, 0.98, back ) * 0.5 );
		diffuseColor.rgb = mix( body, vec3( 0.74, 0.77, 0.76 ), seaFoam );

		// From below an angle only the sides of the waves that face the
		// camera are seen: the far sea does not turn into a mirror
		float flat_ = 1.0 - clamp( toEye.y * 3.5, 0.0, 1.0 );
		vec2 towards = normalize( toEye.xz + 1e-5 );
		seaSlope -= towards * sqrt( seaLost ) * ( 0.35 + 1.0 * flat_ );
		seaRough = pow( 0.0004 + 2.0 * seaLost, 0.25 );

		float facing = max( 0.0, dot( toEye, normalize( vec3( -seaSlope.x, 1.0, -seaSlope.y ) ) ) );
		float mirror = 0.02 + 0.98 * pow( 1.0 - facing, 5.0 );
		float body_ = 1.0 - exp( -shore * 0.9 / max( 0.3, toEye.y ) );
		diffuseColor.a = ( 1.0 - ( 1.0 - body_ ) * ( 1.0 - mirror ) * ( 1.0 - seaFoam ) ) * smoothstep( 0.0, 0.05, depth );
	}`;

export const SEA_NORMAL = 'normal = normalize( ( viewMatrix * vec4( normalize( vec3( -seaSlope.x, 1.0, -seaSlope.y ) ), 0.0 ) ).xyz );';
