import * as THREE from 'three';

// Instanced props of the whole map with culling per 250 m chunk
// (docs/phase-3-design.md 9, "Global instanziert"): one InstancedMesh per
// kind for the whole map; its instances are kept sorted by chunk, and only
// those of the visible chunks within the kind's sight distance are packed
// into the instance buffer, again whenever the visible set or the camera's
// cell changes. The chunks are the same 8 × 8 grid as the kit's LOD2 cells.

export const CHUNK_SIZE = 250;
export const CHUNK_ORIGIN = -1000;
export const CHUNKS = 8;

export interface ChunkGrid {
    originX: number;
    originZ: number;
    chunkSize: number;
}

export const DEFAULT_CHUNK_GRID: ChunkGrid = {
    originX: CHUNK_ORIGIN,
    originZ: CHUNK_ORIGIN,
    chunkSize: CHUNK_SIZE
};

export function chunkGridFor(spec: { originX: number; originZ: number; cols: number; cellSize: number }): ChunkGrid {
    const extent = Math.max(1, (spec.cols - 1) * spec.cellSize);
    return { originX: spec.originX, originZ: spec.originZ, chunkSize: extent / CHUNKS };
}

export function chunkOf(x: number, z: number, grid: ChunkGrid = DEFAULT_CHUNK_GRID): number {
    const i = Math.min(CHUNKS - 1, Math.max(0, Math.floor((x - grid.originX) / grid.chunkSize)));
    const j = Math.min(CHUNKS - 1, Math.max(0, Math.floor((z - grid.originZ) / grid.chunkSize)));
    return j * CHUNKS + i;
}

// What stands farther than this from the camera casts no shadow: the far map
// of desktops (render/shadows.ts) covers the ground ahead up to about 250 m,
// but beyond this nobody misses the shadow of a tree
export const SHADOW_REACH = 145;

/**
 * Draws only the first `casters()` instances of `mesh` into the shadow map:
 * whoever fills the instance buffer puts those near the camera first.
 */
export function limitShadowCasters(mesh: THREE.Mesh, casters: () => number): void {
    const drawn = mesh instanceof THREE.InstancedMesh
        ? { get: () => mesh.count, set: (n: number) => { mesh.count = n; } }
        : { get: () => (mesh.geometry as THREE.InstancedBufferGeometry).instanceCount, set: (n: number) => { (mesh.geometry as THREE.InstancedBufferGeometry).instanceCount = n; } };
    let all = 0;
    mesh.onBeforeShadow = () => {
        all = drawn.get();
        drawn.set(Math.min(all, casters()));
    };
    mesh.onAfterShadow = () => drawn.set(all);
}

export interface InstanceSpec {
    matrix: THREE.Matrix4;
    color?: THREE.Color;
}

/** Visibility of the 64 chunks for a camera (frustum and distance). */
export class ChunkView {
    readonly boxes: THREE.Box3[] = [];
    readonly distance = new Float32Array(CHUNKS * CHUNKS);
    readonly inFrustum = new Uint8Array(CHUNKS * CHUNKS);
    private readonly frustum = new THREE.Frustum();
    private readonly matrix = new THREE.Matrix4();
    private readonly grown = new THREE.Box3();

    constructor(minY: number, maxY: number, grid: ChunkGrid = DEFAULT_CHUNK_GRID) {
        for (let j = 0; j < CHUNKS; j++) {
            for (let i = 0; i < CHUNKS; i++) {
                const x = grid.originX + i * grid.chunkSize, z = grid.originZ + j * grid.chunkSize;
                this.boxes.push(new THREE.Box3(new THREE.Vector3(x, minY, z), new THREE.Vector3(x + grid.chunkSize, maxY, z + grid.chunkSize)));
            }
        }
    }

    /** Updates frustum flags and distances; returns a key that changes with the result. */
    update(camera: THREE.Camera): string {
        camera.updateMatrixWorld();
        this.matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
        this.frustum.setFromProjectionMatrix(this.matrix);
        const p = camera.position;
        let key = '';
        for (let c = 0; c < this.boxes.length; c++) {
            const box = this.boxes[c];
            // A margin, so a fast turn of the camera does not show gaps
            // before the next packing
            this.grown.copy(box).expandByScalar(40);
            this.inFrustum[c] = this.frustum.intersectsBox(this.grown) ? 1 : 0;
            const dx = Math.max(box.min.x - p.x, 0, p.x - box.max.x);
            const dz = Math.max(box.min.z - p.z, 0, p.z - box.max.z);
            this.distance[c] = Math.sqrt(dx * dx + dz * dz);
            key += this.inFrustum[c] ? '1' : '0';
        }
        return key;
    }
}

/**
 * Draws things that can break or bend (breakables.ts): each part stands in
 * its place until it is taken away; loose copies of parts lie or fly
 * wherever they are put. All in the draw call the standing ones need anyway.
 */
export interface PartHost {
    /** The standing part's place. */
    matrixOf(part: number, out: THREE.Matrix4): THREE.Matrix4;
    setAway(part: number, away: boolean): void;
    /** The loose copies, listed anew whenever one has moved: begin, add each, end. */
    beginLoose(): void;
    addLoose(part: number, matrix: THREE.Matrix4): void;
    endLoose(): void;
}

export class ChunkedInstances implements PartHost {
    readonly mesh: THREE.InstancedMesh;
    private readonly matrices: Float32Array;
    private readonly colors: Float32Array | null;
    private readonly positions: Float32Array;
    // Instances of chunk c: [start[c], start[c + 1])
    private readonly start = new Int32Array(CHUNKS * CHUNKS + 1);
    private lastKey = '';
    // The loose ones and then the packed instances within SHADOW_REACH come first
    private casters = 0;
    // Place of a spec in the sorted arrays, and which of those are away
    private readonly placeOf: Int32Array;
    private readonly away: Uint8Array;
    private readonly loose: Float32Array;
    // The spec each loose one is a copy of (its colour)
    private readonly looseOf: Int32Array;
    private looseCount = 0;
    private listed = 0;
    // Other loose ones than in the buffer: pack again
    private stale = false;
    // The whole buffer waits for its upload
    private unsent = true;
    private readonly looseRange = { start: 0, count: 0 };
    sight: number;
    // Instances nearer than this are left out (a near and a far model of
    // one kind: two ChunkedInstances with adjoining ranges)
    from: number;

    constructor(
        geometry: THREE.BufferGeometry,
        material: THREE.Material,
        specs: readonly InstanceSpec[],
        sight: number,
        name: string,
        from = 0,
        grid: ChunkGrid = DEFAULT_CHUNK_GRID,
        // Loose copies drawn at most (PartHost)
        spare = 0
    ) {
        const order = specs.map((spec, i) => ({ spec, i, chunk: chunkOf(spec.matrix.elements[12], spec.matrix.elements[14], grid) }))
            .sort((a, b) => a.chunk - b.chunk || a.i - b.i);
        this.matrices = new Float32Array(specs.length * 16);
        this.colors = specs.some(spec => spec.color) ? new Float32Array(specs.length * 3) : null;
        this.positions = new Float32Array(specs.length * 2);
        this.placeOf = new Int32Array(specs.length);
        this.away = new Uint8Array(specs.length);
        this.loose = new Float32Array(spare * 16);
        this.looseOf = new Int32Array(spare);
        order.forEach(({ spec, chunk, i }, k) => {
            this.placeOf[i] = k;
            spec.matrix.toArray(this.matrices, k * 16);
            if (this.colors) (spec.color ?? new THREE.Color(1, 1, 1)).toArray(this.colors, k * 3);
            this.positions[k * 2] = spec.matrix.elements[12];
            this.positions[k * 2 + 1] = spec.matrix.elements[14];
            this.start[chunk + 1]++;
        });
        for (let c = 0; c < CHUNKS * CHUNKS; c++) this.start[c + 1] += this.start[c];
        const capacity = Math.max(1, specs.length + spare);
        this.mesh = new THREE.InstancedMesh(geometry, material, capacity);
        this.mesh.name = name;
        this.mesh.count = 0;
        this.mesh.frustumCulled = false;
        this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        if (this.colors) {
            this.mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3);
            this.mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
        }
        limitShadowCasters(this.mesh, () => this.casters);
        this.mesh.onBeforeRender = () => { this.unsent = false; };
        this.sight = sight;
        this.from = from;
    }

    get total(): number {
        return this.matrices.length / 16;
    }

    matrixOf(part: number, out: THREE.Matrix4): THREE.Matrix4 {
        return out.fromArray(this.matrices, this.placeOf[part] * 16);
    }

    setAway(part: number, away: boolean): void {
        this.away[this.placeOf[part]] = away ? 1 : 0;
        this.stale = true;
    }

    beginLoose(): void {
        this.listed = 0;
    }

    addLoose(part: number, matrix: THREE.Matrix4): void {
        if (this.listed >= this.looseOf.length) return;
        if (this.listed >= this.looseCount || this.looseOf[this.listed] !== part) this.stale = true;
        this.looseOf[this.listed] = part;
        matrix.toArray(this.loose, this.listed++ * 16);
    }

    endLoose(): void {
        if (this.listed !== this.looseCount) this.stale = true;
        this.looseCount = this.listed;
        if (this.stale || !this.looseCount) return;
        // The same ones moved: they lie at the front of the buffer
        const { instanceMatrix } = this.mesh;
        const target = instanceMatrix.array as Float32Array;
        for (let i = 0; i < this.looseCount * 16; i++) target[i] = this.loose[i];
        if (!this.unsent) {
            this.looseRange.start = 0;
            this.looseRange.count = this.looseCount * 16;
            instanceMatrix.updateRanges.length = 0;
            instanceMatrix.updateRanges.push(this.looseRange);
        }
        instanceMatrix.needsUpdate = true;
    }

    /** Packs the instances of the visible chunks from `from` to `sight` m around (x, z). */
    update(view: ChunkView, viewKey: string, x: number, z: number): void {
        // Repack when the visible chunks change or the camera enters another 8 m cell
        const key = `${viewKey}:${Math.floor(x / 8)}:${Math.floor(z / 8)}:${this.sight}:${this.from}`;
        if (key === this.lastKey && !this.stale) return;
        this.lastKey = key;
        this.stale = false;
        const target = this.mesh.instanceMatrix.array as Float32Array;
        const colors = this.mesh.instanceColor?.array as Float32Array | undefined;
        const sight2 = this.sight * this.sight, from2 = this.from * this.from;
        const reach2 = SHADOW_REACH * SHADOW_REACH;
        // The loose ones wherever they are
        target.set(this.loose);
        for (let i = 0; colors && this.colors && i < this.looseCount; i++) {
            const k = this.placeOf[this.looseOf[i]] * 3;
            colors.set(this.colors.subarray(k, k + 3), i * 3);
        }
        let count = this.looseCount;
        // First the shadow casters, then the rest
        for (const casting of [true, false]) {
            for (let c = 0; c < CHUNKS * CHUNKS; c++) {
                if (!view.inFrustum[c] || view.distance[c] > (casting ? Math.min(this.sight, SHADOW_REACH) : this.sight)) continue;
                for (let k = this.start[c]; k < this.start[c + 1]; k++) {
                    if (this.away[k]) continue;
                    const dx = this.positions[k * 2] - x, dz = this.positions[k * 2 + 1] - z;
                    const d2 = dx * dx + dz * dz;
                    if (d2 > sight2 || d2 < from2 || (d2 < reach2) !== casting) continue;
                    target.set(this.matrices.subarray(k * 16, k * 16 + 16), count * 16);
                    if (colors && this.colors) colors.set(this.colors.subarray(k * 3, k * 3 + 3), count * 3);
                    count++;
                }
            }
            if (casting) this.casters = count;
        }
        this.mesh.count = count;
        this.mesh.visible = count > 0;
        this.unsent = true;
        this.mesh.instanceMatrix.clearUpdateRanges();
        this.mesh.instanceMatrix.needsUpdate = true;
        if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
    }

    /** Disposes owned geometry and instanced GPU buffers (shared materials stay managed by caller). */
    dispose(): void {
        this.mesh.geometry.dispose();
        this.mesh.dispose();
    }
}
