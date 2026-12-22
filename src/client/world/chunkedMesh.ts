import * as THREE from 'three';
import { chunkOf, CHUNKS, DEFAULT_CHUNK_GRID, SHADOW_REACH, type ChunkGrid, type ChunkView } from './chunkedInstances.js';

// Merged geometry of the whole map (road surfaces, railings) with culling
// per 250 m chunk, the counterpart of ChunkedInstances: one mesh and one
// draw call for the whole map, whose index lists only the triangles of the
// chunks in view and within its sight. The triangles are kept sorted by
// chunk; the index is filled anew when the set of chunks changes.

const COUNT = CHUNKS * CHUNKS;

export class ChunkedMesh {
    readonly mesh: THREE.Mesh<THREE.BufferGeometry, THREE.Material>;
    // Triangles (three indices each) per chunk
    private readonly parts: (Uint16Array | Uint32Array | null)[] = [];
    // Chunks drawn now: 1, near enough to cast a shadow: 2
    private readonly drawn = new Uint8Array(COUNT);
    private casters = 0;

    /** Takes over `geometry` (its index gets rewritten). `sight`: chunks farther than this (m) are left out. */
    constructor(geometry: THREE.BufferGeometry, material: THREE.Material, name: string, public sight = Infinity, grid: ChunkGrid = DEFAULT_CHUNK_GRID) {
        const p = geometry.attributes.position;
        const source = geometry.index?.array ?? Uint32Array.from({ length: p.count }, (_, i) => i);
        const triangles = source.length / 3;
        // Each triangle belongs to the chunk of its centroid
        const chunk = new Uint8Array(triangles), sizes = new Uint32Array(COUNT);
        for (let t = 0; t < triangles; t++) {
            const a = source[t * 3], b = source[t * 3 + 1], c = source[t * 3 + 2];
            chunk[t] = chunkOf((p.getX(a) + p.getX(b) + p.getX(c)) / 3, (p.getZ(a) + p.getZ(b) + p.getZ(c)) / 3, grid);
            sizes[chunk[t]] += 3;
        }
        const Index = p.count > 65535 ? Uint32Array : Uint16Array;
        for (let c = 0; c < COUNT; c++) this.parts.push(sizes[c] ? new Index(sizes[c]) : null);
        sizes.fill(0);
        for (let t = 0; t < triangles; t++) {
            const part = this.parts[chunk[t]]!;
            for (let k = 0; k < 3; k++) part[sizes[chunk[t]]++] = source[t * 3 + k];
        }
        geometry.setIndex(new THREE.BufferAttribute(new Index(source.length), 1).setUsage(THREE.DynamicDrawUsage));
        geometry.setDrawRange(0, 0);
        this.mesh = new THREE.Mesh(geometry, material);
        this.mesh.name = name;
        this.mesh.matrixAutoUpdate = false;
        this.mesh.frustumCulled = false;
        this.mesh.visible = false;
        // Into the shadow map only what is near (listed first)
        let all = 0;
        this.mesh.onBeforeShadow = () => {
            all = geometry.drawRange.count;
            geometry.drawRange.count = this.casters;
        };
        this.mesh.onAfterShadow = () => { geometry.drawRange.count = all; };
    }

    /** Lists the triangles of the chunks this view shows, if they are others than before. */
    update(view: ChunkView): void {
        let changed = false;
        for (let c = 0; c < COUNT; c++) {
            const d = view.distance[c];
            const now = !this.parts[c] || !view.inFrustum[c] || d > this.sight ? 0 : d < SHADOW_REACH ? 2 : 1;
            if (now === this.drawn[c]) continue;
            this.drawn[c] = now;
            changed = true;
        }
        if (!changed) return;
        const { geometry } = this.mesh, index = geometry.index!;
        let count = 0;
        for (let near = 2; near > 0; near--) {
            for (let c = 0; c < COUNT; c++) {
                if (this.drawn[c] !== near) continue;
                (index.array as Uint32Array).set(this.parts[c]!, count);
                count += this.parts[c]!.length;
            }
            if (near === 2) this.casters = count;
        }
        geometry.setDrawRange(0, count);
        index.clearUpdateRanges();
        index.addUpdateRange(0, count);
        index.needsUpdate = true;
        this.mesh.visible = count > 0;
    }
}
