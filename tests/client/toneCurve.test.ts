import { describe, expect, it } from 'vitest';
import { onScreen } from './toneCurve.js';

// Light of sunlit grounds in Bulli Bay in the afternoon (linear, before the exposure)
const CONCRETE = [0.449, 0.43, 0.406], SAND = [0.503, 0.425, 0.327], DRY_GRASS = [0.34, 0.281, 0.162], ASPHALT = [0.131, 0.127, 0.122];
const CLOUD = [0.75, 0.78, 0.81];
const brightness = (rgb: number[]) => (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]);

describe('the tone curve', () => {
    it('keeps bright grounds apart instead of squeezing them into one tone', () => {
        const grass = brightness(onScreen(DRY_GRASS));
        for (const ground of [CONCRETE, SAND]) expect(brightness(onScreen(ground)) - grass).toBeGreaterThan(26);
        // and leaves something above the sand for the clouds
        expect(brightness(onScreen(CLOUD)) - brightness(onScreen(SAND))).toBeGreaterThan(20);
        expect(Math.max(...onScreen(CLOUD))).toBeLessThan(250);
    });

    it('leaves grey asphalt grey and in the middle of the range', () => {
        const [r, g, b] = onScreen(ASPHALT);
        expect(Math.max(r, g, b) - Math.min(r, g, b)).toBeLessThanOrEqual(6);
        expect(brightness([r, g, b])).toBeGreaterThan(95);
        expect(brightness([r, g, b])).toBeLessThan(130);
    });
});
