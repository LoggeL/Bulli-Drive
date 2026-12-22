// The pictures on the menu's map cards (docs/ui.md 4.3): each map's most
// typical view, taken in the game itself, in the light its menu has. Not an
// AI image: what the card shows is what one drives through. A change of a
// map or its light is one run away.
//
//   npm run build && npx tsx tools/ui/map-cards.ts [--port=9291] [--keep=<dir>] [--only=bulli-bay,alpen-pass]
//
// Starts the production server (E2E=1), drives into Free Roam with headless
// Chromium on the GPU, parks the Bulli in the picture, hides the HUD and
// captures 1600 x 900, scaled to public/ui/map-<id>.webp (800 x 450, at most
// 60 KB). tests/client/uiAssets.test.ts keeps the sizes.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mapFor } from '../../src/server/maps.js';
import { isMapId, MAP_IDS, MAP_REGISTRY, type MapId } from '../../src/shared/map/registry.js';
import { cwebp, launchBrowser, options, sleep, startServer } from './game-shots.js';

const args = options();
const port = Number(args.port) || 9291;
const log = (message: string) => process.stderr.write(`[map cards] ${message}\n`);

const MAX_BYTES = 60 * 1024;

interface Debug {
    placeLocalCar(x: number, z: number, yaw: number): void;
    setCameraOverride(pose: { position: number[]; lookAt: number[]; fov: number }): void;
    snapshot(): { render: { frame: number } };
}
interface GameWindow {
    __bulliDebug: Debug;
    __bulliNet?: { snapshot(): { spawned: boolean } };
}

interface Motif {
    /** x, z and the height over the ground (or the water) there */
    camera: [number, number, number];
    lookAt: [number, number, number];
    fov: number;
    /** Where the Bulli stands: x, z, yaw */
    car: [number, number, number];
}

const MOTIFS: Record<MapId, Motif> = {
    // The coast road on the cliff, the sea and the headland behind
    'bulli-bay': { camera: [-764.8, -789.7, 2.6], lookAt: [-767, -764.1, 1.4], fov: 42, car: [-767.7, -778.2, 0.15] },
    // A bend of the pass road before the peaks
    'alpen-pass': { camera: [-244.3, -296.7, 2.6], lookAt: [-270, -298.4, 1.4], fov: 42, car: [-255.9, -299.3, -1.4] },
    // The Bulli before the kicker of the stunt bowl, quarry walls and mountains
    'stunt-forge': { camera: [-6.5, -80, 2.4], lookAt: [3, -40, 1.6], fov: 45, car: [-1, -68, 0] },
    // Die Esse, the gate of the forge plaza, between palms
    'logge-forge': { camera: [-4.5, -98, 2.2], lookAt: [1, -56, 5.2], fov: 45, car: [2.8, -86, 0] }
};

async function render(mapId: MapId, file: string): Promise<void> {
    const { camera, lookAt, fov, car } = MOTIFS[mapId];
    const world = mapFor(mapId).simWorld;
    const point = ([x, z, height]: [number, number, number]) => [x, Math.max(world.waterLevel, world.groundHeight(x, z)) + height, z];
    const browser = await launchBrowser();
    try {
        const page = await browser.newPage({ viewport: { width: 800, height: 450 }, deviceScaleFactor: 2, baseURL: `http://127.0.0.1:${port}` });
        page.on('pageerror', error => log(`page error: ${error.message}`));
        await page.addInitScript(map => {
            localStorage.setItem('bulli-map-id', map);
            localStorage.setItem('bulli-car-type', 'bulli');
            localStorage.setItem('bulli-paint', 'sea');
        }, mapId);
        await page.goto(`/?e2e=1&tier=high&time=${MAP_REGISTRY[mapId].atmosphere.hour}`);
        await page.locator('#loading-screen').waitFor({ state: 'detached', timeout: 120_000 });
        await page.locator('.mode-option[data-room=freeroam]').click();
        await page.locator('#start-btn').click();
        await page.waitForFunction(() => (window as unknown as GameWindow).__bulliNet?.snapshot().spawned
            && !document.body.classList.contains('in-menu'), null, { timeout: 60_000 });
        await page.addStyleTag({ content: 'body > *:not(canvas) { visibility: hidden !important; }' });
        await page.evaluate(({ at, pose }) => {
            const debug = (window as unknown as GameWindow).__bulliDebug;
            debug.placeLocalCar(at[0], at[1], at[2]);
            debug.setCameraOverride(pose);
        }, { at: car, pose: { position: point(camera), lookAt: point(lookAt), fov } });
        // The world loads round the new place, shadows and LODs settle
        await sleep(5000);
        const start = await page.evaluate(() => (window as unknown as GameWindow).__bulliDebug.snapshot().render.frame);
        await page.waitForFunction(from => (window as unknown as GameWindow).__bulliDebug.snapshot().render.frame > from + 30, start);
        await page.screenshot({ path: file });
    } finally {
        await browser.close();
    }
}

async function main(): Promise<void> {
    const maps = args.only ? args.only.split(',').filter(isMapId) : [...MAP_IDS];
    const work = args.keep || fs.mkdtempSync(path.join(os.tmpdir(), 'map-cards-'));
    fs.mkdirSync(work, { recursive: true });
    const server = await startServer(port);
    try {
        for (const mapId of maps) {
            const png = path.join(work, `map-${mapId}.png`);
            await render(mapId, png);
            const file = path.join('public', MAP_REGISTRY[mapId].previewImage);
            // As good as the budget allows
            let quality = 86;
            do {
                quality -= 4;
                cwebp(png, file, ['-q', String(quality), '-m', '6', '-resize', '800', '450', '-metadata', 'none']);
            } while (fs.statSync(file).size > MAX_BYTES && quality > 40);
            log(`${file}: ${(fs.statSync(file).size / 1024).toFixed(1)} KB (quality ${quality})`);
        }
    } finally {
        server.kill();
        if (!args.keep) fs.rmSync(work, { recursive: true, force: true });
    }
}

main().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.stack : error}\n`);
    process.exit(1);
});
