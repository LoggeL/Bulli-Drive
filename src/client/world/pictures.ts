// Mip chains of the landscape's data textures (tools/textures/landscape.py)
// computed on the CPU: the browser's own chain averages a cut-out mask, so
// grass and leaves would thin out to nothing in the distance. Here every
// level of a mask keeps the share of texels above the alpha test it has at
// full size, per cell of the atlas. Pure: no DOM, no three.js.

export interface PictureLevel {
    data: Uint8Array;
    width: number;
    height: number;
}

export interface CutOut {
    // Cells of the atlas across and up
    columns: number;
    rows: number;
    // The channel with the mask and the alpha test it is drawn with (0..1)
    channel: number;
    threshold: number;
}

/** All levels of an RGBA picture down to 1 × 1 (box filter), the picture itself first. */
export function mipChain(data: Uint8Array, width: number, height: number, cut?: CutOut): PictureLevel[] {
    const levels: PictureLevel[] = [{ data, width, height }];
    let last = levels[0];
    while (last.width > 1 || last.height > 1) {
        last = halve(last);
        levels.push(last);
    }
    if (cut) {
        for (let row = 0; row < cut.rows; row++) {
            for (let column = 0; column < cut.columns; column++) keepCoverage(levels, cut, column, row);
        }
    }
    return levels;
}

function halve(from: PictureLevel): PictureLevel {
    const width = Math.max(1, from.width >> 1), height = Math.max(1, from.height >> 1);
    const data = new Uint8Array(width * height * 4);
    const right = from.width > 1 ? 4 : 0, down = from.height > 1 ? from.width * 4 : 0;
    const source = from.data;
    for (let y = 0; y < height; y++) {
        let p = y * 2 * from.width * 4, q = y * width * 4;
        for (let x = 0; x < width; x++) {
            for (let c = 0; c < 4; c++) {
                data[q + c] = (source[p + c] + source[p + c + right] + source[p + c + down] + source[p + c + right + down] + 2) >> 2;
            }
            p += right ? 8 : 4;
            q += 4;
        }
    }
    return { data, width, height };
}

// Scales the mask of one cell per level until as much of it passes the
// alpha test as at full size
function keepCoverage(levels: PictureLevel[], cut: CutOut, column: number, row: number): void {
    const limit = cut.threshold * 255;
    const region = (level: PictureLevel) => {
        const w = level.width / cut.columns, h = level.height / cut.rows;
        return w < 1 || h < 1 ? null : { x0: column * w, x1: (column + 1) * w, y0: row * h, y1: (row + 1) * h, texels: w * h };
    };
    const full = region(levels[0]);
    if (!full) return;
    let passed = 0;
    for (let y = full.y0; y < full.y1; y++) {
        for (let x = full.x0; x < full.x1; x++) if (levels[0].data[(y * levels[0].width + x) * 4 + cut.channel] >= limit) passed++;
    }
    const share = passed / full.texels;
    if (share === 0) return;
    const histogram = new Uint32Array(256);
    for (let l = 1; l < levels.length; l++) {
        const level = levels[l], r = region(level);
        if (!r) break;
        histogram.fill(0);
        for (let y = r.y0; y < r.y1; y++) {
            for (let x = r.x0; x < r.x1; x++) histogram[level.data[(y * level.width + x) * 4 + cut.channel]]++;
        }
        // The value the wanted share of the texels reaches
        let count = 0, value = 255;
        while (value > 0 && count + histogram[value] < share * r.texels) count += histogram[value--];
        const scale = limit / Math.max(1, value);
        for (let y = r.y0; y < r.y1; y++) {
            for (let x = r.x0; x < r.x1; x++) {
                const p = (y * level.width + x) * 4 + cut.channel;
                level.data[p] = Math.min(255, Math.round(level.data[p] * scale));
            }
        }
    }
}
