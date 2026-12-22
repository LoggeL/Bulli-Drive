import type * as THREE from 'three';
import type { MapData } from '../../shared/map/mapData.js';
import type { RoomKind } from '../../shared/protocol.js';
import { FetchTally } from '../assets/fetchTally.js';
import { heightAt } from '../../shared/map/heightfield.js';
import { applyMapAtmosphere, lightingTier, setStreetLights } from '../render/lighting.js';
import { state } from '../state.js';
import { clearColliderTags } from './colliderTags.js';
import { setDrawnRoads } from './drawnRoads.js';
import { loadKit, type KitCatalog } from './kit.js';
import { MapWorld } from './mapWorld.js';
import { lanternOf } from './streetFurniture.js';
import { worldMaterials } from './worldMaterials.js';
import { WORLD_QUALITY, worldDetailFor, type WorldDetail } from './worldQuality.js';

// The page's one map world (world/mapWorld.ts): the kit starts loading with
// the renderer (while the splash screen is up, like the car models), the
// world is built when the first room arrives (network/websocket.ts) and
// updated every frame (main.ts).

let world: MapWorld | null = null;
let kit: Promise<KitCatalog | null> = Promise.resolve(null);
let kitStarted = false;
let kitFailed = false;
// The kit's downloads (bytes and files) for the loading screen
const kitTally = new FetchTally();
let detail: WorldDetail = 'high';

/** Starts loading the building kit (idempotent). A failed kit leaves the map without buildings, not broken. */
export function startKitPreload(renderer: THREE.WebGLRenderer): void {
    if (kitStarted) return;
    kitStarted = true;
    kit = loadKit(renderer, lightingTier(), kitTally).catch(error => {
        kitFailed = true;
        console.warn('Building kit failed to load, the map stays without buildings', error);
        return null;
    });
}

/** Resolves once the kit has loaded (or failed). */
export function whenKitReady(): Promise<void> {
    return kit.then(() => undefined);
}

/** The kit's downloads: bytes and files (GLB groups and atlas maps) fetched; nothing expected before its manifest. */
export function kitProgress(): FetchTally {
    return kitTally;
}

export function kitStatus(): 'none' | 'loading' | 'ready' | 'failed' {
    if (!kitStarted) return 'none';
    if (kitFailed) return 'failed';
    return world?.hasKit() ? 'ready' : 'loading';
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
    kit.then(catalog => { if (catalog && !built.isDisposed) built.attachKit(catalog); });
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
