import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { chromium, devices, type Browser, type BrowserContextOptions, type Page } from '@playwright/test';
import { mapFor } from '../src/server/maps.js';
import { heightAt } from '../src/shared/map/heightfield.js';

// Pictures of what the player sees of the car: wheels in their arches at a
// given pitch, roll and height, tyre marks, smoke and dust per surface, the
// camera modes, the gauge, on the desktop and on phones, what the sim does
// in the sandbox (drive-*), and the way over a kerb (kerb-*). Needs a build.
//
//   npm run build && npx tsx scripts/carview.ts --out=<dir> --port=<port>
//       [--only=a,b] [--fake] [--traffic] [--car=bulli] [--time=15]
//
// --time holds the clock of the day at this hour.
// --traffic lets the server's traffic drive (off otherwise, as in every E2E
// run) and adds the traffic views.
// --fake loads scripts/carview/fakeChassis.js into the page: stand-in values
// for attitude, wheels and drivetrain, to look at the rendering without the
// chassis simulation. fx-scrape and *-over force an attitude that way and are
// left out without it (drive-over rolls the car over with the real sim).

const args = new Map(process.argv.slice(2).map(arg => {
    const [key, value = 'true'] = arg.replace(/^--/, '').split('=');
    return [key, value] as const;
}));
const out = args.get('out') ?? 'screenshots/carview';
const port = Number(args.get('port') ?? 8310);
const only = args.get('only')?.split(',');
const time = Number(args.get('time') ?? 15);
const fake = args.has('fake');
const withTraffic = args.has('traffic');
const want = (name: string) => !only || only.some(part => name === part || (part.endsWith('*') && name.startsWith(part.slice(0, -1))));
const log = (message: string) => process.stderr.write(`[carview] ${message}\n`);
/** A view that forces its attitude: only with --fake. */
const forced = (name: string): boolean => {
    if (!fake) log(`${name}: left out, needs --fake`);
    return fake;
};
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type Vec3 = [number, number, number];
interface Pose { position: Vec3; lookAt: Vec3; fov?: number }
/* eslint-disable @typescript-eslint/no-explicit-any */
const debug = (page: Page, method: string, ...values: unknown[]): Promise<any> =>
    page.evaluate(([method, values]) => (window as any).__bulliDebug[method as string](...(values as unknown[])), [method, values] as const);

async function startServer(): Promise<ChildProcess> {
    const server = spawn(process.execPath, ['dist/server/index.js'], {
        env: { ...process.env, PORT: String(port), E2E: '1', GRACE_MS: '1000', ...(withTraffic ? { TRAFFIC_CARS: '13' } : {}) }, stdio: ['ignore', 'ignore', 'inherit']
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

async function join(browser: Browser, options: BrowserContextOptions, car = 'bulli', mode = 'freeroam', mapId = 'bulli-bay'): Promise<Page> {
    const context = await browser.newContext({ ...options, baseURL: `http://127.0.0.1:${port}` });
    const page = await context.newPage();
    page.on('pageerror', error => log(`page error: ${error.message}`));
    page.on('console', message => { if (message.type() === 'error') log(`console.error: ${message.text()}`); });
    // tsx wraps named functions in __name(), which the page does not have
    await page.addInitScript('window.__name = value => value;');
    await page.addInitScript(([car, mapId]) => {
        localStorage.setItem('bulli-car-type', car);
        localStorage.setItem('bulli-map-id', mapId);
    }, [car, mapId] as const);
    await page.goto(`/?e2e=1&time=${time}`);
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

let activeMap = mapFor();
const height = (x: number, z: number) => Math.max(activeMap.hf.spec.waterLevel, heightAt(activeMap.hf, x, z));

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

// ---- Driving: what the tyres throw up and leave behind ----
// Flat stretches of each ground (map, x, z, heading); do: what the driver does
interface Stretch { map: string; x: number; z: number; yaw: number; run: number; act: 'slide' | 'start' | 'roll' | 'brake' | 'wall' | 'scrape'; car?: string }
const STRETCHES: Record<string, Stretch> = {
    asphalt: { map: 'bulli-bay', x: -560, z: 100, yaw: Math.PI, run: 2600, act: 'slide' },
    start: { map: 'bulli-bay', x: -560, z: 100, yaw: Math.PI, run: 0, act: 'start' },
    brake: { map: 'bulli-bay', x: -560, z: 100, yaw: Math.PI, run: 2600, act: 'brake' },
    wall: { map: 'bulli-bay', x: -424, z: 505, yaw: Math.PI - 0.7, run: 0, act: 'wall' },
    scrape: { map: 'bulli-bay', x: -560, z: 100, yaw: Math.PI, run: 2600, act: 'scrape' },
    dirt: { map: 'bulli-bay', x: 720, z: -20, yaw: 0.785, run: 1900, act: 'slide', car: 'jeep' },
    sand: { map: 'bulli-bay', x: -620, z: -220, yaw: Math.PI, run: 2600, act: 'slide', car: 'beetle' },
    grass: { map: 'bulli-bay', x: -420, z: 400, yaw: 0, run: 2600, act: 'slide' },
    water: { map: 'bulli-bay', x: -650, z: -280, yaw: -2.0, run: 3300, act: 'roll', car: 'jeep' },
    snow: { map: 'alpen-pass', x: -900, z: -800, yaw: 0, run: 2600, act: 'slide', car: 'jeep' }
};

/** The camera beside the car, as it is now (side: left, m; back, up). */
async function beside(page: Page, side: number, back: number, up: number, fov = 45): Promise<void> {
    const { local } = await debug(page, 'snapshot');
    const { x, z, angle } = local;
    const fx = Math.sin(angle), fz = Math.cos(angle);
    const position: Vec3 = [x - fx * back + fz * side, height(x, z) + up, z - fz * back - fx * side];
    await debug(page, 'setCameraOverride', { position, lookAt: [x, height(x, z) + 0.6, z], fov } satisfies Pose);
}

async function effects(browser: Browser, options: BrowserContextOptions, prefix = 'fx'): Promise<void> {
    let page: Page | null = null;
    let at = '';
    for (const [name, spot] of Object.entries(STRETCHES)) {
        if (!want(`${prefix}-${name}`) || (spot.act === 'scrape' && !forced(`${prefix}-${name}`))) continue;
        const car = spot.car ?? 'bulli';
        if (at !== `${spot.map}/${car}`) {
            await page?.context().close();
            page = await join(browser, options, car, 'freeroam', spot.map);
            at = `${spot.map}/${car}`;
        }
        const p = page!;
        activeMap = mapFor(spot.map);
        await debug(p, 'placeLocalCar', spot.x, spot.z, spot.yaw);
        await sleep(1200);
        await p.keyboard.down('w');
        await sleep(spot.run);
        if (spot.act === 'slide') {
            await p.keyboard.down('a');
            await p.keyboard.down(' ');
            await sleep(750);
        } else if (spot.act === 'start') {
            await sleep(650);
        } else if (spot.act === 'brake') {
            await p.keyboard.up('w');
            await p.keyboard.down('s');
            await sleep(500);
        }
        if (spot.act === 'wall') {
            // Until something takes the speed away
            for (let i = 0, last = 0; i < 80; i++) {
                const { u } = (await debug(p, 'snapshot')).v2;
                if (last - u > 2) break;
                last = u;
                await sleep(30);
            }
        } else if (spot.act === 'scrape') {
            await p.evaluate(() => { (window as any).__fake.force = { roll: 0.5, scrape: 14 }; });
            await sleep(300);
        }
        await shoot(p, `${prefix}-${name}`);
        await beside(p, 6, 5, 1.8);
        await sleep(60);
        await shoot(p, `${prefix}-${name}-close`);
        for (const key of ['w', 'a', 's', ' ']) await p.keyboard.up(key);
        await p.evaluate(() => { if ((window as any).__fake) (window as any).__fake.force = {}; });
        await debug(p, 'setCameraOverride', null);
    }
    await page?.context().close();
}

// ---- The camera: its views, standing, in a corner, against a wall, over ----
const CAMERA_CARS = ['bulli', 'pickup', 'sport', 'beetle', 'jeep'];

async function camera(browser: Browser, options: BrowserContextOptions, prefix: string): Promise<void> {
    for (const car of CAMERA_CARS) {
        const names = ['near', 'far', 'hood', 'speed', 'corner', 'hoodcorner', 'brake', 'wall', 'over', 'orbit', 'reverse', 'turn'].filter(view => want(`${prefix}-${car}-${view}`) && (view !== 'over' || forced(`${prefix}-${car}-${view}`)));
        if (!names.length) continue;
        const page = await join(browser, options, car);
        // The flight from the menu to the car
        await page.waitForFunction(() => !document.body.classList.contains('in-menu'), undefined, { timeout: 30_000 });
        // With V, as the player does
        const mode = async (name: string) => {
            for (let i = 0; i < 3 && await page.evaluate(() => localStorage.getItem('bulli-camera') ?? 'near') !== name; i++) await page.keyboard.press('v');
        };
        for (const name of names) {
            const at = name === 'wall' ? { x: -424, z: 496, yaw: Math.PI / 2 } : name === 'near' || name === 'far' || name === 'hood' ? MAIN : { x: -560, z: 100, yaw: Math.PI };
            await debug(page, 'placeLocalCar', at.x, at.z, at.yaw);
            await mode(name === 'far' ? 'far' : name.startsWith('hood') ? 'hood' : 'near');
            await sleep(1200);
            const { keyboard } = page;
            if (name === 'over') await page.evaluate(() => { (window as any).__fake.force = { roll: 2.6 }; });
            if (name === 'reverse') { await keyboard.down('s'); await sleep(1600); }
            // The indicator: steering while standing, in its lit half
            if (name === 'turn') { await keyboard.down('a'); await sleep(1050); }
            if (name === 'speed' || name === 'brake' || name.endsWith('corner')) { await keyboard.down('w'); await sleep(2600); }
            if (name.endsWith('corner')) { await keyboard.down('a'); await sleep(550); }
            if (name === 'brake') { await keyboard.up('w'); await keyboard.down('s'); await sleep(350); }
            if (name === 'orbit') {
                const { width, height } = options.viewport!;
                await page.mouse.move(width / 2, height / 3);
                await page.mouse.down();
                await page.mouse.move(width / 2 + 330, height / 3 + 60, { steps: 5 });
            }
            await sleep(name === 'over' ? 900 : 120);
            await shoot(page, `${prefix}-${car}-${name}`);
            for (const key of ['w', 'a', 's']) await keyboard.up(key);
            if (name === 'orbit') await page.mouse.up();
            await page.evaluate(() => { if ((window as any).__fake) (window as any).__fake.force = {}; });
        }
        await page.context().close();
    }
}

// ---- In traffic: behind the densest group of cars, sliding past it ----
async function traffic(browser: Browser, options: BrowserContextOptions, prefix: string): Promise<void> {
    const names = ['follow', 'slide', 'side'].filter(view => want(`${prefix}-${view}`));
    if (!names.length || !withTraffic) return;
    const page = await join(browser, options);
    await page.waitForFunction(() => !document.body.classList.contains('in-menu'), undefined, { timeout: 30_000 });
    await sleep(12_000);
    for (const name of names) {
        // The one with most others within 70 m; its lane, 13 m behind it
        const { remotes } = await debug(page, 'snapshot');
        const cars = Object.values(remotes) as Array<{ x: number; z: number; angle: number }>;
        const near = (car: { x: number; z: number }) => cars.filter(other => Math.hypot(other.x - car.x, other.z - car.z) < 70).length;
        const [ahead] = cars.sort((a, b) => near(b) - near(a));
        log(`${cars.length} cars of traffic, ${near(ahead)} together`);
        await debug(page, 'placeLocalCar', ahead.x - Math.sin(ahead.angle) * 13, ahead.z - Math.cos(ahead.angle) * 13, ahead.angle);
        await page.keyboard.down('w');
        await sleep(name === 'follow' ? 700 : 1500);
        if (name === 'slide') {
            await page.keyboard.down('a');
            await page.keyboard.down(' ');
            await sleep(500);
        }
        if (name === 'side') await beside(page, 7, 3, 1.6);
        await sleep(60);
        await shoot(page, `${prefix}-${name}`);
        // The dearest frame of the next seconds
        let calls = 0, triangles = 0;
        for (let i = 0; i < 20; i++) {
            const { render } = await debug(page, 'snapshot');
            calls = Math.max(calls, render.calls);
            triangles = Math.max(triangles, render.triangles);
            await sleep(100);
        }
        log(`${prefix}-${name}: at most ${calls} calls, ${triangles} triangles in 2 s`);
        for (const key of ['w', 'a', ' ']) await page.keyboard.up(key);
        await debug(page, 'setCameraOverride', null);
    }
    await page.context().close();
}

// ---- What the sim really does, picture after picture ----
// In the sandbox (no server that corrects): pull away, brake hard, drift,
// jump, roll over and get up again. Next to the pictures the largest step of
// camera and car on the screen from one frame to the next.
async function drives(browser: Browser, options: BrowserContextOptions, prefix: string): Promise<void> {
    const names = ['launch', 'stop', 'drift', 'jump', 'over', 'flip'].filter(view => want(`${prefix}-${view}`));
    if (!names.length) return;
    const context = await browser.newContext({ ...options, baseURL: `http://127.0.0.1:${port}` });
    const page = await context.newPage();
    page.on('pageerror', error => log(`page error: ${error.message}`));
    await page.addInitScript('window.__name = value => value;');
    await page.addInitScript(car => localStorage.setItem('bulli-car-type', car), args.get('car') ?? 'bulli');
    await page.goto(`/?sandbox=1&e2e=1&time=${time}`);
    await page.waitForFunction(() => (window as any).__bulliDebug?.snapshot().local, undefined, { timeout: 90_000 });
    await page.locator('#splash-name-input').fill('Carview');
    await page.locator('#start-btn').click();
    await page.waitForFunction(() => !document.body.classList.contains('in-menu'), undefined, { timeout: 30_000 });
    await sleep(2500);
    await page.evaluate(() => {
        const w = window as any, debug = w.__bulliDebug;
        w.__push = null;
        debug.hooks.afterTick.push((vehicle: any) => {
            if (w.__push) Object.assign(vehicle.car.state, w.__push);
            w.__push = null;
        });
        w.__frames = [];
        const sample = () => {
            const box = debug.localCarScreenBox(), { camera, v2 } = debug.snapshot();
            if (box && v2) w.__frames.push({ t: performance.now(), x: (box.left + box.right) / 2, y: (box.top + box.bottom) / 2, camera: { ...camera }, pitch: v2.pitch, roll: v2.roll, yaw: v2.yaw, rpm: v2.rpm, gear: v2.gear, skid: v2.skid });
            requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
    });
    for (const name of names) {
        const { keyboard } = page;
        await debug(page, 'placeLocalCar', 0, 0, 0, name === 'jump' ? 24 : name === 'over' ? 14 : name === 'flip' ? 12 : name === 'launch' ? 0 : 20);
        await sleep(name === 'launch' ? 900 : 350);
        await page.evaluate(() => { (window as any).__frames.length = 0; });
        const push = (state: object) => page.evaluate(state => { (window as any).__push = state; }, state);
        if (name === 'launch') await keyboard.down('w');
        if (name === 'stop') await keyboard.down('s');
        if (name === 'drift') { await keyboard.down('w'); await keyboard.down('a'); await keyboard.down(' '); }
        if (name === 'jump') await push({ vy: 6, pitchRate: -0.5 });
        if (name === 'over') await push({ vy: 3.5, rollRate: 4.5 });
        if (name === 'flip') await push({ vy: 7, pitchRate: 4.4 });
        const shots = name === 'over' || name === 'flip' ? 9 : 5;
        const every = name === 'over' || name === 'flip' ? 620 : name === 'launch' ? 700 : 300;
        for (let i = 0; i < shots; i++) {
            await sleep(every);
            await page.screenshot({ path: path.join(out, `${prefix}-${name}-${i}.png`) });
        }
        for (const key of ['w', 'a', 's', ' ']) await keyboard.up(key);
        const frames = await page.evaluate(() => (window as any).__frames) as any[];
        fs.writeFileSync(path.join(out, `${prefix}-${name}.json`), JSON.stringify(frames));
        // Beyond what 60 frames a second move: a jump is large for its time
        let screen = 0, camera = 0;
        for (let i = 1; i < frames.length; i++) {
            const a = frames[i - 1], b = frames[i], ticks = Math.max(1, (b.t - a.t) * 0.06);
            screen = Math.max(screen, Math.hypot(b.x - a.x, b.y - a.y) / ticks);
            camera = Math.max(camera, Math.hypot(b.camera.x - a.camera.x, b.camera.y - a.camera.y, b.camera.z - a.camera.z) / ticks);
        }
        const most = (key: string) => Math.max(...frames.map(frame => Math.abs(frame[key])));
        log(`${prefix}-${name}: ${frames.length} frames, per 1/60 s at most ${(screen * 100).toFixed(1)} % of the screen, camera ${camera.toFixed(2)} m; `
            + `pitch ${most('pitch').toFixed(2)}, roll ${most('roll').toFixed(2)}, rpm ${most('rpm').toFixed(0)}, gear ${most('gear')}, skid ${most('skid')}`);
    }
    await context.close();
}

// ---- Over a kerb, frame after frame ----
// Where the road runs north between two yards (dock-2): the car goes east
// over the kerb of the near lane. `from` and `at`: its place and the place of
// the pictures along its way, measured from the kerb (m)
const KERB = { x: -316, z: 620 };
interface KerbRun { yaw: number; from: number; speed: number; key?: string; at: number[]; camera: () => Pose; other?: boolean }
const east = Math.PI / 2;
const ground = (x: number, z: number, up: number): Vec3 => [x, height(x, z) + up, z];
const besideKerb = (): Pose => ({ position: ground(KERB.x + 0.4, KERB.z + 6.2, 0.75), lookAt: ground(KERB.x + 0.4, KERB.z, 0.55), fov: 40 });
const KERB_RUNS: Record<string, KerbRun> = {
    slow: { yaw: east, from: -4, speed: 2, key: 'w', at: [-1.75, -1.45, -1.3, -1.1, -0.7, 0, 0.9, 1.2, 1.5, 2.6], camera: besideKerb },
    oblique: {
        yaw: east - 1.05, from: -7, speed: 7, at: [-2.4, -1.6, -1, -0.4, 0.4, 1.2, 2.2, 3.4],
        camera: () => ({ position: ground(KERB.x + 1.6, KERB.z + 7.5, 0.8), lookAt: ground(KERB.x - 0.2, KERB.z, 0.5), fov: 44 })
    },
    // Seen by another player
    other: { yaw: east, from: -9, speed: 6, key: 'w', at: [-1.75, -1.4, -1, 0, 1.2, 2.2], camera: besideKerb, other: true },
    fast: { yaw: east, from: -34, speed: 16.7, key: 'w', at: [-2, -1.4, -0.9, -0.3, 0.3, 0.9, 1.5, 2.1, 2.7, 3.3, 4, 5], camera: besideKerb },
    along: {
        yaw: 0, from: -9, speed: 9, at: [-5, -3, -1, 0.5, 2, 3],
        camera: () => ({ position: ground(KERB.x - 1.4, KERB.z + 9, 0.7), lookAt: ground(KERB.x, KERB.z, 0.5), fov: 40 })
    },
    // On the handbrake: marks and smoke on both sides of the edge
    skid: {
        yaw: 0.35, from: -9, speed: 15, key: ' ', at: [-1, 2, 4.5],
        camera: () => ({ position: ground(KERB.x - 2.6, KERB.z - 8.5, 2.2), lookAt: ground(KERB.x + 0.6, KERB.z + 1, 0.2), fov: 46 })
    }
};

async function kerbs(browser: Browser, options: BrowserContextOptions, prefix: string): Promise<void> {
    const names = Object.keys(KERB_RUNS).filter(view => want(`${prefix}-${view}`));
    if (!names.length) return;
    activeMap = mapFor();
    const player = async (car: string) => {
        const page = await join(browser, { ...options, viewport: { width: 1280, height: 720 } }, car);
        await page.waitForFunction(() => !document.body.classList.contains('in-menu'), undefined, { timeout: 30_000 });
        await hud(page, false);
        return page;
    };
    const page = await player(args.get('car') ?? 'bulli');
    // The one who drives past while the first looks on
    const driver = names.some(name => KERB_RUNS[name].other) ? await player('beetle') : null;
    if (driver) await debug(driver, 'placeLocalCar', MAIN.x, MAIN.z, MAIN.yaw);
    // Every frame as it was drawn, with the car's place in it. This callback
    // runs after the game's, so the canvas still holds the picture
    await page.evaluate(() => {
        const w = window as any;
        w.__kerbFrames = null;
        const canvas = [...document.querySelectorAll('canvas')].sort((a, b) => b.width * b.height - a.width * a.height)[0];
        const grab = () => {
            if (w.__kerbFrames) {
                const { v2, remotes } = w.__bulliDebug.snapshot();
                const { x, z, body } = w.__kerbOther ? Object.values(remotes)[0] as any : v2;
                w.__kerbFrames.push({ t: performance.now(), x, z, u: v2.u, body, image: canvas.toDataURL('image/jpeg', 0.92) });
            }
            requestAnimationFrame(grab);
        };
        requestAnimationFrame(grab);
    });
    for (const name of names) {
        const run = KERB_RUNS[name];
        const fx = Math.sin(run.yaw), fz = Math.cos(run.yaw);
        const last = Math.max(...run.at) + 0.6;
        const at = run.other ? driver! : page;
        if (run.other) await debug(page, 'placeLocalCar', KERB.x - 4, KERB.z - 14, 0);
        await debug(page, 'setCameraOverride', run.camera());
        await debug(at, 'placeLocalCar', KERB.x + fx * (run.from - 3), KERB.z + fz * (run.from - 3), run.yaw);
        await sleep(1200);
        await page.evaluate(other => { const w = window as any; w.__kerbOther = other; w.__kerbFrames = []; }, run.other ?? false);
        await debug(at, 'placeLocalCar', KERB.x + fx * run.from, KERB.z + fz * run.from, run.yaw, run.speed);
        if (run.key) await at.keyboard.down(run.key);
        const there = async () => {
            const { x, z } = (await debug(at, 'snapshot')).v2;
            return (x - KERB.x) * fx + (z - KERB.z) * fz;
        };
        for (let i = 0; i < 200 && await there() < last; i++) await sleep(30);
        if (run.other) await sleep(400);
        const frames = await page.evaluate(() => { const w = window as any, frames = w.__kerbFrames; w.__kerbFrames = null; return frames; }) as any[];
        if (run.key) await at.keyboard.up(run.key);
        const along = (frame: any) => (frame.x - KERB.x) * fx + (frame.z - KERB.z) * fz;
        const placed = frames.findIndex(frame => Math.abs(along(frame) - run.from) < 1.5);
        const driven = frames.slice(Math.max(0, placed));
        run.at.forEach((at, i) => {
            const best = driven.reduce((a, b) => (Math.abs(along(b) - at) < Math.abs(along(a) - at) ? b : a));
            fs.writeFileSync(path.join(out, `${prefix}-${name}-${String(i).padStart(2, '0')}.jpg`), Buffer.from(best.image.split(',')[1], 'base64'));
        });
        fs.writeFileSync(path.join(out, `${prefix}-${name}.json`), JSON.stringify(driven.map(({ image: _image, ...rest }) => ({ ...rest, along: along(rest) }))));
        if (run.other) await debug(at, 'placeLocalCar', MAIN.x, MAIN.z, MAIN.yaw);
        log(`${prefix}-${name}: ${driven.length} frames, ${(driven.at(-1).u * 3.6).toFixed(0)} km/h at the end`);
    }
    await driver?.context().close();
    await page.context().close();
}

async function main(): Promise<void> {
    fs.mkdirSync(out, { recursive: true });
    const server = await startServer();
    let browser: Browser | null = null;
    try {
        browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'] });
        const desktop = { ...devices['Desktop Chrome'], viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 };
        if (!only || only.some(part => part.startsWith('pose'))) {
            const page = await join(browser, desktop);
            await closeups(page);
            await page.context().close();
        }
        await effects(browser, desktop);
        await camera(browser, desktop, 'cam');
        const { defaultBrowserType: _browser, ...portrait } = devices['iPhone 13'];
        const { defaultBrowserType: _browser2, ...landscape } = devices['iPhone 13 landscape'];
        await camera(browser, portrait, 'portrait');
        await camera(browser, landscape, 'landscape');
        await drives(browser, desktop, 'drive');
        await kerbs(browser, desktop, 'kerb');
        await traffic(browser, desktop, 'traffic');
        await traffic(browser, portrait, 'traffic-portrait');
        await traffic(browser, landscape, 'traffic-landscape');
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
