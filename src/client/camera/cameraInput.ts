import { state } from '../state.js';
import type { ChaseCamera } from './ChaseCamera.js';
import { CAMERA_MODES, type CameraMode } from './cameraModes.js';

// The player's hand on the camera: V, the gamepad's Y or the touch button
// changes the view (remembered in this browser), a drag on the picture
// looks around. The right stick comes in through the input manager
// (ui/gameSession.ts).

const STORAGE_KEY = 'bulli-camera';
// Radians per CSS pixel
const DRAG_YAW = 0.006;
const DRAG_PITCH = 0.004;

let camera: ChaseCamera | null = null;

export function readCameraMode(storage: Pick<Storage, 'getItem'>): CameraMode {
    try {
        const saved = storage.getItem(STORAGE_KEY);
        return CAMERA_MODES.find(mode => mode === saved) ?? 'near';
    } catch {
        return 'near';
    }
}

/** The next view of the car (V). */
export function cycleCamera(): void {
    if (!camera) return;
    const mode = camera.cycleMode();
    try {
        localStorage.setItem(STORAGE_KEY, mode);
    } catch { /* private mode: the view holds for this visit */ }
}

/** Takes the saved view and listens for drags on the canvas and the touch button. */
export function initCameraInput(chase: ChaseCamera, canvas: HTMLElement): void {
    camera = chase;
    chase.mode = readCameraMode(localStorage);

    let pointer: number | null = null;
    let x = 0, y = 0;
    canvas.addEventListener('pointerdown', event => {
        if (pointer !== null || state.inMenu || state.isModalOpen) return;
        pointer = event.pointerId;
        x = event.clientX;
        y = event.clientY;
        canvas.setPointerCapture?.(event.pointerId);
    });
    canvas.addEventListener('pointermove', event => {
        if (event.pointerId !== pointer) return;
        chase.lookBy((event.clientX - x) * DRAG_YAW, (event.clientY - y) * DRAG_PITCH);
        x = event.clientX;
        y = event.clientY;
    });
    const release = (event: PointerEvent) => {
        if (event.pointerId !== pointer) return;
        pointer = null;
        chase.lookRelease();
    };
    canvas.addEventListener('pointerup', release);
    canvas.addEventListener('pointercancel', release);
    canvas.addEventListener('lostpointercapture', release);
    // The right button looks around too
    canvas.addEventListener('contextmenu', event => event.preventDefault());

    document.getElementById('btn-camera')?.addEventListener('click', () => {
        if (!state.isModalOpen) cycleCamera();
    });
}
