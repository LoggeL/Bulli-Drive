import { describe, expect, it } from 'vitest';
import { createGroundWorld } from '../../src/shared/sim/scenarios.js';
import type { ColliderInput } from '../../src/shared/world/colliders.js';
import { sightLine } from '../../src/client/camera/occlusion.js';

// Sight lines through the colliders on flat ground (camera/occlusion.ts):
// 1 = free, else the share of the way to the first solid thing

const world = (...colliders: ColliderInput[]) => createGroundWorld(() => 0, colliders);
// Ten metres along +z from the origin, 1 m up
const along = (w: ReturnType<typeof world>, pad = 0) => sightLine(w, 0, 1, 0, 0, 1, 10, pad);

describe('sightLine', () => {
    it('ends at the near wall of a house', () => {
        expect(along(world())).toBe(1);
        expect(along(world({ kind: 'box', x: 0, z: 7, hw: 3, hd: 2, top: 8 }))).toBeCloseTo(0.5, 6);
        // Beside the line
        expect(along(world({ kind: 'box', x: 5, z: 7, hw: 3, hd: 2, top: 8 }))).toBe(1);
        // Behind its end
        expect(along(world({ kind: 'box', x: 0, z: 13, hw: 3, hd: 2, top: 8 }))).toBe(1);
    });

    it('ends at the nearest of several, in any order', () => {
        const far: ColliderInput = { kind: 'box', x: 0, z: 9, hw: 3, hd: 1, top: 8 };
        const near: ColliderInput = { kind: 'circle', x: 0, z: 5, r: 2, top: 8 };
        expect(along(world(far, near))).toBeCloseTo(0.3, 6);
        expect(along(world(near, far))).toBeCloseTo(0.3, 6);
    });

    it('takes a turned house at its angle', () => {
        // A square of 4 m turned by 45°: its corner points at the line's start
        const turned = world({ kind: 'obox', x: 0, z: 8, hw: 2, hd: 2, ux: Math.SQRT1_2, uz: Math.SQRT1_2, top: 8 });
        expect(along(turned)).toBeCloseTo((8 - 2 * Math.SQRT2) / 10, 6);
        // A long one across: only its thin side is in the way
        const across = world({ kind: 'obox', x: 6, z: 5, hw: 0.5, hd: 7, ux: 1, uz: 0, top: 8 });
        expect(along(across)).toBeCloseTo(0.45, 6);
    });

    it('ends at a wall given as a segment, at its thickness', () => {
        expect(along(world({ kind: 'segment', ax: -5, az: 6, bx: 5, bz: 6, r: 0.5, top: 3 }))).toBeCloseTo(0.55, 6);
        // The line passes 0.3 m beside its end
        expect(along(world({ kind: 'segment', ax: -5, az: 6, bx: -0.3, bz: 6, r: 0.5, top: 3 }))).toBeLessThan(1);
        expect(along(world({ kind: 'segment', ax: -5, az: 6, bx: -0.6, bz: 6, r: 0.5, top: 3 }))).toBe(1);
    });

    it('keeps the radius of the ray away from it', () => {
        expect(along(world({ kind: 'box', x: 0, z: 7, hw: 3, hd: 2, top: 8 }), 0.5)).toBeCloseTo(0.45, 6);
    });

    it('goes over a roof and down behind it only when the line does', () => {
        const house = world({ kind: 'box', x: 0, z: 5, hw: 3, hd: 1, top: 4 });
        // From above the roof down to the ground behind the house: at z = 6
        // the line is at 10 - 6 = 4 m, exactly the edge; a steeper one hits the roof
        expect(sightLine(house, 0, 10.2, 0, 0, 0.2, 10)).toBe(1);
        expect(sightLine(house, 0, 8, 0, 0, -2, 10)).toBeCloseTo(0.4, 6);
        // Rising out of the street over the house
        expect(sightLine(house, 0, 1, 0, 0, 11, 10)).toBe(1);
    });

    it('sees past palms, lamp posts and rails', () => {
        expect(along(world({ kind: 'circle', x: 0, z: 5, r: 0.4, top: 12 }))).toBe(1);
        expect(along(world({ kind: 'segment', ax: -5, az: 6, bx: 5, bz: 6, r: 0.2, top: 1.05 }))).toBe(1);
    });

    it('does not count what the start itself stands in', () => {
        expect(along(world({ kind: 'box', x: 0, z: 0, hw: 2, hd: 2, top: 8 }))).toBe(1);
    });
});
