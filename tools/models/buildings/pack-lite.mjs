// Packs the raw GLB of a kit group without tools/node_modules: for a machine that has Blender and
// the repository's own `npm ci`, but neither gltfpack nor @gltf-transform (nor the texture sources
// of the atlas). Writes the same layout as build-kit.mjs: quantised, meshopt compressed, the
// committed KTX2 atlas by reference, one entry in public/models/kit/manifest.json.
//
//   blender -b --factory-startup --python tools/models/buildings/kit.py -- --group=alpine
//   node tools/models/buildings/pack-lite.mjs alpine
//
// build-kit.mjs stays the way to build everything; a group packed there differs in its bytes, not
// in its geometry. The checks of budgets.json run in tests/tools/models/buildingKit.test.ts.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MeshoptEncoder } from 'meshoptimizer';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RAW = path.join(HERE, '..', '.out', 'kit');
const OUT = path.resolve(HERE, '../../../public/models/kit');
// Quantisation: positions over the group's box, octahedral normals, 13 bit mantissas of the UVs
// (a quarter of the atlas' texel at worst)
const POSITION_STEPS = (1 << 14) - 1;
const UV_BITS = 13;
const COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
const READ = {
    5121: { bytes: 1, at: (v, o) => v.getUint8(o), max: 255 },
    5123: { bytes: 2, at: (v, o) => v.getUint16(o, true), max: 65535 },
    5125: { bytes: 4, at: (v, o) => v.getUint32(o, true), max: 1 },
    5126: { bytes: 4, at: (v, o) => v.getFloat32(o, true), max: 1 }
};

await MeshoptEncoder.ready;
const groups = process.argv.slice(2);
if (!groups.length) throw new Error('usage: node tools/models/buildings/pack-lite.mjs <group> [<group> ...]');
for (const group of groups) pack(group);

function readGlb(file) {
    const data = fs.readFileSync(file);
    const length = data.readUInt32LE(12);
    const json = JSON.parse(data.subarray(20, 20 + length).toString('utf8'));
    const bin = data.subarray(28 + length, 28 + length + data.readUInt32LE(20 + length));
    const accessor = index => {
        const a = json.accessors[index], view = json.bufferViews[a.bufferView];
        const { bytes, at, max } = READ[a.componentType], size = COMPONENTS[a.type];
        const stride = view.byteStride ?? bytes * size, start = (view.byteOffset ?? 0) + (a.byteOffset ?? 0);
        const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
        const out = new Float64Array(a.count * size);
        for (let i = 0; i < a.count; i++) for (let c = 0; c < size; c++) out[i * size + c] = at(dv, start + i * stride + c * bytes) / (a.normalized ? max : 1);
        return out;
    };
    return { json, accessor };
}

/** Colour byte of a linear value, five significant bits: the noise of the baked occlusion costs bytes, not looks. */
function colorByte(value) {
    const byte = Math.round(Math.min(1, value) * 255);
    const step = byte >= 128 ? 4 : byte >= 64 ? 2 : 1;
    return Math.min(255, Math.round(byte / step) * step);
}

/** One LOD's quantised vertices without duplicates, in the order the index buffer wants them. */
function quantise({ position, normal, uv, color, index }, lo, scale) {
    const count = position.length / 3, seen = new Map(), remap = new Uint32Array(count), vertices = [];
    for (let i = 0; i < count; i++) {
        const v = {
            p: [0, 1, 2].map(c => Math.round((position[i * 3 + c] - lo[c]) / scale)),
            n: [0, 1, 2].map(c => normal[i * 3 + c]),
            t: [uv[i * 2], uv[i * 2 + 1]],
            c: [0, 1, 2, 3].map(c => (c === 3 ? 255 : colorByte(color[i * 4 + c])))
        };
        const key = [...v.p, ...v.n.map(x => Math.round(x * 127)), ...v.t.map(x => Math.round(x * 65536)), ...v.c].join();
        if (!seen.has(key)) { seen.set(key, vertices.length); vertices.push(v); }
        remap[i] = seen.get(key);
    }
    const triangles = [];
    for (let i = 0; i < index.length; i += 3) {
        const [a, b, c] = [remap[index[i]], remap[index[i + 1]], remap[index[i + 2]]];
        if (a !== b && b !== c && a !== c) triangles.push(a, b, c);
    }
    const indices = new Uint32Array(triangles);
    const [order, unique] = MeshoptEncoder.reorderMesh(indices, true, true);
    const ordered = new Array(unique);
    vertices.forEach((v, i) => { if (order[i] !== 0xffffffff) ordered[order[i]] = v; });
    return { vertices: ordered, indices };
}

function pack(group) {
    const kit = JSON.parse(fs.readFileSync(path.join(HERE, 'kit.json'), 'utf8')).groups[group];
    if (!kit) throw new Error(`unknown kit group ${group}`);
    const manifestPath = path.join(OUT, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const { json, accessor } = readGlb(path.join(RAW, `${group}.glb`));
    const names = json.nodes.filter(n => n.extras?.kit_piece).map(n => n.name).sort();
    if (names.join() !== kit.pieces.map(p => p.id).sort().join()) throw new Error(`${group}: pieces ${names} differ from kit.json`);

    const source = json.meshes.map(mesh => {
        if (mesh.primitives.length !== 1) throw new Error(`${mesh.name}: ${mesh.primitives.length} primitives`);
        const { attributes: a, indices } = mesh.primitives[0];
        return { position: accessor(a.POSITION), normal: accessor(a.NORMAL), uv: accessor(a.TEXCOORD_0), color: accessor(a.COLOR_0), index: accessor(indices) };
    });
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (const { position } of source) for (let i = 0; i < position.length; i++) {
        lo[i % 3] = Math.min(lo[i % 3], position[i]);
        hi[i % 3] = Math.max(hi[i % 3], position[i]);
    }
    // The node carries the scale as a float32 would hold it, so decoders agree on it
    const scale = Math.fround(Math.max(...lo.map((v, c) => hi[c] - v)) / POSITION_STEPS);
    const offset = lo.map(v => Math.fround(v));
    const meshes = source.map(mesh => quantise(mesh, offset, scale));

    // One stream per attribute over all meshes, one of the indices
    const vertexCount = meshes.reduce((sum, m) => sum + m.vertices.length, 0);
    const indexCount = meshes.reduce((sum, m) => sum + m.indices.length, 0);
    const P = new Uint16Array(vertexCount * 4), N = new Float32Array(vertexCount * 4), T = new Float32Array(vertexCount * 2);
    const C = new Uint8Array(vertexCount * 4), I = new Uint16Array(indexCount);
    const accessors = [], outMeshes = [];
    let v = 0, t = 0;
    for (const { vertices, indices } of meshes) {
        if (vertices.length > 65535) throw new Error(`${group}: ${vertices.length} vertices in one LOD`);
        const range = [0, 1, 2].map(c => vertices.map(x => x.p[c])), base = accessors.length;
        accessors.push(
            { bufferView: 0, byteOffset: v * 8, componentType: 5123, count: vertices.length, type: 'VEC3', min: range.map(r => Math.min(...r)), max: range.map(r => Math.max(...r)) },
            { bufferView: 1, byteOffset: v * 4, componentType: 5120, count: vertices.length, type: 'VEC3', normalized: true },
            { bufferView: 2, byteOffset: v * 8, componentType: 5126, count: vertices.length, type: 'VEC2' },
            { bufferView: 3, byteOffset: v * 4, componentType: 5121, count: vertices.length, type: 'VEC4', normalized: true },
            { bufferView: 4, byteOffset: t * 2, componentType: 5123, count: indices.length, type: 'SCALAR' }
        );
        outMeshes.push({ primitives: [{ attributes: { POSITION: base, NORMAL: base + 1, TEXCOORD_0: base + 2, COLOR_0: base + 3 }, indices: base + 4, material: 0 }] });
        for (const x of vertices) {
            P.set(x.p, v * 4);
            N.set(x.n, v * 4);
            T.set(x.t, v * 2);
            C.set(x.c, v * 4);
            v++;
        }
        I.set(indices, t);
        t += indices.length;
    }
    const bytes = array => new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
    const streams = [
        { data: bytes(P), count: vertexCount, stride: 8, mode: 'ATTRIBUTES' },
        { data: MeshoptEncoder.encodeFilterOct(N, vertexCount, 4, 8), count: vertexCount, stride: 4, mode: 'ATTRIBUTES', filter: 'OCTAHEDRAL' },
        { data: MeshoptEncoder.encodeFilterExp(T, vertexCount, 8, UV_BITS, 'Separate'), count: vertexCount, stride: 8, mode: 'ATTRIBUTES', filter: 'EXPONENTIAL' },
        { data: C, count: vertexCount, stride: 4, mode: 'ATTRIBUTES' },
        { data: bytes(I), count: indexCount, stride: 2, mode: 'TRIANGLES' }
    ];
    const chunks = [], bufferViews = [];
    let packed = 0, raw = 0;
    const align = n => (n + 3) & ~3;
    for (const s of streams) {
        const data = MeshoptEncoder.encodeGltfBuffer(s.data, s.count, s.stride, s.mode, 0);
        const chunk = Buffer.alloc(align(data.length));
        chunk.set(data);
        chunks.push(chunk);
        const byteLength = s.count * s.stride, isIndex = s.mode === 'TRIANGLES';
        bufferViews.push({
            buffer: 1, byteOffset: raw, byteLength, ...(isIndex ? {} : { byteStride: s.stride }), target: isIndex ? 34963 : 34962,
            extensions: { EXT_meshopt_compression: { buffer: 0, byteOffset: packed, byteLength: data.length, byteStride: s.stride, mode: s.mode, ...(s.filter ? { filter: s.filter } : {}), count: s.count } }
        });
        packed += chunk.length;
        raw += align(byteLength);
    }

    // The nodes as they are, a mesh node with the scale of its quantised positions
    const nodes = json.nodes.map(({ name, mesh, children, extras }) => ({
        name, ...(mesh === undefined ? {} : { mesh, translation: offset, scale: [scale, scale, scale] }), ...(children ? { children } : {}), ...(extras ? { extras } : {})
    }));
    const maps = ['albedo', 'normal', 'arm', 'emissive'], texture = map => ({ index: maps.indexOf(map) });
    const extensions = ['KHR_mesh_quantization', 'EXT_meshopt_compression', 'KHR_texture_basisu'];
    const gltf = {
        asset: { version: '2.0', generator: 'bulli-drive tools/models/buildings/pack-lite.mjs' },
        extensionsUsed: extensions, extensionsRequired: extensions,
        buffers: [{ byteLength: packed }, { byteLength: raw, extensions: { EXT_meshopt_compression: { fallback: true } } }],
        bufferViews, accessors, samplers: [{}],
        images: maps.map(map => ({ name: `kit_atlas_${map}`, uri: manifest.atlas[map].file })),
        textures: maps.map((_, source) => ({ sampler: 0, extensions: { KHR_texture_basisu: { source } } })),
        materials: [{
            name: 'kit_atlas',
            pbrMetallicRoughness: { baseColorTexture: texture('albedo'), metallicRoughnessTexture: texture('arm') },
            normalTexture: texture('normal'), occlusionTexture: texture('arm'), emissiveTexture: texture('emissive'), emissiveFactor: [1, 1, 1]
        }],
        meshes: outMeshes, nodes, scenes: json.scenes, scene: 0
    };
    const text = Buffer.from(JSON.stringify(gltf)), jsonChunk = Buffer.alloc(align(text.length), 0x20);
    text.copy(jsonChunk);
    const header = (length, type) => { const h = Buffer.alloc(8); h.writeUInt32LE(length, 0); h.writeUInt32LE(type, 4); return h; };
    const glb = Buffer.concat([
        Buffer.from('glTF'), header(2, 28 + jsonChunk.length + packed),
        header(jsonChunk.length, 0x4e4f534a), jsonChunk, header(packed, 0x004e4942), ...chunks
    ]);
    const file = `kit_${group}.glb`;
    fs.writeFileSync(path.join(OUT, file), glb);

    // The manifest's facts, as build-kit.mjs writes them
    const pieces = {};
    for (const node of json.nodes) {
        if (!node.extras?.kit_piece) continue;
        const { category, footprint, height } = node.extras;
        const lods = node.children.map(c => json.nodes[c]).map(n => ({ lod: Number(/_lod(\d)$/.exec(n.name)[1]), triangles: meshes[n.mesh].indices.length / 3, primitives: 1 }));
        pieces[node.name] = { category, footprint, height, lods: lods.sort((a, b) => a.lod - b.lod) };
    }
    manifest.groups[group] = { file, bytes: glb.length, hash: createHash('sha256').update(glb).digest('hex').slice(0, 12), pieces };
    manifest.groups = Object.fromEntries(Object.entries(manifest.groups).sort(([a], [b]) => a.localeCompare(b)));
    manifest.totals.glbBytes = Object.values(manifest.groups).reduce((sum, g) => sum + g.bytes, 0);
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 1)}\n`);
    console.log(`${file}: ${glb.length} B, ${vertexCount} vertices, ${indexCount / 3} triangles; ${Object.entries(pieces).map(([id, p]) => `${id} ${p.lods.map(l => l.triangles).join('/')}`).join(', ')}`);
}
