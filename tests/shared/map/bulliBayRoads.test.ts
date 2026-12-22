import { describe, expect, it } from 'vitest';
import { mapFor } from '../../../src/server/maps.js';
import { heightAt, surfaceAt } from '../../../src/shared/map/heightfield.js';
import { JUMP_LANDING } from '../../../src/shared/map/mapData.js';
import { pointAt } from '../../../src/shared/map/spline.js';
import { resolveRoute } from '../../../src/shared/map/trackRoute.js';
import { SURFACE } from '../../../src/shared/map/types.js';

// What Bulli Bay's network is laid out for (docs/sim-v3-design.md, 5): loops
// that join town, coast and hills, free jumps with a fair landing and crests
// that unload a car between 100 and 150 km/h. Worked out from the baked
// ground with real gravity, without a car: the sim's own drives are in
// tests/tools/map/driveTrack.test.ts and tests/shared/sim/mapCrests.test.ts.

const map = mapFor();
const G = 9.81;

describe('Bulli Bay: loops over the network', () => {
    // Closed routes; '-' drives an edge backwards
    const LOOPS: [string, string[], number][] = [
        ['town, canyon, ridge, Skyline Drive and coast', [
            'skyline-3', 'pch-cliff-2', 'pch-cliff-3', 'pch-cliff-4', 'pch-cliff-5', 'ocean-0', 'ocean-1', 'ocean-2', 'ocean-3',
            'st3-1', 'st3-2', 'st3-3', 'st3-4', 'canyon-1', 'canyon-2', 'canyon-3', 'canyon-4', 'ridge-0', 'ridge-0b', 'ridge-1',
            'ridge-2', 'ridge-3', 'ridge-4', 'ridge-5', 'ridge-6', 'ridge-7', 'skyline-1', 'skyline-2'], 4800],
        ['airfield, chaparral, Rattlesnake Canyon and coast', [
            'runway-1', 'runway-2', 'airfield-link', 'chaparral-trail-1b', 'coyote-trail', 'rattlesnake', 'skyline-3',
            'pch-cliff-2', 'pch-cliff-3', 'pch-cliff-4', 'airfield-drive'], 3100],
        ['County Road, Oak Canyon and harbour', ['county-2', 'oak-canyon', '-harbor-4', 'foundry-road', 'foundry-south'], 1700],
        ['south coast and County Road', ['county-1', '-foundry-south', '-wharf-2', '-dock-2', 'cannery-street', 'pch-south-3', 'pch-south-4', 'pch-south-5'], 1600],
        ['ranch', ['east-ranch-trail-2', '-fire-3', 'knoll-cut'], 1000]
    ];

    it.each(LOOPS)('closes the loop through %s', (_name, route, minLength) => {
        const first = map.net.edgeById.get(route[0])!;
        const result = resolveRoute(map.net, {
            id: 'loop', name: 'Loop', kind: 'circuit', laps: 1, trackVersion: 1, route,
            start: { edge: first.id, s: first.length / 2 }, gateSpacing: 220, minCornerSpeed: 20
        });
        expect(result.ok ? [] : result.errors).toEqual([]);
        if (result.ok) expect(result.route.length).toBeGreaterThan(minLength);
    });
});

// The flight off a ramp at km/h as a point mass: where it comes down (m
// beyond the lip), how fast into the ground there (m/s across the slope)
function flight(id: string, kmh: number): { distance: number; impact: number; surface: number; grade: number } {
    const ramp = map.ramps.find(r => r.id === id)!;
    const ux = Math.sin(ramp.yaw), uz = Math.cos(ramp.yaw);
    const ground = (d: number) => heightAt(map.hf, ramp.x + ux * d, ramp.z + uz * d);
    const lip = ramp.length / 2, slope = ramp.height / ramp.length;
    const vx = kmh / 3.6 / Math.sqrt(1 + slope * slope), top = ground(0) + ramp.height;
    let t = 0, d = 0;
    do {
        t += 1 / 240;
        d = vx * t;
    } while (top + vx * slope * t - G * t * t / 2 > ground(lip + d) && d < 200);
    const grade = (ground(lip + d + 2) - ground(lip + d - 2)) / 4;
    return {
        distance: d, grade, impact: (G * t - vx * slope + vx * grade) / Math.sqrt(1 + grade * grade),
        surface: surfaceAt(map.hf, ramp.x + ux * (lip + d), ramp.z + uz * (lip + d))
    };
}

describe('Bulli Bay: the free jumps at real gravity', () => {
    const free = map.ramps.filter(r => !r.id.startsWith('arena-')).map(r => r.id);

    it.each(free.filter(id => id !== 'canal-leap'))('%s comes down on open, even ground from 60 to 130 km/h', id => {
        // 14 m/s is a drop from 10 m: the dune crest falls that deep into the
        // sand; a counter-slope behind a valley would take 17 m/s and more
        for (let kmh = 60; kmh <= 130; kmh += 5) expect(flight(id, kmh).impact, `${id} at ${kmh} km/h`).toBeLessThan(14);
    });

    it('canal-leap carries over Mission Channel from 100 km/h, into the channel at town speed', () => {
        for (let kmh = 100; kmh <= 130; kmh += 5) {
            const f = flight('canal-leap', kmh);
            expect(f.surface, `${kmh} km/h`).not.toBe(SURFACE.concrete);
            expect(Math.abs(f.grade), `${kmh} km/h`).toBeLessThan(0.1);
            expect(f.impact, `${kmh} km/h`).toBeLessThan(10);
            expect(f.distance, `${kmh} km/h`).toBeLessThan(JUMP_LANDING);
        }
        const short = flight('canal-leap', 60);
        expect(short.surface).toBe(SURFACE.concrete);
        expect(short.distance).toBeGreaterThan(15);
    });

    it('canal-leap crosses a channel paved from bank to bank', () => {
        // Grass and rock lay on the bank below the lip, where the ramp's ground met it
        const bare: string[] = [];
        for (let x = -336; x <= -284; x += 2) {
            for (let z = 234; z <= 258; z += 2) if (surfaceAt(map.hf, x, z) !== SURFACE.concrete) bare.push(`${x}|${z}`);
        }
        expect(bare).toEqual([]);
    });

    it('canal-leap leaves 90 m of clear, even ground straight on after the landing at 130 km/h', () => {
        const ramp = map.ramps.find(r => r.id === 'canal-leap')!;
        const lands = flight('canal-leap', 130).distance;
        const found = new Int32Array(map.simWorld.colliders.length);
        const blocked: string[] = [];
        for (let d = lands; d <= lands + 90; d++) {
            const z = ramp.z + ramp.length / 2 + d;
            // A car and a bit: 1.5 m to each side of the ramp's middle
            const count = map.simWorld.grid.query(ramp.x - 1.5, z - 1, ramp.x + 1.5, z + 1, found);
            for (let k = 0; k < count; k++) {
                const c = map.simWorld.colliders[found[k]];
                if (c.kind !== 'segment' && Math.hypot(c.x - ramp.x, c.z - z) < 1.5 + (c.kind === 'circle' ? c.r : Math.min(c.hw, c.hd))) blocked.push(`${c.kind} ${d.toFixed(0)} m on`);
            }
            const grade = (heightAt(map.hf, ramp.x, z + 2) - heightAt(map.hf, ramp.x, z - 2)) / 4;
            expect(Math.abs(grade), `${d.toFixed(0)} m on`).toBeLessThan(0.08);
        }
        expect(blocked).toEqual([]);
    });

    it.each(map.ramps.filter(r => !r.id.startsWith('arena-')).map(r => r.id))('%s has no edge in the last 25 m before its foot', id => {
        // A change of grade by k within 4 m throws a car at 25 m/s up with
        // 25·k m/s; 0.24 (6 m/s) is the way down the dune to the Dune Crest,
        // everywhere else 0.08 (2 m/s, 0.2 m high) at most
        const ramp = map.ramps.find(r => r.id === id)!;
        const ux = Math.sin(ramp.yaw), uz = Math.cos(ramp.yaw);
        const h = (back: number) => heightAt(map.hf, ramp.x - ux * (ramp.length / 2 + back), ramp.z - uz * (ramp.length / 2 + back));
        let kink = 0;
        for (let back = 0; back <= 25; back++) kink = Math.max(kink, Math.abs(h(back - 4 < 0 ? 0 : back - 4) - 2 * h(back) + h(back + 4)) / 4);
        expect(kink).toBeLessThan(id === 'dune-crest' ? 0.24 : 0.08);
    });
});

describe('Bulli Bay: crests of the new roads', () => {
    it.each([
        ['skyline-3', 350], ['county-1', 555], ['county-2', 195], ['backridge', 70], ['backridge', 130], ['backridge', 372]
    ])('%s at s = %d unloads the wheels between 100 and 150 km/h', (id, station) => {
        const edge = map.net.edgeById.get(id)!;
        const height = (s: number) => {
            const p = pointAt(edge.samples, s);
            return heightAt(map.hf, p.x, p.z);
        };
        // Sharpest curvature over ±5 m, about a car and a half, near the crest
        let curvature = 0;
        for (let s = station - 8; s <= station + 8; s++) curvature = Math.max(curvature, (2 * height(s) - height(s - 5) - height(s + 5)) / 25);
        const light = Math.sqrt(G / curvature) * 3.6;
        expect(light).toBeGreaterThan(100);
        expect(light).toBeLessThan(150);
    });
});
