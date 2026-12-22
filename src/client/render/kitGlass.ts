// Windows and shop fronts of the building kit (world/kit.ts). In the atlas
// they are photos: pane, frame and the room behind in one picture, lit by
// whatever lit the photo. Here the panes become glass: what is behind them
// has its own light (dim by day, some rooms lit at night) and the pane
// mirrors the sky, more the flatter one looks at it.
//
// Every window gets a number, so not all of a kind light up together: whole
// turns of the atlas are added to its u (the atlas repeats, the picture does
// not change) and the shader reads them back with floor().

/** Parts of the atlas with glass (tools/models/buildings/atlas.json), as fractions, v down. */
const PANES = [
    // The four shop fronts, the four windows, door_panel, win_factory
    [0, 0.5, 1, 0.75], [0, 0.75, 0.5, 0.875], [0.125, 0.875, 0.25, 1], [0.375, 0.875, 0.5, 1]
] as const;

function isPane(u: number, v: number): boolean {
    return PANES.some(([u0, v0, u1, v1]) => u >= u0 && u <= u1 && v >= v0 && v <= v1);
}

/** Whole number 0..n-1 from a position (to the centimeter), the same for the same place. */
function placeHash(x: number, y: number, z: number, n: number): number {
    let h = Math.imul(Math.round(x * 100), 73856093) ^ Math.imul(Math.round(y * 100), 19349663) ^ Math.imul(Math.round(z * 100), 83492791);
    h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
    h ^= h >>> 12;
    return (h >>> 0) % n;
}

/** Turns of the atlas a window can have within its piece; an instance adds up to as many again. */
export const WINDOW_TURNS = 16;

/** A window of a piece: its middle and its number. */
export interface NumberedWindow { x: number; y: number; z: number; turns: number }

// The coarser models of a house sit up to 0.32 m off the finest one's
// windows (flat instead of set into the wall); neighbors are over 1 m apart
const SAME_WINDOW = 0.6;

/**
 * Numbers the windows of a piece: connected faces that show glass get 1 to
 * WINDOW_TURNS whole turns added to their u, by where they sit. `finest`:
 * the windows of the piece's finest model, whose numbers the other models
 * take over - or the lights would change as one drives up to a house.
 */
export function numberWindows(
    geometry: { positions: Float32Array; uvs: Float32Array; index: Uint32Array }, finest: readonly NumberedWindow[] = []
): NumberedWindow[] {
    const { positions, uvs, index } = geometry;
    const count = uvs.length / 2;
    const parent = new Int32Array(count).map((_, i) => i);
    const root = (i: number) => {
        while (parent[i] !== i) i = parent[i] = parent[parent[i]];
        return i;
    };
    for (let i = 0; i < index.length; i += 3) {
        const a = root(index[i]);
        parent[root(index[i + 1])] = a;
        parent[root(index[i + 2])] = a;
    }
    // Per island: is it glass all over, and its middle
    const pane = new Uint8Array(count).fill(1);
    const middle = new Float32Array(count * 4);
    for (let i = 0; i < count; i++) {
        const r = root(i);
        if (!isPane(uvs[i * 2], uvs[i * 2 + 1])) pane[r] = 0;
        for (let k = 0; k < 3; k++) middle[r * 4 + k] += positions[i * 3 + k];
        middle[r * 4 + 3]++;
    }
    const windows = new Map<number, NumberedWindow>();
    for (let i = 0; i < count; i++) {
        const r = root(i);
        if (!pane[r]) continue;
        let window = windows.get(r);
        if (!window) {
            const [x, y, z] = [0, 1, 2].map(k => middle[r * 4 + k] / middle[r * 4 + 3]);
            const away = (w: NumberedWindow) => Math.hypot(w.x - x, w.y - y, w.z - z);
            const known = finest.filter(w => away(w) < SAME_WINDOW).sort((a, b) => away(a) - away(b))[0];
            window = { x, y, z, turns: known?.turns ?? 1 + placeHash(x, y, z, WINDOW_TURNS) };
            windows.set(r, window);
        }
        uvs[i * 2] += window.turns;
    }
    return [...windows.values()];
}

/** Shifts the numbers of one instance's windows in a merged buffer, so the same house looks lived in differently next door. */
export function shiftWindows(uvs: Float32Array, from: number, to: number, x: number, z: number): void {
    const turns = placeHash(x, 0, z, WINDOW_TURNS);
    for (let i = from; i < to; i++) if (uvs[i * 2] >= 1) uvs[i * 2] += turns;
}

// kitGlass: 0 wall, 1 pane; kitRoom: how bright the room behind it is.
// The rects are those of the photos' panes within their atlas cell.
const DECLARATION = /* glsl */`
float kitGlass = 0.0;
float kitShop = 0.0;
float kitRandom = 0.0;
float kitBox( vec2 p, vec4 box, float soft ) {
	vec2 d = min( p - box.xy, box.zw - p );
	return clamp( min( d.x, d.y ) / soft + 0.5, 0.0, 1.0 );
}
void kitWindow( vec2 uv ) {
	float turns = floor( uv.x );
	// None, or those of a wall (kitWalls.ts)
	if ( turns < 1.0 || turns >= 64.0 ) return;
	kitRandom = fract( sin( turns * 12.9898 + 4.1 ) * 43758.5453 );
	vec2 at = vec2( uv.x - turns, uv.y );
	if ( at.y < 0.75 ) {
		// A cell of 512, 8 of them padding on each side
		vec2 p = ( fract( at * vec2( 4.0, 4.0 ) ) * 512.0 - 8.0 ) / 496.0;
		kitShop = 1.0;
		kitGlass = max( kitBox( p, vec4( 0.015, 0.015, 0.985, 0.165 ), 0.008 ), max(
			max( kitBox( p, vec4( 0.015, 0.196, 0.352, 0.798 ), 0.008 ), kitBox( p, vec4( 0.652, 0.196, 0.985, 0.798 ), 0.008 ) ),
			kitBox( p, vec4( 0.402, 0.228, 0.602, 0.858 ), 0.008 ) ) );
		// The posts beside the door
		kitGlass *= 1.0 - max( kitBox( p, vec4( 0.355, 0.0, 0.372, 1.0 ), 0.008 ), kitBox( p, vec4( 0.632, 0.0, 0.648, 1.0 ), 0.008 ) );
	} else {
		vec2 p = ( fract( at * 8.0 ) * 256.0 - 8.0 ) / 240.0;
		if ( at.y < 0.875 ) kitGlass = kitBox( p, vec4( 0.14, 0.09, 0.86, 0.93 ), 0.02 );
		else if ( at.x < 0.25 ) kitGlass = kitBox( p, vec4( 0.27, 0.09, 0.73, 0.4 ), 0.02 );
		else {
			kitGlass = kitBox( p, vec4( 0.02, 0.02, 0.98, 0.98 ), 0.02 );
			kitShop = 0.5;
		}
	}
}`;

/**
 * Shader blocks of the kit material (materials.ts PatchOptions). `mirror`:
 * with an environment map, so the panes reflect; the software tier only gets
 * its lit windows.
 */
export function kitGlassBlocks(mirror: boolean): { decl: string; color: string; emissive: string; rough?: string; normal?: string; light?: string } {
    return {
        decl: DECLARATION + '\nvec3 kitBehind = vec3( 0.0 );',
        color: /* glsl */`
	kitWindow( vMapUv );
	if ( kitGlass > 0.0 ) {
		kitBehind = diffuseColor.rgb;
		// The sun does not light the photo of a room
		diffuseColor.rgb *= 1.0 - ${mirror ? '0.94' : '0.6'} * kitGlass;
	}`,
        emissive: /* glsl */`
	totalEmissiveRadiance *= mix( 0.25, 1.0, uLamps );
	if ( kitGlass > 0.0 ) {
		float kitLuma = dot( kitBehind, vec3( 0.2126, 0.7152, 0.0722 ) );
		// By day the room gets a little of the light outside
		vec3 kitDay = kitBehind * dot( uSkyLight, vec3( 0.07, 0.24, 0.02 ) ) * ( kitShop > 0.0 ? 1.0 : 0.7 );
		// At night most shops stay lit, about half of the homes; lamps of
		// different color, a few behind the curtain only
		float kitOn = step( kitShop > 0.0 ? 0.28 : 0.52, kitRandom );
		float kitKind = fract( kitRandom * 7.31 );
		vec3 kitLamp = kitShop > 0.0 ? vec3( 1.0, 0.86, 0.66 ) : mix( vec3( 1.0, 0.6, 0.28 ), vec3( 1.0, 0.8, 0.56 ), kitKind );
		vec3 kitNight = kitShop > 0.0
			? kitBehind * kitLamp * 1.35
			: ( kitBehind * 0.85 + 0.09 + 0.1 * kitLuma ) * kitLamp * ( 0.45 + 0.75 * kitKind );
		kitNight = mix( kitBehind * 0.025, kitNight, kitOn );
		totalEmissiveRadiance = mix( totalEmissiveRadiance, mix( kitDay, kitNight, uLamps ), kitGlass );
	}`,
        ...(mirror ? {
            rough: 'roughnessFactor = mix( roughnessFactor, kitShop > 0.0 ? 0.05 : 0.09, kitGlass );',
            normal: /* glsl */`
	if ( kitGlass > 0.0 ) {
		// Flat glass; no two panes hang quite the same
		vec3 kitTilt = vec3( kitRandom - 0.5, fract( kitRandom * 13.7 ) - 0.5, 0.0 ) * 0.035;
		normal = normalize( mix( normal, nonPerturbedNormal + kitTilt, kitGlass ) );
	}`,
            light: /* glsl */`
	if ( kitGlass > 0.0 ) {
		// Two panes with two faces each mirror about twice what one face
		// does. Low reflections would meet the houses across the street, of
		// which the sky's environment map knows nothing
		vec3 kitMirror = inverseTransformDirection( reflect( -geometryViewDir, normal ), viewMatrix );
		float kitOpen = mix( 0.42, 1.0, smoothstep( 0.02, 0.34, kitMirror.y ) );
		reflectedLight.indirectSpecular *= mix( 1.0, 2.6 * kitOpen, kitGlass );
	}`
        } : {})
    };
}
