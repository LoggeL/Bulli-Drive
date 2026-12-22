// The lamps of one car over time: what is switched on, and how bright the
// bulbs are (0..1 each). Drawn by the lamp cells of the car's atlas
// (assets/carMaterials.ts) and as a glow round the lamps (effects/lampGlow.ts).

// A bulb is at full light at once and dies away a little slower (1/s)
const WARM_UP = 40;
const COOL_DOWN = 14;
// No flicker from taps on the pedal, nor from the estimated braking of a
// car without a sim (s)
const BRAKE_HOLD_S = 0.2;

// The indicator: set by steering this far (rad) for a moment, below a speed
// (m/s) at which one turns off somewhere; it stays on until the wheels are
// straight again, for one full blink at least
const TURN_STEER = 0.19;
const STRAIGHT_STEER = 0.06;
const TURN_AFTER_S = 0.22;
const TURN_MAX_SPEED = 13;
const BLINK_PERIOD_S = 0.7;

function bulb(level: number, on: boolean, dt: number): number {
    return level + ((on ? 1 : 0) - level) * Math.min(1, dt * (on ? WARM_UP : COOL_DOWN));
}

export class CarLamps {
    brake = 0;
    reverse = 0;
    left = 0;
    right = 0;
    private hold = 0;
    // +1 = left, -1 = right, 0 = off
    private side = 0;
    private steered = 0;
    private clock = 0;

    /** One frame of dt (s). speed: forwards (m/s), steer: road wheel angle (rad, + = left). */
    update(dt: number, speed: number, steer: number, braking: boolean, reversing: boolean): void {
        this.hold = braking ? BRAKE_HOLD_S : Math.max(0, this.hold - dt);
        this.brake = bulb(this.brake, this.hold > 0, dt);
        this.reverse = bulb(this.reverse, reversing, dt);

        const slow = Math.abs(speed) < TURN_MAX_SPEED && !reversing;
        const turning = slow && Math.abs(steer) > TURN_STEER ? Math.sign(steer) : 0;
        this.steered = turning !== 0 && turning !== this.side ? this.steered + dt : 0;
        if (this.steered >= TURN_AFTER_S) {
            this.side = turning;
            this.steered = this.clock = 0;
        } else if (this.side !== 0) {
            this.clock += dt;
            if (!slow || (this.clock >= BLINK_PERIOD_S && Math.abs(steer) < STRAIGHT_STEER)) this.side = 0;
        }
        const lit = this.side !== 0 && this.clock % BLINK_PERIOD_S < BLINK_PERIOD_S / 2;
        this.left = bulb(this.left, lit && this.side > 0, dt);
        this.right = bulb(this.right, lit && this.side < 0, dt);
    }
}
