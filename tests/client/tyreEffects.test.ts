import * as THREE from 'three';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SURFACE } from '../../src/shared/map/types.js';
import { createSimWorld } from '../../src/shared/world/colliders.js';
import type { WheelContact } from '../../src/shared/sim/types.js';

vi.mock('../../src/client/render/lighting.js', () => ({ lightingTier: () => 'desktop' }));

const { CarEffects, dustOf, GROUND_LOOK, markOf, smokeOf, sunlight } = await import('../../src/client/effects/tyreEffects.js');
const { effectDetail } = await import('../../src/client/effects/carEffects.js');
const { puffPool, SPRITE } = await import('../../src/client/effects/puffs.js');
const { markRing } = await import('../../src/client/effects/tyreMarks.js');
const { DrawnRoads, setDrawnRoads } = await import('../../src/client/world/drawnRoads.js');
const { WORLD_UNIFORMS } = await import('../../src/client/render/look.js');

// What a car throws up and leaves behind (effects/tyreEffects.ts), with a
// stand-in model whose wheels are 0.7 m left and right, 1.2 m front and rear

const flatWorld = (waterLevel = -Infinity, height: (x: number, z: number) => number = () => 0, colliders: Parameters<typeof createSimWorld>[1] = []) =>
    createSimWorld({
        height, surface: () => 0, waterLevel, fallLimit: -Infinity, bound: 500, grid: { origin: -500, cellSize: 50, cells: 20 }
    }, colliders);

function drive(options: { surface: number; slip: number; speed?: number; spin?: number; contact?: boolean; seconds?: number; world?: ReturnType<typeof flatWorld> }) {
    const { surface, slip, speed = 15, spin = speed, contact = true, seconds = 1, world = flatWorld() } = options;
    const wheel = (): WheelContact => ({ contact, x: 0, y: 0, z: 0, travel: 0, load: 0, slip, surface: contact ? surface : -1 });
    const position = new THREE.Vector3();
    const car = {
        model: {
            contactPoint: (i: number, out: THREE.Vector3) => out.set(position.x + (i % 2 ? -0.7 : 0.7), 0, position.z + (i < 2 ? 1.2 : -1.2)),
            exhaustPoint: (out: THREE.Vector3) => out.set(0, 0.3, position.z - 2)
        },
        look: { yaw: 0, scale: 1, position, orientation: new THREE.Quaternion(), groundPitch: 0, groundRoll: 0, wheelSpeed: [spin / 0.35, spin / 0.35, spin / 0.35, spin / 0.35] },
        wheels: [wheel(), wheel(), wheel(), wheel()], wheelRadius: 0.35, vx: 0, vz: speed, throttle: 0, boosting: false
    } as unknown as Parameters<InstanceType<typeof CarEffects>['update']>[1];
    const effects = new CarEffects();
    for (let i = 0; i < seconds * 60; i++) {
        position.z += speed / 60;
        effects.update(1 / 60, car, world, 1);
    }
}
// Sprites in the air: which kind, and where the lowest cloud is
function inTheAir() {
    const pool = puffPool();
    const kinds = new Set<number>();
    let count = 0;
    for (let i = 0; i < pool.size; i++) {
        if (pool.center[i * 4 + 3] <= 0) continue;
        count++;
        kinds.add(pool.look[i * 4 + 1]);
    }
    return { count, kinds };
}

beforeEach(() => {
    puffPool().clear();
    markRing().clear();
    WORLD_UNIFORMS.uSunDir.value.set(0, Math.SQRT1_2, Math.SQRT1_2);
});

describe('how much a tyre throws up', () => {
    it('smokes on asphalt only when it slides hard and fast', () => {
        expect(smokeOf(0.2, 20)).toBe(0);
        expect(smokeOf(1, 0)).toBe(0);
        expect(smokeOf(1, 20)).toBe(1);
        expect(smokeOf(0.6, 20)).toBeGreaterThan(smokeOf(0.4, 20));
    });

    it('raises dust from loose ground already when it rolls, more the faster, most when it digs', () => {
        const dirt = GROUND_LOOK[SURFACE.dirt];
        expect(dustOf(dirt, 1, 0, 0)).toBe(0);
        expect(dustOf(dirt, 20, 0, 0)).toBeGreaterThan(dustOf(dirt, 8, 0, 0));
        expect(dustOf(dirt, 8, 1, 10)).toBeGreaterThan(dustOf(dirt, 8, 0, 0) + 0.5);
        expect(dustOf(GROUND_LOOK[SURFACE.wetSand], 20, 0, 0)).toBeLessThan(dustOf(GROUND_LOOK[SURFACE.sand], 20, 0, 0) / 3);
    });

    it('leaves rubber only from a slide, ruts in soft ground always, nothing in the water', () => {
        expect(markOf(GROUND_LOOK[SURFACE.asphalt], 0.1, 1)).toBe(0);
        expect(markOf(GROUND_LOOK[SURFACE.asphalt], 1, 10)).toBeGreaterThan(0.5);
        expect(markOf(GROUND_LOOK[SURFACE.snow], 0, 0)).toBeGreaterThan(0.3);
        expect(markOf(GROUND_LOOK[SURFACE.water], 1, 10)).toBe(0);
    });

    it('knows every surface of the maps', () => {
        for (const id of Object.values(SURFACE)) expect(GROUND_LOOK[id], `surface ${id}`).toBeDefined();
    });
});

describe('CarEffects', () => {
    it('leaves nothing on asphalt while the tyres just roll', () => {
        drive({ surface: SURFACE.asphalt, slip: 0.05 });
        expect(markRing().used).toBe(0);
        expect(inTheAir().count).toBe(0);
    });

    it('draws a mark and smokes at every sliding tyre', () => {
        drive({ surface: SURFACE.asphalt, slip: 1, spin: 0 });
        const ring = markRing();
        // A second at 15 m/s with four tyres in stretches of at least 0.3 m
        expect(ring.used).toBeGreaterThan(4 * 15 / 0.6);
        const sides = new Set<number>();
        for (let slot = 0; slot < ring.used; slot++) sides.add(Math.sign(ring.position[slot * 12]));
        expect([...sides].sort()).toEqual([-1, 1]);
        expect(inTheAir().count).toBeGreaterThan(20);
    });

    it('lays its marks on the sidewalk, not under it, and leaves the edge of the kerb clean', () => {
        // The road up to z = 10, a sidewalk 15 cm high behind it
        const slab = (z0: number, z1: number, y: number) => ({ positions: [-9, y, z0, 9, y, z0, 9, y, z1, -9, y, z1], index: [0, 1, 2, 0, 2, 3] });
        setDrawnRoads(new DrawnRoads([slab(-50, 10, 0.035), slab(10, 50, 0.15)]));
        try {
            drive({ surface: SURFACE.asphalt, slip: 1, spin: 0 });
        } finally {
            setDrawnRoads(null);
        }
        const { position, used } = markRing();
        let up = 0;
        for (let slot = 0; slot < used; slot++) {
            const corner = (k: number) => position.slice((slot * 4 + k) * 3, (slot * 4 + k) * 3 + 3);
            const heights = [0, 1, 2, 3].map(k => corner(k)[1]), ends = [0, 2].map(k => corner(k)[2]);
            // tyreMarks.ts lifts every mark onto the asphalt
            const on = ends[1] > 10 ? 0.15 - 0.035 : 0;
            for (const y of heights) expect(y, `mark from ${ends[0]} to ${ends[1]}`).toBeCloseTo(on, 5);
            if (on) up++;
        }
        expect(up).toBeGreaterThan(10);
        expect(used - up).toBeGreaterThan(20);
    });

    it('does neither in the air', () => {
        drive({ surface: SURFACE.asphalt, slip: 1, spin: 0, contact: false });
        expect(markRing().used).toBe(0);
        expect(inTheAir().count).toBe(0);
    });

    it('throws up blades on grass and clods on earth', () => {
        drive({ surface: SURFACE.grass, slip: 1, spin: 40, seconds: 0.4 });
        expect(inTheAir().kinds).toContain(SPRITE.blade);
        puffPool().clear();
        drive({ surface: SURFACE.dirt, slip: 1, spin: 40, seconds: 0.4 });
        expect(inTheAir().kinds).toContain(SPRITE.clods);
        expect(inTheAir().kinds).not.toContain(SPRITE.blade);
    });

    it('sprays from the water surface, not from the ground under it', () => {
        drive({ surface: SURFACE.wetSand, slip: 0, seconds: 0.3, world: flatWorld(0.3) });
        const pool = puffPool();
        expect(inTheAir().count).toBeGreaterThan(5);
        for (let i = 0; i < pool.size; i++) {
            if (pool.center[i * 4 + 3] > 0) expect(pool.center[i * 4 + 1]).toBeGreaterThan(0.25);
        }
        expect(markRing().used).toBe(0);
    });
});

describe('sunlight', () => {
    // The sun stands 45° high over +z
    it('is gone behind a house and behind a hill, and back beyond their shadow', () => {
        const house = flatWorld(-Infinity, () => 0, [{ kind: 'box', x: 0, z: 0, hw: 10, hd: 2, top: 20 }]);
        expect(sunlight(house, 0, 1, -10)).toBe(0);
        expect(sunlight(house, 0, 1, -30)).toBe(1);
        expect(sunlight(house, 0, 1, 10)).toBe(1);
        const hill = flatWorld(-Infinity, (_x, z) => (z > 40 ? 90 : 0));
        expect(sunlight(hill, 0, 1, 0)).toBe(0);
        expect(sunlight(hill, 0, 1, -100)).toBe(1);
    });
});

describe('effectDetail', () => {
    it('is full up close, thins out with the distance and ends', () => {
        expect(effectDetail(10, 170)).toBe(1);
        expect(effectDetail(100, 170)).toBeLessThan(effectDetail(60, 170));
        expect(effectDetail(100, 170)).toBeGreaterThan(0);
        expect(effectDetail(170, 170)).toBe(0);
        // A tier that sees less far ends where the others are still full
        expect(effectDetail(40, 170)).toBe(1);
        expect(effectDetail(40, 30)).toBe(0);
    });
});
