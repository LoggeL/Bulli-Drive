import { moonAt, sunAt } from '../../shared/map/daylight.js';
import type { MapAtmosphereSpec } from '../../shared/map/registry.js';
import { Air, sampleSkyTable, SKY_TABLE, SkyTableBuilder, type Rgb, type SkyTable } from './atmosphere.js';

// From the clock to light: what the sun, the moon, the sky and the haze of a
// map look like at a time of day, in the units the scene is lit in. The air
// model (atmosphere.ts) gives the colors and how they belong together; this
// module is the photographer: it opens the aperture as the sun goes down, so
// dusk and night stay readable, and lights the night with a full moon.
//
// Exposure stays at 1 all day. Instead the light of the sky and the sun is
// scaled, so lamps, brake lights and screens, whose brightness does not
// follow the sun, keep their look by day and glow in the dark.

export const DAYLIGHT = {
    // The sun outside the air, as the intensity of a directional light
    sun: 4.9,
    // Sky light against the model: bright buildings, thin cloud and a ground
    // that all send light back, which one sky without them does not have
    sky: 1.9,
    // Aperture over the sun's elevation (degrees): [elevation, sky, sun,
    // shade]. Shade is what the sky's light is worth on the ground against
    // how bright the sky itself looks: a photo of the dusk exposes for the
    // sky and loses the street, a game has to show both.
    aperture: [
        [18, 1, 1, 1.25], [10, 1.2, 1.15, 1.5], [5, 1.6, 1.3, 1.8], [2, 2.1, 1.45, 2.4], [0, 3.1, 1.8, 3.2],
        [-2, 7.5, 1.8, 3.8], [-4, 21, 1.8, 6.2], [-6, 40, 1.8, 6.2], [-9, 44, 1.8, 4.3]
    ] as const,
    // White balance: how far the eye goes along with a red sun (0 not at all,
    // 1 a white wall is white at sunset), with the sun high and on the
    // horizon. The sky keeps its colors.
    adaptation: { high: 0.42, low: 0.6 },
    // Ground and walls take a part of the sky's light only (envMapIntensity,
    // from 0.4): the shade on them that no map holds. With the sun gone that
    // light is all there is, and they would go darker than the cars on them;
    // they take at least this much then
    skyShare: { dusk: 0.9, night: 0.6 },
    // What the eye takes for white in the light of the sky once the sun has
    // set: a little blue, or bare ground is plain brown at dusk
    duskWhite: [0.84, 1, 1.28] as Rgb,
    // The blue hour: with the sun below the horizon the light overhead has
    // come a long way through the ozone layer, more than the model accounts
    // for, which leaves that sky brown. Color of the sky there and how much
    // of it (0..1) once the sun is `full` degrees high
    blueHour: { color: [0.42, 0.9, 2.4] as Rgb, share: 0.85, from: 1, full: -4 },
    // The night: sky radiance overhead and at the horizon, the moon's light
    nightZenith: [0.0107, 0.0203, 0.047] as Rgb,
    nightHorizon: [0.0385, 0.0556, 0.091] as Rgb,
    moon: 0.92,
    moonColor: [0.66, 0.79, 1] as Rgb,
    // Where the night takes over from the last light of the sun (degrees)
    nightFrom: -3,
    nightFull: -8,
    // Street lights and headlights come on between these (degrees)
    lampsFrom: 3.5,
    lampsFull: -2.5,
    // The light never comes flatter than this: shadows would have no end
    lowestLight: 3
};

const RAD = Math.PI / 180;
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const smooth = (from: number, to: number, x: number) => {
    const t = clamp01((x - from) / (to - from));
    return t * t * (3 - 2 * t);
};
const luminance = (c: Rgb) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

export interface Aperture { sky: number; sun: number; shade: number }

/** Scales of the sky's and the sun's light at an elevation of the sun (degrees). */
export function apertureAt(elevation: number): Aperture {
    const table = DAYLIGHT.aperture;
    const e = Math.min(table[0][0], Math.max(table[table.length - 1][0], elevation));
    let i = 1;
    while (e < table[i][0]) i++;
    const above = table[i - 1], below = table[i];
    const t = (e - below[0]) / (above[0] - below[0]);
    // Geometric: the light falls by factors, not by steps
    const at = (column: 1 | 2 | 3) => below[column] * (above[column] / below[column]) ** t;
    return { sky: at(1), sun: at(2), shade: at(3) };
}

/** 0 with the sun well up, 1 once it is on the horizon or below. */
const lowSun = (elevation: number) => 1 - smooth(0, 14, elevation);

/** Light of the same brightness, its color closer to white by the eye's adaptation. */
export function adapted(light: Rgb, elevation: number): Rgb {
    const { high, low } = DAYLIGHT.adaptation;
    const power = 1 - (high + (low - high) * lowSun(elevation));
    const before = luminance(light);
    if (before <= 0) return [0, 0, 0];
    const muted = light.map(c => (c / before) ** power) as Rgb;
    const scale = before / luminance(muted);
    return [muted[0] * scale, muted[1] * scale, muted[2] * scale];
}

/** How dark it is for lamps (0 day, 1 night) at an elevation of the sun (degrees). */
export function lampsAt(elevation: number): number {
    return 1 - smooth(DAYLIGHT.lampsFull, DAYLIGHT.lampsFrom, elevation);
}

/** The one shadow casting light: the sun, or the moon after dusk. */
export interface KeyLight {
    /** Compass azimuth and elevation (degrees) the light comes from */
    azimuth: number;
    elevation: number;
    /** Linear color times intensity */
    light: Rgb;
    /** The sun itself, for the disc in the sky */
    sunAzimuth: number;
    sunElevation: number;
    sunLight: Rgb;
    moonAzimuth: number;
    moonElevation: number;
    /** 0 day, 1 night: stars, moonlight */
    night: number;
    /** 0 off, 1 on: street lights, windows, headlights */
    lamps: number;
}

/** Sky, haze and shadow light at one time of day (a stage between which the look blends). */
export interface LightStage {
    clock: number;
    key: KeyLight;
    /** The dome's radiance table, scaled (atmosphere.ts SKY_TABLE) */
    table: SkyTable;
    /** Haze seen away from the sun and into it */
    fog: Rgb;
    fogSun: Rgb;
    /** How fast it changes from one to the other: exponent on the cosine of the angle to the sun */
    fogSpread: number;
    /** Light of the sky on level ground (irradiance) */
    ambient: Rgb;
    /** What the ground sends back up (radiance) */
    ground: Rgb;
    /** Weight of the sky's light on the ground (DAYLIGHT.aperture) */
    shade: number;
    /** How far that light is brought back to white (0..1), see skyShader.ts */
    neutral: number;
    /** The white it is brought back to */
    white: Rgb;
    /** Least part of the sky's light that ground and walls take (0..1) */
    skyShare: number;
    /** Light on the clouds: from the sun (or moon) and from the sky */
    cloudSun: Rgb;
    cloudSky: Rgb;
}

/** The light of one map over the day. */
export class LightModel {
    private readonly air: Air;

    constructor(readonly spec: MapAtmosphereSpec) {
        this.air = new Air({ ...spec.air, hazeTint: [...spec.air.hazeTint] });
    }

    key(clock: number): KeyLight {
        const sun = sunAt(this.spec.sunPath, clock);
        const moon = moonAt(clock);
        const aperture = apertureAt(sun.elevation).sun;
        const sunLight = this.air.sun(sun.elevation * RAD);
        // Gone when the last of the disc is below the horizon
        const up = smooth(-0.9, 0.9, sun.elevation);
        for (let i = 0; i < 3; i++) sunLight[i] *= DAYLIGHT.sun * aperture * up;
        const night = 1 - smooth(DAYLIGHT.nightFull, DAYLIGHT.nightFrom, sun.elevation);
        // Both lights are out while the direction changes over
        const byMoon = sun.elevation < DAYLIGHT.nightFrom;
        const light: Rgb = byMoon
            ? DAYLIGHT.moonColor.map(c => c * DAYLIGHT.moon * night) as Rgb
            : adapted(sunLight, sun.elevation);
        const from = byMoon ? moon : sun;
        return {
            azimuth: from.azimuth, elevation: Math.max(DAYLIGHT.lowestLight, from.elevation), light,
            sunAzimuth: sun.azimuth, sunElevation: sun.elevation, sunLight,
            moonAzimuth: moon.azimuth, moonElevation: moon.elevation,
            night, lamps: lampsAt(sun.elevation)
        };
    }

    /** Starts a stage; its table is computed in slices (LightStageBuilder.step). */
    stage(clock: number): LightStageBuilder {
        return new LightStageBuilder(this, this.air, clock);
    }
}

export class LightStageBuilder {
    private readonly table: SkyTableBuilder;
    private readonly key: KeyLight;
    private result: LightStage | null = null;

    constructor(private readonly model: LightModel, private readonly air: Air, private readonly clock: number) {
        this.key = model.key(clock);
        this.table = new SkyTableBuilder(air, this.key.sunElevation * RAD);
    }

    /** Computes up to `rows` more rows of the sky; the stage once it is complete. */
    step(rows: number): LightStage | null {
        if (!this.result && this.table.step(rows)) this.result = this.finish();
        return this.result;
    }

    /** The whole stage at once (map change, jump of the clock). */
    complete(): LightStage {
        return this.step(Infinity)!;
    }

    private finish(): LightStage {
        const { key, table: { table } } = this;
        const { groundAlbedo } = this.model.spec;
        const aperture = apertureAt(key.sunElevation);
        const scale = DAYLIGHT.sun * DAYLIGHT.sky * aperture.sky;
        const { data } = table;
        const { width, height } = SKY_TABLE;
        const { blueHour } = DAYLIGHT;
        const blue = blueHour.share * (1 - smooth(blueHour.full, blueHour.from, key.sunElevation));
        const tint = blueHour.color.map(c => c / luminance(blueHour.color)) as Rgb;
        // The same light in the color of the blue hour
        const cool = (color: Rgb, share: number) => {
            const light = luminance(color);
            return color.map((c, i) => c + (light * tint[i] - c) * share) as Rgb;
        };
        for (let n = 0; n < width * height; n++) {
            const up = Math.floor(n / width) / (height - 1);
            // Not in the glow low over the horizon (rows by the root of the elevation)
            const share = blue * smooth(0.22, 0.7, up);
            if (share > 0) cool([data[n * 4], data[n * 4 + 1], data[n * 4 + 2]], share).forEach((c, i) => { data[n * 4 + i] = c; });
            // The night sky, darkest overhead
            const h = (1 - up) ** 2.2;
            for (let i = 0; i < 3; i++) {
                const dark = DAYLIGHT.nightZenith[i] + (DAYLIGHT.nightHorizon[i] - DAYLIGHT.nightZenith[i]) * h;
                data[n * 4 + i] = data[n * 4 + i] * scale * (1 - key.night * 0.85) + dark * key.night;
            }
        }
        const nightLight = (i: number) => Math.PI * (DAYLIGHT.nightZenith[i] * 0.6 + DAYLIGHT.nightHorizon[i] * 0.4) * key.night;
        const ambient = cool(table.irradiance, blue * 0.5).map((e, i) => e * scale * (1 - key.night * 0.85) + nightLight(i)) as Rgb;
        table.irradiance = ambient;

        // Haze: the sky just above the horizon, a little bluer than there
        // (the ground's haze is not lit through a hundred kilometers of air).
        // With a low sun that air turns the whole horizon pink, while the
        // haze of the next few kilometers has the light of the sky above it
        const low = sampleSkyTable(table, 1.2 * RAD, 1.9), higher = sampleSkyTable(table, 12 * RAD, 1.9);
        const near = 0.62 - 0.3 * lowSun(key.sunElevation);
        const fog = low.map((c, i) => c * near + higher[i] * (1 - near)) as Rgb;
        const fogSun = sampleSkyTable(table, 1.2 * RAD, 0.12);
        // Fitted to the table 40 degrees beside the sun: by day a glare
        // around it, at dusk a glow over half the horizon
        const beside = sampleSkyTable(table, 1.2 * RAD, 0.7);
        const share = (luminance(beside) - luminance(fog)) / Math.max(1e-6, luminance(fogSun) - luminance(fog));
        const fogSpread = Math.min(9, Math.max(1.2, Math.log(Math.min(0.9, Math.max(0.05, share))) / Math.log(Math.cos(0.7))));

        const flat = Math.sin(Math.max(0, key.elevation) * RAD);
        // As bright as the ground is drawn: lit by the weighted sky
        const lit = (weight: number) => groundAlbedo.map((a, i) => a / Math.PI * (key.light[i] * flat + ambient[i] * weight) * 0.8) as Rgb;
        const ground = lit(aperture.shade), below = lit(1);

        // The sun reaches the clouds through less air than the ground: they
        // keep its light a little longer and paler
        const high = this.air.sun((Math.max(key.sunElevation, -1.5) + 2.2) * RAD);
        const highSun = smooth(-3.2, 1, key.sunElevation) * DAYLIGHT.sun * aperture.sun;
        const cloudSun = high.map((c, i) => c * highSun + DAYLIGHT.moonColor[i] * DAYLIGHT.moon * 0.3 * key.night) as Rgb;
        const overhead = sampleSkyTable(table, 55 * RAD, 1.6);
        const cloudSky = overhead.map((c, i) => c * 0.75 + luminance(low) * 0.25 + below[i] * 0.12) as Rgb;
        const set = 1 - smooth(-2.5, 5, key.sunElevation);
        const white = DAYLIGHT.duskWhite.map(c => 1 + (c - 1) * set) as Rgb;
        const { dusk, night } = DAYLIGHT.skyShare;
        const skyShare = lowSun(key.sunElevation) * (dusk + (night - dusk) * key.night);
        return { clock: this.clock, key, table, fog, fogSun, fogSpread, ambient, ground, shade: aperture.shade, neutral: 0.35 + 0.4 * lowSun(key.sunElevation) * (1 - key.night), white, skyShare, cloudSun, cloudSky };
    }
}

// --- Stages of the day --------------------------------------------------------------

// Clocks of the stages between which sky, haze and reflections are blended:
// close together where the light changes fast
const STAGES: readonly number[] = [
    0, 3, 4.8, 5.3, 5.6, 5.85, 6.1, 6.4, 6.8, 7.4, 8.4, 10, 12, 14, 15.2, 16.2, 16.9, 17.35, 17.7, 17.95, 18.2, 18.5, 18.85, 19.4, 21
];

/** The two stages around a clock and the way from the first to the second (0..1). */
export function stagesAround(clock: number): { from: number; to: number; next: number; t: number } {
    const n = STAGES.length;
    let i = n - 1;
    while (i > 0 && STAGES[i] > clock) i--;
    const from = STAGES[i], to = STAGES[(i + 1) % n];
    const span = (to - from + 24) % 24;
    return { from, to, next: STAGES[(i + 2) % n], t: clamp01((clock - from) / span) };
}
