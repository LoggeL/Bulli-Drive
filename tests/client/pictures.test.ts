import { describe, expect, it } from 'vitest';
import { rng } from '../../src/client/world/batch.js';
import { mipChain } from '../../src/client/world/pictures.js';

// Mip levels of the landscape's data textures (src/client/world/pictures.ts)

function picture(width: number, height: number, texel: (x: number, y: number) => number[]): Uint8Array {
    const data = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set(texel(x, y), (y * width + x) * 4);
    return data;
}

describe('the mip chain of a picture', () => {
    it('halves down to one texel, each the mean of the four above it', () => {
        // 4 × 2: the left half 0, 40 / 80, 120 (mean 60), the right half 200
        const levels = mipChain(picture(4, 2, (x, y) => [x < 2 ? x * 40 + y * 80 : 200, 7, x * 10, 255]), 4, 2);
        expect(levels.map(l => [l.width, l.height])).toEqual([[4, 2], [2, 1], [1, 1]]);
        expect([...levels[1].data]).toEqual([60, 7, 5, 255, 200, 7, 25, 255]);
        expect([...levels[2].data]).toEqual([130, 7, 15, 255]);
    });

    it('keeps the share of a cut-out that passes the alpha test, cell by cell', () => {
        // Two cells of 64 × 64: scattered texels (one in five) on the left,
        // nothing on the right. Plain averages would leave about 51 of 255
        // everywhere, below the test of 0.5: the leaves would be gone
        const random = rng(3);
        const data = picture(128, 64, x => [0, x < 64 && random() < 0.2 ? 255 : 0, 0, 0]);
        const levels = mipChain(data, 128, 64, { columns: 2, rows: 1, channel: 1, threshold: 0.5 });
        const share = (l: number, cell: number) => {
            const { data: d, width, height } = levels[l], w = width / 2;
            let passed = 0;
            for (let y = 0; y < height; y++) for (let x = 0; x < w; x++) if (d[(y * width + cell * w + x) * 4 + 1] >= 127.5) passed++;
            return passed / (w * height);
        };
        const full = share(0, 0);
        expect(full).toBeCloseTo(0.2, 1);
        for (const l of [1, 2, 3]) {
            // Texels of the same value pass or fail together, so a few more;
            // on level 1 four fifths of them are 0 or 64 (single texels)
            expect(share(l, 0), `level ${l}`).toBeGreaterThanOrEqual(full - 0.001);
            if (l > 1) expect(share(l, 0), `level ${l}`).toBeLessThan(2 * full + 0.01);
            expect(share(l, 1), `level ${l}`).toBe(0);
        }
    });
});
