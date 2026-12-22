import { LOOK } from '../../src/client/render/look.js';

// What the screen shows of a linear colour: three's AgXToneMapping with the
// game's contrast and saturation (look.ts installGrade), as in the shader.
// Matrices by columns, like the GLSL chunk tonemapping_pars_fragment.

type Vec = readonly number[];
const mul = (m: readonly Vec[], v: Vec) => [0, 1, 2].map(row => m[0][row] * v[0] + m[1][row] * v[1] + m[2][row] * v[2]);

const TO_REC2020 = [[0.6274, 0.0691, 0.0164], [0.3293, 0.9195, 0.0880], [0.0433, 0.0113, 0.8956]];
const FROM_REC2020 = [[1.6605, -0.1246, -0.0182], [-0.5876, 1.1329, -0.1006], [-0.0728, -0.0083, 1.1187]];
const INSET = [
    [0.856627153315983, 0.137318972929847, 0.11189821299995],
    [0.0951212405381588, 0.761241990602591, 0.0767994186031903],
    [0.0482516061458583, 0.101439036467562, 0.811302368396859]
];
const OUTSET = [
    [1.1271005818144368, -0.1413297634984383, -0.14132976349843826],
    [-0.11060664309660323, 1.157823702216272, -0.11060664309660294],
    [-0.016493938717834573, -0.016493938717834257, 1.2519364065950405]
];
const curve = (x: number) =>
    15.5 * x ** 6 - 40.14 * x ** 5 + 31.96 * x ** 4 - 6.868 * x ** 3 + 0.4298 * x ** 2 + 0.1191 * x - 0.00232;

/** 0..255 per channel. */
export function onScreen(color: Vec): number[] {
    const { exposure, contrast, saturation, highlights } = LOOK;
    let v = mul(INSET, mul(TO_REC2020, color.map(c => c * exposure)));
    v = v.map(c => curve(Math.min(1, Math.max(0, (Math.log2(Math.max(c, 1e-10)) + 12.47393) / 16.5))));
    v = v.map(c => Math.max(c, 0) ** contrast);
    v = v.map(c => {
        const x = Math.min(1, Math.max(0, (c - highlights.from) / (highlights.to - highlights.from)));
        return c + highlights.lift * x * x * (3 - 2 * x) * (1 - c);
    });
    const luma = 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
    v = mul(OUTSET, v.map(c => luma + (c - luma) * saturation)).map(c => Math.max(0, c) ** 2.2);
    return mul(FROM_REC2020, v).map(c => {
        const x = Math.min(1, Math.max(0, c));
        return Math.round(255 * (x <= 0.0031308 ? x * 12.92 : 1.055 * x ** (1 / 2.4) - 0.055));
    });
}
