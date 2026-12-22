import type * as THREE from 'three';

// The side and rear walls of downtown (world/kit.ts, world/wallPlan.ts). In
// the kit they are bare stucco or brick: the lots form closed rows, and no
// one was meant to see them. Where a wall does show, it gets an age: brick
// under paint or under plaster that comes off, a plinth, dirt from the
// street and from the roof, windows someone bricked up, an advertisement
// painted long ago. All of it in the shader of the one kit material, so a
// wall costs neither a draw call nor a triangle.
//
// The shader has to know where on which wall it is. Like the numbers of the
// windows (kitGlass.ts) that travels in whole turns of the atlas, which do
// not change the picture: the tiles are cut at every period of 4 m, so the
// turns name the wall and the cell, and the place within the cell is the
// texture coordinate itself.

/** Which wall of a building: seen from the street its right, its left or its rear one. */
export const WALL_SIDE = { right: 1, left: 2, rear: 3 } as const;
/** A corner house's side to the street (it has windows), a fire wall to the next lot, the rear. */
export const WALL_KIND = { corner: 0, party: 1, rear: 2 } as const;
/** Smooth plaster, plaster coming off the brick, painted brick, bare brick. */
export const WALL_BASE = { plaster: 0, peeling: 1, painted: 2, brick: 3 } as const;
/** Painted signs of the texture generated/wall_signs (0: none). */
export const WALL_SIGNS = 6;
/** Turns from here on belong to walls, less to windows (kitGlass.ts). */
export const WALL_TURNS = 64;
export const WALL_SEEDS = 3;

// Heights of a downtown building (tools/models/buildings/pieces/downtown.py)
export const GROUND_FLOOR = 4.4;
export const UPPER_FLOOR = 3.5;
export const PARAPET = 1.0;
// Windows of a corner house's sides and of the bricked-up ones: the first
// one's middle from the front, the next ones, size and sill above the floor
export const SIDE_WINDOW = { first: 1.7, step: 2.6, width: 1.0, height: 1.7, sill: 0.9 };
// Where the signs are painted: meters from the front and above the ground
// (a corner house: beside its shop window) or below the roof's edge
export const SIGN_LOW = { from: 4.9, width: 7.0, height: 3.0625, bottom: 0.95 };
export const SIGN_HIGH = { from: 1.8, width: 8.4, height: 3.675, top: 1.25 };

// The atlas tiles the walls are made of (tools/models/buildings/atlas.json):
// 448 texels of 2048 for 4 m, stucco at the left edge, brick 512 further on
const PERIOD = 4;
const TILE = { u: 32 / 2048, v: 32 / 2048, size: 448 / 2048 };
const BRICK_SHIFT = 512 / 2048;
// Cells along a wall: -5..6 (the left side runs from -20 m to 0), up: -1..3
const CELLS = { first: -5, count: 12, below: 1, rows: 5 };

/** How a wall looks: what the turns of its coordinates say. */
export interface WallLook {
    kind: number;
    base: number;
    sign: number;
    seed: number;
}

/** The corners of a piece's outer walls: which wall each is on, and its cell of the texture. */
export interface WallCorners {
    vertex: Uint32Array;
    side: Uint8Array;
    // Row of the cell plus CELLS.rows times its column
    cell: Uint8Array;
}

interface WallGeometry { positions: Float32Array; normals: Float32Array; uvs: Float32Array; index: Uint32Array }

/** Meters along a wall, growing to the right for someone looking at it; from the front on the sides (negative on the left one). */
export function wallAlong(side: number, x: number, z: number, footprint: { maxX: number; minZ: number }): number {
    if (side === WALL_SIDE.right) return -z;
    if (side === WALL_SIDE.left) return z;
    // The rear wall's tiles do not start at its corner
    return footprint.maxX - x + (-footprint.minZ % PERIOD);
}

/** The outer walls of a building piece in its own frame (front at z = 0); `height` of the walls. */
export function findWalls(geometry: WallGeometry, footprint: { minX: number; maxX: number; minZ: number; maxZ: number }, height: number): WallCorners {
    const { positions, normals, uvs, index } = geometry;
    const vertex: number[] = [], side: number[] = [], cell: number[] = [];
    const seen = new Set<number>();
    const near = (a: number, b: number) => Math.abs(a - b) < 0.01;
    for (let t = 0; t < index.length; t += 3) {
        const corners = [index[t], index[t + 1], index[t + 2]];
        const on = (test: (i: number) => boolean) => corners.every(test);
        // Within the wall, not a pilaster or a fin before the front
        if (!on(i => positions[i * 3 + 2] < 0.01 && positions[i * 3 + 1] < height + 0.01)) continue;
        const wall = on(i => near(positions[i * 3], footprint.maxX) && normals[i * 3] > 0.9) ? WALL_SIDE.right
            : on(i => near(positions[i * 3], footprint.minX) && normals[i * 3] < -0.9) ? WALL_SIDE.left
                : on(i => near(positions[i * 3 + 2], footprint.minZ) && normals[i * 3 + 2] < -0.9) ? WALL_SIDE.rear : 0;
        if (!wall) continue;
        const fraction = (i: number) => {
            const u = uvs[i * 2] >= BRICK_SHIFT ? uvs[i * 2] - BRICK_SHIFT : uvs[i * 2];
            return [(u - TILE.u) / TILE.size, 1 - (uvs[i * 2 + 1] - TILE.v) / TILE.size];
        };
        // Stucco or brick only (a door, a window or a metal plate has none of this)
        if (!on(i => fraction(i).every(f => f > -0.01 && f < 1.01) && uvs[i * 2] < 2 * BRICK_SHIFT)) continue;
        const cells = corners.map(i => {
            const [fu, fv] = fraction(i);
            return [wallAlong(wall, positions[i * 3], positions[i * 3 + 2], footprint) / PERIOD - fu, positions[i * 3 + 1] / PERIOD - fv];
        });
        const column = Math.round(cells[0][0]), row = Math.round(cells[0][1]);
        if (!cells.every(([c, r]) => Math.abs(c - column) < 0.02 && Math.abs(r - row) < 0.02)) continue;
        if (column < CELLS.first || column >= CELLS.first + CELLS.count || row < -CELLS.below || row >= CELLS.rows - CELLS.below) continue;
        for (const i of corners) {
            if (seen.has(i)) continue;
            seen.add(i);
            vertex.push(i);
            side.push(wall);
            cell.push(row + CELLS.below + CELLS.rows * (column - CELLS.first));
        }
    }
    return { vertex: Uint32Array.from(vertex), side: Uint8Array.from(side), cell: Uint8Array.from(cell) };
}

/** Writes the looks of one building's walls into its part of a merged buffer (from corner `from` on). `looks`: per side, none for a wall no one sees. */
export function dressWalls(uvs: Float32Array, from: number, walls: WallCorners, floors: number, looks: ReadonlyMap<number, WallLook>): void {
    for (let k = 0; k < walls.vertex.length; k++) {
        const look = looks.get(walls.side[k]);
        if (!look) continue;
        const at = (from + walls.vertex[k]) * 2;
        // Brick under paint or bare: the tile beside the stucco one, cell by cell the same
        if (look.base >= WALL_BASE.painted && uvs[at] < BRICK_SHIFT) uvs[at] += BRICK_SHIFT;
        uvs[at] += WALL_TURNS + look.seed + WALL_SEEDS * (look.kind + 3 * (look.sign + (WALL_SIGNS + 1) * look.base));
        uvs[at + 1] += walls.cell[k] + CELLS.rows * CELLS.count * (floors - 1);
    }
}

const f = (value: number) => value.toFixed(4);

const DECLARATION = /* glsl */`
uniform sampler2D uWallSigns;
float kitDigit( inout float number, float base ) {
	float rest = floor( ( number + 0.5 ) / base );
	float digit = number - rest * base;
	number = rest;
	return digit;
}
float kitHash( vec2 p ) { return fract( sin( dot( p, vec2( 12.9898, 78.233 ) ) ) * 43758.5453 ); }
#define KIT_NOISE( p, scale ) textureGrad( uNoise, ( p ) * ( scale ), kitDx * ( scale ), kitDy * ( scale ) )
// Board, ink and the shadow behind the letters
void kitSignInks( float advert, out vec3 board, out vec3 ink, out vec3 shade ) {
	if ( advert < 1.5 ) { board = vec3( 0.045, 0.105, 0.17 ); ink = vec3( 0.68, 0.62, 0.48 ); shade = vec3( 0.02, 0.04, 0.07 ); }
	else if ( advert < 2.5 ) { board = vec3( 0.30, 0.045, 0.03 ); ink = vec3( 0.72, 0.62, 0.42 ); shade = vec3( 0.07, 0.015, 0.01 ); }
	else if ( advert < 3.5 ) { board = vec3( 0.58, 0.47, 0.27 ); ink = vec3( 0.06, 0.055, 0.05 ); shade = vec3( 0.42, 0.13, 0.06 ); }
	else if ( advert < 4.5 ) { board = vec3( 0.62, 0.60, 0.53 ); ink = vec3( 0.035, 0.12, 0.17 ); shade = vec3( 0.38, 0.44, 0.44 ); }
	else if ( advert < 5.5 ) { board = vec3( 0.05, 0.13, 0.085 ); ink = vec3( 0.78, 0.40, 0.11 ); shade = vec3( 0.015, 0.045, 0.03 ); }
	else { board = vec3( 0.60, 0.40, 0.09 ); ink = vec3( 0.05, 0.05, 0.055 ); shade = vec3( 0.70, 0.62, 0.45 ); }
}
void kitOldWall( inout vec3 color, sampler2D atlas, vec3 tile, vec3 tint, vec2 turned, vec2 kitDx, vec2 kitDy, float along ) {
	float number = floor( turned.x ) - ${WALL_TURNS}.0;
	float seed = kitDigit( number, ${WALL_SEEDS}.0 );
	float kind = kitDigit( number, 3.0 );
	float advert = kitDigit( number, ${WALL_SIGNS + 1}.0 );
	float base = number;
	number = floor( turned.y );
	float row = kitDigit( number, ${CELLS.rows}.0 );
	float column = kitDigit( number, ${CELLS.count}.0 );
	float floors = number + 1.0;
	// Meters along the wall (to the right) and above the ground
	vec2 cell = ( fract( turned ) - vec2( base > 1.5 ? ${f(TILE.u + BRICK_SHIFT)} : ${f(TILE.u)}, ${f(TILE.v)} ) ) / ${f(TILE.size)};
	vec2 at = vec2( column - ${-CELLS.first}.0 + cell.x, row + 1.0 - ${CELLS.below}.0 - cell.y ) * ${f(PERIOD)};
	float top = ${f(GROUND_FLOOR + PARAPET)} + ( floors - 1.0 ) * ${f(UPPER_FLOOR)};
	float pixel = max( length( kitDx ), length( kitDy ) );
	float soft = max( pixel * 1.5, 0.015 );
	// The weather goes by the place in the world, so no two walls look alike
	vec2 own = vec2( along, at.y );
	vec4 broad = KIT_NOISE( own, vec2( 1.0 / 23.0 ) );
	vec4 mid = KIT_NOISE( own + 3.1, vec2( 1.0 / 5.3 ) );
	vec4 fine = KIT_NOISE( own, vec2( 1.0 / 1.3 ) );
	const vec3 LUMA = vec3( 0.2126, 0.7152, 0.0722 );
	vec3 brick = base > 1.5 ? tile : textureGrad( atlas, turned + vec2( ${f(BRICK_SHIFT)}, 0.0 ), kitDx * ${f(TILE.size / PERIOD)}, kitDy * ${f(TILE.size / PERIOD)} ).rgb;
	// 0 on a brick, 1 on the mortar between
	float joint = smoothstep( 0.2, 0.42, dot( brick, LUMA ) ), relief = base > 1.5 ? joint : 0.0;
	vec3 bare = brick * mix( vec3( 1.0 ), tint, 0.45 ) * ( seed < 0.5 ? vec3( 1.0, 0.97, 0.94 ) : seed < 1.5 ? vec3( 0.86, 0.96, 1.05 ) : vec3( 1.08, 1.12, 1.12 ) );
	// ---- Plaster, paint, brick
	if ( base > 2.5 ) color = bare;
	else if ( base > 1.5 ) {
		vec3 coat = tint * mix( 0.60, 0.49, joint );
		float gone = smoothstep( 0.625, 0.70, mid.r * 0.45 + fine.g * 0.36 + broad.g * 0.24 + 0.05 * joint + 0.08 * smoothstep( 1.6, 0.0, at.y ) );
		color = mix( coat, bare, gone * 0.9 );
	} else if ( base > 0.5 ) {
		// In a few places, most of them where it is wet: at the foot and under the roof
		float loose = mid.g * 0.36 + broad.r * 0.62 + fine.r * 0.07 + 0.07 * smoothstep( 1.7, 0.2, at.y ) + 0.04 * smoothstep( 1.4, 0.2, top - at.y );
		float gone = smoothstep( 0.640, 0.647, loose );
		// The plaster's edge stands above the brick
		color *= 1.0 + 0.10 * smoothstep( 0.612, 0.639, loose ) * ( 1.0 - gone );
		color = mix( color, bare * mix( 0.62, 1.0, smoothstep( 0.647, 0.668, loose ) ), gone );
	}
	color *= 0.84 + 0.33 * broad.b;
	// ---- The advertisement
	float painted = 0.0;
	if ( advert > 0.5 ) {
		bool low = kind < 0.5;
		vec2 size = low ? vec2( ${f(SIGN_LOW.width)}, ${f(SIGN_LOW.height)} ) : vec2( ${f(SIGN_HIGH.width)}, ${f(SIGN_HIGH.height)} );
		float start = low ? ${f(SIGN_LOW.from)} : ${f(SIGN_HIGH.from)};
		vec2 p = ( at - vec2( at.x < 0.0 ? -start - size.x : start, low ? ${f(SIGN_LOW.bottom)} : top - ${f(SIGN_HIGH.top)} - size.y ) ) / size;
		vec2 edge = min( p, 1.0 - p ) * size;
		painted = smoothstep( -soft, soft, min( edge.x, edge.y ) );
		if ( painted > 0.0 ) {
			vec2 corner = vec2( mod( advert - 1.0, 2.0 ), 2.0 - floor( ( advert - 0.5 ) / 2.0 ) );
			vec2 scale = vec2( 0.5, 1.0 / 3.0 ) / size;
			vec2 inner = clamp( p, 0.012, 0.988 );
			float field = textureGrad( uWallSigns, ( corner + inner ) * vec2( 0.5, 1.0 / 3.0 ), kitDx * scale, kitDy * scale ).r;
			float behind = textureGrad( uWallSigns, ( corner + clamp( p + vec2( -0.075, 0.065 ) / size, 0.012, 0.988 ) ) * vec2( 0.5, 1.0 / 3.0 ), kitDx * scale, kitDy * scale ).r;
			float blur = clamp( pixel * 2.6, 0.03, 0.3 );
			vec3 board, ink, shade;
			kitSignInks( advert, board, ink, shade );
			vec3 paint = mix( board, shade, smoothstep( 0.5 - blur, 0.5 + blur, behind ) );
			float inset = min( edge.x, edge.y );
			float frame = smoothstep( 0.10 - soft, 0.10 + soft, inset ) * smoothstep( 0.17 + soft, 0.17 - soft, inset );
			paint = mix( paint, ink, max( frame, smoothstep( 0.5 - blur, 0.5 + blur, field ) ) );
			// Sun and rain: pale all over, gone in places, first on the mortar
			float worn = smoothstep( 0.50, 0.66, mid.b * 0.42 + fine.r * 0.40 + broad.g * 0.16 + 0.05 * relief );
			float grey = dot( paint, LUMA );
			paint = mix( mix( vec3( grey ), paint, 0.80 ), vec3( 0.34, 0.31, 0.27 ), 0.12 );
			painted *= 0.90 - 0.72 * worn;
			color = mix( color, paint * mix( 1.06, 0.72, relief ), painted );
		}
	}
	// ---- Windows bricked up: on fire walls anywhere, on the others at street level
	float story = at.y < ${f(GROUND_FLOOR)} ? 0.0 : 1.0 + floor( ( at.y - ${f(GROUND_FLOOR)} ) / ${f(UPPER_FLOOR)} );
	float slot = floor( ( abs( at.x ) - ${f(SIDE_WINDOW.first - SIDE_WINDOW.step / 2)} ) / ${f(SIDE_WINDOW.step)} );
	float chance = kitHash( vec2( slot + 7.0 * story + 0.5, seed + 3.0 * base + 1.5 ) );
	bool blind = kind > 1.5 ? false : kind > 0.5 ? slot >= 0.0 && story < floors : slot > 1.5 && story < 0.5;
	if ( blind && painted <= 0.0 && chance < ( kind > 0.5 ? 0.36 : 0.45 ) ) {
		vec2 q = vec2( abs( at.x ) - ${f(SIDE_WINDOW.first)} - ${f(SIDE_WINDOW.step)} * slot,
			at.y - ( story < 0.5 ? 1.45 : ${f(GROUND_FLOOR - UPPER_FLOOR + SIDE_WINDOW.sill)} + story * ${f(UPPER_FLOOR)} ) );
		float filled = kitBox( q, vec4( ${f(-SIDE_WINDOW.width / 2)}, 0.0, ${f(SIDE_WINDOW.width / 2)}, ${f(SIDE_WINDOW.height)} ), soft );
		// Other bricks than the wall's, set back by half a stone
		vec3 fill = base < 0.5 ? color * vec3( 0.90, 0.89, 0.88 ) : brick * ( chance < 0.18 ? vec3( 0.62, 0.92, 1.25 ) : vec3( 1.10, 1.42, 1.62 ) ) * ( 0.8 + 0.4 * fine.b );
		fill *= 1.0 - 0.55 * smoothstep( 0.15, 0.0, ${f(SIDE_WINDOW.height)} - q.y ) - 0.35 * smoothstep( 0.07, 0.0, abs( abs( q.x ) - ${f(SIDE_WINDOW.width / 2)} ) );
		color = mix( color, fill, filled );
		vec3 stone = vec3( 0.40, 0.38, 0.34 ) * ( 0.75 + 0.5 * fine.g );
		color = mix( color, stone, max( kitBox( q, vec4( -0.64, ${f(SIDE_WINDOW.height)}, 0.64, ${f(SIDE_WINDOW.height + 0.22)} ), soft ), kitBox( q, vec4( -0.6, -0.1, 0.6, 0.0 ), soft ) ) );
		color *= 1.0 - 0.4 * kitBox( q, vec4( -0.6, -0.16, 0.6, -0.1 ), soft );
		// Rain runs off the ends of the sill
		color *= 1.0 - 0.22 * smoothstep( 0.16, 0.02, abs( abs( q.x ) - 0.55 ) ) * smoothstep( -1.3, -0.12, q.y ) * step( q.y, -0.1 );
	}
	// ---- Plinth: cement render or a coat of dark paint
	if ( seed < 1.5 ) {
		float line = seed < 0.5 ? 0.55 : 0.85;
		float plinth = smoothstep( line + soft, line - soft, at.y );
		vec3 render = seed < 0.5 ? vec3( 0.31, 0.295, 0.265 ) * ( 0.7 + 0.6 * fine.r ) : tint * vec3( 0.30, 0.27, 0.24 ) * ( 0.8 + 0.4 * fine.g );
		color = mix( color, render, plinth * 0.93 );
		color *= 1.0 + 0.30 * kitBox( vec2( 0.5, at.y ), vec4( -9.0, line - 0.05, 9.0, line ), soft );
		color *= 1.0 - 0.28 * smoothstep( line + 0.22, line, at.y ) * ( 1.0 - plinth );
	}
	// ---- Dirt: splashed up from the street, run down from the roof
	float splash = smoothstep( 1.7, 0.0, at.y + ( mid.r - 0.44 ) * 2.6 );
	color *= mix( vec3( 1.0 ), vec3( 0.60, 0.55, 0.47 ), splash * 0.75 );
	float runs = KIT_NOISE( own, vec2( 1.0 / 2.3, 1.0 / 41.0 ) ).r * 0.6 + KIT_NOISE( own + 7.7, vec2( 1.0 / 0.7, 1.0 / 23.0 ) ).g * 0.4;
	color *= 1.0 - 0.46 * smoothstep( 0.45, 0.62, runs ) * smoothstep( 5.0, 0.0, top - at.y );
	color *= 1.0 - 0.34 * smoothstep( 0.42, 0.0, top - at.y );
}`;

const COLOR = /* glsl */`
	{
		vec2 kitDx = vec2( length( dFdx( vWPos.xz ) ), abs( dFdx( vWPos.y ) ) ), kitDy = vec2( length( dFdy( vWPos.xz ) ), abs( dFdy( vWPos.y ) ) );
		if ( vMapUv.x >= ${WALL_TURNS}.0 ) {
			vec3 kitFacing = inverseTransformDirection( normalize( vNormal ), viewMatrix );
			kitOldWall( diffuseColor.rgb, map, sampledDiffuseColor.rgb, vColor.rgb, vMapUv, kitDx, kitDy, dot( vWPos.xz, vec2( kitFacing.z, -kitFacing.x ) ) + 0.37 * dot( vWPos.xz, kitFacing.xz ) );
		}
	}`;

/** Shader blocks of the walls for the kit material, after those of the windows (materials.ts PatchOptions). */
export function kitWallBlocks(signs: THREE.IUniform<THREE.Texture | null>): { decl: string; color: string; uniforms: Record<string, THREE.IUniform> } {
    return { decl: DECLARATION, color: COLOR, uniforms: { uWallSigns: signs } };
}
