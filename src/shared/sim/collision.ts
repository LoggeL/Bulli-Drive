// Car against the static world (docs/phase-1a-design.md, section 7.3): the
// car is two circles at ±c along its heading from the middle of its body, colliders are circles,
// axis-aligned and turned boxes and capsules (phase 3, E8), the world
// border is four planes. Contacts are pushed
// out and answered with an impulse against an infinitely heavy wall, so a
// grazing hit slides along instead of bouncing back. The impulse acts on
// the rigid body at the height of the bumper, so a hit turns and rocks the
// car; it is horizontal, so no wall throws a car up.

import { insideRamp, rampSurfaceNear, type Collider, type SimWorld } from '../world/colliders.js';
import { DT, SIM_TUNING as T } from './constants.js';
import { NEAR_MAX, loadBody, pointV, pointVelocity, syncAxes, tiltBody, turnByImpulse, turned, undersideY } from './rig.js';
import type { SimCar, VehicleParams, VehicleState } from './types.js';
import { hullReach } from './vehicleClasses.js';

const WORLD_ITERATIONS = 2;
const PUSH_EPSILON = 0.001;
const QUERY_MARGIN = 0.5;
// A car this far below the top of a low collider still counts as above it:
// its springs are compressed while it stands or lands there
export const TOP_TOLERANCE = 0.3;
// Most a wall moves a driving car per iteration (m): more than it can come
// closer in a substep, so a car deep in a collider leaves it over some ticks
const PUSH_MAX = 0.6;
// A car dropping off the top of a low collider still overlaps it with its
// tail and leaves by itself: only nudged (m per substep), not shoved
const LEAVE_PUSH = 0.005;
const LEAVE_SPEED = 0.5;
// Slower than this along a wall (m/s) its friction fades out, with the square
// of the speed: else it holds a car that leans on it, and with throttle and
// full lock the nose never comes round
const WALL_SLIDE = 6;
// A car this much farther from a ramp than it can drive in the tick does not
// get onto it, even when walls and cars shove it (m)
const RAMP_REACH = 8;
// A ramp's edge walls (rampEdgeColliders) stop a car that comes at the
// ramp from outside, below its surface. They let through a car on the ramp
// (centre over its footprint), one moving away from the ramp (taking off at
// the front edge, rolling or falling off a side) and one at most this step
// below the ramp's surface next to it (flying in to land on the ramp).
const RAMP_WALL_STEP = 0.35;
// Outward speed (m/s) from which a car counts as moving away from the ramp
const RAMP_WALL_LEAVE_SPEED = 0.1;

function passesRampWall(s: VehicleState, collider: Collider, index: number, world: SimWorld): boolean {
    const ramp = world.ramps[index];
    if (insideRamp(ramp, s.x, s.z)) return true;
    // Outward normal of the wall: the front wall faces along the ramp's
    // heading f, the side walls face ±l
    const sin = Math.sin(ramp.yaw), cos = Math.cos(ramp.yaw);
    const across = (collider.x - ramp.x) * cos - (collider.z - ramp.z) * sin;
    let nx = sin, nz = cos;
    if (Math.abs(across) > ramp.width / 2) {
        const side = across > 0 ? 1 : -1;
        nx = side * cos;
        nz = -side * sin;
    }
    if (s.vx * nx + s.vz * nz > RAMP_WALL_LEAVE_SPEED) return true;
    return s.y >= rampSurfaceNear(world, index, s.x, s.z) - RAMP_WALL_STEP;
}

// True when the car, its underside at y, does not collide with this
// collider at its height
function passes(s: VehicleState, y: number, collider: Collider, world: SimWorld): boolean {
    const top = collider.base + collider.top;
    if (y >= top) return true;
    if (collider.ramp === undefined) return y >= top - TOP_TOLERANCE && collider.kind !== 'segment';
    return passesRampWall(s, collider, collider.ramp, world);
}

// Result of the last narrow-phase test (module scratch, no allocation)
let hitPen = 0;
let hitNx = 0;
let hitNz = 0;
// Whether it hit a flat side: no post, corner or end of a rail
let hitFlat = false;

// Circle against a box of half extents (hw, hd) around the origin, the
// circle's centre at (px, pz) in the box's frame (the turned box; the
// axis-aligned one below keeps its world-frame arithmetic)
function circleVsBox(px: number, pz: number, r: number, hw: number, hd: number): boolean {
    const qx = px < -hw ? -hw : px > hw ? hw : px;
    const qz = pz < -hd ? -hd : pz > hd ? hd : pz;
    const dx = px - qx, dz = pz - qz;
    const d2 = dx * dx + dz * dz;
    hitFlat = dx === 0 || dz === 0;
    if (d2 > 0) {
        if (d2 >= r * r) return false;
        const d = Math.sqrt(d2);
        hitNx = dx / d;
        hitNz = dz / d;
        hitPen = r - d;
        return true;
    }
    // Centre inside the box (spawn, growing Mega): leave along the axis of
    // least penetration, x before z on a tie
    let best = px + hw;
    hitNx = -1; hitNz = 0;
    if (hw - px < best) { best = hw - px; hitNx = 1; hitNz = 0; }
    if (pz + hd < best) { best = pz + hd; hitNx = 0; hitNz = -1; }
    if (hd - pz < best) { best = hd - pz; hitNx = 0; hitNz = 1; }
    hitPen = r + best;
    return true;
}

function circleVsCollider(px: number, pz: number, r: number, collider: Collider): boolean {
    if (collider.kind === 'circle') {
        hitFlat = false;
        const dx = px - collider.x, dz = pz - collider.z;
        const reach = r + collider.r;
        const d2 = dx * dx + dz * dz;
        if (d2 >= reach * reach) return false;
        const d = Math.sqrt(d2);
        if (d > 1e-9) {
            hitNx = dx / d;
            hitNz = dz / d;
        } else {
            hitNx = 1;
            hitNz = 0;
        }
        hitPen = reach - d;
        return true;
    }
    if (collider.kind === 'segment') {
        // Nearest point of the segment, then as circle against circle; a
        // centre exactly on the segment leaves along its left normal
        const ex = collider.bx - collider.ax, ez = collider.bz - collider.az;
        const len2 = ex * ex + ez * ez;
        let t = len2 > 0 ? ((px - collider.ax) * ex + (pz - collider.az) * ez) / len2 : 0;
        hitFlat = t > 0 && t < 1;
        if (t < 0) t = 0; else if (t > 1) t = 1;
        const dx = px - (collider.ax + t * ex), dz = pz - (collider.az + t * ez);
        const reach = r + collider.r;
        const d2 = dx * dx + dz * dz;
        if (d2 >= reach * reach) return false;
        const d = Math.sqrt(d2);
        if (d > 1e-9) {
            hitNx = dx / d;
            hitNz = dz / d;
        } else if (len2 > 0) {
            const len = Math.sqrt(len2);
            hitNx = ez / len;
            hitNz = -ex / len;
        } else {
            hitNx = 1;
            hitNz = 0;
        }
        hitPen = reach - d;
        return true;
    }
    if (collider.kind === 'obox') {
        // Into the box frame: local x along (uz, -ux), local z along (ux, uz)
        const ux = collider.ux, uz = collider.uz;
        const dx = px - collider.x, dz = pz - collider.z;
        if (!circleVsBox(dx * uz - dz * ux, dx * ux + dz * uz, r, collider.hw, collider.hd)) return false;
        const nx = hitNx, nz = hitNz;
        hitNx = nx * uz + nz * ux;
        hitNz = -nx * ux + nz * uz;
        return true;
    }
    const minX = collider.x - collider.hw, maxX = collider.x + collider.hw;
    const minZ = collider.z - collider.hd, maxZ = collider.z + collider.hd;
    const qx = px < minX ? minX : px > maxX ? maxX : px;
    const qz = pz < minZ ? minZ : pz > maxZ ? maxZ : pz;
    const dx = px - qx, dz = pz - qz;
    const d2 = dx * dx + dz * dz;
    hitFlat = dx === 0 || dz === 0;
    if (d2 > 0) {
        if (d2 >= r * r) return false;
        const d = Math.sqrt(d2);
        hitNx = dx / d;
        hitNz = dz / d;
        hitPen = r - d;
        return true;
    }
    // Centre inside the box (spawn, growing Mega): leave along the axis of
    // least penetration, x before z on a tie
    let best = px - minX;
    hitNx = -1; hitNz = 0;
    if (maxX - px < best) { best = maxX - px; hitNx = 1; hitNz = 0; }
    if (pz - minZ < best) { best = pz - minZ; hitNx = 0; hitNz = -1; }
    if (maxZ - pz < best) { best = maxZ - pz; hitNx = 0; hitNz = 1; }
    hitPen = r + best;
    return true;
}

// Tests one of the car's circles (side +1 front, -1 rear). Against a flat
// side it bulges where the corners of the body are: by cornerReach at 45°,
// by nothing straight ahead, straight to the side and towards the other
// circle. Posts, corners and the joints of a rail only meet the circle, or
// a car scraping along would catch on them. Returns the penetration (<= 0:
// no contact).
function hullVsCollider(s: VehicleState, p: VehicleParams, fx: number, fz: number, side: number, collider: Collider): number {
    const at = p.bodyShift + side * p.colliderOffset;
    if (!circleVsCollider(s.x + at * fx, s.z + at * fz, p.colliderRadius + p.cornerReach, collider)) return 0;
    const out = -side * (hitNx * fx + hitNz * fz), out2 = out * out;
    return hitPen - p.cornerReach * (hitFlat && out > 0 ? 1 - 4 * out2 * (1 - out2) : 1);
}

// Deeper of the car's two circles against one collider. Returns the
// penetration (<= 0: no contact); the normal lands in hitNx/hitNz and the
// circle's side (+1 front, -1 rear) in hitSide.
let hitSide = 0;
function carVsCollider(s: VehicleState, p: VehicleParams, fx: number, fz: number, collider: Collider): number {
    const front = hullVsCollider(s, p, fx, fz, 1, collider), nx = hitNx, nz = hitNz;
    const rear = hullVsCollider(s, p, fx, fz, -1, collider);
    if (rear > front) {
        hitSide = -1;
        return rear;
    }
    hitNx = nx; hitNz = nz; hitSide = 1;
    return front;
}

function queryCar(s: VehicleState, p: VehicleParams, world: SimWorld): number {
    const extent = hullReach(p) + QUERY_MARGIN;
    return world.grid.query(s.x - extent, s.z - extent, s.x + extent, s.z + extent, world.queryBuffer);
}

function rampWithin(world: SimWorld, s: VehicleState, reach: number): boolean {
    for (let i = 0; i < world.ramps.length; i++) {
        const r = world.ramps[i];
        const most = reach + (r.length + r.width) / 2;
        // (written so that a broken position counts as near)
        if (!(Math.abs(s.x - r.x) > most || Math.abs(s.z - r.z) > most)) return true;
    }
    return false;
}

/**
 * The colliders the car can reach in this tick, once per tick, and the low
 * ones it is above: its wheels and its body stand on their tops (ground.ts).
 */
export function gatherNear(car: SimCar, world: SimWorld): void {
    const s = car.state, p = car.params, rig = car.rig;
    rig.rampNear = rampWithin(world, s, (Math.abs(s.vx) + Math.abs(s.vz)) * DT + (p.bodyLength + p.bodyHeight) * s.scale + RAMP_REACH);
    rig.nearCount = -1;
    rig.topCount = 0;
    if (world.colliders.length === 0) {
        rig.nearCount = 0;
        rig.nearX = s.x; rig.nearZ = s.z; rig.nearReach = Infinity;
        return;
    }
    const speed = Math.abs(s.vx) + Math.abs(s.vz);
    const reach = speed * DT + 1;
    const extent = hullReach(p) + QUERY_MARGIN + reach;
    const count = world.grid.query(s.x - extent, s.z - extent, s.x + extent, s.z + extent, rig.near);
    // Too crowded for the list: every step asks the grid itself
    if (count < NEAR_MAX) {
        rig.nearCount = count;
        rig.nearX = s.x; rig.nearZ = s.z; rig.nearReach = reach;
    }
    if (car.mods.ghost || s.ghostExit > 0) return;
    const y = undersideY(s, p.cgHeight);
    for (let k = 0; k < count && rig.topCount < rig.tops.length; k++) {
        const collider = world.colliders[rig.near[k]];
        // Rails and fences (segments) are too thin to stand on
        if (collider.ramp !== undefined || collider.top === Infinity || collider.kind === 'segment') continue;
        if (y >= collider.base + collider.top - TOP_TOLERANCE) rig.tops[rig.topCount++] = rig.near[k];
    }
}

// The colliders to test: the car's list of this tick, else a grid query
let found: Int32Array;
function candidates(s: VehicleState, p: VehicleParams, world: SimWorld, car: SimCar | null): number {
    if (car) {
        const rig = car.rig;
        if (rig.nearCount >= 0 && Math.abs(s.x - rig.nearX) <= rig.nearReach && Math.abs(s.z - rig.nearZ) <= rig.nearReach) {
            found = rig.near;
            return rig.nearCount;
        }
    }
    found = world.queryBuffer;
    return queryCar(s, p, world);
}

// Impulse of a wall contact at lever (rcx, rcz) from the car's centre with
// normal n pointing out of the wall
function applyWallImpulse(car: SimCar, rcx: number, rcz: number, nx: number, nz: number): void {
    const s = car.state, p = car.params, rig = car.rig;
    syncAxes(rig, s);
    loadBody(rig, p, s);
    const ry = T.BUMPER_HEIGHT - p.cgHeight;
    pointVelocity(rig, s, rcx, ry, rcz);
    const vpx = pointV[0], vpz = pointV[2];
    const vn = vpx * nx + vpz * nz;
    if (vn >= 0) return;
    const K = rig.invMass + turnByImpulse(rig, nx, 0, nz, rcx, ry, rcz);
    const bounce = Math.min(p.restitutionWall * -vn, T.WALL_BOUNCE_MAX);
    const jn = (-vn + bounce) / K;
    let jx = jn * nx, jz = jn * nz;
    let tx = vpx - vn * nx, tz = vpz - vn * nz;
    const vt = Math.sqrt(tx * tx + tz * tz);
    if (vt > 1e-9) {
        tx /= vt; tz /= vt;
        const Kt = rig.invMass + turnByImpulse(rig, tx, 0, tz, rcx, ry, rcz);
        const slide = vt < WALL_SLIDE ? vt / WALL_SLIDE : 1;
        const jt = -Math.min(vt / Kt, T.WALL_FRICTION * slide * slide * jn);
        jx += jt * tx; jz += jt * tz;
    }
    s.vx += jx * rig.invMass;
    s.vz += jz * rig.invMass;
    turnByImpulse(rig, jx, 0, jz, rcx, ry, rcz);
    const dw = turned[1] > T.WALL_DOMEGA_MAX ? T.WALL_DOMEGA_MAX : turned[1] < -T.WALL_DOMEGA_MAX ? -T.WALL_DOMEGA_MAX : turned[1];
    const yawRate = s.yawRate + dw;
    s.yawRate = yawRate > T.CONTACT_SPIN_MAX ? T.CONTACT_SPIN_MAX : yawRate < -T.CONTACT_SPIN_MAX ? -T.CONTACT_SPIN_MAX : yawRate;
    tiltBody(rig, s, turned[0], turned[2], T.CONTACT_TILT_MAX);
    if (-vn > car.events.wallImpact) {
        car.events.wallImpact = -vn;
        car.events.wallX = s.x + rcx;
        car.events.wallZ = s.z + rcz;
    }
}

// Pushes the car out of every overlapped static collider it cannot pass
// over, in index order. With a car, contacts also get the impulse answer;
// without one (reset), only the position is corrected.
function resolveColliders(s: VehicleState, p: VehicleParams, world: SimWorld, car: SimCar | null): void {
    const count = candidates(s, p, world, car);
    if (count === 0) return;
    const near = found;
    const fx = Math.sin(s.yaw), fz = Math.cos(s.yaw);
    const y = undersideY(s, p.cgHeight);
    for (let k = 0; k < count; k++) {
        const collider = world.colliders[near[k]];
        const pen = carVsCollider(s, p, fx, fz, collider);
        if (pen <= 0) continue;
        const nx = hitNx, nz = hitNz;
        if (passes(s, y, collider, world)) continue;
        let push = car && pen > PUSH_MAX ? PUSH_MAX : pen + PUSH_EPSILON;
        if (car && car.rig.airborne && collider.top !== Infinity && push > LEAVE_PUSH && s.vx * nx + s.vz * nz > LEAVE_SPEED) push = LEAVE_PUSH;
        s.x += nx * push;
        s.z += nz * push;
        if (car) {
            car.rig.shoved = true;
            car.state.wallTicks = 0;
            const lever = p.bodyShift + hitSide * p.colliderOffset;
            applyWallImpulse(car, lever * fx - nx * p.colliderRadius, lever * fz - nz * p.colliderRadius, nx, nz);
        }
    }
}

// The world border: four planes (world.border, ±bound by default) the
// circles stay inside of
function resolveBorder(car: SimCar, world: SimWorld): void {
    const s = car.state, p = car.params;
    const r = p.colliderRadius, border = world.border;
    const extent = hullReach(p);
    if (s.x + extent <= border.maxX && s.x - extent >= border.minX && s.z + extent <= border.maxZ && s.z - extent >= border.minZ) return;
    const fx = Math.sin(s.yaw), fz = Math.cos(s.yaw);
    for (let side = 1; side >= -1; side -= 2) {
        for (let plane = 0; plane < 4; plane++) {
            const lever = p.bodyShift + side * p.colliderOffset;
            const cx = s.x + lever * fx, cz = s.z + lever * fz;
            let pen = 0, nx = 0, nz = 0;
            if (plane === 0) { pen = cx + r - border.maxX; nx = -1; }
            else if (plane === 1) { pen = border.minX - (cx - r); nx = 1; }
            else if (plane === 2) { pen = cz + r - border.maxZ; nz = -1; }
            else { pen = border.minZ - (cz - r); nz = 1; }
            if (pen <= 0) continue;
            s.x += nx * pen;
            s.z += nz * pen;
            s.wallTicks = 0;
            car.rig.shoved = true;
            applyWallImpulse(car, lever * fx - nx * r, lever * fz - nz * r, nx, nz);
        }
    }
}

// True when the car overlaps a static collider it cannot pass over
export function overlapsColliders(s: VehicleState, p: VehicleParams, world: SimWorld): boolean {
    const fx = Math.sin(s.yaw), fz = Math.cos(s.yaw);
    const y = undersideY(s, p.cgHeight);
    const count = queryCar(s, p, world);
    for (let k = 0; k < count; k++) {
        const collider = world.colliders[world.queryBuffer[k]];
        if (passes(s, y, collider, world)) continue;
        if (carVsCollider(s, p, fx, fz, collider) > 0) return true;
    }
    return false;
}

// Position-only push-out, e.g. after a reset (no impulse, no events)
export function pushOutOfColliders(s: VehicleState, p: VehicleParams, world: SimWorld, iterations: number): void {
    for (let i = 0; i < iterations; i++) {
        if (!overlapsColliders(s, p, world)) return;
        resolveColliders(s, p, world, null);
    }
}

// One substep of world collision for a dynamic car, two iterations. A
// Party ghost only keeps the world border; so does a car whose ghost ended
// inside a collider until it is free again (ghostExit).
export function resolveWorld(car: SimCar, world: SimWorld): void {
    const s = car.state, p = car.params;
    let useColliders = !car.mods.ghost;
    if (useColliders && s.ghostExit > 0) {
        if (overlapsColliders(s, p, world)) useColliders = false;
        else s.ghostExit = 0;
    }
    for (let i = 0; i < WORLD_ITERATIONS; i++) {
        if (useColliders) resolveColliders(s, p, world, car);
        resolveBorder(car, world);
    }
}
