import * as THREE from 'three';
import { lightingTier } from '../render/lighting.js';
import { state } from '../state.js';

// Tyre marks: rubber on the asphalt, ruts in sand, snow and grass. A ring of
// quads in one mesh (one draw call): the newest stretch overwrites the
// oldest. Each edge lies on the ground on its own, so a mark follows slopes
// and kerbs, and it fades with its age in the shader. Only what changed goes
// to the GPU.

export const MARK_BUDGET = { desktop: 1800, mobile: 800, software: 320 } as const;
/** Seconds until a mark is gone */
export const MARK_LIFE = 45;
const VERTS = 4;

/** What a trail leaves: the share of the ground's colour left under a full mark, and how full it is (0..1). */
export interface MarkStyle { r: number; g: number; b: number; alpha: number }

/** The ring of quads, as plain arrays. */
export class MarkRing {
    readonly position: Float32Array;
    /** Colour left and strength */
    readonly tint: Float32Array;
    /** Across the mark (-1 left .. 1 right), along it (m), time it was laid (s) */
    readonly mark: Float32Array;
    /** Quads written so far, at most size */
    used = 0;
    /** Changed quads since clean(), from..to; empty while from > to */
    dirtyFrom = 0;
    dirtyTo = -1;
    private next = 0;

    constructor(readonly size: number) {
        this.position = new Float32Array(size * VERTS * 3);
        this.tint = new Float32Array(size * VERTS * 4);
        this.mark = new Float32Array(size * VERTS * 3);
    }

    /** Takes the next quad, the oldest one once the ring is full. */
    open(): number {
        const slot = this.next;
        this.next = (slot + 1) % this.size;
        if (this.used < this.size) this.used++;
        return slot;
    }

    /** Writes one edge of a quad: end 0 its start, 1 its end; left and right on the ground. */
    edge(
        slot: number, end: 0 | 1, lx: number, ly: number, lz: number, rx: number, ry: number, rz: number,
        style: MarkStyle, alpha: number, along: number, time: number
    ): void {
        const v = slot * VERTS + end * 2;
        const p = this.position, t = this.tint, m = this.mark;
        p[v * 3] = lx; p[v * 3 + 1] = ly; p[v * 3 + 2] = lz;
        p[v * 3 + 3] = rx; p[v * 3 + 4] = ry; p[v * 3 + 5] = rz;
        for (let k = v; k <= v + 1; k++) {
            t[k * 4] = style.r; t[k * 4 + 1] = style.g; t[k * 4 + 2] = style.b; t[k * 4 + 3] = alpha;
            m[k * 3] = k === v ? -1 : 1;
            m[k * 3 + 1] = along;
            m[k * 3 + 2] = time;
        }
        if (this.dirtyFrom > this.dirtyTo) {
            this.dirtyFrom = this.dirtyTo = slot;
        } else {
            this.dirtyFrom = Math.min(this.dirtyFrom, slot);
            this.dirtyTo = Math.max(this.dirtyTo, slot);
        }
    }

    clean(): void {
        this.dirtyFrom = 0;
        this.dirtyTo = -1;
    }

    clear(): void {
        this.next = this.used = 0;
        this.tint.fill(0);
        this.clean();
    }
}

// A wheel that moved farther than this in one step was put somewhere else (m)
const JUMP = 6;

/** The mark one wheel is laying. */
export class WheelTrail {
    private slot = -1;
    // Start of the open quad: middle, edges, opacity; metres laid so far
    private x = 0;
    private z = 0;
    private lx = 0;
    private ly = 0;
    private lz = 0;
    private rx = 0;
    private ry = 0;
    private rz = 0;
    private alpha = 0;
    private along = 0;
    private laying = false;

    /** The tyre rolls clean on or left the ground: the mark ends here. */
    lift(): void {
        this.laying = false;
        this.slot = -1;
    }

    /**
     * The wheel is at (x, z) and marks the ground. width: of the tyre (m),
     * step: length of a quad (m). The open quad reaches to the wheel every
     * frame; after a step the next one starts there.
     */
    lay(ring: MarkRing, x: number, z: number, width: number, step: number, style: MarkStyle, time: number, ground: (x: number, z: number) => number): void {
        if (!this.laying) {
            this.laying = true;
            this.slot = -1;
            this.x = x;
            this.z = z;
            this.alpha = 0;
            return;
        }
        const dx = x - this.x, dz = z - this.z;
        const length = Math.hypot(dx, dz);
        if (length > JUMP) {
            this.lift();
            return;
        }
        if (length < 0.04) return;
        // Across the way it goes, left is (cos, -sin) of its heading
        const half = width / 2 / length;
        const ax = dz * half, az = -dx * half;
        if (this.slot < 0) {
            this.slot = ring.open();
            // The first quad starts with an edge of its own, the others
            // where the last one ended, so the mark has no gaps in a bend
            if (this.alpha === 0) this.edgeAt(this.x + ax, this.z + az, this.x - ax, this.z - az, ground);
            ring.edge(this.slot, 0, this.lx, this.ly, this.lz, this.rx, this.ry, this.rz, style, this.alpha, this.along, time);
        }
        const lx = x + ax, lz = z + az, rx = x - ax, rz = z - az;
        const ly = ground(lx, lz), ry = ground(rx, rz);
        ring.edge(this.slot, 1, lx, ly, lz, rx, ry, rz, style, style.alpha, this.along + length, time);
        if (length >= step) {
            this.x = x;
            this.z = z;
            this.lx = lx; this.ly = ly; this.lz = lz;
            this.rx = rx; this.ry = ry; this.rz = rz;
            this.alpha = Math.max(1e-3, style.alpha);
            this.along += length;
            this.slot = -1;
        }
    }

    private edgeAt(lx: number, lz: number, rx: number, rz: number, ground: (x: number, z: number) => number): void {
        this.lx = lx; this.ly = ground(lx, lz); this.lz = lz;
        this.rx = rx; this.ry = ground(rx, rz); this.rz = rz;
    }
}

const VERTEX = /* glsl */`
    attribute vec4 aTint;
    attribute vec3 aMark;
    uniform float uTime;
    varying vec4 vTint;
    varying vec2 vMark;

    void main() {
        vec3 p = position;
        float d = length(p - cameraPosition);
        // Over the road, which lies over the terrain and lifts itself off it
        // in the distance (world/roadGeometry.ts ROAD_LIFT, world/roads.ts)
        p.y += 0.042 + max(0.0, d - 30.0) * 0.003;
        vec4 mvPosition = viewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mvPosition;
        float age = (uTime - aMark.z) / ${MARK_LIFE.toFixed(1)};
        vTint = aTint;
        vTint.a *= (1.0 - smoothstep(0.45, 1.0, age)) * (1.0 - smoothstep(110.0, 170.0, d));
        vMark = aMark.xy;
    }
`;

const FRAGMENT = /* glsl */`
    varying vec4 vTint;
    varying vec2 vMark;

    float grain(vec2 p) {
        return fract(sin(dot(floor(p), vec2(12.9898, 78.233))) * 43758.5453);
    }

    void main() {
        float across = abs(vMark.x);
        // Soft shoulders, ribs of the tread, rubber that did not stick everywhere
        float body = 1.0 - smoothstep(0.7, 1.0, across);
        float width = fwidth(vMark.x);
        float ribs = mix(0.82 + 0.18 * cos(vMark.x * 14.0), 0.86, clamp(width * 6.0, 0.0, 1.0));
        float g = grain(vec2(vMark.x * 5.0, vMark.y * 9.0)) * 0.5 + grain(vec2(vMark.x * 2.0, vMark.y * 2.3)) * 0.5;
        float speckle = mix(0.72 + 0.4 * g, 0.92, clamp(width * 3.0, 0.0, 1.0));
        float alpha = vTint.a * body * ribs * speckle;
        // Multiplied with the ground, so it has the ground's light and shadow
        gl_FragColor = vec4(mix(vec3(1.0), vTint.rgb, alpha), 1.0);
    }
`;

/** The ring on screen. */
export class MarkRenderer {
    readonly mesh: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
    private readonly attributes: THREE.BufferAttribute[];
    private warmup = 3;

    constructor(readonly ring: MarkRing) {
        const geometry = new THREE.BufferGeometry();
        const index = new Uint16Array(ring.size * 6);
        for (let i = 0; i < ring.size; i++) index.set([0, 1, 2, 1, 3, 2].map(k => i * VERTS + k), i * 6);
        geometry.setIndex(new THREE.BufferAttribute(index, 1));
        this.attributes = [
            new THREE.BufferAttribute(ring.position, 3), new THREE.BufferAttribute(ring.tint, 4), new THREE.BufferAttribute(ring.mark, 3)
        ];
        ['position', 'aTint', 'aMark'].forEach((name, i) => {
            this.attributes[i].setUsage(THREE.DynamicDrawUsage);
            geometry.setAttribute(name, this.attributes[i]);
        });
        const material = new THREE.ShaderMaterial({
            name: 'tyre-marks',
            uniforms: { uTime: { value: 0 } },
            vertexShader: VERTEX,
            fragmentShader: FRAGMENT,
            transparent: true,
            depthWrite: false,
            blending: THREE.CustomBlending,
            blendEquation: THREE.AddEquation,
            blendSrc: THREE.DstColorFactor,
            blendDst: THREE.ZeroFactor,
            // In front of the road's own offset (world/roads.ts)
            polygonOffset: true,
            polygonOffsetFactor: -4,
            polygonOffsetUnits: -4
        });
        this.mesh = new THREE.Mesh(geometry, material);
        this.mesh.name = 'tyre-marks';
        this.mesh.frustumCulled = false;
        // On the ground, under the cars' contact shadows
        this.mesh.renderOrder = -2;
        // The GPU has everything up to the last change
        this.mesh.onAfterRender = () => ring.clean();
    }

    update(time: number): void {
        const { ring, mesh } = this;
        mesh.visible = ring.used > 0 || this.warmup > 0;
        if (!mesh.visible) return;
        if (this.warmup > 0) this.warmup--;
        mesh.material.uniforms.uTime.value = time;
        mesh.geometry.setDrawRange(0, Math.max(1, ring.used) * 6);
        if (ring.dirtyFrom > ring.dirtyTo) return;
        for (const attribute of this.attributes) {
            attribute.clearUpdateRanges();
            const per = VERTS * attribute.itemSize;
            attribute.addUpdateRange(ring.dirtyFrom * per, (ring.dirtyTo - ring.dirtyFrom + 1) * per);
            attribute.needsUpdate = true;
        }
    }
}

// ---- The game's marks ----

let renderer: MarkRenderer | null = null;
let seconds = 0;

function game(): MarkRenderer {
    renderer ??= new MarkRenderer(new MarkRing(MARK_BUDGET[lightingTier()]));
    if (state.scene && renderer.mesh.parent !== state.scene) state.scene.add(renderer.mesh);
    return renderer;
}

export function markRing(): MarkRing {
    return game().ring;
}

/** Time the marks are laid at (s). */
export function markTime(): number {
    return seconds;
}

export function updateTyreMarks(dt: number): void {
    seconds += dt;
    game().update(seconds);
}

/** Another map or room: the ground under the marks is gone. */
export function clearTyreMarks(): void {
    renderer?.ring.clear();
}
