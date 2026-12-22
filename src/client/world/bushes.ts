import * as THREE from 'three';
import { coverCutOut } from './coverGlsl.js';
import { bushGeometry } from './groundCover.js';
import { patchWorldMaterial } from './materials.js';
import { worldTexture } from './textures.js';

// The planted bushes of the scatter (scatter.ts): hedges and flowering
// shrubs of the gardens, chaparral between the trees. The same domes of leaf
// clusters as the bushes of groundCover.ts, instanced with a colour each.

// Cells of leaf_atlas
export const BUSH_CELL = { chaparral: 10, garden: 13, blossoms: 14 } as const;

/** A dome of leaf clusters out of one cell of the atlas, 1 m in radius. */
export function leafBushGeometry(cell: number, cards: number, size: number, seed: number): THREE.BufferGeometry {
    const g = bushGeometry(cards, size, seed);
    const uv = g.attributes.uv;
    for (let i = 0; i < uv.count; i++) {
        uv.setXY(i, (cell % 4 + 0.01 + uv.getX(i) * 0.98) / 4, (Math.floor(cell / 4) + 0.01 + uv.getY(i) * 0.98) / 4);
    }
    return g;
}

/** Material of the instanced bushes; `bloom`: linear colour of the blossoms (or of the old leaves). */
export function createBushMaterial(bloom: readonly [number, number, number], multisample = true): THREE.Material {
    const material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, metalness: 0, envMapIntensity: 0.6, side: THREE.DoubleSide });
    material.alphaToCoverage = multisample;
    return patchWorldMaterial(material, {
        uniforms: {
            tAtlas: { value: worldTexture('generated/leaf_atlas', { repeat: false, cutOut: { columns: 4, rows: 4, channel: 1, threshold: 0.5 } }) },
            uBloom: { value: new THREE.Vector3(...bloom) }
        },
        vertexDecl: 'varying vec3 vCoverUv;',
        vertex: 'vCoverUv = vec3( uv, 0.0 );',
        decl: 'varying vec3 vCoverUv;\nuniform sampler2D tAtlas;\nuniform vec3 uBloom;\nfloat coverAlpha = 1.0;',
        color: `{ vec3 vCoverTone = diffuseColor.rgb * 1.5; vec3 vCoverLeaf = uBloom * ( 0.5 + 0.7 * smoothstep( 0.02, 0.1, diffuseColor.g ) ); ${coverCutOut(0.62, multisample)} }`,
        normal: 'normal = normalize( vNormal );',
        translucency: 0.14
    });
}
