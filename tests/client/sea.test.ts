import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { postsAt } from '../../src/client/world/sea.js';
import { seaWaves } from '../../src/client/world/seaGlsl.js';

// The look of the sea that can be reckoned without a GPU
// (src/client/world/sea.ts, seaGlsl.ts)

vi.mock('../../src/client/world/textures.js', async () => {
    const { Texture } = await import('three');
    return { worldTexture: () => new Texture() };
});

describe('the waves', () => {
    it('run in many directions round the wind, in no repeating lengths, and stay gentle', () => {
        for (const lean of [false, true]) {
            const waves = seaWaves(lean);
            // One direction would draw stripes, two a lattice (the
            // rectangular glitter of the old sea)
            const turns = waves.map(w => w.turn);
            expect(new Set(turns).size).toBe(waves.length);
            expect(Math.max(...turns) - Math.min(...turns)).toBeGreaterThan(50);
            expect(Math.max(...turns.map(Math.abs))).toBeLessThan(90);
            // Neighbouring lengths in no simple ratio, so the sum never
            // repeats within the view
            for (const [i, wave] of waves.slice(1).entries()) {
                const ratio = waves[i].length / wave.length;
                expect(Math.abs(ratio - Math.round(ratio)), `${waves[i].length} : ${wave.length}`).toBeGreaterThan(0.04);
            }
            // Mean square slope of a light breeze, about 0.01 to 0.04
            // (Cox and Munk 1954: 0.003 + 0.00512 per m/s of wind)
            const variance = waves.reduce((sum, w) => sum + w.slope * w.slope / 2, 0);
            expect(variance).toBeGreaterThan(0.008);
            expect(variance).toBeLessThan(0.04);
        }
        expect(seaWaves(true).length).toBeLessThan(seaWaves(false).length);
    });
});

describe('the foam round piles', () => {
    const cut = (geometry: THREE.BufferGeometry, level: number) => postsAt(geometry.attributes.position.array, geometry.index!.array, level);

    it('lies where the pile crosses the water, not at its foot', () => {
        // A pile 10 m long, leaning 0.3 m to +x per metre of height, its
        // middle at (2, 5, -1): at y = 8 its axis is 0.9 m further out
        const pile = new THREE.CylinderGeometry(0.4, 0.4, 10, 12);
        const p = pile.attributes.position;
        for (let i = 0; i < p.count; i++) p.setX(i, p.getX(i) + 0.3 * p.getY(i));
        pile.translate(2, 5, -1);
        const [post, ...more] = cut(pile, 8);
        expect(more).toEqual([]);
        expect(post.x).toBeCloseTo(2 + 0.3 * 3, 1);
        expect(post.z).toBeCloseTo(-1, 1);
        expect(post.radius).toBeCloseTo(0.4, 1);
    });

    it('is one collar per pile, and none for what stays above or below the water', () => {
        const parts = [new THREE.BoxGeometry(0.5, 6, 0.5).translate(-3, 0, 0), new THREE.BoxGeometry(0.5, 6, 0.5).translate(3, 0, 0),
            // The deck on them, and a stone on the sea floor
            new THREE.BoxGeometry(8, 0.4, 3).translate(0, 3.2, 0), new THREE.BoxGeometry(1, 1, 1).translate(0, -4, 0)];
        const positions = parts.flatMap(p => [...p.attributes.position.array]);
        let base = 0;
        const index = parts.flatMap(p => {
            const own = [...p.index!.array].map(i => i + base);
            base += p.attributes.position.count;
            return own;
        });
        const posts = postsAt(positions, index, 0).sort((a, b) => a.x - b.x);
        expect(posts.map(p => [p.x, p.z, p.radius])).toEqual([[-3, 0, 0.25], [3, 0, 0.25]]);
    });
});
