// Central registry of all playable curated maps in Bulli Drive: grid specs,
// atmospheric lighting/biome presets, race track rosters, showroom spawn spots,
// and UI metadata. Shared cleanly by server, client, bake tools, and tests.

import {
    ALPEN_PASS_TRACK_IDS, BULLI_BAY_TRACK_IDS, LOGGE_FORGE_TRACK_IDS, STUNT_FORGE_TRACK_IDS, type TrackId
} from '../race/types.js';
import type { SunPath } from './daylight.js';
import { BULLI_BAY_GRID, type GridSpec } from './heightfield.js';

export const MAP_IDS = ['bulli-bay', 'alpen-pass', 'stunt-forge', 'logge-forge'] as const;
export type MapId = typeof MAP_IDS[number];

export const DEFAULT_MAP_ID: MapId = 'bulli-bay';

export function isMapId(value: unknown): value is MapId {
    return typeof value === 'string' && (MAP_IDS as readonly string[]).includes(value);
}

// 1.6 × 1.6 km alpine pass, 2 m grid, 1 cm steps from -20 m up to +635 m
export const ALPEN_PASS_GRID: GridSpec = {
    cols: 801,
    rows: 801,
    cellSize: 2,
    originX: -800,
    originZ: -800,
    heightOffset: -20,
    heightScale: 0.01,
    waterLevel: 0,
    zoneCell: 8
};

// 1.2 × 1.2 km gravel quarry & stunt bowl, 2 m grid, dry pit down to -12 m
export const STUNT_FORGE_GRID: GridSpec = {
    cols: 601,
    rows: 601,
    cellSize: 2,
    originX: -600,
    originZ: -600,
    heightOffset: -20,
    heightScale: 0.01,
    waterLevel: -18,
    zoneCell: 8
};

// 2.0 × 2.0 km flagship discovery island, 2 m grid, 0..125 m relief
export const LOGGE_FORGE_GRID: GridSpec = {
    cols: 1001,
    rows: 1001,
    cellSize: 2,
    originX: -1000,
    originZ: -1000,
    heightOffset: -20,
    heightScale: 0.01,
    waterLevel: 0,
    zoneCell: 8
};

export const MAP_GRIDS: Readonly<Record<MapId, GridSpec>> = {
    'bulli-bay': BULLI_BAY_GRID,
    'alpen-pass': ALPEN_PASS_GRID,
    'stunt-forge': STUNT_FORGE_GRID,
    'logge-forge': LOGGE_FORGE_GRID
};

/**
 * The light and the air of a map (client only, render/look.ts). Sun color,
 * sky, haze color and shadow light all follow from these by the scattering
 * model in render/atmosphere.ts, so a map sets causes, not colors.
 */
export interface MapAtmosphereSpec {
    biome: 'coastal' | 'alpine' | 'quarry' | 'forge';
    // The sun's path over the map and the clock of rooms with a fixed time
    // (Race, Party, the menu): map/daylight.ts, 6 sunrise, 12 noon, 18 sunset
    sunPath: SunPath;
    hour: number;
    air: {
        // Against sea level air on a clear day (1): thin air is deeper blue
        rayleigh: number;
        // Haze and dust against a clear day (1), and the dust's color
        haze: number;
        hazeTint: readonly [number, number, number];
        // Ozone against the normal layer (1): the violet of the dusk
        ozone: number;
    };
    // Haze over the ground: distance after which 63 % of the view is haze
    // (m), where it starts (m), its thinning with height (1/m), its maximum
    hazeLength: number;
    hazeStart: number;
    hazeFalloff: number;
    hazeMax: number;
    // Sky covered by cumulus (0..1) and by thin high cloud (0..1)
    clouds: number;
    cirrus: number;
    // Mean linear albedo of the ground: the light from below
    groundAlbedo: readonly [number, number, number];
    waterColor: number;
    waterDeepColor: number;
    hasSea: boolean;
    biomeTextures: readonly string[];
}

export interface MapDescriptor {
    id: MapId;
    name: string;
    subtitle: string;
    description: string;
    sizeMeters: number;
    elevationRange: readonly [number, number];
    grid: GridSpec;
    trackIds: readonly TrackId[];
    defaultTrackId: TrackId;
    hasDiscoveries: boolean;
    discoveryCount: number;
    previewImage: string;
    featured?: boolean;
    // Where the menu parks the car: on a hard surface, a landscape behind it
    // over the camera's whole swing (tests/client/showroomSpots.test.ts)
    showroomSpot: { x: number; z: number; yaw: number };
    atmosphere: MapAtmosphereSpec;
}

export const MAP_REGISTRY: Readonly<Record<MapId, MapDescriptor>> = {
    'bulli-bay': {
        id: 'bulli-bay',
        name: 'Bulli Bay',
        subtitle: 'Coastal California Classic',
        description: 'Sunny 2 × 2 km coastal city with palm boulevards, beach dunes, harbor arena, and the 133 m Bulli Ridge climb.',
        sizeMeters: 2000,
        elevationRange: [0, 133],
        grid: BULLI_BAY_GRID,
        trackIds: BULLI_BAY_TRACK_IDS,
        defaultTrackId: 'downtown-loop',
        hasDiscoveries: true,
        discoveryCount: 4,
        previewImage: '/ui/map-bulli-bay.webp',
        // The pier, heading out to sea: beach, town and hills behind the car
        showroomSpot: { x: -743, z: -22.55, yaw: 4.7 },
        atmosphere: {
            biome: 'coastal',
            // Spring on the Pacific: the sun sets due west over the sea
            sunPath: { latitude: 34, declination: 4 },
            hour: 15,
            air: { rayleigh: 1, haze: 1.6, hazeTint: [1, 1, 1], ozone: 1 },
            hazeLength: 3600,
            hazeStart: 60,
            hazeFalloff: 0.005,
            hazeMax: 0.8,
            clouds: 0.36,
            cirrus: 0.45,
            groundAlbedo: [0.24, 0.22, 0.18],
            waterColor: 0x1e6f8c,
            waterDeepColor: 0x0c344a,
            hasSea: true,
            biomeTextures: []
        }
    },
    'alpen-pass': {
        id: 'alpen-pass',
        name: 'Portes du Bulli',
        subtitle: 'Alpine Ski Pass & Hairpin Touge',
        description: 'Inspired by seven legendary ski aftermovies: climb 210 m from Ramsen-Tal through hairpin switchbacks, snow pistes, and a driveable frozen alpine lake.',
        sizeMeters: 1600,
        elevationRange: [0, 210],
        grid: ALPEN_PASS_GRID,
        trackIds: ALPEN_PASS_TRACK_IDS,
        defaultTrackId: 'alpen-touge-descent',
        hasDiscoveries: true,
        discoveryCount: 4,
        previewImage: '/ui/map-alpen-pass.webp',
        // A bend of the pass road above the village, snowy peaks behind the car
        showroomSpot: { x: -124, z: 214, yaw: 1.31 },
        atmosphere: {
            biome: 'alpine',
            // A clear morning at the end of the ski season
            sunPath: { latitude: 46.5, declination: -4 },
            hour: 9,
            air: { rayleigh: 0.85, haze: 0.6, hazeTint: [1, 1, 1], ozone: 1.1 },
            hazeLength: 5200,
            hazeStart: 90,
            hazeFalloff: 0.003,
            hazeMax: 0.72,
            clouds: 0.42,
            cirrus: 0.5,
            groundAlbedo: [0.34, 0.36, 0.38],
            waterColor: 0x3b7fa8,
            waterDeepColor: 0x1b3f5e,
            hasSea: false,
            biomeTextures: ['alpine_snow', 'alpine_ice', 'alpine_rock']
        }
    },
    'stunt-forge': {
        id: 'stunt-forge',
        name: 'Kiesgrube Stunt Park',
        subtitle: 'Quarry Bowl & Rallycross',
        description: 'Compact 1.2 × 1.2 km gravel quarry packed with twin crossover ramps, a 35 m canyon gap jump, a Bomberman-spiral drift pad, and loose rally rim stages.',
        sizeMeters: 1200,
        elevationRange: [-12, 68],
        grid: STUNT_FORGE_GRID,
        trackIds: STUNT_FORGE_TRACK_IDS,
        defaultTrackId: 'quarry-rallycross',
        hasDiscoveries: true,
        discoveryCount: 3,
        previewImage: '/ui/map-stunt-forge.webp',
        // The floor of the stunt bowl, red quarry walls and mountains behind the car
        showroomSpot: { x: -100, z: -19, yaw: 4.45 },
        atmosphere: {
            biome: 'quarry',
            // Dust in the air of a dry afternoon
            sunPath: { latitude: 40, declination: 8 },
            hour: 15.4,
            air: { rayleigh: 1, haze: 3.4, hazeTint: [1.04, 0.96, 0.8], ozone: 1 },
            hazeLength: 3800,
            hazeStart: 60,
            hazeFalloff: 0.006,
            hazeMax: 0.8,
            clouds: 0.26,
            cirrus: 0.6,
            groundAlbedo: [0.34, 0.26, 0.19],
            waterColor: 0x4b747d,
            waterDeepColor: 0x2a454d,
            hasSea: false,
            biomeTextures: ['quarry_gravel', 'quarry_red_rock', 'concrete_bowl']
        }
    },
    'logge-forge': {
        id: 'logge-forge',
        name: "Logge's Discovery World",
        subtitle: 'Forge Island · 22 LMF Easter Eggs',
        description: 'Aus Neugier. Gemacht. Explore four alloy quadrants — Ramsen & Web, Purpur Arcade, AI Lab, and Film Peak — packed with 22 interactive Logge Media Forge easter eggs.',
        sizeMeters: 2000,
        elevationRange: [0, 125],
        grid: LOGGE_FORGE_GRID,
        trackIds: LOGGE_FORGE_TRACK_IDS,
        defaultTrackId: 'forge-grand-circuit',
        hasDiscoveries: true,
        discoveryCount: 22,
        previewImage: '/ui/map-logge-forge.webp',
        featured: true,
        // The forge plaza, Die Esse and palms behind the car
        showroomSpot: { x: -30, z: -22, yaw: 5.4 },
        atmosphere: {
            biome: 'forge',
            // A long summer evening over the island
            sunPath: { latitude: 48, declination: 14 },
            hour: 16.7,
            air: { rayleigh: 1, haze: 2.4, hazeTint: [1.04, 0.97, 0.88], ozone: 1.7 },
            hazeLength: 2900,
            hazeStart: 70,
            hazeFalloff: 0.005,
            hazeMax: 0.8,
            clouds: 0.46,
            cirrus: 0.7,
            groundAlbedo: [0.2, 0.18, 0.13],
            waterColor: 0x1d3f59,
            waterDeepColor: 0x0b1a29,
            hasSea: true,
            biomeTextures: ['forge_cobble', 'tulip_meadow', 'alpine_snow', 'alpine_rock']
        }
    }
};

export function mapDescriptor(id: MapId): MapDescriptor {
    return MAP_REGISTRY[id];
}

export function mapGrid(id: string): GridSpec {
    if (isMapId(id)) return MAP_GRIDS[id];
    throw new Error(`unknown map ${id}`);
}
