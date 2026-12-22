import * as THREE from 'three';
import { cycleCamera } from '../camera/cameraInput.js';
import { kickActiveChaseCamera } from '../camera/ChaseCamera.js';
import type { Bulli } from '../entities/Bulli.js';
import { playCarEvents } from '../effects/carAudio.js';
import { playBoostPadSound, playDriftKickSound } from '../effects/sounds.js';
import { spawnBoostPadBurst, spawnDriftSparks, spawnParticles } from '../effects/particles.js';
import { CarEffects, impactSparks, type EffectCar } from '../effects/tyreEffects.js';
import { gameHooks } from '../game/hooks.js';
import { createPadState, findStandardPad, readPad } from '../input/gamepad.js';
import { inputManager } from '../input/InputManager.js';
import { state } from '../state.js';
import { isWebGLContextLost } from '../ui/contextLoss.js';
import { showInteractionPrompt } from '../ui/hud.js';
import { LocalVehicle } from './LocalVehicle.js';
import { netDriver } from '../net/netDriver.js';
import { forEachRemoteCar } from '../net/remotes.js';
import { POWERUP_TYPE_IDS } from '../../shared/party/rules.js';
import { TICK_RATE } from '../../shared/net/constants.js';
import { DRIFT_BONUS } from '../../shared/sim/vehicle.js';
import { currentSimWorld } from './simWorldClient.js';

// The frame of the local car on the v2 physics (docs/phase-1a-design.md,
// 12.3): gamepad poll, fixed-step ticks, pose, sounds and particles from
// the sim events. Online the ticks run through the prediction
// (net/netDriver.ts), which also sends the inputs.

// Wall hits harder than these (m/s) play a sound / throw sparks (section 7.3)
const WALL_SPARKS_FROM = 4;
const CAR_SPARKS_FROM = 3;
// A kerb nudges the camera (m), at most once in this time (s)
const KERB_SHAKE = 0.016;
const KERB_SHAKE_PAUSE_S = 0.4;

const pad = createPadState();
let touchUiQuery: MediaQueryList | null = null;

function touchUiActive(): boolean {
    if (!touchUiQuery && typeof window.matchMedia === 'function') {
        // The same query that shows #mobile-controls (style.css)
        touchUiQuery = window.matchMedia('(max-width: 768px), (pointer: coarse)');
    }
    return touchUiQuery?.matches ?? false;
}

function pollGamepad(): void {
    const pads = typeof navigator.getGamepads === 'function' ? navigator.getGamepads() : null;
    const found = findStandardPad(pads);
    inputManager.setPad(found ? readPad(found, pad) : null);
}

inputManager.onAction = (action) => {
    // Not in the menu: its LB/RB change the car, X nothing
    if (state.isModalOpen || state.inMenu || state.dead) return;
    if (action === 'shoot') state.inputs.e = true;
    else if (action === 'honk') state.inputs.f = true;
    else cycleCamera();
};

export function driveLocalCar(car: Bulli, dt: number): void {
    // The sandbox brings its own world (game/hooks.ts)
    const world = gameHooks.world ?? currentSimWorld();
    const online = !gameHooks.world && netDriver.prediction !== null;
    if (!car.vehicle) {
        car.vehicle = LocalVehicle.forHost(car, world);
        if (online) {
            car.vehicle.net = netDriver;
            netDriver.bindCar(car.vehicle.car);
        }
    }
    const vehicle = car.vehicle;
    vehicle.world = world;

    if (online) {
        // Online the client keeps ticking with stop inputs while frozen
        // (docs/phase-1b-design.md, 5.4); dead, the car is just not in the sim
        inputManager.touchUi = touchUiActive();
        pollGamepad();
        vehicle.update(dt, car, performance.now());
        if (netDriver.cameraSnap) {
            netDriver.cameraSnap = false;
            state.cameraSnapPending = true;
        }
        showPowerupWindows(car);
    } else {
        // Frozen while a modal is open, while dead and
        // while the GL context is gone; the powerup timers keep running
        if (state.isModalOpen || state.dead || isWebGLContextLost()) {
            vehicle.loop.reset();
            vehicle.countPowerups(car, dt);
            effects.stop();
            return;
        }
        inputManager.touchUi = touchUiActive();
        pollGamepad();
        vehicle.update(dt, car, performance.now());
    }

    // Mirror of the drive axes for the engine sound, the HUD and the e2e hook
    const axes = inputManager.lastAxes;
    state.inputs.throttle = axes.throttle - axes.brake;
    state.inputs.steer = axes.steer;

    car.handleActions();
    playEventEffects(vehicle, dt);
    updateOwnEffects(car, vehicle, dt);
    vehicle.endFrame();
}

// Online the prediction also ticks between frames: a slow renderer (a
// weak phone, software WebGL) must not delay the inputs to the server
// (docs/phase-1b-design.md, 20.2)
let pumpTimer = 0;
export function startNetPump(): void {
    if (pumpTimer) return;
    const pump = () => {
        const car = state.bulli as Bulli | null;
        const vehicle = car?.vehicle;
        if (car && vehicle?.net) vehicle.pumpNet(car, performance.now());
        pumpTimer = window.setTimeout(pump, 4);
    };
    pumpTimer = window.setTimeout(pump, 4);
}

// The HUD's powerup bars and the shield bubble from the server's windows
function showPowerupWindows(car: Bulli): void {
    const tick = netDriver.tick;
    for (const type of POWERUP_TYPE_IDS) {
        const window = netDriver.windows[type];
        const active = tick >= 0 && window.start <= tick && tick < window.end;
        car.powerups[type].active = active;
        car.powerups[type].timer = active ? (window.end - tick) / TICK_RATE : 0;
    }
    state.respawnShield = netDriver.respawnShieldNow;
}

let lastDriftTier: 1 | 2 | 3 = 1;

// What the own car throws up (effects/tyreEffects.ts), and where on the
// body it last touched a wall (along, to the left), for grinding along it
const effects = new CarEffects();
const effectCar: EffectCar = {
    model: null!, look: null!, wheels: [], wheelRadius: 0.35, vx: 0, vz: 0, throttle: 0, boosting: false
};
const wallAt = { along: 0, side: 0 };
const sparkAt = new THREE.Vector3();
const nearest = { distance: Infinity, x: 0, z: 0 };
let grindDue = 0;
let driftSparksDue = 0;

function updateOwnEffects(car: Bulli, vehicle: LocalVehicle, dt: number): void {
    const { look, events: ev, world } = vehicle;
    const s = vehicle.car.state;
    if (state.dead || !car.bodyGroup.visible) {
        effects.stop();
        return;
    }
    effectCar.model = car.model;
    effectCar.look = look;
    effectCar.wheels = vehicle.car.wheels;
    effectCar.wheelRadius = vehicle.car.params.wheelRadius;
    effectCar.vx = s.vx;
    effectCar.vz = s.vz;
    effectCar.throttle = s.gear === 0 ? vehicle.car.input.brake / 255 : vehicle.car.input.throttle / 255;
    effectCar.boosting = s.boosting || car.powerups.speed.active;
    effects.update(dt, effectCar, world, car.powerups.ghost.active ? 0 : 1);
    if (ev.landedImpact > 2.5) effects.land(ev.landedImpact, effectCar);
    effects.scrape(dt, ev.scrape, effectCar, world);

    const fx = Math.sin(look.yaw), fz = Math.cos(look.yaw);
    const x = look.position.x, z = look.position.z, speed = Math.hypot(s.vx, s.vz);
    if (ev.wallImpact > 0.2) {
        const dx = ev.wallX - s.x, dz = ev.wallZ - s.z;
        wallAt.along = dx * fx + dz * fz;
        wallAt.side = dx * fz - dz * fx;
        if (ev.wallImpact > WALL_SPARKS_FROM) {
            impactSparks(ev.wallX, look.position.y + 0.7, ev.wallZ, s.vx, s.vz, ev.wallImpact, world);
        }
    }
    // Along a wall
    if (s.wallTicks < 2 && speed > 4) {
        grindDue += dt * Math.min(30, speed * 1.6);
        if (grindDue >= 1) {
            grindDue = Math.min(1, grindDue - 1);
            const along = wallAt.along + (Math.random() - 0.5) * 0.8;
            impactSparks(x + fx * along + fz * wallAt.side, look.position.y + 0.55 + Math.random() * 0.4,
                z + fz * along - fx * wallAt.side, s.vx, s.vz, 0, world);
        }
    }
    if (ev.carImpact > CAR_SPARKS_FROM) {
        // At the side of the car it hit
        nearest.distance = 8;
        forEachRemoteCar(other => {
            const d = Math.hypot(other.look.position.x - x, other.look.position.z - z);
            if (d < nearest.distance) {
                nearest.distance = d;
                nearest.x = other.look.position.x;
                nearest.z = other.look.position.z;
            }
        });
        const half = nearest.distance < 8 ? 0.5 : 0;
        impactSparks(x + (nearest.x - x) * half, look.position.y + 0.7, z + (nearest.z - z) * half, s.vx, s.vz, ev.carImpact, world);
    }
    if (s.driftTicks > 0 && s.grounded && ev.driftTier !== 0) {
        // The charge of the drift at the rear wheels
        driftSparksDue += dt * 10 * ev.driftTier;
        for (let n = 0; driftSparksDue >= 1 && n < 2; n++) {
            driftSparksDue--;
            car.model.contactPoint(2 + (n + vehicle.ticks) % 2, sparkAt);
            spawnDriftSparks(sparkAt.x, sparkAt.y, sparkAt.z, look.yaw, ev.driftTier);
        }
    }
}

let sinceKerbShake = Infinity;

function playEventEffects(vehicle: LocalVehicle, dt: number): void {
    const ev = vehicle.events;
    const s = vehicle.car.state;
    const fx = Math.sin(s.yaw), fz = Math.cos(s.yaw);

    playCarEvents(vehicle);
    // The camera feels hits and hard landings
    const blow = Math.max(ev.wallImpact, ev.carImpact);
    if (blow > 2) kickActiveChaseCamera(Math.min(0.14, blow * 0.009));
    if (ev.landedImpact > 3) kickActiveChaseCamera(Math.min(0.14, ev.landedImpact * 0.012));
    sinceKerbShake += dt;
    if (ev.kerb > 0.5 && sinceKerbShake > KERB_SHAKE_PAUSE_S) {
        kickActiveChaseCamera(KERB_SHAKE * Math.min(1, ev.kerb / 3));
        sinceKerbShake = 0;
    }
    if (ev.boostStarted) {
        kickActiveChaseCamera(0.06, 2.5);
    }
    if (ev.boostPadTriggered) {
        spawnBoostPadBurst(s.x, s.y, s.z, s.yaw);
        playBoostPadSound();
        kickActiveChaseCamera(0.14, 5.5);
    }
    // The tier the drift had reached before it ended with a kick
    if (ev.driftTier !== 0) lastDriftTier = ev.driftTier;
    if (ev.driftKick > 0) {
        playDriftKickSound(lastDriftTier);
        kickActiveChaseCamera(0.02 + lastDriftTier * 0.02, 1 + lastDriftTier * 0.8);
        const exhaustX = s.x - fx * 2.1, exhaustZ = s.z - fz * 2.1;
        spawnParticles(exhaustX, s.y + 0.45, exhaustZ, lastDriftTier === 3 ? 0xE879F9 : 0xFF8800, 6 + lastDriftTier * 4, 0.35, 1.2, 0.4);
    }
    if (ev.reset) state.cameraSnapPending = true;
    if (vehicle.hintChanged && vehicle.resetHint) {
        showInteractionPrompt(inputManager.touchUi ? 'HOLD RESET BUTTON' : 'HOLD R TO RESET');
    }
}
