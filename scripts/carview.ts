import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { chromium, devices, type Browser, type BrowserContextOptions, type Page } from '@playwright/test';
import { mapFor } from '../src/server/maps.js';
import { heightAt } from '../src/shared/map/heightfield.js';

// Pictures of what the player sees of the car: wheels in their arches at a
// given pitch, roll and height, tyre marks, smoke and dust per surface, the
// camera modes, the gauge, on the desktop and on phones. Needs a build.
//
//   npm run build && npx tsx scripts/carview.ts --out=<dir> --port=<port>
//       [--only=a,b] [--fake]
//
// --fake loads scripts/carview/fakeChassis.js into the page: stand-in values
// for attitude, wheels and drivetrain, to look at the rendering without the
// chassis simulation.

const args = new Map(process.argv.slice(2).map(arg => {
    const [key, value = 'true'] = arg.replace(/^--/, '').split('=');
    return [key, value] as const;
}));
const out = args.get('out') ?? 'screenshots/carview';
const port = Number(args.get('port') ?? 8310);
const only = args.get('only')?.split(',');
const fake = args.has('fake');
const want = (name: string) => !only || only.some(part => name === part || (part.endsWith('*') && name.startsWith(part.slice(0, -1))));
const log = (message: string) => process.stderr.write(`[carview] ${message}\n`);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type Vec3 = [number, number, number];
interface Pose { position: Vec3; lookAt: Vec3; fov?: number }
/* eslint-disable @typescript-eslint/no-explicit-any */
const debug = (page: Page, method: string, ...values: unknown[]): Promise<any> =>
    page.evaluate(([method, values]) => (window as any).__bulliDebug[method as string](...(values as unknown[])), [method, values] as const);

async function startServer(): Promise<ChildProcess> {
    const server = spawn(process.execPath, ['dist/server/index.js'], {
        env: { ...process.env, PORT: String(port), E2E: '1' }, stdio: ['ignore', 'ignore', 'inherit']
    });
    for (let i = 0; i < 150; i++) {
        if (server.exitCode !== null) throw new Error(`Server exited with code ${server.exitCode}`);
        try {
            if ((await fetch(`http://127.0.0.1:${port}/build-version.txt`)).ok) return server;
        } catch { /* not up yet */ }
        await sleep(200);
    }
    server.kill();
    throw new Error('Server did not start within 30 s');
}

async function join(browser: Browser, options: BrowserContextOptions, car = 'bulli', mode = 'freeroam'): Promise<Page> {
    const context = await browser.newContext({ ...options, baseURL: `http://127.0.0.1:${port}` });
    const page = await context.newPage();
    page.on('pageerror', error => log(`page error: ${error.message}`));
    page.on('console', message => { if (message.type() === 'error') log(`console.error: ${message.text()}`); });
    // tsx wraps named functions in __name(), which the page does not have
    await page.addInitScript('window.__name = value => value;');
    await page.addInitScript(car => localStorage.setItem('bulli-car-type', car), car);
    await page.goto('/?e2e=1');
    await page.locator('#loading-screen').waitFor({ state: 'detached', timeout: 90_000 });
    await page.locator('#splash-name-input').fill('Carview');
    const press = (selector: string) => (options.hasTouch ? page.locator(selector).tap() : page.locator(selector).click());
    await press(`.mode-option[data-room="${mode}"]`);
    await press('#start-btn');
    await page.locator('#splash-screen.hidden').waitFor({ state: 'attached' });
    await page.waitForFunction(() => (window as any).__bulliDebug?.snapshot().local);
    if (fake) await page.addScriptTag({ path: 'scripts/carview/fakeChassis.js' });
    return page;
}

const stats: Record<string, { calls: number; triangles: number }> = {};
async function shoot(page: Page, name: string): Promise<void> {
    await page.screenshot({ path: path.join(out, `${name}.png`) });
    const { render } = await debug(page, 'snapshot');
    stats[name] = { calls: render.calls, triangles: render.triangles };
    log(`${name}: ${render.calls} calls, ${render.triangles} triangles`);
}

async function hud(page: Page, shown: boolean): Promise<void> {
    await page.addStyleTag({ content: `body > *:not(canvas) { visibility: ${shown ? 'visible' : 'hidden'} !important; }` });
}

// Flat asphalt (the diner's lot), and stretches of other ground on Bulli Bay
const LOT = { x: 610, z: 62 };
const MAIN = { x: -446, z: -20, yaw: Math.PI / 2 };

const map = mapFor();
const height = (x: number, z: number) => Math.max(map.hf.spec.waterLevel, heightAt(map.hf, x, z));

// ---- Close-ups of standing cars at a given attitude ----
const ATTITUDES: Record<string, { pitch: number; roll: number; lift: number; steer: number }> = {
    rest: { pitch: 0, roll: 0, lift: 0, steer: 0 },
    dive: { pitch: 0.07, roll: 0, lift: -0.05, steer: 0 },
    squat: { pitch: -0.07, roll: 0, lift: -0.05, steer: 0 },
    // Turning left: leaning out to the right, left side up
    turn: { pitch: 0.02, roll: 0.1, lift: 0, steer: 0.45 },
    jump: { pitch: -0.12, roll: 0.06, lift: 0.9, steer: 0 },
    bottom: { pitch: 0, roll: 0, lift: -0.16, steer: 0.3 }
};

async function closeups(page: Page): Promise<void> {
    const cars = ['bulli', 'pickup', 'sport', 'beetle', 'jeep'];
    const names = cars.flatMap(car => Object.keys(ATTITUDES).map(attitude => `pose-${car}-${attitude}`)).filter(want);
    if (!names.length) return;
    await debug(page, 'placeLocalCar', MAIN.x, MAIN.z, MAIN.yaw);
    await hud(page, false);
    const { x, z } = LOT;
    const y = height(x, z);
    for (const name of names) {
        const [, car, attitude] = name.split('-');
        await debug(page, 'spawnCar', car, 0x7F9A6B, x, z, Math.PI / 2, ATTITUDES[attitude]);
        // From the front left at wheel height
        await debug(page, 'setCameraOverride', { position: [x + 4.6, y + 1.0, z - 5.4], lookAt: [x + 0.1, y + 0.75, z], fov: 34 } satisfies Pose);
        await sleep(900);
        await shoot(page, name);
        await debug(page, 'clearModels');
    }
    await debug(page, 'setCameraOverride', null);
    await hud(page, true);
}

async function main(): Promise<void> {
    fs.mkdirSync(out, { recursive: true });
    const server = await startServer();
    let browser: Browser | null = null;
    try {
        browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'] });
        const desktop = { ...devices['Desktop Chrome'], viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 };
        const page = await join(browser, desktop);
        await closeups(page);
        await page.context().close();
        fs.writeFileSync(path.join(out, 'stats.json'), JSON.stringify(stats, null, 2) + '\n');
    } finally {
        await browser?.close();
        server.kill();
    }
}

main().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.stack : error}\n`);
    process.exit(1);
});
