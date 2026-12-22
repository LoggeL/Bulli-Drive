import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/client/render/lighting.js', () => ({ lightingTier: () => 'desktop' }));

const { createPuff, PuffPool, resetPuff, SPRITE, spriteAtlas } = await import('../../src/client/effects/puffs.js');

// The sprite pool (effects/puffs.ts): how a sprite moves, grows and fades,
// and that the pool never grows

const puff = createPuff();
function pool(size: number, set: Partial<typeof puff>) {
    const p = new PuffPool(size);
    p.add(Object.assign(resetPuff(puff), { ground: -100 }, set));
    return p;
}
const run = (p: InstanceType<typeof PuffPool>, seconds: number, steps: number, wind: [number, number] = [0, 0]) => {
    for (let i = 0; i < steps; i++) p.step(seconds / steps, ...wind);
};
// The pool fills from its end
const last = (p: InstanceType<typeof PuffPool>, array: Float32Array, k: number) => array[(p.size - 1) * 4 + k];

describe('PuffPool', () => {
    it('slows a sprite down like drag does: v0/k (1 - e^-kt) of way', () => {
        const p = pool(4, { vx: 6, drag: 2, life: 10, sprite: SPRITE.dot });
        run(p, 1, 400);
        expect(last(p, p.center, 0)).toBeCloseTo(6 / 2 * (1 - Math.exp(-2)), 1);
    });

    it('carries slow sprites along with the wind', () => {
        const p = pool(4, { drag: 3, life: 20, sprite: SPRITE.dot });
        run(p, 5, 300, [2, -1]);
        // After the start it drifts at the wind's speed: 5 s minus 1/k
        expect(last(p, p.center, 0)).toBeCloseTo(2 * (5 - 1 / 3), 1);
        expect(last(p, p.center, 2)).toBeCloseTo(-(5 - 1 / 3), 1);
    });

    it('lets a spark fall and jump off the ground, lower each time', () => {
        const p = pool(4, { y: 1, vy: 0, drag: 0, gravity: 9.8, ground: 0, bounce: 0.5, life: 10, sprite: SPRITE.dot });
        let landed = false, top = 0;
        for (let i = 0; i < 600; i++) {
            p.step(1 / 600);
            const y = last(p, p.center, 1);
            expect(y).toBeGreaterThanOrEqual(0);
            if (y < 0.01) landed = true;
            else if (landed) top = Math.max(top, y);
        }
        // Falls 1 m, comes back up to bounce² of it
        expect(landed).toBe(true);
        expect(top).toBeCloseTo(0.25, 1);
    });

    it('keeps a growing cloud on the ground, also on a slope it drifts up', () => {
        const p = pool(4, { y: 0.1, ground: 0, size: 0.5, endSize: 3, life: 2, vx: 2, drag: 0, slopeX: 0.5, sprite: SPRITE.cloudA });
        run(p, 1, 60);
        const size = last(p, p.center, 3), y = last(p, p.center, 1);
        expect(last(p, p.center, 0)).toBeCloseTo(2, 3);
        // The ground has risen by 1 m under it
        expect(last(p, p.stretch, 3)).toBeCloseTo(1, 3);
        expect(y - 1).toBeGreaterThan(size * 0.25);
        expect(y - 1).toBeLessThan(size * 0.5);
    });

    it('grows from its first to its last size and is gone at the end of its life', () => {
        const p = pool(4, { size: 1, endSize: 4, life: 1, alpha: 0.6, fadeIn: 0, sprite: SPRITE.cloudA });
        expect(last(p, p.center, 3)).toBeCloseTo(1, 5);
        expect(last(p, p.tint, 3)).toBeCloseTo(0.6, 5);
        let size = 1, alpha = 0.6;
        for (let i = 0; i < 9; i++) {
            p.step(0.1);
            expect(last(p, p.center, 3)).toBeGreaterThan(size);
            expect(last(p, p.tint, 3)).toBeLessThan(alpha);
            size = last(p, p.center, 3);
            alpha = last(p, p.tint, 3);
        }
        expect(p.live).toBe(1);
        expect(size).toBeGreaterThan(3.5);
        expect(alpha).toBeLessThan(0.06);
        p.step(0.11);
        expect(p.live).toBe(0);
        expect(last(p, p.center, 3)).toBe(0);
    });

    it('puts a new sprite in the place of the oldest one when it is full', () => {
        const p = new PuffPool(3);
        for (let i = 1; i <= 4; i++) p.add(Object.assign(resetPuff(puff), { x: i * 10, life: 5, drag: 0, sprite: SPRITE.dot }));
        p.step(0.01);
        expect(p.live).toBe(3);
        const xs = [0, 1, 2].map(i => p.center[i * 4]).sort((a, b) => a - b);
        expect(xs).toEqual([20, 30, 40]);
    });
});

describe('spriteAtlas', () => {
    it('ends every sprite before its cell does, so nothing shows a square edge', () => {
        const cell = 32, data = spriteAtlas(cell), width = cell * 4;
        const alpha = (x: number, y: number) => data[(y * width + x) * 4 + 3];
        for (let sprite = 0; sprite < 6; sprite++) {
            const x0 = (sprite % 4) * cell, y0 = Math.floor(sprite / 4) * cell;
            let most = 0;
            for (let i = 0; i < cell; i++) {
                for (const edge of [alpha(x0 + i, y0), alpha(x0 + i, y0 + cell - 1), alpha(x0, y0 + i), alpha(x0 + cell - 1, y0 + i)]) {
                    expect(edge).toBeLessThan(6);
                }
                for (let j = 0; j < cell; j++) most = Math.max(most, alpha(x0 + i, y0 + j));
            }
            expect(most, `sprite ${sprite}`).toBeGreaterThan(150);
        }
    });
});
