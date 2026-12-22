// @vitest-environment happy-dom
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { ChaseCamera, RACE_CAMERA } from '../../src/client/camera/ChaseCamera.js';
import { sightLine } from '../../src/client/camera/occlusion.js';
import { SHOWROOM_DISTANCE, SHOWROOM_FRAMING, SHOWROOM_PERIOD_S, showroomPose } from '../../src/client/camera/showroom.js';
import { TREE_SIZE, treeSpecies } from '../../src/client/world/treeSpecies.js';
import { surfaceAt } from '../../src/shared/map/heightfield.js';
import type { MapData } from '../../src/shared/map/mapData.js';
import { MAP_IDS, MAP_REGISTRY } from '../../src/shared/map/registry.js';
import { isPaved } from '../../src/shared/map/types.js';
import { colliderDistance, WIDEST_HULL } from '../../src/shared/traffic/laneGraph.js';
import type { Collider } from '../../src/shared/world/colliders.js';
import { loadTestMap } from './loadTestMap.js';

// Where the menu parks the car on each map (registry.ts, docs/ui.md 4.1): the
// spot has to work at every distance the menu fits the camera to and over the
// camera's whole swing, and the crane into the game (6) must not pass through
// a tree or a house. A map that changes under its spot turns up here.

// Half the width of a plywood board (activities/markers.ts)
const BOARD_HALF = 2.2;

/** The nearest solid thing to a point (m), as far as `reach`; fences, rails and lamp posts count. */
function clearance(map: MapData, x: number, z: number, reach: number, counts: (c: Collider) => boolean = () => true): number {
    const { grid, colliders, queryBuffer } = map.simWorld;
    const count = grid.query(x - reach, z - reach, x + reach, z + reach, queryBuffer);
    let best = reach;
    for (let i = 0; i < count; i++) {
        const collider = colliders[queryBuffer[i]];
        if (counts(collider)) best = Math.min(best, colliderDistance(collider, x, z));
    }
    for (const board of map.activities.signs) best = Math.min(best, Math.hypot(x - board.x, z - board.z) - BOARD_HALF);
    return best;
}

/** The crown a point is in or nearest to: its distance to the leaves (m), negative inside. */
function crownDistance(map: MapData, x: number, z: number): number {
    let best = Infinity;
    for (const plant of map.plants) {
        const species = treeSpecies(plant, map);
        // A palm's leaves reach about 3.2 m out
        const crown = plant.kind === 'palm' ? 3.2 : species ? TREE_SIZE[species].radius : 0;
        best = Math.min(best, Math.hypot(x - plant.x, z - plant.z) - crown * plant.size);
    }
    return best;
}

/** Every camera the menu can ask for: both framings, 7 to 15 m, the swing there (and back the same way). */
function* cameras(map: MapData, spot: { x: number; z: number; yaw: number }): Generator<{ name: string; position: [number, number, number] }> {
    const ground = map.simWorld.groundHeight(spot.x, spot.z);
    for (const [frame, framing] of Object.entries(SHOWROOM_FRAMING)) {
        for (let distance: number = SHOWROOM_DISTANCE.min; distance <= SHOWROOM_DISTANCE.max; distance++) {
            for (let t = 0; t <= SHOWROOM_PERIOD_S / 2; t++) {
                yield { name: `${frame} ${distance} m at ${t} s`, position: showroomPose(t, framing, ground, { spot, distance }).position };
            }
        }
    }
}

describe.each(MAP_IDS)('the showroom of %s', mapId => {
    const map = loadTestMap(mapId);
    const world = map.simWorld;
    const spot = MAP_REGISTRY[mapId].showroomSpot;
    const ground = world.groundHeight(spot.x, spot.z);

    it('parks the car on a level, hard surface with room round it', () => {
        const reach = WIDEST_HULL.offset + WIDEST_HULL.radius;
        for (const along of [-reach, 0, reach]) {
            for (const across of [-WIDEST_HULL.radius, 0, WIDEST_HULL.radius]) {
                const x = spot.x + Math.sin(spot.yaw) * along + Math.cos(spot.yaw) * across;
                const z = spot.z + Math.cos(spot.yaw) * along - Math.sin(spot.yaw) * across;
                expect(isPaved(surfaceAt(map.hf, x, z)), `surface at ${along} | ${across}`).toBe(true);
                expect(Math.abs(world.groundHeight(x, z) - ground), `height at ${along} | ${across}`).toBeLessThan(0.15);
                expect(clearance(map, x, z, 4), `obstacle at ${along} | ${across}`).toBeGreaterThan(0.5);
            }
        }
    });

    it('keeps the camera over hard ground, clear of rails, posts and walls', () => {
        for (const { name, position: [x, y, z] } of cameras(map, spot)) {
            expect(isPaved(surfaceAt(map.hf, x, z)), name).toBe(true);
            expect(y - world.groundHeight(x, z), name).toBeGreaterThan(0.8);
            expect(clearance(map, x, z, 3), name).toBeGreaterThan(0.7);
        }
    });

    it('has nothing between the camera and the car, not even a rail or a post', () => {
        const hull = WIDEST_HULL.offset + WIDEST_HULL.radius;
        for (const { name, position: [x, , z] } of cameras(map, spot)) {
            const distance = Math.hypot(spot.x - x, spot.z - z);
            for (let s = 0; s < distance - hull; s += 0.5) {
                const u = s / distance;
                expect(clearance(map, x + (spot.x - x) * u, z + (spot.z - z) * u, 3), `${name}, ${s} m on`).toBeGreaterThan(0.6);
            }
        }
    });

    it('shows a landscape behind the car, no wall and no bare slope within 30 m', () => {
        for (const { name, position: [x, y, z] } of cameras(map, spot)) {
            const view = Math.atan2(spot.x - x, spot.z - z), distance = Math.hypot(spot.x - x, spot.z - z);
            // The middle of the frame, where the car stands
            for (const turn of [-0.2, -0.1, 0, 0.1, 0.2]) {
                const dx = Math.sin(view + turn), dz = Math.cos(view + turn), far = distance + 30;
                expect(sightLine(world, x, y, z, x + dx * far, y, z + dz * far), `${name}, ${turn} rad`).toBe(1);
                for (let s = distance; s <= far; s += 4) {
                    expect(world.groundHeight(x + dx * s, z + dz * s) - y, `${name}, ${turn} rad, ${s} m`).toBeLessThan(0.1 * s);
                }
            }
        }
    });

    it('lifts the crane out through free air', () => {
        for (const { name, position: [x, , z] } of cameras(map, spot)) {
            expect(crownDistance(map, x, z), name).toBeGreaterThan(1);
        }
    });

    it('lets the crane down behind every spawn slot clear of trees, houses and masts', () => {
        const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
        for (const slot of [...map.spawns.freeRoam, ...map.spawns.party]) {
            for (const aspect of [16 / 9, 9 / 16]) {
                camera.aspect = aspect;
                const position = new THREE.Vector3(slot.x, world.groundHeight(slot.x, slot.z), slot.z);
                new ChaseCamera(RACE_CAMERA).update(1 / 60, camera, { position, yaw: slot.yaw, speedRatio: 0, boost: false, world }, true);
                const { x, y, z } = camera.position;
                const name = `slot ${slot.x} | ${slot.z}, ${aspect < 1 ? 'upright' : 'wide'}`;
                // Straight down from 45 m over the chase camera
                expect(crownDistance(map, x, z), name).toBeGreaterThan(0);
                // The arenas' wire fences are see-through: the chase camera looks through them as well
                expect(clearance(map, x, z, 3, c => c.kind !== 'segment' && c.base + c.top > y), name).toBeGreaterThan(0.3);
            }
        }
    });
});
