import { describe, expect, it } from 'vitest';
import {
    ENGINE_VOICES, HIT_NAMES, PLANKS_PER_LOOP, SYNTH_RATE, engineLoop, gritLoop, hitSound, planksLoop, rushLoop, scrapeLoop, squealLoop
} from '../../src/client/effects/synth.js';

// The computed sounds (effects/synth.ts): the engine fires at the right
// moments, the loops close without a click, the hits begin and end in silence.

// Strength of a frequency (Hz) in the samples
function tone(data: Float32Array, frequency: number): number {
    let re = 0, im = 0;
    const w = 2 * Math.PI * frequency / SYNTH_RATE;
    for (let i = 0; i < data.length; i++) {
        re += data[i] * Math.cos(w * i);
        im += data[i] * Math.sin(w * i);
    }
    return Math.hypot(re, im) / data.length;
}

const loops: [string, () => Float32Array][] = [
    ['rush', rushLoop], ['grit', gritLoop], ['planks', planksLoop], ['squeal', squealLoop], ['scrape', scrapeLoop],
    ['engine idling', () => engineLoop(ENGINE_VOICES.bulli, 900, false, 5000)],
    ['engine pulling', () => engineLoop(ENGINE_VOICES.jeep, 3200, true, 5200)]
];

describe('the engine', () => {
    it('fires twice per turn, and unevenly like a flat four', () => {
        for (const rpm of [900, 3000]) {
            const data = engineLoop(ENGINE_VOICES.bulli, rpm, true, 5000);
            // Four strokes: four cylinders fire within two turns
            const firing = rpm / 60 * 2;
            // Between the orders of a cycle (rpm / 120) there is next to
            // nothing: three whole waves per loop more than the firing
            const between = tone(data, firing + 3 * SYNTH_RATE / data.length);
            expect(tone(data, firing), `${rpm} rpm`).toBeGreaterThan(between * 20);
            // The putter: the uneven pairs of cylinders, once per turn
            expect(tone(data, firing / 2), `${rpm} rpm`).toBeGreaterThan(between * 5);
        }
        const share = (id: 'jeep' | 'sport') => {
            const data = engineLoop(ENGINE_VOICES[id], 3000, true, 6000);
            return tone(data, 50) / tone(data, 100);
        };
        // The tuned one runs rounder than the open one
        expect(share('sport')).toBeLessThan(share('jeep'));
    });

    it('sounds brighter under load than dragged along', () => {
        // Share of the notes between 400 and 1200 Hz against those below 250
        const bright = (load: boolean) => {
            const data = engineLoop(ENGINE_VOICES.bulli, 1800, load, 5000);
            let high = 0, low = 0;
            for (let order = 1; order <= 80; order++) {
                const f = order * 15, level = tone(data, f) ** 2;
                if (f < 250) low += level;
                else if (f > 400) high += level;
            }
            return high / low;
        };
        expect(bright(true)).toBeGreaterThan(bright(false) * 1.3);
    });
});

describe('every loop', () => {
    it.each(loops)('%s ends where it begins, within the levels', (_name, make) => {
        const data = make();
        expect(data.length).toBeGreaterThan(SYNTH_RATE * 0.5);
        let largest = 0, peak = 0, sum = 0;
        for (let i = 0; i < data.length; i++) {
            if (i > 0) largest = Math.max(largest, Math.abs(data[i] - data[i - 1]));
            peak = Math.max(peak, Math.abs(data[i]));
            sum += data[i];
        }
        // The step across the seam is one like any other
        expect(Math.abs(data[0] - data[data.length - 1])).toBeLessThan(largest);
        // The course across it too: no kink against the way it goes on
        const n = data.length;
        const second = (i: number) => Math.abs(data[(i + 1) % n] - 2 * data[i % n] + data[(i - 1 + n) % n]);
        let bend = 0;
        for (let i = 1; i < n - 1; i++) bend = Math.max(bend, second(i));
        expect(Math.max(second(n - 1), second(0))).toBeLessThan(bend);
        expect(peak).toBeGreaterThan(0.3);
        expect(peak).toBeLessThan(1);
        expect(Math.abs(sum / n)).toBeLessThan(0.02);
    });

    it('sounds the same on every visit', () => {
        expect(gritLoop()).toEqual(gritLoop());
        expect(engineLoop(ENGINE_VOICES.beetle, 2000, true, 6000)).toEqual(engineLoop(ENGINE_VOICES.beetle, 2000, true, 6000));
    });

    it('has evenly spaced boards in the planks', () => {
        const data = planksLoop();
        const spacing = data.length / PLANKS_PER_LOOP;
        for (let n = 0; n < PLANKS_PER_LOOP; n++) {
            const level = (from: number, to: number) => {
                let sum = 0;
                for (let i = Math.floor(from); i < to; i++) sum += data[i] ** 2;
                return sum / (to - from);
            };
            const at = n * spacing;
            // Loud right after the knock, gone before the next one
            expect(level(at, at + spacing * 0.3), `board ${n}`).toBeGreaterThan(level(at + spacing * 0.7, at + spacing) * 10);
        }
    });
});

describe('the hits', () => {
    it.each([...HIT_NAMES])('%s begins and ends in silence and rings for its time', name => {
        const data = hitSound(name);
        expect(Math.abs(data[0])).toBeLessThan(0.02);
        expect(Math.abs(data[data.length - 1])).toBeLessThan(1e-6);
        const peak = data.reduce((most, v) => Math.max(most, Math.abs(v)), 0);
        expect(peak).toBeGreaterThan(0.6);
        expect(peak).toBeLessThanOrEqual(0.9 + 1e-6);
    });

    it('last longer the harder they are', () => {
        const [knock, crunch, crash] = (['knock', 'crunch', 'crash'] as const).map(name => hitSound(name).length);
        expect(crunch).toBeGreaterThan(knock);
        expect(crash).toBeGreaterThan(crunch);
    });
});
