import fs from 'node:fs';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';

// Reads the committed GLBs (public/models) in tests: bufferViews unpacked
// with meshopt (await MeshoptDecoder.ready first), accessors dequantised,
// node transforms. No textures.

export interface GltfNode {
    name?: string; mesh?: number; children?: number[]; extras?: Record<string, unknown>;
    translation?: number[]; rotation?: number[]; scale?: number[]; matrix?: number[];
}
interface Accessor {
    bufferView?: number; byteOffset?: number; componentType: number; count: number; type: string;
    normalized?: boolean; min?: number[]; max?: number[];
}
interface BufferView {
    buffer: number; byteOffset?: number; byteLength: number; byteStride?: number;
    extensions?: { EXT_meshopt_compression?: { buffer: number; byteOffset?: number; byteLength: number; byteStride: number; mode: string; filter?: string; count: number } };
}
export interface Gltf {
    nodes: GltfNode[];
    meshes: { primitives: { attributes: Record<string, number>; indices?: number; material?: number; mode?: number }[] }[];
    accessors: Accessor[];
    bufferViews: BufferView[];
    buffers: { byteLength: number; uri?: string }[];
    materials?: { name?: string; pbrMetallicRoughness?: Record<string, { index: number } | unknown>; normalTexture?: { index: number };
        occlusionTexture?: { index: number }; emissiveTexture?: { index: number }; emissiveFactor?: number[] }[];
    textures?: { source?: number; extensions?: { KHR_texture_basisu?: { source: number } } }[];
    images?: { uri?: string; bufferView?: number; mimeType?: string }[];
    extensionsUsed?: string[];
    extensionsRequired?: string[];
}

export function readGlb(file: string): { json: Gltf; bin: Uint8Array } {
    const data = fs.readFileSync(file);
    if (data.readUInt32LE(0) !== 0x46546c67 || data.readUInt32LE(4) !== 2 || data.readUInt32LE(8) !== data.length) {
        throw new Error(`${file} is not a GLB 2.0 file`);
    }
    const jsonLength = data.readUInt32LE(12);
    const json = JSON.parse(data.subarray(20, 20 + jsonLength).toString('utf8')) as Gltf;
    const binStart = 20 + jsonLength;
    const binLength = data.readUInt32LE(binStart);
    return { json, bin: new Uint8Array(data.buffer, data.byteOffset + binStart + 8, binLength) };
}

const COMPONENTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
const BYTES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };

/** Decoded glTF: bufferViews unpacked with meshopt, accessors as float arrays (dequantised). */
export class Decoded {
    views = new Map<number, { data: Uint8Array; stride: number }>();
    constructor(public json: Gltf, private bin: Uint8Array) {}

    view(index: number) {
        const cached = this.views.get(index);
        if (cached) return cached;
        const bv = this.json.bufferViews[index];
        const ext = bv.extensions?.EXT_meshopt_compression;
        let data: Uint8Array;
        let stride = bv.byteStride ?? 0;
        if (ext) {
            // buffer 0 is the GLB BIN chunk (the fallback buffer 1 has no data)
            const source = this.bin.subarray(ext.byteOffset ?? 0, (ext.byteOffset ?? 0) + ext.byteLength);
            data = new Uint8Array(ext.count * ext.byteStride);
            MeshoptDecoder.decodeGltfBuffer(data, ext.count, ext.byteStride, source, ext.mode, ext.filter ?? 'NONE');
            stride = ext.byteStride;
        } else {
            data = this.bin.subarray(bv.byteOffset ?? 0, (bv.byteOffset ?? 0) + bv.byteLength);
        }
        const out = { data, stride };
        this.views.set(index, out);
        return out;
    }

    accessor(index: number): { values: Float64Array; size: number } {
        const a = this.json.accessors[index];
        const size = COMPONENTS[a.type];
        const { data, stride: vStride } = this.view(a.bufferView!);
        const bytes = BYTES[a.componentType];
        const stride = vStride || size * bytes;
        const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
        const values = new Float64Array(a.count * size);
        for (let i = 0; i < a.count; i++) {
            for (let c = 0; c < size; c++) {
                const o = (a.byteOffset ?? 0) + i * stride + c * bytes;
                let v: number;
                switch (a.componentType) {
                    case 5120: v = dv.getInt8(o); if (a.normalized) v = Math.max(v / 127, -1); break;
                    case 5121: v = dv.getUint8(o); if (a.normalized) v /= 255; break;
                    case 5122: v = dv.getInt16(o, true); if (a.normalized) v = Math.max(v / 32767, -1); break;
                    case 5123: v = dv.getUint16(o, true); if (a.normalized) v /= 65535; break;
                    case 5125: v = dv.getUint32(o, true); break;
                    default: v = dv.getFloat32(o, true);
                }
                values[i * size + c] = v;
            }
        }
        return { values, size };
    }
}

export type Mat = number[];   // column-major 4x4
export function multiply(a: Mat, b: Mat): Mat {
    const out = new Array(16).fill(0);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) out[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
    return out;
}
export function nodeMatrix(n: GltfNode): Mat {
    if (n.matrix) return n.matrix;
    const [tx, ty, tz] = n.translation ?? [0, 0, 0];
    const [qx, qy, qz, qw] = n.rotation ?? [0, 0, 0, 1];
    const [sx, sy, sz] = n.scale ?? [1, 1, 1];
    return [
        (1 - 2 * (qy * qy + qz * qz)) * sx, 2 * (qx * qy + qz * qw) * sx, 2 * (qx * qz - qy * qw) * sx, 0,
        2 * (qx * qy - qz * qw) * sy, (1 - 2 * (qx * qx + qz * qz)) * sy, 2 * (qy * qz + qx * qw) * sy, 0,
        2 * (qx * qz + qy * qw) * sz, 2 * (qy * qz - qx * qw) * sz, (1 - 2 * (qx * qx + qy * qy)) * sz, 0,
        tx, ty, tz, 1
    ];
}
export const apply = (m: Mat, x: number, y: number, z: number): [number, number, number] =>
    [m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]];

/** Every triangle of the scene in world metres, with the name of its node (or the nearest named one above it). */
export function sceneTriangles(d: Decoded): { node: string; corners: [number, number, number][] }[] {
    const out: { node: string; corners: [number, number, number][] }[] = [];
    const visit = (index: number, parent: Mat, above: string): void => {
        const node = d.json.nodes[index], matrix = multiply(parent, nodeMatrix(node)), name = node.name || above;
        for (const prim of node.mesh === undefined ? [] : d.json.meshes[node.mesh].primitives) {
            const { values } = d.accessor(prim.attributes.POSITION);
            const at = (i: number) => apply(matrix, values[i * 3], values[i * 3 + 1], values[i * 3 + 2]);
            const order = prim.indices === undefined ? Array.from({ length: values.length / 3 }, (_, i) => i) : Array.from(d.accessor(prim.indices).values);
            for (let t = 0; t < order.length; t += 3) out.push({ node: name, corners: [at(order[t]), at(order[t + 1]), at(order[t + 2])] });
        }
        for (const child of node.children ?? []) visit(child, matrix, name);
    };
    const children = new Set(d.json.nodes.flatMap(node => node.children ?? []));
    d.json.nodes.forEach((_, i) => { if (!children.has(i)) visit(i, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], ''); });
    return out;
}
