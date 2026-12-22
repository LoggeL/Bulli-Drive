// Where a car's wheels are (docs/sim-v3-design.md, 2.3): from a pose and the
// ground alone, so the client places the wheels of remote cars, which it does
// not simulate, with the same geometry as the sim (suspension.ts). Pure and
// allocation-free.

import type { SimWorld } from '../world/colliders.js';
import { ground, groundAt } from './ground.js';
import { FACING_MIN } from './suspension.js';
import { WHEEL_COUNT, type VehicleParams, type VehicleState, type WheelContact } from './types.js';

export type WheelPose = Pick<VehicleState, 'x' | 'y' | 'z' | 'yaw' | 'pitch' | 'roll'>;

/**
 * Fills out (FL, FR, RL, RR) with the wheels of a car at this pose: the
 * travel that puts each tyre onto the ground, limited to the suspension.
 */
export function probeWheels(pose: WheelPose, p: VehicleParams, scale: number, world: SimWorld, out: WheelContact[]): void {
    const sy = Math.sin(pose.yaw), cy = Math.cos(pose.yaw);
    const sp = Math.sin(pose.pitch), cp = Math.cos(pose.pitch);
    const sr = Math.sin(pose.roll), cr = Math.cos(pose.roll);
    // Columns of R = Ry(yaw) · Rx(pitch) · Rz(roll): left, up, forward
    const lx = cy * cr + sy * sp * sr, ly = cp * sr, lz = -sy * cr + cy * sp * sr;
    const ux = -cy * sr + sy * sp * cr, uy = cp * cr, uz = sy * sr + cy * sp * cr;
    const fx = sy * cp, fy = -sp, fz = cy * cp;
    // The pose is the point under the centre of gravity, cgFront · L behind the front axle
    const front = p.wheelbase * p.cgFront * scale, rear = -p.wheelbase * (1 - p.cgFront) * scale;
    const half = p.trackWidth / 2 * scale;
    const max = p.suspTravel * scale;
    for (let i = 0; i < WHEEL_COUNT; i++) {
        const along = i < 2 ? front : rear;
        const side = i % 2 === 0 ? half : -half;
        const x = pose.x + fx * along + lx * side;
        const y = pose.y + fy * along + ly * side;
        const z = pose.z + fz * along + lz * side;
        const wheel = out[i];
        // Travel along the body's up axis to the tangent plane of the
        // ground; upside down the wheels just hang
        groundAt(world, null, x, z);
        const facing = uy - ground[1] * ux - ground[2] * uz;
        const wanted = facing > FACING_MIN ? (ground[0] - y) / facing : -Infinity;
        const travel = wanted > max ? max : wanted < -max ? -max : wanted;
        wheel.contact = wanted >= -max;
        wheel.travel = travel;
        wheel.x = x + ux * travel;
        wheel.y = y + uy * travel;
        wheel.z = z + uz * travel;
        wheel.surface = wheel.contact ? world.surfaceAt(wheel.x, wheel.z) : -1;
    }
}
