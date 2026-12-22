import { describe, expect, it } from 'vitest';
import {
    CAR_BOOSTING, CAR_DRAFTING, CAR_DRIFTING, CAR_RACE_GHOST, MOD_BOGGED, MOD_LAUNCH, CAR_GHOST, CAR_GHOST_EXIT, CAR_GROUNDED, CAR_IDLE, CAR_MEGA,
    CAR_RESPAWN_SHIELD, CAR_SHIELD, CAR_TURBO, CAR_WAS_GHOST, COMPACT_BYTES, decodeInputPacket,
    decodeRemoteState, decodeSnapshot, encodeInputPacket, encodeSnapshot, flagsToMods, FRAME_INPUT, INPUT_FROZEN,
    inputPacketSize, MOD_MEGA, MOD_TURBO, SELF_BLOCK_BYTES, SELF_BLOCK_KEYS, SNAPSHOT_HEADER_BYTES,
    bitsToMods, modsToBits, stateFlags, type CompactCar, type InputPacket, type Snapshot
} from '../../../src/shared/net/codec.js';
import {
    POS_STEP, quantByte, quantHeight, quantPos, quantRpm, quantScale, quantSpeed, quantSteer, quantTiltRate, quantUnit,
    quantYaw, quantYawRate, unquantYaw
} from '../../../src/shared/net/quant.js';
import { mulberry32 } from '../../../src/shared/math/rng.js';
import { createLongWorld, spawnCar } from '../sim/helpers.js';
import { BTN_HANDBRAKE } from '../../../src/shared/sim/constants.js';
import { createVehicleModifiers, createVehicleState, type VehicleInput, type VehicleState } from '../../../src/shared/sim/types.js';
import { CAR_CLASS_IDS, createVehicleParams } from '../../../src/shared/sim/vehicleClasses.js';
import { stepVehicle } from '../../../src/shared/sim/world.js';

// Binary frames (docs/phase-1b-design.md, 3.3, 3.4, 15.1; docs/sim-v3-design.md, 2).

const bulli = createVehicleParams('bulli');

function input(steer: number, throttle: number, brake: number, buttons: number): VehicleInput {
    return { steer, throttle, brake, buttons };
}

describe('input packets', () => {
    it('round-trip 1 to 8 inputs, newest first, with the extremes', () => {
        const all = [input(-127, 255, 0, 15), input(127, 0, 255, 0), input(0, 128, 1, 8), input(-1, 1, 254, 4),
            input(5, 6, 7, 1), input(-50, 60, 70, 2), input(100, 200, 50, 3), input(-127, 0, 0, 12)];
        for (let n = 1; n <= 8; n++) {
            const packet: InputPacket = { flags: INPUT_FROZEN, seq: 0xfffffff0 + n, tick: 123456 + n, inputs: all.slice(0, n) };
            const bytes = encodeInputPacket(packet);
            expect(bytes.byteLength).toBe(inputPacketSize(n));
            expect(decodeInputPacket(bytes)).toEqual(packet);
        }
        // 3 inputs are 23 bytes (3.3)
        expect(inputPacketSize(3)).toBe(23);
    });

    it('rejects broken frames', () => {
        const good = encodeInputPacket({ flags: 0, seq: 1, tick: 2, inputs: [input(0, 0, 0, 0), input(0, 0, 0, 0)] });
        expect(decodeInputPacket(good.subarray(0, good.byteLength - 1))).toBeNull();
        expect(decodeInputPacket(new Uint8Array([...good, 0]))).toBeNull();
        const wrongKind = good.slice();
        wrongKind[0] = 0x02;
        expect(decodeInputPacket(wrongKind)).toBeNull();
        const tooMany = good.slice();
        tooMany[1] = 9;
        expect(decodeInputPacket(tooMany)).toBeNull();
        const none = good.slice();
        none[1] = 0;
        expect(decodeInputPacket(none)).toBeNull();
        expect(decodeInputPacket(new Uint8Array(0))).toBeNull();
        expect(() => encodeInputPacket({ flags: 0, seq: 0, tick: 0, inputs: [] })).toThrow();
    });
});

// A car in the middle of a drifting flight with every field off its default
function busyState(random: () => number): VehicleState {
    const s = createVehicleState();
    for (const key of Object.keys(s) as (keyof VehicleState)[]) {
        const value = s[key];
        if (typeof value === 'boolean') (s as unknown as Record<string, boolean>)[key] = random() < 0.5;
        else (s as unknown as Record<string, number>)[key] = value + (random() - 0.5) * 40;
    }
    // Counters are integers in their ranges
    s.airTicks = 200; s.driftTicks = 4000; s.driftLowTicks = 7; s.wallTicks = 255;
    s.resetHold = 31; s.reverseHold = 8; s.ghostTicks = 180; s.ghostExit = 179; s.waterTicks = 42;
    s.overTicks = 137;
    s.gear = 3; s.shiftTicks = 11; s.skid = 201;
    s.x = -1234.56789; s.z = 987.654321; s.yaw = 17.5;
    return s;
}

function compactOf(slot: number, s: VehicleState, flags: number, last: VehicleInput): CompactCar {
    return {
        slot, flags, x: s.x, y: s.y, z: s.z, yaw: s.yaw, vx: s.vx, vy: s.vy, vz: s.vz, yawRate: s.yawRate,
        steerAngle: s.steerAngle, input: last, scale: s.scale, boostMeter: s.boostMeter, ghostTicks: s.ghostTicks,
        pitch: s.pitch, roll: s.roll, pitchRate: s.pitchRate, rollRate: s.rollRate,
        rpm: s.rpm, gear: s.gear, skid: s.skid
    };
}

function randomCar(slot: number, random: () => number): CompactCar {
    const s = createVehicleState();
    s.x = (random() - 0.5) * 1000; s.z = (random() - 0.5) * 1000; s.y = random() * 30;
    s.yaw = (random() - 0.5) * 20; s.vx = (random() - 0.5) * 170; s.vy = (random() - 0.5) * 40; s.vz = (random() - 0.5) * 170;
    s.yawRate = (random() - 0.5) * 12; s.steerAngle = (random() - 0.5) * 1.2; s.scale = 1 + random() * 1.5;
    s.boostMeter = random(); s.ghostTicks = Math.floor(random() * 255);
    s.pitch = (random() - 0.5) * 6; s.roll = (random() - 0.5) * 6;
    s.pitchRate = (random() - 0.5) * 12; s.rollRate = (random() - 0.5) * 12;
    s.rpm = random() * 8000; s.gear = Math.floor(random() * 5); s.skid = Math.floor(random() * 256);
    return compactOf(slot, s, CAR_GROUNDED, input(3, 200, 0, 2));
}

function snapshotWith(cars: CompactCar[], self: Snapshot['self']): Snapshot {
    return {
        serverTick: 4_000_000_001, lastProcessedSeq: 77, inputSlack: -3, bufferTarget: 2, carCount: cars.length,
        missedInputs: 4, self, cars
    };
}

describe('snapshots', () => {
    it('lists every VehicleState key in the self block exactly once', () => {
        const keys = Object.keys(createVehicleState()).sort();
        expect([...SELF_BLOCK_KEYS].sort()).toEqual(keys);
        expect(new Set(SELF_BLOCK_KEYS).size).toBe(SELF_BLOCK_KEYS.length);
        // Slot, 21 numbers as f64 (pose 6, velocities 6, wheels 4, steering,
        // engine speed, boost, scale, draft), 11 counters as u8, 2 as u16,
        // booleans, flags u16, mods, input
        expect(SELF_BLOCK_BYTES).toBe(1 + 21 * 8 + 11 + 2 * 2 + 1 + 2 + 1 + 4);
        // The 32 bytes of v7 without suspension, rear grip and load, plus
        // two u16 angles, two i8 rates, rpm, gear and skid as u8
        expect(COMPACT_BYTES).toBe(32 - 3 + 2 * 2 + 2 + 3);
        expect(SNAPSHOT_HEADER_BYTES).toBe(16);
    });

    it('carries the own car bit for bit', () => {
        const random = mulberry32(7);
        for (let i = 0; i < 20; i++) {
            const state = busyState(random);
            const self = { slot: 9, state, flags: CAR_IDLE | CAR_GROUNDED, mods: 21, input: input(-127, 255, 3, 15) };
            const decoded = decodeSnapshot(encodeSnapshot(snapshotWith([], self)))!;
            expect(decoded.self).toEqual(self);
            for (const key of Object.keys(state) as (keyof VehicleState)[]) {
                expect(Object.is(decoded.self!.state[key], state[key]), key).toBe(true);
            }
        }
    });

    it('round-trips the header and 0, 1 and 32 cars within half a quantisation step', () => {
        const random = mulberry32(11);
        for (const count of [0, 1, 32]) {
            const cars = Array.from({ length: count }, (_, i) => randomCar(i * 7 % 256, random));
            const snap = snapshotWith(cars, null);
            const bytes = encodeSnapshot(snap);
            expect(bytes.byteLength).toBe(SNAPSHOT_HEADER_BYTES + count * COMPACT_BYTES);
            const decoded = decodeSnapshot(bytes)!;
            expect({ ...decoded, cars: [] }).toEqual({ ...snap, cars: [] });
            decoded.cars.forEach((car, i) => {
                const original = cars[i];
                expect(car.slot).toBe(original.slot);
                expect(car.flags).toBe(original.flags);
                expect(car.input).toEqual(original.input);
                expect(Math.abs(car.x - original.x)).toBeLessThanOrEqual(POS_STEP / 2 + 1e-9);
                expect(Math.abs(car.z - original.z)).toBeLessThanOrEqual(POS_STEP / 2 + 1e-9);
                expect(Math.abs(car.y - original.y)).toBeLessThanOrEqual(0.005 + 1e-9);
                for (const key of ['vx', 'vy', 'vz'] as const) expect(Math.abs(car[key] - original[key])).toBeLessThanOrEqual(0.005 + 1e-9);
                const dyaw = Math.atan2(Math.sin(car.yaw - original.yaw), Math.cos(car.yaw - original.yaw));
                expect(Math.abs(dyaw)).toBeLessThanOrEqual(Math.PI / 65536 + 1e-9);
                expect(Math.abs(car.yawRate - original.yawRate)).toBeLessThanOrEqual(0.0005 + 1e-9);
                expect(Math.abs(car.steerAngle - original.steerAngle)).toBeLessThanOrEqual(0.0025 + 1e-9);
                expect(Math.abs(car.scale - original.scale)).toBeLessThanOrEqual(0.005 + 1e-9);
                expect(Math.abs(car.boostMeter - original.boostMeter)).toBeLessThanOrEqual(0.5 / 255 + 1e-9);
                for (const key of ['pitch', 'roll'] as const) expect(Math.abs(car[key] - original[key])).toBeLessThanOrEqual(Math.PI / 65536 + 1e-9);
                for (const key of ['pitchRate', 'rollRate'] as const) expect(Math.abs(car[key] - original[key])).toBeLessThanOrEqual(0.025 + 1e-9);
                expect(Math.abs(car.rpm - original.rpm)).toBeLessThanOrEqual(20 + 1e-9);
                expect([car.gear, car.skid]).toEqual([original.gear, original.skid]);
            });
        }
    });

    it('wraps the yaw onto one turn', () => {
        for (const yaw of [0, Math.PI, -Math.PI, 7 * Math.PI, -0.0001, 1e6]) {
            const back = unquantYaw(quantYaw(yaw));
            expect(Math.abs(Math.atan2(Math.sin(back - yaw), Math.cos(back - yaw)))).toBeLessThan(1e-4);
        }
    });

    it('rejects broken frames and non-finite self blocks', () => {
        const random = mulberry32(3);
        const self = { slot: 1, state: busyState(random), flags: 0, mods: 0, input: input(0, 0, 0, 0) };
        const good = encodeSnapshot(snapshotWith([randomCar(2, random)], self));
        expect(decodeSnapshot(good)).not.toBeNull();
        expect(decodeSnapshot(good.subarray(0, good.byteLength - 1))).toBeNull();
        const moreCars = good.slice();
        moreCars[12] = 5;
        expect(decodeSnapshot(moreCars)).toBeNull();
        const noSelf = good.slice();
        noSelf[1] = 0;
        expect(decodeSnapshot(noSelf)).toBeNull();
        const nan = { ...self, state: { ...self.state, vx: NaN } };
        expect(decodeSnapshot(encodeSnapshot(snapshotWith([], nan)))).toBeNull();
        const inf = { ...self, state: { ...self.state, x: Infinity } };
        expect(decodeSnapshot(encodeSnapshot(snapshotWith([], inf)))).toBeNull();
        expect(decodeSnapshot(new Uint8Array([2, 0, 0]))).toBeNull();
    });

    it('encodes "no seq yet" and "no slack" distinctly', () => {
        const decoded = decodeSnapshot(encodeSnapshot({ ...snapshotWith([], null), lastProcessedSeq: -1, inputSlack: null }))!;
        expect(decoded.lastProcessedSeq).toBe(-1);
        expect(decoded.inputSlack).toBeNull();
    });
});

describe('modifier bits', () => {
    it('round-trip every combination; bit 4 (the removed Super Jump) is dropped', () => {
        for (let bits = 0; bits < 128; bits++) {
            const mods = bitsToMods(bits, createVehicleModifiers());
            expect(modsToBits(mods)).toBe(bits & ~4);
        }
    });
});

describe('decodeRemoteState', () => {
    it('fills a complete, finite state that does not boost from nothing', () => {
        const random = mulberry32(5);
        for (let i = 0; i < 50; i++) {
            const car = randomCar(i, random);
            car.flags |= (i % 2 ? CAR_GHOST_EXIT : 0);
            const out = decodeRemoteState(car, busyState(random), bulli);
            for (const [key, value] of Object.entries(out)) {
                if (typeof value === 'number') expect(Number.isFinite(value), key).toBe(true);
            }
            expect(Object.keys(out).sort()).toEqual(Object.keys(createVehicleState()).sort());
            expect(out.wallTicks).toBe(255);
            expect(out.grounded).toBe(true);
            expect(out.airTicks).toBe(0);
            expect(out.ghostExit).toBe(i % 2);
            expect(out.overTicks).toBe(0);
            expect([out.pitch, out.roll, out.pitchRate, out.rollRate]).toEqual([car.pitch, car.roll, car.pitchRate, car.rollRate]);
        }
    });

    it('lets the prediction go on without a jerk: a second of driving on differs by centimetres', () => {
        // The server's car and the client's copy of it from one record, both
        // stepped with the same input
        const world = createLongWorld();
        for (const classId of CAR_CLASS_IDS) {
            for (const [name, drive] of Object.entries({
                straight: input(0, 255, 0, 0), corner: input(90, 160, 0, 0), braking: input(0, 0, 255, 0), handbrake: input(60, 0, 0, BTN_HANDBRAKE)
            })) {
                const server = spawnCar(world, 'a', classId, 0, 0, 0.4, 25);
                Object.assign(server.input, drive);
                for (let tick = 0; tick < 40; tick++) stepVehicle(server, world);
                const record = decodeSnapshot(encodeSnapshot(snapshotWith([compactOf(1, server.state, stateFlags(server.state), drive)], null)))!.cars[0];
                const client = spawnCar(world, 'a', classId, 0, 0, 0);
                decodeRemoteState(record, client.state, client.params);
                Object.assign(client.input, drive);
                const speed = Math.hypot(server.state.vx, server.state.vz);
                for (let tick = 0; tick < 30; tick++) {
                    stepVehicle(server, world);
                    stepVehicle(client, world);
                    const label = `${classId} ${name} tick ${tick}`;
                    const a = server.state, b = client.state;
                    expect(Math.hypot(a.x - b.x, a.z - b.z), label).toBeLessThan(0.01 + tick * 0.006);
                    expect(Math.abs(a.y - b.y), label).toBeLessThan(0.02);
                    expect(Math.abs(Math.hypot(b.vx, b.vz) - Math.hypot(a.vx, a.vz)), label).toBeLessThan(0.02 * speed);
                    expect(Math.abs(a.pitch - b.pitch) + Math.abs(a.roll - b.roll), label).toBeLessThan(0.02);
                }
            }
        }
    });

    it('keeps a car reversing in reverse', () => {
        const world = createLongWorld();
        const server = spawnCar(world, 'a', 'bulli', 0, 0, 0);
        server.input.brake = 255;
        for (let tick = 0; tick < 60; tick++) stepVehicle(server, world);
        const drive = input(0, 0, 255, 0);
        const record = decodeSnapshot(encodeSnapshot(snapshotWith([compactOf(1, server.state, stateFlags(server.state), drive)], null)))!.cars[0];
        const client = spawnCar(world, 'a', 'bulli', 0, 0, 0);
        decodeRemoteState(record, client.state, client.params);
        client.input.brake = 255;
        const before = client.state.vz;
        expect(before).toBeLessThan(-2);
        for (let tick = 0; tick < 10; tick++) stepVehicle(client, world);
        expect(client.state.vz).toBeLessThan(before);
    });
});

describe('quantisation (3.4)', () => {
    it('saturates every field at its range and maps non-finite values to 0', () => {
        // x/z: i24 in 1/4096 m, ±2048 m
        expect(quantPos(1e6)).toBe((1 << 23) - 1);
        expect(quantPos(-1e6)).toBe(-(1 << 23));
        expect(quantPos(1)).toBe(4096);
        // y: i16 in cm; speeds: i16 in cm/s; yaw rate: i16 in mrad/s
        expect(quantHeight(400)).toBe(32767);
        expect(quantHeight(-400)).toBe(-32768);
        expect(quantHeight(1.234)).toBe(123);
        expect(quantSpeed(1000)).toBe(32767);
        expect(quantSpeed(-1000)).toBe(-32768);
        expect(quantYawRate(40)).toBe(32767);
        expect(quantYawRate(-40)).toBe(-32768);
        // steer: i8 in 1/200 rad, symmetric ±127; pitch and roll rate: i8 in
        // 1/20 rad/s; engine speed: u8 in 40 1/min
        expect(quantSteer(2)).toBe(127);
        expect(quantSteer(-2)).toBe(-127);
        expect(quantTiltRate(1)).toBe(20);
        expect(quantTiltRate(9)).toBe(127);
        expect(quantTiltRate(-9)).toBe(-127);
        expect(quantRpm(4000)).toBe(100);
        expect(quantRpm(20000)).toBe(255);
        expect(quantRpm(-500)).toBe(0);
        // 0..1 in 1/255; scale 1..3.55 in 1/100; bytes 0..255
        expect(quantUnit(1.5)).toBe(255);
        expect(quantUnit(-0.5)).toBe(0);
        expect(quantUnit(0.5)).toBe(128);
        expect(quantScale(0.5)).toBe(0);
        expect(quantScale(9)).toBe(255);
        expect(quantScale(1.35)).toBe(35);
        expect(quantByte(300)).toBe(255);
        expect(quantByte(-3)).toBe(0);
        for (const bad of [NaN, Infinity, -Infinity]) {
            for (const quant of [quantPos, quantHeight, quantSpeed, quantYawRate, quantSteer, quantTiltRate, quantRpm, quantUnit, quantScale, quantByte, quantYaw]) {
                expect(quant(bad), `${quant.name}(${bad})`).toBe(0);
            }
        }
    });

    it('maps the yaw onto 0..65535 and back onto -π..π', () => {
        expect(quantYaw(0)).toBe(0);
        expect(quantYaw(Math.PI / 2)).toBe(16384);
        expect(quantYaw(-Math.PI / 2)).toBe(49152);
        // Just under a full turn rounds up to 65536, which is 0 again
        expect(quantYaw(2 * Math.PI - 1e-9)).toBe(0);
        expect(quantYaw(-1e-9)).toBe(0);
        expect(unquantYaw(16384)).toBeCloseTo(Math.PI / 2, 12);
        // Half a turn stays +π, one step more is just above -π
        expect(unquantYaw(32768)).toBeCloseTo(Math.PI, 12);
        expect(unquantYaw(32769)).toBeCloseTo(-Math.PI + 2 * Math.PI / 65536, 12);
        expect(unquantYaw(49152)).toBeCloseTo(-Math.PI / 2, 12);
    });
});

describe('car flags', () => {
    it('turn each powerup flag into its modifier, both shields into shield', () => {
        const none = { turbo: false, mega: false, ghost: false, shield: false, launch: false, bogged: false };
        const mods = (flags: number) => flagsToMods(flags, createVehicleModifiers());
        expect(mods(0)).toEqual(none);
        expect(mods(CAR_TURBO)).toEqual({ ...none, turbo: true });
        expect(mods(CAR_MEGA)).toEqual({ ...none, mega: true });
        expect(mods(CAR_GHOST)).toEqual({ ...none, ghost: true });
        expect(mods(CAR_SHIELD)).toEqual({ ...none, shield: true });
        expect(mods(CAR_RESPAWN_SHIELD)).toEqual({ ...none, shield: true });
        // Flags that are no modifier leave them all off
        expect(mods(CAR_GROUNDED | CAR_BOOSTING | CAR_IDLE)).toEqual(none);
        // Nor do the bits of the removed Super Jump (1 << 5) and flip (1 << 11)
        expect(mods(1 << 5 | 1 << 11)).toEqual(none);
        // Bits the same flags would have as modifier bits do not leak in
        expect(mods(MOD_TURBO | MOD_MEGA | 4)).toEqual(none);
        // The race flags are no modifiers either, and a launch window left
        // in the target object is cleared (other cars' windows are not sent)
        const stale = { ...createVehicleModifiers(), launch: true, bogged: true };
        expect(flagsToMods(CAR_RACE_GHOST | CAR_DRAFTING, stale)).toEqual(none);
    });

    it('carry the race start windows as mod bits 32 and 64 (protocol v3)', () => {
        const none = createVehicleModifiers();
        expect(MOD_LAUNCH).toBe(32);
        expect(MOD_BOGGED).toBe(64);
        expect(modsToBits({ ...none, launch: true })).toBe(32);
        expect(modsToBits({ ...none, bogged: true })).toBe(64);
        expect(bitsToMods(32, createVehicleModifiers())).toEqual({ ...none, launch: true });
        expect(bitsToMods(64, createVehicleModifiers())).toEqual({ ...none, bogged: true });
        expect(bitsToMods(0, { ...none, launch: true, bogged: true })).toEqual(none);
    });

    it('use bits 14 and 15 of the u16 for the race ghost and drafting', () => {
        expect(CAR_RACE_GHOST).toBe(1 << 14);
        expect(CAR_DRAFTING).toBe(1 << 15);
        // Both survive the compact record's u16
        const random = mulberry32(3);
        const car = { ...randomCar(1, random), flags: CAR_RACE_GHOST | CAR_DRAFTING | CAR_GROUNDED };
        expect(decodeSnapshot(encodeSnapshot(snapshotWith([car], null)))!.cars[0].flags).toBe(CAR_RACE_GHOST | CAR_DRAFTING | CAR_GROUNDED);
    });

    it('derive each state flag from its own field', () => {
        const flagsOf = (patch: Partial<VehicleState>) => stateFlags({ ...createVehicleState(), grounded: false, ...patch });
        expect(flagsOf({})).toBe(0);
        expect(flagsOf({ grounded: true })).toBe(CAR_GROUNDED);
        expect(flagsOf({ boosting: true })).toBe(CAR_BOOSTING);
        expect(flagsOf({ driftTicks: 1 })).toBe(CAR_DRIFTING);
        expect(flagsOf({ wasGhost: true })).toBe(CAR_WAS_GHOST);
        expect(flagsOf({ ghostExit: 1 })).toBe(CAR_GHOST_EXIT);
        // Drafting only above 0.3 (the look of wind lines, phase-2-design 13)
        expect(flagsOf({ draft: 0.3 })).toBe(0);
        expect(flagsOf({ draft: 0.31 })).toBe(CAR_DRAFTING);
        // The attitude and the gear are no flags
        expect(flagsOf({ roll: -0.2, overTicks: 20, gear: 3 })).toBe(0);
        expect(flagsOf({ grounded: true, boosting: true, driftTicks: 30, wasGhost: true, ghostExit: 9 }))
            .toBe(CAR_GROUNDED | CAR_BOOSTING | CAR_DRIFTING | CAR_WAS_GHOST | CAR_GHOST_EXIT);
    });
});

describe('decodeRemoteState derives what the record does not carry', () => {
    function record(flags: number, patch: Partial<CompactCar> = {}): CompactCar {
        return {
            slot: 3, flags, x: 1, y: 2, z: 3, yaw: 0, vx: 10, vy: 0, vz: 10, yawRate: 0.5, steerAngle: 0.1,
            input: input(0, 0, 0, 2), scale: 1, boostMeter: 0.5, ghostTicks: 0,
            pitch: 0, roll: 0, pitchRate: 0, rollRate: 0, rpm: 0, gear: 1, skid: 0,
            ...patch
        };
    }

    it('wheels that roll with the road, the rear ones locked by the handbrake', () => {
        // Heading +x at 10 m/s: all four turn at v/r = 10 / 0.383
        const ahead = { yaw: Math.PI / 2, vx: 10, vz: 0, yawRate: 0, steerAngle: 0 };
        const rolling = decodeRemoteState(record(CAR_GROUNDED, ahead), createVehicleState(), bulli);
        for (const w of [rolling.wFL, rolling.wFR, rolling.wRL, rolling.wRR]) expect(w).toBeCloseTo(10 / 0.383, 6);
        // Turning left at 1 rad/s the right wheels are half a track (0.7865 m) further out
        const turning = decodeRemoteState(record(CAR_GROUNDED, { ...ahead, yawRate: 1 }), createVehicleState(), bulli);
        expect(turning.wRL).toBeCloseTo((10 - 0.7865) / 0.383, 6);
        expect(turning.wRR).toBeCloseTo((10 + 0.7865) / 0.383, 6);
        const held = decodeRemoteState(record(CAR_GROUNDED, { ...ahead, input: input(0, 0, 0, BTN_HANDBRAKE) }), createVehicleState(), bulli);
        expect([held.wRL, held.wRR]).toEqual([0, 0]);
        expect(held.wFL).toBeCloseTo(10 / 0.383, 6);
        // Gear and engine speed come from the record, a broken gear is limited
        const third = decodeRemoteState(record(CAR_GROUNDED, { ...ahead, gear: 3, rpm: 2400 }), createVehicleState(), bulli);
        expect([third.gear, third.rpm, third.shiftTicks]).toEqual([3, 2400, 0]);
        expect(decodeRemoteState(record(CAR_GROUNDED, { gear: 200 }), createVehicleState(), bulli).gear).toBe(4);
    });

    it('air, boost, drift and ghost from the flags, the attitude from the record', () => {
        const flying = decodeRemoteState(record(CAR_BOOSTING | CAR_DRIFTING | CAR_WAS_GHOST, { pitch: 0.05, roll: -2.5, rollRate: 3 }), createVehicleState(), bulli);
        expect(flying.grounded).toBe(false);
        expect(flying.airTicks).toBe(0);
        expect(flying.boosting).toBe(true);
        expect(flying.driftTicks).toBe(1);
        expect(flying.wasGhost).toBe(true);
        expect(flying.ghostExit).toBe(0);
        expect([flying.pitch, flying.roll, flying.pitchRate, flying.rollRate]).toEqual([0.05, -2.5, 0, 3]);
        // The slipstream is not in the record: a stale value is cleared, even
        // with the drafting flag set (it is for the looks only)
        const plain = decodeRemoteState(record(CAR_GROUNDED | CAR_DRAFTING), { ...createVehicleState(), draft: 0.8 }, bulli);
        expect(plain.draft).toBe(0);
        expect(plain.boosting).toBe(false);
        expect(plain.driftTicks).toBe(0);
        expect(plain.wasGhost).toBe(false);
        expect({ x: plain.x, y: plain.y, z: plain.z, yawRate: plain.yawRate, steerAngle: plain.steerAngle, boostMeter: plain.boostMeter, scale: plain.scale })
            .toEqual({ x: 1, y: 2, z: 3, yawRate: 0.5, steerAngle: 0.1, boostMeter: 0.5, scale: 1 });
    });
});

describe('snapshot header edge cases', () => {
    it('keeps seq 0 apart from "none yet" and clamps the slack short of NO_SLACK', () => {
        const at = (patch: Partial<Snapshot>) => decodeSnapshot(encodeSnapshot({ ...snapshotWith([], null), ...patch }))!;
        expect(at({ lastProcessedSeq: 0 }).lastProcessedSeq).toBe(0);
        expect(at({ inputSlack: 0 }).inputSlack).toBe(0);
        expect(at({ inputSlack: 500 }).inputSlack).toBe(127);
        expect(at({ inputSlack: -500 }).inputSlack).toBe(-127);
        expect(at({ inputSlack: 2.6 }).inputSlack).toBe(3);
    });

    it('rejects an input frame, a short header and a count that does not match the length', () => {
        const input1 = encodeInputPacket({ flags: 0, seq: 1, tick: 2, inputs: [input(0, 0, 0, 0)] });
        expect(decodeSnapshot(input1)).toBeNull();
        const good = encodeSnapshot(snapshotWith([randomCar(1, mulberry32(1))], null));
        expect(decodeSnapshot(good.subarray(0, 15))).toBeNull();
        const wrongKind = good.slice();
        wrongKind[0] = FRAME_INPUT;
        expect(decodeSnapshot(wrongKind)).toBeNull();
        const fewerCars = good.slice();
        fewerCars[12] = 0;
        expect(decodeSnapshot(fewerCars)).toBeNull();
        // An input decoder handed a snapshot says no as well
        expect(decodeInputPacket(good)).toBeNull();
    });

    it('carries a car on its roof, its boost and its ghost ticks', () => {
        const car = { ...randomCar(4, mulberry32(2)), boostMeter: 1, roll: Math.PI, pitch: -1.2, ghostTicks: 77, flags: 0 };
        const back = decodeSnapshot(encodeSnapshot(snapshotWith([car], null)))!.cars[0];
        // Half a turn in 65536 steps
        expect(Math.abs(Math.abs(back.roll) - Math.PI)).toBeLessThan(1e-4);
        expect(back.pitch).toBeCloseTo(-1.2, 4);
        expect(back.ghostTicks).toBe(77);
        // A full meter comes back as exactly 1
        expect(back.boostMeter).toBe(1);
    });
});
