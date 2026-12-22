// @vitest-environment happy-dom
import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OwnCarSound } from '../../src/client/effects/carSounds.js';

// What the game hands to the cars' sounds (effects/carAudio.ts): its events
// once each, and the own car as it drives. The sounds are a recorder.

const calls: string[] = [];
const recorder = {
    impact: (speed: number) => calls.push(`impact ${speed}`),
    hit: (name: string) => calls.push(name),
    silence: vi.fn(),
    update: vi.fn()
};
vi.mock('../../src/client/effects/sounds.js', () => ({ carSounds: () => recorder }));

const { playCarEvents, updateCarAudio } = await import('../../src/client/effects/carAudio.js');
const { LocalVehicle } = await import('../../src/client/vehicle/LocalVehicle.js');
const { createFlatWorld } = await import('../../src/shared/sim/scenarios.js');
const { state } = await import('../../src/client/state.js');

function car() {
    const vehicle = new LocalVehicle('local', 'bulli', 'standard', createFlatWorld());
    vehicle.car.state.wallTicks = 100;
    return vehicle;
}
const own = () => recorder.update.mock.lastCall![1] as OwnCarSound | null;

beforeEach(() => {
    calls.length = 0;
    vi.clearAllMocks();
    state.camera = new THREE.PerspectiveCamera();
    state.inMenu = state.dead = false;
    // Long after the last blow of another test
    updateCarAudio(10);
});

afterEach(() => { state.bulli = null as never; });

describe('the events of the own car', () => {
    it('make one sound per blow, and another for a harder one', () => {
        const vehicle = car();
        vehicle.events.wallImpact = 5;
        playCarEvents(vehicle);
        // It bounces for some ticks
        updateCarAudio(0.05);
        vehicle.events.wallImpact = 4;
        playCarEvents(vehicle);
        expect(calls).toEqual(['impact 5']);
        updateCarAudio(0.05);
        vehicle.events.carImpact = 12;
        playCarEvents(vehicle);
        expect(calls).toEqual(['impact 5', 'impact 12']);
        updateCarAudio(0.3);
        vehicle.events.wallImpact = vehicle.events.carImpact = 3;
        playCarEvents(vehicle);
        expect(calls).toEqual(['impact 5', 'impact 12', 'impact 3']);
    });

    it('play gear changes, reverse too, and landings', () => {
        const vehicle = car();
        playCarEvents(vehicle);
        expect(calls).toEqual([]);
        vehicle.events.gearShift = 0;
        playCarEvents(vehicle);
        vehicle.events.gearShift = -1;
        vehicle.events.landedImpact = 4;
        playCarEvents(vehicle);
        expect(calls).toEqual(['shift', 'thump']);
    });
});

describe('a kerb', () => {
    it('thumps once per axle at 60 km/h, but not for every wheel', () => {
        const vehicle = car();
        const frame = (blow: number) => {
            vehicle.events.kerb = blow;
            playCarEvents(vehicle);
            updateCarAudio(1 / 60);
        };
        // Left and right wheel of the front axle right after each other, the rear axle 0.15 s later
        for (const blow of [3, 0, 3, 0, 0, 0, 0, 0, 0, 3]) frame(blow);
        expect(calls).toEqual(['kerb', 'kerb']);
    });

    it('is silent when a wheel just rolls up', () => {
        const vehicle = car();
        vehicle.events.kerb = 0.1;
        playCarEvents(vehicle);
        expect(calls).toEqual([]);
    });
});

describe('the own car per frame', () => {
    const drive = (vehicle: InstanceType<typeof LocalVehicle>) => {
        state.bulli = { vehicle, carType: 'bulli', powerups: { speed: { active: false } } } as never;
        playCarEvents(vehicle);
        updateCarAudio(1 / 60);
        return own();
    };

    it('drives with the pedal of its gear, off while shifting', () => {
        const vehicle = car();
        Object.assign(vehicle.car.state, { rpm: 2500, gear: 2, skid: 51, vx: 3, vz: 4 });
        Object.assign(vehicle.car.input, { throttle: 255, brake: 0 });
        expect(drive(vehicle)).toMatchObject({ classId: 'bulli', rpm: 2500, throttle: 1, shifting: false, speed: 5, skid: 0.2, scraping: 0 });
        // Backwards the brake is the gas
        Object.assign(vehicle.car.state, { gear: 0, shiftTicks: 4 });
        Object.assign(vehicle.car.input, { throttle: 0, brake: 255 });
        expect(drive(vehicle)).toMatchObject({ throttle: 1, shifting: true });
    });

    it('scrapes over the ground and along a wall', () => {
        const vehicle = car();
        vehicle.events.scrape = 7;
        expect(drive(vehicle)!.scraping).toBe(7);
        vehicle.events.scrape = 0;
        vehicle.car.state.wallTicks = 0;
        vehicle.car.state.vz = 10;
        expect(drive(vehicle)!.scraping).toBeGreaterThan(3);
    });

    it('is not heard while it is destroyed, and nothing is in the menu', () => {
        state.dead = true;
        expect(drive(car())).toBeNull();
        expect(recorder.silence).not.toHaveBeenCalled();
        state.dead = false;
        state.inMenu = true;
        recorder.update.mockClear();
        updateCarAudio(1 / 60);
        expect(recorder.silence).toHaveBeenCalledOnce();
        expect(recorder.update).not.toHaveBeenCalled();
    });
});
