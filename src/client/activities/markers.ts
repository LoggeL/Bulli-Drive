import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { MapData } from '../../shared/map/mapData.js';
import type { RenderTier } from '../effects/renderQuality.js';
import { patchWorldMaterial } from '../world/materials.js';
import { ROAD_DISTANCE_LIFT, ROAD_LIFT_FROM } from '../world/roads.js';
import { CELL_FINISH, CELL_GATE, CELL_PLAIN, COLS, iconAtlas, kindCell, ROWS } from './icons.js';
import { layoutMarkers, type Line, type Post } from './markerLayout.js';

// The activities in the world (docs/sim-v3-design.md, 4), as things that
// could stand beside a road: enamel signs on slim posts, a painted line
// where something starts, plywood boards to drive through and hubcaps to
// find. Four draw calls in all: posts, lines, boards, hubcaps. A sign grows
// with its distance, so it keeps a readable size on screen; a post bends
// when a car hits it, for it has no collider.

export interface MarkerState {
    stars(id: string): number;
    taken(id: string): boolean;
    /** Activity tracked on the radar: its signs are larger */
    tracked: string | null;
    /** Time run under way and its next gate */
    run: { id: string; gate: number } | null;
}

export interface MarkerCar { x: number; y: number; z: number; vx: number; vz: number }

const RANGE: Record<RenderTier, { sign: number; board: number; cap: number }> = {
    desktop: { sign: 460, board: 260, cap: 130 },
    mobile: { sign: 340, board: 170, cap: 90 },
    software: { sign: 260, board: 140, cap: 70 }
};

const POST_HEIGHT = 2.35;
const DISC_RADIUS = 0.6;
// How often the lists of what is near are made anew (s)
const REFRESH_S = 0.25;
// A car this near to a post hits it (m)
const HIT_REACH = 1.25;
const BEND_MAX = 1.3;
const BEND_SPRING = 70;
const BEND_DAMPING = 6;

const BOARD_WIDTH = 4.4;
const BOARD_HEIGHT = 1.9;
const BOARD_FOOT = 0.55;
const BOARD_DESIGNS = 4;
const FLY_S = 1.5;
const LINE_LIFT = 0.05;

const _matrix = new THREE.Matrix4();
const _position = new THREE.Vector3();
const _rotation = new THREE.Quaternion();
const _turn = new THREE.Quaternion();
const _scale = new THREE.Vector3(1, 1, 1);
const _axis = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

function vertexColor(geometry: THREE.BufferGeometry, color: THREE.ColorRepresentation, face: number): THREE.BufferGeometry {
    const n = geometry.attributes.position.count;
    const c = new THREE.Color(color);
    const colors = new Float32Array(n * 3), faces = new Float32Array(n).fill(face);
    for (let i = 0; i < n; i++) c.toArray(colors, i * 3);
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geometry.setAttribute('face', new THREE.BufferAttribute(faces, 1));
    return geometry;
}

/** A steel post with a round sign that has its picture on both sides. `face`: 0 post, 1 picture, 2 edge. */
function signGeometry(): THREE.BufferGeometry {
    const post = vertexColor(new THREE.CylinderGeometry(0.045, 0.05, POST_HEIGHT + DISC_RADIUS, 6, 1, true)
        .translate(0, (POST_HEIGHT + DISC_RADIUS) / 2, 0), 0x6d716f, 0);
    const y = POST_HEIGHT + DISC_RADIUS;
    const parts = [post];
    for (const side of [1, -1]) {
        const disc = new THREE.CircleGeometry(DISC_RADIUS, 20).translate(0, 0, 0.055);
        if (side < 0) disc.rotateY(Math.PI);
        parts.push(vertexColor(disc.translate(0, y, 0), 0xffffff, 1));
    }
    parts.push(vertexColor(new THREE.CylinderGeometry(DISC_RADIUS, DISC_RADIUS, 0.11, 20, 1, true)
        .rotateX(Math.PI / 2).translate(0, y, 0), 0x565a58, 2));
    return mergeGeometries(parts)!;
}

/** One half of a board with its leg, from the middle outwards; the other is the same, moved over. */
function boardGeometry(): THREE.BufferGeometry {
    const half = BOARD_WIDTH / 2;
    const y = BOARD_FOOT + BOARD_HEIGHT / 2;
    const front = vertexColor(new THREE.PlaneGeometry(half, BOARD_HEIGHT).translate(half / 2, y, 0.03), 0xffffff, 1);
    const back = vertexColor(new THREE.PlaneGeometry(half, BOARD_HEIGHT).rotateY(Math.PI).translate(half / 2, y, -0.03), 0x8d7150, 0);
    const parts = [front, back];
    for (const [w, h, x, py, z] of [
        [0.09, BOARD_FOOT + BOARD_HEIGHT * 0.9, half * 0.5, (BOARD_FOOT + BOARD_HEIGHT * 0.9) / 2, -0.08],
        [half, 0.09, half / 2, BOARD_FOOT + BOARD_HEIGHT * 0.25, -0.07],
        [half, 0.09, half / 2, BOARD_FOOT + BOARD_HEIGHT * 0.75, -0.07]
    ]) parts.push(vertexColor(new THREE.BoxGeometry(w, h, 0.09).translate(x, py, z), 0x6f5638, 0));
    return mergeGeometries(parts)!;
}

/** A chromed hubcap standing on its edge, both sides pressed. */
function hubcapGeometry(): THREE.BufferGeometry {
    const profile = [[0, 0.11], [0.1, 0.105], [0.14, 0.07], [0.24, 0.085], [0.33, 0.06], [0.36, 0.09], [0.41, 0.05], [0.42, 0]]
        .map(([r, y]) => new THREE.Vector2(r, y));
    const side = new THREE.LatheGeometry(profile.reverse(), 24);
    const other = side.clone().rotateX(Math.PI);
    return mergeGeometries([side, other])!.rotateX(Math.PI / 2);
}

const BOARD_TEXTS: readonly (readonly [string, string, string, string])[] = [
    ['OPEN ROAD', 'straight on', '#a5432f', '#efe3c8'],
    ['GONE SURFING', 'back at sunset', '#2f6b68', '#f0e4c9'],
    ['GOOD BRAKES?', 'try them later', '#c08a35', '#2b2a27'],
    ['SHORT CUT', 'probably', '#3b4f63', '#efe3c8']
];

function boardTexture(): THREE.CanvasTexture {
    const w = 512, h = 220;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h * BOARD_DESIGNS;
    const c = canvas.getContext('2d');
    if (c) {
        BOARD_TEXTS.forEach(([title, line, paint, ink], i) => {
            const top = i * h;
            // The striped edge says "through here" on every one of them
            c.fillStyle = '#e9dcc0';
            c.fillRect(0, top, w, h);
            c.save();
            c.beginPath();
            c.rect(0, top, w, h);
            c.clip();
            c.fillStyle = '#9b3a2b';
            for (let x = -h; x < w + h; x += 44) {
                c.beginPath();
                c.moveTo(x, top + h);
                c.lineTo(x + 22, top + h);
                c.lineTo(x + 22 + h, top);
                c.lineTo(x + h, top);
                c.fill();
            }
            c.fillStyle = paint;
            c.fillRect(20, top + 20, w - 40, h - 40);
            // Sun bleached at the top, a little grime at the foot
            const wear = c.createLinearGradient(0, top + 20, 0, top + h - 20);
            wear.addColorStop(0, 'rgba(255, 246, 226, 0.2)');
            wear.addColorStop(0.5, 'rgba(255, 246, 226, 0)');
            wear.addColorStop(1, 'rgba(40, 30, 20, 0.25)');
            c.fillStyle = wear;
            c.fillRect(20, top + 20, w - 40, h - 40);
            c.fillStyle = ink;
            c.textAlign = 'center';
            c.textBaseline = 'middle';
            c.font = '700 62px "Barlow Semi Condensed", "Arial Narrow", sans-serif';
            c.fillText(title, w / 2, top + h * 0.43, w - 70);
            c.font = 'italic 500 30px Georgia, serif';
            c.fillText(line, w / 2, top + h * 0.71, w - 90);
            c.restore();
        });
    }
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = 4;
    return texture;
}

/** The lines across the road, following the ground, as one mesh. */
function lineGeometry(map: MapData, lines: readonly Line[]): THREE.BufferGeometry | null {
    const positions: number[] = [], index: number[] = [];
    const ground = map.simWorld.groundHeight;
    // A strip across the road: `from`..`to` to the left, `along`..`along + depth` ahead
    const strip = (line: Line, from: number, to: number, along: number, depth: number) => {
        const sin = Math.sin(line.yaw), cos = Math.cos(line.yaw);
        const n = Math.max(1, Math.ceil((to - from) / 1));
        const base = positions.length / 3;
        for (let i = 0; i <= n; i++) {
            const left = from + (to - from) * i / n;
            for (const ahead of [along, along + depth]) {
                const x = line.x + cos * left + sin * ahead, z = line.z - sin * left + cos * ahead;
                positions.push(x, ground(x, z) + LINE_LIFT, z);
            }
            if (i > 0) {
                const a = base + i * 2 - 2;
                index.push(a, a + 1, a + 2, a + 2, a + 1, a + 3);
            }
        }
    };
    for (const line of lines) {
        const half = line.width / 2;
        if (line.style === 'checker') {
            const n = Math.max(4, Math.round(line.width / 0.6));
            const size = line.width / n;
            for (let i = 0; i < n; i++) strip(line, -half + i * size, -half + (i + 1) * size, i % 2 ? 0 : -size, size);
        } else {
            strip(line, -half, half, -0.15, 0.3);
            if (line.style === 'double') strip(line, -half, half, 0.6, 0.3);
        }
    }
    if (!index.length) return null;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    const normals = new Float32Array(positions.length);
    for (let i = 1; i < normals.length; i += 3) normals[i] = 1;
    geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    geometry.setIndex(index);
    return geometry;
}

interface Bend { x: number; z: number; vx: number; vz: number }
interface Flight { board: number; age: number; vx: number; vz: number }

export class ActivityMarkers {
    readonly group = new THREE.Group();
    private readonly map: MapData;
    private readonly posts: readonly Post[];
    private readonly range: { sign: number; board: number; cap: number };
    private readonly signs: THREE.InstancedMesh;
    private readonly signCells: THREE.InstancedBufferAttribute;
    private readonly boards: THREE.InstancedMesh;
    private readonly boardCells: THREE.InstancedBufferAttribute;
    private readonly boardSpots: readonly { id: string; x: number; y: number; z: number; yaw: number }[];
    private readonly caps: THREE.InstancedMesh;
    private readonly capSpots: readonly { id: string; x: number; y: number; z: number }[];
    private readonly owned: { dispose(): void }[] = [];
    // Posts drawn now, by instance
    private readonly shown: Int32Array;
    private readonly bends = new Map<number, Bend>();
    private readonly flights: Flight[] = [];
    private state: MarkerState = { stars: () => 0, taken: () => false, tracked: null, run: null };
    private wait = 0;

    constructor(map: MapData, tier: RenderTier) {
        this.map = map;
        this.range = RANGE[tier];
        this.group.name = 'activities';
        const { posts, lines } = layoutMarkers(map);
        this.posts = posts;
        this.shown = new Int32Array(posts.length);
        const lit = <T extends THREE.MeshStandardMaterialParameters>(options: T) => tier === 'software'
            ? new THREE.MeshLambertMaterial({ map: options.map, color: options.color, vertexColors: options.vertexColors, side: options.side })
            : new THREE.MeshStandardMaterial(options);

        // 1. Signs on posts
        const atlas = new THREE.CanvasTexture(iconAtlas() ?? document.createElement('canvas'));
        atlas.colorSpace = THREE.SRGBColorSpace;
        atlas.anisotropy = 4;
        const sign = patchWorldMaterial(lit({ map: atlas, vertexColors: true, roughness: 0.62, metalness: 0 }), {
            uniforms: { uSignRange: { value: this.range.sign } },
            // sign = (picture, size)
            vertexDecl: 'attribute float face;\nattribute vec2 sign;\nuniform float uSignRange;\nvarying float vFace;',
            vertex: /* glsl */`
	{
		vFace = face == 1.0 ? 1.0 : 0.0;
		float cell = vFace > 0.5 ? sign.x : ${CELL_PLAIN.toFixed(1)};
		vec2 at = vec2( mod( cell, ${COLS.toFixed(1)} ), floor( cell / ${COLS.toFixed(1)} + 0.001 ) );
		vMapUv = vec2( ( at.x + uv.x ) / ${COLS.toFixed(1)}, 1.0 - ( at.y + 1.0 - uv.y ) / ${ROWS.toFixed(1)} );
		float away = distance( ( modelMatrix * instanceMatrix * vec4( 0.0, 0.0, 0.0, 1.0 ) ).xyz, cameraPosition );
		float near = 1.0 - smoothstep( uSignRange * 0.9, uSignRange, away );
		float grow = clamp( away / 38.0, 1.0, 4.5 ) * sign.y;
		vec3 foot = vec3( 0.0, ${POST_HEIGHT.toFixed(2)}, 0.0 );
		if ( face > 0.5 ) transformed = foot + ( transformed - foot ) * grow;
		else transformed.xz *= clamp( away / 55.0, 1.0, 3.0 );
		transformed *= near;
	}`,
            decl: 'varying float vFace;',
            // A little light of its own, like the reflecting film of road signs
            emissive: 'totalEmissiveRadiance += diffuseColor.rgb * 0.12 * vFace;'
        });
        this.signs = new THREE.InstancedMesh(signGeometry(), sign, Math.max(1, posts.length));
        this.signCells = new THREE.InstancedBufferAttribute(new Float32Array(Math.max(1, posts.length) * 2), 2);
        this.signs.geometry.setAttribute('sign', this.signCells);
        this.signs.name = 'activity-signs';

        // 2. Boards, two halves each
        const { signs: boards, collectibles } = map.activities;
        this.boardSpots = boards.map(({ id, x, z, yaw }) => ({ id, x, y: map.simWorld.groundHeight(x, z), z, yaw }));
        const boardMap = boardTexture();
        const board = patchWorldMaterial(lit({ map: boardMap, vertexColors: true, roughness: 0.75, metalness: 0 }), {
            // sign = (design, half)
            vertexDecl: 'attribute float face;\nattribute vec2 sign;\nvarying float vFace;',
            vertex: /* glsl */`
	vFace = face;
	vMapUv = vec2( ( uv.x + 1.0 - sign.y ) * 0.5, ( ${(BOARD_DESIGNS - 1).toFixed(1)} - sign.x + uv.y ) / ${BOARD_DESIGNS.toFixed(1)} );`,
            decl: 'varying float vFace;',
            // The back and the timber show no picture
            color: 'if ( vFace < 0.5 ) diffuseColor.rgb = vColor.rgb;'
        });
        this.boards = new THREE.InstancedMesh(boardGeometry(), board, Math.max(1, boards.length * 2));
        this.boardCells = new THREE.InstancedBufferAttribute(new Float32Array(Math.max(1, boards.length * 2) * 2), 2);
        this.boards.geometry.setAttribute('sign', this.boardCells);
        this.boards.name = 'activity-boards';

        // 3. Hubcaps: they turn and bob in the shader
        this.capSpots = collectibles.map(({ id, x, z }) => ({ id, x, y: map.simWorld.groundHeight(x, z), z }));
        const chrome = patchWorldMaterial(lit({ color: 0xd9d8d2, roughness: 0.16, metalness: 1 }), {
            vertex: /* glsl */`
	{
		float turn = uTime * 1.1 + instanceMatrix[ 3 ].x;
		mat2 r = mat2( cos( turn ), - sin( turn ), sin( turn ), cos( turn ) );
		transformed.xz = r * transformed.xz;
		transformed.y += 1.05 + sin( uTime * 1.6 + instanceMatrix[ 3 ].z ) * 0.07;
	}`
        });
        this.caps = new THREE.InstancedMesh(hubcapGeometry(), chrome, Math.max(1, collectibles.length));
        this.caps.name = 'activity-hubcaps';

        for (const mesh of [this.signs, this.boards, this.caps]) {
            mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
            // The signs grow in the shader and stand all around anyway
            mesh.frustumCulled = mesh !== this.signs;
            mesh.count = 0;
            mesh.visible = false;
            // The shadow pass does not know the growing signs: only the boards cast one
            mesh.castShadow = tier === 'desktop' && mesh === this.boards;
            mesh.receiveShadow = tier === 'desktop' && mesh === this.boards;
            this.group.add(mesh);
            this.owned.push(mesh, mesh.geometry, mesh.material as THREE.Material);
        }
        this.owned.push(atlas, boardMap);

        // 4. The lines on the road
        const paint = lineGeometry(map, lines);
        if (paint) {
            const material = patchWorldMaterial(lit({ color: 0xcfc6b0, roughness: 0.85, metalness: 0 }), {
                vertex: `transformed.y += max( 0.0, distance( ( modelMatrix * vec4( transformed, 1.0 ) ).xyz, cameraPosition ) - ${ROAD_LIFT_FROM.toFixed(1)} ) * ${(ROAD_DISTANCE_LIFT + 0.0002).toFixed(5)};`
            });
            material.polygonOffset = true;
            material.polygonOffsetFactor = material.polygonOffsetUnits = -2;
            const mesh = new THREE.Mesh(paint, material);
            mesh.name = 'activity-lines';
            mesh.frustumCulled = false;
            mesh.receiveShadow = tier === 'desktop';
            this.group.add(mesh);
            this.owned.push(paint, material);
        }
    }

    /** Stars, pickups, the tracked activity or the time run changed. */
    sync(state: MarkerState): void {
        this.state = state;
        this.wait = 0;
    }

    /** The board flies apart, away from the car. */
    smash(id: string, vx: number, vz: number): { x: number; y: number; z: number } | null {
        const board = this.boardSpots.findIndex(spot => spot.id === id);
        if (board < 0) return null;
        this.flights.push({ board, age: 0, vx, vz });
        this.wait = 0;
        return this.boardSpots[board];
    }

    /** Where a hubcap hangs. */
    capSpot(id: string): { x: number; y: number; z: number } | null {
        return this.capSpots.find(spot => spot.id === id) ?? null;
    }

    /** Once per frame while the activities are on. */
    update(dt: number, eye: { x: number; z: number }, car: MarkerCar | null): void {
        this.wait -= dt;
        if (this.wait <= 0) {
            this.wait = REFRESH_S;
            this.listSigns(eye);
            this.listCaps(eye);
            this.listBoards(eye);
        }
        if (car) this.hitPosts(car);
        if (this.bends.size) this.swingPosts(dt);
        if (this.flights.length) {
            for (const flight of this.flights) flight.age += dt;
            const left = this.flights.filter(flight => flight.age < FLY_S);
            this.flights.length = 0;
            this.flights.push(...left);
            this.listBoards(eye);
        }
    }

    dispose(): void {
        this.group.removeFromParent();
        for (const thing of this.owned) thing.dispose();
        this.owned.length = 0;
        this.group.clear();
    }

    private listSigns(eye: { x: number; z: number }): void {
        const { run, tracked, stars } = this.state;
        const r2 = this.range.sign ** 2;
        const cells = this.signCells.array as Float32Array;
        let n = 0;
        this.posts.forEach((post, i) => {
            const own = run?.id === post.activity.id;
            // Of a run under way: the next two gates
            if (post.role === 'gate' && (!own || post.gate < run.gate || post.gate > run.gate + 1)) return;
            const dx = post.x - eye.x, dz = post.z - eye.z;
            if (dx * dx + dz * dz > r2) return;
            const last = post.activity.kind === 'timeRun' && post.gate === post.activity.gates.length - 1;
            cells[n * 2] = post.role === 'end' || (post.role === 'gate' && last) ? CELL_FINISH
                : post.role === 'gate' ? CELL_GATE : kindCell(post.activity.kind, stars(post.activity.id));
            cells[n * 2 + 1] = own && post.gate === run.gate ? 1.5 : post.role === 'gate' ? 1 : tracked === post.activity.id ? 1.5 : 1;
            this.shown[n] = i;
            this.signs.setMatrixAt(n, this.postMatrix(i));
            n++;
        });
        this.show(this.signs, n);
        this.signCells.needsUpdate = true;
    }

    private postMatrix(index: number): THREE.Matrix4 {
        const post = this.posts[index];
        _rotation.setFromAxisAngle(UP, post.yaw);
        const bend = this.bends.get(index);
        if (bend) {
            const angle = Math.hypot(bend.x, bend.z);
            // Tips over towards (x, z): round the horizontal axis square to it
            if (angle > 1e-4) _rotation.premultiply(_turn.setFromAxisAngle(_axis.set(bend.z / angle, 0, -bend.x / angle), angle));
        }
        return _matrix.compose(_position.set(post.x, post.y, post.z), _rotation, _scale.set(1, 1, 1));
    }

    private hitPosts(car: MarkerCar): void {
        const speed = Math.hypot(car.vx, car.vz);
        if (speed < 1) return;
        for (let n = 0; n < this.signs.count; n++) {
            const index = this.shown[n];
            const post = this.posts[index];
            const dx = post.x - car.x, dz = post.z - car.z;
            if (dx * dx + dz * dz > HIT_REACH * HIT_REACH || Math.abs(post.y - car.y) > 1.5) continue;
            const bend = this.bends.get(index) ?? { x: 0, z: 0, vx: 0, vz: 0 };
            bend.x = car.vx / speed * BEND_MAX;
            bend.z = car.vz / speed * BEND_MAX;
            bend.vx = bend.vz = 0;
            this.bends.set(index, bend);
        }
    }

    private swingPosts(dt: number): void {
        const step = Math.min(dt, 0.05);
        for (const [index, bend] of this.bends) {
            bend.vx -= (bend.x * BEND_SPRING + bend.vx * BEND_DAMPING) * step;
            bend.vz -= (bend.z * BEND_SPRING + bend.vz * BEND_DAMPING) * step;
            bend.x += bend.vx * step;
            bend.z += bend.vz * step;
            if (Math.abs(bend.x) + Math.abs(bend.z) + Math.abs(bend.vx) + Math.abs(bend.vz) < 0.01) this.bends.delete(index);
        }
        for (let n = 0; n < this.signs.count; n++) this.signs.setMatrixAt(n, this.postMatrix(this.shown[n]));
        this.signs.instanceMatrix.needsUpdate = true;
    }

    private listBoards(eye: { x: number; z: number }): void {
        const r2 = this.range.board ** 2;
        const cells = this.boardCells.array as Float32Array;
        let n = 0;
        this.boardSpots.forEach((spot, i) => {
            const flight = this.flights.find(entry => entry.board === i);
            if (!flight && (this.state.taken(spot.id) || (spot.x - eye.x) ** 2 + (spot.z - eye.z) ** 2 > r2)) return;
            for (const half of [0, 1]) {
                cells[n * 2] = i % BOARD_DESIGNS;
                cells[n * 2 + 1] = half;
                this.boards.setMatrixAt(n++, this.boardMatrix(spot, half, flight));
            }
        });
        this.show(this.boards, n);
        this.boardCells.needsUpdate = true;
    }

    private boardMatrix(spot: { x: number; y: number; z: number; yaw: number }, half: number, flight: Flight | undefined): THREE.Matrix4 {
        _rotation.setFromAxisAngle(UP, spot.yaw);
        _position.set(spot.x, spot.y, spot.z);
        _scale.set(1, 1, 1);
        if (half) {
            // Moved over by its width: the geometry runs from the middle outwards
            _position.x -= Math.cos(spot.yaw) * BOARD_WIDTH / 2;
            _position.z += Math.sin(spot.yaw) * BOARD_WIDTH / 2;
        }
        if (flight) {
            const t = flight.age;
            const side = half ? -1 : 1;
            _position.x += (flight.vx * 0.85 + Math.cos(spot.yaw) * side * 3) * t;
            _position.z += (flight.vz * 0.85 - Math.sin(spot.yaw) * side * 3) * t;
            _position.y = Math.max(this.map.simWorld.groundHeight(_position.x, _position.z) - 0.4, _position.y + 5.5 * t - 4.9 * t * t);
            const speed = Math.hypot(flight.vx, flight.vz) || 1;
            _rotation.premultiply(_turn.setFromAxisAngle(_axis.set(flight.vz / speed, 0, -flight.vx / speed), t * (5 + side)))
                .premultiply(_turn.setFromAxisAngle(UP, side * t * 2.4));
            _scale.setScalar(Math.min(1, (FLY_S - t) * 4));
        }
        return _matrix.compose(_position, _rotation, _scale);
    }

    private listCaps(eye: { x: number; z: number }): void {
        const r2 = this.range.cap ** 2;
        let n = 0;
        for (const spot of this.capSpots) {
            if (this.state.taken(spot.id) || (spot.x - eye.x) ** 2 + (spot.z - eye.z) ** 2 > r2) continue;
            this.caps.setMatrixAt(n++, _matrix.makeTranslation(spot.x, spot.y, spot.z));
        }
        this.show(this.caps, n);
    }

    private show(mesh: THREE.InstancedMesh, count: number): void {
        mesh.count = count;
        mesh.visible = count > 0;
        mesh.instanceMatrix.needsUpdate = true;
        // Round what is listed now: all of it behind the camera costs no draw call
        if (mesh.frustumCulled) mesh.computeBoundingSphere();
    }
}
