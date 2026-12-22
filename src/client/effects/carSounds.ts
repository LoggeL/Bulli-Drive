import type { CarClassId, WheelContact } from '../../shared/sim/types.js';
import { SURFACE, isPaved } from '../../shared/map/types.js';
import {
    ENGINE_VOICES, HIT_NAMES, PLANKS_PER_LOOP, SYNTH_RATE, engineLoop, gritLoop, hitSound, planksLoop, rushLoop, scrapeLoop,
    squealLoop, type HitName
} from './synth.js';

// What the cars sound like (docs/sim-v3-design.md, 5): the engine from its
// speed and load, gear changes, squealing tyres, the ground rolling under
// them, the wind, the suspension and hits, and the cars nearby where they
// are. The functions at the top turn the car's state into levels, notes and
// playing speeds; the classes below keep the nodes that play them. The
// samples come from effects/synth.ts, everything goes to the output that
// effects/sounds.ts hands in (its master gain mutes all).

// ---- From the car's state to sound ----

// Engine speeds the loops are made for, as shares of the redline
export const ENGINE_LAYERS = [0.18, 0.36, 0.62, 0.95] as const;

/** Engine speed at the redline of a class, where the sim's params do not say (rpm). */
const REDLINE: Record<CarClassId, number> = { bulli: 5000, pickup: 4600, sport: 7000, beetle: 6000, jeep: 5200 };

export function redlineOf(classId: CarClassId, params: object): number {
    const own = (params as { redline?: number }).redline;
    return own && own > 0 ? own : REDLINE[classId];
}

/**
 * How loud each layer plays at an engine speed (share of the redline): one
 * alone or two neighbours, together always equally loud.
 */
export function layerLevels(share: number, out: number[]): number[] {
    const last = ENGINE_LAYERS.length - 1;
    for (let i = 0; i <= last; i++) out[i] = 0;
    if (share <= ENGINE_LAYERS[0]) out[0] = 1;
    else if (share >= ENGINE_LAYERS[last]) out[last] = 1;
    else {
        let i = 0;
        while (share > ENGINE_LAYERS[i + 1]) i++;
        const t = Math.log(share / ENGINE_LAYERS[i]) / Math.log(ENGINE_LAYERS[i + 1] / ENGINE_LAYERS[i]);
        out[i] = Math.cos(t * Math.PI / 2);
        out[i + 1] = Math.sin(t * Math.PI / 2);
    }
    return out;
}

/** Loudness of an engine at a speed (share of the redline) and load (0..1). */
export function engineLevel(share: number, load: number): number {
    return (0.4 + 0.6 * load) * (0.5 + 0.5 * Math.min(1.1, share));
}

/** How far the exhaust opens the sound up (lowpass, Hz). */
export function engineBrightness(share: number, load: number): number {
    return 900 + 1900 * Math.min(1.1, share) + 3600 * load;
}

/**
 * The engine speed to play. A car without a drivetrain (rpm 0: a parked or
 * remote controlled one) that rolls gets one from its speed.
 */
export function audibleRpm(rpm: number, speed: number, redline: number): number {
    if (rpm > 0) return rpm;
    const v = Math.abs(speed);
    return v < 0.5 ? 0 : redline * Math.min(0.75, 0.2 + v * 0.013);
}

export interface TyreMix {
    // Squealing on a road
    squeal: number;
    squealRate: number;
    // Rushing over a smooth ground: level and its middle (Hz)
    rush: number;
    rushTone: number;
    // Grit crunching, and how fast it is ground
    grit: number;
    gritRate: number;
    // Boards of a pier or a bridge knocking
    planks: number;
    planksRate: number;
}

export function createTyreMix(): TyreMix {
    return { squeal: 0, squealRate: 1, rush: 0, rushTone: 500, grit: 0, gritRate: 1, planks: 0, planksRate: 1 };
}

// Per ground at full speed: rushing, its tone (Hz), grit, planks
const GROUND_SOUND: Record<number, readonly [number, number, number, number]> = {
    [SURFACE.asphalt]: [0.12, 520, 0, 0],
    [SURFACE.concrete]: [0.13, 640, 0.02, 0],
    [SURFACE.wood]: [0.08, 420, 0, 0.5],
    [SURFACE.gravel]: [0.08, 700, 0.42, 0],
    [SURFACE.dirt]: [0.12, 480, 0.24, 0],
    [SURFACE.grass]: [0.18, 900, 0.06, 0],
    [SURFACE.sand]: [0.2, 560, 0.08, 0],
    [SURFACE.wetSand]: [0.18, 760, 0.05, 0],
    [SURFACE.rock]: [0.1, 560, 0.34, 0],
    [SURFACE.water]: [0.4, 1250, 0, 0],
    [SURFACE.snow]: [0.12, 640, 0.2, 0],
    [SURFACE.ice]: [0.07, 2300, 0.03, 0]
};
// Distance between two boards (m)
const PLANK_SPACING = 1.2;

/** What the tyres sound like. skid: 0..1, speed: m/s. */
export function tyreMix(wheels: readonly WheelContact[], speed: number, skid: number, out: TyreMix): TyreMix {
    const v = Math.min(1, Math.abs(speed) / 34);
    let paved = 0, touching = 0, snow = 0;
    let tone = 0;
    out.rush = out.grit = out.planks = 0;
    for (const wheel of wheels) {
        const ground = wheel.contact ? GROUND_SOUND[wheel.surface] : undefined;
        if (!ground) continue;
        touching++;
        if (isPaved(wheel.surface)) paved++;
        if (wheel.surface === SURFACE.snow) snow++;
        out.rush += ground[0] / 4;
        tone += ground[1];
        out.grit += ground[2] / 4;
        out.planks += ground[3] / 4;
    }
    out.rush *= v ** 1.3;
    out.rushTone = touching ? tone / touching * (0.7 + 0.6 * v) : 500;
    // Sliding digs into loose ground
    out.grit *= Math.min(1, v * 1.6) + skid * 0.5;
    out.gritRate = (0.65 + 0.7 * v) * (snow > 1 ? 0.6 : 1);
    out.planks *= Math.min(1, v * 2.5);
    out.planksRate = Math.max(0.25, Math.min(4, Math.abs(speed) / PLANK_SPACING / PLANKS_PER_LOOP));
    // From a quarter of the grip on it sings, and higher the more it slides
    const slide = Math.max(0, (skid - 0.25) / 0.75);
    out.squeal = 0.34 * slide ** 1.2 * paved / 4;
    out.squealRate = 0.86 + 0.2 * slide + 0.1 * v;
    return out;
}

/** The wind around the car at a speed (m/s): level. */
export function windLevel(speed: number): number {
    const v = Math.max(0, Math.abs(speed) - 8) / 45;
    return Math.min(0.24, 0.2 * v * v);
}

export interface HitMix {
    name: HitName;
    level: number;
    rate: number;
}

/** What a collision at a speed (m/s, along the blow) sounds like; null: nothing to hear. */
export function impactSound(speed: number): HitMix | null {
    if (speed < 0.8) return null;
    if (speed < 4) return { name: 'knock', level: 0.12 + 0.05 * speed, rate: 1.1 - speed * 0.04 };
    if (speed < 11) return { name: 'crunch', level: 0.34 + 0.035 * (speed - 4), rate: 1.12 - (speed - 4) * 0.03 };
    return { name: 'crash', level: Math.min(0.9, 0.6 + 0.02 * (speed - 11)), rate: Math.max(0.85, 1.05 - (speed - 11) * 0.012) };
}

/** Loudness of a suspension strut that is pushed in at a speed (m/s). */
export function strutThump(speed: number): number {
    return speed < 0.9 ? 0 : Math.min(0.4, (speed - 0.9) * 0.16);
}

/** Loudness of a car at a distance (m), 0 beyond its reach. */
export const HEARD_WITHIN = 80;
export function distanceLevel(distance: number): number {
    const edge = Math.max(0, Math.min(1, (HEARD_WITHIN - distance) / 20));
    return edge / (1 + (distance / 9) ** 1.6);
}

/** How much higher a source sounds that closes in at a speed (m/s, + = nearer). */
export function doppler(closing: number): number {
    const v = Math.max(-45, Math.min(45, closing));
    return 343 / (343 - v);
}

// ---- The nodes ----

const buffers = new WeakMap<BaseAudioContext, Map<string, AudioBuffer>>();

// A sample array as a buffer of the context, made once
function buffer(context: BaseAudioContext, key: string, make: () => Float32Array): AudioBuffer {
    let own = buffers.get(context);
    if (!own) buffers.set(context, own = new Map());
    let found = own.get(key);
    if (!found) {
        const data = make();
        found = context.createBuffer(1, data.length, SYNTH_RATE);
        found.getChannelData(0).set(data);
        own.set(key, found);
    }
    return found;
}

function engineBuffer(context: BaseAudioContext, classId: CarClassId, redline: number, share: number, load: boolean): AudioBuffer {
    return buffer(context, `${classId}/${redline}/${share}/${load}`, () => engineLoop(ENGINE_VOICES[classId], share * redline, load, redline));
}

// Follows a value without a step (a jump in a gain is a click)
function ease(param: AudioParam, value: number, now: number, seconds = 0.05): void {
    param.setTargetAtTime(value, now, seconds);
}

// A loop with its own level, playing for ever
class Loop {
    readonly source: AudioBufferSourceNode;
    readonly gain: GainNode;

    constructor(context: BaseAudioContext, data: AudioBuffer, out: AudioNode, offset = 0) {
        this.source = context.createBufferSource();
        this.source.buffer = data;
        this.source.loop = true;
        this.gain = context.createGain();
        this.gain.gain.value = 0;
        this.source.connect(this.gain);
        this.gain.connect(out);
        this.source.start(0, offset);
    }

    set(level: number, rate: number, now: number): void {
        ease(this.gain.gain, level, now);
        ease(this.source.playbackRate, rate, now, 0.03);
    }

    stop(): void {
        this.source.stop();
        this.source.disconnect();
        this.gain.disconnect();
    }
}

interface Layer { on: Loop; off: Loop | null; rpm: number }
const levels: number[] = [];

/** One engine. simple: without the loops of the overrun (cars nearby). */
class Engine {
    private readonly layers: Layer[];
    private readonly tone: BiquadFilterNode;
    private readonly level: GainNode;
    private load = 0;

    constructor(context: BaseAudioContext, readonly classId: CarClassId, private readonly redline: number, out: AudioNode, simple: boolean) {
        this.tone = context.createBiquadFilter();
        this.tone.type = 'lowpass';
        this.tone.Q.value = 0.5;
        this.level = context.createGain();
        this.level.gain.value = 0;
        this.tone.connect(this.level);
        this.level.connect(out);
        this.layers = ENGINE_LAYERS.map(share => {
            const loop = (load: boolean) => new Loop(context, engineBuffer(context, classId, redline, share, load), this.tone);
            return { on: loop(true), off: simple ? null : loop(false), rpm: share * redline };
        });
    }

    /** load: 0..1, volume: of the whole engine, pitch: factor (doppler). */
    update(dt: number, rpm: number, load: number, volume: number, pitch: number, now: number): void {
        // The throttle opens faster than the gases follow
        this.load += (load - this.load) * (1 - Math.exp(-dt * 14));
        const share = rpm / this.redline;
        layerLevels(share, levels);
        const on = Math.sqrt(this.load), off = Math.sqrt(1 - this.load);
        for (let i = 0; i < this.layers.length; i++) {
            const { on: loaded, off: dragged, rpm: own } = this.layers[i];
            const rate = Math.max(0.3, rpm / own) * pitch;
            loaded.set(levels[i] * (dragged ? on : 1), rate, now);
            dragged?.set(levels[i] * off, rate, now);
        }
        ease(this.tone.frequency, engineBrightness(share, this.load), now);
        ease(this.level.gain, rpm > 0 ? volume * engineLevel(share, this.load) : 0, now, 0.04);
    }

    stop(): void {
        for (const { on, off } of this.layers) {
            on.stop();
            off?.stop();
        }
        this.tone.disconnect();
        this.level.disconnect();
    }
}

const OWN_ENGINE = 0.34;
const OTHER_ENGINE = 0.75;
const MAX_OTHERS = 3;

/** The own car as the sounds need it, per frame. */
export interface OwnCarSound {
    classId: CarClassId;
    redline: number;
    rpm: number;
    // 0..1; the clutch is open during a gear change
    throttle: number;
    shifting: boolean;
    boosting: boolean;
    speed: number;
    // 0..1
    skid: number;
    wheels: readonly WheelContact[];
    // Speed (m/s) of the body over the road or along a wall, 0 = none
    scraping: number;
}

/** A car nearby (net/remotes.ts). */
export interface OtherCarSound {
    id: string;
    classId: CarClassId;
    redline: number;
    rpm: number;
    throttle: number;
    speed: number;
    skid: number;
    wheels: readonly WheelContact[];
    x: number; y: number; z: number;
    vx: number; vz: number;
}

export interface Listener {
    x: number; y: number; z: number;
    // To its right, across the ground
    rightX: number; rightZ: number;
    vx: number; vz: number;
}

// A car nearby being heard: its engine and its tyres, placed left or right
class Voice {
    readonly engine: Engine;
    readonly squeal: Loop;
    private readonly place: StereoPannerNode | null;
    private readonly out: GainNode;
    // Fades out before it goes to another car
    quiet = 0;

    constructor(context: BaseAudioContext, readonly id: string, car: OtherCarSound, out: AudioNode) {
        this.place = typeof context.createStereoPanner === 'function' ? context.createStereoPanner() : null;
        this.out = context.createGain();
        this.out.gain.value = 0;
        if (this.place) {
            this.out.connect(this.place);
            this.place.connect(out);
        } else {
            this.out.connect(out);
        }
        this.engine = new Engine(context, car.classId, car.redline, this.out, true);
        this.squeal = new Loop(context, buffer(context, 'squeal', squealLoop), this.out, 0.7);
    }

    update(dt: number, car: OtherCarSound, ear: Listener, now: number): void {
        this.quiet = 0;
        const dx = car.x - ear.x, dy = car.y - ear.y, dz = car.z - ear.z;
        const distance = Math.hypot(dx, dy, dz);
        const closing = distance > 1 ? -((car.vx - ear.vx) * dx + (car.vz - ear.vz) * dz) / distance : 0;
        const pitch = doppler(closing);
        ease(this.out.gain, distanceLevel(distance), now);
        if (this.place) ease(this.place.pan, distance > 1 ? 0.8 * (dx * ear.rightX + dz * ear.rightZ) / distance : 0, now);
        this.engine.update(dt, audibleRpm(car.rpm, car.speed, car.redline), car.throttle, OTHER_ENGINE, pitch, now);
        tyreMix(car.wheels, car.speed, car.skid, otherMix);
        this.squeal.set(otherMix.squeal * 1.4, otherMix.squealRate * pitch, now);
    }

    fade(dt: number, now: number): void {
        this.quiet += dt;
        ease(this.out.gain, 0, now);
    }

    stop(): void {
        this.engine.stop();
        this.squeal.stop();
        this.out.disconnect();
        this.place?.disconnect();
    }
}

const ownMix = createTyreMix();
const otherMix = createTyreMix();

/** Everything the cars play, into one output. */
export class CarSounds {
    private readonly bus: GainNode;
    private engine: Engine | null = null;
    private readonly squeal: Loop;
    private readonly rush: Loop;
    private readonly rushTone: BiquadFilterNode;
    private readonly wind: Loop;
    private readonly windTone: BiquadFilterNode;
    private readonly grit: Loop;
    private readonly planks: Loop;
    private readonly scrape: Loop;
    private readonly voices: Voice[] = [];
    private readonly travel = [0, 0, 0, 0];
    private strutsRest = 0;

    constructor(private readonly context: BaseAudioContext, out: AudioNode) {
        // Many cars and a crash at once stay below the limit
        const limit = context.createDynamicsCompressor();
        limit.threshold.value = -14;
        limit.knee.value = 10;
        limit.ratio.value = 5;
        limit.attack.value = 0.004;
        limit.release.value = 0.18;
        this.bus = context.createGain();
        this.bus.gain.value = 0;
        this.bus.connect(limit);
        limit.connect(out);

        const rush = buffer(context, 'rush', rushLoop);
        this.rushTone = context.createBiquadFilter();
        this.rushTone.type = 'lowpass';
        this.rushTone.connect(this.bus);
        this.rush = new Loop(context, rush, this.rushTone);
        this.windTone = context.createBiquadFilter();
        this.windTone.type = 'bandpass';
        this.windTone.Q.value = 0.6;
        this.windTone.connect(this.bus);
        this.wind = new Loop(context, rush, this.windTone, 1);
        this.squeal = new Loop(context, buffer(context, 'squeal', squealLoop), this.bus);
        this.grit = new Loop(context, buffer(context, 'grit', gritLoop), this.bus);
        this.planks = new Loop(context, buffer(context, 'planks', planksLoop), this.bus);
        this.scrape = new Loop(context, buffer(context, 'scrape', scrapeLoop), this.bus);
        for (const name of HIT_NAMES) buffer(context, name, () => hitSound(name));
    }

    /** Computes a class's engine ahead of time, a loop at a time so that no frame waits long. */
    async prepare(classId: CarClassId, redline: number, simple: boolean): Promise<void> {
        for (const share of ENGINE_LAYERS) {
            for (const load of simple ? [true] : [true, false]) {
                engineBuffer(this.context, classId, redline, share, load);
                await new Promise(resolve => setTimeout(resolve, simple ? 50 : 0));
            }
        }
    }

    private ownEngine(classId: CarClassId, redline: number): Engine {
        if (this.engine && this.engine.classId === classId) return this.engine;
        this.engine?.stop();
        return this.engine = new Engine(this.context, classId, redline, this.bus, false);
    }

    /** Fades everything out (menu, page hidden, car gone). */
    silence(): void {
        ease(this.bus.gain, 0, this.context.currentTime, 0.08);
    }

    /** One frame. own null: only the cars nearby (own car destroyed, spectating). */
    update(dt: number, own: OwnCarSound | null, others: readonly OtherCarSound[], ear: Listener): void {
        const now = this.context.currentTime;
        ease(this.bus.gain, 1, now, 0.08);
        if (own) this.updateOwn(dt, own, now);
        else this.quietOwn(dt, now);
        this.updateOthers(dt, others, ear, now);
    }

    private updateOwn(dt: number, own: OwnCarSound, now: number): void {
        const rpm = audibleRpm(own.rpm, own.speed, own.redline);
        this.ownEngine(own.classId, own.redline).update(dt, rpm, own.shifting ? 0 : own.throttle, OWN_ENGINE, 1, now);
        const mix = tyreMix(own.wheels, own.speed, own.skid, ownMix);
        this.squeal.set(mix.squeal, mix.squealRate, now);
        this.rush.set(mix.rush, 1, now);
        ease(this.rushTone.frequency, mix.rushTone, now);
        this.grit.set(mix.grit, mix.gritRate, now);
        this.planks.set(mix.planks, mix.planksRate, now);
        // The boost tears at the air
        const boost = own.boosting ? 1 : 0;
        this.wind.set(windLevel(own.speed) + boost * 0.14, 1 + boost * 0.25, now);
        ease(this.windTone.frequency, 320 + Math.abs(own.speed) * 14 + boost * 700, now, 0.15);
        this.scrape.set(own.scraping > 0.5 ? Math.min(0.4, 0.1 + own.scraping * 0.02) : 0, 0.8 + Math.min(0.5, own.scraping * 0.02), now);

        // Struts pushed in: at most one thump in a while per car
        this.strutsRest -= dt;
        let hardest = 0;
        for (let i = 0; i < own.wheels.length && i < 4; i++) {
            const { travel } = own.wheels[i];
            if (dt > 0) hardest = Math.max(hardest, (travel - this.travel[i]) / dt);
            this.travel[i] = travel;
        }
        const thump = strutThump(hardest);
        if (thump > 0 && this.strutsRest <= 0) {
            this.strutsRest = 0.11;
            this.hit('thump', thump, 1.25 - thump);
        }
    }

    private quietOwn(dt: number, now: number): void {
        this.engine?.update(dt, 0, 0, 0, 1, now);
        for (const loop of [this.squeal, this.rush, this.grit, this.planks, this.wind, this.scrape]) ease(loop.gain.gain, 0, now);
    }

    private updateOthers(dt: number, others: readonly OtherCarSound[], ear: Listener, now: number): void {
        // The nearest ones; a voice keeps its car until it drops out
        const far = (car: OtherCarSound) => Math.hypot(car.x - ear.x, car.y - ear.y, car.z - ear.z);
        const near = others.filter(car => far(car) < HEARD_WITHIN).sort((a, b) => far(a) - far(b)).slice(0, MAX_OTHERS);
        for (let i = this.voices.length - 1; i >= 0; i--) {
            const voice = this.voices[i];
            const car = near.find(one => one.id === voice.id && one.classId === voice.engine.classId);
            if (car) voice.update(dt, car, ear, now);
            else voice.fade(dt, now);
            if (voice.quiet > 0.4) {
                voice.stop();
                this.voices.splice(i, 1);
            }
        }
        for (const car of near) {
            if (this.voices.length >= MAX_OTHERS) break;
            if (!this.voices.some(voice => voice.id === car.id)) this.voices.push(new Voice(this.context, car.id, car, this.bus));
        }
    }

    /** A single sound: level 0..1, rate = how high. */
    hit(name: HitName, level: number, rate = 1): void {
        const source = this.context.createBufferSource();
        source.buffer = buffer(this.context, name, () => hitSound(name));
        source.playbackRate.value = rate * (0.95 + Math.random() * 0.1);
        const gain = this.context.createGain();
        gain.gain.value = level;
        source.connect(gain);
        gain.connect(this.bus);
        source.start();
    }

    /** A collision at a speed along the blow (m/s). */
    impact(speed: number): void {
        const mix = impactSound(speed);
        if (mix) this.hit(mix.name, mix.level, mix.rate);
    }
}
