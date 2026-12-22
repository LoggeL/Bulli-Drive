// Drives every car class through a set of manoeuvres with the inputs of a
// keyboard (everything fully on or off) and prints what a driver would
// notice (docs/sim-v3-design.md, 5). A tool for tuning, not a test.
//
//   npx tsx scripts/sim-drive.ts                     # all classes, all manoeuvres
//   npx tsx scripts/sim-drive.ts --class=bulli --only=slalom,kerb
//   npx tsx scripts/sim-drive.ts --profile=touch

import { loadMap } from '../src/server/maps.js';
import { mulberry32 } from '../src/shared/math/rng.js';
import { BTN_BOOST, BTN_HANDBRAKE, DEG, SIM_HZ, SIM_TUNING } from '../src/shared/sim/constants.js';
import { createGroundWorld, forwardSpeed, slipAngle, spawnCar } from '../src/shared/sim/scenarios.js';
import type { AssistProfile, CarClassId, SimCar } from '../src/shared/sim/types.js';
import { overlapsColliders } from '../src/shared/sim/collision.js';
import { placeVehicle } from '../src/shared/sim/vehicle.js';
import { CAR_CLASS_IDS } from '../src/shared/sim/vehicleClasses.js';
import { stepVehicle } from '../src/shared/sim/world.js';
import { brakeLimit, driveLimit, lateralLimit } from '../src/shared/sim/limits.js';
import { SIM_SURFACE_ICE, SIM_SURFACE_SNOW } from '../src/shared/sim/surfaces.js';
import { SURFACE } from '../src/shared/map/types.js';
import type { SimWorld } from '../src/shared/world/colliders.js';

const arg = (name: string): string | undefined => process.argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const classes = (arg('class')?.split(',') ?? CAR_CLASS_IDS) as CarClassId[];
const only = arg('only')?.split(',');
const profile = (arg('profile') ?? 'standard') as AssistProfile;

interface Keys { gas?: boolean; brake?: boolean; steer?: number; hand?: boolean; boost?: boolean }

const flat = createGroundWorld(() => 0, [], [], 6000);

function step(car: SimCar, world: SimWorld, keys: Keys): void {
    car.input.throttle = keys.gas ? 255 : 0;
    car.input.brake = keys.brake ? 255 : 0;
    car.input.steer = (keys.steer ?? 0) * 127;
    car.input.buttons = (keys.hand ? BTN_HANDBRAKE : 0) | (keys.boost ? BTN_BOOST : 0);
    stepVehicle(car, world);
}

const f = (v: number, digits = 1): string => v.toFixed(digits).padStart(digits === 0 ? 4 : 5 + digits - 1);
const deg = (v: number): string => (v / DEG).toFixed(0).padStart(4);
const speed = (car: SimCar): number => Math.hypot(car.state.vx, car.state.vz);
const energy = (car: SimCar): number => {
    const s = car.state;
    return (s.vx * s.vx + s.vy * s.vy + s.vz * s.vz) / 2 + SIM_TUNING.GRAVITY * s.y;
};
const start = (id: CarClassId, v: number, world = flat, z = 0): SimCar => spawnCar(world, 'a', id, 0, z, 0, v, profile);

// Lateral acceleration (g) over a tick from the change of the velocity
function lateral(car: SimCar, vx: number, vz: number): number {
    const s = car.state;
    const v = Math.max(1, Math.hypot(vx, vz));
    return ((s.vx - vx) * vz - (s.vz - vz) * vx) / v * SIM_HZ / SIM_TUNING.GRAVITY;
}

const manoeuvres: Record<string, (id: CarClassId) => string> = {
    rest(id) {
        const car = start(id, 0);
        let last = 0;
        for (let t = 0; t < 180; t++) {
            step(car, flat, {});
            if (speed(car) > 0 || car.state.y !== 0) last = t;
        }
        const s = car.state;
        return `y ${f(s.y, 4)} pitch ${f(s.pitch / DEG, 3)}° loads ${car.wheels.map(w => w.load.toFixed(0)).join(' ')} (still after ${last + 1} ticks)`;
    },
    sprint(id) {
        const car = start(id, 0);
        let t100 = 0, t50 = 0, maxPitch = 0, shifts = '', spin = 0;
        for (let t = 1; t <= 60 * SIM_HZ; t++) {
            step(car, flat, { gas: true });
            const v = forwardSpeed(car.state);
            if (!t50 && v >= 50 / 3.6) t50 = t;
            if (!t100 && v >= 100 / 3.6) t100 = t;
            if (car.events.gearShift >= 0) shifts += ` ${car.events.gearShift}@${v.toFixed(0)}`;
            maxPitch = Math.min(maxPitch, car.state.pitch);
            if (car.state.skid > 20) spin++;
        }
        return `0-50 ${f(t50 / SIM_HZ, 2)} s, 0-100 ${f(t100 / SIM_HZ, 2)} s, top ${f(forwardSpeed(car.state), 2)} of ${car.params.topSpeed}, squat ${f(-maxPitch / DEG)}°, wheelspin ${spin} ticks, shifts${shifts}`;
    },
    boost(id) {
        const car = start(id, car0(id));
        car.state.boostMeter = 1;
        let top = 0;
        for (let t = 0; t < 8 * SIM_HZ; t++) {
            car.state.boostMeter = Math.max(car.state.boostMeter, 0.5);
            step(car, flat, { gas: true, boost: true });
            top = Math.max(top, forwardSpeed(car.state));
        }
        const at8 = top;
        for (let t = 0; t < 30 * SIM_HZ; t++) { car.state.boostMeter = 1; step(car, flat, { gas: true, boost: true }); }
        return `from vtop: ${f(at8)} after 8 s, ${f(forwardSpeed(car.state))} at last`;
    },
    brake(id) {
        const out: string[] = [];
        for (const v of [100 / 3.6, 45]) {
            const car = start(id, v);
            let t = 0, dive = 0;
            while (speed(car) > 0.3 && t < 1000) {
                step(car, flat, { brake: true });
                dive = Math.max(dive, car.state.pitch);
                t++;
            }
            out.push(`${(v * 3.6).toFixed(0)}-0: ${f(car.state.z)} m in ${f(t / SIM_HZ)} s, dive ${f(dive / DEG)}°, off line ${f(car.state.x, 2)} m`);
        }
        return out.join('; ');
    },
    // Full lock and full throttle held from this speed
    corner(id) {
        const out: string[] = [];
        for (const v of [10, 20, 30, 40, car0(id)]) {
            const car = start(id, v);
            let most = 0, beta = 0, roll = 0, tilt = 0, sum = 0, n = 0, over = false;
            for (let t = 0; t < 4 * SIM_HZ; t++) {
                const vx = car.state.vx, vz = car.state.vz;
                step(car, flat, { gas: true, steer: 1 });
                const a = lateral(car, vx, vz);
                if (t > 60) { sum += a; n++; }
                most = Math.max(most, a);
                beta = Math.max(beta, Math.abs(slipAngle(car.state)));
                roll = Math.max(roll, Math.abs(car.state.roll));
                if (car.wheels.filter(w => !w.contact).length > 0) tilt++;
                if (car.state.overTicks > 0) over = true;
            }
            out.push(`v${v}: ${f(most, 2)}g ø${f(sum / n, 2)}g β${deg(beta)} roll${f(roll / DEG)} v→${f(speed(car), 0)}${tilt ? ` lift ${tilt}` : ''}${over ? ' OVER' : ''}`);
        }
        return '\n      ' + out.join('\n      ');
    },
    // Lifting the throttle in a full-lock corner, then throttle again
    liftoff(id) {
        const out: string[] = [];
        for (const v of [20, 30, 40]) {
            const car = start(id, v);
            for (let t = 0; t < 60; t++) step(car, flat, { gas: true, steer: 1 });
            const before = Math.abs(slipAngle(car.state));
            let beta = 0;
            for (let t = 0; t < 60; t++) { step(car, flat, { steer: 1 }); beta = Math.max(beta, Math.abs(slipAngle(car.state))); }
            const yaw = car.state.yawRate;
            for (let t = 0; t < 90; t++) step(car, flat, { gas: true });
            out.push(`v${v}: β ${deg(before)} →${deg(beta)}, r ${f(yaw, 2)}, 1.5 s later β ${deg(slipAngle(car.state))}`);
        }
        return out.join('; ');
    },
    braketurn(id) {
        const out: string[] = [];
        for (const v of [20, 30, 40]) {
            const car = start(id, v);
            for (let t = 0; t < 40; t++) step(car, flat, { gas: true, steer: 1 });
            let beta = 0, roll = 0;
            const yaw0 = car.state.yaw;
            for (let t = 0; t < 60; t++) {
                step(car, flat, { brake: true, steer: 1 });
                if (speed(car) > 3) beta = Math.max(beta, Math.abs(slipAngle(car.state)));
                roll = Math.max(roll, Math.abs(car.state.roll));
            }
            out.push(`v${v}: β${deg(beta)} turned${deg(car.state.yaw - yaw0)}° v→${f(speed(car), 0)} roll${f(roll / DEG)}`);
        }
        return out.join('; ');
    },
    slalom(id) {
        const out: string[] = [];
        for (const [v, half] of [[15, 45], [25, 36], [35, 36], [45, 30], [45, 60]]) {
            const car = start(id, v);
            let beta = 0, roll = 0, lift = 0, over = 0;
            for (let t = 0; t < 6 * SIM_HZ; t++) {
                step(car, flat, { gas: true, steer: Math.floor(t / half) % 2 === 0 ? 1 : -1 });
                beta = Math.max(beta, Math.abs(slipAngle(car.state)));
                roll = Math.max(roll, Math.abs(car.state.roll));
                if (car.wheels.some(w => !w.contact)) lift++;
                if (car.state.overTicks > 0) over++;
            }
            for (let t = 0; t < 60; t++) step(car, flat, { gas: true });
            out.push(`v${v}/${half}: β${deg(beta)} roll${f(roll / DEG)} v→${f(speed(car), 0)} lift ${lift} settle β${deg(slipAngle(car.state))} r ${f(car.state.yawRate, 2)}${over ? ' OVER' : ''}`);
        }
        return '\n      ' + out.join('\n      ');
    },
    // Handbrake for 0.5 s into a corner, then throttle; steering held into
    // the corner, or a keyboard player who holds the angle at about 25°
    drift(id) {
        const out: string[] = [];
        for (const v of [15, 22, 30, 38]) {
            for (const hold of [false, true]) {
                const car = start(id, v);
                let beta = 0, drifting = 0, filled = 0, spun = false, sum = 0, n = 0;
                for (let t = 0; t < 30; t++) step(car, flat, { gas: false, steer: 1, hand: true });
                const entry = Math.abs(slipAngle(car.state));
                for (let t = 0; t < 4 * SIM_HZ; t++) {
                    const b = -slipAngle(car.state);
                    const steer = !hold ? 1 : b > 25 * DEG ? -1 : b < 15 * DEG ? 1 : 0;
                    step(car, flat, { gas: true, steer });
                    const a = Math.abs(slipAngle(car.state));
                    beta = Math.max(beta, a);
                    if (forwardSpeed(car.state) < 1) spun = true;
                    if (car.events.drifting) drifting++;
                    if (t > 30) { sum += a; n++; }
                }
                filled = car.state.boostMeter;
                out.push(`v${v} ${hold ? 'hold' : 'lock'}: entry${deg(entry)} max${deg(beta)} ø${deg(sum / n)} drift ${f(drifting / SIM_HZ)} s boost ${f(filled, 2)} v→${f(speed(car), 0)}${spun ? ' SPUN' : ''}`);
            }
        }
        return '\n      ' + out.join('\n      ');
    },
    // Handbrake alone, pulled for good in a corner
    handbrake(id) {
        const out: string[] = [];
        for (const v of [15, 25, 35]) {
            const car = start(id, v);
            let t = 0, beta = 0;
            while (speed(car) > 0.3 && t < 1200) { step(car, flat, { hand: true, steer: t < 60 ? 1 : 0 }); beta = Math.max(beta, Math.abs(car.state.yaw)); t++; }
            const straight = start(id, v);
            let ts = 0;
            while (speed(straight) > 0.3 && ts < 1200) { step(straight, flat, { hand: true }); ts++; }
            out.push(`v${v}: turned${deg(beta)}° in ${f(t / SIM_HZ)} s; straight ${f(straight.state.z)} m`);
        }
        return out.join('; ');
    },
    ramp(id) {
        const out: string[] = [];
        const world = createGroundWorld(() => 0, [], [{ x: 0, z: 50, yaw: 0, width: 8, length: 12, height: 1.8 }]);
        for (const v of [14, 20, 30, 42]) for (const [name, keys] of [['coast', {}], ['gas', { gas: true }], ['gas+left', { gas: true, steer: 1 }], ['brake', { brake: true }]] as [string, Keys][]) {
            const car = start(id, v, world);
            let air = 0, top = 0, impact = 0, pitchLow = 0, pitchHigh = 0, gain = 0, over = false, landPitch = 0, landRoll = 0, landYaw = 0, was = true;
            const e0 = energy(car);
            for (let t = 0; t < 5 * SIM_HZ; t++) {
                step(car, world, car.state.grounded ? car.state.z < 40 ? { gas: v < 40 } : {} : keys);
                if (!car.state.grounded) air++;
                else if (!was && air > 20 && landPitch === 0) { landPitch = car.state.pitch; landRoll = car.state.roll; landYaw = car.state.yaw; }
                was = car.state.grounded;
                top = Math.max(top, car.state.y);
                impact = Math.max(impact, car.events.landedImpact);
                pitchLow = Math.min(pitchLow, car.state.pitch);
                pitchHigh = Math.max(pitchHigh, car.state.pitch);
                gain = Math.max(gain, energy(car) - e0);
                if (car.state.overTicks > 0) over = true;
            }
            out.push(`v${v} ${name.padEnd(8)}: air ${f(air / SIM_HZ, 2)} s top ${f(top, 2)} m impact ${f(impact)} pitch${deg(pitchLow)}..${deg(pitchHigh)} landing pitch${deg(landPitch)} roll${deg(landRoll)} yaw${deg(landYaw)} v→${f(speed(car))}${over ? ' OVER' : ''}`);
        }
        return '\n      ' + out.join('\n      ');
    },
    kerb(id) {
        const out: string[] = [];
        for (const h of [0.12, 0.25]) {
            const world = createGroundWorld((_x, z) => (z > 20 ? h : 0));
            const side = createGroundWorld(x => (x > 3 ? h : 0));
            for (const v of [5, 15, 30]) {
                const car = start(id, v, world);
                let top = 0, gain = 0, air = 0;
                const e0 = energy(car);
                for (let t = 0; t < 4 * SIM_HZ; t++) {
                    step(car, world, {});
                    top = Math.max(top, car.state.y - h);
                    gain = Math.max(gain, energy(car) - e0);
                    if (!car.state.grounded) air++;
                }
                const slide = start(id, v, side);
                let roll = 0, over = false;
                slide.state.vx = v; slide.state.vz = 3;
                slide.state.yaw = 0;
                for (let t = 0; t < 4 * SIM_HZ; t++) {
                    step(slide, side, {});
                    roll = Math.max(roll, Math.abs(slide.state.roll));
                    if (slide.state.overTicks > 0) over = true;
                }
                out.push(`${h * 100} cm v${v}: hop ${f(top, 2)} m air ${air} energy +${gain.toFixed(2)} | sideways: roll${deg(roll)}${over ? ' OVER' : ''}`);
            }
        }
        return '\n      ' + out.join('\n      ');
    },
    slope(id) {
        const out: string[] = [];
        for (const grade of [0.1, 0.3, 0.5]) {
            const world = createGroundWorld((x, z) => z * grade + x * 0.02);
            const car = start(id, 0, world);
            for (let t = 0; t < 600; t++) step(car, world, {});
            const drift = Math.hypot(car.state.x, car.state.z);
            const up = start(id, 0, world);
            for (let t = 0; t < 600; t++) step(up, world, { gas: true });
            out.push(`${grade * 100} %: crept ${drift.toFixed(4)} m, climbs at ${f(forwardSpeed(up.state))}`);
        }
        return out.join('; ');
    },
    reverse(id) {
        const car = start(id, 0);
        let t = 0;
        while (forwardSpeed(car.state) > -8 && t < 600) { step(car, flat, { brake: true }); t++; }
        const t8 = t;
        for (let k = 0; k < 240; k++) step(car, flat, { brake: true });
        const top = forwardSpeed(car.state);
        let beta = 0;
        for (let k = 0; k < 120; k++) { step(car, flat, { brake: true, steer: 1 }); beta = Math.max(beta, Math.abs(Math.atan2(car.state.vx * Math.cos(car.state.yaw) - car.state.vz * Math.sin(car.state.yaw), -forwardSpeed(car.state)))); }
        const yaw = car.state.yaw;
        let stop = 0;
        while (forwardSpeed(car.state) < 1 && stop < 600) { step(car, flat, { gas: true }); stop++; }
        return `8 m/s back after ${f(t8 / SIM_HZ, 2)} s, top ${f(top)}, full lock 2 s: turned${deg(yaw)}° β${deg(beta)}, forwards again after ${f(stop / SIM_HZ, 2)} s`;
    },
    // Full throttle on ice and snow: start, corner, brake
    winter(id) {
        const out: string[] = [];
        for (const [name, surface] of [['snow', SIM_SURFACE_SNOW], ['ice', SIM_SURFACE_ICE], ['sand', SURFACE.sand], ['grass', SURFACE.grass]] as const) {
            const world = { ...createGroundWorld(() => 0, [], [], 6000), surfaceAt: () => surface };
            const car = start(id, 0, world);
            let t = 0;
            while (forwardSpeed(car.state) < 20 && t < 3000) { step(car, world, { gas: true }); t++; }
            let beta = 0, sum = 0;
            for (let k = 0; k < 180; k++) {
                const vx = car.state.vx, vz = car.state.vz;
                step(car, world, { gas: true, steer: 1 });
                beta = Math.max(beta, Math.abs(slipAngle(car.state)));
                sum += lateral(car, vx, vz) / 180;
            }
            const b = start(id, 20, world);
            let k = 0;
            while (speed(b) > 0.3 && k < 3000) { step(b, world, { brake: true }); k++; }
            for (let i = 0; i < 2400; i++) step(car, world, { gas: true });
            out.push(`${name}: 0-72 km/h ${f(t / SIM_HZ)} s, corner ø${f(sum, 2)}g β${deg(beta)}, 72-0 ${f(b.state.z)} m, top ${f(speed(car))}`);
        }
        return '\n      ' + out.join('\n      ');
    },
    // What the sim reaches at a held speed against the formulas of
    // sim/limits.ts (the bots' and the map checks' model): sideways with the
    // best steering, on the brakes, under full throttle (m/s², sim/formula)
    limits(id) {
        const out: string[] = [];
        for (const name of ['asphalt', 'gravel', 'dirt', 'sand', 'snow', 'ice'] as const) {
            const surface = SURFACE[name];
            const world = { ...createGroundWorld(() => 0, [], [], 60_000), surfaceAt: () => surface };
            const cells: string[] = [];
            for (const v of [12, 20, 30, 40]) {
                let side = 0;
                for (const steer of [0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 1]) {
                    const car = start(id, v, world);
                    let pedal = 0, sum = 0, mean = 0;
                    for (let t = 0; t < 360; t++) {
                        const vx = car.state.vx, vz = car.state.vz;
                        const error = v - Math.hypot(vx, vz);
                        pedal = Math.max(0, Math.min(1, pedal + 0.02 * error));
                        car.input.throttle = Math.round(255 * Math.max(0, Math.min(1, pedal + 0.5 * error)));
                        car.input.steer = Math.round(127 * steer * Math.min(1, t / 60));
                        stepVehicle(car, world);
                        if (t >= 180) { sum += lateral(car, vx, vz) * SIM_TUNING.GRAVITY / 180; mean += v - error; }
                    }
                    // Only where the engine still holds the speed
                    if (mean / 180 > 0.95 * v) side = Math.max(side, sum);
                }
                const braked = start(id, v, world), driven = start(id, v, world);
                const change = (car: SimCar, keys: Keys): number => {
                    for (let t = 0; t < 6; t++) step(car, world, keys);
                    const from = forwardSpeed(car.state);
                    for (let t = 0; t < 6; t++) step(car, world, keys);
                    return (forwardSpeed(car.state) - from) * SIM_HZ / 6;
                };
                const brake = -change(braked, { brake: true }), drive = change(driven, { gas: true });
                const p = driven.params, gear = driven.state.gear;
                cells.push(`v${v} ${f(side)}/${f(lateralLimit(p, surface, v))} ${f(brake)}/${f(brakeLimit(p, surface, v))} ${f(drive)}/${f(driveLimit(p, surface, v, 0, gear))}`);
            }
            out.push(`${name.padEnd(8)} ${cells.join(' | ')}`);
        }
        return '\n      ' + out.join('\n      ');
    },
    wall(id) {
        const out: string[] = [];
        const world = createGroundWorld(() => 0, [{ kind: 'box', x: 5, z: 0, hw: 0.25, hd: 3000, top: 3 }]);
        for (const [v, angle] of [[15, 90], [40, 90], [40, 10], [40, 30], [30, 45]]) {
            const car = spawnCar(world, 'a', id, -8, 0, angle * DEG, v, profile);
            let up = 0, roll = 0, pitch = 0, air = 0, hit = 0, spin = 0;
            for (let t = 0; t < 180; t++) {
                step(car, world, { gas: true });
                if (car.events.wallImpact > hit) hit = car.events.wallImpact;
                up = Math.max(up, car.state.y);
                roll = Math.max(roll, Math.abs(car.state.roll));
                pitch = Math.max(pitch, Math.abs(car.state.pitch));
                spin = Math.max(spin, Math.abs(car.state.yawRate));
                if (!car.state.grounded) air++;
            }
            out.push(`v${v} ${angle}°: hit ${f(hit)} up ${f(up, 2)} m roll${deg(roll)} pitch${deg(pitch)} air ${air} spin ${f(spin)} v→${f(speed(car))} heading${deg(car.state.yaw)}`);
        }
        return '\n      ' + out.join('\n      ');
    },
    // Across country on the real map with random keys: from points all over
    // the map, backing up when stuck
    bay(id) {
        const map = loadMap(arg('map') ?? 'bulli-bay');
        const world = map.simWorld;
        let resets = 0, over = 0, air = 0, hits = 0, scrape = 0, flips = 0, slow = 0, gain = 0, gainAt = '', push = 0, sum = 0, total = 0, long = 0;
        const runs = Number(arg('runs') ?? 20), seconds = 30;
        for (let run = 0; run < runs; run++) {
            const rng = mulberry32(100 + run);
            const car = spawnCar(world, 'a', id, 0, 0, 0, 0, profile);
            for (let tries = 0; tries < 1000; tries++) {
                const half = world.bound * 0.8;
                placeVehicle(car.state, world, (rng() * 2 - 1) * half, (rng() * 2 - 1) * half, rng() * 6.28);
                if (car.state.y > world.waterLevel + 1 && !overlapsColliders(car.state, car.params, world) && Math.abs(car.state.pitch) + Math.abs(car.state.roll) < 0.4) break;
            }
            let steer = 0, gas = true, hand = false, brake = false, lastOver = 0, stuck = 0, back = 0, flight = 0;
            for (let t = 0; t < seconds * SIM_HZ; t++) {
                if (t % 30 === 0) {
                    steer = [0, 0, 0, 1, -1][Math.floor(rng() * 5)];
                    const r = rng();
                    gas = r < 0.85; brake = r > 0.95; hand = r > 0.85 && r < 0.9;
                }
                const s = car.state;
                const vy = s.vy, e = energy(car), v = Math.hypot(s.vx, s.vy, s.vz), x = s.x, z = s.z;
                stuck = v < 1 ? stuck + 1 : 0;
                if (stuck > 40) { back = 90; stuck = 0; }
                step(car, world, back-- > 0 ? { brake: true, steer: run % 2 === 0 ? 1 : -1 } : { steer, gas, brake, hand });
                if (s.overTicks > 0) over++;
                if (s.overTicks > 0 && lastOver === 0) flips++;
                lastOver = s.overTicks;
                flight = s.grounded ? 0 : flight + 1;
                long = Math.max(long, flight);
                if (!s.grounded) air++;
                if (car.events.wallImpact > 1) hits++;
                if (car.events.scrape > 1) scrape++;
                if (v < 2) slow++;
                sum += v;
                total++;
                if (car.events.reset) { resets++; continue; }
                push = Math.max(push, s.vy - vy);
                // Energy per kg beyond what the engine can add in a tick
                const extra = energy(car) - e - car.params.accel * (v + 1) / SIM_HZ;
                if (extra > gain && !car.events.boostPadTriggered) { gain = extra; gainAt = `run ${run} tick ${t} at ${x.toFixed(0)},${z.toFixed(0)} v ${v.toFixed(0)} over ${s.overTicks}`; }
            }
        }
        return `ø ${f(sum / total)} m/s, resets ${resets}, overturned ${flips}x (${f(100 * over / total)} %), air ${f(100 * air / total)} % (longest ${f(long / SIM_HZ, 2)} s), wall ticks ${hits}, scraping ${f(100 * scrape / total)} %, slow ${f(100 * slow / total)} %, hardest push up ${f(push)} m/s, energy from nowhere ${f(gain)} J/kg ${gainAt}`;
    }
};

function car0(id: CarClassId): number {
    return spawnCar(flat, 'a', id, 0, 0, 0).params.topSpeed;
}

for (const id of classes) {
    console.log(`\n${id} (${profile})`);
    for (const [name, run] of Object.entries(manoeuvres)) {
        if (only && !only.includes(name)) continue;
        console.log(`  ${name.padEnd(9)} ${run(id)}`);
    }
}
