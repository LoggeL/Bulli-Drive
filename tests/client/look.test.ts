import { describe, expect, it } from 'vitest';
import { SUN_DIRECTION } from '../../src/client/render/look.js';

// The sun of the client's look before any map is applied: Bulli Bay at its
// fixed hour (registry.ts: 34° north, declination 4°, clock 15). It used to
// be the evening sun of map.json at 17°; the light now follows the time of
// day (shared/map/daylight.ts), which gives every map its own sun path.

describe('the sun of the look', () => {
    it('stands where the sun path puts it at three in the afternoon', () => {
        // By hand: the sun sets at the hour angle acos(-tan 34° tan 4°)
        // = 92.704°, half of it is 46.352°.
        // up    = sin 34° sin 4° + cos 34° cos 4° cos 46.352° = 0.60980
        // west  = cos 4° sin 46.352° = 0.72178
        // south = sin 34° cos 4° cos 46.352° - cos 34° sin 4° = 0.32723
        // (+x is east, +z is south)
        expect(SUN_DIRECTION.x).toBeCloseTo(-0.7218, 3);
        expect(SUN_DIRECTION.y).toBeCloseTo(0.6098, 3);
        expect(SUN_DIRECTION.z).toBeCloseTo(0.3272, 3);
    });
});
