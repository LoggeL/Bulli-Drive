import { describe, expect, it } from 'vitest';
import { mapFor } from '../../../src/server/maps.js';
import { spawnCar } from '../../../src/shared/sim/scenarios.js';
import type { CarClassId } from '../../../src/shared/sim/types.js';
import { CAR_CLASS_IDS } from '../../../src/shared/sim/vehicleClasses.js';
import { stepVehicle } from '../../../src/shared/sim/world.js';

// The open ground in the east of logge-forge (docs/sim-v3-design.md 5.13):
// no roads, only the shape of the land, gravel where no tree stands, and
// the way back to a road. Every car follows the lines with the real physics.

type Line = readonly (readonly [number, number])[];

const map = mapFor('logge-forge'), world = map.simWorld;

/** Follows the line at `kmh`, looking 6 m and half a second ahead; stops at its end or after `seconds`. Starts at `start` km/h. */
function follow(id: CarClassId, line: Line, kmh: number, seconds: number, start = 0) {
    const [[x0, z0], [x1, z1]] = line;
    const car = spawnCar(world, 'a', id, x0, z0, Math.atan2(x1 - x0, z1 - z0), start / 3.6);
    const s = car.state;
    let part = 1, upright = 1, impact = 0, flight = 0, takeOff: [number, number] | null = null, done = false;
    for (let t = 0; t < seconds * 60 && !done; t++) {
        const speed = Math.hypot(s.vx, s.vz);
        // The point ahead: along the line from the foot of the car's position
        let left = 6 + 0.5 * speed, i = part;
        const foot = (k: number) => {
            const [ax, az] = line[k - 1], [bx, bz] = line[k], length = Math.hypot(bx - ax, bz - az);
            return { length, along: ((s.x - ax) * (bx - ax) + (s.z - az) * (bz - az)) / length };
        };
        while (part < line.length - 1 && foot(part).along > foot(part).length) i = ++part;
        done = part === line.length - 1 && foot(part).along > foot(part).length;
        for (left += Math.max(0, foot(i).along); i < line.length - 1 && left > foot(i).length; i++) left -= foot(i).length;
        const [ax, az] = line[i - 1], [bx, bz] = line[i], u = Math.min(1, left / Math.hypot(bx - ax, bz - az));
        const turn = Math.atan2(ax + (bx - ax) * u - s.x, az + (bz - az) * u - s.z) - s.yaw;
        const want = Math.atan2(Math.sin(turn), Math.cos(turn));
        car.input.steer = Math.round(127 * Math.max(-1, Math.min(1, want * 2.5)));
        car.input.throttle = speed * 3.6 < kmh ? 255 : 0;
        car.input.brake = speed * 3.6 > kmh + 12 ? 160 : 0;
        stepVehicle(car, world);
        upright = Math.min(upright, Math.cos(s.roll) * Math.cos(s.pitch));
        impact = Math.max(impact, car.events.wallImpact);
        if (s.grounded) takeOff = null;
        else flight = Math.max(flight, Math.hypot(s.x - (takeOff ??= [s.x, s.z])[0], s.z - takeOff[1]));
    }
    return { done, upright, impact, flight };
}

const HEAP: Line = [[454, 101], [483, 104], [512, 107], [564, 112], [610, 117], [630, 119]];
const LINES: Record<string, { line: Line; kmh: number; seconds: number }> = {
    'round the charcoal grove and through the gate': {
        line: [[640, 120], [668, 124], [690, 138], [696, 156], [686, 172], [664, 180], [640, 180], [612, 180], [586, 188], [556, 207], [520, 218], [486, 212], [458, 192], [440, 162], [432, 126], [436, 100]],
        kmh: 45, seconds: 60
    },
    'from the lookout down into the pit and out by the haul road': {
        line: [[640, 527], [630, 530], [618, 542], [600, 554], [576, 558], [548, 559], [520, 561], [496, 565], [476, 572], [448, 576], [424, 556], [398, 522], [381, 480], [370, 430], [369, 380], [371, 340]],
        kmh: 60, seconds: 60
    },
    'from the pit up to the lookout': {
        line: [[448, 576], [476, 572], [496, 565], [520, 561], [548, 559], [576, 558], [600, 554], [618, 542], [630, 530]],
        kmh: 60, seconds: 40
    },
    'from the ring over the dunes to the cape': {
        line: [[735, 34], [744, 38], [764, 34], [786, 16], [806, 12], [820, 36], [824, 66], [818, 100], [814, 140], [820, 190], [838, 235], [852, 285], [856, 325]],
        kmh: 45, seconds: 60
    },
    'from the beach back up to the ring': {
        line: [[814, 140], [818, 100], [824, 66], [820, 36], [806, 12], [786, 16], [764, 34], [744, 38], [735, 34]],
        kmh: 45, seconds: 40
    }
};

describe('the open east of logge-forge', () => {
    it.each(Object.entries(LINES))('leads every car on its wheels, past every tree, %s', (_name, { line, kmh, seconds }) => {
        for (const id of CAR_CLASS_IDS) {
            const run = follow(id, line, kmh, seconds);
            expect(run.done, `${id} gets there`).toBe(true);
            expect(run.upright, `${id} stays on its wheels`).toBeGreaterThan(0.5);
            expect(run.impact, `${id} hits something`).toBe(0);
        }
    });

    it('throws a car off the slag heap: farther the faster, and down on its wheels', () => {
        for (const id of CAR_CLASS_IDS) {
            const flights = [60, 80, 100, 120].map(kmh => {
                const run = follow(id, HEAP, kmh, 30, kmh);
                expect(run.done && run.upright > 0.5, `${id} at ${kmh} km/h`).toBe(true);
                return run.flight;
            });
            // 13, 25, 40 and 55 m in the Bulli
            for (let k = 1; k < flights.length; k++) expect(flights[k] - flights[k - 1], `${id}: ${flights}`).toBeGreaterThan(8);
            expect(flights[2], id).toBeGreaterThan(35);
        }
    });
});
