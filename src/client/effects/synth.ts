import type { CarClassId } from '../../shared/sim/types.js';

// The sounds of the car, computed instead of recorded: loops and hits as
// plain sample arrays (effects/carSounds.ts plays them). Every loop closes
// on itself: its filters run round it twice, so its end meets its start
// without a click. No audio context in here.

export const SYNTH_RATE = 22050;

/** Repeatable noise, -1..1. */
export function noiseSource(seed: number): () => number {
    let s = seed >>> 0 || 1;
    return () => {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        return s / 0x80000000 - 1;
    };
}

// Adds the response of a resonator (Hz, seconds until it has decayed to
// 1/e, gain) to an excitation. loop: the excitation repeats for ever
function resonate(input: Float32Array, out: Float32Array, frequency: number, decay: number, gain: number, loop: boolean): void {
    const r = Math.exp(-1 / (decay * SYNTH_RATE));
    const w = 2 * Math.PI * frequency / SYNTH_RATE;
    const a1 = 2 * r * Math.cos(w), a2 = -r * r;
    // Peak gain about 1 for a steady tone at its frequency
    const b = (1 - r) * 2 * Math.sin(w) * gain;
    let y1 = 0, y2 = 0;
    for (let pass = loop ? 0 : 1; pass < 2; pass++) {
        for (let i = 0; i < input.length; i++) {
            const y = b * input[i] + a1 * y1 + a2 * y2;
            y2 = y1;
            y1 = y;
            if (pass === 1) out[i] += y;
        }
    }
}

// Takes out what lies below a frequency, round the loop
function cutBelow(data: Float32Array, frequency: number): void {
    const k = 1 - Math.exp(-2 * Math.PI * frequency / SYNTH_RATE);
    let low = 0;
    for (const v of data) low += (v - low) * k;
    for (let i = 0; i < data.length; i++) {
        low += (data[i] - low) * k;
        data[i] -= low;
    }
}

// Brought to a level (root mean square), the mean taken out, peaks rounded off
function finish(data: Float32Array, level: number): Float32Array {
    let mean = 0, square = 0;
    for (const v of data) mean += v;
    mean /= data.length;
    for (const v of data) square += (v - mean) ** 2;
    const gain = level / Math.sqrt(square / data.length || 1);
    for (let i = 0; i < data.length; i++) data[i] = Math.tanh((data[i] - mean) * gain);
    return data;
}

// ---- The engine: an air-cooled flat four ----

export interface EngineVoice {
    // The exhaust's own notes: Hz, decay (s), share
    pipes: readonly (readonly [number, number, number])[];
    // The four cylinders are never quite even (short and long headers):
    // their strength, and how far off beat they come (share of the interval).
    // That is the putter
    strength: readonly number[];
    offset: readonly number[];
    // Hiss in the exhaust pulse, the cooling fan, the valve gear, 0..1
    rasp: number;
    fan: number;
    valves: number;
}

const EVEN: readonly number[] = [0, 0.05, -0.03, 0.07];

export const ENGINE_VOICES: Record<CarClassId, EngineVoice> = {
    // Small engine behind a big sheet metal box: soft, boomy
    bulli: {
        pipes: [[88, 0.028, 1], [176, 0.02, 0.9], [342, 0.012, 0.55], [640, 0.007, 0.35], [1240, 0.004, 0.16]],
        strength: [1, 0.68, 0.92, 0.6], offset: EVEN, rasp: 0.3, fan: 0.5, valves: 0.35
    },
    // The bigger one of the van's brothers: deeper
    pickup: {
        pipes: [[74, 0.032, 1.1], [150, 0.022, 0.9], [296, 0.013, 0.6], [560, 0.008, 0.35], [1080, 0.004, 0.14]],
        strength: [1, 0.62, 0.95, 0.55], offset: EVEN, rasp: 0.36, fan: 0.4, valves: 0.35
    },
    // Tuned, with twin pipes: more even, brighter
    sport: {
        pipes: [[112, 0.022, 0.8], [236, 0.017, 1], [470, 0.012, 0.8], [930, 0.007, 0.55], [1850, 0.004, 0.28]],
        strength: [1, 0.84, 0.96, 0.78], offset: [0, 0.02, -0.01, 0.03], rasp: 0.5, fan: 0.35, valves: 0.3
    },
    // The two thin tailpipes whistle
    beetle: {
        pipes: [[98, 0.024, 0.9], [204, 0.018, 1], [410, 0.012, 0.5], [780, 0.007, 0.35], [1720, 0.012, 0.3]],
        strength: [1, 0.7, 0.9, 0.66], offset: EVEN, rasp: 0.26, fan: 0.65, valves: 0.4
    },
    // Open and unsilenced
    jeep: {
        pipes: [[84, 0.026, 1], [182, 0.018, 1], [365, 0.012, 0.7], [700, 0.008, 0.5], [1420, 0.004, 0.24]],
        strength: [1, 0.58, 0.9, 0.52], offset: [0, 0.07, -0.04, 0.09], rasp: 0.55, fan: 0.55, valves: 0.5
    }
};

/**
 * Some seconds of the engine at a steady speed, under load or being
 * dragged along (overrun), as a loop of whole cycles (right to a sample per
 * loop). redline scales the fan's noise.
 */
export function engineLoop(voice: EngineVoice, rpm: number, load: boolean, redline: number): Float32Array {
    // A cycle is two turns, one stroke of work per cylinder
    const cycles = Math.max(6, Math.round(0.9 * rpm / 120));
    const length = Math.round(cycles * 120 / rpm * SYNTH_RATE);
    const interval = length / (cycles * 4);
    const random = noiseSource(Math.round(rpm) * 2 + (load ? 1 : 0));
    const pulses = new Float32Array(length);
    const hiss = new Float32Array(length);
    // The valve opens: up within a millisecond (softer when dragged along),
    // then the cylinder empties
    const rise = SYNTH_RATE * (load ? 0.0004 : 0.0009);
    const empty = Math.min(interval * 0.3, SYNTH_RATE * 0.006);
    for (let n = 0; n < cycles * 4; n++) {
        const cylinder = n % 4;
        // Under load every stroke counts, dragged along some hardly fire
        const strength = voice.strength[cylinder] * (load ? 1 + random() * 0.1 : 0.6 + random() * 0.4);
        const start = (n + voice.offset[cylinder] + random() * 0.008) * interval;
        const first = Math.ceil(start);
        for (let i = first; i < start + empty * 7; i++) {
            const t = i - start;
            const at = ((i % length) + length) % length;
            const pressure = strength * (1 - Math.exp(-t / rise)) * Math.exp(-t / empty);
            pulses[at] += pressure;
            hiss[at] += pressure * random() * voice.rasp;
        }
    }
    const out = new Float32Array(length);
    // The pulse itself, and what the pipes make of it
    for (let i = 0; i < length; i++) out[i] = pulses[i] * 0.22 + hiss[i] * (load ? 0.3 : 0.16);
    for (let i = 0; i < length; i++) pulses[i] += hiss[i];
    // Its steady part would only push the filters
    let mean = 0;
    for (const v of pulses) mean += v;
    mean /= length;
    for (let i = 0; i < length; i++) pulses[i] -= mean;
    // The pulses hold less the higher the note: made up for, or a phone's
    // speaker plays nothing of the engine
    for (const [frequency, decay, share] of voice.pipes) {
        resonate(pulses, out, frequency, decay, share * (load ? 5 : 4) * (frequency / 90) ** (load ? 1 : 0.85), true);
    }

    // Valve gear: two ticks per stroke; the fan: rushing, its blades a tone
    const share = rpm / redline;
    const ticks = new Float32Array(length);
    for (let n = 0; n < cycles * 8; n++) ticks[Math.floor((n + 0.3 + random() * 0.04) * interval / 2) % length] += 0.7 + random() * 0.3;
    resonate(ticks, out, 3100, 0.0012, voice.valves * (load ? 6 : 3.5), true);
    const rush = new Float32Array(length);
    for (let i = 0; i < length; i++) rush[i] = random();
    resonate(rush, out, 1150, 0.0006, voice.fan * share * (load ? 1.1 : 0.7), true);
    // A whole number of waves per loop: 14 blades, 1.8 turns per turn
    const waves = Math.round(cycles * 2 * 1.8 * 14);
    for (let i = 0; i < length; i++) out[i] += Math.sin(2 * Math.PI * waves * i / length) * voice.fan * share * share * 0.09;
    // Nothing a speaker of a phone or a laptop could play
    cutBelow(out, 55);
    return finish(out, 0.26);
}

// ---- Tyres, ground, wind ----

/** Broadband rushing: the wind, and the tyres on a smooth road. */
export function rushLoop(): Float32Array {
    const length = SYNTH_RATE * 2;
    const random = noiseSource(0x51a7c3);
    const white = new Float32Array(length);
    for (let i = 0; i < length; i++) white[i] = random();
    const out = new Float32Array(length);
    // Falling off towards the top, without a note of its own
    for (const [frequency, share] of [[90, 1.4], [240, 1.2], [600, 1], [1500, 0.9], [3600, 0.8]] as const) {
        resonate(white, out, frequency, 1 / (frequency * 2.4), share, true);
    }
    return finish(out, 0.25);
}

/** Grit thrown and crushed: gravel, earth, snow (slower). */
export function gritLoop(): Float32Array {
    const length = SYNTH_RATE * 2;
    const random = noiseSource(0x3c6ef3);
    const grains = new Float32Array(length);
    for (let n = 0; n < 900; n++) {
        const at = Math.floor((random() * 0.5 + 0.5) * (length - 1));
        const strength = Math.abs(random()) ** 3;
        // A grain: a few samples of noise dying away
        for (let i = 0; i < 90; i++) grains[(at + i) % length] += random() * strength * Math.exp(-i / 22);
    }
    const out = new Float32Array(length);
    for (const [frequency, decay, share] of [[420, 0.0015, 1.2], [1300, 0.0009, 1], [3000, 0.0005, 0.8]] as const) {
        resonate(grains, out, frequency, decay, share, true);
    }
    return finish(out, 0.22);
}

// Boards per loop of the planks, and their spacing (m)
export const PLANKS_PER_LOOP = 8;
/** Boards knocking under the wheels, evenly, each a little different. */
export function planksLoop(): Float32Array {
    const length = SYNTH_RATE;
    const random = noiseSource(0x7f4a7c);
    const knocks = new Float32Array(length);
    for (let n = 0; n < PLANKS_PER_LOOP; n++) {
        const at = Math.floor(n / PLANKS_PER_LOOP * length);
        const strength = 0.75 + random() * 0.25;
        for (let i = 0; i < 160; i++) knocks[at + i] += strength * Math.exp(-i / 40) * (0.6 + random() * 0.4);
    }
    const out = new Float32Array(length);
    for (const [frequency, decay, share] of [[118, 0.02, 1.4], [245, 0.014, 1], [520, 0.008, 0.6], [980, 0.004, 0.3]] as const) {
        resonate(knocks, out, frequency, decay, share, true);
    }
    return finish(out, 0.2);
}

/** Rubber sliding on a road: a few close notes, never quite steady. */
export function squealLoop(): Float32Array {
    const length = SYNTH_RATE * 2;
    const random = noiseSource(0x1f83d9);
    const rough = new Float32Array(length);
    for (let i = 0; i < length; i++) rough[i] = random();
    const out = new Float32Array(length);
    for (const [frequency, decay, share] of [[640, 0.012, 0.7], [905, 0.03, 1.5], [1130, 0.022, 1], [1810, 0.016, 0.7], [2720, 0.008, 0.35]] as const) {
        resonate(rough, out, frequency, decay, share, true);
    }
    // Shuddering: whole waves per loop
    for (let i = 0; i < length; i++) {
        const t = 2 * Math.PI * i / length;
        out[i] *= 1 + 0.22 * Math.sin(t * 23) + 0.15 * Math.sin(t * 37 + 1);
    }
    return finish(out, 0.24);
}

/** Sheet metal dragged along: over the road, along a wall. */
export function scrapeLoop(): Float32Array {
    const length = SYNTH_RATE * 2;
    const random = noiseSource(0x5be0cd);
    const bite = new Float32Array(length);
    let grip = 0;
    for (let i = 0; i < length; i++) {
        // It bites and lets go
        if (i % 210 === 0) grip = Math.abs(random()) ** 2;
        bite[i] = random() * (0.25 + grip);
    }
    const out = new Float32Array(length);
    for (const [frequency, decay, share] of [[310, 0.004, 1], [870, 0.007, 0.9], [1470, 0.009, 0.8], [2330, 0.007, 0.7], [3900, 0.004, 0.5]] as const) {
        resonate(bite, out, frequency, decay, share, true);
    }
    return finish(out, 0.22);
}

// ---- Single hits ----

// Notes (Hz, decay s, share), length of the blow (s), its noise, all (s)
interface Hit { notes: readonly (readonly [number, number, number])[]; blow: number; noise: number; seconds: number; bits: number }

const HITS = {
    // Suspension and tyres taking a bump, the body landing
    thump: { notes: [[58, 0.07, 1.6], [96, 0.05, 1], [170, 0.03, 0.5], [420, 0.012, 0.2]], blow: 0.006, noise: 0.5, seconds: 0.4, bits: 0 },
    // A tyre onto or off a kerb: the slap of the rubber, then the axle
    kerb: { notes: [[74, 0.06, 1.5], [148, 0.035, 1], [330, 0.014, 0.6], [760, 0.006, 0.35]], blow: 0.0035, noise: 0.7, seconds: 0.3, bits: 0 },
    // A light knock against the body
    knock: { notes: [[140, 0.045, 1.2], [232, 0.05, 0.9], [517, 0.03, 0.6], [1180, 0.015, 0.4]], blow: 0.004, noise: 0.8, seconds: 0.35, bits: 4 },
    // Sheet metal giving way
    crunch: { notes: [[92, 0.07, 1.4], [185, 0.06, 1], [388, 0.05, 0.9], [743, 0.04, 0.7], [1490, 0.025, 0.5], [2650, 0.015, 0.3]], blow: 0.02, noise: 1.2, seconds: 0.7, bits: 14 },
    // All of it, with what falls off
    crash: { notes: [[61, 0.12, 1.8], [128, 0.09, 1.2], [276, 0.08, 1], [612, 0.07, 0.8], [1330, 0.05, 0.6], [2470, 0.04, 0.5], [4100, 0.03, 0.35]], blow: 0.035, noise: 1.5, seconds: 1.3, bits: 40 },
    // Boards and posts breaking (world/breakables.ts): a dry crack, splinters after it
    wood: { notes: [[176, 0.035, 1], [410, 0.028, 1.2], [905, 0.018, 1], [1720, 0.011, 0.8], [3150, 0.006, 0.5]], blow: 0.0022, noise: 1.3, seconds: 0.55, bits: 16 },
    // A mailbox: thin sheet that rings
    tin: { notes: [[238, 0.05, 0.8], [662, 0.09, 1.2], [1187, 0.08, 1], [2093, 0.06, 0.8], [3420, 0.035, 0.5]], blow: 0.0018, noise: 0.9, seconds: 0.7, bits: 9 },
    // Leaves and twigs along the body
    rustle: { notes: [[1900, 0.004, 1], [3300, 0.003, 1.2], [5200, 0.002, 1]], blow: 0.05, noise: 2, seconds: 0.45, bits: 60 },
    // Into the next gear
    shift: { notes: [[125, 0.02, 1], [380, 0.012, 0.7], [1650, 0.006, 0.5]], blow: 0.003, noise: 0.5, seconds: 0.14, bits: 1 }
} satisfies Record<string, Hit>;
export type HitName = keyof typeof HITS;
export const HIT_NAMES = Object.keys(HITS) as HitName[];

export function hitSound(name: HitName): Float32Array {
    const hit: Hit = HITS[name];
    const length = Math.round(hit.seconds * SYNTH_RATE);
    const random = noiseSource(0x9b05 + name.length * 77 + name.charCodeAt(1));
    const blow = new Float32Array(length);
    const strike = (at: number, strength: number, seconds: number) => {
        const tau = seconds * SYNTH_RATE;
        for (let i = 0; i < tau * 5 && at + i < length; i++) {
            const t = i / tau;
            blow[at + i] += strength * t * Math.exp(1 - t) * (1 - hit.noise * 0.5 + random() * hit.noise);
        }
    };
    strike(0, 1, hit.blow);
    // Smaller ones after it: bits hitting the ground, sheets ringing on
    for (let n = 0; n < hit.bits; n++) {
        const t = (random() * 0.5 + 0.5) ** 1.6 * 0.75;
        strike(Math.floor(t * length), 0.4 * (1 - t) * Math.abs(random()), hit.blow * 0.25 + 0.0008);
    }
    const out = new Float32Array(length);
    for (let i = 0; i < length; i++) out[i] = blow[i] * 0.12;
    for (const [frequency, decay, share] of hit.notes) resonate(blow, out, frequency, decay, share * 4, false);
    let peak = 0;
    for (const v of out) peak = Math.max(peak, Math.abs(v));
    // To full level, and down to silence at the end
    const fade = Math.round(length * 0.3);
    for (let i = 0; i < length; i++) out[i] *= 0.9 / peak * Math.min(1, (length - 1 - i) / fade);
    return out;
}
