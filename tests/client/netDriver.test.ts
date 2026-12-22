import { describe, expect, it } from 'vitest';
import { NetDriver } from '../../src/client/net/netDriver.js';
import { LocalVehicle } from '../../src/client/vehicle/LocalVehicle.js';
import type { CompactCar, Snapshot } from '../../src/shared/net/codec.js';
import type { MemberInfo } from '../../src/shared/protocol.js';
import { createFlatWorld } from '../../src/shared/sim/scenarios.js';
import { createVehicleInput, createVehicleState } from '../../src/shared/sim/types.js';

// The local car on the netcode in the browser: the pose its corrections are
// measured on comes from the LocalVehicle (src/client/net/netDriver.ts), not
// from the prediction like in tests/shared/net.

const member = (id: string, slot: number): MemberInfo => ({ id, slot, name: id, color: 0, carType: 'bulli', profile: 'standard', ready: true });

function setup() {
    const world = createFlatWorld();
    const vehicle = new LocalVehicle('me', 'bulli', 'standard', world);
    const driver = new NetDriver();
    driver.enterRoom(world, false, [member('me', 0), member('other', 1)], vehicle.car, 'me');
    const p = driver.prediction!;
    p.startAt(1);
    p.spawnAt(0, 0, 0, 0);
    for (let i = 0; i < 12; i++) p.advance(createVehicleInput(), 0);
    vehicle.syncPrevFrom(p.prev);
    vehicle.net = driver;
    /** What the server says about both cars after tick t, the own one moved by (dx, roll). */
    const snapshot = (t: number, otherRoll: number, dx: number, roll: number): Snapshot => {
        const self = createVehicleState();
        expect(p.stateAt(t, self)).toBe(true);
        self.x += dx;
        self.roll += roll;
        const other: CompactCar = {
            slot: 1, flags: 0, x: 5, y: 0, z: 0, yaw: 0, vx: 0, vy: 0, vz: 0, yawRate: 0, steerAngle: 0, input: createVehicleInput(),
            scale: 1, boostMeter: 0, ghostTicks: 0, pitch: 0, roll: otherRoll, pitchRate: 0, rollRate: 0, rpm: 0, gear: 1, skid: 0
        };
        return {
            serverTick: t, lastProcessedSeq: -1, inputSlack: null, bufferTarget: 1, carCount: 2, missedInputs: 0,
            self: { slot: 0, state: self, flags: 0, mods: 0, input: createVehicleInput() }, cars: [other]
        };
    };
    // The first snapshot after the start always jumps
    const settle = (otherRoll: number) => {
        driver.onSnapshot(snapshot(3, otherRoll, 0, 0), vehicle, 0);
        driver.cameraSnap = false;
    };
    return { driver, vehicle, p, snapshot, settle };
}

describe('corrections of the own car on screen', () => {
    it('keep its own lean, whatever the car beside it does', () => {
        const { driver, vehicle, p, snapshot, settle } = setup();
        settle(0.5);
        expect(p.remotes.size).toBe(1);
        driver.onSnapshot(snapshot(6, 0.5, 0.05, 0), vehicle, 50);
        // The step to the side is smoothed; the level car stays level
        expect(driver.offset.x).toBeCloseTo(-0.05, 2);
        expect(Math.abs(driver.offset.roll)).toBeLessThan(0.02);
        expect(Math.abs(driver.offset.pitch)).toBeLessThan(0.02);
        expect(driver.cameraSnap).toBe(false);
        expect(driver.stats.renderSnaps).toBe(0);
    });

    it('smooth a lean of its own', () => {
        const { driver, vehicle, snapshot, settle } = setup();
        settle(0);
        const before = vehicle.renderPose(true, { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0 }).roll;
        // Right before the present, so the springs have no time to settle
        driver.onSnapshot(snapshot(12, 0, 0, 0.05), vehicle, 50);
        expect(driver.offset.roll).toBeCloseTo(-0.05, 2);
        expect(vehicle.renderPose(true, { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0 }).roll).toBeCloseTo(before, 6);
    });
});
