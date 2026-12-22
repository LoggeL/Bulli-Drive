import type { RadarLayer } from '../ui/minimap.js';
import { CELL, COLS, iconAtlas, kindCell } from './icons.js';
import { activitySession, nearestStart, startOf } from './session.js';
import { activityStore } from './store.js';
import type { Target } from './target.js';

// The activities on the driving radar: the sign of each one in reach, the
// boards not yet smashed as small cream squares, hubcaps only when close.
// The next goal, the tracked activity and the next gate of a time run stay
// on the rim.

const ICON = 13;
const HUBCAP_REACH = 70;

/** `nextGate`: the gate to drive to during a time run; `goal`: what the line under the radar points to. */
export function activityRadarLayer(
    position: () => { x: number; z: number }, nextGate: () => { x: number; z: number } | null, goal: () => Target | null
): RadarLayer {
    return (ctx, project, now) => {
        const { on, mapId, data, tracked } = activitySession;
        if (!on) return;
        const here = position();
        for (const sign of data.signs) {
            if (activityStore.isTaken(mapId, sign.id)) continue;
            const at = project(sign.x, sign.z);
            if (at.offMap) continue;
            ctx.fillStyle = '#efe6d2';
            ctx.strokeStyle = '#9b3a2b';
            ctx.lineWidth = 1.2;
            ctx.fillRect(at.x - 2.4, at.y - 1.8, 4.8, 3.6);
            ctx.strokeRect(at.x - 2.4, at.y - 1.8, 4.8, 3.6);
        }
        for (const piece of data.collectibles) {
            if (Math.abs(piece.x - here.x) > HUBCAP_REACH || Math.abs(piece.z - here.z) > HUBCAP_REACH
                || activityStore.isTaken(mapId, piece.id)) continue;
            const at = project(piece.x, piece.z);
            ctx.fillStyle = '#e4e6e6';
            ctx.strokeStyle = 'rgba(20, 24, 26, 0.8)';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.arc(at.x, at.y, 2.4, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
        }
        const atlas = iconAtlas();
        const next = goal();
        for (const activity of data.activities) {
            const isTracked = tracked === activity.id, isNext = next?.activity === activity;
            const spot = isTracked || isNext ? nearestStart(activity, here.x, here.z) : startOf(activity);
            const at = project(spot.x, spot.z);
            if (at.offMap && !isTracked && !isNext) continue;
            const size = isTracked || isNext ? ICON + 4 : ICON;
            if (isTracked) ring(ctx, at.x, at.y, size / 2 + 1.5 + Math.sin(now * 0.006), '#e0a84a');
            else if (isNext) ring(ctx, at.x, at.y, size / 2 + 1, 'rgba(243, 235, 221, 0.85)');
            if (!atlas) continue;
            const cell = kindCell(activity.kind, activityStore.best(mapId, activity)?.stars ?? 0);
            ctx.save();
            ctx.beginPath();
            ctx.arc(at.x, at.y, size / 2, 0, Math.PI * 2);
            ctx.clip();
            ctx.drawImage(atlas, (cell % COLS) * CELL, Math.floor(cell / COLS) * CELL, CELL, CELL, at.x - size / 2, at.y - size / 2, size, size);
            ctx.restore();
        }
        // Where its run-up begins, until the car is on it
        if (next && !next.onLead) {
            const at = project(next.x, next.z);
            if (!at.offMap) {
                ctx.fillStyle = 'rgba(243, 235, 221, 0.9)';
                ctx.beginPath();
                ctx.arc(at.x, at.y, 2.2, 0, Math.PI * 2);
                ctx.fill();
            }
        }
        const gate = nextGate();
        if (gate) {
            const at = project(gate.x, gate.z);
            ctx.fillStyle = '#e0a84a';
            ctx.beginPath();
            ctx.arc(at.x, at.y, 3.4, 0, Math.PI * 2);
            ctx.fill();
            ring(ctx, at.x, at.y, 6 + Math.sin(now * 0.008), '#e0a84a');
        }
    };
}

function ring(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, color: string): void {
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.stroke();
}
