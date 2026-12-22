import * as THREE from 'three';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { WORLD_UNIFORMS } from '../../src/client/render/look.js';
import { nearestLamps, NIGHT, NIGHT_UNIFORMS, NightLights, patchNightLights, type HeadlightCar, type StreetLight } from '../../src/client/render/nightLights.js';
import { lanternOf } from '../../src/client/world/streetFurniture.js';

// Street lamps and headlights at night (render/nightLights.ts): which few of
// them are real lights, that none of them pops, and what reaches the shaders.

const chunks = THREE.ShaderChunk as unknown as Record<string, string>;

function street(count: number, spacing = 36): StreetLight[] {
    return Array.from({ length: count }, (_, i) => ({ x: i * spacing, y: 4.8, z: i % 2 ? 9 : -9, height: 4.8 }));
}

function car(x: number, z: number, yaw = 0, visible = true): HeadlightCar {
    const group = new THREE.Group();
    group.position.set(x, 0, z);
    group.rotation.y = yaw;
    group.visible = visible;
    group.updateMatrixWorld();
    return { group, footprint: [2, 4] };
}

function camera(): THREE.PerspectiveCamera {
    const cam = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 1000);
    cam.position.set(4, 6, -12);
    cam.lookAt(0, 1, 0);
    cam.updateMatrixWorld();
    return cam;
}

const frame = (scene: THREE.Scene, cam: THREE.Camera) => scene.onBeforeRender(null as never, scene, cam, null as never, null as never, null as never);

describe('the nearest lamps', () => {
    it('are the nearest ones, in order', () => {
        const lamps = street(40);
        const out: number[] = [], weight = new Float32Array(lamps.length);
        nearestLamps(lamps, 400, 0, 8, out, weight);
        const byDistance = lamps.map((lamp, i) => ({ i, d: Math.hypot(lamp.x - 400, lamp.z) })).sort((a, b) => a.d - b.d);
        expect(out).toEqual(byDistance.slice(0, 8).map(l => l.i));
        nearestLamps([], 0, 0, 8, out, new Float32Array(0));
        expect(out).toEqual([]);
    });

    it('fade in and out as one drives along the street: no lamp jumps', () => {
        const lamps = street(40);
        const out: number[] = [];
        let last: Float32Array | null = null;
        for (let x = 100; x < 1200; x += 0.5) {
            const weight = new Float32Array(lamps.length);
            nearestLamps(lamps, x, 0, 8, out, weight);
            expect(weight[out[0]], `${x}`).toBe(1);
            // Half a meter of driving moves a weight by half a meter of 14
            // (twice that where both ends of the span move)
            last?.forEach((w, i) => expect(Math.abs(w - weight[i]), `lamp ${i} at ${x}`).toBeLessThanOrEqual(1 / 14 + 1e-6));
            last = weight;
        }
    });

    it('keep all their light where there are fewer than fit', () => {
        const out: number[] = [], weight = new Float32Array(3);
        nearestLamps(street(3), 50, 0, 8, out, weight);
        expect([...weight]).toEqual([1, 1, 1]);
    });
});

describe('lights in the shaders', () => {
    beforeAll(() => { expect(patchNightLights('desktop')).toBe(true); });
    afterEach(() => { WORLD_UNIFORMS.uLamps.value = 0; WORLD_UNIFORMS.uShade.value = 1; });

    it('are patched in once, for every lit material, and share one state', () => {
        const patched = chunks.lights_fragment_end;
        expect(patched).toContain('// bulli: night lights');
        expect(patchNightLights('desktop')).toBe(true);
        expect(chunks.lights_fragment_end).toBe(patched);
        for (const name of ['standard', 'physical', 'lambert'] as const) {
            const uniforms = THREE.UniformsUtils.clone(THREE.ShaderLib[name].uniforms) as Record<string, THREE.IUniform>;
            for (const [key, uniform] of Object.entries(NIGHT_UNIFORMS)) expect(uniforms[key].value, `${name} ${key}`).toBe(uniform.value);
        }
        // Declared before the first of the two chunks that read it
        const reflection = chunks.envmap_physical_pars_fragment;
        expect(reflection.indexOf('uniform vec4 bulliNight;')).toBeGreaterThanOrEqual(0);
        expect(reflection.indexOf('uniform vec4 bulliNight;')).toBeLessThan(reflection.indexOf('float bulliSkyWeight('));
        expect(reflection.slice(reflection.indexOf('vec3 getIBLRadiance('))).toContain('bulliSkyWeight( reflectVec.y, roughness )');
        // The arrays are as long as what is uploaded into them
        const length = (name: string) => Number(new RegExp(`${name}\\[ (\\d+) \\]`).exec(chunks.lights_pars_begin)![1]);
        expect(length('bulliLampAt') * 4).toBe(NIGHT_UNIFORMS.bulliLampAt.value.length);
        expect(length('bulliBeamAt') * 4).toBe(NIGHT_UNIFORMS.bulliBeamAt.value.length);
        expect(length('bulliBeamTo') * 3).toBe(NIGHT_UNIFORMS.bulliBeamTo.value.length);
    });

    it('are off by day, whatever is around', () => {
        const scene = new THREE.Scene(), cam = camera();
        const night = new NightLights(scene, 'desktop');
        night.setLamps(street(20));
        night.update(cam, new THREE.Vector3(), [car(0, 0)]);
        frame(scene, cam);
        expect([...NIGHT_UNIFORMS.bulliNight.value.slice(0, 3)]).toEqual([0, 0, 0]);
        for (const mesh of scene.children) expect(mesh.visible).toBe(false);
    });

    it('stand in view space where the lamps are, brighter sky of the shade taken out of mirrors', () => {
        WORLD_UNIFORMS.uLamps.value = 0.5;
        WORLD_UNIFORMS.uShade.value = 4;
        const scene = new THREE.Scene(), cam = camera();
        const night = new NightLights(scene, 'desktop');
        const lamps = street(20);
        night.setLamps(lamps);
        night.update(cam, new THREE.Vector3(), []);
        frame(scene, cam);
        expect([...NIGHT_UNIFORMS.bulliNight.value]).toEqual([0.5, NIGHT.lamps.desktop, 0, 0.25]);
        const seen = new THREE.Vector3().fromArray(NIGHT_UNIFORMS.bulliLampAt.value).applyMatrix4(cam.matrixWorld);
        expect(seen.distanceTo(new THREE.Vector3(lamps[0].x, lamps[0].y, lamps[0].z))).toBeLessThan(1e-4);
        // Every lamp in sight has its glow and its pool of light, all in one
        // draw call; the nearest lamp shines for real and needs no pool
        const sprites = scene.getObjectByName('lamp-sprites') as THREE.Mesh<THREE.InstancedBufferGeometry>;
        expect(sprites.visible).toBe(true);
        expect(sprites.geometry.instanceCount).toBe(20);
        const { aLamp, aLight } = sprites.geometry.attributes;
        expect([aLamp.getX(7), aLamp.getY(7), aLamp.getZ(7)]).toEqual([lamps[7].x, lamps[7].y, lamps[7].z].map(Math.fround));
        expect(aLight.getW(0)).toBe(0);
        expect(aLight.getW(19)).toBeGreaterThan(0);
    });

    it('take the colour out of the dark by moonlight, not while the lamps come on at dusk', () => {
        const chunks = THREE.ShaderChunk as unknown as Record<string, string>;
        // Unlit materials use the chunk as well and must not meet the uniform
        expect(chunks.opaque_fragment.trimStart()).toMatch(/^#ifdef BULLI_NIGHT\n[^]*bulliMoonlit\[ 0 \][^]*#endif/);
        const night = new NightLights(new THREE.Scene(), 'mobile');
        WORLD_UNIFORMS.uLamps.value = 1;
        const moonlit = [0, 0.4, 1].map(share => {
            WORLD_UNIFORMS.uNight.value = share;
            night.update(camera(), new THREE.Vector3(), []);
            return NIGHT_UNIFORMS.bulliMoonlit.value[0];
        });
        expect(moonlit).toEqual([0, 0.4, 1].map(Math.fround));
        // Back to day: off again although nothing else is updated then
        WORLD_UNIFORMS.uLamps.value = WORLD_UNIFORMS.uNight.value = 0;
        night.update(camera(), new THREE.Vector3(), []);
        expect(NIGHT_UNIFORMS.bulliMoonlit.value[0]).toBe(0);
    });

    it('gives the beams to the nearest cars, the own one first, and not to hidden ones', () => {
        WORLD_UNIFORMS.uLamps.value = 1;
        const scene = new THREE.Scene(), cam = camera();
        const night = new NightLights(scene, 'desktop');
        const cars = [car(70, 0), car(20, 0), car(3, 0, 0, false), car(40, 0), car(10, 0), car(0, 0, Math.PI / 2), car(200, 0)];
        night.update(cam, new THREE.Vector3(), cars);
        frame(scene, cam);
        expect(NIGHT_UNIFORMS.bulliNight.value[2]).toBe(NIGHT.beams.desktop);
        const at = (i: number) => new THREE.Vector3().fromArray(NIGHT_UNIFORMS.bulliBeamAt.value, i * 4).applyMatrix4(cam.matrixWorld);
        // The own car looks along +x: its lamps are half a length ahead of it
        expect(at(0).x).toBeCloseTo(2, 1);
        expect(at(0).z).toBeCloseTo(0, 1);
        expect([1, 2, 3].map(i => Math.round(at(i).x))).toEqual([10, 20, 40]);
        const to = new THREE.Vector3().fromArray(NIGHT_UNIFORMS.bulliBeamTo.value).transformDirection(cam.matrixWorld);
        expect(to.x).toBeGreaterThan(0.99);
        // A low beam points a little down
        expect(to.y).toBeLessThan(0);
        expect(to.y).toBeGreaterThan(-0.1);
    });

    it('need nothing on the software tier', () => {
        const scene = new THREE.Scene();
        new NightLights(scene, 'software').update(camera(), new THREE.Vector3(), [car(0, 0)]);
        expect(scene.children).toEqual([]);
    });
});

describe('lanterns of the street furniture', () => {
    it('hang over the road, not over the post', () => {
        // Facing +z the arm reaches along +x; a quarter turn on (+x), along -z
        expect(lanternOf({ kind: 'lamp', x: 10, z: 20, ux: 0, uz: 1 }, 3)).toEqual({ x: 11.05, y: 7.78, z: 20, height: 4.78 });
        const turned = lanternOf({ kind: 'lamp', x: 10, z: 20, ux: 1, uz: 0 }, 0)!;
        expect(turned.x).toBeCloseTo(10, 6);
        expect(turned.z).toBeCloseTo(18.95, 6);
        expect(lanternOf({ kind: 'signal', x: 0, z: 0, ux: 0, uz: 1 }, 0)!.height).toBeGreaterThan(7);
        expect(lanternOf({ kind: 'bench', x: 0, z: 0, ux: 0, uz: 1 }, 0)).toBeNull();
    });
});
