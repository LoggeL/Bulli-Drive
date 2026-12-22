import * as THREE from 'three';
import type { GridSpec } from '../../shared/map/heightfield.js';
import type { MapAtmosphereSpec } from '../../shared/map/registry.js';
import type { RoadNetwork } from '../../shared/map/roadNetwork.js';
import type { RenderTier } from '../effects/renderQuality.js';
import { biomeTexture } from './biomeTextures.js';
import { FETCH_FRAGMENT, GROUND_DECL, type GroundUniforms } from './groundGlsl.js';
import { patchWorldMaterial } from './materials.js';
import { buildRoadGeometry, ROAD_LAYERS, splitByChunk, type HeightFn, type MeshArrays, type RoadLayer } from './roadGeometry.js';
import {
    ASPHALT_COLOR, CONCRETE_COLOR, ICE_ROAD_COLOR, PAVER_COLOR, ROAD_MARKINGS_DECL, ROAD_SURFACE_DECL, ROAD_VERTEX_DECL,
    SNOW_ROAD_COLOR, TRACK_COLOR, WALK_COLOR, worldUvVertex
} from './roadGlsl.js';
import { worldTexture } from './textures.js';

// The road meshes of a curated map (docs/phase-3-design.md 5.4, 5.5 and 9):
// one mesh per surface and 500 m block (ribbons, junctions and lots, the
// sidewalks with their curbs, the plaza's pavers), so the blocks out of view
// are culled: the whole map is some 45 k triangles, which a CPU rasterizer
// (the software tier) would otherwise transform every frame. Blocks of
// four chunks, since each surface of a block costs a draw call. The surfaces
// and markings come from the road shaders (roadGlsl.ts; roadGeometry.ts lists
// the attributes): centre lines, lane lines, edge lines, parking, stop lines and
// crosswalks at the junctions, stalls on the lots, worn where the wheels
// run.

export { ROAD_DISTANCE_LIFT, ROAD_LIFT_FROM } from './roadGlsl.js';

interface LayerLook {
    // The tiling set and the metres per repeat (asphalt samples its own maps)
    map?: () => THREE.Texture;
    // Desktop only (phones skip the download)
    normalMap?: () => THREE.Texture;
    arm?: () => THREE.Texture;
    period: number;
    // sRGB mean albedo: the colour on the software tier
    albedo: number;
    color: string;
    rough?: string;
    // Linear albedo of a track's surface (default: the biome's earth)
    track?: (ground: GroundUniforms) => THREE.Vector3;
    envMapIntensity: number;
    // Polygon offset units (drawn over the terrain, curbs over the roads)
    offset: number;
    paint: boolean;
    softEdge?: boolean;
}

const MATTE = 'roughnessFactor = roadRough;';
const sidewalk = () => worldTexture('pbr/sidewalk_albedo', { fallback: 0xb9b2a8 });
const sidewalkNormal = () => worldTexture('pbr/sidewalk_normal');
const pebbles = () => biomeTexture('quarry_gravel_albedo');
const pebblesNormal = () => biomeTexture('quarry_gravel_normal');
const biomeLook = (set: string) => ({
    map: () => biomeTexture(`${set}_albedo`), normalMap: () => biomeTexture(`${set}_normal`), arm: () => biomeTexture(`${set}_arm`)
});

const LOOKS: Record<RoadLayer, LayerLook> = {
    asphalt: { period: 1.9, albedo: 0x5a5854, color: ASPHALT_COLOR, rough: MATTE, envMapIntensity: 0.6, offset: -2, paint: true },
    concrete: { map: sidewalk, normalMap: sidewalkNormal, period: 3, albedo: 0xa4a19b, color: CONCRETE_COLOR, rough: MATTE, envMapIntensity: 0.7, offset: -2, paint: true },
    dirt: {
        map: pebbles, normalMap: pebblesNormal, period: 2.6, albedo: 0x8a7458, color: TRACK_COLOR(true), rough: MATTE,
        track: ground => ground.uSoil.value.clone().multiplyScalar(1.18), envMapIntensity: 0.5, offset: -2, paint: false, softEdge: true
    },
    gravel: {
        map: pebbles, normalMap: pebblesNormal, period: 2.1, albedo: 0xa39d92, color: TRACK_COLOR(false), rough: MATTE,
        track: ground => ground.uGravel.value.clone(), envMapIntensity: 0.5, offset: -2, paint: false, softEdge: true
    },
    sand: {
        map: pebbles, period: 3, albedo: 0xc9b596, color: TRACK_COLOR(false), rough: MATTE,
        track: () => new THREE.Vector3(0.45, 0.375, 0.275), envMapIntensity: 0.5, offset: -2, paint: false, softEdge: true
    },
    snow: {
        ...biomeLook('alpine_snow'), period: 4, albedo: 0xdce6f0, color: SNOW_ROAD_COLOR, envMapIntensity: 0.65, offset: -2, paint: false, softEdge: true,
        rough: 'roughnessFactor = clamp( roughnessFactor * 0.95, 0.55, 0.95 );'
    },
    ice: {
        ...biomeLook('alpine_ice'), period: 4, albedo: 0xa2cde4, color: ICE_ROAD_COLOR, envMapIntensity: 1.05, offset: -2, paint: false,
        rough: 'roughnessFactor = clamp( roughnessFactor * 0.42, 0.14, 0.42 );'
    },
    walk: { map: sidewalk, normalMap: sidewalkNormal, period: 2, albedo: 0xa39e94, color: WALK_COLOR, rough: MATTE, envMapIntensity: 0.7, offset: -1, paint: false },
    pavers: { map: sidewalk, normalMap: sidewalkNormal, period: 2, albedo: 0xb9b2a8, color: PAVER_COLOR, rough: 'roughnessFactor = 0.82;', envMapIntensity: 0.6, offset: -1, paint: false }
};

function layerLookForBiome(layer: RoadLayer, biome: MapAtmosphereSpec['biome']): LayerLook {
    const base = LOOKS[layer];
    if (biome === 'quarry') {
        // Haul roads: ground stone, no grass between the ruts
        if (layer === 'gravel') return { ...base, period: 3, albedo: 0x9c8971 };
        if (layer === 'dirt') return { ...base, period: 3.2, albedo: 0x867058, color: TRACK_COLOR(false) };
    }
    if (biome === 'forge' && layer === 'pavers') {
        return {
            ...base,
            ...biomeLook('forge_cobble'),
            period: 3,
            albedo: 0x565254,
            color: '{ diffuseColor.rgb *= mix( 0.92, 1.08, texture2D( uNoise, vWPos.xz / 14.0 ).r ); }',
            rough: undefined,
            envMapIntensity: 0.75
        };
    }
    return base;
}

export function createRoadMaterial(layer: RoadLayer, tier: RenderTier, ground: GroundUniforms, biome: MapAtmosphereSpec['biome'] = 'coastal'): THREE.Material {
    const look = layerLookForBiome(layer, biome);
    const common = {
        polygonOffset: true,
        polygonOffsetFactor: look.offset,
        polygonOffsetUnits: look.offset
    };
    const scale = { uRoadTexScale: { value: 1 / look.period } };
    if (tier === 'software') {
        // Software WebGL keeps the markings (cheap arithmetic), not the
        // texture fetches of the surface; all its layers share one shader
        // program (the markings behind a uniform), since a CPU rasterizer
        // takes a good part of a second to compile each
        return patchWorldMaterial(new THREE.MeshLambertMaterial({ color: new THREE.Color(look.albedo), ...common }), {
            uniforms: { ...scale, uRoadPaint: { value: look.paint ? 1 : 0 } },
            vertexDecl: ROAD_VERTEX_DECL,
            vertex: worldUvVertex(),
            decl: ROAD_MARKINGS_DECL + '\nuniform float uRoadPaint;',
            color: '{ if ( uRoadPaint > 0.5 ) { roadMarkings(); diffuseColor.rgb = mix( diffuseColor.rgb, mix( vec3( 0.74, 0.73, 0.7 ), vec3( 0.78, 0.52, 0.1 ), paintYellow ), paintMask * 0.9 ); } }'
        });
    }
    const desktop = tier === 'desktop';
    const arm = look.arm?.();
    const material = new THREE.MeshStandardMaterial({
        ...(look.map ? { map: look.map() } : {}),
        ...(desktop && look.normalMap ? { normalMap: look.normalMap(), normalScale: new THREE.Vector2(0.8, 0.8) } : {}),
        ...(arm ? { aoMap: arm, roughnessMap: arm, aoMapIntensity: 0.7 } : {}),
        roughness: 1,
        metalness: 0,
        envMapIntensity: look.envMapIntensity,
        ...(look.softEdge ? { transparent: true, depthWrite: false } : {}),
        ...common
    });
    return patchWorldMaterial(material, {
        macro: 0.1,
        macroScale: 45,
        uniforms: {
            ...ground,
            ...scale,
            tGrain: { value: worldTexture('generated/asphalt_grain') },
            tWear: { value: worldTexture('generated/road_wear') },
            tLoose: { value: pebbles() },
            uTrack: { value: look.track?.(ground) ?? ground.uSoil.value }
        },
        vertexDecl: ROAD_VERTEX_DECL,
        vertex: worldUvVertex(),
        decl: (desktop ? '' : '#define ROAD_LEAN\n') + FETCH_FRAGMENT + GROUND_DECL + ROAD_MARKINGS_DECL + ROAD_SURFACE_DECL,
        color: look.color,
        rough: look.rough,
        normal: 'normal = normalize( normal + ( viewMatrix * vec4( roadTilt.x, 0.0, roadTilt.y, 0.0 ) ).xyz );'
    });
}

function toGeometry(arrays: MeshArrays): THREE.BufferGeometry {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(arrays.positions, 3));
    geometry.setAttribute('normal', new THREE.Float32BufferAttribute(arrays.normals, 3));
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute(arrays.uvs, 2));
    geometry.setAttribute('roadA', new THREE.Float32BufferAttribute(arrays.roadA, 4));
    geometry.setAttribute('roadB', new THREE.Float32BufferAttribute(arrays.roadB, 4));
    geometry.setIndex(arrays.vertexCount > 65535 ? new THREE.Uint32BufferAttribute(arrays.index, 1) : new THREE.Uint16BufferAttribute(arrays.index, 1));
    geometry.computeBoundingSphere();
    geometry.computeBoundingBox();
    return geometry;
}

// The 4 × 4 blocks over the map's data square (default: -1000 to 1000 m, 500 m blocks)
const BLOCK_SIZE = 500;
export function roadBlock(x: number, z: number, originX = -1000, originZ = -1000, blockSize = BLOCK_SIZE): number {
    const i = Math.min(3, Math.max(0, Math.floor((x - originX) / blockSize)));
    const j = Math.min(3, Math.max(0, Math.floor((z - originZ) / blockSize)));
    return j * 4 + i;
}

/** How far the blocks of a layer are drawn (m); layers without an entry always. */
export type RoadSight = Partial<Record<RoadLayer, number>>;

/** Shows the blocks within their layer's sight of (x, z): beyond it the earth under them, painted by the terrain, stands for them. */
export function showRoads(group: THREE.Group, x: number, z: number, sight: RoadSight): void {
    for (const child of group.children) {
        const far = sight[child.userData.layer as RoadLayer];
        if (far === undefined) {
            child.visible = true;
            continue;
        }
        const { min, max } = (child as THREE.Mesh).geometry.boundingBox!;
        const dx = Math.max(min.x - x, 0, x - max.x), dz = Math.max(min.z - z, 0, z - max.z);
        child.visible = dx * dx + dz * dz <= far * far;
    }
}

/** The roads, lots and sidewalks of the map: one mesh per layer and block. */
export function createRoads(
    net: RoadNetwork,
    height: HeightFn,
    tier: RenderTier,
    uniforms: GroundUniforms,
    biome: MapAtmosphereSpec['biome'] = 'coastal',
    grid?: GridSpec
): THREE.Group {
    const group = new THREE.Group();
    group.name = 'roads';
    const originX = grid?.originX ?? -1000;
    const originZ = grid?.originZ ?? -1000;
    const extent = grid ? (grid.cols - 1) * grid.cellSize : 2000;
    const blockSize = Math.max(250, extent / 4);
    const blockOf = (x: number, z: number) => roadBlock(x, z, originX, originZ, blockSize);
    const layers = buildRoadGeometry(net, height);
    for (const layer of ROAD_LAYERS) {
        if (!layers[layer].index.length) continue;
        const material = createRoadMaterial(layer, tier, uniforms, biome);
        for (const [block, arrays] of splitByChunk(layers[layer], blockOf)) {
            const mesh = new THREE.Mesh(toGeometry(arrays), material);
            mesh.name = `road-${layer}-${block}`;
            mesh.userData.layer = layer;
            mesh.receiveShadow = true;
            // Only the curbs would cast, and only a sliver: not worth the pass
            mesh.castShadow = false;
            mesh.matrixAutoUpdate = false;
            group.add(mesh);
        }
    }
    return group;
}
