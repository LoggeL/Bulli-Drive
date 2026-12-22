// Stand-in chassis for looking at the car's rendering without the real one
// (scripts/carview.ts --fake). Loaded into the page by the script, never
// part of the game: after every tick it writes plausible values into the
// contract's fields (docs/sim-v3-design.md, 2) of the local car.
// window.__fake.force overrides single values for a shot.
(() => {
    const debug = window.__bulliDebug;
    const fake = window.__fake = { force: {}, pitch: 0, roll: 0, pitchRate: 0, rollRate: 0, u: 0, ax: 0, rpm: 900, gear: 1, shift: 0 };
    const DT = 1 / 60;
    const RATIOS = [3.8, 2.06, 1.32, 0.96];
    debug.hooks.afterTick.push(vehicle => {
        const car = vehicle.car, s = car.state, p = car.params, f = fake.force;
        const ground = vehicle.world.groundHeight;
        const fx = Math.sin(s.yaw), fz = Math.cos(s.yaw);
        const u = s.vx * fx + s.vz * fz, lat = s.vx * fz - s.vz * fx;
        fake.ax += ((u - fake.u) / DT - fake.ax) * 0.15;
        fake.u = u;
        const front = p.wheelbase * p.cgFront, rear = front - p.wheelbase, half = p.trackWidth / 2;
        const at = (along, side) => ground(s.x + fx * along + fz * side, s.z + fz * along - fx * side);
        const air = s.y - ground(s.x, s.z) > 0.05;
        if (!air) {
            const slope = Math.atan2((at(rear, half) + at(rear, -half)) - (at(front, half) + at(front, -half)), 2 * p.wheelbase);
            const bank = Math.atan2((at(front, half) + at(rear, half)) - (at(front, -half) + at(rear, -half)), 4 * half);
            const pitch = slope - Math.max(-9, Math.min(9, fake.ax)) * 0.0065, roll = bank + Math.max(-10, Math.min(10, u * s.yawRate)) * 0.011;
            fake.pitchRate += ((pitch - fake.pitch) * 160 - fake.pitchRate * 9) * DT;
            fake.rollRate += ((roll - fake.roll) * 160 - fake.rollRate * 9) * DT;
        }
        fake.pitch += fake.pitchRate * DT;
        fake.roll += fake.rollRate * DT;
        s.pitch = f.pitch ?? fake.pitch;
        s.roll = f.roll ?? fake.roll;
        // Rolled over by force: resting on its side or roof
        if (Math.abs(f.roll ?? 0) > 1) s.y = ground(s.x, s.z) + 0.9 * Math.abs(Math.sin(f.roll)) + 1.9 * Math.max(0, -Math.cos(f.roll));
        // Drivetrain
        const throttle = car.input.throttle / 255, brake = car.input.brake / 255;
        const wheel = u / p.wheelRadius;
        if (u < -0.5 && car.input.brake > 20) fake.gear = 0;
        else if (fake.gear === 0 && u > -0.3) fake.gear = 1;
        if (fake.shift > 0) fake.shift--;
        const ratio = fake.gear === 0 ? 3.9 : RATIOS[fake.gear - 1];
        const target = Math.max(850, Math.abs(wheel) * 9.55 * ratio * 1.05 + throttle * 500 * (Math.abs(u) < 6 ? 3 : 0.3));
        fake.rpm += (Math.min(4700, target) - fake.rpm) * 0.2;
        if (fake.shift === 0 && fake.gear > 0) {
            if (target > 4300 && fake.gear < 4) { fake.gear++; fake.shift = 14; car.events.gearShift = fake.gear; }
            else if (target < 1500 && fake.gear > 1) { fake.gear--; fake.shift = 14; car.events.gearShift = fake.gear; }
        }
        s.rpm = f.rpm ?? fake.rpm;
        s.gear = f.gear ?? fake.gear;
        s.shiftTicks = fake.shift;
        // Tyres: the slip angle, a spinning start, locked brakes
        const slide = Math.min(1, Math.max(0, Math.abs(Math.atan2(lat, Math.max(3, Math.abs(u)))) * 3.2 - 0.25));
        const spin = throttle > 0.9 && u > -1 && u < 7 ? 1 - u / 7 : 0;
        const lock = brake > 0.9 && u > 4 ? 0.8 : 0;
        const hand = (car.input.buttons & 1) !== 0 && Math.abs(u) > 3 ? 1 : 0;
        const w = [wheel * (1 - lock), wheel * (1 - lock), wheel * (1 - lock) * (1 - hand) + spin * 45, wheel * (1 - lock) * (1 - hand) + spin * 45];
        s.wFL = w[0]; s.wFR = w[1]; s.wRL = w[2]; s.wRR = w[3];
        const sy = Math.sin(s.yaw), cy = Math.cos(s.yaw), sp = Math.sin(s.pitch), cp = Math.cos(s.pitch), sr = Math.sin(s.roll), cr = Math.cos(s.roll);
        const l = [cy * cr + sy * sp * sr, cp * sr, -sy * cr + cy * sp * sr], up = [-cy * sr + sy * sp * cr, cp * cr, sy * sr + cy * sp * cr], n = [sy * cp, -sp, cy * cp];
        let skid = 0;
        car.wheels.forEach((c, i) => {
            const a = i < 2 ? front : rear, b = i % 2 === 0 ? half : -half;
            const x = s.x + n[0] * a + l[0] * b, y = s.y + n[1] * a + l[1] * b, z = s.z + n[2] * a + l[2] * b;
            const gap = (ground(x, z) - y) / up[1];
            c.travel = Math.max(-p.suspTravel, Math.min(p.suspTravel, gap));
            c.contact = gap >= -p.suspTravel;
            c.x = x + up[0] * c.travel; c.y = y + up[1] * c.travel; c.z = z + up[2] * c.travel;
            c.load = c.contact ? p.mass * 9.81 / 4 * (1 + c.travel * 4) : 0;
            const slip = i < 2 ? Math.max(slide * 0.7, lock) : Math.max(slide, spin, lock, hand);
            c.slip = c.contact ? f.slip?.[i] ?? slip : 0;
            c.surface = c.contact ? f.surface ?? vehicle.world.surfaceAt(c.x, c.z) : -1;
            skid = Math.max(skid, c.slip);
        });
        s.skid = f.skid ?? Math.round(skid * 255);
        if (f.scrape) car.events.scrape = f.scrape;
    });
})();
