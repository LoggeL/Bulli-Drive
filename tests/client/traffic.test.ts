import { describe, expect, it } from 'vitest';
import { signalOffset } from '../../src/client/effects/worldShaders.js';
import { nearestShown } from '../../src/client/net/trafficCars.js';
import { signalPhase } from '../../src/shared/traffic/signals.js';

describe('traffic on the phone tier', () => {
    it('shows the nearest cars only, none beyond the range', () => {
        expect(nearestShown([90, 20, 400, 60, 30], 3, 170)).toEqual([false, true, false, true, true]);
        expect(nearestShown([200, 20, 171], 3, 170)).toEqual([false, true, false]);
        // Two at the same distance: still only as many as allowed
        expect(nearestShown([50, 50, 50], 2, 170)).toEqual([true, true, false]);
        expect(nearestShown([], 5, 170)).toEqual([]);
    });
});

describe('the lights on the client', () => {
    it('show the phase the server is in, whatever the page\'s own clock says', () => {
        for (const [local, server] of [[3, 1000], [812.4, 7], [55, 55], [0, 39.9]]) {
            const offset = signalOffset(0, local, server);
            expect(offset).toBeGreaterThanOrEqual(0);
            for (let t = 0; t < 40; t += 3.3) {
                // Within the slack around a change the two may differ
                const phases = [-0.5, 0, 0.5].map(d => signalPhase(server + t + d, 0));
                expect(phases).toContain(signalPhase(local + offset + t, 0));
            }
        }
    });

    it('leave the clock alone while it fits, also where the cycle wraps', () => {
        const offset = signalOffset(0, 100, 517);
        expect(signalOffset(offset, 130.3, 547)).toBe(offset);
        expect(signalOffset(offset, 130, 547.3)).toBe(offset);
        // Another room, another clock
        expect(signalOffset(offset, 130, 560)).not.toBe(offset);
        // 39.9 s and 0.1 s are 0.2 s apart
        expect(signalOffset(39.9, 0, 40.1)).toBe(39.9);
    });
});
