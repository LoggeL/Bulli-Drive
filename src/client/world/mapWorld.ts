import * as THREE from 'three';
import type { Vec2 } from '../../shared/map/geometry.js';
import { heightAt, type Heightfield } from '../../shared/map/heightfield.js';
import type { MapData } from '../../shared/map/mapData.js';
import type { FurnitureKind } from '../../shared/map/furniture.js';
import { areaRailLine, BOLLARD_TOP, railLine } from '../../shared/map/rails.js';
import type { RailKind } from '../../shared/map/roadSchema.js';
import { leftNormal, pointAt } from '../../shared/map/spline.js';
import { KIT_FOOTPRINTS } from '../../shared/map/structures.js';
import type { RoomKind } from '../../shared/protocol.js';
import type { RenderTier } from '../effects/renderQuality.js';
import { Batch, rgb } from './batch.js';
import { initBiomeTextures, preloadBiomeTextures } from './biomeTextures.js';
import { Breakables, PIECES, type BreakableItem } from './breakables.js';
import { ChunkedInstances, chunkGridFor, ChunkView, SHADOW_REACH, type ChunkGrid, type InstanceSpec } from './chunkedInstances.js';
import { markColliderAt } from './colliderTags.js';
import { DiscoveryRenderer } from './discoveryRenderer.js';
import { buildFountain } from './fountain.js';
import { furnitureGeometry } from './streetFurniture.js';
import { FINISH, PropBatch, type Finish } from './furniture.js';
import { HeroPropsLayer } from './heroProps.js';
import { mergeKit, pieceGeometry, type KitCatalog, type KitInstance } from './kit.js';
import { cellDistance, cellKey, cellLod, CELL_SIZES, drawsCoarse, occupiedCells, selectCells, type CellLevel, type CellRef } from './kitCells.js';
import type { WorldMaterials } from './materials.js';
import { createPalmField, type PalmField, type PalmSpot } from './palms.js';
import { alongPolyline, polylineLength, postsAlong, railPieces } from './railings.js';
import { railSpots } from './viewpoint.js';
import { BUSH_CELL, createBushMaterial, leafBushGeometry } from './bushes.js';
import { GroundCover } from './groundCover.js';
import { groundUniforms } from './groundGlsl.js';
import { heightTexture } from './heightMap.js';
import { ChunkedMesh } from './chunkedMesh.js';
import { MergedParts, type MergedPart } from './mergedParts.js';
import { Roads } from './roads.js';
import { mailboxSpots, ranchFences, scatterDecor, type DecorSpot } from './scatter.js';
import { createPostFoamMaterial, createSea, postFoamGeometry, postsAt, type WaterPost } from './sea.js';
import { createTerrainMaterial, createTerrainTextures, groundUnderDecks, TerrainField, type TerrainTextures } from './terrain.js';
import { TreeField } from './trees.js';
import { treeSpots } from './treeSpecies.js';
import { shrubGeometry, treeCardGeometry, treeCardInstances, type TreeSpot } from './vegetation.js';
import { WORLD_QUALITY, type WorldQuality } from './worldQuality.js';

// The world of a curated map as the client draws it (docs/phase-3-design.md
// 9, 10, 11; M4): the terrain rings, the sea, the roads, the kit's
// buildings, landmarks, containers and pier merged per cell and LOD, the
// plants with colliders where the sim has them, the client's own scatter,
// guard rails, barriers, fences and railings, the plaza's fountain. Built
// once per page; update() runs every frame before rendering.
//
// Look and collision agree: every prop that stands on a collider is drawn
// at that collider's position (colliderTags.ts, tests/client/mapScene.test.ts).

const GUARDRAIL = { piece: 'guardrail_segment', length: 3.81 };
const JERSEY = { piece: 'arena_jersey', length: 3.81 };
const PIER_SEGMENT = 10;
// Rock pieces of the plants with a rock collider
const ROCK_PIECES = { boulder: 'rock_boulder_l', rock: 'rock_boulder_m' } as const;
export type RockKind = keyof typeof ROCK_PIECES;

/**
 * How deep (m) to sink a scattered rock/boulder below center `heightAt(hf, x, z)`
 * by sampling exact `minCornerY` across its actual rotated kit footprint
 * (`rock_boulder_l` max extent 3.066 * size, `rock_boulder_m` 1.435 * size),
 * ensuring zero downhill rim hover even on 34°+ slopes.
 */
export function rockSinkDepth(hf: Heightfield, x: number, z: number, yaw: number, kind: RockKind, size: number): number {
    const fp = KIT_FOOTPRINTS[ROCK_PIECES[kind]];
    const centerY = heightAt(hf, x, z);
    const cos = Math.cos(yaw), sin = Math.sin(yaw);
    const samples: readonly [number, number][] = [
        [fp.minX, fp.minZ], [fp.maxX, fp.minZ], [fp.maxX, fp.maxZ], [fp.minX, fp.maxZ],
        [fp.minX, 0], [fp.maxX, 0], [0, fp.minZ], [0, fp.maxZ]
    ];
    let minCornerY = centerY;
    for (const [lx, lz] of samples) {
        const wx = x + (lx * cos + lz * sin) * size;
        const wz = z + (-lx * sin + lz * cos) * size;
        const hy = heightAt(hf, wx, wz);
        if (hy < minCornerY) minCornerY = hy;
    }
    const drop = Math.max(0, centerY - minCornerY);
    return 0.25 * size + drop;
}
// Fences: posts every 3 m, 2.4 m high chain-link panels
const FENCE_POST_SPACING = 3;
const FENCE_HEIGHT = 2.4;
// Wooden railings: posts every 2 m, 1.05 m
const RAIL_POST_SPACING = 2;
// Heights of the two rails of the ranch's fences
const RANCH_RAILS = [0.55, 1.05];
const PALLETS_PER_STACK = 3;
const PALLET_HEIGHT = 0.145;
const RAIL_HEIGHT = 1.05;
// A quay's bollards (rail kind 'bollard')
const BOLLARD_SPACING = 3;
// The lookout's coin telescopes: painted steel, dark lenses
const TELESCOPE: Finish = { color: rgb(0x2f5d45), rough: 0.42, metal: 0.25 };
// Painted sheet metal of the mailboxes
const MAILBOX: Finish = { color: rgb(0x3b3f44), rough: 0.45, metal: 0.3 };
const LENS: Finish = { color: rgb(0x141617), rough: 0.2 };

interface CellMesh {
    ref: CellRef;
    mesh: THREE.Mesh | null;
    lastUsed: number;
    // Draws the coarser LOD behind its own (drawsCoarse)
    coarse: boolean;
}

// The chain-link panels: a diamond mesh of wire cut out in the shader
function fenceMaterial(tier: RenderTier): THREE.Material {
    const material = tier === 'software'
        ? new THREE.MeshLambertMaterial({ color: 0x9a9e9b, side: THREE.DoubleSide, transparent: true, opacity: 0.35, depthWrite: false })
        : new THREE.MeshStandardMaterial({ color: 0x9a9e9b, roughness: 0.45, metalness: 0.8, side: THREE.DoubleSide, alphaTest: 0.5 });
    if (tier === 'software') return material;
    material.onBeforeCompile = shader => {
        shader.vertexShader = shader.vertexShader
            .replace('#include <common>', '#include <common>\nvarying vec2 vFence;')
            .replace('#include <uv_vertex>', '#include <uv_vertex>\nvFence = uv;');
        shader.fragmentShader = shader.fragmentShader
            .replace('#include <common>', '#include <common>\nvarying vec2 vFence;')
            .replace('#include <alphatest_fragment>', /* glsl */`
	{
		// 5 cm diamonds of 3 mm wire; far away the wire blends into a veil
		vec2 q = vec2( vFence.x + vFence.y, vFence.x - vFence.y ) / 0.07;
		vec2 fw = fwidth( q );
		vec2 d = abs( fract( q ) - 0.5 );
		float wire = max( 1.0 - smoothstep( 0.04, 0.04 + fw.x, 0.5 - d.x ), 1.0 - smoothstep( 0.04, 0.04 + fw.y, 0.5 - d.y ) );
		float far = smoothstep( 0.3, 0.8, max( fw.x, fw.y ) );
		float alpha = mix( wire, 0.22, far );
		if ( alpha < 0.5 && ( far < 0.5 || fract( dot( gl_FragCoord.xy, vec2( 0.5, 0.25 ) ) ) > alpha ) ) discard;
	}`);
    };
    material.customProgramCacheKey = () => 'bulli-fence';
    return material;
}

// A sunshade: pole and a canopy of eight panels in two colours
function sunshadeGeometry(canopy: number, stripe: number): THREE.BufferGeometry {
    const batch = new PropBatch('sunshade');
    batch.add(new THREE.CylinderGeometry(0.025, 0.025, 2.3, 6).translate(0, 1.15, 0), FINISH.canvasPole);
    const cloth = new THREE.ConeGeometry(1.2, 0.45, 8, 1, true).translate(0, 2.2, 0);
    const colors = new Float32Array(cloth.attributes.position.count * 3);
    const a = new THREE.Color(canopy), b = new THREE.Color(stripe);
    for (let i = 0; i < cloth.attributes.position.count; i++) {
        const angle = Math.atan2(cloth.attributes.position.getZ(i), cloth.attributes.position.getX(i));
        const c = Math.floor(((angle / (Math.PI * 2)) + 1) * 8 + 0.5) % 2 ? a : b;
        c.toArray(colors, i * 3);
    }
    cloth.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    batch.add(cloth, { color: [1, 1, 1], rough: 0.85 });
    return batch.build()!;
}

// The painted bushes of the terrain take over where the real ones thin out
function bushRange(quality: WorldQuality): { from: number; to: number } {
    const sight = quality.cover?.bushes?.sight ?? 0;
    return { from: sight * 0.5, to: sight * 0.95 + 1 };
}

export class MapWorld {
    readonly group = new THREE.Group();
    readonly terrain: TerrainField;
    private readonly originX: number;
    private readonly originZ: number;
    private readonly extent: number;
    private readonly grid: ChunkGrid;
    private readonly view: ChunkView;
    private readonly terrainTextures: TerrainTextures;
    private readonly terrainMaterial: THREE.Material;
    private readonly seaMesh: THREE.Mesh | null = null;
    private readonly roads: Roads;
    private readonly chunked: ChunkedMesh[] = [];
    private readonly heights: THREE.DataTexture | null = null;
    private readonly cover: GroundCover | null = null;
    private trees: TreeField | null = null;
    private readonly plantsGroup = new THREE.Group();
    private readonly propsGroup = new THREE.Group();
    private readonly palms: PalmField;
    private readonly heroPropsLayer: HeroPropsLayer;
    private readonly discoveryRenderer: DiscoveryRenderer;
    private readonly sharedMaterials = new Set<THREE.Material>();
    private readonly instanced: ChunkedInstances[] = [];
    /** The fences, mailboxes and small things that give way to the cars. */
    readonly breakables: Breakables;
    private readonly partyOnly: THREE.Object3D[] = [];
    private kit: KitCatalog | null = null;
    private readonly kitGroup = new THREE.Group();
    private readonly kitInstances: KitInstance[];
    private readonly cells = new Map<string, CellMesh>();
    private readonly occupied: Set<string>;
    private previousCells = new Set<string>();
    private frame = 0;
    private disposed = false;
    quality: WorldQuality;
    // Scatter spots (e2e hook, tests)
    readonly decor: DecorSpot[];

    constructor(readonly map: MapData, readonly tier: RenderTier, readonly M: WorldMaterials, quality: WorldQuality, renderer: THREE.WebGLRenderer | null) {
        this.quality = quality;
        this.group.name = 'map';
        const hf = map.hf;
        const spec = hf.spec;
        this.originX = spec.originX;
        this.originZ = spec.originZ;
        this.extent = (spec.cols - 1) * spec.cellSize;
        this.grid = chunkGridFor(spec);
        this.view = new ChunkView(-25, 260, this.grid);

        for (const value of Object.values(M)) {
            if (value instanceof THREE.Material) this.sharedMaterials.add(value);
        }

        // Lazy biome PBR textures: only fetches sets required by this map
        initBiomeTextures(renderer, tier === 'desktop' ? 8 : 4);
        void preloadBiomeTextures(map.atmosphere.biomeTextures, renderer, tier);

        const ground = (x: number, z: number) => heightAt(hf, x, z);
        const decks = groundUnderDecks(hf);

        this.terrainTextures = createTerrainTextures(map, decks, tier);
        this.terrainMaterial = createTerrainMaterial(tier, decks, this.terrainTextures, map.atmosphere, bushRange(quality));
        this.terrain = new TerrainField(hf, quality.terrain, this.terrainMaterial, decks);
        this.group.add(this.terrain.group);

        if (map.atmosphere.hasSea) {
            this.seaMesh = createSea(decks, tier, map.atmosphere);
            this.group.add(this.seaMesh);
        }

        this.roads = new Roads(map.net, ground, tier, groundUniforms(this.terrainTextures.ground, spec, map.atmosphere), map.atmosphere.biome, this.grid);
        this.group.add(this.roads.group);

        this.kitGroup.name = 'kit';
        this.group.add(this.kitGroup);
        this.kitInstances = this.buildKitInstances();
        this.occupied = occupiedCells(this.kitInstances, this.originX, this.originZ);
        for (const lot of map.buildings) markColliderAt('building', lot.x, lot.z);
        for (const structure of map.structures) markColliderAt(structure.kind === 'container' ? 'container' : 'landmark', structure.x, structure.z);

        if (quality.cover && tier !== 'software') {
            this.heights = heightTexture(decks);
            this.cover = new GroundCover(decks, this.terrainTextures.layers, this.heights, groundUniforms(this.terrainTextures.ground, spec, map.atmosphere), quality.cover, tier);
            this.group.add(this.cover.group);
        }

        const plants = this.plantsGroup;
        plants.name = 'plants';
        this.group.add(plants);
        this.addTrees(plants, renderer);
        this.palms = createPalmField(M, this.palmSpots(), tier, renderer);
        plants.add(this.palms.group);
        this.decor = scatterDecor(map, quality.scatter);
        this.breakables = new Breakables((x, z) => map.simWorld.groundHeight(x, z), PIECES[tier]);
        this.addScatter(plants);
        this.breakables.seal();

        const props = this.propsGroup;
        props.name = 'props';
        this.group.add(props);
        this.addFences(props);
        this.addRailings(props);
        this.addFountain(props);
        this.addFurniture(props);

        // Hero monuments, easter-egg props, billboards, decals, boost pads & discovery beacons
        this.heroPropsLayer = new HeroPropsLayer(map, tier, renderer);
        this.discoveryRenderer = new DiscoveryRenderer(map, tier);
        props.add(this.heroPropsLayer.heroGroup);
        props.add(this.heroPropsLayer.billboardsGroup);
        props.add(this.heroPropsLayer.boostPadsGroup);
        props.add(this.discoveryRenderer.group);
    }

    get isDisposed(): boolean {
        return this.disposed;
    }

    // ---- The kit ----

    // Buildings, landmarks, containers and the pier: pieces merged per cell
    private buildKitInstances(): KitInstance[] {
        const hf = this.map.hf;
        const at = (piece: string, x: number, z: number, ux: number, uz: number, y = heightAt(hf, x, z)): KitInstance => ({ piece, x, y, z, ux, uz });
        const out: KitInstance[] = [];
        for (const lot of this.map.buildings) out.push(at(lot.piece, lot.x, lot.z, lot.ux, lot.uz));
        for (const s of this.map.structures) out.push(at(s.piece, s.x, s.z, s.ux, s.uz));
        out.push(...this.pierInstances());
        return out;
    }

    // The pier's deck: kit segments from the land end out to the sea, a
    // lamp segment every third, the end piece last
    private pierInstances(): KitInstance[] {
        const out: KitInstance[] = [];
        for (const area of this.map.net.areas) {
            if (area.surface !== 'wood' || area.y === undefined) continue;
            const p = area.polygon;
            // Longest side gives the direction; the short sides' midpoints the ends
            let best = 0, bestLength = 0;
            for (let i = 0; i < p.length; i++) {
                const q = p[(i + 1) % p.length];
                const l = Math.hypot(q[0] - p[i][0], q[1] - p[i][1]);
                if (l > bestLength) { bestLength = l; best = i; }
            }
            if (p.length !== 4) continue;
            const a = p[best], b = p[(best + 1) % 4], c = p[(best + 2) % 4], d = p[(best + 3) % 4];
            let start: Vec2 = [(d[0] + a[0]) / 2, (d[1] + a[1]) / 2], end: Vec2 = [(b[0] + c[0]) / 2, (b[1] + c[1]) / 2];
            const connect = this.map.net.nodeById.get(area.connects[0] ?? '');
            if (connect && Math.hypot(end[0] - connect.x, end[1] - connect.z) < Math.hypot(start[0] - connect.x, start[1] - connect.z)) [start, end] = [end, start];
            const length = Math.hypot(end[0] - start[0], end[1] - start[1]);
            const dx = (end[0] - start[0]) / length, dz = (end[1] - start[1]) / length;
            // Whole segments over the deck's length (the last may reach a metre past it)
            const count = Math.round(length / PIER_SEGMENT);
            for (let k = 0; k < count; k++) {
                const piece = k === count - 1 ? 'pier_end' : k % 3 === 1 ? 'pier_segment_lamp' : 'pier_segment';
                // Local +x along the pier: the local z axis is (-dz, dx)
                out.push({ piece, x: start[0] + dx * PIER_SEGMENT * k, y: area.y, z: start[1] + dz * PIER_SEGMENT * k, ux: -dz, uz: dx });
            }
        }
        return out;
    }

    hasKit(): boolean {
        return this.kit !== null;
    }

    /** The kit has loaded: merge its cells and add the instanced kit props. */
    attachKit(kit: KitCatalog): void {
        if (this.kit || this.disposed) return;
        this.kit = kit;
        this.sharedMaterials.add(kit.material);
        // The far LOD of every chunk right away; nearer cells when needed
        for (const key of this.occupied) {
            if (!key.startsWith('0:')) continue;
            const [, i, j] = key.split(':').map(Number);
            this.ensureCell({ level: 0, i, j });
        }
        this.addKitProps();
        if (this.seaMesh && this.tier !== 'software') this.addPostFoam();
    }

    // Foam round everything that stands in the water: the pier's piles and
    // rocks near the shore
    private addPostFoam(): void {
        const kit = this.kit!, { hf } = this.map;
        const level = hf.spec.waterLevel;
        const seabed = groundUnderDecks(hf);
        const wet = (x: number, z: number) => heightAt(seabed, x, z) < level - 0.15;
        const specs: InstanceSpec[] = [];
        const add = (x: number, z: number, radius: number) => {
            if (wet(x, z)) specs.push({ matrix: new THREE.Matrix4().makeScale(radius, 1, radius).setPosition(x, level + 0.02, z) });
        };
        const posts = new Map<string, WaterPost[]>();
        for (const instance of this.kitInstances) {
            if (!instance.piece.startsWith('pier_')) continue;
            let own = posts.get(instance.piece);
            if (!own) {
                const model = kit.pieces.get(instance.piece)?.lods[0];
                own = model ? postsAt(model.positions, model.index, level - instance.y) : [];
                posts.set(instance.piece, own);
            }
            for (const post of own) {
                add(instance.x + post.x * instance.uz + post.z * instance.ux, instance.z - post.x * instance.ux + post.z * instance.uz, post.radius);
            }
        }
        for (const rock of this.map.plants) {
            if (!(rock.kind in ROCK_PIECES) || heightAt(seabed, rock.x, rock.z) < level - 1.2 * rock.size) continue;
            add(rock.x, rock.z, rock.size * (rock.kind === 'boulder' ? 2.1 : 1.1));
        }
        if (!specs.length) return;
        const foam = new ChunkedInstances(postFoamGeometry(), createPostFoamMaterial(), specs, this.tier === 'desktop' ? 320 : 140, 'sea-post-foam', 0, this.grid);
        // After the sea it lies on
        foam.mesh.renderOrder = 3;
        this.instanced.push(foam);
        this.kitGroup.add(foam.mesh);
    }

    private cellMembers(ref: CellRef): KitInstance[] {
        const size = CELL_SIZES[ref.level];
        const minX = this.originX + ref.i * size, minZ = this.originZ + ref.j * size;
        return this.kitInstances.filter(instance => instance.x >= minX && instance.x < minX + size && instance.z >= minZ && instance.z < minZ + size);
    }

    private ensureCell(ref: CellRef): CellMesh {
        const key = cellKey(ref.level, ref.i, ref.j);
        let cell = this.cells.get(key);
        if (cell) return cell;
        const geometry = this.kit ? mergeKit(this.kit, this.cellMembers(ref), cellLod(ref.level, this.quality.kit.nearLod, this.quality.kit.midLod), ref.level > 0 ? this.quality.kit.shadowLod : undefined) : null;
        let mesh: THREE.Mesh | null = null;
        if (geometry && this.kit) {
            mesh = new THREE.Mesh(geometry, this.kit.material);
            mesh.name = `kit-${key}`;
            mesh.castShadow = false;
            mesh.receiveShadow = true;
            mesh.matrixAutoUpdate = false;
            mesh.visible = false;
            const { shadowRange } = geometry.userData as { shadowRange?: { start: number; count: number } };
            if (shadowRange) {
                let start = 0, count = 0;
                mesh.onBeforeShadow = () => {
                    ({ start, count } = geometry.drawRange);
                    geometry.setDrawRange(shadowRange.start, shadowRange.count);
                };
                mesh.onAfterShadow = () => geometry.setDrawRange(start, count);
            }
            this.kitGroup.add(mesh);
        }
        cell = { ref, mesh, lastUsed: this.frame, coarse: false };
        this.cells.set(key, cell);
        return cell;
    }

    private updateKit(x: number, z: number): void {
        if (!this.kit) return;
        const selected = selectCells(this.occupied, x, z, this.quality.kit, this.previousCells, this.originX, this.originZ, this.extent);
        const keys = new Set(selected.map(ref => cellKey(ref.level, ref.i, ref.j)));
        // Build at most a few missing cells per frame; a chunk with a cell
        // that is not built yet draws its far LOD meanwhile
        let budget = 3;
        const byChunk = new Map<string, CellRef[]>();
        for (const ref of selected) {
            const shift = ref.level;
            const chunk = cellKey(0, ref.i >> shift, ref.j >> shift);
            const list = byChunk.get(chunk);
            if (list) list.push(ref);
            else byChunk.set(chunk, [ref]);
        }
        const draw = new Set<CellMesh>();
        for (const [chunkKey, refs] of byChunk) {
            let ready = true;
            for (const ref of refs) {
                const key = cellKey(ref.level, ref.i, ref.j);
                if (!this.cells.has(key)) {
                    if (budget > 0) { budget--; this.ensureCell(ref); } else ready = false;
                }
            }
            if (ready) {
                for (const ref of refs) draw.add(this.cells.get(cellKey(ref.level, ref.i, ref.j))!);
            } else {
                draw.add(this.cells.get(chunkKey)!);
            }
        }
        // Cells cast shadows only near the camera: the shadow map covers
        // 45 to 60 m round the car, and a 15 m building's shadow at the 17°
        // sun is 50 m long (the far LOD2 chunks never do)
        const reach = this.quality.kit.shadowReach;
        for (const cell of this.cells.values()) {
            const on = draw.has(cell);
            if (cell.mesh) {
                const d = on && cell.ref.level > 0 ? cellDistance(x, z, cell.ref.level, cell.ref.i, cell.ref.j, this.originX, this.originZ) : Infinity;
                cell.mesh.visible = on;
                cell.mesh.castShadow = d < reach;
                const { geometry } = cell.mesh, coarser = geometry.userData.shadowRange as { start: number; count: number } | undefined;
                if (coarser && on) {
                    cell.coarse = drawsCoarse(d, this.quality.kit, cell.coarse);
                    if (cell.coarse) geometry.setDrawRange(coarser.start, coarser.count);
                    else geometry.setDrawRange(0, coarser.start);
                }
            }
            if (on) cell.lastUsed = this.frame;
        }
        // Forget near cells that have been far for a while (memory on phones)
        if (this.frame % 60 === 0) {
            for (const [key, cell] of this.cells) {
                if (cell.ref.level === 0 || this.frame - cell.lastUsed < 600) continue;
                const reach = cell.ref.level === 2 ? this.quality.kit.lod0 : this.quality.kit.lod1;
                if (cellDistance(x, z, cell.ref.level, cell.ref.i, cell.ref.j, this.originX, this.originZ) < 2 * reach + 60) continue;
                if (cell.mesh) {
                    cell.mesh.geometry.dispose();
                    this.kitGroup.remove(cell.mesh);
                }
                this.cells.delete(key);
            }
        }
        this.previousCells = keys;
    }

    // Guard rails and barriers along the rail lines, and the rocks with a
    // collider, instanced from the kit
    private addKitProps(): void {
        const kit = this.kit!;
        const { net, hf } = this.map;
        const specs: Record<'wbeam' | 'concrete', InstanceSpec[]> = { wbeam: [], concrete: [] };
        const terminals: Record<'start' | 'finish', InstanceSpec[]> = { start: [], finish: [] };
        const terminal = (tx: number, tz: number, { ux, uz }: { ux: number; uz: number }) =>
            ({ matrix: new THREE.Matrix4().makeRotationY(Math.atan2(ux, uz)).setPosition(tx, heightAt(hf, tx, tz), tz) });
        const x = new THREE.Vector3(), y = new THREE.Vector3(), zAxis = new THREE.Vector3();
        const place = (kind: 'wbeam' | 'concrete', line: Vec2[], toRoad: (x: number, z: number) => Vec2) => {
            const spec = kind === 'wbeam' ? GUARDRAIL : JERSEY;
            const pieces = railPieces(line, spec.length, toRoad);
            for (const piece of pieces) {
                const ay = heightAt(hf, piece.ax, piece.az), by = heightAt(hf, piece.bx, piece.bz);
                x.set(piece.bx - piece.ax, by - ay, piece.bz - piece.az).normalize();
                zAxis.set(-x.z, 0, x.x).normalize();
                y.crossVectors(zAxis, x);
                const matrix = new THREE.Matrix4().makeBasis(x.clone().multiplyScalar(piece.scale), y, zAxis).setPosition(piece.ax, ay, piece.az);
                specs[kind].push({ matrix });
            }
            if (kind === 'wbeam' && pieces.length) {
                const first = pieces[0], last = pieces[pieces.length - 1];
                const axis = (p: typeof first) => {
                    const l = Math.hypot(p.bx - p.ax, p.bz - p.az);
                    return { ux: -(p.bz - p.az) / l, uz: (p.bx - p.ax) / l };
                };
                // Terminals at the line's two ends, flared away from the road
                const start = axis(first), end = axis(last);
                terminals.start.push(terminal(first.ax, first.az, start));
                terminals.finish.push(terminal(last.bx, last.bz, end));
            }
        };
        for (const edge of net.edges) {
            for (const rail of edge.def.rails ?? []) {
                if (rail.kind !== 'wbeam' && rail.kind !== 'concrete') continue;
                const line = railLine(edge, rail, net) as Vec2[];
                const side = rail.side === 'left' ? 1 : -1;
                place(rail.kind, line, (px, pz) => {
                    // Towards the road: against the rail's side of the edge
                    const s = nearestStation(edge.samples, px, pz);
                    const p = pointAt(edge.samples, s);
                    const [nx, nz] = leftNormal(p.tx, p.tz);
                    return [-nx * side, -nz * side];
                });
            }
        }
        for (const area of net.areas) {
            for (const rail of area.rails ?? []) {
                if (rail.kind !== 'wbeam' && rail.kind !== 'concrete') continue;
                let cx = 0, cz = 0;
                for (const [px, pz] of area.polygon) { cx += px; cz += pz; }
                cx /= area.polygon.length; cz /= area.polygon.length;
                place(rail.kind, areaRailLine(area, rail) as Vec2[], (px, pz) => [cx - px, cz - pz]);
            }
        }
        const { rails, railsNear, rocks: rockSight, rocksNear } = this.quality.sight;
        for (const kind of ['wbeam', 'concrete'] as const) {
            this.addKitPair(`rails-${kind}`, kind === 'wbeam' ? GUARDRAIL.piece : JERSEY.piece, [0, 1], specs[kind], railsNear, rails);
        }
        for (const [kind, piece] of [['start', 'guardrail_end_start'], ['finish', 'guardrail_end_finish']] as const) {
            this.addKitPair(`rails-${kind}`, piece, [0, 1], terminals[kind], railsNear, rails);
        }
        // Rocks: the kit's boulders, turned and sized per plant
        for (const [kind, piece] of Object.entries(ROCK_PIECES) as [keyof typeof ROCK_PIECES, string][]) {
            const rocks = this.map.plants.filter(plant => plant.kind === kind);
            const q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0);
            const rockSpecs = rocks.map(rock => {
                const yaw = (rock.seed % 360) * Math.PI / 180;
                q.setFromAxisAngle(up, yaw);
                s.setScalar(rock.size);
                // Sunk to exact minCornerY over the rock's actual rotated footprint so downhill rims never hover
                const sink = rockSinkDepth(hf, rock.x, rock.z, yaw, kind, rock.size);
                return { matrix: new THREE.Matrix4().compose(p.set(rock.x, heightAt(hf, rock.x, rock.z) - sink, rock.z), q, s) };
            });
            this.addKitPair(`rocks-${kind}`, piece, [1, 2], rockSpecs, rocksNear, rockSight);
        }
    }

    // A kit piece at many places: LOD `lods[0]` up to `near`, `lods[1]` beyond
    private addKitPair(name: string, piece: string, lods: [number, number], specs: InstanceSpec[], near: number, sight: number): void {
        if (!specs.length) return;
        const kit = this.kit!;
        for (const [lod, from, to, suffix] of [[lods[0], 0, near, ''], [lods[1], near, sight, '-far']] as const) {
            if (to <= from) continue;
            const geometry = pieceGeometry(kit, piece, lod);
            if (!geometry) continue;
            const instances = new ChunkedInstances(geometry, kit.material, specs, to, name + suffix, from, this.grid);
            instances.mesh.castShadow = from < SHADOW_REACH * 0.8;
            instances.mesh.receiveShadow = true;
            this.instanced.push(instances);
            this.kitGroup.add(instances.mesh);
        }
    }

    // ---- Plants ----

    private palmSpots(): PalmSpot[] {
        const hf = this.map.hf;
        return this.map.plants.filter(plant => plant.kind === 'palm').map(plant => {
            markColliderAt('palm', plant.x, plant.z);
            return {
                // Fan palms along the streets and the beach, some date palms in the park and gardens
                kind: plant.seed % 4 === 0 ? 'date' : 'fan',
                x: plant.x, y: heightAt(hf, plant.x, plant.z), z: plant.z,
                scale: plant.size * (plant.seed % 4 === 0 ? 1.1 : 1),
                yaw: (plant.seed % 628) / 100
            } as PalmSpot;
        });
    }

    private addTrees(group: THREE.Group, renderer: THREE.WebGLRenderer | null): void {
        const hf = this.map.hf;
        if (this.tier !== 'software') {
            const spots = treeSpots(this.map);
            for (const spot of spots) markColliderAt('tree', spot.x, spot.z);
            this.trees = new TreeField(spots, this.quality.trees, this.tier);
            group.add(this.trees.group);
            if (renderer) this.trees.prepare(renderer).catch(error => console.warn('Tree pictures failed', error));
        } else for (const [kind, seed] of [['oak', 11], ['cypress', 12]] as const) {
            const spots: TreeSpot[] = [];
            for (const plant of this.map.plants) {
                if (plant.kind !== kind) continue;
                markColliderAt('tree', plant.x, plant.z);
                spots.push({ x: plant.x, y: heightAt(hf, plant.x, plant.z), z: plant.z, scale: plant.size * (kind === 'oak' ? 1 : 0.95) });
            }
            if (!spots.length) continue;
            const instances = new ChunkedInstances(treeCardGeometry(kind), this.M.tree, treeCardInstances(kind, spots, seed), this.quality.sight.trees, `trees-${kind}`, 0, this.grid);
            instances.mesh.castShadow = true;
            // Crossed cards would shadow each other in hard halves (vegetation.ts)
            instances.mesh.receiveShadow = false;
            this.instanced.push(instances);
            group.add(instances.mesh);
        }
        for (const rock of this.map.plants) {
            if (rock.kind === 'boulder' || rock.kind === 'rock') markColliderAt('rock', rock.x, rock.z);
        }
    }

    private addScatter(group: THREE.Group): void {
        const sight = this.quality.sight.scatter;
        const byKind = (kind: DecorSpot['kind']) => this.decor.filter(spot => spot.kind === kind);
        if (this.tier === 'software') this.addShrubCards(group);
        else this.addBushes(group);
        // Sunshades on the beach, merged (a few dozen)
        const shades = byKind('sunshade');
        if (shades.length) {
            const palette = [[0xd9483b, 0xf1e8d6], [0x2f6fa5, 0xf1e8d6], [0xe0b02f, 0xd9483b], [0x3d8c7a, 0xf1e8d6]];
            const batch = new Batch('sunshades');
            const variants = palette.map(([a, b]) => sunshadeGeometry(a, b));
            const parts: MergedPart[] = [];
            for (const spot of shades) {
                const matrix = new THREE.Matrix4().makeRotationY(spot.seed * 6.28)
                    .multiply(new THREE.Matrix4().makeRotationZ((spot.seed - 0.5) * 0.25))
                    .setPosition(spot.x, spot.y - 0.2, spot.z);
                const variant = variants[Math.floor(spot.seed * palette.length) % palette.length];
                batch.add(variant, matrix);
                parts.push({ start: nextVertex(parts), count: variant.attributes.position.count, matrix });
            }
            const mesh = batch.mesh(this.M.furniture, { cast: true, receive: true });
            if (mesh) {
                group.add(mesh);
                const host = new MergedParts(mesh.geometry, parts);
                shades.forEach((spot, part) => {
                    this.breakables.add({ kind: 'sunshade', ax: spot.x, az: spot.z, bx: spot.x, bz: spot.z, radius: 0.03, y: spot.y, top: spot.y + 2.2, host, part });
                });
            }
        }
        this.addVolleyballNets(group, byKind('volleyball'));
        // Stacks of pallets in the harbour's yards, turned and sized per spot
        const pallets = byKind('pallets');
        if (pallets.length) {
            const specs = pallets.flatMap(spot => Array.from({ length: PALLETS_PER_STACK }, (_, k) => ({
                matrix: new THREE.Matrix4().makeRotationY(spot.seed * Math.PI * 2)
                    .scale(new THREE.Vector3(1, spot.size, 1)).setPosition(spot.x, spot.y + k * PALLET_HEIGHT * spot.size, spot.z)
            })));
            const host = this.addInstanced(group, palletGeometry(), specs, sight, 'scatter-pallets', true);
            pallets.forEach((spot, n) => {
                // The line through the middle of the stack along its longer side
                const dx = Math.cos(spot.seed * Math.PI * 2) * 0.55, dz = -Math.sin(spot.seed * Math.PI * 2) * 0.55;
                for (let k = 0; k < PALLETS_PER_STACK; k++) {
                    this.breakables.add({
                        kind: 'pallet', ax: spot.x - dx, az: spot.z - dz, bx: spot.x + dx, bz: spot.z + dz, radius: 0.45,
                        y: spot.y + k * PALLET_HEIGHT * spot.size, top: spot.y + PALLETS_PER_STACK * PALLET_HEIGHT * spot.size,
                        host, part: n * PALLETS_PER_STACK + k
                    });
                }
            });
        }
        // A mailbox in front of every house in Seaview Heights
        const mailboxes = mailboxSpots(this.map);
        if (mailboxes.length) {
            const specs = mailboxes.map(spot => ({ matrix: new THREE.Matrix4().makeRotationY(spot.yaw).setPosition(spot.x, spot.y, spot.z) }));
            const host = this.addInstanced(group, mailboxGeometry(), specs, sight, 'scatter-mailboxes', false);
            mailboxes.forEach((spot, part) => {
                this.breakables.add({ kind: 'mailbox', ax: spot.x, az: spot.z, bx: spot.x, bz: spot.z, radius: 0.15, y: spot.y, top: spot.y + 1.35, host, part });
            });
        }
        this.addRanchFences(group);
        // Bushes only rustle
        for (const spot of this.decor) {
            const radius = spot.kind === 'chaparral' ? spot.size * 3.6 : spot.kind === 'shrub' || spot.kind === 'flowers' ? spot.size * 0.62 : 0;
            if (radius) this.breakables.add({ kind: 'bush', ax: spot.x, az: spot.z, bx: spot.x, bz: spot.z, radius: radius * 0.6, y: spot.y, top: spot.y + radius * 0.8 });
        }
    }

    // The planted bushes as domes of leaf clusters (bushes.ts): wild ones in
    // one draw, flowering ones of the gardens in another. Dune grass grows
    // with the ground cover
    private addBushes(group: THREE.Group): void {
        const desktop = this.tier === 'desktop';
        const q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0);
        const add = (name: string, spots: DecorSpot[], cell: number, bloom: [number, number, number], look: (spot: DecorSpot) => { radius: number; high: number; color: [number, number, number] }) => {
            if (!spots.length) return;
            const specs = spots.map(spot => {
                const { radius, high, color } = look(spot);
                q.setFromAxisAngle(up, spot.seed * Math.PI * 2);
                s.set(radius, radius * high, radius * (0.8 + 0.35 * ((spot.seed * 7.7) % 1)));
                return { matrix: new THREE.Matrix4().compose(p.set(spot.x, spot.y - 0.12 * radius, spot.z), q, s), color: new THREE.Color().setRGB(...color, THREE.LinearSRGBColorSpace) };
            });
            const instances = new ChunkedInstances(leafBushGeometry(cell, desktop ? 18 : 9, desktop ? 1 : 1.3, 11), createBushMaterial(bloom), specs, this.quality.sight.scatter, name, 0, this.grid);
            instances.mesh.castShadow = desktop;
            instances.mesh.receiveShadow = true;
            this.instanced.push(instances);
            group.add(instances.mesh);
        };
        const of = (...kinds: DecorSpot['kind'][]) => this.decor.filter(spot => kinds.includes(spot.kind));
        add('scatter-chaparral', of('chaparral', 'shrub'), BUSH_CELL.chaparral, [0.16, 0.14, 0.05], spot => {
            const t = spot.seed;
            // Coyote brush, toyon, sage
            const color: [number, number, number] = t < 0.4 ? [0.062, 0.08, 0.028] : t < 0.75 ? [0.085, 0.112, 0.036] : [0.125, 0.135, 0.082];
            return spot.kind === 'chaparral' ? { radius: spot.size * 3.6, high: 0.95, color } : { radius: spot.size * 0.62, high: 1, color };
        });
        add('scatter-flowers', of('flowers'), BUSH_CELL.blossoms, [0.42, 0.045, 0.16], spot => ({
            radius: spot.size * 0.6, high: 1.05, color: [0.075, 0.105, 0.034]
        }));
    }

    // Software WebGL: crossed cards of the old atlases
    private addShrubCards(group: THREE.Group): void {
        const sight = this.quality.sight.scatter;
        const byKind = (kind: DecorSpot['kind']) => this.decor.filter(spot => spot.kind === kind);
        // Chaparral: the bush cards of the tree atlas, low and wide
        const chaparral = byKind('chaparral').map(spot => ({ x: spot.x, y: spot.y + 0.3, z: spot.z, scale: spot.size }));
        if (chaparral.length) {
            const instances = new ChunkedInstances(treeCardGeometry('bush'), this.M.tree, treeCardInstances('bush', chaparral, 13), sight, 'scatter-chaparral', 0, this.grid);
            instances.mesh.receiveShadow = true;
            this.instanced.push(instances);
            group.add(instances.mesh);
        }
        const shrub = (kind: DecorSpot['kind'], card: 0 | 1, tint: (seed: number) => THREE.Color, heightScale = 0.9) => {
            const spots = byKind(kind);
            if (!spots.length) return;
            const q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0);
            const specs = spots.map(spot => {
                q.setFromAxisAngle(up, spot.seed * Math.PI * 2);
                s.set(spot.size, spot.size * heightScale, spot.size);
                return { matrix: new THREE.Matrix4().compose(p.set(spot.x, spot.y - 0.08, spot.z), q, s), color: tint(spot.seed) };
            });
            const instances = new ChunkedInstances(shrubGeometry(card), this.M.shrub, specs, sight, `scatter-${kind}`, 0, this.grid);
            instances.mesh.receiveShadow = true;
            this.instanced.push(instances);
            group.add(instances.mesh);
        };
        shrub('shrub', 1, seed => new THREE.Color().setRGB(0.8 + seed * 0.2, 0.85 + seed * 0.15, 0.75));
        shrub('flowers', 0, seed => new THREE.Color().setRGB(0.85 + seed * 0.15, 0.85 + seed * 0.1, 0.85));
        // Dune grass: the green card, low, bleached
        shrub('duneGrass', 1, seed => new THREE.Color().setRGB(1.05 + seed * 0.2, 1.0 + seed * 0.15, 0.62), 0.55);
    }

    // Things that can break (breakables.ts), with room for their pieces
    private addInstanced(group: THREE.Group, geometry: THREE.BufferGeometry, specs: InstanceSpec[], sight: number, name: string, cast: boolean): ChunkedInstances {
        const instances = new ChunkedInstances(geometry, this.M.furniture, specs, sight, name, 0, this.grid, PIECES[this.tier]);
        instances.mesh.castShadow = cast && this.tier !== 'software';
        instances.mesh.receiveShadow = true;
        this.instanced.push(instances);
        group.add(instances.mesh);
        return instances;
    }

    // Beach volleyball: two posts, a white band and the net between them
    // (the chain-link shader of the fences in 10 cm squares)
    private addVolleyballNets(group: THREE.Group, spots: DecorSpot[]): void {
        if (!spots.length) return;
        const frame = new PropBatch('volleyball-posts');
        const nets = new Batch('volleyball-nets');
        const frameParts: MergedPart[] = [], netParts: MergedPart[] = [];
        for (const spot of spots) {
            const matrix = new THREE.Matrix4().makeRotationY(spot.seed * Math.PI).setPosition(spot.x, spot.y - 0.1, spot.z);
            const pieces = [...[-4.75, 4.75].map(x => new THREE.CylinderGeometry(0.045, 0.05, 2.6, 8).translate(x, 1.3, 0)), new THREE.BoxGeometry(9.5, 0.06, 0.02).translate(0, 2.43, 0)];
            frameParts.push({ start: nextVertex(frameParts), count: pieces.reduce((sum, piece) => sum + piece.attributes.position.count, 0), matrix });
            pieces.forEach((piece, k) => frame.add(piece.applyMatrix4(matrix), k < 2 ? FINISH.galvanized : FINISH.canvasPole));
            const net = new THREE.PlaneGeometry(9.5, 0.9).translate(0, 1.95, 0);
            const uv = net.attributes.uv;
            // In metres, halved: the fence's 5 cm diamonds become 10 cm
            for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * 4.75, uv.getY(i) * 0.45);
            netParts.push({ start: nextVertex(netParts), count: net.attributes.position.count, matrix });
            nets.add(net.applyMatrix4(matrix));
        }
        const frameMesh = frame.mesh(this.M.furniture, { cast: true, receive: true });
        const netMesh = nets.mesh(fenceMaterial(this.tier), { cast: false, receive: true });
        if (!frameMesh || !netMesh) return;
        group.add(frameMesh, netMesh);
        const host = new MergedParts(frameMesh.geometry, frameParts), netHost = new MergedParts(netMesh.geometry, netParts);
        spots.forEach((spot, part) => {
            const dx = Math.cos(spot.seed * Math.PI) * 4.75, dz = -Math.sin(spot.seed * Math.PI) * 4.75;
            this.breakables.add({
                kind: 'net', ax: spot.x - dx, az: spot.z - dz, bx: spot.x + dx, bz: spot.z + dz, radius: 0.05, y: spot.y, top: spot.y + 2.4,
                host, part, also: { host: netHost, part }
            });
        });
    }

    // Post and rail fences along the ranch's tracks (scatter.ts), posts and
    // rails instanced, culled like the guard rails
    private addRanchFences(group: THREE.Group): void {
        const hf = this.map.hf;
        const posts: InstanceSpec[] = [], rails: InstanceSpec[] = [];
        const runs = ranchFences(this.map);
        const x = new THREE.Vector3(), z = new THREE.Vector3();
        for (const run of runs) {
            run.forEach(([px, pz], k) => {
                const py = heightAt(hf, px, pz);
                posts.push({ matrix: new THREE.Matrix4().makeTranslation(px, py, pz) });
                if (k === 0) return;
                const [qx, qz] = run[k - 1];
                const qy = heightAt(hf, qx, qz);
                // A unit rail from the previous post to this one
                x.set(px - qx, py - qy, pz - qz);
                z.set(-x.z, 0, x.x).normalize();
                const up = new THREE.Vector3().crossVectors(z, x).normalize();
                for (const h of RANCH_RAILS) {
                    rails.push({ matrix: new THREE.Matrix4().makeBasis(x, up, z).setPosition(qx, qy + h, qz) });
                }
            });
        }
        if (!posts.length) return;
        const sight = this.quality.sight.rails;
        const post = new PropBatch('ranch-fence-post');
        post.box(0.12, 1.3, 0.12, 0, 0.6, 0, FINISH.wood);
        const postHost = this.addInstanced(group, post.build()!, posts, sight, 'ranch-fence-posts', true);
        const rail = new PropBatch('ranch-fence-rail');
        rail.box(1, 0.1, 0.05, 0.5, 0, 0, FINISH.wood);
        const railHost = this.addInstanced(group, rail.build()!, rails, sight, 'ranch-fence-rails', true);
        // A rail comes back once both its posts stand
        let postPart = 0, railPart = 0;
        for (const run of runs) {
            let before: BreakableItem | null = null;
            for (const [px, pz] of run) {
                const y = heightAt(hf, px, pz);
                const item = this.breakables.add({ kind: 'post', ax: px, az: pz, bx: px, bz: pz, radius: 0.06, y, top: y + 1.25, host: postHost, part: postPart++ });
                if (before) {
                    for (const h of RANCH_RAILS) {
                        this.breakables.add({
                            kind: 'rail', ax: before.ax, az: before.az, bx: px, bz: pz, radius: 0.03, y: Math.min(before.y, y) + h - 0.1, top: Math.max(before.y, y) + h + 0.05,
                            host: railHost, part: railPart++, needs: [before, item]
                        });
                    }
                }
                before = item;
            }
        }
    }

    // ---- Fences, railings, the fountain ----

    private addFences(group: THREE.Group): void {
        const hf = this.map.hf;
        const build = (lines: readonly (readonly Vec2[])[], name: string) => {
            const frame = new PropBatch(`${name}-frame`);
            const panels = new Batch(`${name}-panels`);
            for (const line of lines) {
                // Posts and the top rail are 7 and 5 cm thin: four sides, no
                // caps (1.6 km of fence round the arena and the Party zone:
                // 555 posts, 822 rail pieces)
                for (const [px, pz] of postsAlong(line, FENCE_POST_SPACING)) {
                    const y = heightAt(hf, px, pz);
                    frame.add(new THREE.CylinderGeometry(0.035, 0.035, FENCE_HEIGHT + 0.1, 4, 1, true).translate(px, y + (FENCE_HEIGHT + 0.1) / 2, pz), FINISH.galvanized);
                }
                const total = polylineLength(line);
                const steps = Math.max(1, Math.ceil(total / 2));
                const positions: number[] = [], uvs: number[] = [], index: number[] = [];
                for (let k = 0; k <= steps; k++) {
                    const [px, pz] = alongPolyline(line, total * k / steps);
                    const y = heightAt(hf, px, pz);
                    positions.push(px, y + 0.03, pz, px, y + FENCE_HEIGHT, pz);
                    uvs.push(total * k / steps, 0, total * k / steps, FENCE_HEIGHT);
                    if (k > 0) {
                        const a = 2 * (k - 1);
                        index.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
                    }
                    // Top rail
                    if (k > 0) {
                        const [qx, qz] = alongPolyline(line, total * (k - 1) / steps);
                        const qy = heightAt(hf, qx, qz);
                        const a = new THREE.Vector3(qx, qy + FENCE_HEIGHT, qz), b = new THREE.Vector3(px, y + FENCE_HEIGHT, pz);
                        const bar = barBetween(a, b, 0.025);
                        frame.add(bar, FINISH.galvanized);
                    }
                }
                const panel = new THREE.BufferGeometry();
                panel.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
                panel.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
                panel.setIndex(index);
                panel.computeVertexNormals();
                panels.add(panel);
            }
            const out = new THREE.Group();
            out.name = name;
            this.addChunked(out, frame.build(), this.M.furniture, `${name}-frame`, true);
            this.addChunked(out, panels.build(), fenceMaterial(this.tier), `${name}-panels`, false);
            return out;
        };
        const arena = this.map.fences.filter(fence => !fence.party).map(fence => fence.line);
        const party = this.map.fences.filter(fence => fence.party).map(fence => fence.line);
        if (arena.length) group.add(build(arena, 'fence-arena'));
        if (party.length) {
            const partyFence = build(party, 'fence-party');
            partyFence.visible = false;
            this.partyOnly.push(partyFence);
            group.add(partyFence);
        }
    }

    // Wooden railings (lookouts, beach lot, pier foot) and chain-link rails
    private addRailings(group: THREE.Group): void {
        const hf = this.map.hf;
        const { net } = this.map;
        const batch = new PropBatch('railings');
        const lines: { kind: RailKind; line: Vec2[] }[] = [];
        for (const edge of net.edges) {
            for (const rail of edge.def.rails ?? []) {
                if (rail.kind === 'wood' || rail.kind === 'fence') lines.push({ kind: rail.kind, line: railLine(edge, rail, net) as Vec2[] });
            }
        }
        for (const area of net.areas) {
            // The pier's deck brings its own railing
            if (area.surface === 'wood') continue;
            for (const rail of area.rails ?? []) {
                if (rail.kind === 'wood' || rail.kind === 'fence') lines.push({ kind: rail.kind, line: areaRailLine(area, rail) as Vec2[] });
            }
        }
        const up = new THREE.Vector3(0, 1, 0);
        // A quay's bollards: cast iron posts every BOLLARD_SPACING m, a chain
        // between them
        for (const area of net.areas) {
            for (const rail of area.rails ?? []) {
                if (rail.kind !== 'bollard') continue;
                const posts = postsAlong(areaRailLine(area, rail) as Vec2[], BOLLARD_SPACING);
                posts.forEach(([px, pz], k) => {
                    const y = heightAt(hf, px, pz);
                    batch.add(new THREE.CylinderGeometry(0.1, 0.16, BOLLARD_TOP, 6, 1, true).translate(px, y + BOLLARD_TOP / 2, pz), FINISH.castIron);
                    batch.add(new THREE.CylinderGeometry(0.02, 0.13, 0.12, 6, 1, true).translate(px, y + BOLLARD_TOP + 0.06, pz), FINISH.castIron);
                    if (k === 0) return;
                    const [qx, qz] = posts[k - 1];
                    const a = new THREE.Vector3(qx, heightAt(hf, qx, qz) + BOLLARD_TOP - 0.18, qz), b = new THREE.Vector3(px, y + BOLLARD_TOP - 0.18, pz);
                    const g = new THREE.CylinderGeometry(0.02, 0.02, a.distanceTo(b), 3, 1, true).rotateZ(Math.PI / 2);
                    const dir = b.clone().sub(a).normalize();
                    g.applyMatrix4(new THREE.Matrix4().makeBasis(dir, up, new THREE.Vector3().crossVectors(dir, up).normalize())
                        .setPosition((a.x + b.x) / 2, (a.y + b.y) / 2 - 0.06, (a.z + b.z) / 2));
                    batch.add(g, FINISH.castIron);
                });
            }
        }
        for (const { line } of lines) {
            const posts = postsAlong(line, RAIL_POST_SPACING);
            posts.forEach(([px, pz], k) => {
                const y = heightAt(hf, px, pz);
                batch.box(0.12, RAIL_HEIGHT + 0.1, 0.12, px, y + (RAIL_HEIGHT + 0.1) / 2 - 0.1, pz, FINISH.wood);
                if (k === 0) return;
                const [qx, qz] = posts[k - 1];
                const qy = heightAt(hf, qx, qz);
                for (const h of [RAIL_HEIGHT - 0.06, RAIL_HEIGHT * 0.5]) {
                    const a = new THREE.Vector3(qx, qy + h, qz), b = new THREE.Vector3(px, y + h, pz);
                    const length = a.distanceTo(b);
                    const g = new THREE.BoxGeometry(length, 0.12, 0.07);
                    const matrix = new THREE.Matrix4().makeBasis(
                        b.clone().sub(a).normalize(), up, new THREE.Vector3().crossVectors(b.clone().sub(a).normalize(), up).normalize()
                    ).setPosition((a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2);
                    g.applyMatrix4(matrix);
                    batch.add(g, FINISH.wood);
                }
            });
        }
        this.addTelescopes(batch);
        this.addChunked(group, batch.build(), this.M.furniture, 'railings', true);
    }

    // Merged props all over the map, drawn as far as the guard rails
    private addChunked(group: THREE.Group, geometry: THREE.BufferGeometry | null, material: THREE.Material, name: string, cast: boolean): void {
        if (!geometry) return;
        const chunked = new ChunkedMesh(geometry, material, name, this.quality.sight.rails, this.grid);
        chunked.mesh.castShadow = cast;
        chunked.mesh.receiveShadow = true;
        this.chunked.push(chunked);
        group.add(chunked.mesh);
    }

    // The lookout's coin telescopes (design 3.3): two at its lot's railing,
    // in the corner towards the bay (the pier), 1 m inside the rail
    // (viewpoint.ts, A66); small props like the sunshades, without a collider
    private addTelescopes(batch: PropBatch): void {
        const { landmarks } = this.map.sources.pois;
        const pier = landmarks.find(landmark => landmark.kind === 'pier');
        const ground = (x: number, z: number) => heightAt(this.map.hf, x, z);
        for (const lookout of landmarks) {
            const area = lookout.kind === 'lookout' && lookout.area ? this.map.net.areas.find(a => a.id === lookout.area) : undefined;
            const rail = area?.rails?.[0];
            if (!area || !rail || !pier) continue;
            let cx = 0, cz = 0;
            for (const [px, pz] of area.polygon) { cx += px; cz += pz; }
            const from: Vec2 = [cx / area.polygon.length, cz / area.polygon.length];
            for (const spot of railSpots(areaRailLine(area, rail) as Vec2[], from, [pier.x, pier.z], 2, 2.2, 1)) {
                const matrix = new THREE.Matrix4().makeRotationY(spot.yaw).setPosition(spot.x, ground(spot.x, spot.z), spot.z);
                addTelescope(batch, matrix);
            }
        }
    }

    private addFountain(group: THREE.Group): void {
        const fountain = this.map.sources.pois.landmarks.find(landmark => landmark.kind === 'fountain');
        if (!fountain) return;
        const y = heightAt(this.map.hf, fountain.x, fountain.z);
        const stone = new Batch('fountain-stone');
        const water = buildFountain(stone, this.M, fountain.x, y, fountain.z, this.tier);
        const stoneMesh = stone.mesh(this.M.stucco, { cast: true, receive: true });
        if (stoneMesh) group.add(stoneMesh);
        for (const mesh of water) group.add(mesh);
        markColliderAt('fountain', fountain.x, fountain.z);
    }

    // Street lights, signals, hydrants, trash cans and benches at their
    // colliders (shared/map/furniture.ts): per kind the full model up close
    // (fewer segments on phones) and a few boxes beyond, each instanced;
    // only the poles cast shadows, up close (software WebGL: boxes only,
    // no shadows)
    private addFurniture(group: THREE.Group): void {
        const specs = new Map<FurnitureKind, InstanceSpec[]>();
        for (const piece of this.map.furniture) {
            markColliderAt('furniture', piece.x, piece.z);
            const matrix = new THREE.Matrix4().makeRotationY(Math.atan2(piece.ux, piece.uz))
                .setPosition(piece.x, heightAt(this.map.hf, piece.x, piece.z), piece.z);
            const list = specs.get(piece.kind);
            if (list) list.push({ matrix });
            else specs.set(piece.kind, [{ matrix }]);
        }
        const { furniture, furnitureNear } = this.quality.sight;
        for (const [kind, list] of specs) {
            const near = new ChunkedInstances(furnitureGeometry(kind, this.tier === 'desktop' ? 'high' : 'low'), this.M.furniture, list, furnitureNear, `furniture-${kind}`, 0, this.grid);
            near.mesh.castShadow = this.tier !== 'software' && (kind === 'lamp' || kind === 'signal');
            const far = new ChunkedInstances(furnitureGeometry(kind, 'far'), this.M.furniture, list, furniture, `furniture-${kind}-far`, furnitureNear, this.grid);
            for (const instances of [near, far]) {
                instances.mesh.receiveShadow = true;
                this.instanced.push(instances);
                group.add(instances.mesh);
            }
        }
    }

    // ---- Per frame ----

    /** Re-centres the terrain, picks the kit cells and packs the instances for this camera. */
    update(camera: THREE.Camera): void {
        if (this.disposed) return;
        this.frame++;
        const { x, z } = camera.position;
        this.terrain.update(x, z);
        const key = this.view.update(camera);
        this.terrain.look(camera);
        this.roads.update(this.view, this.quality.roads);
        for (const chunked of this.chunked) chunked.update(this.view);
        for (const instances of this.instanced) instances.update(this.view, key, x, z);
        this.updateKit(x, z);
        this.trees?.update(camera);
        this.cover?.update(camera);
    }

    /** Animates hero monuments, boost pads, discovery beacons, and FX bursts around `focusPos`. */
    updateDynamic(dt: number, elapsedSec: number, focusPos: { x: number; y: number; z: number }): void {
        if (this.disposed) return;
        this.heroPropsLayer.update(dt, elapsedSec, focusPos);
        this.discoveryRenderer.update(dt, elapsedSec, focusPos);
        this.cover?.pressAt(focusPos.x, focusPos.y, focusPos.z);
    }

    /** Updates discovered POI state & optional pinned guidance beacon. */
    setDiscoveredIds(foundIds: ReadonlySet<string>, pinnedId: string | null): void {
        if (this.disposed) return;
        this.discoveryRenderer.setDiscoveredIds(foundIds, pinnedId);
    }

    /** Fires monument reaction animation, celebratory particle burst, and audio chime for a discovery. */
    triggerDiscoveryFx(discoveryId: string): void {
        if (this.disposed) return;
        const info = this.discoveryRenderer.triggerDiscoveryFx(discoveryId);
        if (info?.heroPropId) this.heroPropsLayer.triggerReaction(info.heroPropId);
        this.heroPropsLayer.triggerReaction(discoveryId);
    }

    /** Disposes every GPU buffer, texture, render target, and event listener owned by this map world. */
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;

        // 1. Terrain mesh rings, material, and baked splat DataTextures
        this.terrain.dispose();
        this.terrainMaterial.dispose();
        for (const tex of Object.values(this.terrainTextures)) {
            if (tex instanceof THREE.Texture) tex.dispose();
        }

        // 2. Sea plane, material, and R16UI height texture
        if (this.seaMesh) {
            this.seaMesh.geometry.dispose();
            const seaMats = Array.isArray(this.seaMesh.material) ? this.seaMesh.material : [this.seaMesh.material];
            for (const m of seaMats) m.dispose();
            const hTex = this.seaMesh.userData.heightTexture as THREE.Texture | undefined;
            hTex?.dispose();
        }

        // The ground cover and its heights
        this.cover?.dispose();
        this.heights?.dispose();

        // 3. Roads: per-map road meshes and road layer materials
        const disposedGeoms = new Set<THREE.BufferGeometry>();
        const disposedMats = new Set<THREE.Material>();
        const disposeOwned = (root: THREE.Object3D, disposeMaterials: boolean) => {
            root.traverse(obj => {
                const mesh = obj as THREE.Mesh;
                if (!mesh.isMesh) return;
                if (mesh.userData?.sharedAsset) return;
                if (mesh.geometry && !disposedGeoms.has(mesh.geometry)) {
                    mesh.geometry.dispose();
                    disposedGeoms.add(mesh.geometry);
                }
                if (disposeMaterials && mesh.material) {
                    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
                    for (const m of mats) {
                        if (!this.sharedMaterials.has(m) && !disposedMats.has(m)) {
                            m.dispose();
                            disposedMats.add(m);
                        }
                    }
                }
            });
        };
        disposeOwned(this.roads.group, true);

        // 4. Merged kit cells & rail terminals (KitCatalog.material stays shared)
        for (const cell of this.cells.values()) {
            if (cell.mesh && !disposedGeoms.has(cell.mesh.geometry)) {
                cell.mesh.geometry.dispose();
                disposedGeoms.add(cell.mesh.geometry);
            }
        }
        this.cells.clear();
        this.previousCells.clear();

        // 5. Instanced foliage, rails, rocks, furniture
        for (const inst of this.instanced) {
            disposedGeoms.add(inst.mesh.geometry);
            inst.dispose();
        }
        this.instanced.length = 0;

        // 6. Palms (geometries, depth materials, impostor render target, WebGL context listeners)
        this.palms.dispose();
        this.trees?.dispose();

        // 7. Hero monuments, billboards, ground decals, boost pads, and discovery beacons
        this.heroPropsLayer.dispose();
        this.discoveryRenderer.dispose();

        // 8. Remaining owned meshes & materials (sunshades, volleyball nets, fences, railings, fountain, rail terminals)
        disposeOwned(this.kitGroup, false);
        disposeOwned(this.plantsGroup, true);
        disposeOwned(this.propsGroup, true);

        this.partyOnly.length = 0;
        this.group.clear();
        this.group.removeFromParent();
    }

    /** The Party draws the fence round its zone. */
    setRoom(kind: RoomKind | null): void {
        for (const object of this.partyOnly) object.visible = kind === 'party';
    }

    /** Changes the detail level (distances and sights; the terrain keeps its rings). */
    setQuality(quality: WorldQuality): void {
        this.quality = quality;
        this.trees?.setQuality(quality.trees);
        for (const chunked of this.chunked) chunked.sight = quality.sight.rails;
        this.instanced.forEach(instances => {
            const name = instances.mesh.name;
            if (name.startsWith('sea')) return;
            if (name.startsWith('furniture')) {
                const far = name.endsWith('-far');
                instances.sight = far ? quality.sight.furniture : quality.sight.furnitureNear;
                instances.from = far ? quality.sight.furnitureNear : 0;
                return;
            }
            if (name.startsWith('rocks') || name.startsWith('rails')) {
                const [sight, near] = name.startsWith('rocks') ? [quality.sight.rocks, quality.sight.rocksNear] : [quality.sight.rails, quality.sight.railsNear];
                const far = name.endsWith('-far');
                instances.sight = far ? sight : near;
                instances.from = far ? near : 0;
                return;
            }
            instances.sight = name.startsWith('trees') ? quality.sight.trees : name.startsWith('scatter') ? quality.sight.scatter : quality.sight.rails;
        });
    }

    stats(): { kitCells: number; kitBuilt: number; instances: Record<string, number>; terrainTriangles: number } {
        let visible = 0;
        for (const cell of this.cells.values()) if (cell.mesh?.visible) visible++;
        return {
            kitCells: visible,
            kitBuilt: this.cells.size,
            instances: Object.fromEntries(this.instanced.map(i => [i.mesh.name, i.mesh.count])),
            terrainTriangles: this.terrain.triangles()
        };
    }
}

// A pallet of 1.2 x 1.0 m: deck boards on three runners
function palletGeometry(): THREE.BufferGeometry {
    const batch = new PropBatch('pallets');
    const pale = { color: rgb(0xa98a62), rough: 0.8 };
    batch.box(1.2, 0.025, 1.0, 0, 0.13, 0, pale);
    for (const zz of [-0.45, 0, 0.45]) batch.box(1.2, 0.1, 0.1, 0, 0.065, zz, pale);
    return batch.build()!;
}

// Where the next part of a merged mesh begins
function nextVertex(parts: readonly MergedPart[]): number {
    const last = parts[parts.length - 1];
    return last ? last.start + last.count : 0;
}

// A mailbox on its post, the door towards the street (+z), the flag up
function mailboxGeometry(): THREE.BufferGeometry {
    const batch = new PropBatch('mailbox');
    batch.box(0.09, 1.05, 0.09, 0, 0.525, 0, FINISH.wood);
    batch.add(new THREE.CylinderGeometry(0.12, 0.12, 0.46, 10, 1, false, 0, Math.PI).rotateX(Math.PI / 2).rotateZ(-Math.PI / 2).translate(0, 1.18, 0), MAILBOX);
    batch.box(0.24, 0.14, 0.46, 0, 1.11, 0, MAILBOX);
    batch.box(0.02, 0.2, 0.04, 0.13, 1.28, -0.12, { color: rgb(0xb33a2e), rough: 0.5 });
    return batch.build()!;
}

// A coin telescope on its post, looking along +z (painted green, the
// lenses dark, the eyepieces at the back)
function addTelescope(batch: PropBatch, matrix: THREE.Matrix4): void {
    const part = (geometry: THREE.BufferGeometry, finish: Finish) => batch.add(geometry.applyMatrix4(matrix), finish);
    part(new THREE.CylinderGeometry(0.2, 0.24, 0.08, 10).translate(0, 0.04, 0), FINISH.concrete);
    part(new THREE.CylinderGeometry(0.055, 0.07, 1.05, 8).translate(0, 0.6, 0), TELESCOPE);
    part(new THREE.BoxGeometry(0.34, 0.12, 0.14).translate(0, 1.15, 0), TELESCOPE);
    // The housing, tilted a little down towards the view
    const housing = new THREE.Matrix4().makeRotationX(0.08).setPosition(0, 1.33, 0);
    part(new THREE.CylinderGeometry(0.15, 0.17, 0.46, 12).rotateX(Math.PI / 2).applyMatrix4(housing), TELESCOPE);
    part(new THREE.BoxGeometry(0.1, 0.1, 0.12).translate(0, 0.17, -0.05).applyMatrix4(housing), TELESCOPE);
    for (const x of [-0.07, 0.07]) {
        part(new THREE.CylinderGeometry(0.06, 0.06, 0.06, 10).rotateX(Math.PI / 2).translate(x, 0, 0.25).applyMatrix4(housing), LENS);
        part(new THREE.CylinderGeometry(0.035, 0.035, 0.08, 8).rotateX(Math.PI / 2).translate(x, 0.02, -0.27).applyMatrix4(housing), LENS);
    }
}

// A thin bar from a to b (four sides, open ends)
function barBetween(a: THREE.Vector3, b: THREE.Vector3, radius: number): THREE.BufferGeometry {
    const direction = b.clone().sub(a);
    const length = direction.length();
    const bar = new THREE.CylinderGeometry(radius, radius, length, 4, 1, true);
    bar.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), direction.normalize()));
    return bar.translate((a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2);
}

// Station on the edge nearest to (x, z) (the samples are 1 m apart)
function nearestStation(samples: readonly { x: number; z: number; s: number }[], x: number, z: number): number {
    let best = 0, bestDistance = Infinity;
    for (const sample of samples) {
        const d = (sample.x - x) ** 2 + (sample.z - z) ** 2;
        if (d < bestDistance) { bestDistance = d; best = sample.s; }
    }
    return best;
}

export { WORLD_QUALITY };
