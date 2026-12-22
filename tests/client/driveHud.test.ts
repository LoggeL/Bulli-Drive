// @vitest-environment happy-dom
import { beforeAll, describe, expect, it } from 'vitest';
import { updateDriveHud } from '../../src/client/ui/hud.js';
import { state } from '../../src/client/state.js';
import { LocalVehicle } from '../../src/client/vehicle/LocalVehicle.js';
import { createFlatWorld } from '../../src/shared/sim/scenarios.js';

// The phone's instrument (ui/hud.ts, #phone-gauge): speed, gear and revs
// of the own car over the boost bar.

const text = (id: string) => document.getElementById(id)!.textContent;

beforeAll(() => {
    document.body.innerHTML = '<div id="drive-meter"><span id="phone-gear"></span><span id="phone-speed"></span><i id="phone-revs-fill"></i></div>';
});

describe('the phone\'s instrument', () => {
    it('shows speed, gear and revs, red when the next gear is due', () => {
        const vehicle = new LocalVehicle('local', 'bulli', 'standard', createFlatWorld());
        // The sim's own redline, whatever it is
        (vehicle.car.params as { redline?: number }).redline = 5000;
        // 25 m/s, per 1/60 s
        state.bulli = { speed: 25 / 60, carType: 'bulli' } as never;
        Object.assign(vehicle.car.state, { gear: 3, rpm: 2750 });
        updateDriveHud(vehicle);
        expect([text('phone-speed'), text('phone-gear')]).toEqual(['90', '3']);
        const revs = document.getElementById('phone-revs-fill')!;
        expect(revs.style.transform).toBe('scaleX(0.5)');
        expect(revs.classList.contains('red')).toBe(false);
        state.bulli!.speed = -5 / 60;
        Object.assign(vehicle.car.state, { gear: 0, rpm: 5000 });
        updateDriveHud(vehicle);
        expect([text('phone-speed'), text('phone-gear')]).toEqual(['18', 'R']);
        expect(revs.classList.contains('red')).toBe(true);
    });
});
