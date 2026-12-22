import { COMBO_GAP_TICKS, ComboTracker, type ComboOther } from '../../shared/activities/combo.js';
import type { ActivityDef } from '../../shared/activities/schema.js';
import { ActivityTracker, compileActivities, type ActivityAttempt, type ActivityResult } from '../../shared/activities/tracker.js';
import { heightAt } from '../../shared/map/heightfield.js';
import type { MapData } from '../../shared/map/mapData.js';
import { DEFAULT_MAP_ID, isMapId } from '../../shared/map/registry.js';
import type { PaintId } from '../../shared/paints.js';
import type { ActivityRecord, RoomKind } from '../../shared/protocol.js';
import { spawnParticles } from '../effects/particles.js';
import type { Bulli } from '../entities/Bulli.js';
import { playCollectSound, playDiscoveryChime } from '../effects/sounds.js';
import { gameHooks } from '../game/hooks.js';
import { lightingTier } from '../render/lighting.js';
import { state } from '../state.js';
import { setRadarLayer } from '../ui/minimap.js';
import type { LocalVehicle } from '../vehicle/LocalVehicle.js';
import type { GltfCarBody } from '../vehicle/GltfCarBody.js';
import { ActivityHud } from './hud.js';
import { ActivityMarkers, type MarkerCar } from './markers.js';
import { activityRadarLayer, radarGoal } from './radar.js';
import {
    activitySession, activitySessionChanged, nearestStart, onActivitySession, paintPicker, trackActivity
} from './session.js';
import { activityStore, type Gain } from './store.js';

// The open world activities on the client (docs/sim-v3-design.md, 4): runs
// the shared rules on the own predicted car after every tick, enters what
// comes out into the store and shows it. The rest of the game knows three
// calls (map mounted, room entered, record announced) and the two hooks of
// game/hooks.ts; outside Free Roam all of it is off.

// How often the next goal is looked for (s), and how far away it may be (m)
const TARGET_S = 0.4;
const TARGET_REACH = 320;
// A drift zone or a trap passed by without trying is not worth a card
const PASSED_BY = 0.15;

const NO_POSITION = { x: 0, z: 0 };

let hud: ActivityHud | null = null;
let map: MapData | null = null;
let markers: ActivityMarkers | null = null;
let tracker: ActivityTracker | null = null;
let driving = false;
let targetWait = 0;
const markerCar: MarkerCar = { x: 0, y: 0, z: 0, vx: 0, vz: 0 };

const others: ComboOther[] = [];
let otherCount = 0;

let boardBody: GltfCarBody | null = null;
let boardOn = false;

const combo = new ComboTracker({
    paid: total => {
        const gain = activityStore.combo(total);
        hud?.comboEnd(total, gain.xp);
        announceLevel(gain);
    },
    lost: total => hud?.comboEnd(total, 0)
});

function announceLevel({ levelUp, unlocks }: Gain): void {
    if (levelUp !== null) hud?.levelUp(levelUp, unlocks);
}

function onResult({ activity, value, stars, clean }: ActivityResult): void {
    const gain = activityStore.enter(activitySession.mapId, { activity, value, stars, clean });
    if (stars > 0 || (activity.kind !== 'driftZone' || value >= activity.stars[0] * PASSED_BY)) {
        hud?.result(activity, value, stars, clean, gain);
    }
    if (stars === 3 && gain.better) playDiscoveryChime('coastal');
    else if (stars > 0) playCollectSound();
    if (activitySession.tracked === activity.id && stars > 0) trackActivity(null);
    announceLevel(gain);
}

function onPickup(kind: 'sign' | 'collectible', id: string): void {
    const { mapId, data } = activitySession;
    const gain = activityStore.take(mapId, id, kind);
    if (!gain) return;
    const car = state.bulli?.vehicle?.car.state;
    if (kind === 'sign') {
        const at = markers?.smash(id, car?.vx ?? 0, car?.vz ?? 0);
        if (at) spawnParticles(at.x, at.y + 1.4, at.z, 0xb59a72, 16, 0.22, 2.2, 0.6);
    } else {
        const at = markers?.capSpot(id);
        if (at) spawnParticles(at.x, at.y + 1.2, at.z, 0xe8e6dd, 8, 0.12, 1, 0.4);
    }
    playCollectSound();
    const summary = activityStore.summary(mapId, data);
    if (kind === 'sign') hud?.pickup(kind, summary.signs, summary.maxSigns);
    else hud?.pickup(kind, summary.collectibles, summary.maxCollectibles);
    announceLevel(gain);
}

/** The own car drives in a Free Roam room. */
function isDriving(vehicle: LocalVehicle): boolean {
    return activitySession.on && !state.inMenu && !state.dead && (vehicle.net?.prediction?.spawned ?? true);
}

function tick(vehicle: LocalVehicle): void {
    if (!tracker) return;
    const on = isDriving(vehicle);
    if (on !== driving) {
        driving = on;
        tracker.interrupt();
        combo.clear();
        if (!on) hud?.clear();
    }
    if (!on) return;
    const { car } = vehicle;
    tracker.step(car.state, car.events);
    combo.step(car.state, car.events, car.params.topSpeed, others, otherCount);
}

// The other cars as the combo looks at them, once per frame
function gatherOthers(): void {
    otherCount = 0;
    for (const id in state.remotePlayers) {
        const remote = state.remotePlayers[id] as unknown as Bulli;
        if (!remote.bodyGroup.visible) continue;
        const other = others[otherCount] ??= { id: '', x: 0, z: 0, vx: 0, vz: 0 };
        otherCount++;
        // Bulli.speed is in metres per tick
        const speed = remote.speed * 60;
        other.id = id;
        other.x = remote.group.position.x;
        other.z = remote.group.position.z;
        other.vx = Math.sin(remote.angle) * speed;
        other.vz = Math.cos(remote.angle) * speed;
    }
}

/** The nearest unfinished activity ahead, the tracked one from anywhere. */
function findTarget(x: number, z: number, yaw: number): Parameters<ActivityHud['target']>[0] {
    const { mapId, data, tracked } = activitySession;
    let best: ActivityDef | null = null;
    let bestScore = TARGET_REACH, distance = 0, turn = 0, stars = 0;
    for (const activity of data.activities) {
        const won = activityStore.best(mapId, activity)?.stars ?? 0;
        const own = activity.id === tracked;
        if (won === 3 && !own) continue;
        const start = nearestStart(activity, x, z);
        const dx = start.x - x, dz = start.z - z;
        const d = Math.hypot(dx, dz);
        const angle = Math.atan2(dx, dz) - yaw;
        const rel = Math.atan2(Math.sin(angle), Math.cos(angle));
        // Behind the car it counts as further away than it is
        const score = own ? -1 : d * (Math.abs(rel) > Math.PI / 2 ? 2 : 1);
        if (score >= bestScore) continue;
        best = activity;
        bestScore = score;
        distance = d;
        turn = rel;
        stars = won;
        if (own) break;
    }
    return best && { activity: best, stars, distance, turn };
}

function syncMarkers(): void {
    const { mapId, data, tracked } = activitySession;
    const stars = new Map(data.activities.map(activity => [activity.id, activityStore.best(mapId, activity)?.stars ?? 0]));
    const run = tracker?.attempts.find(attempt => attempt.running && attempt.activity.kind === 'timeRun');
    markers?.sync({
        stars: id => stars.get(id) ?? 0, taken: id => activityStore.isTaken(mapId, id), tracked,
        run: run ? { id: run.activity.id, gate: run.gate } : null
    });
    radarGoal.on = !!run;
    if (run?.activity.kind === 'timeRun') Object.assign(radarGoal, { x: run.activity.gates[run.gate].x, z: run.activity.gates[run.gate].z });
}

// The board is one of the car's hidden parts; a new body (another car, its
// model just loaded) starts without it
function syncSurfboard(): void {
    const body = state.bulli?.model.gltf ?? null;
    const on = activityStore.surfboard;
    if (body === boardBody && on === boardOn) return;
    boardBody = body;
    boardOn = on;
    body?.setSurfboard(on);
}

function frame(dt: number): void {
    syncSurfboard();
    if (!tracker || !activitySession.on || !markers) return;
    const car = state.bulli?.vehicle?.car.state ?? null;
    if (car) {
        markerCar.x = car.x;
        markerCar.y = car.y;
        markerCar.z = car.z;
        markerCar.vx = car.vx;
        markerCar.vz = car.vz;
    }
    const eye = state.camera?.position ?? NO_POSITION;
    markers.update(dt, eye, driving ? markerCar : null);
    if (!driving || !car || !hud) return;
    gatherOthers();

    // Of several at once the one with the clock
    let attempt: ActivityAttempt | null = null;
    for (const entry of tracker.attempts) {
        if (entry.running && (!attempt || entry.activity.kind === 'timeRun')) attempt = entry;
    }
    hud.attempt(attempt, performance.now());
    hud.comboFrame(combo, attempt?.activity.kind === 'driftZone', COMBO_GAP_TICKS);
    targetWait -= dt;
    if (targetWait <= 0) {
        targetWait = TARGET_S;
        hud.target(findTarget(car.x, car.z, car.yaw));
    }
}

// ---- What the game tells the activities ----

/** A map is mounted (network/websocket.ts). */
export function mountActivities(next: MapData): void {
    markers?.dispose();
    markers = null;
    map = next;
    const { hf, activities } = next;
    tracker = new ActivityTracker(compileActivities(activities, (x, z) => heightAt(hf, x, z)), {
        result: onResult,
        sign: sign => onPickup('sign', sign.id),
        collectible: piece => onPickup('collectible', piece.id),
        started: attempt => { if (attempt.activity.kind === 'timeRun') syncMarkers(); },
        gate: attempt => { if (attempt.activity.kind === 'timeRun') syncMarkers(); },
        aborted: attempt => { if (attempt.activity.kind === 'timeRun') syncMarkers(); }
    });
    combo.clear();
    driving = false;
    Object.assign(activitySession, {
        mapId: isMapId(next.mapId) ? next.mapId : DEFAULT_MAP_ID, data: activities, on: false, records: new Map(), tracked: null
    });
    tracker.markTaken(id => activityStore.isTaken(activitySession.mapId, id));
    if (state.scene && activities.activities.length) {
        markers = new ActivityMarkers(next, lightingTier());
        markers.group.visible = false;
        state.scene.add(markers.group);
    }
    activitySessionChanged();
}

/** The player is in a room now; its best results so far come with it. */
export function enterActivityRoom(kind: RoomKind, records: readonly ActivityRecord[] = []): void {
    activitySession.on = kind === 'freeroam' && (map?.activities.activities.length ?? 0) > 0;
    activitySession.records = new Map(records.map(record => [record.activity, record]));
    if (markers) markers.group.visible = activitySession.on;
    hud?.clear();
    activitySessionChanged();
}

/** Somebody has the room's best result now. */
export function onActivityRecord(playerId: string, { activity, value, stars, name }: ActivityRecord): void {
    const record = { activity, value, stars, name };
    activitySession.records.set(activity, record);
    const def = activitySession.data.activities.find(entry => entry.id === activity);
    if (def && !state.inMenu) hud?.record(record, def, playerId === state.myId);
    activitySessionChanged();
}

/** Once at the start (main.ts). `paint`: how the codex paints the car. */
export function initActivities(paint: { current(): PaintId | null; pick(paint: PaintId): void }): void {
    hud = new ActivityHud();
    Object.assign(paintPicker, paint);
    gameHooks.afterTick.push(tick);
    gameHooks.frame.push(frame);
    setRadarLayer(activityRadarLayer(() => state.bulli?.group.position ?? NO_POSITION));
    onActivitySession(syncMarkers);
    activityStore.onChange(syncMarkers);
}
