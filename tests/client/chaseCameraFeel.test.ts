// @vitest-environment happy-dom
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { shopFronts, type ShopFront } from '../../src/client/camera/awnings.js';
import { ChaseCamera, FAR_CAMERA, RACE_CAMERA, chaseHeading, type ChaseTarget } from '../../src/client/camera/ChaseCamera.js';
import { createGroundWorld } from '../../src/shared/sim/scenarios.js';

// What the camera makes of the car's motion (camera/ChaseCamera.ts): which
// way it looks while the car slides, flies or lies on its roof, its weight,
// the ground and the houses, looking around, and the three views. World:
// yaw 0 faces +z, left = +x.

const DT = 1 / 60;

function rig(target: Partial<ChaseTarget> = {}) {
    const chase = new ChaseCamera(RACE_CAMERA);
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 1000);
    const car: ChaseTarget = { position: new THREE.Vector3(), yaw: 0, speedRatio: 0, boost: false, ...target };
    chase.update(DT, camera, car, true);
    return {
        chase, camera, car,
        // each: what changes before a frame
        run(seconds: number, each?: (t: number) => void): void {
            for (let i = 1; i <= Math.round(seconds / DT); i++) {
                each?.(i * DT);
                chase.update(DT, camera, car, false);
            }
        },
        // Metres behind the car (its heading +z)
        behind: () => car.position.z - camera.position.z,
        // The camera's own axes in the world
        axis: (x: number, y: number, z: number) => new THREE.Vector3(x, y, z).applyQuaternion(camera.quaternion)
    };
}

describe('the heading the camera swings in behind', () => {
    it('is the car\'s while it grips, and half way to the travel in a slide', () => {
        // Along the heading, 0.3 rad to the left of +z
        expect(chaseHeading(0, 0.3, 20 * Math.sin(0.3), 20 * Math.cos(0.3), 0, 1)).toBeCloseTo(0.3, 9);
        // Facing +z, travelling 0.4 rad to its left (+x): 0.2 rad to the left
        expect(chaseHeading(0, 0, 20 * Math.sin(0.4), 20 * Math.cos(0.4), 0, 1)).toBeCloseTo(0.2, 9);
        // Hardly rolling, a slide means little: 2 m/s of the 10 for the full share
        expect(chaseHeading(0, 0, 2 * Math.tan(0.4), 2, 0, 1)).toBeCloseTo(0.04, 9);
        // Backwards it stays behind the car
        expect(chaseHeading(0, 0.5, -10 * Math.sin(0.5), -10 * Math.cos(0.5), 0, 1)).toBeCloseTo(0.5, 9);
    });

    it('follows the flight, however the body turns', () => {
        // Flying along +z, the body turned by 2 rad
        expect(chaseHeading(0.1, 2, 0, 20, 2, 1)).toBeCloseTo(0, 9);
        // Rolled onto its side, sliding along 0.6 rad
        expect(chaseHeading(0.4, 2, 10 * Math.sin(0.6), 10 * Math.cos(0.6), 0, 0)).toBeCloseTo(0.6, 9);
        // On its roof and still: where it looked before
        expect(chaseHeading(0.4, 2, 0.5, 0.5, 0, -1)).toBe(0.4);
        // Flying off backwards: no swing round to the other side
        expect(chaseHeading(0, 0, 0, -20, 2, 1)).toBe(0);
    });
});

describe('the camera\'s weight', () => {
    it('falls back when the car pulls away and closes in when it brakes', () => {
        // 30 m/s in all three, reached at 6 m/s², steady, and braking at 8 m/s²
        const distance = (accel: number) => {
            const { run, car, behind } = rig();
            let speed = 30 - accel;
            run(2, t => { if (t > 1) speed += accel * DT; car.position.z += speed * DT; });
            return behind();
        };
        const steady = distance(0);
        expect(distance(6)).toBeGreaterThan(steady + 0.15);
        expect(distance(6)).toBeLessThan(steady + 1);
        expect(distance(-8)).toBeLessThan(steady - 0.2);
        expect(distance(-8)).toBeGreaterThan(steady - 1.2);
    });

    it('keeps its distance at a steady speed, and a crash throws it on for a moment', () => {
        const { run, car, behind } = rig();
        const standing = behind();
        run(2, () => { car.position.z += 30 * DT; });
        expect(behind()).toBeCloseTo(standing, 1);
        // Heading along +x as well
        const east = rig({ yaw: Math.PI / 2 });
        east.run(2, () => { east.car.position.x += 30 * DT; });
        expect(east.car.position.x - east.camera.position.x).toBeCloseTo(standing, 1);
        // Into a wall: from 30 m/s to a stop at once. The camera goes on
        // towards the car by a good metre or two, not into it, and returns
        let nearest = Infinity;
        run(1, () => { nearest = Math.min(nearest, behind()); });
        expect(nearest).toBeLessThan(standing - 0.8);
        expect(nearest).toBeGreaterThan(standing - 3);
        run(1);
        expect(behind()).toBeCloseTo(standing, 1);
    });

    it('leans out of a corner by a few degrees, and not with reduced motion', () => {
        const corner = (calm: boolean, side: number) => {
            const { chase, run, car, axis } = rig();
            chase.calm = calm;
            // 20 m/s round 40 m: 10 m/s² to the side, + = to the left
            run(2, () => {
                car.yaw += side * 0.5 * DT;
                car.position.x += Math.sin(car.yaw) * 20 * DT;
                car.position.z += Math.cos(car.yaw) * 20 * DT;
            });
            // How far the camera's right side is up (rad)
            return Math.asin(axis(1, 0, 0).y);
        };
        // To the left: the left side goes up, like the car's own body
        expect(corner(false, 1)).toBeLessThan(-0.01);
        expect(corner(false, 1)).toBeGreaterThan(-0.05);
        expect(corner(false, -1)).toBeGreaterThan(0.01);
        expect(Math.abs(corner(true, 1))).toBeLessThan(1e-6);
    });

    it('trembles on rough ground and on an impact, and comes to rest', () => {
        // Speed of the picture's height, the largest over half a second
        const tremble = (rough: number, kick: number, calm = false) => {
            const { chase, camera, run } = rig({ rough });
            chase.calm = calm;
            run(1);
            chase.kickShake(kick);
            let low = Infinity, high = -Infinity;
            run(0.5, () => { low = Math.min(low, camera.position.y); high = Math.max(high, camera.position.y); });
            return high - low;
        };
        expect(tremble(0, 0)).toBeLessThan(1e-6);
        expect(tremble(1, 0)).toBeGreaterThan(0.005);
        // Subtle: centimetres
        expect(tremble(1, 0)).toBeLessThan(0.05);
        expect(tremble(0, 0.1)).toBeGreaterThan(0.02);
        expect(tremble(1, 0.1, true)).toBeLessThan(1e-6);
        const { chase, camera, run } = rig();
        chase.kickShake(0.1);
        run(1.5);
        const rest = camera.position.y;
        run(0.2);
        expect(camera.position.y).toBeCloseTo(rest, 6);
    });
});

describe('the ground and the houses', () => {
    it('stays before a wall behind the car and backs off slowly once it is clear', () => {
        // The house's near side is 4 m behind the car
        const world = createGroundWorld(() => 0, [{ kind: 'box', x: 0, z: -9, hw: 20, hd: 5, top: 12 }]);
        const held = rig({ world }), free = rig();
        expect(held.behind()).toBeLessThan(4);
        expect(held.behind()).toBeGreaterThan(1);
        // Driving off at 20 m/s, beside the same car without a wall: half a
        // second on, out of the wall's reach, it is still well closer
        const drive = (car: ChaseTarget) => () => { car.position.z += 20 * DT; };
        for (const one of [held, free]) one.run(0.6, drive(one.car));
        expect(held.behind()).toBeLessThan(free.behind() - 1);
        for (const one of [held, free]) one.run(3, drive(one.car));
        expect(held.behind()).toBeCloseTo(free.behind(), 1);
    });

    it('comes in fast when a wall gets between it and the car', () => {
        const world = createGroundWorld(() => 0, [{ kind: 'box', x: 30, z: -9, hw: 20, hd: 5, top: 12 }]);
        const { car, run, behind } = rig({ world });
        const free = behind();
        // Sideways to behind the house's corner, 10 m/s (the wall: x > 10)
        run(1.4, () => { car.position.x += 10 * DT; });
        expect(behind()).toBeLessThan(4.5);
        expect(free).toBeGreaterThan(7);
    });

    it('stays above the ground on a slope and over a crest between it and the car', () => {
        // Downhill away from a hill: the ground rises by 1 per metre behind the car
        const slope = createGroundWorld((_x, z) => Math.max(0, -z - 2) * 1, []);
        const down = rig({ world: slope }).camera.position;
        expect(down.y).toBeGreaterThan(-down.z - 2 + 0.5);
        // A wall of earth, 3.5 m high, 5 m behind the car: the line from the
        // car's roof to the camera passes over its top
        const crest = createGroundWorld((_x, z) => Math.max(0, 3.5 - Math.abs(z + 5) * 2), []);
        const over = rig({ world: crest }).camera.position;
        const share = 5 / -over.z;
        expect(1.5 + (over.y - 1.5) * share).toBeGreaterThan(3.2);
    });
});

describe('the awnings of the shops', () => {
    // A front of 60 m along the z axis at x = 0, the street towards +x
    const fronts: ShopFront[] = [{ x: 0, y: 0, z: 0, ux: 1, uz: 0, half: 30 }];
    const world = createGroundWorld(() => 0, [{ kind: 'box', x: -10, z: 0, hw: 10, hd: 30, top: 9 }]);

    // Points of the line from the camera to a point on the car inside an awning
    // (tools/models/buildings/pieces/downtown.py: from 3.42 m at the wall its cloth
    // falls to 2.87 m over 1.3 m, its edge hangs down to 2.62 m)
    function covered(eye: THREE.Vector3, x: number, y: number, z: number): number {
        let inside = 0;
        for (let i = 0; i <= 400; i++) {
            const t = i / 400;
            const px = x + (eye.x - x) * t, py = y + (eye.y - y) * t, pz = z + (eye.z - z) * t;
            if (px > 0 && px < 1.3 && Math.abs(pz) < 30 && py > 2.62 && py < 3.42 - 0.55 * px / 1.3) inside++;
        }
        return inside;
    }

    it.each([
        ['along the front, a hand from the wall', 1.1, 0, -1.9],
        ['along the front, the other way', 1.7, Math.PI, -1.9],
        ['at an angle out of a gap', 2.2, 0.5, -1.9],
        // Its rear stands under the awning
        ['backed against the front', 2.6, Math.PI / 2, 1.9]
    ])('do not hide the car %s', (_name, x, yaw, end) => {
        const { camera, car } = rig({ world, fronts, position: new THREE.Vector3(x, 0, 0), yaw });
        // Its middle and one end, under the roof
        for (const [px, pz] of [[car.position.x, car.position.z], [x + Math.sin(yaw) * end, Math.cos(yaw) * end]]) {
            expect(covered(camera.position, px, 1.6, pz)).toBe(0);
        }
        expect(camera.position.x).toBeGreaterThan(0);
    });

    it('hang at the front of the shops downtown, towards the street', () => {
        // Turned by 90°: the way out is +x, so the 12 m wide front lies along z
        const lot = { piece: 'downtown_b3_f2_a' as const, x: 5, z: 7, ux: 1, uz: 0, edge: '', side: 'left' as const, index: 0, zone: 1 };
        const simWorld = createGroundWorld(() => 3, []);
        expect(shopFronts({ buildings: [lot, { ...lot, piece: 'revival_b2_f1_mission' }], simWorld }))
            .toEqual([{ x: 5, y: 3, z: 7, ux: 1, uz: 0, half: 6 }]);
    });

    it('leave the camera alone out on the street and in front of the shops', () => {
        for (const [x, yaw] of [[7, 0], [6, -Math.PI / 2]]) {
            const place = { position: new THREE.Vector3(x, 0, 0), yaw };
            expect(rig({ world, fronts, ...place }).camera.position).toEqual(rig({ world, ...place }).camera.position);
        }
    });

    it('move it aside step by step when a car drives up to them', () => {
        const { camera, car, run } = rig({ world, fronts, position: new THREE.Vector3(1.7, 0, -50) });
        let last = camera.position.x, step = 0;
        run(5, () => {
            car.position.z += 12 * DT;
            step = Math.max(step, Math.abs(camera.position.x - last));
            last = camera.position.x;
        });
        expect(last).toBeGreaterThan(2.7);
        expect(step).toBeLessThan(0.05);
    });
});

describe('looking around', () => {
    it('turns around the car with a drag and swings back after it', () => {
        const { chase, camera, run } = rig();
        const free = camera.position.length();
        // A quarter turn to the left: the camera on the car's right (-x)
        for (let i = 0; i < 10; i++) { chase.lookBy(Math.PI / 20, 0); run(DT); }
        run(0.5);
        expect(camera.position.x).toBeLessThan(-7);
        expect(Math.abs(camera.position.z)).toBeLessThan(0.5);
        expect(camera.position.length()).toBeCloseTo(free, 1);
        // Held: it stays; let go: it waits a moment, then comes back
        run(3);
        expect(camera.position.x).toBeLessThan(-7);
        chase.lookRelease();
        run(0.5);
        expect(camera.position.x).toBeLessThan(-7);
        run(3);
        expect(Math.abs(camera.position.x)).toBeLessThan(0.2);
        expect(camera.position.z).toBeLessThan(-7);
    });

    it('looks from above, but not over the top or under the ground', () => {
        const { chase, camera, run } = rig({ speedRatio: 1 });
        chase.lookBy(0, 10);
        run(1);
        expect(camera.position.y).toBeGreaterThan(8);
        expect(camera.position.z).toBeLessThan(-1);
        // The car near the middle of the picture, not the road ahead of it
        camera.updateMatrixWorld();
        expect(Math.abs(new THREE.Vector3(0, 1, 0).project(camera).y)).toBeLessThan(0.3);
        // Dragged on past the end, the way back starts at once
        chase.lookBy(0, -1.2);
        run(1);
        expect(camera.position.y).toBeLessThan(5);
        chase.lookBy(0, -20);
        run(1);
        expect(camera.position.y).toBeGreaterThan(1);
    });

    it('follows the right stick, and returns when it is let go', () => {
        const { chase, camera, run } = rig();
        // Half to the right: the view turns right, the camera on the left (+x)
        run(1, () => chase.lookStick(0.5, 0));
        expect(camera.position.x).toBeGreaterThan(6);
        run(1.5, () => chase.lookStick(0, 0));
        expect(Math.abs(camera.position.x)).toBeLessThan(0.5);
    });
});

describe('the views', () => {
    const hood = () => ({ position: new THREE.Vector3(0, 1.4, 1), orientation: new THREE.Quaternion() });

    it('go round: near, far, on the hood', () => {
        const chase = new ChaseCamera(RACE_CAMERA);
        expect([chase.mode, chase.cycleMode(), chase.cycleMode(), chase.cycleMode()]).toEqual(['near', 'far', 'hood', 'near']);
        expect(FAR_CAMERA.distance).toBeGreaterThan(RACE_CAMERA.distance * 1.3);
        expect(FAR_CAMERA.height).toBeGreaterThan(RACE_CAMERA.height);
    });

    it('sits on the hood and looks where the car points, leaning most of the way with it', () => {
        const mount = hood();
        // Turned 0.5 rad to the left, nose up by 0.1, left side up by 0.2
        mount.orientation.setFromEuler(new THREE.Euler(-0.1, 0.5, 0.2, 'YXZ'));
        const { chase, camera, run, axis } = rig({ hood: mount, yaw: 0.5 });
        chase.mode = 'hood';
        run(1);
        expect(camera.position.distanceTo(mount.position)).toBeLessThan(1e-6);
        const view = axis(0, 0, -1);
        expect(Math.atan2(view.x, view.z)).toBeCloseTo(0.5, 1);
        // Down on the road by 0.035, up with the nose
        expect(Math.asin(view.y)).toBeCloseTo(0.8 * 0.1 - 0.035, 2);
        // Its right side down as the car's
        expect(Math.asin(axis(1, 0, 0).y)).toBeCloseTo(-0.8 * 0.2, 1);
    });

    it('moves over to another view instead of cutting, along with the car', () => {
        const { chase, camera, car, run, behind } = rig({ hood: hood() });
        const near = behind();
        const drive = () => { car.position.z += 40 * DT; car.hood!.position.z += 40 * DT; };
        run(2, drive);
        chase.mode = 'hood';
        run(DT, drive);
        // The first frame: hardly moved relative to the car
        expect(Math.abs(behind() - near)).toBeLessThan(0.3);
        run(0.2, drive);
        expect(behind()).toBeLessThan(near - 1);
        expect(behind()).toBeGreaterThan(0);
        run(0.4, drive);
        expect(camera.position.distanceTo(car.hood!.position)).toBeLessThan(1e-6);
    });

    it('leaves the hood when the car has none to offer (spectating, rolled over)', () => {
        const { chase, car, run, behind } = rig({ hood: hood() });
        const near = behind();
        chase.mode = 'hood';
        run(1);
        expect(behind()).toBeCloseTo(-1, 6);
        car.hood = null;
        run(1);
        expect(behind()).toBeCloseTo(near, 2);
        // The choice stays
        expect(chase.mode).toBe('hood');
    });
});
