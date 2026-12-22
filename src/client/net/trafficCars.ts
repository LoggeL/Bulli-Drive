import type * as THREE from 'three';
import { gameHooks } from '../game/hooks.js';
import { lightingTier } from '../render/lighting.js';
import { state } from '../state.js';

// The open world's traffic on the client (docs/sim-v3-design.md, 5): its
// cars are drawn like the other players' cars (net/remotes.ts), without a
// nametag. On the phone tier (150 draw calls, a car costs 3 to 4) only the
// nearest ones show; a car farther away is a few pixels there.

export const PHONE_TRAFFIC_SHOWN = 5;
export const PHONE_TRAFFIC_RANGE = 170;
// A traffic horn is heard this far from the own car (m)
export const HORN_RANGE = 55;

/** Which cars at these distances (m) show: the `limit` nearest within range. */
export function nearestShown(distances: readonly number[], limit: number, range: number): boolean[] {
    const order = distances.map((_, i) => i).sort((a, b) => distances[a] - distances[b] || a - b);
    const shown = distances.map(() => false);
    for (const i of order.slice(0, limit)) shown[i] = distances[i] <= range;
    return shown;
}

/** Once per frame (gameHooks.frame): thins the traffic out on phones. */
export function updateTrafficCars(): void {
    if (lightingTier() !== 'mobile' || !state.camera) return;
    const cars: THREE.Group[] = [], distances: number[] = [];
    for (const id in state.remotePlayers) {
        const remote = state.remotePlayers[id];
        if (!remote.traffic) continue;
        cars.push(remote.group);
        distances.push(remote.group.position.distanceTo(state.camera.position));
    }
    const shown = nearestShown(distances, PHONE_TRAFFIC_SHOWN, PHONE_TRAFFIC_RANGE);
    cars.forEach((group, i) => { group.visible = shown[i]; });
}

/** Whether a traffic car's horn is near enough to be heard. */
export function hornInRange(group: THREE.Group): boolean {
    const own = state.bulli?.group.position;
    return !!own && own.distanceTo(group.position) <= HORN_RANGE;
}

gameHooks.frame.push(updateTrafficCars);
