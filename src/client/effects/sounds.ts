import type { DiscoveryAlloy } from '../../shared/map/discoverySchema.js';
import { state } from '../state.js';
import { CarSounds } from './carSounds.js';

// Sound on or off (the menu's settings and its quick switch, docs/ui.md
// 4.3): every sound goes through one master gain, which the setting mutes.
// Kept under SOUND_KEY for the next visit.
export const SOUND_KEY = 'bulli-sound';
let master: GainNode | null = null;
let soundOn = readSoundSetting();

function readSoundSetting(): boolean {
    try {
        return typeof localStorage === 'undefined' || localStorage.getItem(SOUND_KEY) !== 'off';
    } catch {
        return true;
    }
}

/** The master gain of the page's audio context (created on first use). */
function soundOutput(context: AudioContext): AudioNode {
    if (!master || master.context !== context) {
        master = context.createGain();
        master.gain.value = soundOn ? 1 : 0;
        master.connect(context.destination);
    }
    return master;
}

/** Whether the game makes sound. */
export function soundEnabled(): boolean {
    return soundOn;
}

/** Switches all sound on or off, now and for the next visit. */
export function setSoundEnabled(on: boolean): void {
    soundOn = on;
    try {
        localStorage.setItem(SOUND_KEY, on ? 'on' : 'off');
    } catch { /* private mode: for this page only */ }
    if (master) master.gain.setTargetAtTime(on ? 1 : 0, master.context.currentTime, 0.03);
}

// The cars' own sounds (effects/carSounds.ts), from the first DRIVE on
let cars: CarSounds | null = null;

/** The cars' sounds, null before initSounds or without audio. */
export function carSounds(): CarSounds | null {
    return cars;
}

/** Sets the cars' sounds up in the page's audio context. */
export function initSounds(): void {
    if (cars || !state.audioCtx) return;
    try {
        cars = new CarSounds(state.audioCtx, soundOutput(state.audioCtx));
        // No frames, no updates: a page in the background goes quiet
        document.addEventListener('visibilitychange', () => { if (document.hidden) cars?.silence(); });
    } catch (error) {
        console.warn('No car sounds:', error);
    }
}

export function playHonkSound(pitch: number = 1.0): number {
    if (!state.audioCtx) return 0;
    if (state.audioCtx.state === 'suspended') state.audioCtx.resume();

    const ctx = state.audioCtx;
    const t = ctx.currentTime;
    const duration = 0.55;
    const baseFreq = 340 * pitch;

    // Main horn oscillator - square wave for buzzy old horn character
    const osc1 = ctx.createOscillator();
    osc1.type = 'square';
    osc1.frequency.setValueAtTime(baseFreq, t);
    // Slight sag on attack like an old electromagnetic horn
    osc1.frequency.setValueAtTime(baseFreq * 0.92, t);
    osc1.frequency.linearRampToValueAtTime(baseFreq, t + 0.06);
    // Gentle wobble from mechanical vibration
    osc1.frequency.setValueAtTime(baseFreq, t + 0.06);
    osc1.frequency.linearRampToValueAtTime(baseFreq * 1.01, t + 0.15);
    osc1.frequency.linearRampToValueAtTime(baseFreq * 0.99, t + 0.3);
    osc1.frequency.linearRampToValueAtTime(baseFreq, t + 0.45);
    // Droop off at the end
    osc1.frequency.linearRampToValueAtTime(baseFreq * 0.88, t + duration);

    // Second oscillator slightly detuned for richness - old horns aren't clean
    const osc2 = ctx.createOscillator();
    osc2.type = 'sawtooth';
    osc2.frequency.setValueAtTime(baseFreq * 1.005, t);
    osc2.frequency.setValueAtTime(baseFreq * 0.925, t);
    osc2.frequency.linearRampToValueAtTime(baseFreq * 1.005, t + 0.06);
    osc2.frequency.linearRampToValueAtTime(baseFreq * 0.885, t + duration);

    // Third oscillator - sub harmonic for body
    const osc3 = ctx.createOscillator();
    osc3.type = 'sine';
    osc3.frequency.setValueAtTime(baseFreq * 0.5, t);

    // Gain envelope - sharp attack, sustain, quick release
    const masterGain = ctx.createGain();
    masterGain.gain.setValueAtTime(0, t);
    masterGain.gain.linearRampToValueAtTime(0.12, t + 0.02);
    masterGain.gain.setValueAtTime(0.12, t + 0.04);
    masterGain.gain.linearRampToValueAtTime(0.10, t + 0.1);
    masterGain.gain.setValueAtTime(0.10, t + duration - 0.08);
    masterGain.gain.linearRampToValueAtTime(0, t + duration);

    // Individual gains for mixing
    const gain1 = ctx.createGain();
    gain1.gain.value = 0.6;
    const gain2 = ctx.createGain();
    gain2.gain.value = 0.25;
    const gain3 = ctx.createGain();
    gain3.gain.value = 0.15;

    // Bandpass filter to simulate the resonant horn bell
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = baseFreq * 1.8;
    filter.Q.value = 2.5;

    osc1.connect(gain1);
    osc2.connect(gain2);
    osc3.connect(gain3);
    gain1.connect(filter);
    gain2.connect(filter);
    // osc3 is the sub-harmonic body; bypass the bandpass so the low end isn't carved out
    gain3.connect(masterGain);
    filter.connect(masterGain);
    masterGain.connect(soundOutput(ctx));

    osc1.start(t);
    osc2.start(t);
    osc3.start(t);
    osc1.stop(t + duration);
    osc2.stop(t + duration);
    osc3.stop(t + duration);

    return duration;
}

export function playCollectSound() {
    if (!state.audioCtx) return;
    if (state.audioCtx.state === 'suspended') state.audioCtx.resume();

    const curTime = state.audioCtx.currentTime;
    const osc = state.audioCtx.createOscillator();
    const gain = state.audioCtx.createGain();

    osc.connect(gain);
    gain.connect(soundOutput(state.audioCtx));

    osc.type = 'triangle';
    osc.frequency.setValueAtTime(440, curTime);
    osc.frequency.exponentialRampToValueAtTime(880, curTime + 0.1);

    gain.gain.setValueAtTime(0.1, curTime);
    gain.gain.exponentialRampToValueAtTime(0.01, curTime + 0.2);

    osc.start(curTime);
    osc.stop(curTime + 0.2);
}

export function playShootSound() {
    if (!state.audioCtx) return;
    if (state.audioCtx.state === 'suspended') state.audioCtx.resume();

    const curTime = state.audioCtx.currentTime;

    // Short laser-like synth sound
    const osc = state.audioCtx.createOscillator();
    const gain = state.audioCtx.createGain();

    osc.connect(gain);
    gain.connect(soundOutput(state.audioCtx));

    osc.type = 'square';
    osc.frequency.setValueAtTime(880, curTime);
    osc.frequency.exponentialRampToValueAtTime(220, curTime + 0.15);

    gain.gain.setValueAtTime(0.12, curTime);
    gain.gain.exponentialRampToValueAtTime(0.01, curTime + 0.15);

    osc.start(curTime);
    osc.stop(curTime + 0.15);
}

export function playHitSound() {
    if (!state.audioCtx) return;
    if (state.audioCtx.state === 'suspended') state.audioCtx.resume();

    const curTime = state.audioCtx.currentTime;

    const osc = state.audioCtx.createOscillator();
    const gain = state.audioCtx.createGain();

    osc.connect(gain);
    gain.connect(soundOutput(state.audioCtx));

    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(300, curTime);
    osc.frequency.exponentialRampToValueAtTime(80, curTime + 0.2);

    gain.gain.setValueAtTime(0.15, curTime);
    gain.gain.exponentialRampToValueAtTime(0.01, curTime + 0.25);

    osc.start(curTime);
    osc.stop(curTime + 0.25);
}

/** Something hit the car or was hit by it, intensity 0..1. */
export function playCollisionSound(intensity: number) {
    cars?.impact(intensity * 15);
}

const ALLOY_CHORDS: Record<DiscoveryAlloy, readonly number[]> = {
    forge: [392.0, 493.88, 587.33, 783.99],
    web: [523.25, 659.25, 783.99, 1046.5],
    games: [440.0, 554.37, 659.25, 880.0],
    ai: [329.63, 493.88, 659.25, 987.77],
    film: [293.66, 440.0, 587.33, 880.0],
    alpine: [587.33, 739.99, 880.0, 1174.66],
    stunt: [349.23, 440.0, 523.25, 698.46],
    coastal: [440.0, 523.25, 659.25, 880.0]
};

/** Harmonic arpeggio chime played when a player unlocks a discovery POI. */
export function playDiscoveryChime(alloy: DiscoveryAlloy = 'forge'): void {
    if (!state.audioCtx) return;
    if (state.audioCtx.state === 'suspended') state.audioCtx.resume();

    const ctx = state.audioCtx;
    const t0 = ctx.currentTime;
    const notes = ALLOY_CHORDS[alloy] ?? ALLOY_CHORDS.forge;
    const out = soundOutput(ctx);

    notes.forEach((freq, idx) => {
        const start = t0 + idx * 0.065;
        const dur = idx === notes.length - 1 ? 0.55 : 0.28;
        const osc = ctx.createOscillator();
        const over = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'triangle';
        over.type = 'sine';
        osc.frequency.setValueAtTime(freq, start);
        over.frequency.setValueAtTime(freq * 2, start);

        const overGain = ctx.createGain();
        overGain.gain.value = 0.22;
        gain.gain.setValueAtTime(0.0001, start);
        gain.gain.linearRampToValueAtTime(0.11, start + 0.018);
        gain.gain.exponentialRampToValueAtTime(0.0008, start + dur);

        osc.connect(gain);
        over.connect(overGain);
        overGain.connect(gain);
        gain.connect(out);

        osc.start(start);
        over.start(start);
        osc.stop(start + dur + 0.02);
        over.stop(start + dur + 0.02);
    });
}

/** Crisp futuristic turbo-zap played when hitting a boost pad. */
export function playBoostPadSound(): void {
    if (!state.audioCtx) return;
    if (state.audioCtx.state === 'suspended') state.audioCtx.resume();

    const ctx = state.audioCtx;
    const t = ctx.currentTime;
    const out = soundOutput(ctx);

    const osc1 = ctx.createOscillator();
    const osc2 = ctx.createOscillator();
    const gain = ctx.createGain();
    osc1.type = 'sawtooth';
    osc2.type = 'triangle';
    osc1.frequency.setValueAtTime(220, t);
    osc1.frequency.exponentialRampToValueAtTime(940, t + 0.26);
    osc2.frequency.setValueAtTime(330, t);
    osc2.frequency.exponentialRampToValueAtTime(1410, t + 0.26);

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(600, t);
    filter.frequency.exponentialRampToValueAtTime(2400, t + 0.26);
    filter.Q.value = 1.8;

    gain.gain.setValueAtTime(0.001, t);
    gain.gain.linearRampToValueAtTime(0.14, t + 0.025);
    gain.gain.exponentialRampToValueAtTime(0.001, t + 0.34);

    osc1.connect(filter);
    osc2.connect(filter);
    filter.connect(gain);
    gain.connect(out);

    osc1.start(t);
    osc2.start(t);
    osc1.stop(t + 0.36);
    osc2.stop(t + 0.36);
}

/** Punchy mini-turbo release whoosh scaled by drift charge tier (1..3). */
export function playDriftKickSound(tier: 1 | 2 | 3): void {
    if (!state.audioCtx) return;
    if (state.audioCtx.state === 'suspended') state.audioCtx.resume();

    const ctx = state.audioCtx;
    const t = ctx.currentTime;
    const out = soundOutput(ctx);
    const dur = 0.2 + tier * 0.06;
    const base = 180 + tier * 85;

    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(base, t);
    osc.frequency.exponentialRampToValueAtTime(base * 2.4, t + dur * 0.75);

    gain.gain.setValueAtTime(0.001, t);
    gain.gain.linearRampToValueAtTime(0.09 + tier * 0.025, t + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, t + dur);

    osc.connect(gain);
    gain.connect(out);
    osc.start(t);
    osc.stop(t + dur + 0.02);
}
