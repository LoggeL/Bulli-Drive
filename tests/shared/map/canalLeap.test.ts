import { describe, expect, it } from 'vitest';
import { mapFor } from '../../../src/server/maps.js';
import { spawnCar } from '../../../src/shared/sim/scenarios.js';
import { CAR_CLASS_IDS } from '../../../src/shared/sim/vehicleClasses.js';
import { stepVehicle } from '../../../src/shared/sim/world.js';

// A jump over the channel that comes up short (80-95 km/h) lands on the quay
// built out over the south bank; the bank's own slope threw most cars onto
// their roof (docs/sim-v3-design.md 5.8)
describe('Canal Leap, too short', () => {
    const map = mapFor('bulli-bay'), world = map.simWorld;
    const jump = map.activities.activities.find(a => a.id === 'jump-canal') as { x: number; z: number };

    it.each(CAR_CLASS_IDS)('keeps the %s off its roof', id => {
        const tipped: string[] = [];
        for (const kmh of [80, 85, 90, 95]) {
            for (const [off, yaw] of [[-1.5, 0.05], [0, 0], [1.5, 0.05]]) {
                const car = spawnCar(world, 'a', id, jump.x + off, jump.z - 18, yaw, kmh / 3.6);
                const s = car.state;
                let landed = -1, upright = 1;
                for (let t = 0; t < 600 && (landed < 0 || t < landed + 300); t++) {
                    // On the gas up to the speed, off it once down
                    car.input.throttle = landed < 0 && Math.hypot(s.vx, s.vz) * 3.6 < kmh ? 255 : 0;
                    stepVehicle(car, world);
                    if (landed < 0 && s.grounded && s.z > jump.z + 15) landed = t;
                    if (landed >= 0) upright = Math.min(upright, Math.cos(s.roll) * Math.cos(s.pitch));
                }
                expect(landed, `${kmh} km/h: lands`).toBeGreaterThan(0);
                if (upright < 0.2) tipped.push(`${kmh} km/h from ${off} m`);
            }
        }
        expect(tipped).toEqual([]);
    });
});
