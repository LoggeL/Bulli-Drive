import { describe, expect, it } from 'vitest';
import {
    CarSounds, ENGINE_LAYERS, HEARD_WITHIN, audibleRpm, createTyreMix, distanceLevel, doppler, engineBrightness, engineLevel, impactSound,
    kerbSound, layerLevels, strutThump, tyreMix, windLevel, type OtherCarSound, type OwnCarSound
} from '../../src/client/effects/carSounds.js';
import { SURFACE } from '../../src/shared/map/types.js';
import type { WheelContact } from '../../src/shared/sim/types.js';
import { redlineOf } from '../../src/client/vehicle/redline.js';

// From the car's state to what is heard (effects/carSounds.ts): the mixing
// as plain functions, and the nodes with a stand-in audio context that
// records what they are told; nothing plays.

const wheels = (...surfaces: number[]) => surfaces.map(surface => ({ contact: surface >= 0, surface, travel: 0 }) as WheelContact);
const all = (surface: number) => wheels(surface, surface, surface, surface);

describe('the engine\'s layers', () => {
    it('hand over to their neighbour at the same loudness', () => {
        let previous = layerLevels(0.1, []);
        for (let share = 0.1; share <= 1.2; share += 0.01) {
            const levels = layerLevels(share, []);
            const power = levels.reduce((sum, level) => sum + level * level, 0);
            expect(power, `at ${share}`).toBeCloseTo(1, 9);
            const playing = levels.map((level, i) => (level > 1e-9 ? i : -1)).filter(i => i >= 0);
            expect(playing[playing.length - 1] - playing[0], `at ${share}`).toBeLessThanOrEqual(1);
            // Without a step
            levels.forEach((level, i) => expect(Math.abs(level - previous[i])).toBeLessThan(0.15));
            previous = levels;
        }
    });

    it('play alone at the speed they were made for', () => {
        ENGINE_LAYERS.forEach((share, i) => {
            const levels = layerLevels(share, []);
            expect(levels[i]).toBeCloseTo(1, 6);
        });
        expect(layerLevels(0.05, [])).toEqual([1, 0, 0, 0]);
        expect(layerLevels(1.3, [])).toEqual([0, 0, 0, 1]);
    });

    it('get louder and brighter with speed and load', () => {
        expect(engineLevel(0.5, 1)).toBeGreaterThan(engineLevel(0.5, 0) * 1.8);
        expect(engineLevel(1, 1)).toBeGreaterThan(engineLevel(0.2, 1));
        expect(engineBrightness(0.5, 1)).toBeGreaterThan(engineBrightness(0.5, 0) * 1.5);
        // Idling is heard
        expect(engineLevel(0.17, 0)).toBeGreaterThan(0.15);
    });

    it('take the redline from the car, or that of its class', () => {
        expect(redlineOf('bulli', { redline: 5400 })).toBe(5400);
        expect(redlineOf('sport', {})).toBeGreaterThan(redlineOf('pickup', {}));
    });

    it('run without a drivetrain once the car rolls', () => {
        expect(audibleRpm(3000, 0, 5000)).toBe(3000);
        expect(audibleRpm(0, 0, 5000)).toBe(0);
        const slow = audibleRpm(0, 5, 5000), fast = audibleRpm(0, -20, 5000);
        expect(slow).toBeGreaterThan(5000 * 0.17);
        expect(fast).toBeGreaterThan(slow);
        expect(audibleRpm(0, 80, 5000)).toBeLessThan(5000);
    });
});

describe('the tyres', () => {
    const mix = (surfaces: WheelContact[], speed: number, skid: number) => tyreMix(surfaces, speed, skid, createTyreMix());

    it('squeal when they slide on a road, and only there', () => {
        expect(mix(all(SURFACE.asphalt), 15, 0.2).squeal).toBe(0);
        const half = mix(all(SURFACE.asphalt), 15, 0.6), full = mix(all(SURFACE.asphalt), 15, 1);
        expect(half.squeal).toBeGreaterThan(0.05);
        expect(full.squeal).toBeGreaterThan(half.squeal);
        expect(full.squealRate).toBeGreaterThan(half.squealRate);
        for (const ground of [SURFACE.grass, SURFACE.gravel, SURFACE.sand, SURFACE.snow, SURFACE.water]) {
            expect(mix(all(ground), 15, 1).squeal).toBe(0);
        }
        // Two wheels on the road, or in the air
        const { asphalt, grass } = SURFACE;
        expect(mix(wheels(asphalt, grass, asphalt, grass), 15, 1).squeal).toBeCloseTo(full.squeal / 2, 9);
        expect(mix(wheels(-1, -1, -1, -1), 15, 1)).toMatchObject({ squeal: 0, rush: 0, grit: 0, planks: 0 });
        // Spinning on the spot squeals too
        expect(mix(all(asphalt), 0, 1).squeal).toBeGreaterThan(0.1);
    });

    it('roll louder with the speed, each ground in its own way', () => {
        for (const ground of [SURFACE.asphalt, SURFACE.gravel, SURFACE.grass, SURFACE.wood, SURFACE.water]) {
            const sum = (speed: number) => { const m = mix(all(ground), speed, 0); return m.rush + m.grit + m.planks; };
            expect(sum(0), `ground ${ground}`).toBe(0);
            expect(sum(25), `ground ${ground}`).toBeGreaterThan(sum(5));
        }
        const asphalt = mix(all(SURFACE.asphalt), 20, 0), gravel = mix(all(SURFACE.gravel), 20, 0), pier = mix(all(SURFACE.wood), 20, 0);
        expect(asphalt.grit).toBe(0);
        expect(gravel.grit).toBeGreaterThan(gravel.rush * 3);
        expect(pier.planks).toBeGreaterThan(pier.rush * 3);
        expect(mix(all(SURFACE.gravel), 20, 1).grit).toBeGreaterThan(gravel.grit);
        // Eight boards of 1.2 m per loop of a second: 9.6 m/s at its own speed
        expect(mix(all(SURFACE.wood), 9.6, 0).planksRate).toBeCloseTo(1, 9);
    });
});

describe('wind, struts and hits', () => {
    it('grow with their speed', () => {
        expect(windLevel(5)).toBe(0);
        expect(windLevel(50)).toBeGreaterThan(windLevel(25) * 3);
        expect(windLevel(500)).toBeLessThan(0.3);
        expect(strutThump(0.5)).toBe(0);
        expect(strutThump(3)).toBeGreaterThan(strutThump(1.5));
    });

    it('are a soft slap on a kerb, louder and deeper the harder, never as loud as a crash', () => {
        expect(kerbSound(0)).toBeNull();
        expect(kerbSound(0.2)).toBeNull();
        const [slow, fast] = [kerbSound(0.5)!, kerbSound(3.4)!];
        expect(fast.level).toBeGreaterThan(slow.level * 2);
        expect(fast.rate).toBeLessThan(slow.rate);
        expect(kerbSound(50)!.level).toBeLessThan(impactSound(11)!.level);
    });

    it('are a knock, a crunch or a crash by how hard they are', () => {
        expect(impactSound(0.5)).toBeNull();
        expect([1.5, 7, 20].map(speed => impactSound(speed)!.name)).toEqual(['knock', 'crunch', 'crash']);
        let last = 0;
        for (const speed of [1, 3.9, 6, 10.9, 14, 25]) {
            const { level } = impactSound(speed)!;
            expect(level, `${speed} m/s`).toBeGreaterThan(last);
            last = level;
        }
        expect(last).toBeLessThan(1);
    });
});

describe('a car nearby', () => {
    it('fades with the distance and is gone at the edge', () => {
        expect(distanceLevel(0)).toBeCloseTo(1, 9);
        expect(distanceLevel(9)).toBeCloseTo(0.5, 9);
        expect(distanceLevel(40)).toBeLessThan(0.12);
        expect(distanceLevel(HEARD_WITHIN - 0.01)).toBeLessThan(1e-4);
        expect(distanceLevel(HEARD_WITHIN + 50)).toBe(0);
    });

    it('sounds higher coming and lower going', () => {
        // A tenth of the speed of sound: 1 / (1 - 0.1)
        expect(doppler(34.3)).toBeCloseTo(1 / 0.9, 9);
        expect(doppler(-34.3)).toBeCloseTo(1 / 1.1, 9);
        expect(doppler(0)).toBe(1);
    });
});

// ---- The nodes ----

interface FakeParam { value: number; setTargetAtTime(value: number, at: number, seconds: number): void; target: number; seconds: number }
interface FakeNode { kind: string; gain: FakeParam; pan: FakeParam; frequency: FakeParam; playbackRate: FakeParam; to: FakeNode | null; buffer: { length: number } | null; loop: boolean; started: boolean; stopped: boolean }

function fakeContext() {
    const nodes: FakeNode[] = [];
    const param = (value: number): FakeParam => {
        let now = value;
        const own = {
            get value() { return now; },
            // Set at once: a step, only right before anything plays
            set value(next: number) { now = own.target = next; },
            target: value, seconds: 0,
            setTargetAtTime(next: number, _at: number, seconds: number) { own.target = next; own.seconds = seconds; }
        };
        return own;
    };
    const node = (kind: string) => {
        const own = {
            kind, gain: param(1), pan: param(0), frequency: param(350), playbackRate: param(1), Q: param(1), threshold: param(0), knee: param(0),
            ratio: param(1), attack: param(0), release: param(0), to: null as FakeNode | null, buffer: null, loop: false, started: false, stopped: false,
            connect(next: FakeNode) { own.to = next; }, disconnect() { own.to = null; }, start() { own.started = true; }, stop() { own.stopped = true; }
        };
        nodes.push(own as unknown as FakeNode);
        return own;
    };
    const context = {
        currentTime: 0,
        createBuffer: (_channels: number, length: number) => { const data = new Float32Array(length); return { length, getChannelData: () => data }; },
        createBufferSource: () => node('source'), createGain: () => node('gain'), createBiquadFilter: () => node('filter'),
        createDynamicsCompressor: () => node('limit'), createStereoPanner: () => node('pan')
    };
    const speakers = { kind: 'speakers' } as FakeNode;
    // How loud a node arrives at the speakers once all levels have settled
    const heard = (from: FakeNode): number => {
        let level = 1;
        for (let at: FakeNode | null = from; at !== speakers; at = at.to) {
            if (!at) return 0;
            if (at.kind === 'gain') level *= at.gain.target;
        }
        return level;
    };
    const sources = () => nodes.filter(one => one.kind === 'source' && one.started && !one.stopped);
    return { context: context as unknown as AudioContext, speakers: speakers as unknown as AudioNode, nodes, heard, sources };
}

const DT = 1 / 60;
const EAR = { x: 0, y: 0, z: 0, rightX: 1, rightZ: 0, vx: 0, vz: 0 };
const driving = (over: Partial<OwnCarSound> = {}): OwnCarSound => ({
    classId: 'bulli', redline: 5000, rpm: 900, throttle: 0, shifting: false, boosting: false, speed: 0, skid: 0, wheels: all(SURFACE.asphalt), scraping: 0, ...over
});
const passing = (id: string, x: number, over: Partial<OtherCarSound> = {}): OtherCarSound => ({
    id, classId: 'beetle', redline: 6000, rpm: 2000, throttle: 0.5, speed: 0, skid: 0, wheels: all(SURFACE.asphalt), x, y: 0, z: 0, vx: 0, vz: 0, ...over
});

describe('the cars\' nodes', () => {
    it('change every level smoothly and start silent', () => {
        const { context, speakers, nodes } = fakeContext();
        const sounds = new CarSounds(context, speakers);
        sounds.update(DT, driving({ rpm: 3000, throttle: 1, speed: 30, skid: 1 }), [passing('a', 10)], EAR);
        // Only the targets move: no gain was set at once after its start at 0
        const gains = nodes.filter(node => node.kind === 'gain');
        expect(gains.length).toBeGreaterThan(10);
        for (const node of gains) {
            expect(node.gain.value).toBe(0);
            if (node.gain.target !== 0) expect(node.gain.seconds).toBeGreaterThanOrEqual(0.02);
        }
    });

    it('play the engine of the car, at the speed of its crankshaft', () => {
        const { context, speakers, heard, sources } = fakeContext();
        const sounds = new CarSounds(context, speakers);
        // Exactly at the second layer, 0.36 of the redline, then a fifth more
        const loudest = () => sources().reduce((most, one) => (heard(one) > heard(most) ? one : most));
        for (let i = 0; i < 60; i++) sounds.update(DT, driving({ rpm: 1800, throttle: 1 }), [], EAR);
        expect(loudest().playbackRate.target).toBeCloseTo(1, 6);
        const pulling = heard(loudest());
        for (let i = 0; i < 60; i++) sounds.update(DT, driving({ rpm: 1980, throttle: 1 }), [], EAR);
        expect(loudest().playbackRate.target).toBeCloseTo(1.1, 6);
        // A gear change takes the load off, as does the pedal
        for (let i = 0; i < 60; i++) sounds.update(DT, driving({ rpm: 1800, throttle: 1, shifting: true }), [], EAR);
        expect(heard(loudest())).toBeLessThan(pulling * 0.6);
        expect(sources().filter(one => one.loop && heard(one) > 0.001)).toHaveLength(1);
        // Another car, another engine; the old one stops
        const before = sources().length;
        sounds.update(DT, driving({ classId: 'sport', redline: 7000 }), [], EAR);
        expect(sources()).toHaveLength(before);
    });

    it('hear the three nearest cars, on their side, and let them go softly', () => {
        const { context, speakers, nodes, heard, sources } = fakeContext();
        const sounds = new CarSounds(context, speakers);
        const alone = sources().length;
        const cars = [passing('far', 60), passing('right', 8), passing('left', -20), passing('middle', 30), passing('gone', 200)];
        sounds.update(DT, null, cars, EAR);
        sounds.update(DT, null, cars, EAR);
        const pans = nodes.filter(node => node.kind === 'pan');
        // right, left, middle: nearest first; +x is to the right of this ear
        expect(pans.map(node => Math.sign(node.pan.target))).toEqual([1, -1, 1]);
        const perVoice = (sources().length - alone) / 3;
        expect(Number.isInteger(perVoice)).toBe(true);
        const level = () => Math.max(...sources().map(heard));
        const near = level();
        expect(near).toBeGreaterThan(0);
        // The nearest leaves: it fades first, then its nodes stop and the next one takes its place
        const rest = cars.filter(car => car.id !== 'right');
        sounds.update(DT, null, rest, EAR);
        expect(sources()).toHaveLength(alone + 3 * perVoice);
        expect(nodes.filter(node => node.kind === 'pan')).toHaveLength(3);
        expect(level()).toBeLessThan(near);
        for (let i = 0; i < 60; i++) sounds.update(DT, null, rest, EAR);
        expect(sources()).toHaveLength(alone + 3 * perVoice);
        expect(nodes.filter(node => node.kind === 'pan')).toHaveLength(4);
        // None left
        for (let i = 0; i < 60; i++) sounds.update(DT, null, [], EAR);
        expect(sources()).toHaveLength(alone);
    });

    it('thump once for a strut pushed in, and go silent when asked', () => {
        const { context, speakers, heard, sources } = fakeContext();
        const sounds = new CarSounds(context, speakers);
        const hits = () => sources().filter(one => !one.loop).length;
        const own = driving({ speed: 20 });
        sounds.update(DT, own, [], EAR);
        expect(hits()).toBe(0);
        // 5 cm within a frame, 3 m/s; the next frames bring no second one
        own.wheels = own.wheels.map(wheel => ({ ...wheel, travel: 0.05 }));
        sounds.update(DT, own, [], EAR);
        expect(hits()).toBe(1);
        own.wheels = own.wheels.map(wheel => ({ ...wheel, travel: 0.1 }));
        sounds.update(DT, own, [], EAR);
        expect(hits()).toBe(1);
        expect(Math.max(...sources().map(heard))).toBeGreaterThan(0);
        sounds.silence();
        expect(Math.max(...sources().map(heard))).toBe(0);
    });

    it('scrape while the body drags, and rest while there is no own car', () => {
        const { context, speakers, heard, sources } = fakeContext();
        const sounds = new CarSounds(context, speakers);
        const loud = () => sources().filter(one => one.loop && heard(one) > 0.01).length;
        sounds.update(DT, driving({ rpm: 0 }), [], EAR);
        expect(loud()).toBe(0);
        sounds.update(DT, driving({ rpm: 0, scraping: 10 }), [], EAR);
        expect(loud()).toBe(1);
        sounds.update(DT, null, [], EAR);
        expect(loud()).toBe(0);
    });
});
