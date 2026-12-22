import * as THREE from 'three';
import { afterAll, describe, expect, it } from 'vitest';
import { MAP_REGISTRY } from '../../src/shared/map/registry.js';
import { Air, CLEAR_AIR, sampleSkyTable, SkyTableBuilder, transmittance, type Rgb } from '../../src/client/render/atmosphere.js';
import { adapted, apertureAt, lampsAt, LightModel, stagesAround } from '../../src/client/render/daylight.js';
import { applyHaze, applyLight, sunDirectionFor, WORLD_UNIFORMS } from '../../src/client/render/look.js';

const RAD = Math.PI / 180;
const luminance = (c: Rgb) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

describe('light through the air', () => {
    it('lets the blue out first: the sun turns red and dim towards the horizon', () => {
        let last: Rgb = [1, 1, 1];
        for (const elevation of [90, 45, 20, 8, 3, 0.5]) {
            const sun = transmittance(CLEAR_AIR, 0, Math.sin(elevation * RAD));
            expect(sun[0], `${elevation}`).toBeGreaterThan(sun[1]);
            expect(sun[1], `${elevation}`).toBeGreaterThan(sun[2]);
            expect(luminance(sun), `${elevation}`).toBeLessThan(luminance(last));
            expect(sun[0] / sun[2], `${elevation}`).toBeGreaterThan(last[0] / last[2]);
            last = [...sun];
        }
        // Below the ground's edge nothing is left
        expect(transmittance(CLEAR_AIR, 0, Math.sin(-3 * RAD))).toEqual([0, 0, 0]);
    });

    it('matches the measured zenith air: about 91 % red, 86 % green, 76 % blue', () => {
        // Rayleigh optical depth 0.046 / 0.108 / 0.265 (Bucholtz 1995 for
        // 680/550/440 nm), a clear day's haze 0.005, ozone up to 0.028
        const sun = transmittance(CLEAR_AIR, 0, 1);
        expect(sun[0]).toBeCloseTo(0.94, 1);
        expect(sun[1]).toBeCloseTo(0.86, 1);
        expect(sun[2]).toBeCloseTo(0.76, 1);
    });

    it('makes a day sky blue overhead and paler at the horizon, a dusk red in the west only', () => {
        const air = new Air({ ...CLEAR_AIR });
        const noon = new SkyTableBuilder(air, 45 * RAD);
        noon.step(Infinity);
        const zenith = sampleSkyTable(noon.table, 80 * RAD, 2), horizon = sampleSkyTable(noon.table, 2 * RAD, 2);
        expect(zenith[2] / zenith[0]).toBeGreaterThan(2.5);
        expect(horizon[2] / horizon[0]).toBeLessThan(zenith[2] / zenith[0]);
        expect(luminance(horizon)).toBeGreaterThan(luminance(zenith));

        const dusk = new SkyTableBuilder(air, -1 * RAD);
        dusk.step(Infinity);
        const west = sampleSkyTable(dusk.table, 1.5 * RAD, 0), east = sampleSkyTable(dusk.table, 25 * RAD, Math.PI);
        expect(west[0]).toBeGreaterThan(west[2]);
        expect(east[2]).toBeGreaterThan(east[0]);
    });

    it('gives the same table in slices as in one go', () => {
        const whole = new SkyTableBuilder(new Air({ ...CLEAR_AIR }), 0.4);
        whole.step(Infinity);
        const sliced = new SkyTableBuilder(new Air({ ...CLEAR_AIR }), 0.4);
        let steps = 0;
        while (!sliced.step(3)) steps++;
        expect(steps).toBeGreaterThan(5);
        expect(sliced.table.data).toEqual(whole.table.data);
        expect(sliced.table.irradiance).toEqual(whole.table.irradiance);
    });
});

describe('the light over the day', () => {
    const model = new LightModel(MAP_REGISTRY['bulli-bay'].atmosphere);

    it('opens the aperture without a step as the sun goes down', () => {
        let last = apertureAt(30);
        for (let e = 30; e >= -20; e -= 0.1) {
            const now = apertureAt(e);
            for (const part of ['sky', 'sun'] as const) {
                expect(now[part] / last[part], `${part} at ${e}`).toBeGreaterThanOrEqual(1 - 1e-9);
                expect(now[part] / last[part], `${part} at ${e}`).toBeLessThan(1.08);
            }
            // The ground's share peaks at dusk and falls again as the moon
            // takes over
            expect(Math.abs(Math.log(now.shade / last.shade)), `shade at ${e}`).toBeLessThan(0.05);
            last = now;
        }
    });

    it('changes from sun to moon while neither lights the scene', () => {
        // The direction jumps over at some clock; whatever it is, the light
        // on both sides of the jump has to be out
        let last = model.key(17), jumps = 0;
        for (let clock = 17; clock < 19.5; clock += 0.002) {
            const key = model.key(clock);
            if (Math.abs(key.azimuth - last.azimuth) > 5) {
                jumps++;
                expect(luminance(last.light)).toBeLessThan(0.01);
                expect(luminance(key.light)).toBeLessThan(0.01);
            }
            last = key;
        }
        expect(jumps).toBe(1);
        // Moonlight later: cool, a fraction of the sun's
        const night = model.key(22).light, day = model.key(15).light;
        expect(night[2]).toBeGreaterThan(night[0]);
        expect(luminance(night)).toBeGreaterThan(0.3);
        expect(luminance(night)).toBeLessThan(luminance(day) / 3);
    });

    it('keeps the brightness of a red sun while the eye goes along with its color', () => {
        const red: Rgb = [2, 0.8, 0.2];
        const seen = adapted(red, 40);
        expect(luminance(seen)).toBeCloseTo(luminance(red), 6);
        expect(seen[0] / seen[2]).toBeLessThan(red[0] / red[2]);
        expect(seen[0]).toBeGreaterThan(seen[1]);
        expect(adapted([1, 1, 1], 40)).toEqual([1, 1, 1]);
        expect(adapted([0, 0, 0], 40)).toEqual([0, 0, 0]);
        // More so at sunset, when all the light is red
        const atSunset = adapted(red, 1);
        expect(atSunset[0] / atSunset[2]).toBeLessThan(seen[0] / seen[2]);
        expect(atSunset[0]).toBeGreaterThan(atSunset[2]);
    });

    it('keeps the haze in step with the sky: a glow over half the horizon at dusk, none at noon', () => {
        const luminanceAt = (clock: number, azimuth: number) => {
            const { fog, fogSun, fogSpread, table } = model.stage(clock).complete();
            // As in look.ts bulliFogColor
            const s = Math.max(Math.cos(azimuth), 1e-4);
            const share = s ** fogSpread * 0.7 + s ** (fogSpread * 10) * 0.3;
            const haze = fog.map((c, i) => c + (fogSun[i] - c) * share) as Rgb;
            return { haze: luminance(haze), sky: luminance(sampleSkyTable(table, 2 * RAD, azimuth)) };
        };
        // No dark band and no bright one between the sea and the sky above
        for (const clock of [13, 17.8, 18.3]) {
            for (const azimuth of [0.12, 0.7]) {
                const { haze, sky } = luminanceAt(clock, azimuth);
                expect(haze / sky, `${clock} ${azimuth}`).toBeGreaterThan(0.6);
                expect(haze / sky, `${clock} ${azimuth}`).toBeLessThan(1.6);
            }
        }
        // Away from the sunset the haze is not as pink as the sky low over it
        const { fog, table } = model.stage(17.95).complete();
        const low = sampleSkyTable(table, 1.2 * RAD, 1.9);
        expect(fog[0] / fog[2]).toBeLessThan(low[0] / low[2] * 0.9);
        expect(fog[2] / fog[0]).toBeLessThan(2);
        expect(luminanceAt(18.3, 0.7).haze).toBeGreaterThan(luminanceAt(18.3, 2.5).haze * 1.5);
    });

    it('lights the lamps after sunset, not in the afternoon', () => {
        expect(lampsAt(15)).toBe(0);
        expect(lampsAt(0)).toBeGreaterThan(0.2);
        expect(lampsAt(-3)).toBe(1);
        expect(model.key(15).lamps).toBe(0);
        expect(model.key(22).lamps).toBe(1);
    });

    it('goes from stage to stage without a gap, also over midnight', () => {
        for (let clock = 0; clock < 24; clock += 0.05) {
            const { from, to, next, t } = stagesAround(clock);
            expect(t).toBeGreaterThanOrEqual(0);
            expect(t).toBeLessThanOrEqual(1);
            const span = (to - from + 24) % 24;
            expect((from + t * span) % 24, `${clock}`).toBeCloseTo(clock, 6);
            // What is prepared ahead is what follows
            expect(stagesAround(to).to).toBe(next);
        }
    });
});

describe('the light of a map in the shaders', () => {
    afterAll(() => applyHaze(MAP_REGISTRY['bulli-bay'].atmosphere));

    it('reaches the uniforms, the lights and the fog on all maps', () => {
        const scene = new THREE.Scene();
        const sun = new THREE.DirectionalLight(0xffffff, 1);
        const hemi = new THREE.HemisphereLight(0xffffff, 0x444444, 1);
        const { uSunDir, uFogColor } = WORLD_UNIFORMS;
        for (const [id, { atmosphere: spec }] of Object.entries(MAP_REGISTRY)) {
            const model = new LightModel(spec);
            const stage = model.stage(spec.hour).complete();
            const { key } = stage;
            applyHaze(spec);
            applyLight(key, stage, stage, 0, { scene, sun, hemi });

            // The uniform objects are shared by every compiled program
            expect(WORLD_UNIFORMS.uSunDir).toBe(uSunDir);
            expect(WORLD_UNIFORMS.uFogColor).toBe(uFogColor);
            expect(uSunDir.value.distanceTo(sunDirectionFor(key.azimuth, key.elevation)), id).toBeLessThan(1e-6);
            expect(WORLD_UNIFORMS.uFogDensity.value, id).toBeCloseTo(1 / spec.hazeLength, 10);
            expect(WORLD_UNIFORMS.uFogMax.value, id).toBe(spec.hazeMax);
            expect((scene.fog as THREE.Fog).color.equals(uFogColor.value), id).toBe(true);

            // Color times intensity is the light, whatever its peak
            for (const [channel, i] of [['r', 0], ['g', 1], ['b', 2]] as const) {
                expect(sun.color[channel] * sun.intensity, id).toBeCloseTo(key.light[i], 5);
            }
            // The sky's light the same way, but brought closer to white like
            // the environment map the other tiers are lit by
            const fromSky = hemi.color.toArray().map(c => c * hemi.intensity) as Rgb;
            expect(luminance(fromSky), id).toBeCloseTo(luminance(stage.ambient) * stage.shade, 5);
            expect(fromSky[2] / fromSky[0], id).toBeLessThan(stage.ambient[2] / stage.ambient[0]);
            expect(fromSky[2], id).toBeGreaterThan(fromSky[0]);
        }
    });

    it('is a neutral afternoon: warm sun, blue shade, haze that is not brown', () => {
        for (const id of ['bulli-bay', 'alpen-pass'] as const) {
            const { atmosphere: spec } = MAP_REGISTRY[id];
            const stage = new LightModel(spec).stage(spec.hour).complete();
            const { light } = stage.key;
            expect(light[0], id).toBeGreaterThan(light[2]);
            // Warm, not orange
            expect(light[0] / light[2], id).toBeLessThan(1.6);
            expect(stage.ambient[2], id).toBeGreaterThan(stage.ambient[0]);
            expect(stage.fog[2], id).toBeGreaterThan(stage.fog[0]);
            // Sun and shade: a photo needs a clear difference, two to six stops of 1.5
            const ratio = luminance(light) * Math.sin(stage.key.elevation * RAD) / (luminance(stage.ambient) * stage.shade);
            expect(ratio, id).toBeGreaterThan(1.3);
            expect(ratio, id).toBeLessThan(6);
        }
    });

    it('gets darker from the afternoon to the night, never darker than the night on the way', () => {
        // Bare ground takes half of the sky's light by day (terrain.ts)
        const OWN_SHARE = 0.5;
        for (const [id, { atmosphere: spec }] of Object.entries(MAP_REGISTRY)) {
            const model = new LightModel(spec);
            const ground = (clock: number) => {
                const { key, ambient, shade, skyShare } = model.stage(clock).complete();
                return luminance(key.light) * Math.sin(Math.max(0, key.elevation) * RAD)
                    + luminance(ambient) * shade * Math.max(OWN_SHARE, skyShare);
            };
            expect(model.stage(12).complete().skyShare, id).toBe(0);
            const night = ground(23);
            expect(ground(12), id).toBeGreaterThan(3 * night);
            for (let clock = 12; clock < 23; clock += 0.1) expect(ground(clock), `${id} at ${clock.toFixed(1)}`).toBeGreaterThan(0.7 * night);
        }
    });

    it('is blue, not brown, on open ground once the sun has set', () => {
        const { atmosphere: spec } = MAP_REGISTRY['bulli-bay'];
        const model = new LightModel(spec);
        const hemi = new THREE.HemisphereLight();
        // From right after sunset to the night
        for (const clock of [18.15, 18.3, 18.5, 19]) {
            const stage = model.stage(clock).complete();
            expect(stage.key.sunElevation).toBeLessThan(0);
            applyLight(stage.key, stage, stage, 0, { scene: new THREE.Scene(), hemi });
            expect(hemi.color.b, `${clock}`).toBeGreaterThan(1.15 * hemi.color.r);
        }
    });

    it('has its blue hour: overhead the sky turns from grey to blue after sunset, the glow in the west stays red', () => {
        const model = new LightModel(MAP_REGISTRY['bulli-bay'].atmosphere);
        for (const clock of [18.2, 18.3, 18.45]) {
            const { table, key } = model.stage(clock).complete();
            expect(key.sunElevation, `sun at ${clock}`).toBeLessThan(-1);
            for (const azimuth of [0, 1.5, 3]) {
                const [r, g, b] = sampleSkyTable(table, 50 * RAD, azimuth);
                expect(b / r, `overhead at ${clock}`).toBeGreaterThan(1.8);
                expect(b / g, `overhead at ${clock}`).toBeGreaterThan(1.3);
            }
            const west = sampleSkyTable(table, 1.5 * RAD, 0);
            expect(west[0] / west[2], `west at ${clock}`).toBeGreaterThan(1.5);
        }
    });

    it('keeps the maps apart: desert dust is warmer than mountain air', () => {
        const fogOf = (id: 'alpen-pass' | 'stunt-forge') => {
            const { atmosphere: spec } = MAP_REGISTRY[id];
            return new LightModel(spec).stage(15).complete().fog;
        };
        const alps = fogOf('alpen-pass'), desert = fogOf('stunt-forge');
        expect(desert[0] / desert[2]).toBeGreaterThan(alps[0] / alps[2] * 1.05);
    });
});
