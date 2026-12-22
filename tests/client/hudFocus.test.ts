import { describe, expect, it } from 'vitest';
import { HudFocus } from '../../src/client/ui/hudFocus.js';

// When the HUD steps back while driving (ui/hudFocus.ts): a drive as a list
// of [seconds, km/h], 60 frames a second, and the times it switched.

function drive(...legs: Array<[number, number]>): Array<[boolean, number]> {
    const focus = new HudFocus();
    const switches: Array<[boolean, number]> = [];
    let frame = 0;
    for (const [seconds, kmh] of legs) {
        for (let i = 0; i < seconds * 60; i++, frame++) {
            if (focus.update(kmh, frame * 1000 / 60)) switches.push([focus.rolling, Math.round(frame / 60 * 10) / 10]);
        }
    }
    return switches;
}

describe('the HUD while driving', () => {
    it('steps back a while after the car got going, and is back soon after it stopped', () => {
        expect(drive([1, 0], [6, 80], [4, 0])).toEqual([[true, 3.5], [false, 8]]);
    });

    it('stays as it is while manoeuvring, in a short burst and in a slow turn', () => {
        expect(drive([20, 15])).toEqual([]);
        expect(drive([2, 60], [1, 10], [2, 60], [1, 0])).toEqual([]);
        // Under way: a hairpin, and a crash the car drives out of at once
        expect(drive([4, 90], [3, 12], [0.8, 0], [3, 40])).toEqual([[true, 2.5]]);
    });
});
