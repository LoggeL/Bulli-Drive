import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
    Breakables, LIE_S, RETURN_FAR, RETURN_S, type BreakableItem, type BreakerCar, type BreakEvent
} from '../../src/client/world/breakables.js';
import type { PartHost } from '../../src/client/world/chunkedInstances.js';
import { mulberry32 } from '../../src/shared/math/rng.js';

// Fences and small things that give way to the cars (src/client/world/
// breakables.ts): what a car hits, how the pieces lie down, when it all
// stands again

const FRAME = 1 / 60;

// Remembers what is away and where the loose ones are
class FakeHost implements PartHost {
    readonly away = new Set<number>();
    loose: { part: number; matrix: THREE.Matrix4 }[] = [];
    constructor(readonly matrices: THREE.Matrix4[] = []) {}
    matrixOf(part: number, out: THREE.Matrix4): THREE.Matrix4 { return out.copy(this.matrices[part]); }
    setAway(part: number, away: boolean): void { if (away) this.away.add(part); else this.away.delete(part); }
    beginLoose(): void { this.loose = []; }
    addLoose(part: number, matrix: THREE.Matrix4): void { this.loose.push({ part, matrix: matrix.clone() }); }
    endLoose(): void { /* listed */ }
}

const car = (over: Partial<BreakerCar> = {}): BreakerCar =>
    ({ x: 0, y: 0, z: 0, yaw: 0, vx: 0, vz: 0, halfLength: 2.4, halfWidth: 1, height: 2.2, own: true, ...over });

function camera(x: number, z: number, toX: number, toZ: number): THREE.Camera {
    const cam = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 3000);
    cam.position.set(x, 3, z);
    cam.lookAt(toX, 0, toZ);
    cam.updateMatrixWorld();
    return cam;
}
// Looks at the fence of fence() from 12 m before it, and away from it
const LOOKING = camera(0, -12, 0, 0), AWAY = camera(0, -12, 0, -50);

/** A fence along x with a post every 3 m, bays from bay 0 at x = -15 on; one rail a bay. */
function fence(bays = 10, ground: (x: number, z: number) => number = () => 0) {
    const posts = new FakeHost(), rails = new FakeHost();
    const breakables = new Breakables(ground, 40, mulberry32(7));
    const events: BreakEvent[] = [];
    breakables.onBreak = event => events.push({ ...event });
    const postItems: BreakableItem[] = [], railItems: BreakableItem[] = [];
    for (let k = 0; k <= bays; k++) {
        const x = -15 + 3 * k, y = ground(x, 0);
        posts.matrices.push(new THREE.Matrix4().makeTranslation(x, y, 0));
        postItems.push(breakables.add({ kind: 'post', ax: x, az: 0, bx: x, bz: 0, radius: 0.06, y, top: y + 1.25, host: posts, part: k }));
        if (!k) continue;
        const from = ground(x - 3, 0);
        rails.matrices.push(new THREE.Matrix4().makeBasis(new THREE.Vector3(3, y - from, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)).setPosition(x - 3, from + 1, 0));
        railItems.push(breakables.add({
            kind: 'rail', ax: x - 3, az: 0, bx: x, bz: 0, radius: 0.03, y: y + 0.9, top: y + 1.1, host: rails, part: k - 1, needs: [postItems[k - 1], postItems[k]]
        }));
    }
    breakables.seal();
    /** Drives a car on for a while; `watch` after every frame. */
    const drive = (what: BreakerCar | null, seconds: number, view = LOOKING, dt = FRAME, watch?: () => void) => {
        for (let t = 0; t < seconds - 1e-6; t += dt) {
            if (what) { what.x += what.vx * dt; what.z += what.vz * dt; }
            breakables.update(dt, what ? [what] : [], what ? 1 : 0, view);
            watch?.();
        }
    };
    const gone = (items: BreakableItem[]) => items.flatMap((item, i) => item.gone ? [i] : []);
    return { breakables, posts, rails, postItems, railItems, events, drive, gone };
}

describe('what a car hits', () => {
    it('is the bay it drives through, not the posts beside it nor the next bays', () => {
        const f = fence();
        // Bay 4 runs from x = -3 to 0
        f.drive(car({ x: -1.5, z: -6, vz: 15 }), 1);
        expect(f.gone(f.railItems)).toEqual([4]);
        expect(f.gone(f.postItems)).toEqual([]);
        expect([...f.rails.away]).toEqual([4]);
        expect(f.events).toHaveLength(1);
        expect(f.events[0]).toMatchObject({ kind: 'rail', broken: true, own: true, speed: 15 });
        expect(f.events[0].x).toBeCloseTo(-1.5, 1);
    });

    it('is a post and the bays on both sides of it when it drives into the post', () => {
        const f = fence();
        f.drive(car({ x: 0, z: -6, vz: 15 }), 1);
        expect(f.gone(f.postItems)).toEqual([5]);
        expect(f.gone(f.railItems)).toEqual([4, 5]);
    });

    it('stands in its way also between two frames far apart', () => {
        const f = fence();
        // 5 m wide steps with a short car: from one side of the fence to the other
        f.drive(car({ x: -1.5, z: -3, vz: 40, halfLength: 0.5 }), 0.25, LOOKING, 0.1);
        expect(f.gone(f.railItems)).toEqual([4]);
    });

    it('lies under a car turned across, but not beside it', () => {
        const f = fence();
        // Along the fence, 0.9 m beside its middle line: inside the half width of 1 m.
        // Its nose gets from -9.6 to -3.6, bay 3 ends at -3
        f.drive(car({ x: -12, z: 0.9, yaw: Math.PI / 2, vx: 20 }), 0.3);
        expect(f.gone(f.railItems)).toEqual([0, 1, 2, 3]);
        const beside = fence();
        beside.drive(car({ x: -12, z: 1.2, yaw: Math.PI / 2, vx: 20 }), 0.3);
        expect(beside.breakables.gone).toEqual([]);
    });

    it('is nothing when the car flies over it', () => {
        const f = fence();
        f.drive(car({ x: 0, y: 1.3, z: -6, vz: 20 }), 1);
        expect(f.breakables.gone).toEqual([]);
        expect(f.events).toEqual([]);
    });

    it('breaks once, however long and however many cars drive in it', () => {
        const f = fence();
        const cars = [car({ x: -1.5, vz: 5 }), car({ x: -1.4, vz: 6, own: false })];
        for (let n = 0; n < 200; n++) f.breakables.update(FRAME, cars, 2, LOOKING);
        expect(f.events).toHaveLength(1);
        expect(f.breakables.gone).toHaveLength(1);
    });

    it('is found through the grid like by looking at every single thing', () => {
        const random = mulberry32(3), between = (a: number, b: number) => a + random() * (b - a);
        const host = new FakeHost();
        const breakables = new Breakables(() => 0, 8, random);
        const things: BreakableItem[] = [];
        for (let n = 0; n < 600; n++) {
            const x = between(-90, 60), z = between(-40, 110), length = n % 2 ? 0 : 3, turn = between(0, 6);
            host.matrices.push(new THREE.Matrix4().makeTranslation(x, 0, z));
            things.push(breakables.add({
                kind: 'post', ax: x, az: z, bx: x + Math.cos(turn) * length, bz: z + Math.sin(turn) * length, radius: 0.05, y: 0, top: 1, host, part: n
            }));
        }
        breakables.seal();
        const expected = new Set<BreakableItem>();
        for (let n = 0; n < 60; n++) {
            const at = car({ x: between(-95, 65), z: between(-45, 115), yaw: between(-3, 3) });
            // Every centimetre of the thing's line in the car's own frame
            for (const thing of things) {
                for (let t = 0; t <= 300; t++) {
                    const dx = thing.ax + (thing.bx - thing.ax) * t / 300 - at.x, dz = thing.az + (thing.bz - thing.az) * t / 300 - at.z;
                    const along = dx * Math.sin(at.yaw) + dz * Math.cos(at.yaw), side = dx * Math.cos(at.yaw) - dz * Math.sin(at.yaw);
                    if (Math.abs(along) <= at.halfLength + 0.05 && Math.abs(side) <= at.halfWidth + 0.05) { expected.add(thing); break; }
                }
            }
            breakables.update(0, [at], 1, LOOKING);
        }
        expect(expected.size).toBeGreaterThan(15);
        expect(new Set(breakables.gone)).toEqual(expected);
    });
});

describe('the pieces', () => {
    it('are several of a rail hit hard, one whole one pushed over slowly', () => {
        const hard = fence();
        hard.drive(car({ x: -1.5, z: -3, vz: 20 }), 0.3);
        expect(hard.rails.loose.length).toBeGreaterThanOrEqual(2);
        // Together as long as the rail
        const length = (list: FakeHost['loose']) => list.reduce((sum, { matrix }) => sum + new THREE.Vector3().setFromMatrixColumn(matrix, 0).length(), 0);
        expect(length(hard.rails.loose)).toBeCloseTo(3, 1);

        const slow = fence();
        slow.drive(car({ x: -1.5, z: -3, vz: 2 }), 1.5);
        expect(slow.rails.loose).toHaveLength(1);
        expect(length(slow.rails.loose)).toBeCloseTo(3, 5);
        expect(slow.events[0].broken).toBe(false);
    });

    it.each([1, 2.5, 6])('never stick out of the body of a car at %s m/s', speed => {
        const f = fence();
        const own = car({ x: 0.2, z: -3, vz: speed });
        const point = new THREE.Vector3();
        let looked = 0;
        const inside = () => {
            for (const [host, ends] of [[f.posts, [[0, 0, 0], [0, 1.25, 0]]], [f.rails, [[0, 0, 0], [1, 0, 0]]]] as const) {
                for (const { matrix } of host.loose) {
                    for (const t of [0.35, 0.6, 0.85, 1]) {
                        point.set(...ends[0]).lerp(new THREE.Vector3(...ends[1]), t).applyMatrix4(matrix);
                        looked++;
                        const deep = Math.min(own.halfLength - Math.abs(point.z - own.z), own.halfWidth - Math.abs(point.x - own.x), own.height - point.y, point.y - 0.24);
                        // The bumper is a hand wide
                        expect(deep, `${point.toArray().map(v => v.toFixed(2))} in the car at ${own.z.toFixed(2)}`).toBeLessThan(0.12);
                    }
                }
            }
        };
        f.drive(own, 8 / speed, LOOKING, FRAME, inside);
        expect(looked).toBeGreaterThan(100);
    });

    it('come to rest flat on the ground, also on a slope, sink into it and are gone', () => {
        const ground = (x: number, z: number) => 0.15 * x - 0.1 * z;
        const f = fence(10, ground);
        const own = car({ x: 0.2, y: ground(0.2, -6), z: -6, vz: 16 });
        f.drive(own, 0.8, LOOKING);
        expect(f.breakables.loose).toBeGreaterThan(3);
        f.drive(null, 4.2, LOOKING);
        const lying = [...f.rails.loose, ...f.posts.loose].map(({ matrix }) => matrix.clone());
        expect(lying).toHaveLength(f.breakables.loose);
        for (const { matrix, ends } of [
            ...f.rails.loose.map(({ matrix }) => ({ matrix, ends: [[0, 0, 0], [1, 0, 0]] })), ...f.posts.loose.map(({ matrix }) => ({ matrix, ends: [[0, 0, 0], [0, 1.2, 0]] }))
        ]) {
            for (const end of ends) {
                const p = new THREE.Vector3(...end).applyMatrix4(matrix);
                expect(p.y - ground(p.x, p.z)).toBeGreaterThan(0);
                expect(p.y - ground(p.x, p.z)).toBeLessThan(0.12);
            }
        }
        // The broad side of a rail (its own z axis) down
        for (const { matrix } of f.rails.loose) {
            expect(Math.abs(new THREE.Vector3().setFromMatrixColumn(matrix, 2).normalize().y)).toBeGreaterThan(0.95);
        }
        // Still there and unmoved a moment later
        f.drive(null, 1, LOOKING);
        expect([...f.rails.loose, ...f.posts.loose].map(({ matrix }) => matrix)).toEqual(lying);
        f.drive(null, LIE_S + 2, LOOKING);
        expect(f.breakables.loose).toBe(0);
        expect(f.rails.loose.concat(f.posts.loose)).toEqual([]);
        // The fence itself stays broken
        expect(f.gone(f.railItems)).toEqual([4, 5]);
    });

    it('snap over at the foot when hit slowly, instead of standing at the nose', () => {
        for (const speed of [2, 4.8]) {
            const host = new FakeHost(), breakables = new Breakables(() => 0, 8, mulberry32(5));
            host.matrices.push(new THREE.Matrix4());
            breakables.add({ kind: 'mailbox', ax: 0, az: 0, bx: 0, bz: 0, radius: 0.1, y: 0, top: 1.3, host, part: 0 });
            breakables.seal();
            const own = car({ x: 0.3, z: -3, vz: speed });
            // Until the nose is 1.2 m past where it stood
            while (own.z + own.halfLength < 1.2) {
                own.z += own.vz * FRAME;
                breakables.update(FRAME, [own], 1, LOOKING);
            }
            const foot = new THREE.Vector3().applyMatrix4(host.loose[0].matrix), head = new THREE.Vector3(0, 1.3, 0).applyMatrix4(host.loose[0].matrix);
            expect(foot.length()).toBeLessThan(0.05);
            expect(head.y).toBeLessThan(0.35);
        }
    });

    it('fly low: no post or mailbox shoots up like a rocket', () => {
        for (const kind of ['post', 'mailbox', 'sunshade'] as const) {
            for (let seed = 1; seed <= 12; seed++) {
                const host = new FakeHost(), breakables = new Breakables(() => 0, 8, mulberry32(seed));
                host.matrices.push(new THREE.Matrix4());
                breakables.add({ kind, ax: 0, az: 0, bx: 0, bz: 0, radius: 0.06, y: 0, top: 1.25, host, part: 0 });
                breakables.seal();
                const own = car({ x: (seed % 7 - 3) * 0.3, z: -4, vz: 14 });
                let high = 0;
                for (let f = 0; f < 120; f++) {
                    own.z += own.vz * FRAME;
                    breakables.update(FRAME, [own], 1, LOOKING);
                    for (const { matrix } of host.loose) high = Math.max(high, new THREE.Vector3(0, 0.6, 0).applyMatrix4(matrix).y);
                }
                expect(high).toBeGreaterThan(0.1);
                expect(high, `${kind}, seed ${seed}`).toBeLessThan(2.4);
            }
        }
    });

    it('lean on the slope along their whole width: a volleyball net', () => {
        const ground = (x: number, z: number) => 0.12 * x - 0.05 * z;
        const host = new FakeHost();
        const breakables = new Breakables(ground, 8, mulberry32(3));
        host.matrices.push(new THREE.Matrix4());
        breakables.add({ kind: 'net', ax: -4.75, az: 0, bx: 4.75, bz: 0, radius: 0.05, y: 0, top: 2.4, host, part: 0 });
        breakables.seal();
        const own = car({ x: 0, z: -6, vz: 14 });
        for (let f = 0; f < 240; f++) {
            own.z += own.vz * FRAME;
            breakables.update(FRAME, [own], 1, LOOKING);
        }
        expect(host.loose).toHaveLength(1);
        for (const x of [-4.75, 4.75]) {
            const p = new THREE.Vector3(x, 2.4, 0).applyMatrix4(host.loose[0].matrix);
            expect(Math.abs(p.y - ground(p.x, p.z))).toBeLessThan(0.15);
        }
    });

    it('vanish sooner where nobody sees them', () => {
        const f = fence();
        f.drive(car({ x: 0, z: -6, vz: 10 }), 0.8, AWAY);
        expect(f.breakables.loose).toBeGreaterThan(0);
        f.drive(null, LIE_S - 2, AWAY);
        expect(f.breakables.loose).toBe(0);
    });

    it('make room for new ones once there are too many', () => {
        const f = fence(100);
        f.drive(car({ x: -15, z: 0, yaw: Math.PI / 2, vx: 40 }), 6, camera(-20, -40, 60, 0));
        expect(f.gone(f.railItems).length).toBeGreaterThan(60);
        expect(f.breakables.loose).toBeLessThanOrEqual(40);
        expect(f.rails.loose.length + f.posts.loose.length).toBe(f.breakables.loose);
        // Of the last ones: nobody sees the pieces fly beyond bay 51, 160 m from the camera
        expect(Math.min(...f.rails.loose.map(({ part }) => part))).toBeGreaterThan(40);
    });
});

describe('standing again', () => {
    const smashed = (view: THREE.Camera) => {
        const f = fence();
        f.drive(car({ x: 0, z: -6, vz: 15 }), 1, view);
        expect(f.breakables.gone).toHaveLength(3);
        return f;
    };

    it('takes a minute, and nobody may be looking', () => {
        const f = smashed(LOOKING);
        f.drive(null, RETURN_S - 2, AWAY);
        expect(f.breakables.gone).toHaveLength(3);
        // Time is up, but it is in the picture
        f.drive(null, 30, LOOKING, 0.1);
        expect(f.breakables.gone).toHaveLength(3);
        expect(f.rails.away.size).toBe(2);
        f.drive(null, 0.5, AWAY);
        expect(f.breakables.gone).toEqual([]);
        expect(f.rails.away.size + f.posts.away.size).toBe(0);
        // And can break again
        f.drive(car({ x: 0, z: -6, vz: 15 }), 1);
        expect(f.breakables.gone).toHaveLength(3);
    });

    it('happens in the picture too when it is far away', () => {
        const f = smashed(LOOKING);
        const near = camera(0, -RETURN_FAR + 20, 0, 0), far = camera(0, -RETURN_FAR - 5, 0, 0);
        f.drive(null, RETURN_S + 5, near, 0.1);
        expect(f.breakables.gone).toHaveLength(3);
        f.drive(null, 0.5, far);
        expect(f.breakables.gone).toEqual([]);
    });

    it('waits for the car that stands there, and a rail for its posts', () => {
        const f = smashed(AWAY);
        // Parked 6 m along the fence: near the rail of bay 5 (x 0 to 3), not near the post at 0
        const parked = car({ x: 7.5, z: 4 });
        f.drive(parked, RETURN_S + 1, AWAY, 0.1);
        expect(f.gone(f.railItems)).toEqual([5]);
        expect(f.gone(f.postItems)).toEqual([]);
        f.drive(null, 0.5, AWAY);
        expect(f.breakables.gone).toEqual([]);

        const g = smashed(AWAY);
        // Seen along the fence: the post is not quite far away, the rail behind it is
        g.drive(null, RETURN_S + 2, camera(1 - RETURN_FAR, 0, 0, 0), 0.1);
        expect(g.gone(g.postItems)).toEqual([5]);
        expect(g.gone(g.railItems)).toEqual([4, 5]);
    });
});

describe('bushes', () => {
    it('rustle once when a car drives through them, and stay', () => {
        const breakables = new Breakables(() => 0, 4);
        const events: BreakEvent[] = [];
        breakables.onBreak = event => events.push({ ...event });
        breakables.add({ kind: 'bush', ax: 0, az: 0, bx: 0, bz: 0, radius: 0.8, y: 0, top: 1 });
        breakables.seal();
        const own = car({ z: -8, vz: 8 });
        const pass = () => { for (let n = 0; n < 150; n++) { own.z += own.vz * FRAME; breakables.update(FRAME, [own], 1, LOOKING); } };
        pass();
        expect(events.map(event => event.kind)).toEqual(['bush']);
        expect(breakables.gone).toEqual([]);
        own.vz = -8;
        pass();
        expect(events).toHaveLength(2);
        // Not at a walking pace
        own.vz = 2;
        own.z = -1;
        pass();
        expect(events).toHaveLength(2);
    });
});
