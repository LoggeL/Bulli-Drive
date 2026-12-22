import * as fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { drawnAxles, MODEL_SCALE } from '../../src/client/vehicle/GltfCarBody.js';
import { modelOffset } from '../../src/client/vehicle/carPose.js';
import { createVehicleParams, frontReach } from '../../src/shared/sim/vehicleClasses.js';
import type { CarClassId } from '../../src/shared/sim/types.js';

// The wheels and bumpers of the delivered models against those of the sim
// (docs/sim-v3-design.md, 5.4): the model stands between its axles, the
// sim's pose under the centre of gravity. How far each model has to move
// (m, + = ahead) is the physics' own reckoning there.
const MOVED: Record<CarClassId, number> = { bulli: 0.12, beetle: 0.05, pickup: -0.05, sport: -0.02, jeep: -0.1 };

type Vec = [number, number, number];
interface Gltf {
    nodes: Array<{ name?: string; translation?: Vec; scale?: Vec; children?: number[]; mesh?: number }>;
    meshes: Array<{ primitives: Array<{ material: number; attributes: { POSITION: number } }> }>;
    accessors: Array<{ min: Vec; max: Vec }>;
    materials: Array<{ name: string }>;
}

function model(id: string): Gltf {
    const glb = fs.readFileSync(`public/models/${id}_lod0.glb`);
    return JSON.parse(glb.subarray(20, 20 + glb.readUInt32LE(12)).toString('utf8')) as Gltf;
}

/** The wheel pivots (FL, FR, RL, RR) in the packed model, metres in the game. */
function pivots(id: string): Vec[] {
    const { nodes } = model(id);
    return ['fl', 'fr', 'rl', 'rr'].map(wheel => {
        const node = nodes.find(entry => entry.name === `wheel_${wheel}`)!;
        return node.translation!.map(value => value * MODEL_SCALE[id]) as Vec;
    });
}

/** The rearmost and the foremost point of the body, metres in the game. */
function ends(id: string): [number, number] {
    const gltf = model(id);
    const mesh = gltf.nodes[gltf.nodes.find(entry => entry.name === 'body')!.children![0]];
    // (the glass comes in one piece with the shadow under the car)
    const parts = gltf.meshes[mesh.mesh!].primitives.filter(part => gltf.materials[part.material].name !== 'glass')
        .map(part => gltf.accessors[part.attributes.POSITION]);
    const at = (z: number) => (z * mesh.scale![2] + mesh.translation![2]) * MODEL_SCALE[id];
    return [at(Math.min(...parts.map(part => part.min[2]))), at(Math.max(...parts.map(part => part.max[2])))];
}

function modelMoved(id: CarClassId): number {
    const wheels = pivots(id);
    return modelOffset(createVehicleParams(id), drawnAxles(wheels.map(wheel => wheel[0]), wheels.map(wheel => wheel[2]), 0).mid);
}

describe('the drawn wheels', () => {
    it.each(Object.keys(MOVED) as CarClassId[])('of the %s stand where the sim\'s do', id => {
        const params = createVehicleParams(id);
        const wheels = pivots(id);
        const moved = modelMoved(id);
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

describe('the drawn bumpers', () => {
    it.each(Object.keys(MOVED) as CarClassId[])('of the %s end where its collision circles do, front and rear', id => {
        const params = createVehicleParams(id), moved = modelMoved(id);
        const [rear, front] = ends(id);
        // A car stands at a wall with its bumper, neither in it nor off it
        expect(Math.abs(front + moved - frontReach(params))).toBeLessThan(0.03);
        expect(Math.abs(-rear - moved - (params.colliderOffset + params.colliderRadius - params.bodyShift))).toBeLessThan(0.03);
    });
});
