import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createGroundWorld } from '../../src/shared/sim/scenarios.js';
import { createVehicleParams } from '../../src/shared/sim/vehicleClasses.js';

// The model on the sim's pose (CarModel.setPose, GltfCarBody.applyWheels):
// the drawn wheels stand on the ground the sim's wheels stand on, whatever
// the attitude, although the model's axles are elsewhere than the sim's.
// A stand-in GLB with the wheel pivots of the 356 (the most lopsided one).

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MANIFEST = JSON.parse(readFileSync(path.join(ROOT, 'public/models/manifest.json'), 'utf8'));
const PIVOTS: Record<string, [number, number, number]> = {
    wheel_fl: [0.653, 0.326, 1.175], wheel_fr: [-0.653, 0.326, 1.175],
    wheel_rl: [0.636, 0.326, -0.925], wheel_rr: [-0.636, 0.326, -0.925]
};

vi.mock('../../src/client/render/lighting.js', () => ({ lightingTier: () => 'desktop' }));
vi.mock('../../src/client/assets/gameModels.js', async () => {
    const { ModelCache } = await import('../../src/client/assets/ModelCache.js');
    const glb = () => {
        const root = new THREE.Group();
        root.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({ name: 'paint_primary' })));
        for (const [name, at] of Object.entries(PIVOTS)) {
            const pivot = new THREE.Group();
            pivot.name = name;
            pivot.position.set(...at);
            root.add(pivot);
        }
        return root;
    };
    const models = new ModelCache({
        createLoader: async () => ({ load: async () => glb() }),
        fetchManifest: async () => MANIFEST
    });
    return { models, whenModelsReady: () => models.whenLoaded() };
});

const { models } = await import('../../src/client/assets/gameModels.js');
const { CarModel } = await import('../../src/client/vehicle/CarModel.js');
const { CarPose } = await import('../../src/client/vehicle/carPose.js');
const { archTravel, MODEL_SCALE } = await import('../../src/client/vehicle/GltfCarBody.js');
const { DrawnRoads, setDrawnRoads } = await import('../../src/client/world/drawnRoads.js');

const sport = createVehicleParams('sport');
const RADIUS = 0.326 * MODEL_SCALE.sport;

function posed(p: { x?: number; y: number; z?: number; yaw: number; pitch: number; roll: number; scale?: number }, height: (x: number, z: number) => number, frames = 1) {
    const model = new CarModel(0x445566, 'sport');
    const pose = new CarPose('sport', sport);
    pose.fromPose({ x: 0, z: 0, scale: 1, ...p });
    pose.probe(sport, createGroundWorld(height));
    for (let i = 0; i < frames; i++) {
        model.setPose(pose);
        model.setDriveState(0, pose.steer, false);
        model.updateFrame(1 / 60, i / 60, null);
    }
    model.group.updateMatrixWorld(true);
    const wheels = Object.keys(PIVOTS).map(name => model.group.getObjectByName(name)!.getWorldPosition(new THREE.Vector3()));
    return { model, pose, wheels };
}

describe('the model on the pose of the sim', () => {
    beforeAll(async () => {
        await models.preload([0]);
        expect(models.status).toBe('ready');
    });

    it('stands on flat ground with the middle of its axles over the middle of the sim axles', () => {
        const { wheels } = posed({ y: 0, yaw: 0, pitch: 0, roll: 0 }, () => 0);
        for (const wheel of wheels) expect(wheel.y).toBeCloseTo(RADIUS, 6);
        // The sim's axles: cgFront · L ahead, the rest behind
        const middle = sport.wheelbase * (sport.cgFront - 0.5);
        expect((wheels[0].z + wheels[2].z) / 2).toBeCloseTo(middle, 6);
        // Left is +x at yaw 0
        expect(wheels[0].x).toBeGreaterThan(0);
        expect(wheels[1].x).toBeLessThan(0);
    });

    it('keeps every tyre on the ground when the body dives, leans and stands in a slope', () => {
        const slope = (_x: number, z: number) => 5 + 0.08 * z;
        // The body off the slope's angle by a little pitch and roll, as on its springs
        for (const [pitch, roll] of [[0.05, 0], [-0.05, 0], [0, 0.05], [0.02, -0.03]]) {
            const { wheels } = posed({ y: 5, yaw: 0.4, pitch: pitch - Math.atan(0.08 * Math.cos(0.4)), roll: roll + Math.atan(-0.08 * Math.sin(0.4)), x: 3, z: 0 }, slope);
            wheels.forEach((wheel, i) => {
                // The hub is a tyre radius over the ground (measured along the tilted body: some mm)
                expect(Math.abs(wheel.y - slope(wheel.x, wheel.z) - RADIUS), `pitch ${pitch} roll ${roll} wheel ${i}`).toBeLessThan(0.006);
            });
        }
    });

    it('tells where every tyre touches the ground, for its marks and its smoke', () => {
        const slope = (x: number, z: number) => 2 + 0.1 * x - 0.06 * z;
        // Along the heading (sin, cos) and to the left (cos, -sin), and the
        // body off that by what its springs give
        const pitch = -Math.atan(0.1 * Math.sin(1.1) - 0.06 * Math.cos(1.1)) + 0.03;
        const roll = Math.atan(0.1 * Math.cos(1.1) + 0.06 * Math.sin(1.1)) - 0.03;
        for (const scale of [1, 2]) {
            const { model, wheels } = posed({ y: slope(2, 5), yaw: 1.1, pitch, roll, x: 2, z: 5, scale }, slope);
            wheels.forEach((hub, i) => {
                const contact = model.contactPoint(i, new THREE.Vector3());
                expect(Math.abs(contact.y - slope(contact.x, contact.z)), `wheel ${i} scale ${scale}`).toBeLessThan(0.02 * scale);
                // A tyre radius under the hub (which moves in a little in the arch)
                expect(Math.abs(contact.distanceTo(hub) - RADIUS * scale)).toBeLessThan(0.005 * scale);
            });
        }
    });

    it('shows the attitude of the sim whatever the ground under it does', () => {
        const { model, pose } = posed({ y: 9, yaw: -2, pitch: 0.3, roll: -0.5 }, (x, z) => 0.2 * x - 0.1 * z, 30);
        const drawn = model.bodyGroup.getWorldQuaternion(new THREE.Quaternion());
        expect(drawn.angleTo(pose.orientation)).toBeLessThan(1e-6);
        // The nose is down, the left side is down
        expect(new THREE.Vector3(0, 0, 1).applyQuaternion(drawn).y).toBeCloseTo(-Math.sin(0.3), 6);
        expect(new THREE.Vector3(1, 0, 0).applyQuaternion(drawn).y).toBeLessThan(-0.3);
        // The contact shadow's plane lies on the ground under the car
        expect(model.group.position.y).toBeCloseTo(0, 9);
        expect(model.airHeight).toBeGreaterThan(7);
    });

    it('grows with Mega about the point under the car', () => {
        // 10 cm down on its springs, the tyres still on the ground
        const { wheels } = posed({ y: -0.1, yaw: 0, pitch: 0, roll: 0, scale: 2 }, () => 0);
        for (const wheel of wheels) expect(wheel.y).toBeCloseTo(2 * RADIUS, 6);
        expect((wheels[0].z + wheels[2].z) / 2).toBeCloseTo(2 * sport.wheelbase * (sport.cgFront - 0.5), 6);
    });

    it('rolls the drawn tyre over the ground as fast as the tyre of the sim', () => {
        const model = new CarModel(0x445566, 'sport');
        const pose = new CarPose('sport', sport);
        pose.fromPose({ x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0, scale: 1 });
        pose.probe(sport, createGroundWorld(() => 0));
        // 1 rad of the sim's wheel over ten frames, the rear left locked
        pose.wheelSpeed.splice(0, 4, 6, 6, 0, 6);
        for (let i = 0; i < 10; i++) {
            model.setPose(pose);
            model.setDriveState(2, 0, false);
            model.updateFrame(1 / 60, i / 60, null);
        }
        const spin = (name: string) => new THREE.Euler().setFromQuaternion(model.group.getObjectByName(name)!.quaternion, 'YZX').x;
        // The same way rolled: angle times radius
        expect(spin('wheel_fl') * RADIUS).toBeCloseTo(1 * sport.wheelRadius, 6);
        expect(spin('wheel_rl')).toBeCloseTo(0, 9);
    });

    it('puts its own wheels onto a drawn kerb: hubs, contact points, shadow, up to where one sees it', () => {
        // A sidewalk 0.15 m high right of x = 0, the car along it with its right wheels up
        const slab = { positions: [-3, 0.15, -20, 0, 0.15, -20, 0, 0.15, 20, -3, 0.15, 20], index: [0, 1, 2, 0, 2, 3] };
        const world = createGroundWorld(() => 0);
        const ride = (distance: number) => {
            const model = new CarModel(0x445566, 'sport');
            const pose = new CarPose('sport', sport);
            pose.fromPose({ x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0, scale: 1 });
            pose.probe(sport, world);
            model.rideKerbs(pose, world, 1 / 60, distance);
            model.setPose(pose);
            model.updateFrame(1 / 60, 0, null);
            model.group.updateMatrixWorld(true);
            return { model, pose, hubs: Object.keys(PIVOTS).map(name => model.group.getObjectByName(name)!.getWorldPosition(new THREE.Vector3())) };
        };
        setDrawnRoads(new DrawnRoads([slab]));
        try {
            const { model, hubs, pose } = ride(0);
            hubs.forEach((hub, i) => {
                const under = i % 2 === 1 ? 0.15 : 0;
                // (measured along the leaning body: some mm)
                expect(Math.abs(hub.y - under - RADIUS), `wheel ${i}`).toBeLessThan(0.006);
                expect(Math.abs(model.contactPoint(i, new THREE.Vector3()).y - under), `wheel ${i}`).toBeLessThan(0.004);
            });
            // The shadow's plane: half a kerb up in the middle, not "in the air"
            expect(model.group.position.y).toBeCloseTo(0.075, 3);
            expect(model.airHeight).toBe(0);
            expect(new THREE.Vector3(1, 0, 0).applyQuaternion(model.group.quaternion).y).toBeCloseTo(-Math.sin(Math.atan(0.15 / (1.306 * MODEL_SCALE.sport))), 2);
            expect(pose.roll).toBeLessThan(-0.08);
            // Too far away to see: not even looked up
            const lookup = vi.spyOn(DrawnRoads.prototype, 'wheelLift');
            expect(ride(500).hubs[1].y).toBeCloseTo(RADIUS, 6);
            expect(lookup).not.toHaveBeenCalled();
            lookup.mockRestore();
        } finally {
            setDrawnRoads(null);
        }
        expect(ride(0).hubs[1].y).toBeCloseTo(RADIUS, 6);
    });

    it('moves the wheels up in their arches while the body still comes after', () => {
        const slab = { positions: [-3, 0.1, -20, 0, 0.1, -20, 0, 0.1, 20, -3, 0.1, 20], index: [0, 1, 2, 0, 2, 3] };
        setDrawnRoads(new DrawnRoads([slab]));
        try {
            const world = createGroundWorld(() => 0);
            const model = new CarModel(0x445566, 'sport');
            const pose = new CarPose('sport', sport);
            // Beside the sidewalk, a frame later in the middle of it
            for (const x of [5, -1.5]) {
                pose.fromPose({ x, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0, scale: 1 });
                pose.probe(sport, world);
                model.rideKerbs(pose, world, 1 / 60);
                model.setPose(pose);
                model.updateFrame(1 / 60, 0, null);
                pose.jumped = false;
            }
            model.group.updateMatrixWorld(true);
            expect(pose.position.y).toBeLessThan(0.03);
            for (const name of Object.keys(PIVOTS)) {
                const hub = model.group.getObjectByName(name)!.getWorldPosition(new THREE.Vector3());
                expect(Math.abs(hub.y - 0.1 - RADIUS), name).toBeLessThan(0.006);
            }
        } finally {
            setDrawnRoads(null);
        }
    });

    it('lets the tyre give at the end of the arch instead of going through the fender', () => {
        const room = 0.12;
        expect(archTravel(-0.1, room)).toBe(-0.1);
        expect(archTravel(0.06, room)).toBe(0.06);
        let last = 0.06;
        for (let t = 0.07; t < 0.4; t += 0.01) {
            const shown = archTravel(t, room);
            expect(shown).toBeGreaterThan(last);
            expect(shown).toBeLessThan(room);
            last = shown;
        }
    });
});
