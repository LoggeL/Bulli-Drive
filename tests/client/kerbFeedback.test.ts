// @vitest-environment happy-dom
import * as THREE from 'three';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CarPose } from '../../src/client/vehicle/carPose.js';
import { state } from '../../src/client/state.js';
import { createRemotePose } from '../../src/shared/net/interpolation.js';
import { createFlatWorld } from '../../src/shared/sim/scenarios.js';

// Who drives over the drawn kerbs, and what the player gets of it: the own
// car's frame (vehicle/v2Driver.ts) and the other cars' (net/remotes.ts).

const kicks: number[] = [];
vi.mock('../../src/client/camera/ChaseCamera.js', async importOriginal => ({
    ...await importOriginal<typeof import('../../src/client/camera/ChaseCamera.js')>(),
    kickActiveChaseCamera: (shake: number) => { kicks.push(shake); }
}));
// Nothing here loads a model or a texture
vi.mock('../../src/client/assets/gltfLoader.js', () => ({
    createGltfModelLoader: () => Promise.reject(new Error('no models in this test')),
    getKTX2Loader: () => null
}));
const noopContext = new Proxy({}, { get: () => () => undefined });
const DT = 1 / 60;

beforeAll(() => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => noopContext as never);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    state.scene = new THREE.Scene();
});

afterAll(() => {
    vi.restoreAllMocks();
});

describe('the own car on a kerb', () => {
    it('nudges the camera, far less than a crash, and not again right after', async () => {
        const { driveLocalCar } = await import('../../src/client/vehicle/v2Driver.js');
        const { Bulli } = await import('../../src/client/entities/Bulli.js');
        const { gameHooks } = await import('../../src/client/game/hooks.js');
        gameHooks.world = createFlatWorld();
        const car = new Bulli(0x5E8C7A, true, 'bulli');
        let blow = 0;
        car.rideKerbs = () => blow;
        const frames = (count: number, hard: number) => {
            for (let i = 0; i < count; i++) {
                blow = hard;
                driveLocalCar(car, DT);
            }
        };
        try {
            // Set down first: that is a landing of its own
            frames(60, 0);
            kicks.length = 0;
            frames(5, 0.3);
            expect(kicks, 'a wheel that rolls up slowly').toEqual([]);
            frames(1, 1.5);
            frames(20, 4);
            expect(kicks, 'both axles, once').toHaveLength(1);
            frames(10, 0);
            frames(1, 50);
            expect(kicks).toHaveLength(2);
            expect(kicks[1]).toBeGreaterThan(kicks[0]);
            // A crash kicks up to 0.14 m
            expect(kicks[1]).toBeLessThan(0.03);
        } finally {
            gameHooks.world = null;
            car.dispose();
        }
    });
});

describe('the other cars on a kerb', () => {
    it('are taken over it every frame before they are posed, by their distance; hidden ones are not', async () => {
        const { netDriver } = await import('../../src/client/net/netDriver.js');
        const { noteSnapshotCars, updateRemoteCars, clearRemoteViews } = await import('../../src/client/net/remotes.js');
        const calls: string[] = [];
        const remote = {
            carType: 'beetle', model: {}, nametag: null, angle: 0, speed: 0,
            group: new THREE.Group(), bodyGroup: new THREE.Group(),
            powerups: { ghost: {}, shield: {}, size: {}, speed: {} },
            rideKerbs: (look: CarPose, _world: unknown, dt: number, distance: number) => {
                calls.push(`kerbs ${distance.toFixed(0)} m ${dt === DT}`);
                look.raise(0.15, 0, 0);
                return 0;
            },
            setPose: (look: CarPose) => { calls.push(`pose ${look.position.y.toFixed(2)}`); },
            setDriveState: () => {}, setAfkVisual: () => {}
        };
        vi.spyOn(netDriver, 'idForSlot').mockReturnValue('other');
        vi.spyOn(netDriver.clock, 'ready', 'get').mockReturnValue(true);
        vi.spyOn(netDriver.clock, 'serverTickAt').mockReturnValue(100);
        const { camera, remotePlayers } = state;
        state.camera = new THREE.PerspectiveCamera();
        state.camera.position.set(0, 0, -30);
        state.remotePlayers = { other: remote } as never;
        try {
            const car = { slot: 1, flags: 0, ...createRemotePose(), scale: 1, vx: 0, vz: 0, steerAngle: 0, rpm: 900, gear: 1, skid: 0, input: { steer: 0, throttle: 0, brake: 0, buttons: 0 } };
            for (const serverTick of [88, 91, 94, 97, 100]) noteSnapshotCars({ serverTick, cars: [car] } as never);
            updateRemoteCars(DT, 0, 0);
            updateRemoteCars(DT, 0, 0);
            expect(calls).toEqual(['kerbs 30 m true', 'pose 0.15', 'kerbs 30 m true', 'pose 0.15']);
            calls.length = 0;
            remote.group.visible = false;
            updateRemoteCars(DT, 0, 0);
            expect(calls[0]).toBe('kerbs Infinity m true');
        } finally {
            clearRemoteViews();
            state.camera = camera;
            state.remotePlayers = remotePlayers;
        }
    });
});
