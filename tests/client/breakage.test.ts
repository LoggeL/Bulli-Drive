// @vitest-environment happy-dom
import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hits: { t: number; level: number }[] = [];
let now = 0;
vi.mock('../../src/client/effects/sounds.js', () => ({
    carSounds: () => ({ hit: (_name: string, level: number) => hits.push({ t: now, level }) })
}));
vi.mock('../../src/client/effects/puffs.js', async original => ({
    ...await original<object>(), puffPool: () => ({ add: () => undefined })
}));

import { updateBreakage } from '../../src/client/effects/breakage.js';
import { state } from '../../src/client/state.js';
import type { BreakEvent } from '../../src/client/world/breakables.js';
import type { MapWorld } from '../../src/client/world/mapWorld.js';

const DT = 1 / 60;
const world = { breakables: { onBreak: null as ((e: BreakEvent) => void) | null, update: () => undefined } };
const event = { kind: 'rail', broken: true, own: false, speed: 20, x: 0, y: 1, z: 0, vx: 0, vz: 20 } as unknown as BreakEvent;

// `every`: frames between two breaking bays, for so many seconds
function drive(seconds: number, every: number): void {
    for (let frame = 0; frame < seconds * 60; frame++, now += DT) {
        updateBreakage(world as unknown as MapWorld, DT, state.camera!);
        if (every && frame % every === 0) world.breakables.onBreak!(event);
    }
}

describe('the sound of a row of breaking bays', () => {
    const camera = state.camera;
    beforeEach(() => {
        // The same dice in every run
        let seed = 7;
        vi.spyOn(Math, 'random').mockImplementation(() => (seed = seed * 16807 % 2147483647) / 2147483647);
        state.camera = new THREE.PerspectiveCamera();
        drive(3, 0);
        hits.length = 0;
    });
    afterEach(() => {
        state.camera = camera;
        vi.restoreAllMocks();
    });

    it('starts loud, then clatters quieter and at uneven intervals', () => {
        drive(3, 2);
        const later = hits.slice(5), mean = later.reduce((sum, h) => sum + h.level, 0) / later.length;
        expect(later.length).toBeGreaterThan(15);
        expect(mean).toBeLessThan(hits[0].level * 0.75);
        const gaps = new Set(later.slice(1).map((h, i) => Math.round((h.t - later[i].t) * 60)));
        expect(gaps.size).toBeGreaterThan(2);
    });

    it('is loud again after a second and a half without a break', () => {
        drive(3, 2);
        const tired = Math.max(...hits.slice(-6).map(h => h.level));
        drive(1.5, 0);
        hits.length = 0;
        drive(0.02, 1);
        expect(hits).toHaveLength(1);
        expect(hits[0].level).toBeGreaterThan(tired * 0.95);
    });
});
