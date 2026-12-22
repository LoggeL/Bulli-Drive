import * as fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { drawnAxles, MODEL_SCALE } from '../../src/client/vehicle/GltfCarBody.js';
import { modelOffset } from '../../src/client/vehicle/carPose.js';
import { createVehicleParams } from '../../src/shared/sim/vehicleClasses.js';
import type { CarClassId } from '../../src/shared/sim/types.js';

// The wheels of the delivered models against those of the sim
// (docs/sim-v3-design.md, 5.4): the model stands between its axles, the
// sim's pose under the centre of gravity. How far each model has to move
// (m, + = ahead) is the physics' own reckoning there.
const MOVED: Record<CarClassId, number> = { bulli: 0.12, beetle: 0.05, pickup: -0.05, sport: -0.02, jeep: -0.1 };

/** The wheel pivots (FL, FR, RL, RR) in the packed model, metres in the game. */
function pivots(id: string): Array<[number, number, number]> {
    const glb = fs.readFileSync(`public/models/${id}_lod0.glb`);
    const json = JSON.parse(glb.subarray(20, 20 + glb.readUInt32LE(12)).toString('utf8')) as {
        nodes: Array<{ name?: string; translation?: [number, number, number] }>;
    };
    return ['fl', 'fr', 'rl', 'rr'].map(wheel => {
        const node = json.nodes.find(entry => entry.name === `wheel_${wheel}`)!;
        return node.translation!.map(value => value * MODEL_SCALE[id]) as [number, number, number];
    });
}

describe('the drawn wheels', () => {
    it.each(Object.keys(MOVED) as CarClassId[])('of the %s stand where the sim\'s do', id => {
        const params = createVehicleParams(id);
        const wheels = pivots(id);
        const axles = drawnAxles(wheels.map(wheel => wheel[0]), wheels.map(wheel => wheel[2]), 0);
        const moved = modelOffset(params, axles.mid);
        expect(Math.abs(moved - MOVED[id])).toBeLessThan(0.01);
        const front = params.wheelbase * params.cgFront;
        wheels.forEach(([x, y, z], i) => {
            // Within 3 cm along and across, the same size of tyre
            expect(Math.abs(z + moved - (i < 2 ? front : front - params.wheelbase))).toBeLessThan(0.03);
            expect(Math.abs(x - params.trackWidth / 2 * (i % 2 ? -1 : 1))).toBeLessThan(0.04);
            expect(Math.abs(y - params.wheelRadius)).toBeLessThan(0.02);
        });
    });
});
