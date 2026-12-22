// @vitest-environment happy-dom
import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cycleCamera, initCameraInput, readCameraMode } from '../../src/client/camera/cameraInput.js';
import { ChaseCamera, RACE_CAMERA } from '../../src/client/camera/ChaseCamera.js';
import { initKeyboard } from '../../src/client/controls/keyboard.js';
import { state } from '../../src/client/state.js';

// Choosing the view of the car and looking around with the pointer
// (camera/cameraInput.ts), through the real key, button and pointer events.

let canvas: HTMLElement;
let chase: ChaseCamera;

const press = (key: string, repeat = false) => window.dispatchEvent(new KeyboardEvent('keydown', { key, repeat }));
const pointer = (type: string, id: number, x: number, y: number) =>
    canvas.dispatchEvent(new PointerEvent(type, { pointerId: id, clientX: x, clientY: y }));

// Where the camera sits around a car at the origin facing +z
function seen(seconds = 0.5): THREE.Vector3 {
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 1000);
    const car = { position: new THREE.Vector3(), yaw: 0, speedRatio: 0, boost: false };
    for (let i = 0; i < seconds * 60; i++) chase.update(1 / 60, camera, car, false);
    return camera.position;
}

beforeEach(() => {
    localStorage.clear();
    document.body.innerHTML = '<div id="canvas"></div><button id="btn-camera"></button>';
    canvas = document.getElementById('canvas')!;
    chase = new ChaseCamera(RACE_CAMERA);
    state.inMenu = state.isModalOpen = false;
    initCameraInput(chase, canvas);
});

afterEach(() => { state.inMenu = state.isModalOpen = false; });

describe('the view of the car', () => {
    it('changes with V once per press, and with the button on the phone', () => {
        initKeyboard();
        press('v');
        expect(chase.mode).toBe('far');
        press('v', true);
        expect(chase.mode).toBe('far');
        document.getElementById('btn-camera')!.click();
        expect(chase.mode).toBe('hood');
        // Typing a name in the menu changes nothing
        state.inMenu = true;
        press('v');
        expect(chase.mode).toBe('hood');
    });

    it('is the one chosen last on the next visit', () => {
        cycleCamera();
        cycleCamera();
        const next = new ChaseCamera(RACE_CAMERA);
        initCameraInput(next, canvas);
        expect(next.mode).toBe('hood');
    });

    it('is the near one for a first visit, an unknown value or a blocked storage', () => {
        expect(readCameraMode({ getItem: () => null })).toBe('near');
        expect(readCameraMode({ getItem: () => 'helicopter' })).toBe('near');
        expect(readCameraMode({ getItem: () => { throw new Error('blocked'); } })).toBe('near');
    });
});

describe('a drag on the picture', () => {
    it('turns the view with the pointer until it is let go', () => {
        seen();
        pointer('pointerdown', 1, 100, 100);
        // To the right: the scene follows the hand, the camera goes to the
        // car's right (-x)
        pointer('pointermove', 1, 300, 100);
        expect(seen().x).toBeLessThan(-6);
        // Another finger does not take over
        pointer('pointermove', 2, 900, 100);
        pointer('pointerup', 2, 900, 100);
        expect(seen(3).x).toBeLessThan(-6);
        pointer('pointerup', 1, 300, 100);
        expect(Math.abs(seen(4).x)).toBeLessThan(0.2);
        // Without a button held nothing moves
        pointer('pointermove', 1, 600, 100);
        expect(Math.abs(seen().x)).toBeLessThan(0.2);
    });

    it('does nothing in the menu', () => {
        seen();
        state.inMenu = true;
        pointer('pointerdown', 1, 100, 100);
        pointer('pointermove', 1, 300, 100);
        expect(Math.abs(seen().x)).toBeLessThan(1e-6);
    });
});
