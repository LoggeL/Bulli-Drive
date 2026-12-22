import { describe, expect, it } from 'vitest';
import { hidden, layoutMarkers } from '../../../src/client/activities/markerLayout.js';
import { mapFor } from '../../../src/server/maps.js';
import { clearance } from '../../../src/shared/activities/clearance.js';
import { MAP_IDS } from '../../../src/shared/map/registry.js';

// Where the signs stand (src/client/activities/markerLayout.ts), on the real
// maps: every place a driver can start is marked, on free dry ground.

describe.each(MAP_IDS)('the signs on %s', id => {
    const map = mapFor(id);
    const { posts, lines } = layoutMarkers(map);

    it('mark every start, and every gate of a run', () => {
        const unmarked = map.activities.activities.filter(activity => !posts.some(post => post.activity === activity && post.role === 'start'));
        expect(unmarked.map(activity => activity.id)).toEqual([]);
        for (const run of map.activities.activities) {
            if (run.kind !== 'timeRun') continue;
            const gates = new Set(posts.filter(post => post.activity === run).map(post => post.gate));
            expect([...gates].sort((a, b) => a - b), run.id).toEqual(run.gates.map((_, i) => i));
        }
        expect(lines.length).toBeGreaterThan(0);
    });

    it('stand on free ground out of the water', () => {
        const bad = posts.filter(post => clearance(map.simWorld, post.x, post.z, 2) < 0.4
            || post.y < map.hf.spec.waterLevel || Math.abs(post.y - map.simWorld.groundHeight(post.x, post.z)) > 1e-6);
        expect(bad.map(post => `${post.activity.id} ${post.role}`)).toEqual([]);
    });
});

describe('a sign behind a palm', () => {
    it('stands a little up or down the road instead (Main Street, Bulli Bay)', () => {
        const map = mapFor('bulli-bay');
        // Every place where the straight choice is covered has a better one, or stays
        let moved = 0;
        for (const trap of map.activities.activities) {
            if (trap.kind !== 'speedTrap') continue;
            const off = trap.width / 2 + 0.7;
            for (const post of layoutMarkers(map).posts.filter(entry => entry.activity === trap)) {
                const side = Math.sign((post.x - trap.x) * Math.cos(trap.yaw) - (post.z - trap.z) * Math.sin(trap.yaw));
                const x = trap.x + Math.cos(trap.yaw) * off * side, z = trap.z - Math.sin(trap.yaw) * off * side;
                if (clearance(map.simWorld, x, z, 0.5) < 0.45) continue;
                const straight = hidden(map, trap, x, z), chosen = hidden(map, trap, post.x, post.z);
                expect(chosen, trap.id).toBeLessThanOrEqual(straight);
                if (chosen < straight / 2) moved++;
            }
        }
        expect(moved).toBeGreaterThan(0);
    });
});
