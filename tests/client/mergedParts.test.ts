import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { Batch } from '../../src/client/world/batch.js';
import { MergedParts } from '../../src/client/world/mergedParts.js';

// Things that break out of one merged mesh (src/client/world/mergedParts.ts)

describe('parts of a merged mesh', () => {
    const places = [new THREE.Matrix4().makeRotationY(0.7).setPosition(10, 1, 3), new THREE.Matrix4().setPosition(-20, 0, 8)];
    const build = () => {
        const box = new THREE.BoxGeometry(1, 2, 3), count = box.attributes.position.count;
        const batch = new Batch('test');
        for (const matrix of places) batch.add(box, matrix);
        const geometry = batch.build()!;
        const host = new MergedParts(geometry, places.map((matrix, i) => ({ start: i * count, count, matrix })));
        // Middle and size of a part as it is drawn, and the normal of its first vertex
        const look = (part: number) => {
            const bounds = new THREE.Box3();
            const { position, normal } = geometry.attributes;
            for (let i = part * count; i < (part + 1) * count; i++) bounds.expandByPoint(new THREE.Vector3().fromBufferAttribute(position as THREE.BufferAttribute, i));
            const round = (v: THREE.Vector3) => v.toArray().map(n => Math.round(n * 1000) / 1000 + 0);
            return { middle: round(bounds.getCenter(new THREE.Vector3())), size: round(bounds.getSize(new THREE.Vector3())), normal: round(new THREE.Vector3().fromBufferAttribute(normal as THREE.BufferAttribute, part * count)) };
        };
        return { geometry, host, look };
    };

    it('fold up when they are away, move while they are loose and stand as before when they are back', () => {
        const { geometry, host, look } = build();
        const standing = [look(0), look(1)];
        expect(standing[1]).toEqual({ middle: [-20, 0, 8], size: [1, 2, 3], normal: [1, 0, 0] });
        host.setAway(1, true);
        expect(look(1).size).toEqual([0, 0, 0]);
        // Lying on its side somewhere else
        const lying = new THREE.Matrix4().makeRotationZ(Math.PI / 2).setPosition(-15, 4, 9);
        host.beginLoose();
        host.addLoose(1, lying);
        host.endLoose();
        expect(look(1)).toEqual({ middle: [-15, 4, 9], size: [2, 1, 3], normal: [0, 1, 0] });
        expect(look(0)).toEqual(standing[0]);
        // Its piece is gone: nothing of it is drawn
        const version = (geometry.attributes.position as THREE.BufferAttribute).version;
        host.beginLoose();
        host.endLoose();
        expect(look(1).size).toEqual([0, 0, 0]);
        expect((geometry.attributes.position as THREE.BufferAttribute).version).toBeGreaterThan(version);
        host.setAway(1, false);
        expect([look(0), look(1)]).toEqual(standing);
    });
});
