import { COMBO_GAP_TICKS, ComboTracker } from '../../shared/activities/combo.js';
import type { ActivityDef } from '../../shared/activities/schema.js';
import {
    ActivityTracker, compileActivities, type AbortReason, type ActivityAttempt, type ActivityResult
} from '../../shared/activities/tracker.js';
import { heightAt } from '../../shared/map/heightfield.js';
import type { MapData } from '../../shared/map/mapData.js';
import { DEFAULT_MAP_ID, isMapId } from '../../shared/map/registry.js';
import type { PaintId } from '../../shared/paints.js';
import type { ActivityRecord, RoomKind } from '../../shared/protocol.js';
import type { SimCar } from '../../shared/sim/types.js';
import { spawnParticles } from '../effects/particles.js';
import type { Bulli } from '../entities/Bulli.js';
import { playCollectSound, playDiscoveryChime } from '../effects/sounds.js';
import { gameHooks } from '../game/hooks.js';
import { lightingTier } from '../render/lighting.js';
import { state } from '../state.js';
import type { RemotePlayer } from '../types.js';
import { setRadarLayer } from '../ui/minimap.js';
import type { LocalVehicle } from '../vehicle/LocalVehicle.js';
import { ActivityHud, passedBy } from './hud.js';
import { ActivityMarkers, type MarkerCar } from './markers.js';
import { activityRadarLayer } from './radar.js';
import { activitySession, activitySessionChanged, onActivitySession, paintPicker, trackActivity } from './session.js';
import { activityStore, type Gain } from './store.js';
import { GoalKeeper, type Target } from './target.js';

// The open world activities on the client (docs/sim-v3-design.md, 4): runs
// the shared rules on the own predicted car after every tick, enters what
// comes out into the store and shows it. The rest of the game knows three
// calls (map mounted, room entered, record announced) and the two hooks of
// game/hooks.ts; outside Free Roam all of it is off.

// How often the way to the goal is looked at (s)
const TARGET_S = 0.4;

const NO_POSITION = { x: 0, z: 0 };

let hud: ActivityHud | null = null;
let map: MapData | null = null;
let markers: ActivityMarkers | null = null;
let tracker: ActivityTracker | null = null;
let driving = false;
let targetWait = 0;
let goals: GoalKeeper | null = null;
// What the line under the radar points to
let target: Target | null = null;
// The attempts under way that the player makes by choice: it was the goal
// when it began, or a time run he followed to its second gate
const chosen = new Set<string>();
// The room's clock at the last tick, -1: none
let lastTick = -1;
// The attempt on screen
let displayed: ActivityAttempt | null = null;
const markerCar: MarkerCar = { x: 0, y: 0, z: 0, vx: 0, vz: 0 };

// The cars around the own one, players and traffic
const others: SimCar[] = [];

// The surfboard: the car it was last set on, and what the server was told
let boardCar: Bulli | null = null;
let boardOn = false;
let boardTold = false;
let tellBoard: (paint: PaintId, on: boolean) => void = () => { /* before initActivities */ };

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

function onResult(result: ActivityResult): void {
    const { activity, value, stars } = result;
    const gain = activityStore.enter(activitySession.mapId, result);
    goalDone(activity.id);
    chosen.delete(activity.id);
    // Someone who has a star here and just drives through needs no card
    if (stars > 0 || !gain.before?.stars || !passedBy(activity, value)) hud?.result(result, gain, activityStore.nextUnlock);
    if (stars === 3 && gain.better) playDiscoveryChime('coastal');
    else if (stars > 0) playCollectSound();
    if (activitySession.tracked === activity.id && stars > 0) trackActivity(null);
    announceLevel(gain);
}

function onStarted({ activity }: ActivityAttempt): void {
    // A run begun once more on its way stays what it was
    if (goals?.goal?.id === activity.id || activitySession.tracked === activity.id) chosen.add(activity.id);
    goalDone(activity.id);
}

// The line under the radar goes on to something else
function goalDone(id: string): void {
    goals?.started(id);
    if (target?.activity.id === id) target = null;
}

// Tells why an attempt is over, if it was on screen. One driven into by
// chance goes as quietly as it came
function onAborted(attempt: ActivityAttempt, reason: AbortReason): void {
    if (attempt === displayed && !isQuiet(attempt)) hud?.ended(attempt, reason);
    chosen.delete(attempt.activity.id);
}

// Begun by chance and nothing to tell: a run, or a zone the player has a
// star in and only drives through on his way to the goal
function isQuiet({ activity, value, chain }: ActivityAttempt): boolean {
    if (chosen.has(activity.id)) return false;
    return activity.kind === 'timeRun'
        || (starsAt(activity) > 0 && (activity.kind !== 'driftZone' || passedBy(activity, value + chain)));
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
        lastTick = -1;
        goals?.clear();
        target = null;
        chosen.clear();
        tracker.interrupt();
        combo.clear();
        if (!on) hud?.clear();
    }
    if (!on) return;
    const { car } = vehicle;
    const now = vehicle.net?.prediction?.tick ?? -1;
    tracker.step(car.state, car.events, now >= 0 && lastTick >= 0 ? now - lastTick : 1);
    lastTick = now;
    gatherOthers(vehicle);
    combo.step(car, others);
}

// The cars the prediction runs along with the own one (net/prediction.ts):
// they stand where the own car would hit them. One it would drive through
// is no risk
function gatherOthers({ net }: LocalVehicle): void {
    others.length = 0;
    const prediction = net?.prediction;
    if (!prediction) return;
    for (const { car, tick } of prediction.remotes.values()) {
        if (tick === prediction.tick && !car.mods.ghost && car.state.ghostTicks === 0) others.push(car);
    }
}

// The time run the signs show, to notice when the tracker's changes
let drawnRun: string | null = null;
let drawnGate = 0;

function syncMarkers(): void {
    const { mapId, data, tracked } = activitySession;
    const stars = new Map(data.activities.map(activity => [activity.id, starsAt(activity)]));
    const run = tracker?.run ?? null;
    drawnRun = run?.activity.id ?? null;
    drawnGate = run?.gate ?? 0;
    markers?.sync({
        stars: id => stars.get(id) ?? 0, taken: id => activityStore.isTaken(mapId, id), tracked,
        run: run ? { id: run.activity.id, gate: run.gate } : null
    });
}

function starsAt(activity: ActivityDef): number {
    return activityStore.best(activitySession.mapId, activity)?.stars ?? 0;
}

function bestAt(activity: ActivityDef): number | null {
    return activityStore.best(activitySession.mapId, activity)?.value ?? null;
}

/** Where the time run under way goes on, for the radar. */
function nextGate(): { x: number; z: number } | null {
    const run = tracker?.run;
    return run?.activity.kind === 'timeRun' && !isQuiet(run) ? run.activity.gates[run.gate] : null;
}

// Another car starts without the board
function syncSurfboard(): void {
    const on = activityStore.surfboard;
    if (state.bulli === boardCar && on === boardOn) return;
    boardCar = state.bulli;
    boardOn = on;
    boardCar?.setSurfboard(on);
    if (on !== boardTold) announceSurfboard();
}

// The others see it as well. The server knows nothing of it in a new
// session, so it is told again in every room; it drops what it knows
function announceSurfboard(): void {
    const paint = paintPicker.current(), on = activityStore.surfboard;
    if (!paint || !(on || boardTold)) return;
    boardTold = on;
    tellBoard(paint, on);
}

const isRunning = (attempt: ActivityAttempt): boolean => attempt.running;
const isMeant = (attempt: ActivityAttempt): boolean => attempt.running && !isQuiet(attempt);

function frame(dt: number): void {
    syncSurfboard();
    if (!tracker || !activitySession.on) return;
    const { run } = tracker;
    if ((run?.activity.id ?? null) !== drawnRun || (run?.gate ?? 0) !== drawnGate) syncMarkers();
    const car = state.bulli?.vehicle?.car.state ?? null;
    if (car) {
        markerCar.x = car.x;
        markerCar.y = car.y;
        markerCar.z = car.z;
        markerCar.vx = car.vx;
        markerCar.vz = car.vz;
    }
    const eye = state.camera?.position ?? NO_POSITION;
    markers?.update(dt, eye, driving ? markerCar : null);
    if (!driving || !car || !hud) return;

    // Of several at once the one with the clock, if it was meant
    const busy = run && isMeant(run) ? run : tracker.attempts.find(isMeant) ?? null;
    displayed = busy ?? run ?? tracker.attempts.find(isRunning) ?? null;
    hud.attempt(displayed, performance.now(), !busy);
    hud.comboFrame(combo, displayed?.activity.kind === 'driftZone', COMBO_GAP_TICKS);
    targetWait -= dt;
    if (targetWait <= 0) {
        // An attempt has the player's eyes: the goal waits for its end, and
        // the next one is chosen when it can be read
        if (!busy) target = goals?.step(TARGET_S - targetWait, car, starsAt, activitySession.tracked, !hud.hasCard) ?? null;
        targetWait = TARGET_S;
        hud.target(target, target && bestAt(target.activity), activityStore.nextUnlock);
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
        started: onStarted,
        gate: ({ activity }) => chosen.add(activity.id),
        aborted: onAborted
    });
    goals = new GoalKeeper(next);
    combo.clear();
    driving = false;
    displayed = null;
    target = null;
    chosen.clear();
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
    announceSurfboard();
    activitySessionChanged();
}

const isPlayer = (other: RemotePlayer): boolean => !other.traffic;

/** Somebody has the room's best result now. */
export function onActivityRecord(playerId: string, { activity, value, stars, name }: ActivityRecord): void {
    const record = { activity, value, stars, name };
    const before = activitySession.records.get(activity);
    activitySession.records.set(activity, record);
    const def = activitySession.data.activities.find(entry => entry.id === activity);
    const own = playerId === state.myId;
    // Alone in the room every first result would be one
    const news = !own || (before !== undefined && before.name !== state.myName) || Object.values(state.remotePlayers).some(isPlayer);
    if (def && news && !state.inMenu) hud?.record(record, def, own);
    activitySessionChanged();
}

/** Once at the start (main.ts). `paint`: how the codex paints the car; `surfboard` tells the server about the board. */
export function initActivities(paint: { current(): PaintId | null; pick(paint: PaintId): void }, surfboard: typeof tellBoard): void {
    hud = new ActivityHud();
    Object.assign(paintPicker, paint);
    tellBoard = surfboard;
    gameHooks.afterTick.push(tick);
    gameHooks.frame.push(frame);
    setRadarLayer(activityRadarLayer(() => state.bulli?.group.position ?? NO_POSITION, nextGate, () => (driving && !(displayed && isMeant(displayed)) ? target : null)));
    onActivitySession(syncMarkers);
    activityStore.onChange(syncMarkers);
}
