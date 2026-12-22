import * as THREE from 'three';
import type { PartHost } from './chunkedInstances.js';

// Things that can break and are drawn merged into one mesh (the sunshades
// and volleyball nets of the beach, breakables.ts): a part is a range of the
// mesh's vertices. A part taken away folds up into a point, a loose one has
// its vertices moved. There are few of them, so the mesh is sent anew.

export interface MergedPart {
    // Its vertices in the merged geometry
    start: number;
    count: number;
    // Where it stands: the matrix its own geometry was merged with
    matrix: THREE.Matrix4;
}

const _delta = new THREE.Matrix4();
const _v = new THREE.Vector3();

export class MergedParts implements PartHost {
    private readonly basePositions: Float32Array;
    private readonly baseNormals: Float32Array;
    private readonly inverse: THREE.Matrix4[];
    private readonly away: Uint8Array;
    // Listed as loose now, and the last time
    private readonly loose: Uint8Array;
    private readonly wasLoose: Uint8Array;
    private dirty = false;

    constructor(private readonly geometry: THREE.BufferGeometry, private readonly parts: readonly MergedPart[]) {
        this.basePositions = (geometry.attributes.position.array as Float32Array).slice();
        this.baseNormals = (geometry.attributes.normal.array as Float32Array).slice();
        this.inverse = parts.map(part => part.matrix.clone().invert());
        this.away = new Uint8Array(parts.length);
        this.loose = new Uint8Array(parts.length);
        this.wasLoose = new Uint8Array(parts.length);
    }

    matrixOf(part: number, out: THREE.Matrix4): THREE.Matrix4 {
        return out.copy(this.parts[part].matrix);
    }

    setAway(part: number, away: boolean): void {
        if (this.away[part] === (away ? 1 : 0)) return;
        this.away[part] = away ? 1 : 0;
        this.write(part, away ? null : _delta.identity());
        this.send();
    }

    beginLoose(): void {
        this.wasLoose.set(this.loose);
        this.loose.fill(0);
        this.dirty = false;
    }

    addLoose(part: number, matrix: THREE.Matrix4): void {
        this.loose[part] = 1;
        this.write(part, _delta.multiplyMatrices(matrix, this.inverse[part]));
        this.dirty = true;
    }

    endLoose(): void {
        for (let part = 0; part < this.loose.length; part++) {
            if (!this.wasLoose[part] || this.loose[part]) continue;
            this.write(part, this.away[part] ? null : _delta.identity());
            this.dirty = true;
        }
        if (this.dirty) this.send();
    }

    // Moves the part's vertices from where it stands (null: folds them up)
    private write(part: number, delta: THREE.Matrix4 | null): void {
        const { start, count } = this.parts[part];
        const positions = this.geometry.attributes.position.array as Float32Array;
        const normals = this.geometry.attributes.normal.array as Float32Array;
        for (let i = start * 3; i < (start + count) * 3; i += 3) {
            if (!delta) {
                for (let k = 0; k < 3; k++) positions[i + k] = this.basePositions[start * 3 + k];
                continue;
            }
            _v.fromArray(this.basePositions, i).applyMatrix4(delta).toArray(positions, i);
            _v.fromArray(this.baseNormals, i).transformDirection(delta).toArray(normals, i);
        }
    }

    private send(): void {
        this.geometry.attributes.position.needsUpdate = true;
        this.geometry.attributes.normal.needsUpdate = true;
    }
}
