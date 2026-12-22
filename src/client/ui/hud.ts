import { state } from '../state.js';
import {
    carSpeedToKmh, gearLabel, revFill, REV_RED_FROM, speedoFill, SPEEDO_SCALE_MAX_KMH, SPEEDO_TICK_INTERVALS
} from './speedoScale.js';
import { HudFocus } from './hudFocus.js';
import { SIM_TUNING } from '../../shared/sim/constants.js';
import type { LocalVehicle } from '../vehicle/LocalVehicle.js';
import { redlineOf } from '../vehicle/redline.js';

// Hitmarker
let hitmarkerEl: HTMLElement | null = null;
let hitmarkerTimeout: number = 0;
let scoreDisplay: HTMLElement | null = null;
let lastScore = Number.NaN;
let interactionPrompt: HTMLElement | null = null;
let interactionPromptTimeout = 0;


export function showHitmarker() {
    if (!hitmarkerEl) {
        hitmarkerEl = document.getElementById('hitmarker');
    }
    if (!hitmarkerEl) {
        hitmarkerEl = document.createElement('div');
        hitmarkerEl.id = 'hitmarker';
        document.body.appendChild(hitmarkerEl);
    }
    hitmarkerEl.classList.add('visible');
    clearTimeout(hitmarkerTimeout);
    hitmarkerTimeout = window.setTimeout(() => {
        hitmarkerEl?.classList.remove('visible');
    }, 200);
}

// Killfeed
let killfeedContainer: HTMLElement | null = null;

export function addKillfeedEntry(killer: string, victim: string) {
    if (!killfeedContainer) {
        killfeedContainer = document.getElementById('killfeed');
        if (!killfeedContainer) {
            killfeedContainer = document.createElement('div');
            killfeedContainer.id = 'killfeed';
            document.body.appendChild(killfeedContainer);
        }
    }

    const entry = document.createElement('div');
    entry.className = 'killfeed-entry';

    const killerSpan = document.createElement('span');
    killerSpan.className = 'kf-killer';
    killerSpan.textContent = killer;

    const actionSpan = document.createElement('span');
    actionSpan.className = 'kf-action';
    actionSpan.textContent = ' eliminated ';

    const victimSpan = document.createElement('span');
    victimSpan.className = 'kf-victim';
    victimSpan.textContent = victim;

    entry.appendChild(killerSpan);
    entry.appendChild(actionSpan);
    entry.appendChild(victimSpan);
    killfeedContainer.prepend(entry);

    // Trigger animation
    requestAnimationFrame(() => entry.classList.add('visible'));

    // Remove after 5 seconds
    setTimeout(() => {
        entry.classList.add('fading');
        setTimeout(() => entry.remove(), 500);
    }, 5000);

    // Limit to 5 entries
    while (killfeedContainer.children.length > 5) {
        killfeedContainer.lastChild?.remove();
    }
}

export function updateScoreUI() {
    if (!scoreDisplay) scoreDisplay = document.getElementById('score-display');
    if (!scoreDisplay || state.score === lastScore) return;
    lastScore = state.score;
    const score = state.score.toString();
    scoreDisplay.innerText = score;
    scoreDisplay.setAttribute('aria-label', `Score: ${score}`);
}

export function showInteractionPrompt(text: string) {
    if (!interactionPrompt) interactionPrompt = document.getElementById('interaction-prompt');
    if (!interactionPrompt) return;

    if (interactionPrompt.innerText !== text) interactionPrompt.innerText = text;
    interactionPrompt.classList.remove('hidden');
    clearTimeout(interactionPromptTimeout);
    interactionPromptTimeout = window.setTimeout(() => {
        interactionPrompt?.classList.add('hidden');
        interactionPromptTimeout = 0;
    }, 3000);
}

const POWERUP_KEYS = ['speed', 'size', 'shield', 'magnet', 'ghost'] as const;
const POWERUP_UI_INTERVAL_MS = 100;
const POWERUP_COLOR_CSS: Record<(typeof POWERUP_KEYS)[number], string> = {
    speed: '#ffd700',
    size: '#ff1493',
    shield: '#00bfff',
    magnet: '#ff6600',
    ghost: '#9966ff'
};
const POWERUP_ICON_IDS: Record<(typeof POWERUP_KEYS)[number], string> = {
    speed: 'icon-speed',
    size: 'icon-grow',
    shield: 'icon-shield',
    magnet: 'icon-magnet',
    ghost: 'icon-ghost'
};


interface PowerupIndicator {
    element: HTMLElement;
    fill: HTMLElement;
    lastScale: number;
}

let powerupPanel: HTMLElement | null = null;
let lastPowerupUpdate = -Infinity;
let lastPowerupSignature = -1;
const powerupIndicators = new Map<(typeof POWERUP_KEYS)[number], PowerupIndicator>();

export function updatePowerupsUI() {
    if (!powerupPanel) powerupPanel = document.getElementById('powerup-panel');
    if (!powerupPanel || !state.bulli) return;

    let signature = 0;
    for (let i = 0; i < POWERUP_KEYS.length; i++) {
        if (state.bulli.powerups[POWERUP_KEYS[i]].active) signature |= 1 << i;
    }
    const now = performance.now();
    if (signature === lastPowerupSignature && now - lastPowerupUpdate < POWERUP_UI_INTERVAL_MS) return;
    lastPowerupSignature = signature;
    lastPowerupUpdate = now;

    for (const type of POWERUP_KEYS) {
        const powerup = state.bulli.powerups[type];
        let indicator = powerupIndicators.get(type);
        if (!powerup.active) {
            if (indicator) {
                indicator.element.remove();
                powerupIndicators.delete(type);
            }
            continue;
        }

        if (!indicator) {
            const element = document.createElement('div');
            element.className = 'powerup-indicator';
            element.dataset.type = type;

            const barBg = document.createElement('div');
            barBg.className = 'powerup-bar-bg';
            const fill = document.createElement('div');
            fill.className = 'powerup-bar-fill';
            fill.style.backgroundColor = POWERUP_COLOR_CSS[type];
            barBg.appendChild(fill);
            element.appendChild(createPowerupIcon(type));
            element.appendChild(barBg);
            powerupPanel.appendChild(element);
            indicator = { element, fill, lastScale: -1 };
            powerupIndicators.set(type, indicator);
        }

        const maxTime = type === 'shield' || type === 'ghost' ? 8 : 5;
        const scale = Math.max(0, powerup.timer / maxTime);
        if (scale !== indicator.lastScale) {
            indicator.fill.style.transform = `scaleX(${scale})`;
            indicator.lastScale = scale;
        }
    }
}

// Speedometer: the speed on the outer arc, the engine's revs on the inner
// one with its red end, the gear below the number
const SPEEDO_REDRAW_INTERVAL_MS = 1000 / 30;
const SPEEDO_START_ANGLE = 0.75 * Math.PI;
const SPEEDO_END_ANGLE = 2.25 * Math.PI;
// CSS pixels; the canvas has as many of its own per one as the screen
const SPEEDO_SIZE = 140;
const SPEEDO_RADIUS = SPEEDO_SIZE / 2 - 10;
const REV_RADIUS = SPEEDO_RADIUS - 13;
const REV_COLOR = 'rgba(255, 248, 231, 0.85)';
const REV_RED = '#FF5A4D';
let speedoCanvas: HTMLCanvasElement | null = null;
let speedoCtx: CanvasRenderingContext2D | null = null;
let speedoValue: HTMLElement | null = null;
let speedoGear: HTMLElement | null = null;
let speedoTurbo: HTMLElement | null = null;
let speedoStaticLayer: HTMLCanvasElement | null = null;
let speedoNormalGradient: CanvasGradient | null = null;
let speedoTurboGradient: CanvasGradient | null = null;
let lastSpeedoRedraw = -Infinity;
let lastDisplayedKmh = -1;
let lastDisplayedGear = -1;
let lastTurboActive: boolean | null = null;
let lastTurboLabel = '';

function initSpeedoRefs() {
    speedoCanvas = document.getElementById('speedo-canvas') as HTMLCanvasElement | null;
    speedoCtx = speedoCanvas?.getContext('2d') || null;
    speedoValue = document.getElementById('speedo-value');
    speedoGear = document.getElementById('speedo-gear');
    speedoTurbo = document.getElementById('speedo-turbo');
}

// An arc of the dial between two shares of its sweep
function dialArc(ctx: CanvasRenderingContext2D, radius: number, from: number, to: number, width: number, style: string | CanvasGradient, cap: CanvasLineCap): void {
    const sweep = SPEEDO_END_ANGLE - SPEEDO_START_ANGLE;
    ctx.beginPath();
    ctx.arc(SPEEDO_SIZE / 2, SPEEDO_SIZE / 2, radius, SPEEDO_START_ANGLE + from * sweep, SPEEDO_START_ANGLE + to * sweep);
    ctx.strokeStyle = style;
    ctx.lineWidth = width;
    ctx.lineCap = cap;
    ctx.stroke();
}

function rebuildSpeedoStaticLayer(scale: number) {
    if (!speedoCanvas || !speedoCtx) return;
    speedoCanvas.width = speedoCanvas.height = Math.round(SPEEDO_SIZE * scale);
    speedoCtx.setTransform(scale, 0, 0, scale, 0, 0);
    speedoStaticLayer = document.createElement('canvas');
    speedoStaticLayer.width = speedoCanvas.width;
    speedoStaticLayer.height = speedoCanvas.height;
    const ctx = speedoStaticLayer.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(scale, 0, 0, scale, 0, 0);

    dialArc(ctx, SPEEDO_RADIUS, 0, 1, 6, 'rgba(255, 255, 255, 0.1)', 'round');
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.2)';
    ctx.lineWidth = 1.5;
    for (let i = 0; i <= SPEEDO_TICK_INTERVALS; i++) {
        const angle = SPEEDO_START_ANGLE + (i / SPEEDO_TICK_INTERVALS) * (SPEEDO_END_ANGLE - SPEEDO_START_ANGLE);
        const c = SPEEDO_SIZE / 2;
        ctx.beginPath();
        ctx.moveTo(c + Math.cos(angle) * (SPEEDO_RADIUS - 9), c + Math.sin(angle) * (SPEEDO_RADIUS - 9));
        ctx.lineTo(c + Math.cos(angle) * (SPEEDO_RADIUS - 4), c + Math.sin(angle) * (SPEEDO_RADIUS - 4));
        ctx.stroke();
    }
    dialArc(ctx, REV_RADIUS, 0, REV_RED_FROM, 4, 'rgba(255, 255, 255, 0.1)', 'butt');
    dialArc(ctx, REV_RADIUS, REV_RED_FROM + 0.008, 1, 4, 'rgba(255, 90, 77, 0.38)', 'butt');

    speedoNormalGradient = speedoCtx.createLinearGradient(0, SPEEDO_SIZE, SPEEDO_SIZE, 0);
    speedoNormalGradient.addColorStop(0, '#F5A623');
    speedoNormalGradient.addColorStop(0.7, '#E84545');
    speedoNormalGradient.addColorStop(1, '#D63031');
    speedoTurboGradient = speedoCtx.createLinearGradient(0, SPEEDO_SIZE, SPEEDO_SIZE, 0);
    speedoTurboGradient.addColorStop(0, '#FFD54F');
    speedoTurboGradient.addColorStop(1, '#E84545');
}

export function updateSpeedometer() {
    if (!state.bulli) return;
    if (!speedoCanvas) initSpeedoRefs();
    if (!speedoCtx || !speedoCanvas || !speedoValue || !speedoTurbo) return;

    const vehicle = state.bulli.vehicle;
    // 1 u = 1 m, so this is the real speed (see src/shared/constants.ts)
    const kmh = Math.round(carSpeedToKmh(state.bulli.speed));
    // v2: the drift boost lights the dial like the Turbo powerup
    const boosting = !!vehicle?.car.state.boosting;
    const turboActive = state.bulli.powerups.speed.active || boosting;
    if (kmh !== lastDisplayedKmh) {
        speedoValue.innerText = kmh.toString();
        lastDisplayedKmh = kmh;
    }
    const gear = vehicle?.car.state.gear ?? 1;
    if (speedoGear && gear !== lastDisplayedGear) {
        speedoGear.textContent = gearLabel(gear);
        lastDisplayedGear = gear;
    }
    const turboLabel = boosting && !state.bulli.powerups.speed.active ? 'BOOST' : 'TURBO';
    if (turboLabel !== lastTurboLabel) {
        speedoTurbo.innerText = turboLabel;
        lastTurboLabel = turboLabel;
    }
    if (turboActive !== lastTurboActive) {
        speedoTurbo.classList.toggle('hidden', !turboActive);
        lastTurboActive = turboActive;
    }

    const now = performance.now();
    if (now - lastSpeedoRedraw < SPEEDO_REDRAW_INTERVAL_MS) return;
    lastSpeedoRedraw = now;

    const scale = Math.min(3, Math.max(1, window.devicePixelRatio || 1));
    if (!speedoStaticLayer || speedoStaticLayer.width !== Math.round(SPEEDO_SIZE * scale)) rebuildSpeedoStaticLayer(scale);
    speedoCtx.clearRect(0, 0, SPEEDO_SIZE, SPEEDO_SIZE);
    if (speedoStaticLayer) speedoCtx.drawImage(speedoStaticLayer, 0, 0, SPEEDO_SIZE, SPEEDO_SIZE);
    const speed = speedoFill(kmh, SPEEDO_SCALE_MAX_KMH);
    if (speed > 0.005) dialArc(speedoCtx, SPEEDO_RADIUS, 0, speed, 6, turboActive ? speedoTurboGradient! : speedoNormalGradient!, 'round');
    if (!vehicle) return;
    const revs = revFill(vehicle.car.state.rpm, redlineOf(state.bulli.carType, vehicle.car.params));
    if (revs > 0.005) dialArc(speedoCtx, REV_RADIUS, 0, revs, 4, revs > REV_RED_FROM ? REV_RED : REV_COLOR, 'butt');
}

// v2 physics: boost meter (bar on desktop and phones, ring around the
// touch BOOST button) and the drift light
let driveMeter: HTMLElement | null = null;
let boostFill: HTMLElement | null = null;
let boostButton: HTMLElement | null = null;
let lastBoostPercent = -1;
let lastDriveFlags = -1;
// Phones: speed, gear and revs over the boost bar, in place of the dial
let phoneSpeed: HTMLElement | null = null;
let phoneGear: HTMLElement | null = null;
let phoneRevs: HTMLElement | null = null;
let lastPhoneKmh = -1;
let lastPhoneGear = -1;
let lastPhoneRevs = -1;

const focus = new HudFocus();

export function updateDriveHud(vehicle: LocalVehicle) {
    if (!driveMeter) {
        driveMeter = document.getElementById('drive-meter');
        boostFill = document.getElementById('boost-meter-fill');
        boostButton = document.getElementById('btn-boost');
        phoneSpeed = document.getElementById('phone-speed');
        phoneGear = document.getElementById('phone-gear');
        phoneRevs = document.getElementById('phone-revs-fill');
    }
    if (!driveMeter) return;
    const s = vehicle.car.state;
    updatePhoneGauge(vehicle);
    if (state.bulli && focus.update(carSpeedToKmh(state.bulli.speed), performance.now())) {
        document.body.classList.toggle('hud-rolling', focus.rolling);
    }
    const percent = Math.round(s.boostMeter * 100);
    if (percent !== lastBoostPercent) {
        lastBoostPercent = percent;
        const value = percent.toString();
        if (boostFill) boostFill.style.transform = `scaleX(${s.boostMeter})`;
        driveMeter.setAttribute('aria-valuenow', value);
        boostButton?.style.setProperty('--boost', s.boostMeter.toFixed(2));
    }
    const flags = (s.driftTicks > 0 ? 1 : 0) | (s.boosting ? 2 : 0) | (s.boostMeter < SIM_TUNING.BOOST_MIN ? 4 : 0);
    if (flags !== lastDriveFlags) {
        lastDriveFlags = flags;
        driveMeter.classList.toggle('drifting', (flags & 1) !== 0);
        driveMeter.classList.toggle('boosting', (flags & 2) !== 0);
        boostButton?.classList.toggle('empty', (flags & 4) !== 0 && (flags & 2) === 0);
    }
}

function updatePhoneGauge(vehicle: LocalVehicle): void {
    if (!phoneSpeed || !phoneGear || !phoneRevs || !state.bulli) return;
    const { state: s, params } = vehicle.car;
    const kmh = Math.round(carSpeedToKmh(state.bulli.speed));
    if (kmh !== lastPhoneKmh) phoneSpeed.textContent = String(lastPhoneKmh = kmh);
    if (s.gear !== lastPhoneGear) phoneGear.textContent = gearLabel(lastPhoneGear = s.gear);
    // In steps a phone can show
    const revs = Math.round(revFill(s.rpm, redlineOf(state.bulli.carType, params)) * 100) / 100;
    if (revs !== lastPhoneRevs) {
        phoneRevs.style.transform = `scaleX(${lastPhoneRevs = revs})`;
        phoneRevs.classList.toggle('red', revs > REV_RED_FROM);
    }
}

function createPowerupIcon(type: string): SVGSVGElement {
    const iconId = POWERUP_ICON_IDS[type as keyof typeof POWERUP_ICON_IDS] || 'icon-shield';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    svg.classList.add('ui-icon', 'powerup-icon');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    use.setAttribute('href', `#${iconId}`);
    svg.appendChild(use);
    return svg;
}


// The touch reset button (held: reset onto the road); off while dead
let resetButton: HTMLButtonElement | null = null;

export function updateResetControl(enabled: boolean) {
    if (!resetButton) resetButton = document.getElementById('btn-reset') as HTMLButtonElement | null;
    if (resetButton && resetButton.disabled === enabled) resetButton.disabled = !enabled;
}

// Health bar
const HEALTH_GRADIENTS = [
    'linear-gradient(90deg, #A91515, #D63031)',
    'linear-gradient(90deg, #D83B3B, #F05A4F)',
    'linear-gradient(90deg, #E84545, #FF6F61)'
] as const;
let healthFill: HTMLElement | null = null;
let healthText: HTMLElement | null = null;
let healthMeter: HTMLElement | null = null;
let lastHealth = Number.NaN;

export function updateHealthBar() {
    if (!healthFill) healthFill = document.getElementById('health-bar-fill');
    if (!healthText) healthText = document.getElementById('health-bar-text');
    if (!healthMeter) healthMeter = document.getElementById('health-bar-container');
    if (!healthFill || !healthText || !healthMeter) return;

    const hp = Math.max(0, Math.min(100, state.health));
    if (hp === lastHealth) return;
    lastHealth = hp;
    const value = hp.toString();
    healthFill.style.width = `${hp}%`;
    healthText.innerText = value;
    healthMeter.setAttribute('aria-valuenow', value);
    healthMeter.setAttribute('aria-valuetext', `${value} percent health`);
    healthFill.style.background = HEALTH_GRADIENTS[hp > 50 ? 2 : hp > 25 ? 1 : 0];
}
