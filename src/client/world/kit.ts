import * as THREE from 'three';
import { FetchTally } from '../assets/fetchTally.js';
import type { RenderTier } from '../effects/renderQuality.js';
import { getKTX2Loader } from '../assets/gltfLoader.js';
import { kitGlassBlocks, numberWindows, shiftWindows, type NumberedWindow } from '../render/kitGlass.js';
import { dressWalls, findWalls, kitWallBlocks, type WallCorners } from '../render/kitWalls.js';
import { patchWorldMaterial } from './materials.js';
import { worldTexture } from './textures.js';
import { wallParts } from './wallParts.js';
import { downtownFloors, wallHeight, type WallPlan } from './wallPlan.js';

// The building kit of the curated map (tools/models/buildings, public/models/kit,
// docs/phase-3-design.md A23, A24, A41): one meshopt GLB per group, three
// LODs per piece, all pieces on one material with a shared KTX2 atlas.
// A map loads the groups with the pieces it draws (kitPieces.ts), each once
// per page; every piece's LODs are turned into plain arrays in the piece's
// own frame (origin on the ground at the street front, front along +z),
// which the chunk builder transforms and merges (kitCells.ts, mapWorld).

export interface KitGeometry {
    positions: Float32Array;
    normals: Float32Array;
    uvs: Float32Array;
    colors: Float32Array;
    index: Uint32Array;
}

export interface KitPieceData {
    id: string;
    category: string;
    lods: KitGeometry[];
    // Switch distances of the category (m): LOD0 → 1, LOD1 → 2
    lodDistances: number[];
    // Downtown: the side and rear walls of every LOD (render/kitWalls.ts)
    walls?: WallCorners[];
}

export interface KitCatalog {
    // The pieces of all groups loaded so far
    pieces: Map<string, KitPieceData>;
    material: THREE.Material;
    // The atlas textures (for the instanced props' material)
    textures: THREE.Texture[];
}

/** The kit of the page: `load` fetches the groups holding these pieces (those already in count at once). */
export interface KitLibrary {
    load(pieces: Iterable<string>): Promise<KitCatalog>;
}

interface KitManifest {
    groups: Record<string, { file: string; hash: string; bytes: number; pieces: Record<string, unknown> }>;
    atlas: Record<string, { file: string; hash: string; bytes: number }>;
}

/** The manifest's groups holding any of the pieces, in the manifest's order. */
export function groupsOf(manifest: { groups: Record<string, { pieces: Record<string, unknown> }> }, pieces: Iterable<string>): string[] {
    const wanted = new Set(pieces);
    return Object.keys(manifest.groups).filter(group => Object.keys(manifest.groups[group].pieces).some(piece => wanted.has(piece)));
}

const BASE = `${import.meta.env.BASE_URL}models/kit/`;

// The piece's arrays from one LOD object (meshes under it, in piece space)
function extractLod(lod: THREE.Object3D, pieceInverse: THREE.Matrix4): KitGeometry | null {
    const meshes: THREE.Mesh[] = [];
    lod.traverse(object => { if ((object as THREE.Mesh).isMesh) meshes.push(object as THREE.Mesh); });
    if (!meshes.length) return null;
    let vertexCount = 0, indexCount = 0;
    for (const mesh of meshes) {
        vertexCount += mesh.geometry.attributes.position.count;
        indexCount += mesh.geometry.index ? mesh.geometry.index.count : mesh.geometry.attributes.position.count;
    }
    const out: KitGeometry = {
        positions: new Float32Array(vertexCount * 3),
        normals: new Float32Array(vertexCount * 3),
        uvs: new Float32Array(vertexCount * 2),
        colors: new Float32Array(vertexCount * 3),
        index: new Uint32Array(indexCount)
    };
    const matrix = new THREE.Matrix4(), normalMatrix = new THREE.Matrix3();
    const v = new THREE.Vector3();
    let base = 0, t = 0;
    for (const mesh of meshes) {
        mesh.updateWorldMatrix(true, false);
        matrix.multiplyMatrices(pieceInverse, mesh.matrixWorld);
        normalMatrix.getNormalMatrix(matrix);
        const g = mesh.geometry;
        const P = g.attributes.position, N = g.attributes.normal, UV = g.attributes.uv, C = g.attributes.color;
        for (let i = 0; i < P.count; i++) {
            v.fromBufferAttribute(P, i).applyMatrix4(matrix);
            out.positions.set([v.x, v.y, v.z], (base + i) * 3);
            if (N) {
                v.fromBufferAttribute(N, i).applyMatrix3(normalMatrix).normalize();
                out.normals.set([v.x, v.y, v.z], (base + i) * 3);
            }
            if (UV) out.uvs.set([UV.getX(i), UV.getY(i)], (base + i) * 2);
            if (C) out.colors.set([C.getX(i), C.getY(i), C.getZ(i)], (base + i) * 3);
            else out.colors.set([1, 1, 1], (base + i) * 3);
        }
        if (g.index) {
            for (let i = 0; i < g.index.count; i++) out.index[t++] = base + g.index.getX(i);
        } else {
            for (let i = 0; i < P.count; i++) out.index[t++] = base + i;
        }
        base += P.count;
    }
    return out;
}

// The painted signs on downtown's walls, asked for with the first downtown
// group; until then, and where they fail to load, no wall has any paint
const wallSigns: THREE.IUniform<THREE.Texture | null> = { value: null };

function kitMaterial(source: THREE.MeshStandardMaterial, tier: RenderTier): THREE.Material {
    // Windows are numbered by whole turns of the atlas (render/kitGlass.ts),
    // walls tell by them where they are (render/kitWalls.ts)
    for (const map of [source.map, source.normalMap, source.aoMap, source.roughnessMap, source.metalnessMap, source.emissiveMap]) {
        if (map) map.wrapS = map.wrapT = THREE.RepeatWrapping;
    }
    if (tier === 'software') {
        const lambert = new THREE.MeshLambertMaterial({
            map: source.map, vertexColors: true, emissiveMap: source.emissiveMap, emissive: new THREE.Color(1, 0.8, 0.6), emissiveIntensity: 0.6
        });
        lambert.name = 'kit_atlas';
        return patchWorldMaterial(lambert, kitGlassBlocks(false));
    }
    const material = new THREE.MeshStandardMaterial({
        map: source.map,
        normalMap: tier === 'desktop' ? source.normalMap : null,
        aoMap: source.aoMap,
        roughnessMap: source.roughnessMap,
        metalnessMap: source.metalnessMap,
        emissiveMap: source.emissiveMap,
        emissive: new THREE.Color(1, 0.8, 0.6),
        // Lamps in the shops and neon, dimmed by day (render/kitGlass.ts)
        emissiveIntensity: 0.9,
        vertexColors: true,
        roughness: 1,
        metalness: 1,
        envMapIntensity: 0.9,
        aoMapIntensity: 0.8
    });
    material.name = 'kit_atlas';
    // Walls cast from their sunny faces (see materials.ts, the facades)
    material.shadowSide = THREE.FrontSide;
    const glass = kitGlassBlocks(true), walls = kitWallBlocks(wallSigns);
    return patchWorldMaterial(material, {
        macro: 0.05, macroScale: 25, ...glass, decl: glass.decl + walls.decl, color: glass.color + walls.color, uniforms: walls.uniforms
    });
}

/**
 * Opens the kit: its manifest and loaders (GLTFLoader with meshopt and
 * KTX2). The atlas is referenced by every GLB; a shared KTX2 loader answers
 * each URL once, so it is fetched, transcoded and uploaded once.
 */
export async function openKit(
    renderer: THREE.WebGLRenderer,
    tier: RenderTier,
    // The files' downloads (GLBs and atlas), for the loading screen
    tally: FetchTally = new FetchTally()
): Promise<KitLibrary> {
    const [{ GLTFLoader }, { MeshoptDecoder }, ktx2] = await Promise.all([
        import('three/examples/jsm/loaders/GLTFLoader.js'),
        import('three/examples/jsm/libs/meshopt_decoder.module.js'),
        getKTX2Loader(renderer)
    ]);
    await MeshoptDecoder.ready;
    const manifest = await (await fetch(`${BASE}manifest.json`, { cache: 'no-cache' })).json() as KitManifest;
    // One texture per URL, whatever the number of GLBs asking for it
    const textures = new Map<string, Promise<THREE.Texture>>();
    const sharedKtx2 = Object.create(ktx2) as typeof ktx2;
    // The atlas by its content hash (cached as immutable, like the GLBs)
    const atlasHash = new Map(Object.values(manifest.atlas).map(entry => [entry.file, entry.hash]));
    // Software WebGL draws the kit with its albedo and emission only: the
    // normal and ARM maps would cost it a transcode and an upload for nothing
    const unused = tier === 'software' ? /kit_atlas_(normal|arm)\.ktx2$/ : null;
    // What comes over the network: the atlas maps this tier uses, the groups as they are asked for
    for (const entry of Object.values(manifest.atlas)) if (!unused?.test(entry.file)) tally.expect(entry.file, entry.bytes);
    sharedKtx2.load = ((url: string, onLoad: (texture: THREE.Texture) => void, _progress?: unknown, onError?: (error: unknown) => void) => {
        let texture = textures.get(url);
        if (!texture && unused?.test(url)) {
            texture = Promise.resolve(new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1));
            textures.set(url, texture);
        }
        if (!texture) {
            const file = url.slice(url.lastIndexOf('/') + 1);
            const hash = atlasHash.get(file);
            texture = ktx2.loadAsync(hash ? `${url}?v=${hash}` : url, tally.listener(file));
            void texture.finally(() => tally.fetched(file)).catch(() => undefined);
            textures.set(url, texture);
        }
        texture.then(onLoad, onError);
    }) as unknown as typeof ktx2.load;
    const loader = new GLTFLoader();
    loader.setMeshoptDecoder(MeshoptDecoder);
    loader.setKTX2Loader(sharedKtx2);
    const pieces = new Map<string, KitPieceData>();
    let catalog: KitCatalog | null = null;
    // The groups asked for so far; a failed one may be asked for again
    const groups = new Map<string, Promise<void>>();
    const loadGroup = async (name: string): Promise<void> => {
        const group = manifest.groups[name];
        tally.expect(group.file, group.bytes);
        const { scene } = await loader.loadAsync(`${BASE}${group.file}?v=${group.hash}`, tally.listener(group.file))
            .finally(() => tally.fetched(group.file));
        const source = addPieces(scene, pieces);
        if (!source) throw new Error(`kit: no material in ${group.file}`);
        if (tier !== 'software' && Object.keys(group.pieces).some(downtownFloors)) {
            wallSigns.value ??= worldTexture('generated/wall_signs', { repeat: false });
        }
        // One material for all groups: the first one's, with the shared atlas
        catalog ??= {
            pieces,
            material: kitMaterial(source, tier),
            textures: [source.map, source.normalMap, source.aoMap, source.emissiveMap].filter((t): t is THREE.Texture => !!t)
        };
        // The GLB's geometry lives on in the arrays; its GPU side never existed
        scene.traverse(object => (object as THREE.Mesh).geometry?.dispose());
    };
    return {
        async load(wanted) {
            await Promise.all(groupsOf(manifest, wanted).map(name => {
                let group = groups.get(name);
                if (!group) {
                    group = loadGroup(name);
                    groups.set(name, group);
                    group.catch(() => groups.delete(name));
                }
                return group;
            }));
            if (!catalog) throw new Error('kit: none of the pieces is in the kit');
            return catalog;
        }
    };
}

/** Reads a group's pieces into the catalogue's arrays; returns the group's material. */
function addPieces(scene: THREE.Object3D, pieces: Map<string, KitPieceData>): THREE.MeshStandardMaterial | null {
    let source: THREE.MeshStandardMaterial | null = null;
    const inverse = new THREE.Matrix4();
    scene.updateMatrixWorld(true);
    scene.traverse(object => {
        const extras = object.userData as { kit_piece?: string; category?: string; lod_distances?: number[]; footprint?: Footprint };
        if (!extras.kit_piece) return;
        inverse.copy(object.matrixWorld).invert();
        const lods: KitGeometry[] = [];
        for (let l = 0; l < 3; l++) {
            const lod = object.getObjectByName(`${extras.kit_piece}_lod${l}`);
            const arrays = lod ? extractLod(lod, inverse) : null;
            if (arrays) lods.push(arrays);
        }
        const floors = downtownFloors(extras.kit_piece), { footprint } = extras;
        let walls: WallCorners[] | undefined;
        if (floors && footprint) {
            for (let l = 1; l < lods.length; l++) lods[l] = withSideWindows(lods[l], lods[0], footprint, l > 1);
            walls = lods.map(lod => findWalls(lod, footprint, wallHeight(floors)));
        }
        let windows: NumberedWindow[] | undefined;
        for (const lod of lods) {
            const numbered = numberWindows(lod, windows);
            windows ??= numbered;
        }
        object.traverse(child => {
            const mesh = child as THREE.Mesh;
            if (!source && mesh.isMesh) source = mesh.material as THREE.MeshStandardMaterial;
        });
        if (lods.length) {
            pieces.set(extras.kit_piece, {
                id: extras.kit_piece, category: extras.category ?? 'building', lods,
                lodDistances: extras.lod_distances ?? [60, 180], walls
            });
        }
    });
    return source;
}

interface Footprint { minX: number; maxX: number; minZ: number; maxZ: number }

// How deep the kit sets its panes and doors into a wall at most, and how far
// before the wall the coarser models show them
const PANE_DEPTH = 0.4, PANE_PROUD = 0.03;

/**
 * A coarser model of a downtown house with the windows, shop windows and
 * doors of the finest one's sides, flat on the wall. The kit leaves them out
 * (and at LOD2 those of the rear as well), so phones, which draw LOD1 up
 * close, saw a corner house as a bare box.
 */
export function withSideWindows(lod: KitGeometry, finest: KitGeometry, footprint: Footprint, rear: boolean): KitGeometry {
    const { positions: P, normals: N, uvs: UV, index } = finest;
    // Shop fronts, windows, doors: the lower half of the atlas, without signs, palette and awnings
    const picture = (i: number) => UV[i * 2 + 1] > 0.5 && (UV[i * 2 + 1] < 0.75 || UV[i * 2] < 0.5);
    const plane = (i: number): [axis: number, at: number] | null => {
        const inside = (depth: number) => depth > -0.01 && depth < PANE_DEPTH;
        if (N[i * 3] > 0.9 && inside(footprint.maxX - P[i * 3])) return [0, footprint.maxX + PANE_PROUD];
        if (N[i * 3] < -0.9 && inside(P[i * 3] - footprint.minX)) return [0, footprint.minX - PANE_PROUD];
        if (rear && N[i * 3 + 2] < -0.9 && inside(P[i * 3 + 2] - footprint.minZ)) return [2, footprint.minZ - PANE_PROUD];
        return null;
    };
    const taken = new Map<number, number>();
    const vertices: number[] = [], triangles: number[] = [];
    const first = lod.positions.length / 3;
    for (let t = 0; t < index.length; t += 3) {
        const corners = [index[t], index[t + 1], index[t + 2]];
        if (!corners.every(i => picture(i) && plane(i))) continue;
        for (const i of corners) {
            let own = taken.get(i);
            if (own === undefined) {
                own = first + vertices.length;
                taken.set(i, own);
                vertices.push(i);
            }
            triangles.push(own);
        }
    }
    if (!triangles.length) return lod;
    const join = (own: Float32Array, from: Float32Array, size: number): Float32Array => {
        const out = new Float32Array(own.length + vertices.length * size);
        out.set(own);
        vertices.forEach((i, k) => out.set(from.subarray(i * size, (i + 1) * size), own.length + k * size));
        return out;
    };
    const out: KitGeometry = {
        positions: join(lod.positions, P, 3), normals: join(lod.normals, N, 3), uvs: join(lod.uvs, UV, 2), colors: join(lod.colors, finest.colors, 3),
        index: new Uint32Array(lod.index.length + triangles.length)
    };
    out.index.set(lod.index);
    out.index.set(triangles, lod.index.length);
    vertices.forEach((i, k) => {
        const [axis, at] = plane(i)!;
        out.positions[(first + k) * 3 + axis] = at;
    });
    return out;
}

// ---- Placing and merging ----

/** A piece in the world: origin and heading (rotation.y = yaw: local +z along (sin, cos)). */
export interface KitInstance {
    piece: string;
    x: number;
    y: number;
    z: number;
    // Local +z axis in the world (unit)
    ux: number;
    uz: number;
    // Downtown: how its side and rear walls look and what hangs on them
    walls?: WallPlan;
}

/**
 * Merges the given LOD of the instances into one geometry (null if empty).
 * With a coarser `shadowLod` its triangles follow behind the drawn ones, for
 * the shadow map alone: `userData.shadowRange` is their part of the index.
 */
export function mergeKit(catalog: KitCatalog, instances: readonly KitInstance[], lod: number, shadowLod = lod): THREE.BufferGeometry | null {
    let vertices = 0, indices = 0, drawn = 0;
    const parts: { geometry: KitGeometry; instance: KitInstance; walls?: WallCorners }[] = [];
    for (const level of shadowLod > lod ? [lod, shadowLod] : [lod]) {
        for (const instance of instances) {
            const piece = catalog.pieces.get(instance.piece);
            if (!piece) continue;
            const l = Math.min(level, piece.lods.length - 1);
            const add = (geometry: KitGeometry, walls?: WallCorners) => {
                parts.push({ geometry, instance, walls });
                vertices += geometry.positions.length / 3;
                indices += geometry.index.length;
            };
            add(piece.lods[l], piece.walls?.[l]);
            const fittings = instance.walls && wallParts(instance.walls, l);
            if (fittings) add(fittings);
        }
        if (level === lod) drawn = indices;
    }
    if (!parts.length) return null;
    const positions = new Float32Array(vertices * 3), normals = new Float32Array(vertices * 3);
    const uvs = new Float32Array(vertices * 2), colors = new Float32Array(vertices * 3);
    const index = vertices > 65535 ? new Uint32Array(indices) : new Uint16Array(indices);
    let v = 0, t = 0;
    for (const { geometry, instance, walls } of parts) {
        // Local x axis (uz, -ux), local z axis (ux, uz)
        const cx = instance.uz, sx = -instance.ux, cz = instance.ux, sz = instance.uz;
        const n = geometry.positions.length / 3;
        const P = geometry.positions, N = geometry.normals;
        for (let i = 0; i < n; i++) {
            const lx = P[i * 3], ly = P[i * 3 + 1], lz = P[i * 3 + 2];
            positions[(v + i) * 3] = instance.x + lx * cx + lz * cz;
            positions[(v + i) * 3 + 1] = instance.y + ly;
            positions[(v + i) * 3 + 2] = instance.z + lx * sx + lz * sz;
            const nx = N[i * 3], ny = N[i * 3 + 1], nz = N[i * 3 + 2];
            normals[(v + i) * 3] = nx * cx + nz * cz;
            normals[(v + i) * 3 + 1] = ny;
            normals[(v + i) * 3 + 2] = nx * sx + nz * sz;
        }
        uvs.set(geometry.uvs, v * 2);
        shiftWindows(uvs, v, v + n, instance.x, instance.z);
        if (walls && instance.walls) dressWalls(uvs, v, walls, instance.walls.floors, new Map(instance.walls.faces.map(face => [face.side, face.look])));
        colors.set(geometry.colors, v * 3);
        for (let i = 0; i < geometry.index.length; i++) index[t++] = v + geometry.index[i];
        v += n;
    }
    const merged = new THREE.BufferGeometry();
    merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    merged.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    merged.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    merged.setIndex(new THREE.BufferAttribute(index, 1));
    merged.computeBoundingSphere();
    merged.computeBoundingBox();
    merged.setDrawRange(0, drawn);
    if (indices > drawn) merged.userData.shadowRange = { start: drawn, count: indices - drawn };
    return merged;
}

/** One LOD of a piece as a geometry in its own frame (for instancing). */
export function pieceGeometry(catalog: KitCatalog, piece: string, lod: number): THREE.BufferGeometry | null {
    return mergeKit(catalog, [{ piece, x: 0, y: 0, z: 0, ux: 0, uz: 1 }], lod);
}
