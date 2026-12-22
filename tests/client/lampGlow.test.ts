import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { drawLampGlow, lampFacing } from '../../src/client/effects/lampGlow.js';
import { createPuff, PuffPool } from '../../src/client/effects/puffs.js';
import { CarLamps } from '../../src/client/vehicle/carLamps.js';
import type { CarModel } from '../../src/client/vehicle/CarModel.js';

// The glow of the rear lamps (effects/lampGlow.ts) in the sprite pool.

const SIZE = 4;
// A car at the origin heading +z, lamps 0.6 m to each side at z = -2
function car(lit: Partial<Record<'brake' | 'reverse' | 'left' | 'right', number>>): CarModel {
    return {
        lamps: Object.assign(new CarLamps(), lit),
        group: { visible: true }, bodyGroup: { visible: true },
        rearLamp(side: number, at: THREE.Vector3, outward: THREE.Vector3) {
            at.set(0.6 * side, 0.7, -2);
            outward.set(0, 0, -1);
            return true;
        }
    } as unknown as CarModel;
}
const glows = (pool: PuffPool) => Array.from({ length: pool.stills }, (_, i) => {
    const k = (SIZE + i) * 4;
    return {
        x: pool.center[k], z: pool.center[k + 2], size: pool.center[k + 3],
        color: [...pool.tint.slice(k, k + 3)], alpha: pool.tint[k + 3]
    };
});
const BEHIND = new THREE.Vector3(0, 2, -12);

describe('drawLampGlow', () => {
    it('lights both red lamps of a braking car behind it, none in front of it', () => {
        const pool = new PuffPool(SIZE, 8);
        drawLampGlow(pool, [car({ brake: 1 })], BEHIND);
        const seen = glows(pool);
        // x > 0 is the left side of a car heading +z
        expect(seen.map(glow => Math.sign(glow.x))).toEqual([1, -1]);
        for (const { color, alpha, z } of seen) {
            expect(color[0]).toBeGreaterThan(color[1] * 5);
            // Clearly seen, yet the paint behind it too
            expect(alpha).toBeGreaterThan(0.3);
            // In front of the lamp, towards the camera
            expect(z).toBeLessThan(-2.05);
            expect(z).toBeGreaterThan(-2.3);
        }
        drawLampGlow(pool, [car({ brake: 1 })], new THREE.Vector3(0, 2, 12));
        expect(pool.stills).toBe(0);
    });

    it('is white in reverse and amber on the side of the turn', () => {
        const pool = new PuffPool(SIZE, 8);
        drawLampGlow(pool, [car({ reverse: 1 })], BEHIND);
        for (const { color } of glows(pool)) expect(Math.min(...color)).toBeGreaterThan(0.7);
        drawLampGlow(pool, [car({ right: 1 })], BEHIND);
        const turn = glows(pool);
        expect(turn).toHaveLength(1);
        expect(turn[0].x).toBeLessThan(0);
        expect(turn[0].color[0]).toBeGreaterThan(turn[0].color[1] * 1.5);
        expect(turn[0].color[1]).toBeGreaterThan(turn[0].color[2] * 3);
    });

    it('is larger from afar and gone at the end of its range', () => {
        const at = (distance: number) => {
            const pool = new PuffPool(SIZE, 8);
            drawLampGlow(pool, [car({ brake: 1 })], new THREE.Vector3(0, 0.7, -2 - distance));
            return glows(pool)[0];
        };
        expect(at(100).size).toBeGreaterThan(at(10).size * 1.8);
        expect(at(160).alpha).toBeLessThan(at(100).alpha / 2);
        expect(at(180)).toBeUndefined();
    });

    it('leaves out dark and hidden cars and stops at the end of its places, clear of the smoke', () => {
        const pool = new PuffPool(SIZE, 3);
        const hidden = car({ brake: 1 });
        hidden.group.visible = false;
        drawLampGlow(pool, [car({}), hidden], BEHIND);
        expect(pool.stills).toBe(0);
        const puff = createPuff();
        for (let i = 0; i < SIZE; i++) pool.add(puff);
        const smoke = pool.center.slice(0, SIZE * 4);
        drawLampGlow(pool, [car({ brake: 1 }), car({ brake: 1 })], BEHIND);
        expect(pool.stills).toBe(3);
        expect(pool.center.slice(0, SIZE * 4)).toEqual(smoke);
        // The next frame without a lit lamp leaves nothing behind
        drawLampGlow(pool, [], BEHIND);
        expect([...pool.tint.slice(SIZE * 4)].every(value => value === 0)).toBe(true);
    });

    it('fades to the side', () => {
        expect(lampFacing(1)).toBe(1);
        expect(lampFacing(0.5)).toBeCloseTo(0.575, 6);
        expect(lampFacing(0)).toBe(0);
        expect(lampFacing(-1)).toBe(0);
    });
});
