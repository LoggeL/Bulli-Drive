import * as THREE from 'three';
import { lightingTier } from '../render/lighting.js';
import { WORLD_UNIFORMS } from '../render/look.js';
import { state } from '../state.js';

// Everything that drifts or flies about in the game: tyre smoke, dust,
// spray, grass, sparks, exhaust, bursts. One pool of camera-facing sprites,
// drawn in one call. A smoke or dust sprite is a piece of cloud with its own
// shading (normals in the texture, lit by the map's sun and haze), it grows,
// slows down, drifts with the wind and thins out from its edges, and it
// melts into the ground instead of being cut by it. Sparks and drops are
// streaks along their flight.
//
// Fixed typed arrays, nothing is allocated after the first frame: a new
// sprite takes the place of the oldest one. Behind them lie the stills, glows
// set anew every frame (the lamps, effects/lampGlow.ts).

/** Cells of the sprite atlas. */
export const SPRITE = { cloudA: 0, cloudB: 1, clods: 2, dot: 3, blade: 4, ring: 5 } as const;
const CELLS_X = 4;
const CELLS_Y = 2;

export const PUFF_BUDGET = { desktop: 480, mobile: 220, software: 110 } as const;
export const STILL_BUDGET = { desktop: 48, mobile: 16, software: 8 } as const;

/** The sprite add() takes: fill it (resetPuff first), then add it. No allocation per sprite. */
export interface Puff {
    x: number; y: number; z: number;
    vx: number; vy: number; vz: number;
    // Diameter (m) at the start and at the end of its life (s)
    size: number;
    endSize: number;
    life: number;
    alpha: number;
    // Linear colour
    r: number; g: number; b: number;
    sprite: number;
    // 0 = lit, covers what is behind it, 1 = glows (adds light)
    glow: number;
    // Slowing down by the air (1/s), pull down (m/s², - = rises)
    drag: number;
    gravity: number;
    // Turning (rad/s); streak: seconds of flight the sprite is drawn along
    spin: number;
    streak: number;
    // Ground under it (m) and its slope along x and z: a cloud melts into
    // it, drops and sparks bounce off it
    ground: number;
    slopeX: number;
    slopeZ: number;
    bounce: number;
    // Sunlight at the place (0 = in the shadow of a house)
    sun: number;
    // Part of its life it takes to appear
    fadeIn: number;
}

export function createPuff(): Puff {
    return resetPuff({} as Puff);
}

export function resetPuff(p: Puff): Puff {
    p.x = p.y = p.z = p.vx = p.vy = p.vz = 0;
    p.size = 0.5;
    p.endSize = 1;
    p.life = 1;
    p.alpha = 0.5;
    p.r = p.g = p.b = 1;
    p.sprite = SPRITE.cloudA;
    p.glow = 0;
    p.drag = 1;
    p.gravity = 0;
    p.spin = 0;
    p.streak = 0;
    p.ground = -Infinity;
    p.slopeX = p.slopeZ = 0;
    p.bounce = 0;
    p.sun = 1;
    p.fadeIn = 0.08;
    return p;
}

// Per sprite: the simulation's numbers
const enum F {
    x, y, z, vx, vy, vz, age, life, size, endSize, alpha, drag, gravity, spin, angle, streak, ground, slopeX, slopeZ, bounce, fadeIn, Count
}

/**
 * The moving sprites, without any three.js: positions, ages and what the
 * shader gets (centre + size, colour + alpha, look, streak).
 */
export class PuffPool {
    readonly center: Float32Array;
    readonly tint: Float32Array;
    readonly look: Float32Array;
    readonly stretch: Float32Array;
    private readonly data: Float32Array;
    private next: number;
    /** Sprites alive after the last step */
    live = 0;
    /** Stills set since the last clearStills() */
    stills = 0;

    constructor(readonly size: number, readonly maxStills = 0) {
        const all = (size + maxStills) * 4;
        this.center = new Float32Array(all);
        this.tint = new Float32Array(all);
        this.look = new Float32Array(all);
        this.stretch = new Float32Array(all);
        this.data = new Float32Array(size * F.Count);
        this.next = size - 1;
    }

    /** Adds a sprite in the place of the oldest one. */
    add(p: Puff): void {
        const i = this.next;
        // Downwards: the newest lies nearest to the car, the chase camera
        // behind it sees it farthest away, so it is drawn first
        this.next = i === 0 ? this.size - 1 : i - 1;
        const d = this.data, o = i * F.Count;
        if (!(d[o + F.life] > 0)) this.live++;
        d[o + F.x] = p.x; d[o + F.y] = p.y; d[o + F.z] = p.z;
        d[o + F.vx] = p.vx; d[o + F.vy] = p.vy; d[o + F.vz] = p.vz;
        d[o + F.age] = 0;
        d[o + F.life] = Math.max(0.02, p.life);
        d[o + F.size] = p.size;
        d[o + F.endSize] = p.endSize;
        d[o + F.alpha] = p.alpha;
        d[o + F.drag] = p.drag;
        d[o + F.gravity] = p.gravity;
        d[o + F.spin] = p.spin;
        d[o + F.angle] = (i * 2.399963) % (Math.PI * 2);
        d[o + F.streak] = p.streak;
        d[o + F.ground] = Number.isFinite(p.ground) ? p.ground : -1e6;
        d[o + F.slopeX] = p.slopeX;
        d[o + F.slopeZ] = p.slopeZ;
        d[o + F.bounce] = p.bounce;
        d[o + F.fadeIn] = p.fadeIn;
        const k = i * 4;
        this.tint[k] = p.r; this.tint[k + 1] = p.g; this.tint[k + 2] = p.b;
        this.look[k + 1] = p.sprite;
        this.look[k + 2] = p.glow;
        this.look[k + 3] = p.sun;
        this.write(i);
    }

    /** One frame of dt seconds; wind (m/s) carries what the air slows down. */
    step(dt: number, windX = 0, windZ = 0): void {
        const d = this.data;
        let live = 0;
        for (let i = 0; i < this.size; i++) {
            const o = i * F.Count;
            if (!(d[o + F.life] > 0)) continue;
            d[o + F.age] += dt;
            if (d[o + F.age] >= d[o + F.life]) {
                d[o + F.life] = 0;
                this.center[i * 4 + 3] = 0;
                this.tint[i * 4 + 3] = 0;
                continue;
            }
            live++;
            const slow = Math.exp(-d[o + F.drag] * dt);
            d[o + F.vx] = windX + (d[o + F.vx] - windX) * slow;
            d[o + F.vz] = windZ + (d[o + F.vz] - windZ) * slow;
            d[o + F.vy] = d[o + F.vy] * slow - d[o + F.gravity] * dt;
            d[o + F.x] += d[o + F.vx] * dt;
            d[o + F.y] += d[o + F.vy] * dt;
            d[o + F.z] += d[o + F.vz] * dt;
            d[o + F.ground] += (d[o + F.vx] * d[o + F.slopeX] + d[o + F.vz] * d[o + F.slopeZ]) * dt;
            d[o + F.angle] += d[o + F.spin] * dt;
            if (d[o + F.y] < d[o + F.ground] && d[o + F.gravity] > 0) {
                // What flew off lands: a spark or a stone jumps on
                d[o + F.y] = d[o + F.ground];
                d[o + F.vy] = Math.abs(d[o + F.vy]) * d[o + F.bounce];
                d[o + F.vx] *= 0.6;
                d[o + F.vz] *= 0.6;
            }
            this.write(i);
        }
        this.live = live;
    }

    /** A round glow that stays where it is for this frame; none beyond maxStills. */
    still(x: number, y: number, z: number, size: number, color: readonly [number, number, number], alpha: number): void {
        if (this.stills >= this.maxStills) return;
        const k = (this.size + this.stills++) * 4;
        this.center[k] = x; this.center[k + 1] = y; this.center[k + 2] = z; this.center[k + 3] = size;
        this.tint[k] = color[0]; this.tint[k + 1] = color[1]; this.tint[k + 2] = color[2]; this.tint[k + 3] = alpha;
        this.look[k + 1] = SPRITE.dot;
        this.look[k + 2] = 1;
        this.stretch[k + 3] = -1e6;
    }

    clearStills(): void {
        const from = this.size * 4, to = from + this.stills * 4;
        this.center.fill(0, from, to);
        this.tint.fill(0, from, to);
        this.stills = 0;
    }

    clear(): void {
        this.clearStills();
        this.data.fill(0);
        this.center.fill(0);
        this.tint.fill(0);
        this.live = 0;
    }

    private write(i: number): void {
        const d = this.data, o = i * F.Count, k = i * 4;
        const t = d[o + F.age] / d[o + F.life];
        this.center[k] = d[o + F.x];
        this.center[k + 1] = d[o + F.y];
        this.center[k + 2] = d[o + F.z];
        // A cloud spreads fast at first, then ever slower, and as it grows
        // it stands on the ground instead of sinking into it
        const size = d[o + F.size] + (d[o + F.endSize] - d[o + F.size]) * Math.sqrt(t);
        this.center[k + 3] = size;
        const cloud = this.look[k + 1] < SPRITE.clods;
        if (cloud) this.center[k + 1] = Math.max(d[o + F.y], d[o + F.ground] + size * 0.3);
        const fadeIn = d[o + F.fadeIn];
        const fade = (1 - t) * (1 - t * 0.35);
        this.tint[k + 3] = d[o + F.alpha] * fade * (fadeIn > 0 ? Math.min(1, t / fadeIn) : 1);
        this.look[k] = d[o + F.angle];
        // A cloud is no streak: the slope of the ground in its place
        const s = d[o + F.streak];
        this.stretch[k] = cloud ? d[o + F.slopeX] : d[o + F.vx] * s;
        this.stretch[k + 1] = cloud ? 0 : d[o + F.vy] * s;
        this.stretch[k + 2] = cloud ? d[o + F.slopeZ] : d[o + F.vz] * s;
        this.stretch[k + 3] = d[o + F.ground];
    }
}

// ---- The sprites' texture, made here ----

function hash(x: number, y: number, seed: number): number {
    let h = Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 1442695041);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function noise(x: number, y: number, seed: number): number {
    const xi = Math.floor(x), yi = Math.floor(y);
    const fx = x - xi, fy = y - yi;
    const u = fx * fx * (3 - 2 * fx), v = fy * fy * (3 - 2 * fy);
    const a = hash(xi, yi, seed), b = hash(xi + 1, yi, seed), c = hash(xi, yi + 1, seed), d = hash(xi + 1, yi + 1, seed);
    return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

function fbm(x: number, y: number, seed: number, octaves: number): number {
    let sum = 0, amplitude = 0.5, total = 0;
    for (let i = 0; i < octaves; i++) {
        sum += noise(x, y, seed + i * 17) * amplitude;
        total += amplitude;
        amplitude *= 0.5;
        x *= 2.03;
        y *= 2.03;
    }
    return sum / total;
}

const clamp01 = (value: number) => (value < 0 ? 0 : value > 1 ? 1 : value);
const smooth = (a: number, b: number, value: number) => {
    const t = clamp01((value - a) / (b - a));
    return t * t * (3 - 2 * t);
};

// Density (0..1) of a sprite at (x, y) in -1..1
function density(sprite: number, x: number, y: number): number {
    const r = Math.hypot(x, y);
    switch (sprite) {
        case SPRITE.cloudA:
        case SPRITE.cloudB: {
            // Billows: a round mass whose edge is eaten by the noise
            const seed = sprite === SPRITE.cloudA ? 3 : 41;
            const wx = fbm(x * 1.6 + 5, y * 1.6, seed + 7, 3) - 0.5, wy = fbm(x * 1.6, y * 1.6 + 9, seed + 11, 3) - 0.5;
            const n = fbm(x * 2.2 + wx * 1.5 + 20, y * 2.2 + wy * 1.5 + 20, seed, 5);
            return clamp01(smooth(1, 0.12, r + (0.5 - n) * 0.95) * (0.55 + n * 0.75)) * smooth(1, 0.8, r);
        }
        case SPRITE.clods: {
            // Loose bits in a veil of dust
            const n = fbm(x * 7 + 31, y * 7 + 13, 71, 2);
            return clamp01(smooth(0.58, 0.72, n) + 0.12) * smooth(0.95, 0.35, r);
        }
        case SPRITE.dot:
            return smooth(1, 0.15, r);
        case SPRITE.blade: {
            // A blade of grass: thin, pointed, a little bent
            const bend = x - 0.12 * (1 - y * y);
            return smooth(0.13, 0.05, Math.abs(bend) / Math.max(0.05, 1 - Math.abs(y) ** 1.6)) * smooth(0.98, 0.9, Math.abs(y));
        }
        default:
            // A ring of droplets
            return smooth(0.22, 0.04, Math.abs(r - 0.7)) * (0.4 + 0.6 * fbm(x * 6, y * 6, 91, 2));
    }
}

/** The atlas: normal (rg), light through it (b), density (a). */
export function spriteAtlas(cell: number): Uint8Array {
    const width = cell * CELLS_X, height = cell * CELLS_Y;
    const data = new Uint8Array(width * height * 4);
    const field = new Float32Array((cell + 2) * (cell + 2));
    for (let sprite = 0; sprite < CELLS_X * CELLS_Y; sprite++) {
        for (let y = -1; y <= cell; y++) {
            for (let x = -1; x <= cell; x++) {
                field[(y + 1) * (cell + 2) + x + 1] = density(sprite, (x + 0.5) / cell * 2 - 1, (y + 0.5) / cell * 2 - 1);
            }
        }
        const x0 = (sprite % CELLS_X) * cell, y0 = Math.floor(sprite / CELLS_X) * cell;
        for (let y = 0; y < cell; y++) {
            for (let x = 0; x < cell; x++) {
                const at = (y + 1) * (cell + 2) + x + 1;
                const px = (x + 0.5) / cell * 2 - 1, py = (y + 0.5) / cell * 2 - 1;
                // A ball's normal, roughened by the billows
                const slope = cell * 0.035;
                const nx = px * 0.75 - (field[at + 1] - field[at - 1]) * slope;
                const ny = py * 0.75 - (field[at + cell + 2] - field[at - cell - 2]) * slope;
                const length = Math.hypot(nx, ny, 0.75);
                const k = ((y0 + y) * width + x0 + x) * 4;
                // Kept off the cell's border, or the mip levels bleed into the neighbours
                const edge = smooth(1, 0.92, Math.max(Math.abs(px), Math.abs(py)));
                data[k] = Math.round((nx / length * 0.5 + 0.5) * 255);
                data[k + 1] = Math.round((ny / length * 0.5 + 0.5) * 255);
                data[k + 2] = Math.round((1 - field[at]) * 255);
                data[k + 3] = Math.round(field[at] * edge * 255);
            }
        }
    }
    return data;
}

const VERTEX = /* glsl */`
    attribute vec4 aCenter;
    attribute vec4 aTint;
    attribute vec4 aLook;
    attribute vec4 aStretch;
    uniform vec3 uSunDir;
    varying vec4 vTint;
    varying vec3 vSprite;
    varying vec2 vTurn;
    varying vec3 vSunView;
    varying vec2 vLight;
    varying float vAbove;
    #include <fog_pars_vertex>

    void main() {
        float size = aCenter.w;
        float s = sin(aLook.x), c = cos(aLook.x);
        vec2 corner = position.xy;
        vec4 mvPosition = modelViewMatrix * vec4(aCenter.xyz, 1.0);
        bool cloud = aLook.y < ${SPRITE.clods.toFixed(1)} - 0.5;
        vec3 along = cloud ? vec3(0.0) : (viewMatrix * vec4(aStretch.xyz, 0.0)).xyz;
        float streak = length(along.xy);
        vec2 offset;
        if (streak > size * 0.25) {
            // Along its flight, as wide as the drop
            vec2 dir = along.xy / streak;
            offset = dir * corner.y * (streak + size) + vec2(dir.y, -dir.x) * corner.x * size;
            vTurn = vec2(0.0, 1.0);
        } else {
            offset = mat2(c, s, -s, c) * corner * size;
            vTurn = vec2(s, c);
        }
        mvPosition.xy += offset;
        vec3 world = (vec4(mvPosition.xyz - viewMatrix[3].xyz, 0.0) * viewMatrix).xyz;
        float smooth_ = max(0.05, min(0.6, size * 0.45));
        float ground = aStretch.w + (cloud ? dot(world.xz - aCenter.xz, aStretch.xz) : 0.0);
        vAbove = aLook.z > 0.5 ? 1.0 : (world.y - ground) / smooth_ + 0.12;
        vTint = aTint;
        // Right in front of the lens a cloud would fill the screen
        vTint.a *= smoothstep(0.6, 3.2, -mvPosition.z);
        vSprite = vec3(corner + 0.5, aLook.y);
        vSunView = (viewMatrix * vec4(uSunDir, 0.0)).xyz;
        vLight = vec2(aLook.w, aLook.z);
        gl_Position = projectionMatrix * mvPosition;
        #include <fog_vertex>
    }
`;

const FRAGMENT = /* glsl */`
    uniform sampler2D uAtlas;
    uniform vec3 uSunColor;
    uniform vec3 uAmbient;
    varying vec4 vTint;
    varying vec3 vSprite;
    varying vec2 vTurn;
    varying vec3 vSunView;
    varying vec2 vLight;
    varying float vAbove;
    #define BULLI_HAS_SUN_DIR
    uniform vec3 uSunDir;
    #include <fog_pars_fragment>

    void main() {
        vec2 cell = vec2(mod(vSprite.z, ${CELLS_X.toFixed(1)}), floor(vSprite.z / ${CELLS_X.toFixed(1)}));
        vec4 t = texture2D(uAtlas, (cell + vSprite.xy) / vec2(${CELLS_X.toFixed(1)}, ${CELLS_Y.toFixed(1)}));
        float alpha = vTint.a * t.a * clamp(vAbove, 0.0, 1.0);
        if (alpha < 0.004) discard;
        #ifndef TONE_MAPPING
        // The canvas adds display values, the HDR target of the
        // post-processing linear light: the same falloff of a glow in both
        alpha = mix(alpha, pow(alpha, 2.2), vLight.y);
        #endif
        vec2 flat_ = t.rg * 2.0 - 1.0;
        vec3 n = vec3(flat_.x * vTurn.y - flat_.y * vTurn.x, flat_.x * vTurn.x + flat_.y * vTurn.y, 0.0);
        n.z = sqrt(max(0.0, 1.0 - dot(n.xy, n.xy)));
        // Light wraps around the billows; thin edges glow against the sun
        float lit = clamp(dot(n, vSunView) * 0.62 + 0.38, 0.0, 1.0);
        float through = pow(clamp(-vSunView.z, 0.0, 1.0), 3.0) * t.b * 0.9;
        vec3 light = uAmbient * (0.72 + 0.28 * n.y) + uSunColor * (lit * 0.95 + through) * vLight.x;
        vec3 color = vTint.rgb * mix(light, vec3(1.0), vLight.y);
        gl_FragColor = vec4(color, alpha);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
        #include <fog_fragment>
        // Premultiplied: a glowing sprite adds its light and covers nothing
        gl_FragColor.rgb *= alpha;
        gl_FragColor.a = alpha * (1.0 - vLight.y);
    }
`;

const ambient = new THREE.Color();
const night = new THREE.Color();

/** The pool on screen: one instanced mesh, one draw call, none while the air is clear. */
export class PuffRenderer {
    readonly mesh: THREE.InstancedMesh;
    private readonly attributes: THREE.InstancedBufferAttribute[];
    private warmup = 3;

    constructor(readonly pool: PuffPool, cell: number) {
        const geometry = new THREE.PlaneGeometry(1, 1);
        const attribute = (array: Float32Array) => {
            const a = new THREE.InstancedBufferAttribute(array, 4);
            a.setUsage(THREE.DynamicDrawUsage);
            return a;
        };
        this.attributes = [attribute(pool.center), attribute(pool.tint), attribute(pool.look), attribute(pool.stretch)];
        ['aCenter', 'aTint', 'aLook', 'aStretch'].forEach((name, i) => geometry.setAttribute(name, this.attributes[i]));
        const atlas = new THREE.DataTexture(spriteAtlas(cell), cell * CELLS_X, cell * CELLS_Y, THREE.RGBAFormat);
        atlas.minFilter = THREE.LinearMipmapLinearFilter;
        atlas.magFilter = THREE.LinearFilter;
        atlas.generateMipmaps = true;
        atlas.needsUpdate = true;
        const material = new THREE.ShaderMaterial({
            name: 'puffs',
            // The map's sun and haze by reference, so a map switch reaches them
            uniforms: {
                ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
                uAtlas: { value: atlas },
                uSunDir: WORLD_UNIFORMS.uSunDir,
                uSunColor: WORLD_UNIFORMS.uSunColor,
                uAmbient: { value: ambient },
                uFogColor: WORLD_UNIFORMS.uFogColor,
                uFogSunColor: WORLD_UNIFORMS.uFogSunColor,
                uFogDensity: WORLD_UNIFORMS.uFogDensity,
                uFogHeightFalloff: WORLD_UNIFORMS.uFogHeightFalloff,
                uFogStart: WORLD_UNIFORMS.uFogStart,
                uFogMax: WORLD_UNIFORMS.uFogMax
            },
            vertexShader: VERTEX,
            fragmentShader: FRAGMENT,
            transparent: true,
            depthWrite: false,
            fog: true,
            blending: THREE.CustomBlending,
            blendEquation: THREE.AddEquation,
            blendSrc: THREE.OneFactor,
            blendDst: THREE.OneMinusSrcAlphaFactor
        });
        this.mesh = new THREE.InstancedMesh(geometry, material, pool.size + pool.maxStills);
        this.mesh.name = 'puffs';
        this.mesh.frustumCulled = false;
        this.mesh.castShadow = false;
        this.mesh.receiveShadow = false;
        // After the glass of the cars
        this.mesh.renderOrder = 4;
    }

    /** After the pool's step, before the frame is drawn. */
    update(): void {
        // The first frames draw it empty, so its shader is ready when the
        // first tyre smokes
        this.mesh.visible = this.pool.live + this.pool.stills > 0 || this.warmup > 0;
        if (!this.mesh.visible) return;
        if (this.warmup > 0) this.warmup--;
        // The light of the haze and the sky around
        ambient.copy(WORLD_UNIFORMS.uFogColor.value).multiplyScalar(0.8);
        // At night the haze is black far away, the smoke on the street is
        // not: moonlight, a little greyer for the lamps around
        night.copy(WORLD_UNIFORMS.uSkyLight.value);
        const grey = (night.r + night.g + night.b) / 3;
        ambient.lerp(night.setRGB((night.r + grey) / 2, (night.g + grey) / 2, (night.b + grey) / 2), WORLD_UNIFORMS.uLamps.value);
        for (const attribute of this.attributes) attribute.needsUpdate = true;
    }

    addTo(scene: THREE.Scene): void {
        if (this.mesh.parent !== scene) scene.add(this.mesh);
    }
}

// ---- The game's pool ----

let renderer: PuffRenderer | null = null;

function game(): PuffRenderer {
    if (!renderer) {
        const tier = lightingTier();
        renderer = new PuffRenderer(new PuffPool(PUFF_BUDGET[tier], STILL_BUDGET[tier]), tier === 'desktop' ? 128 : 64);
    }
    if (state.scene) renderer.addTo(state.scene);
    return renderer;
}

/** The game's sprites. */
export function puffPool(): PuffPool {
    return game().pool;
}

/** Moves the sprites on by dt (s). */
export function updatePuffs(dt: number): void {
    const r = game();
    // A light breeze from the sea
    r.pool.step(Math.min(0.1, Math.max(0, dt)), 0.5, 0.25);
    r.update();
}
