import * as THREE from 'three';
import { paintById, type PaintId } from '../../shared/paints.js';
import type { ProfileId } from '../../shared/protocol.js';
import { state } from '../state.js';
import { Bulli, type CarType } from '../entities/Bulli.js';
import { sendToServer } from '../network/socket.js';
import { markPlayerReady } from '../network/websocket.js';
import { initSounds } from '../effects/sounds.js';
import { prepareCarSounds } from '../effects/carAudio.js';
import { assistProfileForDevice, type LocalVehicle } from '../vehicle/LocalVehicle.js';
import { chaseHeading, type ChaseCamera, type ChaseTarget } from '../camera/ChaseCamera.js';
import { roughness } from '../vehicle/groundFeel.js';
import { mapShopFronts } from '../vehicle/simWorldClient.js';
import { inputManager } from '../input/InputManager.js';
import type { ShowroomCamera } from '../camera/ShowroomCamera.js';
import { raceClient } from '../race/RaceClient.js';
import { waitForGameAssets } from './assetGate.js';
import { closeMenu } from './menu/menu.js';
import type { MenuChoice } from './menu/menuState.js';
import { applyMenuMode } from './roomMenu.js';
import { discoveryTracker } from './discoveryTracker.js';

// Extracted local session, vehicle swap, chase-camera target, and discovery
// trigger helpers so src/client/main.ts stays compact and easy to navigate.

const _chaseTarget: ChaseTarget = { position: new THREE.Vector3(), yaw: 0, speedRatio: 0, boost: false };
const _hood = { position: new THREE.Vector3(), orientation: new THREE.Quaternion() };
const _up = new THREE.Vector3();
// Height of the middle of a car's body (m)
const BODY_MIDDLE = 0.7;

/** Replaces the local vehicle body mesh & informs the server. */
export function switchLocalCar(carType: string): void {
    localStorage.setItem('bulli-car-type', carType);
    state.myCarType = carType;
    if (state.bulli && state.bulli.carType !== carType) {
        const previousPosition = state.bulli.group.position.clone();
        const previousAngle = state.bulli.angle;
        const visible = state.bulli.bodyGroup.visible;
        state.scene.remove(state.bulli.group);
        state.bulli.dispose();

        state.bulli = new Bulli(state.myColor ?? 0xD32F2F, true, carType as CarType);
        state.bulli.group.position.copy(previousPosition);
        state.bulli.angle = previousAngle;
        state.bulli.group.rotation.y = previousAngle;
        state.bulli.bodyGroup.visible = visible;
        state.bulli.createNametag(state.myName, true);
        state.scene.add(state.bulli.group);
    }
    sendToServer({ type: 'setCar', carType, profile: assistProfileForDevice() as ProfileId });
}

/** Repaints the local car in-place and tells the server. */
export function repaintLocalCar(paint: PaintId, showroom: ShowroomCamera | null): void {
    const hex = paintById(paint).hex;
    state.myColor = hex;
    state.bulli?.setPaint(hex);
    showroom?.invalidate();
    sendToServer({ type: 'setPaint', paint });
}

/** Handles DRIVE from the Main Menu: sounds, assets, map+mode switch, ready, camera transition. */
export async function startFromMenu(choice: MenuChoice, showroom: ShowroomCamera | null): Promise<void> {
    if (state.audioCtx?.state === 'suspended') await state.audioCtx.resume();
    // The engine's sound is computed while the last textures and car models finish streaming
    initSounds();
    await Promise.all([prepareCarSounds(choice.car as CarType), waitForGameAssets()]);

    state.myName = choice.name;
    sendToServer({ type: 'rename', name: choice.name });
    switchLocalCar(choice.car);
    applyMenuMode(choice.mode, choice.map);
    sendToServer({ type: 'ready' });
    markPlayerReady();
    state.inMenu = false;
    closeMenu();

    if (!showroom) {
        document.body.classList.remove('in-menu');
        return;
    }
    void showroom.startTransition(state.camera).then(() => document.body.classList.remove('in-menu'));
}

/** Updates chase camera framing for either a spectated racer or the local car. */
export function updateRaceCamera(
    chaseCamera: ChaseCamera,
    dt: number,
    vehicle: LocalVehicle,
    camera: THREE.PerspectiveCamera
): void {
    const { lookX, lookY } = inputManager.look;
    chaseCamera.lookStick(lookX, lookY);
    const spectate = raceClient.spectateTarget();
    if (spectate) {
        _chaseTarget.position.copy(spectate.position);
        _chaseTarget.position.y += spectate.airHeight;
        _chaseTarget.yaw = spectate.yaw;
        _chaseTarget.speedRatio = 0.5;
        _chaseTarget.boost = false;
        _chaseTarget.slipAngle = 0;
        _chaseTarget.airHeight = spectate.airHeight;
        _chaseTarget.reverse = false;
        _chaseTarget.rough = 0;
        _chaseTarget.hood = null;
        _chaseTarget.world = vehicle.world;
        _chaseTarget.fronts = mapShopFronts();
        if (chaseCamera.update(dt, camera, _chaseTarget, state.cameraSnapPending)) state.cameraSnapPending = false;
        return;
    }
    const s = vehicle.car.state;
    const u = vehicle.forwardSpeed;
    const look = vehicle.look;
    // The middle of the body, moved down to the ground: it does not swing
    // around when the car rolls over
    _up.set(0, BODY_MIDDLE, 0).applyQuaternion(look.orientation);
    _chaseTarget.position.copy(look.position).add(_up);
    _chaseTarget.position.y -= BODY_MIDDLE;
    _chaseTarget.yaw = state.cameraSnapPending
        ? look.yaw
        : chaseHeading(_chaseTarget.yaw, look.yaw, s.vx, s.vz, look.airHeight, _up.y / BODY_MIDDLE);
    _chaseTarget.speedRatio = Math.min(1, Math.abs(u) / Math.max(1, vehicle.car.params.topSpeed));
    _chaseTarget.boost = s.boosting || vehicle.car.mods.turbo;
    _chaseTarget.slipAngle = vehicle.slipAngle;
    _chaseTarget.airHeight = look.airHeight;
    _chaseTarget.reverse = u < -1.5;
    _chaseTarget.rough = roughness(vehicle.car.wheels, Math.abs(u));
    _chaseTarget.world = vehicle.world;
    _chaseTarget.fronts = mapShopFronts();
    // Lying on its side or roof the car is better seen from outside
    const model = state.bulli?.model;
    if (model && _up.y > BODY_MIDDLE * 0.4) {
        model.hoodPoint(_hood.position);
        _hood.orientation.copy(look.orientation);
        _chaseTarget.hood = _hood;
    } else {
        _chaseTarget.hood = null;
    }
    if (chaseCamera.update(dt, camera, _chaseTarget, state.cameraSnapPending)) {
        state.cameraSnapPending = false;
    }
}

/** Evaluates horn & per-frame movement triggers against the active map's discoveries. */
export function pollLocalHornForDiscovery(): void {
    if (!state.bulli || !state.inputs.f || state.dead || state.isModalOpen || state.inMenu) return;
    const pos = state.bulli.group.position;
    discoveryTracker.onHorn(pos.x, pos.z);
}

export function stepDiscoveriesForLocalCar(dt: number, vehicle: LocalVehicle | undefined): void {
    if (!state.bulli || state.inMenu || state.dead) return;
    const pos = state.bulli.group.position;
    // LocalVehicle exposes true sim velocity in m/s; fallback converts bulli.speed (m/tick)
    const speedMs = vehicle
        ? Math.hypot(vehicle.car.state.vx, vehicle.car.state.vz)
        : Math.abs(state.bulli.speed) * 60;
    const airborne = (vehicle?.airHeight ?? 0) > 0.35;
    discoveryTracker.update({ x: pos.x, z: pos.z, speedMs, airborne, dt });
}
