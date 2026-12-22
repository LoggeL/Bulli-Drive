// Clear air as light sees it: single scattering of the sun by air (Rayleigh),
// haze (Mie) and the ozone layer's absorption, plus the light scattered more
// than once as an isotropic term (Hillaire 2020, "A Scalable and Production
// Ready Sky"). Everything the look needs of the sky comes from here, so sun,
// sky, haze and the light in the shadows always belong together: the sun's
// color through the air, the sky's radiance as a small table for the dome
// (sky.ts), the haze color towards the horizon and the light the ground gets.
//
// Pure numbers on the CPU (no three, no GPU): one table costs about a
// millisecond and is built in slices over several frames (SkyTableBuilder),
// so phones do not stutter and a lost context takes nothing with it.
//
// Units: kilometers; radiance for a sun of irradiance 1 outside the air.

export type Rgb = [number, number, number];

export interface AirSpec {
    /** Air density against sea level air (1): deeper blue below 1, milky above */
    rayleigh: number;
    /** Haze against a clear day (1); dust and sea spray above */
    haze: number;
    /** Color of the haze particles (1 = neutral; desert dust absorbs blue) */
    hazeTint: Rgb;
    /** Ozone against the normal layer (1): the blue of the twilight zenith */
    ozone: number;
}

export const CLEAR_AIR: AirSpec = { rayleigh: 1, haze: 1, hazeTint: [1, 1, 1], ozone: 1 };

const GROUND_RADIUS = 6360;
const TOP = 80;
const RAYLEIGH: Rgb = [5.802e-3, 13.558e-3, 33.1e-3];
const RAYLEIGH_HEIGHT = 8;
const HAZE_SCATTER = 3.996e-3;
const HAZE_ABSORB = 0.44e-3;
const HAZE_HEIGHT = 1.2;
const HAZE_G = 0.78;
const OZONE: Rgb = [0.65e-3, 1.881e-3, 0.085e-3];
const OZONE_HEIGHT = 25;
const OZONE_WIDTH = 15;
// The viewer: a car a little above the sea
const VIEW_HEIGHT = 0.1;

// Chapman function: how much more air a slanted ray crosses than a vertical
// one, for an exponential atmosphere on a sphere (Schueler 2012). x: radius
// over the scale height, mu: cosine of the zenith angle.
function chapman(x: number, mu: number): number {
    const c = Math.sqrt(Math.PI / 2 * x);
    if (mu >= 0) return c / ((c - 1) * mu + 1);
    const sin = Math.sqrt(Math.max(0, 1 - mu * mu));
    const x0 = sin * x;
    const c0 = Math.sqrt(Math.PI / 2 * x0);
    // Down to the lowest point of the ray and up again
    return Math.max(0, 2 * c0 * Math.exp(Math.min(x - x0, 60)) - c / ((c - 1) * -mu + 1));
}

/** Share of the light that comes through the air from outside to a height h, direction mu (0 below the horizon). */
export function transmittance(air: AirSpec, h: number, mu: number, out: Rgb = [0, 0, 0]): Rgb {
    const r = GROUND_RADIUS + h;
    // The ground's edge, softened over the size of the sun's disc
    const horizon = -Math.sqrt(Math.max(0, 1 - (GROUND_RADIUS / r) ** 2));
    const visible = Math.min(1, Math.max(0, (mu - horizon) / 0.012 + 0.5));
    if (visible === 0) {
        out[0] = out[1] = out[2] = 0;
        return out;
    }
    const m = Math.max(mu, horizon + 1e-4);
    const airPath = air.rayleigh * RAYLEIGH_HEIGHT * Math.exp(-h / RAYLEIGH_HEIGHT) * chapman(r / RAYLEIGH_HEIGHT, m);
    const hazePath = air.haze * HAZE_HEIGHT * Math.exp(-h / HAZE_HEIGHT) * chapman(r / HAZE_HEIGHT, m);
    // The ozone layer as a thin shell; above it nothing is left to cross
    const shell = Math.max(0, Math.min(1, (OZONE_HEIGHT + OZONE_WIDTH - h) / (2 * OZONE_WIDTH)));
    const sinShell = r / (GROUND_RADIUS + OZONE_HEIGHT) * Math.sqrt(Math.max(0, 1 - m * m));
    const ozonePath = air.ozone * OZONE_WIDTH * shell / Math.sqrt(Math.max(0.004, 1 - Math.min(1, sinShell) ** 2));
    for (let i = 0; i < 3; i++) {
        const haze = HAZE_SCATTER * hazePath * (2 - air.hazeTint[i]) + HAZE_ABSORB * hazePath;
        out[i] = visible * Math.exp(-(RAYLEIGH[i] * airPath + haze + OZONE[i] * ozonePath));
    }
    return out;
}

const rayleighPhase = (c: number) => 3 / (16 * Math.PI) * (1 + c * c);
// Cornette-Shanks: a strong forward peak, the glare around the sun
function hazePhase(c: number): number {
    const g2 = HAZE_G * HAZE_G;
    return 3 / (8 * Math.PI) * (1 - g2) * (1 + c * c) / ((2 + g2) * Math.pow(1 + g2 - 2 * HAZE_G * c, 1.5));
}

// Distance from height h in direction mu to the top of the air or the ground
function rayLength(h: number, mu: number): number {
    const r = GROUND_RADIUS + h;
    const ground = r * r * (mu * mu - 1) + GROUND_RADIUS * GROUND_RADIUS;
    if (mu < 0 && ground >= 0) return Math.max(0, -r * mu - Math.sqrt(ground));
    return -r * mu + Math.sqrt(r * r * (mu * mu - 1) + (GROUND_RADIUS + TOP) ** 2);
}

const MS_HEIGHTS = 6, MS_SUNS = 14;
const MS_MU_MIN = -0.35;

/**
 * Light that was scattered more than once, per height and sun angle: the
 * light a point gets from all directions after one scattering, and the share
 * of it that is scattered on again and again (a geometric series).
 */
function multipleScattering(air: AirSpec): Float32Array {
    const table = new Float32Array(MS_HEIGHTS * MS_SUNS * 3);
    const sunT: Rgb = [0, 0, 0];
    const directions = 5, turns = 4, steps = 9;
    for (let hi = 0; hi < MS_HEIGHTS; hi++) {
        const h = 0.05 + (hi / (MS_HEIGHTS - 1)) ** 2 * 40;
        for (let si = 0; si < MS_SUNS; si++) {
            const muS = msMu(si);
            const sinS = Math.sqrt(Math.max(0, 1 - muS * muS));
            const once: Rgb = [0, 0, 0], again: Rgb = [0, 0, 0];
            for (let a = 0; a < directions * 2; a++) {
                const mu = -1 + (a + 0.5) / directions;
                const sin = Math.sqrt(1 - mu * mu);
                const length = rayLength(h, mu);
                for (let b = 0; b < turns; b++) {
                    const cosSun = mu * muS + sin * sinS * Math.cos((b + 0.5) / turns * Math.PI);
                    const phase = 1 / (4 * Math.PI);
                                    const depth: Rgb = [0, 0, 0];
                    let t = 0;
                    for (let s = 0; s < steps; s++) {
                        const t1 = ((s + 1) / steps) ** 2 * length;
                        const dt = t1 - t, tm = (t + t1) / 2;
                        t = t1;
                        const r = Math.sqrt((GROUND_RADIUS + h) ** 2 + tm * tm + 2 * (GROUND_RADIUS + h) * mu * tm);
                        const hs = Math.max(0, r - GROUND_RADIUS);
                        const muSample = ((GROUND_RADIUS + h) * muS + tm * cosSun) / r;
                        transmittance(air, hs, muSample, sunT);
                        const rho = air.rayleigh * Math.exp(-hs / RAYLEIGH_HEIGHT), haze = air.haze * Math.exp(-hs / HAZE_HEIGHT);
                        for (let i = 0; i < 3; i++) {
                            const scatter = RAYLEIGH[i] * rho + HAZE_SCATTER * haze * air.hazeTint[i];
                            const extinct = extinction(air, i, hs, rho, haze);
                            const T = Math.exp(-(depth[i] + extinct * dt / 2));
                            depth[i] += extinct * dt;
                            once[i] += T * scatter * sunT[i] * phase * dt;
                            again[i] += T * scatter * phase * dt;
                        }
                    }
                    // The lit ground (albedo 0.25) under the ray
                    if (mu < 0) {
                        transmittance(air, 0, muS, sunT);
                        for (let i = 0; i < 3; i++) once[i] += Math.exp(-depth[i]) * 0.25 / Math.PI * Math.max(0, muS) * sunT[i];
                    }
                }
            }
            const weight = 4 * Math.PI / (directions * 2 * turns);
            for (let i = 0; i < 3; i++) {
                const first = once[i] * weight / (4 * Math.PI), share = Math.min(0.9, again[i] * weight);
                table[(hi * MS_SUNS + si) * 3 + i] = first / (1 - share);
            }
        }
    }
    return table;
}

const msMu = (index: number) => MS_MU_MIN + (1 - MS_MU_MIN) * (index / (MS_SUNS - 1)) ** 1.6;

function extinction(air: AirSpec, i: number, h: number, rho: number, haze: number): number {
    const ozone = Math.max(0, 1 - Math.abs(h - OZONE_HEIGHT) / OZONE_WIDTH) * air.ozone;
    return RAYLEIGH[i] * rho + (HAZE_SCATTER * (2 - air.hazeTint[i]) + HAZE_ABSORB) * haze + OZONE[i] * ozone;
}

const VIEW_STEPS = 16;

/** The air of one map: the parts of the sky's light that do not depend on the sun's place. */
export class Air {
    private readonly multiple: Float32Array;

    constructor(readonly spec: AirSpec) {
        this.multiple = multipleScattering(spec);
    }

    private scatteredAgain(h: number, mu: number, i: number): number {
        const x = Math.sqrt(Math.max(0, Math.min(1, (h - 0.05) / 40))) * (MS_HEIGHTS - 1);
        const y = Math.pow(Math.max(0, Math.min(1, (mu - MS_MU_MIN) / (1 - MS_MU_MIN))), 1 / 1.6) * (MS_SUNS - 1);
        const x0 = Math.min(MS_HEIGHTS - 2, Math.floor(x)), y0 = Math.min(MS_SUNS - 2, Math.floor(y));
        const fx = x - x0, fy = y - y0;
        const at = (a: number, b: number) => this.multiple[(a * MS_SUNS + b) * 3 + i];
        return (at(x0, y0) * (1 - fy) + at(x0, y0 + 1) * fy) * (1 - fx) + (at(x0 + 1, y0) * (1 - fy) + at(x0 + 1, y0 + 1) * fy) * fx;
    }

    /**
     * Sky radiance in a direction: its elevation, the azimuth away from the
     * sun and the sun's elevation (radians), for a sun of irradiance 1.
     */
    radiance(elevation: number, azimuth: number, sunElevation: number, out: Rgb = [0, 0, 0]): Rgb {
        const mu = Math.sin(Math.max(elevation, 0.002)), sin = Math.sqrt(1 - mu * mu);
        const muS = Math.sin(sunElevation), sinS = Math.cos(sunElevation);
        const cosSun = mu * muS + sin * sinS * Math.cos(azimuth);
        const pr = rayleighPhase(cosSun), ph = hazePhase(cosSun);
        const r0 = GROUND_RADIUS + VIEW_HEIGHT;
        const length = rayLength(VIEW_HEIGHT, mu);
        out[0] = out[1] = out[2] = 0;
        let d0 = 0, d1 = 0, d2 = 0;
        const sunT = this.sunT;
        let t = 0;
        for (let s = 0; s < VIEW_STEPS; s++) {
            const t1 = ((s + 1) / VIEW_STEPS) ** 2 * length;
            const dt = t1 - t, tm = (t + t1) / 2;
            t = t1;
            const r = Math.sqrt(r0 * r0 + tm * tm + 2 * r0 * mu * tm);
            const h = r - GROUND_RADIUS;
            const muSample = (r0 * muS + tm * cosSun) / r;
            transmittance(this.spec, h, muSample, sunT);
            const rho = this.spec.rayleigh * Math.exp(-h / RAYLEIGH_HEIGHT), haze = this.spec.haze * Math.exp(-h / HAZE_HEIGHT);
            for (let i = 0; i < 3; i++) {
                const air = RAYLEIGH[i] * rho, dust = HAZE_SCATTER * haze * this.spec.hazeTint[i];
                const extinct = extinction(this.spec, i, h, rho, haze);
                const depth = i === 0 ? d0 : i === 1 ? d1 : d2;
                const step = extinct * dt;
                // The slice's own absorption, integrated
                const through = Math.exp(-depth) * (step > 1e-5 ? (1 - Math.exp(-step)) / extinct : dt);
                out[i] += through * ((air * pr + dust * ph) * sunT[i] + (air + dust) * this.scatteredAgain(h, muSample, i));
                if (i === 0) d0 += step; else if (i === 1) d1 += step; else d2 += step;
            }
        }
        return out;
    }

    private readonly sunT: Rgb = [0, 0, 0];

    /** The sun's color on the ground (1 = no loss in the air). */
    sun(sunElevation: number, out: Rgb = [0, 0, 0]): Rgb {
        return transmittance(this.spec, VIEW_HEIGHT, Math.sin(sunElevation), out);
    }
}

// --- The table the dome samples --------------------------------------------------

// Azimuth away from the sun (0 to 180°, the sky is symmetric) by elevation
// (0 to 90°, finer towards the horizon). sky.ts has the same mapping in GLSL.
export const SKY_TABLE = { width: 24, height: 32 };

const tableAzimuth = (x: number) => (x / (SKY_TABLE.width - 1)) ** 1.5 * Math.PI;
const tableElevation = (y: number) => (y / (SKY_TABLE.height - 1)) ** 2 * Math.PI / 2;

export interface SkyTable {
    /** RGBA rows from the horizon up (alpha 1), radiance for a sun of 1 */
    data: Float32Array;
    /** Light of the whole sky on level ground (irradiance) */
    irradiance: Rgb;
}

/** Fills a sky table in slices (rows), so its cost spreads over frames. */
export class SkyTableBuilder {
    readonly table: SkyTable = { data: new Float32Array(SKY_TABLE.width * SKY_TABLE.height * 4), irradiance: [0, 0, 0] };
    private row = 0;
    private readonly rgb: Rgb = [0, 0, 0];

    constructor(private readonly air: Air, private readonly sunElevation: number) {}

    /** Computes up to `rows` more rows; true when the table is complete. */
    step(rows: number): boolean {
        const { width, height } = SKY_TABLE;
        for (let n = 0; n < rows && this.row < height; n++, this.row++) {
            const elevation = tableElevation(this.row);
            const below = this.row > 0 ? tableElevation(this.row - 1) : 0, above = this.row < height - 1 ? tableElevation(this.row + 1) : Math.PI / 2;
            const band = (above - below) / 2 * Math.cos(elevation) * Math.sin(elevation);
            for (let x = 0; x < width; x++) {
                const azimuth = tableAzimuth(x);
                const left = x > 0 ? tableAzimuth(x - 1) : 0, right = x < width - 1 ? tableAzimuth(x + 1) : Math.PI;
                this.air.radiance(elevation, azimuth, this.sunElevation, this.rgb);
                const o = (this.row * width + x) * 4;
                for (let i = 0; i < 3; i++) {
                    this.table.data[o + i] = this.rgb[i];
                    // Both halves of the sky
                    this.table.irradiance[i] += this.rgb[i] * band * (right - left);
                }
                this.table.data[o + 3] = 1;
            }
        }
        return this.row >= height;
    }
}

/** Reads a table like the dome's shader does (bilinear). */
export function sampleSkyTable(table: SkyTable, elevation: number, azimuth: number, out: Rgb = [0, 0, 0]): Rgb {
    const { width, height } = SKY_TABLE;
    const x = Math.pow(Math.min(1, Math.abs(azimuth) / Math.PI), 1 / 1.5) * (width - 1);
    const y = Math.sqrt(Math.max(0, Math.min(1, elevation / (Math.PI / 2)))) * (height - 1);
    const x0 = Math.min(width - 2, Math.floor(x)), y0 = Math.min(height - 2, Math.floor(y));
    const fx = x - x0, fy = y - y0;
    for (let i = 0; i < 3; i++) {
        const at = (a: number, b: number) => table.data[(b * width + a) * 4 + i];
        out[i] = (at(x0, y0) * (1 - fx) + at(x0 + 1, y0) * fx) * (1 - fy) + (at(x0, y0 + 1) * (1 - fx) + at(x0 + 1, y0 + 1) * fx) * fy;
    }
    return out;
}
