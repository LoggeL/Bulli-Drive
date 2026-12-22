import { ROAD_FLAG, WEAR_STEPS } from './roadGeometry.js';

// The looks of the roads in GLSL (roads.ts puts them into the materials):
// albedo near the measured values of the real surfaces (asphalt 0.08 to
// 0.14, concrete about 0.35), so they hold up in any light. Names used from
// elsewhere: groundGlsl.ts (the ground's layers, soil and gravel) and
// materials.ts (uNoise, vWPos).
//
// Channels of the world noise average about 0.44, 0.49, 0.49 with a spread
// of 0.17; alpha is high in contrast, mean 0.3.

// Far away the terrain rings are coarser than the ground under a road; the
// road rises a little with the distance so the ground never pokes through
// (m per m beyond ROAD_LIFT_FROM)
export const ROAD_DISTANCE_LIFT = 0.0025;
export const ROAD_LIFT_FROM = 40;

export const ROAD_VERTEX_DECL = 'attribute vec4 roadA;\nattribute vec4 roadB;\nuniform float uRoadTexScale;\nvarying vec2 vRoad;\nvarying vec4 vRoadA;\nvarying vec4 vRoadB;\nvarying float vRoadWall;';

// World-space texture coordinates of the tiling maps (uRoadTexScale: repeats
// per metre, a uniform so the layers can share their shader program)
export function worldUvVertex(): string {
    const s = 'uRoadTexScale';
    return /* glsl */`
	vRoad = uv;
	vRoadA = roadA;
	vRoadB = roadB;
	vRoadWall = abs( objectNormal.y ) < 0.5 ? 1.0 : 0.0;
	{
		vec3 roadW = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;
		transformed.y += max( 0.0, length( roadW - cameraPosition ) - ${ROAD_LIFT_FROM.toFixed(1)} ) * ${ROAD_DISTANCE_LIFT};
		// Horizontal faces map the ground plane; vertical faces (curbs, quay walls,
		// retaining walls) pick dominant horizontal axis to avoid diagonal UV stretch
		vec2 roadTex = abs( objectNormal.y ) > 0.5
			? roadW.xz * ${s}
			: vec2( abs( objectNormal.x ) > abs( objectNormal.z ) ? roadW.z : roadW.x, roadW.y ) * ${s};
		#ifdef USE_MAP
		vMapUv = roadTex;
		#endif
		#ifdef USE_NORMALMAP
		vNormalMapUv = roadTex;
		#endif
		#ifdef USE_AOMAP
		vAoMapUv = roadTex;
		#endif
		#ifdef USE_ROUGHNESSMAP
		vRoughnessMapUv = roadTex;
		#endif
	}`;
}


// The varyings and the painted markings: all the software tier needs
export const ROAD_MARKINGS_DECL = /* glsl */`
varying vec2 vRoad;
varying vec4 vRoadA;
varying vec4 vRoadB;
varying float vRoadWall;
float paintMask = 0.0;
float roadLine( float d, float w ) {
	float fw = fwidth( d ) * 0.75 + 1e-4;
	return 1.0 - smoothstep( w * 0.5 - fw, w * 0.5 + fw, abs( d ) );
}
float roadDash( float s, float on, float period ) {
	float m = mod( s, period );
	float fw = fwidth( s ) + 1e-4;
	return smoothstep( 0.0, fw, m ) * ( 1.0 - smoothstep( on - fw, on + fw, m ) );
}
// Paint of the road markings: 0 none, else the mask; yellow in paintYellow
float paintYellow = 0.0;
void roadMarkings() {
	float across = vRoad.x, along = vRoad.y, a = abs( across );
	float hw = vRoadB.x;
	if ( mod( vRoadA.w, 16.0 ) >= 7.5 ) {
		// A lot: stalls along both long sides (u along, v inwards), from
		// 1.4 m inside the rim (the arena's fence stands 0.5 m inside it)
		float u = vRoad.x, v = vRoad.y, depth = vRoadB.x, len = vRoadB.w;
		float row = min( v, depth - v );
		float inside = step( 2.5, u ) * step( u, len - 2.5 );
		float stall = roadLine( mod( u + 1.35, 2.7 ) - 1.35, 0.12 ) * step( 1.4, row ) * step( row, 6.2 );
		paintMask = max( paintMask, inside * max( stall, roadLine( row - 6.2, 0.12 ) ) );
		return;
	}
	if ( vRoadA.x < -0.5 || a > 50.0 ) return;
	float fromStart = along - vRoadB.z, toEnd = vRoadB.w - along;
	float startCode = mod( vRoadB.y, 4.0 ), endCode = floor( vRoadB.y / 4.0 + 0.01 );
	// Near an end: crosswalk (1 to 4 m) and stop line behind it
	float zoneStart = startCode >= 2.0 ? 5.2 : ( startCode >= 1.0 ? 1.8 : 0.0 );
	float zoneEnd = endCode >= 2.0 ? 5.2 : ( endCode >= 1.0 ? 1.8 : 0.0 );
	float lines = step( zoneStart, fromStart ) * step( zoneEnd, toEnd );
	float inRoad = step( a, hw - 0.15 );
	for ( int e = 0; e < 2; e++ ) {
		float code = e == 0 ? startCode : endCode;
		float d = e == 0 ? fromStart : toEnd;
		// Traffic arriving at this end drives on the right: at the end on the
		// right of the edge (across < 0), at the start on its left
		float approach = e == 0 ? step( 0.0, across ) : step( across, 0.0 );
		if ( code >= 2.0 ) {
			float bars = roadLine( mod( across + hw, 1.1 ) - 0.55, 0.55 );
			paintMask = max( paintMask, bars * step( 1.0, d ) * step( d, 4.0 ) * inRoad );
			paintMask = max( paintMask, roadLine( d - 4.8, 0.4 ) * approach * inRoad );
		} else if ( code >= 1.0 ) {
			paintMask = max( paintMask, roadLine( d - 1.2, 0.4 ) * approach * inRoad );
		}
	}
	float centre = vRoadA.x;
	float mask = 0.0, yellow = 0.0;
	if ( centre > 0.5 && centre < 1.5 ) mask = roadLine( across, 0.12 ) * roadDash( along, 3.0, 9.0 );
	else if ( centre > 1.5 && centre < 2.5 ) { mask = roadLine( across, 0.12 ) * roadDash( along, 3.0, 9.0 ); yellow = mask; }
	else if ( centre > 2.5 && centre < 3.5 ) { mask = roadLine( across, 0.12 ); yellow = mask; }
	else if ( centre > 4.5 ) mask = roadLine( across, 0.12 );
	else if ( centre > 3.5 ) { mask = max( roadLine( across - 0.14, 0.1 ), roadLine( across + 0.14, 0.1 ) ); yellow = mask; }
	// Lane lines: lanes forward on the right half, backward on the left
	float lanes = across < 0.0 ? vRoadA.y : vRoadA.z;
	if ( lanes > 1.5 ) {
		float w = hw / lanes;
		float k = floor( a / w + 0.5 );
		if ( k >= 1.0 && k < lanes ) mask = max( mask, roadLine( a - k * w, 0.12 ) * roadDash( along, 3.0, 9.0 ) );
	}
	float flags = vRoadA.w;
	if ( mod( flags, 2.0 ) >= 1.0 ) mask = max( mask, roadLine( a - ( hw - 0.3 ), 0.12 ) );
	if ( mod( flags, 4.0 ) >= 2.0 ) {
		// Parallel parking: a line 2.2 m from the curb, ticks every 6.7 m
		mask = max( mask, roadLine( a - ( hw - 2.2 ), 0.1 ) );
		mask = max( mask, roadLine( mod( along, 6.7 ) - 3.35, 0.1 ) * step( hw - 2.2, a ) * step( a, hw - 0.3 ) );
	}
	if ( mod( flags, 8.0 ) >= 4.0 ) {
		// Angled parking: stalls at 60 degrees against the curb
		float slanted = mod( along + ( hw - a ) * 0.58, 3.2 ) - 1.6;
		mask = max( mask, roadLine( slanted, 0.1 ) * step( hw - 2.6, a ) * step( a, hw - 0.3 ) );
	}
	paintMask = max( paintMask, mask * lines * inRoad );
	paintYellow = yellow * lines;
}`;

// Surface helpers of the full tiers. ROAD_LEAN: phones, one lookup per map
// where the desktop takes two
export const ROAD_SURFACE_DECL = /* glsl */`
uniform sampler2D tGrain;
uniform sampler2D tWear;
uniform sampler2D tLoose;
uniform vec3 uTrack;
float roadRough = 0.92;
// Tilt of the normal, world space (x, z)
vec2 roadTilt = vec2( 0.0 );
vec2 roadTurn( vec2 p ) {
	return vec2( 0.788 * p.x - 0.616 * p.y, 0.616 * p.x + 0.788 * p.y );
}
// A tiling map without visible repeats: slow noise k picks its offset and
// blends from one to the next
vec4 roadTile( sampler2D t, vec2 uv, float k ) {
	#ifdef ROAD_LEAN
	return texture2D( t, uv );
	#else
	float l = k * 9.0, i = floor( l );
	vec2 dx = dFdx( uv ), dy = dFdy( uv );
	return mix( textureGrad( t, uv + sin( vec2( 3.0, 7.0 ) * i ) * 3.7, dx, dy ), textureGrad( t, uv + sin( vec2( 3.0, 7.0 ) * ( i + 1.0 ) ) * 3.7, dx, dy ), smoothstep( 0.3, 0.7, l - i ) );
	#endif
}
float roadFlag( float bit ) {
	return step( bit, mod( vRoadA.w + 0.5, bit * 2.0 ) );
}
// 0 new .. 1 worn out
float roadAge() {
	return floor( mod( vRoadA.w + 0.5, ${(ROAD_FLAG.wear * (WEAR_STEPS + 1)).toFixed(1)} ) / ${ROAD_FLAG.wear.toFixed(1)} ) / ${WEAR_STEPS.toFixed(1)};
}`;

// Paint on top of the surface: chipped off the stones first, worn in the
// wheel tracks and in patches
const PAINT = /* glsl */`
		roadMarkings();
		{
			float lost = wheel * 0.3 + age * 0.34 + ( n9.b - 0.49 ) * 0.9 + ( n38.g - 0.485 ) * 0.5;
			paintMask *= 1.0 - smoothstep( 0.28, 0.62, lost + ( grain.r - 0.5 ) * 0.9 );
			paintMask *= 0.94 - 0.2 * age;
			vec3 paint = mix( vec3( 0.62, 0.61, 0.58 ), vec3( 0.6, 0.37, 0.055 ), paintYellow );
			road = mix( road, paint * mix( 0.78, 1.04, n3.g ), paintMask );
			roadRough = mix( roadRough, 0.62, paintMask );
			roadTilt *= 1.0 - 0.5 * paintMask;
		}`;

// Loose stones and earth from the verge over the edge of the roadway: the
// counterpart of the verge in terrain.ts, out of the same noise and colours
const EDGE = /* glsl */`
		{
			vec4 mask = texture( tGround, vec3( groundUv( p ), 2.0 ) );
			float town = smoothstep( 0.35, 0.65, texture( tGround, vec3( groundUv( p ), 3.0 ) ).g );
			float inside = -groundDistance( mask.r );
			float edge = ribbon ? max( vRoadB.x - a, inside - 1.2 ) : inside;
			float fray = groundFray( p );
			vec3 stone = uGravel * groundDetail( texture2D( tLoose, p / 1.9 ).rgb, vec3( 0.407, 0.285, 0.179 ) );
			float loose = 1.0 - smoothstep( -0.12, 0.4, edge + fray * 0.7 - ( grain.r - 0.5 ) * 0.8 );
			// Single stones further in
			loose = max( loose, smoothstep( 1.12, 1.4, stone.r / uGravel.r ) * ( 1.0 - smoothstep( 0.1, 1.5, edge + fray * 0.6 ) ) );
			float dust = 1.0 - smoothstep( 0.0, 1.7, edge + fray * 0.8 );
			float open = 1.0 - town;
			road = mix( road, uSoil * 0.85, dust * 0.34 * open );
			road = mix( road, mix( stone, uSoil * 1.1, smoothstep( 0.5, 0.7, n3.b ) * 0.6 ), loose * open );
			roadRough = mix( roadRough, 0.97, max( loose, dust * 0.6 ) * open );
		}`;

// Asphalt: a grey that differs from road to road and along them, stones
// close by, wheel tracks and the oil between them, repairs and fine cracks
// by age; gutters along kerbs, gravel over the edge without one
export const ASPHALT_COLOR = /* glsl */`
	{
		vec2 p = vWPos.xz;
		float a = abs( vRoad.x ), hw = vRoadB.x;
		bool ribbon = vRoadA.x > -0.5 && a < 50.0;
		float age = ribbon ? roadAge() : 0.45;
		float viewD = length( vWPos - cameraPosition );
		vec4 n3 = texture2D( uNoise, p / 2.7 );
		vec4 n9 = texture2D( uNoise, p / 9.0 );
		vec4 n38 = texture2D( uNoise, p / 38.0 + 0.21 );
		vec4 n190 = texture2D( uNoise, p / 190.0 + 0.4 );
		vec4 grain = roadTile( tGrain, p / 1.28, n9.r );
		float coarse = texture2D( tGrain, roadTurn( p ) / 6.1 ).r;
		float tone = mix( 0.076, 0.138, clamp( 0.12 + age * 0.62 + ( n190.r - 0.44 ) * 0.9 + ( n38.g - 0.485 ) * 0.5, 0.0, 1.0 ) );
		vec3 road = vec3( 1.0, 1.0, 0.985 ) * tone;
		road *= mix( 0.88, 1.12, n9.g ) * ( 0.72 + 0.56 * coarse );
		road *= mix( 1.0, grain.r * 2.0, 0.55 + 0.35 * age );
		roadTilt = ( grain.gb - 0.5 ) * ( 0.7 + 0.5 * age ) * ( 1.0 - smoothstep( 6.0, 40.0, viewD ) );

		// Repairs: darker, finer, with soft borders
		float repair = smoothstep( 0.35, 0.8, n38.a ) * smoothstep( 0.44, 0.6, n190.g );
		road *= 1.0 - 0.2 * repair;

		float wheel = 0.0;
		if ( ribbon ) {
			float lanes = max( 1.0, vRoad.x < 0.0 ? vRoadA.y : vRoadA.z );
			float w = hw / lanes;
			float c = ( floor( a / w ) + 0.5 ) * w;
			// Streaks along the road
			vec4 streak = texture2D( uNoise, vec2( vRoad.x / 2.6, vRoad.y / 88.0 ) );
			vec4 streak2 = texture2D( uNoise, vec2( vRoad.x / 5.3 + 0.4, vRoad.y / 21.0 ) );
			float t = abs( a - c ) - 0.78;
			wheel = exp( -t * t / 0.1 ) * ( 0.45 + 0.9 * streak.g );
			road *= 1.0 + ( 0.13 * age - 0.1 ) * wheel;
			roadRough -= 0.07 * wheel;
			roadTilt *= 1.0 - 0.45 * wheel;
			float q = ( a - c ) / 0.42;
			float oil = exp( -q * q ) * smoothstep( 0.3, 0.75, streak2.b * 0.6 + streak.r * 0.45 );
			road *= 1.0 - 0.27 * oil;
			roadRough -= 0.08 * oil;
			// Rubber where they brake for the junction
			float toEnd = min( vRoad.y - vRoadB.z + ( vRoad.x > 0.0 ? 0.0 : 400.0 ), vRoadB.w - vRoad.y + ( vRoad.x > 0.0 ? 400.0 : 0.0 ) );
			road *= 1.0 - 0.3 * wheel * ( 1.0 - smoothstep( 4.0, 26.0, toEnd ) ) * step( 0.5, vRoadB.y );
		}

		// Cracks: fine, rare on a new road; crazed only where it gives way;
		// stains
		vec4 worn = roadTile( tWear, p / 10.0, n38.r );
		float crack = worn.r * smoothstep( 0.45, 0.8, n38.b * 0.62 + age * 0.42 + n9.r * 0.12 );
		float crazed = worn.g * smoothstep( 0.72, 0.9, n38.r * 0.75 + age * 0.4 + n9.b * 0.25 );
		road *= 1.0 - 0.5 * crack - 0.36 * crazed;
		road *= mix( 1.0, 0.74, smoothstep( 0.62, 0.9, worn.b ) * smoothstep( 0.35, 0.7, n9.a ) );

		// The concrete gutter along a kerb, a joint every 3 m, dirt at the stone
		float kerb = ribbon ? roadFlag( vRoad.x > 0.0 ? ${ROAD_FLAG.kerbLeft.toFixed(1)} : ${ROAD_FLAG.kerbRight.toFixed(1)} ) : 0.0;
		float gutter = 0.0;
		if ( kerb > 0.5 ) {
			float fw = fwidth( a ) + 1e-4;
			gutter = smoothstep( hw - 0.46 - fw, hw - 0.46 + fw, a );
			vec3 pan = vec3( 0.265, 0.252, 0.23 ) * ( 0.7 + 0.6 * grain.r ) * mix( 0.8, 1.12, n3.r );
			pan *= 1.0 - 0.5 * roadLine( mod( vRoad.y, 3.05 ) - 1.52, 0.025 );
			pan *= 1.0 - 0.55 * smoothstep( hw - 0.2, hw - 0.02, a + ( n9.g - 0.49 ) * 0.25 );
			road = mix( road, pan, gutter * 0.92 );
			road *= 1.0 - 0.45 * roadLine( a - hw + 0.46, 0.03 );
			roadRough = mix( roadRough, 0.86, gutter );
			// Manholes in the lane
			float cell = floor( vRoad.y / 43.0 );
			float dice = fract( sin( cell * 12.99 + vRoadB.w * 0.37 ) * 4375.5 );
			vec2 lid = vec2( abs( vRoad.x - ( dice > 0.5 ? 1.0 : -1.0 ) * hw * 0.36 ), mod( vRoad.y, 43.0 ) - 12.0 - 18.0 * dice );
			float r = length( lid );
			float iron = 1.0 - smoothstep( 0.32 - fw, 0.32 + fw, r );
			float ring = roadLine( r - 0.4, 0.13 );
			vec2 tread = abs( fract( lid * 11.0 ) - 0.5 );
			road = mix( road, vec3( 0.062, 0.055, 0.05 ) * ( 0.75 + 0.5 * step( 0.25, max( tread.x, tread.y ) ) ), iron );
			road *= 1.0 - 0.35 * ring;
			roadRough = mix( roadRough, 0.55, iron );
		}
${PAINT}
		// Raised reflectors on a solid yellow centre line, one every 14.6 m (a
		// snow plough would tear them off the white one)
		if ( ribbon && vRoadA.x > 2.5 && vRoadA.x < 4.5 ) {
			vec2 dotD = abs( vec2( vRoad.x, mod( vRoad.y, 14.6 ) - 7.3 ) );
			float stud = 1.0 - smoothstep( 0.045, 0.06 + fwidth( vRoad.x ), max( dotD.x, dotD.y ) );
			road = mix( road, vec3( 0.75, 0.52, 0.12 ), stud * ( 1.0 - smoothstep( 30.0, 70.0, viewD ) ) );
			roadRough = mix( roadRough, 0.3, stud );
		}
${EDGE}
		diffuseColor.rgb = road;
	}`;

// Concrete (harbour, lots, quay walls, retaining walls): slabs with joints,
// stains and rain streaks down the vertical faces
export const CONCRETE_COLOR = /* glsl */`
	{
		vec2 p = vWPos.xz;
		float a = abs( vRoad.x );
		bool lot = mod( vRoadA.w, 16.0 ) > 7.5;
		bool ribbon = vRoadA.x > -0.5 && a < 50.0 && ! lot;
		float age = 0.5, wheel = 0.0;
		vec4 n3 = texture2D( uNoise, ( p + vWPos.y ) / 2.7 );
		vec4 n9 = texture2D( uNoise, ( p + vec2( vWPos.y * 0.65, -vWPos.y * 0.45 ) ) / 11.0 );
		vec4 n38 = texture2D( uNoise, p / 38.0 + 0.21 );
		vec3 broom = groundDetail( diffuseColor.rgb, vec3( 0.265, 0.2, 0.145 ) );
		vec4 grain = texture2D( tGrain, p / 1.9 );
		vec3 road = groundConcrete( n9.r, n38.g, broom );
		roadRough = 0.86;
		if ( vRoadWall < 0.5 ) {
			road *= 0.8 + 0.4 * grain.r;
			vec2 slab = vRoadA.x > -0.5 && ! lot ? vec2( vRoad.y, vRoad.x + 2.5 ) : p;
			vec2 cell = floor( slab / 5.0 );
			float joint = max( roadLine( mod( slab.x, 5.0 ) - 2.5, 0.025 ), roadLine( mod( slab.y, 5.0 ) - 2.5, 0.025 ) );
			road *= mix( 0.9, 1.07, fract( sin( dot( floor( slab / 5.0 + 0.5 ), vec2( 12.9898, 78.233 ) ) ) * 43758.5 ) );
			vec4 worn = texture2D( tWear, p / 10.0 );
			road *= 1.0 - 0.45 * joint - 0.4 * worn.r * smoothstep( 0.55, 0.85, n38.b + n9.r * 0.2 );
			float stain = smoothstep( 0.5, 1.0, worn.b ) * smoothstep( 0.3, 0.8, n9.r );
			road = mix( road, road * vec3( 0.62, 0.6, 0.57 ), stain * 0.55 );
			roadRough -= 0.18 * stain;
			// The bed of a flood channel: a dark thread where the last water
			// ran, silt in streaks and along the foot of the banks
			float bed = ribbon ? texture( tGround, vec3( groundUv( p ), 3.0 ) ).a : 0.0;
			if ( bed > 0.02 ) {
				vec4 flow = texture2D( uNoise, vec2( vRoad.x / 7.0, vRoad.y / 140.0 ) );
				vec4 flow2 = texture2D( uNoise, vec2( vRoad.x / 2.2 + 0.3, vRoad.y / 37.0 ) );
				float middle = ( vRoad.x + ( texture2D( uNoise, vec2( vRoad.y / 210.0, 0.37 ) ).r - 0.44 ) * 9.0 ) / 1.1;
				float thread = exp( -middle * middle ) * smoothstep( 0.2, 0.6, flow2.g );
				road *= 1.0 - bed * ( 0.34 * thread + 0.2 * smoothstep( 0.45, 0.8, flow.r ) );
				float silt = smoothstep( 0.56, 0.84, flow.b * 0.6 + flow2.r * 0.5 ) * 0.5;
				silt = max( silt, smoothstep( vRoadB.x - 1.7, vRoadB.x + 0.2, a + ( flow2.b - 0.49 ) * 1.6 + ( n3.r - 0.44 ) * 0.8 ) );
				road = mix( road, uGravel * 0.92 * ( 0.8 + 0.4 * grain.r ), bed * silt * 0.6 );
			}
${PAINT}
		} else {
			// Rain washes the dirt down from the edge
			float streak = texture2D( uNoise, vec2( ( p.x + p.y ) / 1.7, vWPos.y / 23.0 ) ).g;
			road *= mix( 0.62, 1.02, smoothstep( 0.25, 0.7, streak ) ) * 0.9;
			road *= 1.0 - 0.45 * roadLine( mod( vRoad.x, 4.8 ) - 2.4, 0.03 );
		}
		diffuseColor.rgb = road;
	}`;

// Dirt, gravel and sand tracks: packed ruts, looser stones and on farm
// tracks grass between them, ragged edges that blend into the terrain (and
// guards uv=(99,0) junctions)
export const TRACK_COLOR = (farm: boolean) => /* glsl */`
	{
		vec2 p = vWPos.xz;
		float a = abs( vRoad.x );
		float hw = vRoadB.x;
		vec4 n1 = texture2D( uNoise, p / 6.0 );
		vec4 n3 = texture2D( uNoise, p / 2.3 );
		vec4 n21 = texture2D( uNoise, p / 21.0 );
		vec3 pebble = groundDetail( diffuseColor.rgb, vec3( 0.407, 0.285, 0.179 ) );
		vec3 track = uTrack * mix( 0.84, 1.14, n21.b ) * mix( 0.9, 1.1, n3.r );
		vec3 loose = track * pebble;
		vec3 packed = track * mix( vec3( 1.0 ), pebble, 0.4 );
		float ruts = 0.55;
		float strip = 0.0;
		if ( a < 50.0 ) {
			float edge = hw - 0.1 - 1.1 * n1.r;
			float alpha = 1.0 - smoothstep( edge - 0.7, edge + 0.15, a );
			if ( alpha < 0.02 ) discard;
			diffuseColor.a *= alpha;
			float c = hw < 2.7 ? 0.0 : hw * 0.5;
			vec4 streak = texture2D( uNoise, vec2( vRoad.x / 2.1, vRoad.y / 47.0 ) );
			float t = abs( abs( a - c ) + ( n21.r - 0.44 ) * 0.5 - 0.76 );
			ruts = exp( -t * t / 0.13 ) * ( 0.6 + 0.8 * streak.g );
			strip = 1.0 - smoothstep( 0.24, 0.5, ( hw < 2.7 ? a : abs( a - c ) ) + ( n3.g - 0.485 ) * 0.9 + ( n21.g - 0.485 ) * 1.1 );
		}
		vec3 road = mix( loose, packed * 1.1, clamp( ruts, 0.0, 1.0 ) );
		road *= 1.0 - 0.13 * smoothstep( 0.75, 1.15, ruts );
		// Puddle beds: finer, darker
		float bed = smoothstep( 0.5, 0.85, n1.a * n21.a * 1.6 );
		road = mix( road, ${farm ? 'uSoil * 0.72' : 'uTrack * 0.7'}, bed * 0.45 );
${farm ? `		vec4 mask = texture( tGround, vec3( groundUv( p ), 2.0 ) );
		float green = groundGreen( p, mask.a, 0.0, 0.0 );
		road = mix( road, grassTone( green, n3.b ) * mix( vec3( 1.0 ), pebble, 0.5 ), strip * 0.8 * uClimate.w );` : ''}
		roadRough = 0.96 - 0.08 * ruts;
		diffuseColor.rgb = road;
	}`;

// Sidewalks: broom finished concrete in scored squares, the kerb stone with
// its own edge, dirt where it meets the gutter
export const WALK_COLOR = /* glsl */`
	{
		vec2 p = vWPos.xz;
		float along = vRoad.y, across = vRoad.x;
		vec4 n3 = texture2D( uNoise, ( p + vWPos.y ) / 2.7 );
		vec4 n11 = texture2D( uNoise, p / 11.0 );
		vec3 broom = groundDetail( diffuseColor.rgb, vec3( 0.265, 0.2, 0.145 ) );
		float grain = texture2D( tGrain, p / 1.28 ).r;
		vec3 road = vec3( 0.36, 0.342, 0.31 ) * mix( vec3( 1.0 ), broom, 0.6 ) * ( 0.84 + 0.32 * grain ) * mix( 0.84, 1.1, n11.r );
		if ( vRoadWall < 0.5 ) {
			float kerbStone = 1.0 - smoothstep( 0.14, 0.16, across );
			float slab = floor( ( along + 0.76 ) / 1.52 );
			road *= mix( mix( 0.88, 1.08, fract( sin( slab * 12.99 + vRoadB.x ) * 4375.5 ) ), 1.08, kerbStone );
			float joint = max( roadLine( mod( along, 1.52 ) - 0.76, 0.02 ), roadLine( across - 0.16, 0.022 ) );
			joint = max( joint, roadLine( across - 1.7, 0.018 ) );
			road *= mix( 1.0, 0.5, joint );
			// Dirt, gum, leaves
			road *= mix( 0.9, 1.06, n3.r ) * ( 1.0 - 0.1 * smoothstep( 0.5, 0.95, texture2D( tWear, p / 4.3 ).b ) - 0.05 * smoothstep( 0.4, 0.9, n11.a ) );
		} else {
			// The face of the kerb: scuffed by tyres, dirty at its foot
			road *= mix( 0.42, 0.82, smoothstep( 0.02, 0.13, across + ( n3.g - 0.49 ) * 0.05 ) );
		}
		roadRough = 0.87;
		diffuseColor.rgb = road;
	}`;

// The plaza: Saltillo style terracotta pavers, 60 cm, per tile tint, mortar
export const PAVER_COLOR = /* glsl */`
	{
		vec2 q = vWPos.xz / 0.61;
		vec2 id = floor( q );
		vec4 h = textureLod( uNoise, ( id + 0.5 ) / 256.0, 0.0 );
		vec3 tile = mix( vec3( 0.66, 0.4, 0.26 ), vec3( 0.78, 0.55, 0.38 ), h.r );
		tile = mix( tile, vec3( 0.56, 0.31, 0.18 ), smoothstep( 0.75, 0.95, h.g ) * 0.7 );
		tile = mix( tile, vec3( 0.84, 0.68, 0.52 ), smoothstep( 0.8, 0.97, h.b ) * 0.6 );
		vec2 fw = fwidth( q ) * 1.2;
		vec2 gd = abs( fract( q ) - 0.5 );
		float paverJoint = 1.0 - smoothstep( 0.5 - 0.022 - fw.x, 0.5 - 0.006, max( gd.x, gd.y ) );
		tile *= 1.0 - 0.12 * smoothstep( 0.3, 0.48, max( gd.x, gd.y ) );
		diffuseColor.rgb = mix( diffuseColor.rgb * vec3( 0.93, 0.88, 0.8 ) * 0.85, diffuseColor.rgb * tile * 1.6, paverJoint );
	}`;

// Snow piste: groomed powder ruts, softly feathered snowbank edges (guards uv=(99,0) junctions)
export const SNOW_ROAD_COLOR = /* glsl */`
	{
		float a = abs( vRoad.x );
		float hw = vRoadB.x;
		vec4 n1 = texture2D( uNoise, vWPos.xz / 7.5 );
		if ( a < 50.0 ) {
			float edge = hw - 0.15 - 0.75 * n1.r;
			float alpha = 1.0 - smoothstep( edge - 0.6, edge + 0.15, a );
			if ( alpha < 0.02 ) discard;
			diffuseColor.a *= alpha;
			float t = abs( a - hw * 0.45 ) - 0.25;
			float ruts = exp( -( t * t ) / 0.22 );
			diffuseColor.rgb *= 1.0 - 0.08 * ruts * ( 0.5 + 0.5 * n1.g );
		}
		diffuseColor.rgb *= mix( 0.94, 1.05, texture2D( uNoise, vWPos.xz / 18.0 ).b );
	}`;

// Frozen lake ice oval: glossy sheen with subtle skate/tire scrape streaks
export const ICE_ROAD_COLOR = /* glsl */`
	{
		vec4 n1 = texture2D( uNoise, vWPos.xz / 9.0 );
		vec4 n2 = texture2D( uNoise, vWPos.xz / 29.0 + 0.17 );
		float frost = smoothstep( 0.52, 0.78, n1.g * 0.65 + n2.r * 0.35 );
		diffuseColor.rgb = mix( diffuseColor.rgb * vec3( 0.88, 0.96, 1.04 ), vec3( 0.84, 0.9, 0.96 ), frost * 0.35 );
	}`;
