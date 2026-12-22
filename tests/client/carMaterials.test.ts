import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { carPaintColor, cloneCarMaterial, lampUniformsOf, LENS, patchCarMaterial } from '../../src/client/assets/carMaterials.js';
import { WORLD_UNIFORMS } from '../../src/client/render/look.js';
import { onScreen } from './toneCurve.js';

// The per-car material copies of the GLB cars (assets/carMaterials.ts): the
// shader patches survive the clone (three.js drops onBeforeCompile there),
// every clone gets its own lamp uniforms and shares the program key, and the
// player colour is turned into a paint.

function atlas(name = 'bulli_atlas'): THREE.MeshStandardMaterial {
    return new THREE.MeshStandardMaterial({ name, emissive: 0xffffff });
}

function compile(material: THREE.Material): { vertexShader: string; fragmentShader: string; uniforms: Record<string, THREE.IUniform> } {
    const shader = {
        vertexShader: '#include <common>\n#include <project_vertex>',
        fragmentShader: '#include <common>\n#include <emissivemap_fragment>\n#include <opaque_fragment>',
        uniforms: {} as Record<string, THREE.IUniform>
    };
    material.onBeforeCompile(shader as never, null as never);
    return shader;
}

describe('car materials', () => {
    it('patches the atlas with lamp uniforms and keeps the patch on clones', () => {
        const template = atlas();
        patchCarMaterial(template);
        const a = cloneCarMaterial(template);
        const b = cloneCarMaterial(template);
        const lampsA = lampUniformsOf(a)!;
        const lampsB = lampUniformsOf(b)!;
        expect(lampsA).not.toBeNull();
        expect(lampsA).not.toBe(lampsB);
        expect(lampsA).not.toBe(lampUniformsOf(template));

        // Same program for all clones, their own uniform values
        expect(a.customProgramCacheKey()).toBe(template.customProgramCacheKey());
        const shader = compile(a);
        expect(shader.fragmentShader).toContain('uLamps');
        expect(shader.vertexShader).toContain('vCarSide');
        expect(shader.uniforms.uLamps).toBe(lampsA.lamps);
        lampsA.lamps.value.set(1, 0, 1);
        expect(lampsB.lamps.value.toArray()).toEqual([0, 0, 0]);
    });

    it('recognises the LOD2 atlas and gives paint no lamps', () => {
        const lod2 = atlas('bulli_atlas_lod2');
        patchCarMaterial(lod2);
        expect(lampUniformsOf(lod2)).not.toBeNull();
        const paint = new THREE.MeshPhysicalMaterial({ name: 'paint_primary' });
        patchCarMaterial(paint);
        expect(lampUniformsOf(paint)).toBeNull();
        // Patched too since it mirrors the surroundings: still one program
        // for all cars, but not the one of an unpatched paint
        expect(cloneCarMaterial(paint).customProgramCacheKey()).toBe(paint.customProgramCacheKey());
        expect(paint.customProgramCacheKey()).not.toBe(new THREE.MeshPhysicalMaterial().customProgramCacheKey());
    });

    it('shows a red brake light and an amber indicator on the screen', () => {
        const lit = ({ color, max }: { color: readonly number[]; max: number }) => onScreen(color.map(c => c * max));
        const [r, g, b] = lit(LENS.tail);
        // As bright as red gets, and neither orange nor pink. The tone curve
        // makes (230, 60, 41) of plain sRGB red at this brightness
        expect(r).toBeGreaterThan(225);
        expect(g).toBeLessThan(35);
        expect(b).toBeLessThan(35);
        const turn = lit(LENS.turn);
        expect(turn[0]).toBeGreaterThan(240);
        expect(turn[1]).toBeGreaterThan(90);
        expect(turn[1]).toBeLessThan(170);
        expect(turn[2]).toBeLessThan(80);
    });

    it('mirrors the surroundings in lacquer, chrome and glass', () => {
        for (const name of ['paint_primary', 'bulli_atlas', 'glass']) {
            const material = new THREE.MeshPhysicalMaterial({ name });
            patchCarMaterial(material);
            const shader = {
                vertexShader: THREE.ShaderLib.physical.vertexShader,
                fragmentShader: THREE.ShaderLib.physical.fragmentShader,
                uniforms: {} as Record<string, THREE.IUniform>
            };
            material.onBeforeCompile(shader as never, null as never);
            const f = shader.fragmentShader;
            // In the radiance read of the installed three.js, after the
            // function was declared; the light from all sides stays as it is
            const radiance = f.slice(f.indexOf('vec3 getIBLRadiance('));
            expect(f.indexOf('vec3 carMirror('), name).toBeGreaterThanOrEqual(0);
            expect(f.indexOf('vec3 carMirror('), name).toBeLessThan(f.indexOf('vec3 getIBLRadiance('));
            expect(radiance.slice(0, radiance.indexOf('#endif')), name).toContain('return carMirror( envMapColor.rgb, reflectVec, roughness ) *');
            expect(f, name).toContain('return PI * envMapColor.rgb * envMapIntensity;');
            expect(f.indexOf('uniform vec4 bulliNight;'), name).toBeGreaterThanOrEqual(0);
            expect(f.indexOf('uniform vec4 bulliNight;'), name).toBeLessThan(f.indexOf('vec3 carMirror('));
            expect(shader.uniforms.uNoise, name).toBe(WORLD_UNIFORMS.uNoise);
        }
    });

    it('discards the baked ground blob of the glass and adds the Fresnel alpha', () => {
        const glass = new THREE.MeshStandardMaterial({ name: 'glass', transparent: true });
        patchCarMaterial(glass);
        const shader = compile(cloneCarMaterial(glass));
        expect(shader.fragmentShader).toContain('vMapUv.x >= 0.5 ) discard');
        expect(shader.fragmentShader).toContain('fresnelGlass');
    });

    it('turns any player colour into a car paint with the same hue', () => {
        const hsl = { h: 0, s: 0, l: 0 };
        for (const hex of [0x00ff00, 0xff00ff, 0x000000, 0xffffff, 0x4caf50, 0x123456]) {
            const paint = carPaintColor(hex);
            paint.getHSL(hsl, THREE.SRGBColorSpace);
            expect(hsl.s).toBeLessThanOrEqual(0.58 + 1e-4);
            expect(hsl.l).toBeGreaterThanOrEqual(0.2 - 1e-4);
            expect(hsl.l).toBeLessThanOrEqual(0.62 + 1e-4);
            const source = new THREE.Color().setHex(hex, THREE.SRGBColorSpace).getHSL({ h: 0, s: 0, l: 0 }, THREE.SRGBColorSpace);
            if (source.s > 0.05) expect(hsl.h).toBeCloseTo(source.h, 2);
        }
    });

    it('paints the palette colours of the menu as they are', () => {
        // Sea Green and Anthracite (docs/ui.md 5): the anthracite would be
        // lifted to lightness 0.2 by the paint range, it stays at #2A2C2E
        for (const hex of [0x5E8C7A, 0x2A2C2E, 0xE6DFCC]) {
            expect(carPaintColor(hex).getHex(THREE.SRGBColorSpace)).toBe(hex);
        }
        // One step off the palette is mapped like before (the key art's old code)
        expect(carPaintColor(0x85B5A2).getHex(THREE.SRGBColorSpace)).not.toBe(0x85B5A2);
    });
});
