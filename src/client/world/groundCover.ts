import * as THREE from 'three';
import { heightAt, type Heightfield } from '../../shared/map/heightfield.js';
import type { RenderTier } from '../effects/renderQuality.js';
import { WORLD_UNIFORMS } from '../render/look.js';
import { rng } from './batch.js';
import { BUSH_VERTEX, COVER_FRAGMENT_DECL, COVER_VERTEX_DECL, coverCutOut, GRASS_VERTEX, STONE_VERTEX } from './coverGlsl.js';
import type { GroundUniforms } from './groundGlsl.js';
import type { GroundLayers } from './groundLayers.js';
import { MASK_NEAR, MASK_RANGE } from './groundMask.js';
import { heightUniforms } from './heightMap.js';
import { patchWorldMaterial } from './materials.js';
import { worldTexture } from './textures.js';

// Grass, flowers, bushes and stones around the camera. The ground is cut
// into square cells per kind; every frame the CPU lists the cells in sight
// (one vec2 each, no allocation), and one instanced draw per kind fills all
// of them: the vertex shader (coverGlsl.ts) finds each plant's place, kind
// and colour from the ground's layers. So the density costs no memory, no
// building time and no uploads, and nothing pops up: the plants of a cell
// grow in one after the other.

export interface CoverLayerSpec {
    // Cell size and sight (m), plants per cell
    cell: number;
    sight: number;
    perCell: number;
    // Size of the plants (grass)
    scale?: number;
    // Only in the open country, not between houses and on lawns
    open?: boolean;
}

export interface CoverQuality {
    grass: CoverLayerSpec | null;
    // Larger, sparser tufts further out
    meadow: CoverLayerSpec | null;
    bushes: CoverLayerSpec | null;
    // Bushes have their full model up to here (m)
    bushNear: number;
    stones: CoverLayerSpec | null;
}

/** Cells of `size` whose square reaches into the circle (x, z, sight), nearest rows first; writes x, z of their corners. */
export function coverCells(x: number, z: number, size: number, sight: number, accept: (cx: number, cz: number) => boolean, out: Float32Array): number {
    const i0 = Math.floor((x - sight) / size), i1 = Math.floor((x + sight) / size);
    const j0 = Math.floor((z - sight) / size), j1 = Math.floor((z + sight) / size);
    let count = 0;
    for (let j = j0; j <= j1; j++) {
        const cz = j * size, dz = Math.max(cz - z, 0, z - cz - size);
        for (let i = i0; i <= i1; i++) {
            const cx = i * size, dx = Math.max(cx - x, 0, x - cx - size);
            if (dx * dx + dz * dz > sight * sight || !accept(cx, cz)) continue;
            if (count * 2 >= out.length) return count;
            out[count * 2] = cx;
            out[count * 2 + 1] = cz;
            count++;
        }
    }
    return count;
}

/** Most cells coverCells can list for a sight: the size of its buffer. */
export function maxCoverCells(size: number, sight: number): number {
    const n = Math.floor(2 * sight / size) + 2;
    return n * n;
}

// Where nothing can grow (roads, buildings, water), in blocks of this many
// grid points: cells there are not drawn at all
const BLOCK = 4;

// What a block may carry (bits)
export const GROWS = { any: 1, open: 2, bushes: 4 } as const;

export class GrowthMap {
    readonly cols: number;
    private readonly grows: Uint8Array;
    private readonly size: number;

    constructor(layers: GroundLayers, private readonly hf: Heightfield, wet: boolean) {
        const { width, height, data } = layers;
        this.cols = Math.ceil(width / BLOCK);
        this.size = BLOCK * hf.spec.cellSize;
        const rows = Math.ceil(height / BLOCK);
        this.grows = new Uint8Array(this.cols * rows);
        const layer = width * height * 4;
        const edge = 255 * MASK_NEAR / MASK_RANGE;
        const { heightOffset, heightScale } = hf.spec;
        for (let j = 0; j < height; j++) {
            for (let i = 0; i < width; i++) {
                const k = j * width + i;
                if (data[layer * 2 + k * 4] < edge || data[layer * 2 + k * 4 + 2] < 40) continue;
                // The middle of a paved bank (layer 3 A)
                if (data[layer * 3 + k * 4 + 3] === 255) continue;
                if (wet && heightOffset + hf.q[k] * heightScale < 0.4) continue;
                // Layer 3 (groundLayers.ts): G town, B wild land. Between
                // two grid points both are blended, so any trace counts
                const town = data[layer * 3 + k * 4 + 1], wild = data[layer * 3 + k * 4 + 2];
                this.grows[Math.floor(j / BLOCK) * this.cols + Math.floor(i / BLOCK)] |=
                    GROWS.any | (town < 128 ? GROWS.open : 0) | (wild > 0 ? GROWS.bushes : 0);
            }
        }
    }

    /** Whether `what` (GROWS) can grow in the square from (x, z) with this side; beyond the map: nothing. */
    any(x: number, z: number, side: number, what: number = GROWS.any): boolean {
        const { originX, originZ } = this.hf.spec;
        const rows = this.grows.length / this.cols;
        const i0 = Math.max(0, Math.floor((x - originX) / this.size)), i1 = Math.min(this.cols - 1, Math.floor((x + side - originX) / this.size));
        const j0 = Math.max(0, Math.floor((z - originZ) / this.size)), j1 = Math.min(rows - 1, Math.floor((z + side - originZ) / this.size));
        for (let j = j0; j <= j1; j++) {
            for (let i = i0; i <= i1; i++) if (this.grows[j * this.cols + i] & what) return true;
        }
        return false;
    }
}

// ---- Models ----

// Crossed cards, 1 m wide and high, standing on y = 0, their tops leaning
// a little outwards
export function tuftGeometry(cards: number): THREE.BufferGeometry {
    const position: number[] = [], uv: number[] = [], normal: number[] = [], index: number[] = [];
    for (let k = 0; k < cards; k++) {
        const a = Math.PI * k / cards, dx = Math.cos(a) / 2, dz = Math.sin(a) / 2, b = k * 4;
        const lean = (k % 2 ? -1 : 1) * 0.12;
        position.push(-dx, 0, -dz, dx, 0, dz, dx - dz * lean * 2, 1, dz + dx * lean * 2, -dx - dz * lean * 2, 1, -dz + dx * lean * 2);
        uv.push(0, 0, 1, 0, 1, 1, 0, 1);
        for (let i = 0; i < 4; i++) normal.push(0, 1, 0);
        index.push(b, b + 1, b + 2, b, b + 2, b + 3);
    }
    return geometryOf(position, normal, uv, null, index);
}

// A dome of leaf clusters, 1 m in radius and about 1 m high; the colour is
// its inner shade
export function bushGeometry(cards: number, size: number, seed: number): THREE.BufferGeometry {
    const random = rng(seed);
    const position: number[] = [], uv: number[] = [], normal: number[] = [], color: number[] = [], index: number[] = [];
    const n = new THREE.Vector3(), u = new THREE.Vector3(), v = new THREE.Vector3(), c = new THREE.Vector3(), up = new THREE.Vector3();
    for (let k = 0; k < cards; k++) {
        // Evenly over the upper half, some lower ones round the foot
        const h = 1 - (k + 0.5) / cards * 1.05, a = k * 2.399963 + random() * 0.5;
        const r = Math.sqrt(Math.max(0, 1 - h * h));
        n.set(Math.cos(a) * r, h, Math.sin(a) * r).normalize();
        c.set(n.x * 0.62, 0.42 + n.y * 0.42, n.z * 0.62);
        // Cards stand across the dome, half facing out, half upright
        up.set(random() - 0.5, 1.2, random() - 0.5).normalize();
        u.crossVectors(up, n).normalize().applyAxisAngle(n, (random() - 0.5) * 1.6);
        v.crossVectors(n, u).normalize().addScaledVector(n, 0.55 * (random() - 0.3)).normalize();
        const s = size * (0.8 + 0.4 * random()) / 2;
        const b = k * 4;
        for (const [x, y] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
            const px = c.x + (u.x * x + v.x * y) * s, py = Math.max(-0.05, c.y + (u.y * x + v.y * y) * s), pz = c.z + (u.z * x + v.z * y) * s;
            position.push(px, py, pz);
            uv.push((x + 1) / 2, (y + 1) / 2);
            const l = Math.hypot(px, py * 1.1 + 0.25, pz) || 1;
            normal.push(px / l, (py * 1.1 + 0.25) / l, pz / l);
            const shade = 0.42 + 0.62 * Math.min(1, Math.max(0, py * 0.75 + 0.35 * Math.hypot(px, pz)));
            color.push(shade, shade, shade);
        }
        index.push(b, b + 1, b + 2, b, b + 2, b + 3);
    }
    return geometryOf(position, normal, uv, color, index);
}

export function stoneGeometry(seed: number): THREE.BufferGeometry {
    const random = rng(seed);
    const g = new THREE.IcosahedronGeometry(1, 0);
    const p = g.attributes.position;
    const push = new Map<string, number>();
    for (let i = 0; i < p.count; i++) {
        const key = `${p.getX(i).toFixed(2)},${p.getY(i).toFixed(2)},${p.getZ(i).toFixed(2)}`;
        if (!push.has(key)) push.set(key, 0.72 + 0.5 * random());
        const s = push.get(key)!;
        p.setXYZ(i, p.getX(i) * s, p.getY(i) * s, p.getZ(i) * s);
    }
    // Unshared corners: flat faces
    g.computeVertexNormals();
    return g;
}

function geometryOf(position: number[], normal: number[], uv: number[], color: number[] | null, index: number[]): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(position, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(normal, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    if (color) g.setAttribute('color', new THREE.Float32BufferAttribute(color, 3));
    g.setIndex(index);
    return g;
}

// ---- Layers ----

class CoverLayer {
    readonly mesh: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.Material>;
    private readonly cells: THREE.InstancedBufferAttribute;
    private readonly accept: (cx: number, cz: number) => boolean;
    readonly triangles: number;
    drawn = 0;

    constructor(
        name: string, model: THREE.BufferGeometry, material: THREE.Material, private readonly spec: CoverLayerSpec,
        private readonly field: GroundCover, range: THREE.Vector4, depth: THREE.Material | null, what: number
    ) {
        const g = new THREE.InstancedBufferGeometry();
        for (const [key, attribute] of Object.entries(model.attributes)) g.setAttribute(key, attribute);
        g.index = model.index;
        this.triangles = (model.index ? model.index.count : model.attributes.position.count) / 3;
        this.cells = new THREE.InstancedBufferAttribute(new Float32Array(maxCoverCells(spec.cell, spec.sight) * 2), 2, false, spec.perCell);
        this.cells.setUsage(THREE.DynamicDrawUsage);
        g.setAttribute('cell', this.cells);
        g.instanceCount = 0;
        range.set(spec.cell, spec.perCell, range.z || spec.sight, range.w);
        this.mesh = new THREE.Mesh(g, material);
        this.mesh.name = `cover-${name}`;
        this.mesh.frustumCulled = false;
        this.mesh.matrixAutoUpdate = false;
        this.mesh.receiveShadow = true;
        this.mesh.castShadow = depth !== null;
        if (depth) this.mesh.customDepthMaterial = depth;
        this.accept = (cx, cz) => this.field.sees(cx, cz, spec.cell, what);
    }

    update(x: number, z: number): void {
        const count = coverCells(x, z, this.spec.cell, this.spec.sight, this.accept, this.cells.array as Float32Array);
        this.cells.needsUpdate = count > 0;
        this.mesh.visible = count > 0;
        this.mesh.geometry.instanceCount = count * this.spec.perCell;
        this.drawn = count * this.spec.perCell;
    }

    dispose(): void {
        this.mesh.geometry.dispose();
        this.mesh.material.dispose();
        this.mesh.customDepthMaterial?.dispose();
    }
}

export class GroundCover {
    readonly group = new THREE.Group();
    private readonly layers: CoverLayer[] = [];
    private readonly growth: GrowthMap;
    private readonly eye = { value: new THREE.Vector3() };
    private readonly press = { value: new THREE.Vector4() };
    private readonly frustum = new THREE.Frustum();
    private readonly matrix = new THREE.Matrix4();
    private readonly sphere = new THREE.Sphere();

    constructor(
        private readonly hf: Heightfield, layers: GroundLayers, heights: THREE.DataTexture, ground: GroundUniforms,
        quality: CoverQuality, tier: RenderTier, private readonly multisample = true
    ) {
        this.group.name = 'ground-cover';
        this.growth = new GrowthMap(layers, hf, ground.uHasSea.value > 0.5);
        const shared = {
            ...ground, ...heightUniforms(heights, hf), uEye: this.eye, uPress: this.press,
            tCover: { value: worldTexture('generated/ground_cover') }
        };
        const grassAtlas = { value: worldTexture('generated/grass_atlas', { repeat: false, cutOut: { columns: 4, rows: 2, channel: 1, threshold: 0.5 } }) };
        const leafAtlas = { value: worldTexture('generated/leaf_atlas', { repeat: false, cutOut: { columns: 4, rows: 4, channel: 1, threshold: 0.5 } }) };
        const desktop = tier === 'desktop';
        const add = (name: string, model: THREE.BufferGeometry, spec: CoverLayerSpec, vertex: string, options: { atlas?: THREE.IUniform; mean?: number; start?: number; fade?: number; decl?: string; shadow?: boolean; light?: number }) => {
            const range = new THREE.Vector4(0, 0, options.fade ?? 0, options.start ?? 0);
            const uniforms = { ...shared, uCover: { value: range }, ...(options.atlas ? { tAtlas: options.atlas } : {}) };
            const material = this.material(uniforms, vertex, options, `#define COVER_SCALE ${(spec.scale ?? 1).toFixed(2)}\n`);
            const depth = options.shadow && options.atlas ? this.depthMaterial(uniforms, vertex) : null;
            const what = vertex === BUSH_VERTEX ? GROWS.bushes : spec.open ? GROWS.open : GROWS.any;
            const layer = new CoverLayer(name, model, material, spec, this, range, depth, what);
            this.layers.push(layer);
            this.group.add(layer.mesh);
        };
        if (quality.grass) add('grass', tuftGeometry(desktop ? 3 : 2), quality.grass, GRASS_VERTEX, { atlas: grassAtlas, mean: 0.66, light: 0.16 });
        if (quality.meadow) add('meadow', tuftGeometry(2), quality.meadow, GRASS_VERTEX, { atlas: grassAtlas, mean: 0.66, light: 0.16 });
        if (quality.bushes) {
            const near = { ...quality.bushes, sight: quality.bushNear + 8 };
            // Both models grow from the same cells, so from the same places
            add('bush-near', bushGeometry(desktop ? 20 : 12, desktop ? 0.95 : 1.15, 5), near, BUSH_VERTEX, { atlas: leafAtlas, mean: 0.62, start: -quality.bushNear, fade: quality.bushes.sight, decl: 'uniform sampler2D tCover;\n', shadow: desktop, light: 0.12 });
            add('bush-far', bushGeometry(desktop ? 7 : 5, 1.6, 5), quality.bushes, BUSH_VERTEX, { atlas: leafAtlas, mean: 0.62, start: quality.bushNear, decl: 'uniform sampler2D tCover;\n', light: 0.12 });
        }
        if (quality.stones) add('stones', stoneGeometry(8), quality.stones, STONE_VERTEX, {});
    }

    private material(uniforms: Record<string, THREE.IUniform>, vertex: string, options: { atlas?: THREE.IUniform; mean?: number; decl?: string; light?: number }, define: string): THREE.Material {
        const material = new THREE.MeshStandardMaterial({
            roughness: 1, metalness: 0, envMapIntensity: 0.6,
            // Only bushes carry a colour (their inner shade), read by hand
            side: options.atlas ? THREE.DoubleSide : THREE.FrontSide
        });
        material.alphaToCoverage = Boolean(options.atlas) && this.multisample;
        const patched = patchWorldMaterial(material, {
            uniforms,
            vertexDecl: (options.decl ? 'attribute vec3 color;\n' : '') + define + COVER_VERTEX_DECL + (options.decl ?? ''),
            vertex,
            decl: COVER_FRAGMENT_DECL,
            color: options.atlas ? coverCutOut(options.mean ?? 0.6, material.alphaToCoverage) : 'diffuseColor.rgb = vCoverTone.rgb;',
            // One normal for both faces: the plants are lit like the ground
            // they stand on
            normal: options.atlas ? 'normal = normalize( vNormal );' : undefined,
            translucency: options.light
        });
        patched.defines = { ...patched.defines, BULLI_GRAZING_SHADOW_FADE: '' };
        return patched;
    }

    private depthMaterial(uniforms: Record<string, THREE.IUniform>, vertex: string): THREE.Material {
        const material = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, side: THREE.DoubleSide });
        material.onBeforeCompile = shader => {
            Object.assign(shader.uniforms, WORLD_UNIFORMS, uniforms);
            shader.vertexShader = shader.vertexShader
                .replace('#include <common>', `#include <common>\nattribute vec3 color;\nuniform float uTime;\n#define COVER_SCALE 1.0\n${COVER_VERTEX_DECL}\nuniform sampler2D tCover;`)
                .replace('#include <begin_vertex>', `#include <begin_vertex>\nvec3 vNormal, transformedNormal;\n${vertex}`);
            shader.fragmentShader = shader.fragmentShader
                .replace('#include <common>', `#include <common>\n${COVER_FRAGMENT_DECL}`)
                .replace('#include <alphatest_fragment>', 'if ( texture2D( tAtlas, vCoverUv.xy ).g < 0.45 ) discard;');
        };
        material.customProgramCacheKey = () => 'bulli-cover-depth';
        return material;
    }

    /** Whether the cell from (cx, cz) is in the frustum and may carry `what` (GROWS). */
    sees(cx: number, cz: number, size: number, what: number): boolean {
        if (!this.growth.any(cx, cz, size, what)) return false;
        const { center } = this.sphere;
        center.set(cx + size / 2, 0, cz + size / 2);
        center.y = heightAt(this.hf, center.x, center.z);
        this.sphere.radius = size * 0.85 + 2;
        return this.frustum.intersectsSphere(this.sphere);
    }

    /** Lists the cells in sight of the camera. */
    update(camera: THREE.Camera): void {
        const { x, y, z } = camera.position;
        this.eye.value.set(x, y, z);
        this.matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
        this.frustum.setFromProjectionMatrix(this.matrix);
        for (const layer of this.layers) layer.update(x, z);
    }

    /** The car that presses the grass down (its foot). */
    pressAt(x: number, y: number, z: number): void {
        this.press.value.set(x, z, y, 1);
    }

    stats(): Record<string, number> {
        return Object.fromEntries(this.layers.map(layer => [layer.mesh.name, layer.drawn]));
    }

    dispose(): void {
        for (const layer of this.layers) layer.dispose();
        this.layers.length = 0;
        this.group.clear();
        this.group.removeFromParent();
    }
}
