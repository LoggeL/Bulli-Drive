// The four tyres of a car (docs/sim-v3-design.md, 5): longitudinal and
// lateral slip share one friction circle on a curve with a peak and a
// gentle fall-off (the shape of Pacejka's magic formula), the grip shrinks
// per load with rising load, and every wheel's rotation is integrated on its
// own, implicitly, so wheels spin up, lock and roll without jitter at any
// speed and step size.

import { SIM_TUNING as T, SUB_DT } from './constants.js';
import type { Rig } from './rig.js';
import type { VehicleParams, VehicleState } from './types.js';

// A tyre may take away at most this share of the speed its wheel's part of
// the car has across it per substep: near a standstill it then holds the
// car like a brake shoe instead of oscillating around zero
const HOLD_SHARE = 0.9;
// Below this speed (m/s) a wheel may lock under the brakes
const ABS_FROM = 2;
// Driven wheels may always spin this much faster than the road (m/s)
const TRACTION_FREE = 0.6;
// Slip (share of the peak) from which a tyre counts as sliding, and where it slides fully
const SLIDE_FROM = 0.9;
const SLIDE_FULL = 3;
// Slip speeds (m/s) below this are no slide, whatever the ratio says
const SLIDE_SPEED = 1.5;

/**
 * Grip used at a slip of rho (1 = peak): rises like 2ρ/(1 + ρ²), falls off
 * towards slide beyond the peak. Both sides meet at 1 with slope 0.
 */
export function tireCurve(rho: number, slide: number): number {
    const x = 2 * rho / (1 + rho * rho);
    return rho <= 1 ? x : slide + (1 - slide) * x;
}

/** Friction left at a load against the rest load: heavier loaded tyres grip less per load. */
export function loadGrip(load: number, rest: number): number {
    const g = 1 - T.LOAD_SENSITIVITY * (load / rest - 1);
    return g < 0.6 ? 0.6 : g > 1.1 ? 1.1 : g;
}

/**
 * Turns the wheels and pushes the body with the tyres' forces for one
 * substep. All four are taken from the same velocity (body axes), so the
 * order of the wheels does not matter. Returns the lateral acceleration.
 */
export function pushTires(rig: Rig, p: VehicleParams): number {
    const dt = SUB_DT, radius = p.wheelRadius;
    const vl = rig.vl, vu = rig.vu, vf = rig.vf, wl = rig.wl, wu = rig.wu, wf = rig.wf;
    const { spin, load, slip } = rig;
    let fl = 0, fu = 0, ff = 0, ml = 0, mu = 0, mf = 0;
    const invG = 1 / T.GRAVITY;
    const kappaPeak = T.SLIP_RATIO_PEAK;
    // The torque a limited slip differential passes from the faster to the
    // slower wheel, as a force at the rims
    const lockR = (spin[3] - spin[2]) * T.DIFF_LOCK * T.WHEEL_INERTIA / (dt * radius);
    const lockF = rig.driveFront !== 0 ? (spin[1] - spin[0]) * T.DIFF_LOCK * T.WHEEL_INERTIA / (dt * radius) : 0;
    let total = load[0] + load[1] + load[2] + load[3];
    if (!(total > 0)) total = rig.mass * T.GRAVITY;
    for (let i = 0; i < 4; i++) {
        const axle = i >> 1;
        const isFront = axle === 0;
        const n = load[i];
        const inertia = isFront ? rig.inertiaFront : rig.inertiaRear;
        const drive = (isFront ? rig.driveFront + ((i & 1) === 0 ? lockF : -lockF) : rig.driveRear + ((i & 1) === 0 ? lockR : -lockR));
        // Brakes share the work by the load on the wheel; the drag of the
        // closed throttle and the rolling resistance act like brakes
        let brake = rig.brake * n / total + (isFront ? rig.dragFront : rig.dragRear) + rig.rolling[i] * n * invG;
        const locked = rig.hold || (rig.handbrake && !isFront);
        if (locked) brake += T.HANDBRAKE * p.brakeDecel * rig.mass / 2;
        const a = dt * radius / inertia;
        if (!(n > 0)) {
            // Hanging free
            let w = spin[i] + a * drive;
            const db = a * (brake + (rig.brake > 0 ? rig.brake / 4 : 0));
            w = w > db ? w - db : w < -db ? w + db : 0;
            const limit = 1.3 * p.topSpeed / radius;
            spin[i] = w > limit ? limit : w < -limit ? -limit : w;
            slip[i] = 0;
            continue;
        }
        // Lever to the contact point and the wheel's axes in the ground plane
        const rl = (i & 1) === 0 ? rig.half : -rig.half;
        const rf = isFront ? rig.front : rig.rear;
        const t = rig.travel[i] < rig.travelMax ? rig.travel[i] : rig.travelMax;
        const ru = t - p.cgHeight;
        const nl = rig.nl[i], nu = rig.nu[i], nf = rig.nf[i];
        const sin = isFront ? rig.steerSin[i] : 0, cos = isFront ? rig.steerCos[i] : 1;
        const along = sin * nl + cos * nf;
        let al = sin - along * nl, au = -along * nu, af = cos - along * nf;
        const inv = 1 / Math.sqrt(al * al + au * au + af * af);
        al *= inv; au *= inv; af *= inv;
        // n × a = left in the plane
        const bl = nu * af - nf * au, bu = nf * al - nl * af, bf = nl * au - nu * al;
        const cl = vl + wu * rf - wf * ru, cu = vu + wf * rl - wl * rf, cf = vf + wl * ru - wu * rl;
        const v1 = cl * al + cu * au + cf * af;
        const v2 = cl * bl + cu * bu + cf * bf;
        const speed = v1 < 0 ? -v1 : v1;
        const v = speed > T.V_LOW ? speed : T.V_LOW;
        const alphaPeak = isFront ? p.slipPeakFront : p.slipPeakRear;
        const slide = isFront ? p.slideFront : p.slideRear;
        const most = rig.grip[i] * loadGrip(n, rig.rest[axle]) * n;
        const kx = 1 / (v * kappaPeak), ky = 1 / (v * alphaPeak);
        // Grip per slip above which a substep would overshoot a standstill
        const cap = HOLD_SHARE * rig.rest[axle] * invG / dt * v * (alphaPeak < kappaPeak ? alphaPeak : kappaPeak) / most;
        const sy = v2 * ky, sy2 = sy * sy;
        // Wheel speed: backward Euler with the tyre's force per slip speed of
        // the last guess (twice: the second one sits on the curve)
        const free = spin[i] + a * drive;
        const db = a * brake;
        let w = spin[i], g = 0;
        // Slip limits of the driving aids: under the brakes, under power
        let low = -Infinity, high = Infinity;
        if (rig.brake > 0 && !locked) {
            const keep = T.ABS_SLIP * kappaPeak * speed;
            if (v1 > ABS_FROM) low = (v1 - keep) / radius;
            else if (v1 < -ABS_FROM) high = (v1 + keep) / radius;
        }
        const push = isFront ? rig.driveFront : rig.driveRear;
        if (push !== 0) {
            const extra = rig.tractionSlip * kappaPeak * speed + TRACTION_FREE;
            if (push > 0) high = (v1 + extra) / radius;
            else low = (v1 - extra) / radius;
        }
        for (let pass = 0; pass < 2; pass++) {
            const sx = (w * radius - v1) * kx;
            const rho2 = sx * sx + sy2;
            g = 2 / (1 + rho2);
            if (rho2 > 1) g = slide / Math.sqrt(rho2) + (1 - slide) * g;
            if (g > cap) g = cap;
            const stiff = a * most * g * kx;
            const den = 1 / (1 + stiff * radius);
            w = (free + stiff * v1) * den;
            const stop = db * den;
            w = w > stop ? w - stop : w < -stop ? w + stop : 0;
            if (w < low) w = low;
            else if (w > high) w = high;
        }
        spin[i] = w;
        const sx = (w * radius - v1) * kx;
        const rho2 = sx * sx + sy2;
        g = 2 / (1 + rho2);
        if (rho2 > 1) g = slide / Math.sqrt(rho2) + (1 - slide) * g;
        if (g > cap) g = cap;
        const force = most * g;
        const fx = force * sx, fy = -force * sy;
        const jl = al * fx + bl * fy, ju = au * fx + bu * fy, jf = af * fx + bf * fy;
        fl += jl; fu += ju; ff += jf;
        ml += ru * jf - rf * ju;
        mu += rf * jl - rl * jf;
        mf += rl * ju - ru * jl;
        // How much it slides, for smoke, marks and squeal
        const rho = Math.sqrt(rho2);
        const dx = w * radius - v1;
        const sliding = Math.sqrt(dx * dx + v2 * v2) / SLIDE_SPEED;
        let show = (rho - SLIDE_FROM) / (SLIDE_FULL - SLIDE_FROM);
        show = show < 0 ? 0 : show > 1 ? 1 : show;
        slip[i] = sliding < 1 ? show * sliding : show;
    }
    const m = rig.invMass * dt;
    rig.vl += fl * m; rig.vu += fu * m; rig.vf += ff * m;
    rig.wl += ml * rig.invL * dt; rig.wu += mu * rig.invU * dt; rig.wf += mf * rig.invF * dt;
    return fl * rig.invMass;
}

/** Hardest sliding wheel as the state's skid, 0..255. */
export function skidOf(rig: Rig): number {
    let most = 0;
    for (let i = 0; i < 4; i++) if (rig.slip[i] > most) most = rig.slip[i];
    return Math.round(most * 255);
}

export function wheelsToRig(rig: Rig, s: VehicleState): void {
    rig.spin[0] = s.wFL; rig.spin[1] = s.wFR; rig.spin[2] = s.wRL; rig.spin[3] = s.wRR;
}

export function wheelsToState(rig: Rig, s: VehicleState): void {
    s.wFL = rig.spin[0]; s.wFR = rig.spin[1]; s.wRL = rig.spin[2]; s.wRR = rig.spin[3];
}
