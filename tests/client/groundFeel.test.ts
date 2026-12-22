import { describe, expect, it } from 'vitest';
import { roughness } from '../../src/client/vehicle/groundFeel.js';
import { SURFACE } from '../../src/shared/map/types.js';
import type { WheelContact } from '../../src/shared/sim/types.js';

// How rough the ground under the wheels feels (vehicle/groundFeel.ts)

const wheel = (surface: number, contact = true) => ({ contact, surface }) as WheelContact;
const on = (...surfaces: number[]) => surfaces.map(surface => wheel(surface));
const all = (surface: number) => on(surface, surface, surface, surface);

describe('roughness', () => {
    it('grows with the speed, and is none on asphalt or standing', () => {
        expect(roughness(all(SURFACE.asphalt), 40)).toBe(0);
        expect(roughness(all(SURFACE.rock), 0)).toBe(0);
        expect(roughness(all(SURFACE.rock), 11)).toBeCloseTo(roughness(all(SURFACE.rock), 40) / 2, 9);
        for (const surface of Object.values(SURFACE)) {
            expect(roughness(all(surface), 40)).toBeGreaterThanOrEqual(0);
            expect(roughness(all(surface), 40)).toBeLessThanOrEqual(1);
        }
    });

    it('counts the wheels that touch it', () => {
        const { asphalt, gravel } = SURFACE;
        const full = roughness(all(gravel), 40);
        expect(full).toBeGreaterThan(0.3);
        // Two wheels beside the road
        expect(roughness(on(gravel, asphalt, gravel, asphalt), 40)).toBeCloseTo(full / 2, 9);
        // In the air
        expect(roughness([gravel, gravel, gravel, gravel].map(s => wheel(s, false)), 40)).toBe(0);
        expect(roughness([wheel(-1, false), ...on(gravel, gravel, gravel)], 40)).toBeCloseTo(full * 0.75, 9);
    });
});
