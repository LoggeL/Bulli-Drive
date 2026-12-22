import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/client/render/lighting.js', () => ({ lightingTier: () => 'desktop' }));

const { MarkRing, WheelTrail } = await import('../../src/client/effects/tyreMarks.js');

// The ring of tyre marks (effects/tyreMarks.ts). A quad has four vertices:
// left and right of its start, left and right of its end.

const STYLE = { r: 0.3, g: 0.3, b: 0.3, alpha: 0.8 };
const flat = () => 0;
type Ring = InstanceType<typeof MarkRing>;
const vertex = (ring: Ring, slot: number, v: number) => [...ring.position.subarray((slot * 4 + v) * 3, (slot * 4 + v) * 3 + 3)];
const strength = (ring: Ring, slot: number, v: number) => ring.tint[(slot * 4 + v) * 4 + 3];
const close = (actual: number[], expected: number[]) => actual.forEach((value, i) => expect(value).toBeCloseTo(expected[i], 5));

// Rolls a wheel along points in the order given
function roll(ring: Ring, trail: InstanceType<typeof WheelTrail>, points: [number, number][], ground: (x: number, z: number) => number = flat, step = 0.5) {
    for (const [x, z] of points) trail.lay(ring, x, z, 0.2, step, STYLE, 7, ground);
}

describe('WheelTrail', () => {
    it('lays a strip as wide as the tyre along the way, left edge at +x when driving towards +z', () => {
        const ring = new MarkRing(8);
        roll(ring, new WheelTrail(), [[3, 0], [3, 0.6]]);
        expect(ring.used).toBe(1);
        close(vertex(ring, 0, 0), [3.1, 0, 0]);
        close(vertex(ring, 0, 1), [2.9, 0, 0]);
        close(vertex(ring, 0, 2), [3.1, 0, 0.6]);
        close(vertex(ring, 0, 3), [2.9, 0, 0.6]);
    });

    it('stretches the open quad to the wheel every frame and starts the next one after a step', () => {
        const ring = new MarkRing(8);
        roll(ring, new WheelTrail(), [[0, 0], [0, 0.2], [0, 0.4]]);
        expect(ring.used).toBe(1);
        close(vertex(ring, 0, 2), [0.1, 0, 0.4]);
        const more = new MarkRing(8);
        roll(more, new WheelTrail(), [[0, 0], [0, 0.3], [0, 0.6], [0, 0.9]]);
        expect(more.used).toBe(2);
        close(vertex(more, 0, 2), [0.1, 0, 0.6]);
        close(vertex(more, 1, 2), [0.1, 0, 0.9]);
    });

    it('has no gap in a bend: a quad starts with the edge the last one ended with', () => {
        const ring = new MarkRing(8);
        roll(ring, new WheelTrail(), [[0, 0], [0, 1], [0.6, 1.8], [1.6, 1.8]]);
        expect(ring.used).toBe(3);
        for (const slot of [0, 1]) {
            close(vertex(ring, slot + 1, 0), vertex(ring, slot, 2));
            close(vertex(ring, slot + 1, 1), vertex(ring, slot, 3));
        }
    });

    it('lies on the ground with both edges, also across a slope', () => {
        const ring = new MarkRing(8);
        // Rises 1 in 2 along x, 1 in 10 along z
        const slope = (x: number, z: number) => x * 0.5 + z * 0.1;
        roll(ring, new WheelTrail(), [[0, 0], [0, 1]], slope);
        for (let v = 0; v < 4; v++) {
            const [x, y, z] = vertex(ring, 0, v);
            expect(y).toBeCloseTo(slope(x, z), 5);
        }
        expect(vertex(ring, 0, 0)[1]).toBeCloseTo(0.05, 5);
    });

    it('fades in from nothing at its start and has full strength from the first step on', () => {
        const ring = new MarkRing(8);
        roll(ring, new WheelTrail(), [[0, 0], [0, 1], [0, 2]]);
        expect(strength(ring, 0, 0)).toBe(0);
        expect(strength(ring, 0, 2)).toBeCloseTo(0.8, 5);
        expect(strength(ring, 1, 0)).toBeCloseTo(0.8, 5);
    });

    it('ends when the tyre lifts, and begins anew where it comes down', () => {
        const ring = new MarkRing(8), trail = new WheelTrail();
        roll(ring, trail, [[0, 0], [0, 1]]);
        trail.lift();
        roll(ring, trail, [[0, 4], [0, 5]]);
        expect(ring.used).toBe(2);
        close(vertex(ring, 1, 0), [0.1, 0, 4]);
        expect(strength(ring, 1, 0)).toBe(0);
    });

    it('draws no line across the map when the car is put somewhere else', () => {
        const ring = new MarkRing(8), trail = new WheelTrail();
        roll(ring, trail, [[0, 0], [0, 1], [200, 50], [200, 51]]);
        // Longest quad in the ring
        for (let slot = 0; slot < ring.used; slot++) {
            const a = vertex(ring, slot, 0), b = vertex(ring, slot, 2);
            expect(Math.hypot(a[0] - b[0], a[2] - b[2])).toBeLessThan(2);
        }
    });

    it('lays nothing while the wheel stands', () => {
        const ring = new MarkRing(8);
        roll(ring, new WheelTrail(), [[0, 0], [0, 0.01], [0, 0], [0.01, 0]]);
        expect(ring.used).toBe(0);
    });
});

describe('MarkRing', () => {
    it('overwrites the oldest quad once it is full', () => {
        const ring = new MarkRing(3);
        roll(ring, new WheelTrail(), [[0, 0], [0, 1], [0, 2], [0, 3], [0, 4], [0, 5]]);
        expect(ring.used).toBe(3);
        // Five metres in three quads: 3-4 took the place of 0-1, 4-5 that of 1-2
        expect(vertex(ring, 0, 2)[2]).toBeCloseTo(4, 5);
        expect(vertex(ring, 1, 2)[2]).toBeCloseTo(5, 5);
        expect(vertex(ring, 2, 2)[2]).toBeCloseTo(3, 5);
    });

    it('reports the quads changed since the last upload', () => {
        const ring = new MarkRing(8), trail = new WheelTrail();
        expect(ring.dirtyFrom).toBeGreaterThan(ring.dirtyTo);
        roll(ring, trail, [[0, 0], [0, 1], [0, 2], [0, 3]]);
        expect([ring.dirtyFrom, ring.dirtyTo]).toEqual([0, 2]);
        ring.clean();
        expect(ring.dirtyFrom).toBeGreaterThan(ring.dirtyTo);
        roll(ring, trail, [[0, 4]]);
        expect([ring.dirtyFrom, ring.dirtyTo]).toEqual([3, 3]);
    });

    it('carries the time a stretch was laid, for the fading', () => {
        const ring = new MarkRing(8), trail = new WheelTrail();
        trail.lay(ring, 0, 0, 0.2, 0.5, STYLE, 10, flat);
        trail.lay(ring, 0, 1, 0.2, 0.5, STYLE, 11.5, flat);
        // aMark: across, along, time
        expect(ring.mark[2]).toBe(11.5);
        expect(ring.mark[2 * 3 + 1]).toBeCloseTo(1, 5);
    });
});
