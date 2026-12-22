import { ACTIVITY_KINDS, type ActivityKind } from '../../shared/activities/schema.js';
import { KIND_COLORS } from './format.js';

// The signs of the activities, drawn once on a canvas: enamel discs with a
// cream symbol and the stars won so far. The road signs, the radar and the
// codex all show the same picture.

export const CELL = 128;
export const COLS = 8;
export const ROWS = 4;
// Beside the kinds (columns 0 to 4, one row per number of stars)
export const CELL_FINISH = 5;
export const CELL_GATE = 6;
/** Plain white, for what has no picture (the posts) */
export const CELL_PLAIN = 7;

const CREAM = '#efe6d2';
const GOLD = '#d3a243';

/** Number of the picture of a kind with so many stars. */
export function kindCell(kind: ActivityKind, stars: number): number {
    return stars * COLS + ACTIVITY_KINDS.indexOf(kind);
}

type Draw = (c: CanvasRenderingContext2D) => void;

// Every symbol fits a box of 2 x 2 around the origin, y down
const SYMBOLS: Record<ActivityKind, Draw> = {
    // A camera on its pole, seen from the front
    speedTrap: c => {
        c.beginPath();
        c.roundRect(-0.78, -0.56, 1.56, 1.02, 0.18);
        c.roundRect(-0.3, -0.76, 0.6, 0.3, 0.08);
        c.fill();
        c.globalCompositeOperation = 'destination-out';
        c.beginPath();
        c.arc(0, -0.04, 0.34, 0, Math.PI * 2);
        c.fill();
        c.globalCompositeOperation = 'source-over';
        c.beginPath();
        c.arc(0, -0.04, 0.19, 0, Math.PI * 2);
        c.fill();
    },
    // A dial with its needle
    speedZone: c => {
        c.lineWidth = 0.2;
        c.lineCap = 'round';
        c.beginPath();
        c.arc(0, 0.22, 0.74, Math.PI * 0.94, Math.PI * 2.06);
        c.moveTo(0, 0.22);
        c.lineTo(0.36, -0.28);
        c.stroke();
        c.beginPath();
        c.arc(0, 0.22, 0.17, 0, Math.PI * 2);
        c.fill();
    },
    // Two tyre tracks swinging out
    driftZone: c => {
        c.lineWidth = 0.21;
        c.lineCap = 'round';
        for (const dx of [-0.27, 0.27]) {
            c.beginPath();
            c.moveTo(dx - 0.42, 0.7);
            c.bezierCurveTo(dx - 0.42, 0.05, dx + 0.42, 0.05, dx + 0.42, -0.7);
            c.stroke();
        }
    },
    // A ramp and the arc over it
    stuntJump: c => {
        c.beginPath();
        c.moveTo(-0.82, 0.6);
        c.lineTo(0.02, 0.6);
        c.lineTo(0.02, 0.04);
        c.closePath();
        c.fill();
        c.lineWidth = 0.18;
        c.lineCap = 'round';
        c.beginPath();
        c.moveTo(0.1, -0.28);
        c.quadraticCurveTo(0.52, -0.78, 0.76, 0.02);
        c.stroke();
        c.beginPath();
        c.moveTo(0.44, -0.04);
        c.lineTo(0.98, -0.12);
        c.lineTo(0.82, 0.42);
        c.closePath();
        c.fill();
    },
    // A stop watch
    timeRun: c => {
        c.lineWidth = 0.18;
        c.beginPath();
        c.arc(0, 0.12, 0.62, 0, Math.PI * 2);
        c.stroke();
        c.fillRect(-0.22, -0.88, 0.44, 0.17);
        c.lineCap = 'round';
        c.beginPath();
        c.moveTo(0, 0.12);
        c.lineTo(0, -0.24);
        c.moveTo(0, 0.12);
        c.lineTo(0.25, 0.28);
        c.stroke();
    }
};

function layer(size: number): CanvasRenderingContext2D | null {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    return canvas.getContext('2d');
}

function star(c: CanvasRenderingContext2D, x: number, y: number, r: number): void {
    c.beginPath();
    for (let i = 0; i < 10; i++) {
        const a = -Math.PI / 2 + i * Math.PI / 5, q = i % 2 ? r * 0.45 : r;
        c.lineTo(x + Math.cos(a) * q, y + Math.sin(a) * q);
    }
    c.closePath();
    c.fill();
}

function disc(c: CanvasRenderingContext2D, x: number, y: number, face: string, rim: string): void {
    // To the edge of the cell, so nothing else shines in from afar
    c.fillStyle = rim;
    c.fillRect(x, y, CELL, CELL);
    c.fillStyle = face;
    c.beginPath();
    c.arc(x + CELL / 2, y + CELL / 2, CELL * 0.425, 0, Math.PI * 2);
    c.fill();
}

function drawKind(c: CanvasRenderingContext2D, kind: ActivityKind, stars: number, x: number, y: number): void {
    disc(c, x, y, KIND_COLORS[kind], stars === 3 ? GOLD : CREAM);
    // On its own layer: the camera cuts its lens out
    const symbol = layer(CELL);
    if (!symbol) return;
    symbol.translate(CELL / 2, CELL * 0.43);
    symbol.scale(CELL * 0.25, CELL * 0.25);
    symbol.fillStyle = symbol.strokeStyle = CREAM;
    SYMBOLS[kind](symbol);
    c.drawImage(symbol.canvas, x, y);
    for (let i = 0; i < 3; i++) {
        c.fillStyle = i < stars ? '#f0bd55' : 'rgba(239, 230, 210, 0.28)';
        star(c, x + CELL * (0.35 + i * 0.15), y + CELL * 0.795, CELL * 0.07);
    }
}

let atlas: HTMLCanvasElement | null = null;

/** All pictures on one canvas (null without a 2D context). */
export function iconAtlas(): HTMLCanvasElement | null {
    if (atlas) return atlas;
    const canvas = document.createElement('canvas');
    canvas.width = COLS * CELL;
    canvas.height = ROWS * CELL;
    const c = canvas.getContext('2d');
    if (!c) return null;
    ACTIVITY_KINDS.forEach((kind, column) => {
        for (let stars = 0; stars < ROWS; stars++) drawKind(c, kind, stars, column * CELL, stars * CELL);
    });
    disc(c, CELL_FINISH * CELL, 0, '#22262a', CREAM);
    c.save();
    c.beginPath();
    c.arc((CELL_FINISH + 0.5) * CELL, CELL / 2, CELL * 0.425, 0, Math.PI * 2);
    c.clip();
    c.fillStyle = CREAM;
    const square = CELL / 6;
    for (let i = 0; i < 6; i++) for (let j = 0; j < 6; j++) if ((i + j) % 2) c.fillRect(CELL_FINISH * CELL + i * square, j * square, square, square);
    c.restore();
    disc(c, CELL_GATE * CELL, 0, KIND_COLORS.timeRun, CREAM);
    // A chevron pointing up: on through here
    c.strokeStyle = CREAM;
    c.lineWidth = CELL * 0.1;
    c.lineCap = c.lineJoin = 'round';
    for (const dy of [0, 0.22]) {
        c.beginPath();
        c.moveTo((CELL_GATE + 0.3) * CELL, (0.5 + dy) * CELL);
        c.lineTo((CELL_GATE + 0.5) * CELL, (0.32 + dy) * CELL);
        c.lineTo((CELL_GATE + 0.7) * CELL, (0.5 + dy) * CELL);
        c.stroke();
    }
    c.fillStyle = '#ffffff';
    c.fillRect(CELL_PLAIN * CELL, 0, CELL, CELL);
    atlas = canvas;
    return canvas;
}

/** One picture as a round canvas element for the page. */
export function iconElement(cell: number, size: number): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    canvas.className = 'activity-icon';
    canvas.setAttribute('aria-hidden', 'true');
    drawIcon(canvas, cell);
    return canvas;
}

export function drawIcon(canvas: HTMLCanvasElement, cell: number): void {
    const c = canvas.getContext('2d');
    const source = iconAtlas();
    if (!c || !source) return;
    const size = canvas.width;
    c.clearRect(0, 0, size, size);
    c.save();
    c.beginPath();
    c.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2);
    c.clip();
    c.imageSmoothingQuality = 'high';
    c.drawImage(source, (cell % COLS) * CELL + 3, Math.floor(cell / COLS) * CELL + 3, CELL - 6, CELL - 6, 0, 0, size, size);
    c.restore();
}
