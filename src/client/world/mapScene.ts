import type * as THREE from 'three';
import type { MapData } from '../../shared/map/mapData.js';
import type { RoomKind } from '../../shared/protocol.js';
import { FetchTally } from '../assets/fetchTally.js';
import { heightAt } from '../../shared/map/heightfield.js';
import { applyMapAtmosphere, lightingTier, setStreetLights } from '../render/lighting.js';
import { state } from '../state.js';
import { clearColliderTags } from './colliderTags.js';
import { setDrawnRoads } from './drawnRoads.js';
import { openKit, type KitCatalog, type KitLibrary } from './kit.js';
import { kitPiecesOf } from './kitPieces.js';
import { MapWorld } from './mapWorld.js';
import { lanternOf } from './streetFurniture.js';
import { worldMaterials } from './worldMaterials.js';
import { WORLD_QUALITY, worldDetailFor, type WorldDetail } from './worldQuality.js';

// The page's one map world (world/mapWorld.ts): the kit starts loading with
// the renderer (while the splash screen is up, like the car models), the
// world is built when the first room arrives (network/websocket.ts) and
// updated every frame (main.ts).

let world: MapWorld | null = null;
let kit: Promise<KitLibrary | null> = Promise.resolve(null);
let kitStarted = false;
let kitFailed = false;
// Settles with the first map's part of the kit (at once without a preload)
let kitSettled: () => void = () => undefined;
let kitReady: Promise<void> = Promise.resolve();
// The kit's downloads (bytes and files) for the loading screen
const kitTally = new FetchTally();
let detail: WorldDetail = 'high';

// Every map has a party arena with containers, and rocks: these and the
// atlas load before the map is known
const COMMON_PIECES = ['arena_container_40', 'rock_boulder_l'];

/** Opens the building kit and starts loading what every map needs (idempotent). A failed kit leaves the map without buildings, not broken. */
export function startKitPreload(renderer: THREE.WebGLRenderer): void {
    if (kitStarted) return;
    kitStarted = true;
    kitReady = new Promise(resolve => { kitSettled = resolve; });
    kit = openKit(renderer, lightingTier(), kitTally).catch(error => {
        kitFailed = true;
        console.warn('Building kit failed to load, the map stays without buildings', error);
        kitSettled();
        return null;
    });
    void loadPieces(COMMON_PIECES);
}

function loadPieces(pieces: Iterable<string>): Promise<KitCatalog | null> {
    return kit.then(library => library?.load(pieces) ?? null).catch(error => {
        console.warn('Building kit: a group failed to load', error);
        return null;
    });
}

/** Starts loading the kit pieces of a map that will be driven next. */
export function warmMapKit(map: MapData): void {
    void loadPieces(kitPiecesOf(map));
}

/** Resolves once the first map's pieces have loaded (or failed). */
export function whenKitReady(): Promise<void> {
    return kitReady;
}

/** The kit's downloads: bytes and files (GLB groups asked for and atlas maps) fetched; nothing expected before its manifest. */
export function kitProgress(): FetchTally {
    return kitTally;
}

export function kitStatus(): 'none' | 'loading' | 'ready' | 'failed' {
    if (!kitStarted) return 'none';
    if (world?.hasKit()) return 'ready';
    return kitFailed ? 'failed' : 'loading';
}

/** Disposes the active map world (if any) and removes it from the scene. */
export function disposeMapScene(): void {
    if (!world) return;
    const prev = world;
    world = null;
    setDrawnRoads(null);
    state.scene.remove(prev.group);
    prev.dispose();
}

/** Builds a MapWorld for `map`, disposing any prior map world first, and applies its atmosphere. */
export function buildMapWorld(map: MapData): MapWorld {
    if (world && world.map === map && !world.isDisposed) return world;
    if (world) disposeMapScene();
    clearColliderTags();
    const tier = lightingTier();
    detail = worldDetailFor(tier, typeof window === 'undefined' ? '' : window.location.search);
    applyMapAtmosphere(map.atmosphere);
    setStreetLights(map.furniture.flatMap(piece => lanternOf(piece, heightAt(map.hf, piece.x, piece.z)) ?? []));
    world = new MapWorld(map, tier, worldMaterials(), WORLD_QUALITY[detail], state.renderer ?? null);
    state.scene.add(world.group);
    setDrawnRoads(world.roads.drawn);
    const built = world;
    void loadPieces(kitPiecesOf(map)).then(catalog => {
        if (built.isDisposed) return;
        if (catalog) built.attachKit(catalog);
        else kitFailed = true;
        kitSettled();
    });
    return world;
}

/** Builds the map's world into the scene (replaces cleanly if switched to another map). */
export function createMapScene(map: MapData): MapWorld {
    return buildMapWorld(map);
}

/** Per frame before rendering. */
export function updateMapScene(camera: THREE.Camera): void {
    world?.update(camera);
}

/** Per frame dynamic updates (hero monuments, boost pads, discovery beacons). */
export function updateMapDynamic(dt: number, elapsedSec: number, focusPos: { x: number; y: number; z: number }): void {
    world?.updateDynamic(dt, elapsedSec, focusPos);
}

export function setMapDiscoveredIds(foundIds: ReadonlySet<string>, pinnedId: string | null): void {
    world?.setDiscoveredIds(foundIds, pinnedId);
}

export function triggerMapDiscoveryFx(discoveryId: string): void {
    world?.triggerDiscoveryFx(discoveryId);
}

export function setMapSceneRoom(kind: RoomKind | null): void {
    world?.setRoom(kind);
}

/** A desktop whose GPU cannot keep up even at the lowest resolution drops to the mid detail level. */
export function lowerMapDetail(): boolean {
    if (!world || detail !== 'high') return false;
    detail = 'mid';
    world.setQuality(WORLD_QUALITY.mid);
    console.info('[world] detail lowered to mid');
    return true;
}

export function mapScene(): MapWorld | null {
    return world;
}

export function mapDetail(): WorldDetail {
    return detail;
}
