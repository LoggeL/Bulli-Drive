import { devices, type Page } from '@playwright/test';
import type { RaceDebugSnapshot } from '../../src/client/e2eHook.js';
import { test, expect, joinGame, placeOnClearRunway, waitFrames, debugCall } from '../e2e/fixtures.js';

// The touch HUD of the Party in eight phone and tablet viewports: no
// control, panel or prompt covers another or leaves the screen, nothing
// stands before the road ahead, DRIFT lies in the corner of the right
// thumb and RESET far from it, the room chip stays clear of the map and
// the controls, and the controls stay off the standing car and clear of the
// sandbox banner (?sandbox=1, same CSS). The same for an attempt and a
// result of the open world (activities.css), which stand in for the score
// pill and the powerups. Then, on the same page (a second page load costs the job some
// 10 s), the race HUD (docs/phase-2-design.md, 17.5): the race pill,
// BRAKE, and the countdown, the banner and the GO zone clear of the
// controls. On the way it is the race's path on the phone: the room chip,
// the lobby, READY, the countdown, racing. A layout measurement rather
// than a user path, so it runs in the render job beside the E2E suite;
// the touch path itself is tests/e2e/mobile.spec.ts, the race's finish,
// results and rematch tests/client/raceUi.test.ts, raceModel.test.ts,
// tests/server/raceRoom.test.ts and the bot race in
// tests/integration/race.test.ts.

// iPhone 13 with touch, rendered by Chromium like the rest of the project
const { defaultBrowserType: _browser, ...iPhone13 } = devices['iPhone 13'];
test.use(iPhone13);

type Box = { x: number; y: number; width: number; height: number };

const overlaps = (a: Box, b: Box) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
const round = (box: Box) => `[${Math.round(box.x)}..${Math.round(box.x + box.width)}]x[${Math.round(box.y)}..${Math.round(box.y + box.height)}]`;

// Touch HUD elements that must never cover each other, with the reset
// prompt shown: it appears exactly when the player is stuck
const HUD = [
    '#btn-drift', '#btn-boost', '#btn-autogas', '#btn-reset', '#btn-shoot', '#btn-honk', '#btn-camera',
    '#joystick-move', '#interaction-prompt', '#drive-meter', '#map-panel', '#score-container', '#player-list'
];
// What an open world drive shows instead of the pill: the attempt under way
// and the card of a result
const DRIVE_HUD = [...HUD.filter(selector => selector !== '#score-container' && selector !== '#btn-shoot'), '.activity-live', '.activity-card'];
// Touch controls, which must also stay off the car itself (standing on
// the runway of the driving tests) and clear of the sandbox banner
const CONTROLS = ['#btn-drift', '#btn-boost', '#btn-autogas', '#btn-reset', '#btn-shoot', '#btn-honk', '#btn-camera', '#joystick-move'];

/**
 * The road ahead: the middle of the picture from above the horizon (a third
 * down) to the car, 24 % of the width sideways and 56 % upright.
 */
function roadAhead(width: number, height: number, car: CarBox): Box {
    const upright = height > width;
    const half = width * (upright ? 0.28 : 0.12);
    const top = height * (upright ? 0.28 : 0.2);
    return { x: width / 2 - half, y: top, width: 2 * half, height: car.bottom - top };
}

interface CarBox { left: number; right: number; top: number; bottom: number }

// The car's screen box in CSS pixels, once the camera has caught up with
// the new viewport: two reads with rendered frames between them agree (on
// a busy runner two reads a fixed time apart can see the same frame,
// before the camera took the new aspect)
async function carBox(page: Page, width: number, height: number): Promise<CarBox> {
    const read = () => page.evaluate(() => (window as unknown as {
        __bulliDebug: { localCarScreenBox(): CarBox | null };
    }).__bulliDebug.localCarScreenBox());
    let previous: CarBox | null = null;
    let done: CarBox | null = null;
    await expect.poll(async () => {
        await waitFrames(page, 2);
        const box = await read();
        const stable = !!box && !!previous
            && Math.abs(box.left - previous.left) * width < 1 && Math.abs(box.right - previous.right) * width < 1
            && Math.abs(box.top - previous.top) * height < 1 && Math.abs(box.bottom - previous.bottom) * height < 1;
        previous = box;
        done = box;
        return stable;
    }, { intervals: [0], timeout: 60_000 }).toBe(true);
    const box = done!;
    return { left: box.left * width, right: box.right * width, top: box.top * height, bottom: box.bottom * height };
}

// The narrowest and the most common phone upright and on its side, the
// tablet both ways (a 320 x 658 and a 360 x 640 phone lie between the
// first two and never failed alone); a common Android phone on its side with
// the browser's bars, and a large phone, wider than the tablets begin
const VIEWPORTS = [
    { name: 'iPhone 13', width: 390, height: 664 },
    { name: 'iPhone SE', width: 320, height: 568 },
    { name: 'iPhone 13 landscape', width: 750, height: 342 },
    { name: 'iPhone SE landscape', width: 568, height: 320 },
    { name: 'Android landscape', width: 780, height: 290 },
    { name: 'iPhone 15 Pro Max landscape', width: 932, height: 430 },
    { name: 'iPad portrait', width: 768, height: 1024 },
    { name: 'iPad landscape', width: 1024, height: 768 }
];

test('the Party, open world and race touch HUD in eight viewports: nothing overlaps, car and road stay free', async ({ openPlayer }) => {
    const player = await openPlayer('touch-hud');
    const { page } = player;
    await joinGame(player, 'E2E Touch HUD', '', 'party');
    await expect(page.locator('#btn-shoot')).toBeVisible();
    await expect(page.locator('#score-container')).toBeVisible();
    // The server spawns the car at a random spot, and the terrain and the
    // buildings there shift its screen box by a few pixels; measured on
    // the same flat stretch of road, facing +z, the layout check does not
    // depend on where the car happened to spawn
    await placeOnClearRunway(page);

    // With the reset prompt and the sandbox banner (injected: the sandbox
    // page has it, with the same CSS)
    await page.evaluate(() => {
        const banner = document.createElement('div');
        banner.id = 'sandbox-banner';
        banner.innerHTML = '<span class="sandbox-title">SANDBOX</span>'
            + '<button type="button"><span class="key">N</span> Reset dummies</button>'
            + '<button type="button"><span class="key">C</span> Switch car</button>';
        document.getElementById('ui-overlay')!.appendChild(banner);
    });
    // The final layout counts: .control-btn animates its size (transition:
    // all 0.1s), which a slow CI runner can still be in after a resize
    await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; }' });
    const problems: string[] = [];
    for (const viewport of VIEWPORTS) {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        // The car stands (auto-gas starts with the first touch of the
        // stick), and the reset hint is what is measured, not a powerup's
        // own, longer text
        await page.evaluate(() => {
            const prompt = document.getElementById('interaction-prompt')!;
            prompt.textContent = 'HOLD RESET BUTTON';
            prompt.style.transition = 'none';
            prompt.classList.remove('hidden');
        });
        const car = await carBox(page, viewport.width, viewport.height);
        const boxes = await Promise.all(HUD.map(async selector => ({ selector, box: await page.locator(selector).boundingBox() })));
        for (const { selector, box } of boxes) {
            if (!box) problems.push(`${viewport.name}: ${selector} not shown`);
            else if (box.x < 0 || box.x + box.width > viewport.width) problems.push(`${viewport.name}: ${selector} off screen ${round(box)}`);
        }
        for (let i = 0; i < boxes.length; i++) {
            for (let j = i + 1; j < boxes.length; j++) {
                const a = boxes[i].box, b = boxes[j].box;
                if (a && b && overlaps(a, b)) problems.push(`${viewport.name}: ${boxes[i].selector} ${round(a)} overlaps ${boxes[j].selector} ${round(b)}`);
            }
        }
        const road = roadAhead(viewport.width, viewport.height, car);
        for (const { selector, box } of boxes) {
            if (box && selector !== '#interaction-prompt' && overlaps(box, road)) problems.push(`${viewport.name}: ${selector} ${round(box)} stands before the road ${round(road)}`);
        }
        problems.push(...thumbProblems(viewport, boxes));
        problems.push(...await driveHudProblems(page, viewport, road));
        problems.push(...await goalLineProblems(page, viewport, road));
        // The room chip (inside #player-list) stays clear of the map and the controls
        const chip = (await page.locator('#room-chip').boundingBox())!;
        if (chip.x < 0 || chip.x + chip.width > viewport.width) problems.push(`${viewport.name}: #room-chip off screen ${round(chip)}`);
        for (const { selector, box } of boxes) {
            if (box && (selector === '#map-panel' || CONTROLS.includes(selector)) && overlaps(chip, box)) {
                problems.push(`${viewport.name}: #room-chip ${round(chip)} overlaps ${selector} ${round(box)}`);
            }
        }
        const banner = (await page.locator('#sandbox-banner').boundingBox())!;
        const carRect = { x: car.left, y: car.top, width: car.right - car.left, height: car.bottom - car.top };
        for (const { selector, box } of boxes) {
            if (!box || !CONTROLS.includes(selector)) continue;
            if (overlaps(box, carRect)) problems.push(`${viewport.name}: ${selector} ${round(box)} covers the car ${round(carRect)}`);
            if (overlaps(box, banner)) problems.push(`${viewport.name}: the sandbox banner ${round(banner)} covers ${selector} ${round(box)}`);
        }
    }
    expect(problems, 'the Party HUD').toEqual([]);

    // ---- The race, by the room chip ----
    await page.evaluate(() => {
        document.getElementById('sandbox-banner')!.remove();
        document.getElementById('interaction-prompt')!.classList.add('hidden');
    });
    await page.setViewportSize(iPhone13.viewport);
    await page.locator('#room-chip').tap();
    await page.locator('.room-option[data-room="race"]').tap();
    await expect.poll(async () => (await debugCall<RaceDebugSnapshot | null>(page, 'race'))?.phase).toBe('lobby');
    await checkRaceHud(page);
});

/** DRIFT in the corner, BOOST next to it, the rest farther out and no target under 48 px. */
function thumbProblems(viewport: { name: string; width: number; height: number }, boxes: Array<{ selector: string; box: Box | null }>): string[] {
    const problems: string[] = [];
    const reach = new Map<string, number>();
    for (const { selector, box } of boxes) {
        if (!box || !selector.startsWith('#btn-')) continue;
        if (Math.min(box.width, box.height) < 48) problems.push(`${viewport.name}: ${selector} ${round(box)} is under 48 px`);
        reach.set(selector, Math.hypot(viewport.width - box.x - box.width / 2, viewport.height - box.y - box.height / 2));
    }
    const order = [...reach].sort((a, b) => a[1] - b[1]).map(([selector]) => selector);
    if (order[0] !== '#btn-drift') problems.push(`${viewport.name}: ${order[0]} is closer to the thumb than DRIFT`);
    if (!order.slice(1, 3).includes('#btn-boost')) problems.push(`${viewport.name}: BOOST is not next to the thumb: ${order.join(' ')}`);
    const drift = boxes.find(entry => entry.selector === '#btn-drift')?.box, reset = boxes.find(entry => entry.selector === '#btn-reset')?.box;
    if (drift && reset) {
        const gap = Math.hypot(Math.max(0, drift.x - reset.x - reset.width, reset.x - drift.x - drift.width), Math.max(0, drift.y - reset.y - reset.height));
        if (gap < 60) problems.push(`${viewport.name}: RESET is ${Math.round(gap)} px from DRIFT`);
    }
    return problems;
}

/** An attempt under way and the card of a result, as activities/hud.ts shows them, with long names. */
async function driveHudProblems(page: Page, viewport: { name: string; width: number; height: number }, road: Box): Promise<string[]> {
    await page.evaluate(() => {
        document.body.classList.replace('room-party', 'room-freeroam');
        const set = (selector: string, text: string) => { document.querySelector(selector)!.textContent = text; };
        set('.activity-live-name', 'Rattlesnake Canyon Road');
        set('.activity-live-note', '★★★ until 1:45.0 · 11/12');
        set('.activity-live-value', '1:32.4');
        const card = document.querySelector<HTMLElement>('.activity-card')!;
        card.innerHTML = '<canvas class="activity-icon" width="72" height="72"></canvas>'
            + '<span class="activity-card-text"><span class="activity-card-eyebrow">Room record</span><strong class="activity-card-title">Rattlesnake Canyon Road</strong>'
            + '<span class="activity-card-note">New best, was 1:35.21 · next star 1:30</span></span>'
            + '<span class="activity-card-side"><span class="activity-stars"><i class="won">★</i><i class="won">★</i><i>★</i></span><strong class="activity-card-value">1:32.40</strong></span>';
        document.querySelector<HTMLElement>('.activity-live')!.hidden = false;
        card.hidden = false;
    });
    const boxes = await Promise.all(DRIVE_HUD.map(async selector => ({ selector, box: await page.locator(selector).boundingBox() })));
    await page.evaluate(() => {
        document.querySelector<HTMLElement>('.activity-live')!.hidden = true;
        document.querySelector<HTMLElement>('.activity-card')!.hidden = true;
        document.body.classList.replace('room-freeroam', 'room-party');
    });
    const problems: string[] = [];
    for (const [i, { selector, box }] of boxes.entries()) {
        if (!box) {
            problems.push(`${viewport.name}: ${selector} not shown in the open world`);
            continue;
        }
        if (!selector.startsWith('.activity')) continue;
        if (box.x < 0 || box.x + box.width > viewport.width) problems.push(`${viewport.name}: ${selector} off screen ${round(box)}`);
        if (overlaps(box, road)) problems.push(`${viewport.name}: ${selector} ${round(box)} stands before the road ${round(road)}`);
        for (const [j, other] of boxes.entries()) {
            if (j === i || !other.box || (j < i && other.selector.startsWith('.activity'))) continue;
            if (overlaps(box, other.box)) problems.push(`${viewport.name}: ${selector} ${round(box)} overlaps ${other.selector} ${round(other.box)}`);
        }
    }
    return problems;
}

/** The line with the next goal, and the card of a go without a star: both are read while driving, so nothing of them may be cut off. */
async function goalLineProblems(page: Page, viewport: { name: string; width: number; height: number }, road: Box): Promise<string[]> {
    const problems: string[] = [];
    for (const selector of ['#activity-hint', '.activity-card']) {
        const cut = await page.evaluate(shown => {
            const hint = document.querySelector<HTMLElement>('#activity-hint')!, card = document.querySelector<HTMLElement>('.activity-card')!;
            hint.querySelector('.activity-hint-name')!.textContent = 'Rattlesnake Canyon · 1230 m';
            hint.querySelector('.activity-hint-task')!.textContent = 'Average 110 km/h for ★ · Velvet Green';
            card.innerHTML = '<canvas class="activity-icon" width="72" height="72"></canvas>'
                + '<span class="activity-card-text"><span class="activity-card-eyebrow plain">Speed trap</span><strong class="activity-card-title">Mission Street</strong>'
                + '<span class="activity-card-note"><span>First star at 85 km/h</span><span class="activity-card-more"> · Your best 80 km/h</span></span></span>'
                + '<span class="activity-card-side"><span class="activity-stars"><i>★</i><i>★</i><i>★</i></span><strong class="activity-card-value">144 km/h</strong></span>';
            hint.hidden = shown !== '#activity-hint';
            card.hidden = !hint.hidden;
            const parts = hint.hidden ? ['.activity-card-title', '.activity-card-note'] : ['.activity-hint-name', '.activity-hint-task'];
            return parts.filter(part => {
                const node = document.querySelector<HTMLElement>(part)!;
                return node.getClientRects().length === 0 || node.scrollWidth > node.clientWidth;
            });
        }, selector);
        // The task may lose its last word on the narrowest screen, never what to do
        for (const part of cut) if (part !== '.activity-hint-task' || viewport.width >= 640) problems.push(`${viewport.name}: ${part} is cut off`);
        const box = await page.locator(selector).boundingBox();
        if (!box) problems.push(`${viewport.name}: ${selector} not shown`);
        else if (overlaps(box, road)) problems.push(`${viewport.name}: ${selector} ${round(box)} stands before the road ${round(road)}`);
        for (const control of DRIVE_HUD.filter(entry => !entry.startsWith('.activity'))) {
            const other = await page.locator(control).boundingBox();
            if (box && other && overlaps(box, other)) problems.push(`${viewport.name}: ${selector} ${round(box)} overlaps ${control} ${round(other)}`);
        }
    }
    await page.evaluate(() => {
        for (const selector of ['#activity-hint', '.activity-card']) document.querySelector<HTMLElement>(selector)!.hidden = true;
    });
    return problems;
}

// The race: the pill instead of the score, BRAKE instead of shooting
const RACE_HUD = [
    '#btn-drift', '#btn-boost', '#btn-autogas', '#btn-reset', '#btn-brake', '#btn-honk', '#btn-camera',
    '#joystick-move', '#drive-meter', '#map-panel', '#race-hud', '#player-list'
];
const RACE_CONTROLS = ['#btn-drift', '#btn-boost', '#btn-autogas', '#btn-reset', '#btn-brake', '#btn-honk', '#btn-camera', '#joystick-move'];
// Shown for moments (the countdown, a banner, the GO zone before green):
// never over a control, the pill, the map or the room chip
const RACE_TRANSIENT = ['#race-countdown', '#race-banner', '#race-go'];

async function checkRaceHud(page: Page): Promise<void> {
    await expect(page.locator('#race-lobby')).toBeVisible();
    // Auto-gas off: the car stands on the grid while the bots race the
    // Downtown Loop (three laps, time enough for the eight viewports)
    if (await page.locator('#btn-autogas').getAttribute('aria-pressed') === 'true') {
        await page.evaluate(() => document.getElementById('btn-autogas')!.click());
    }
    await expect(page.locator('#btn-autogas')).toHaveAttribute('aria-pressed', 'false');
    await page.locator('#race-ready').tap();
    await expect.poll(async () => {
        const race = await debugCall<RaceDebugSnapshot | null>(page, 'race');
        return !!race && race.phase === 'racing' && race.tick > race.startTick! + 60;
    }, { timeout: 30_000 }).toBe(true);
    await expect(page.locator('#race-hud')).toBeVisible();
    await expect(page.locator('#btn-brake')).toBeVisible();
    await expect(page.locator('#btn-shoot')).toBeHidden();
    // The transient parts as they look at their fullest (the race client
    // hides them again every frame, so the style keeps them up)
    await page.addStyleTag({
        content: '#race-countdown[hidden], #race-banner[hidden] { display: flex !important; } #race-go[hidden] { display: block !important; }'
    });
    await page.evaluate(() => {
        document.querySelectorAll('.race-lights span').forEach(light => light.classList.add('on'));
        document.getElementById('race-count-label')!.textContent = '1';
        document.getElementById('race-banner')!.textContent = 'PERFECT START!';
    });
    const problems: string[] = [];
    for (const viewport of VIEWPORTS) {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        const car = await carBox(page, viewport.width, viewport.height);
        const boxes = await Promise.all(RACE_HUD.map(async selector => ({ selector, box: await page.locator(selector).boundingBox() })));
        for (const { selector, box } of boxes) {
            if (!box) problems.push(`${viewport.name}: ${selector} not shown`);
            else if (box.x < 0 || box.x + box.width > viewport.width) problems.push(`${viewport.name}: ${selector} off screen ${round(box)}`);
        }
        for (let i = 0; i < boxes.length; i++) {
            for (let j = i + 1; j < boxes.length; j++) {
                const a = boxes[i].box, b = boxes[j].box;
                if (a && b && overlaps(a, b)) problems.push(`${viewport.name}: ${boxes[i].selector} ${round(a)} overlaps ${boxes[j].selector} ${round(b)}`);
            }
        }
        const carRect = { x: car.left, y: car.top, width: car.right - car.left, height: car.bottom - car.top };
        for (const { selector, box } of boxes) {
            if (box && RACE_CONTROLS.includes(selector) && overlaps(box, carRect)) {
                problems.push(`${viewport.name}: ${selector} ${round(box)} covers the car ${round(carRect)}`);
            }
        }
        const road = roadAhead(viewport.width, viewport.height, car);
        for (const { selector, box } of boxes) {
            if (box && overlaps(box, road)) problems.push(`${viewport.name}: ${selector} ${round(box)} stands before the road ${round(road)}`);
        }
        problems.push(...thumbProblems(viewport, boxes));
        const chip = (await page.locator('#room-chip').boundingBox())!;
        for (const selector of RACE_TRANSIENT) {
            const own = await page.locator(selector).boundingBox();
            if (!own) {
                problems.push(`${viewport.name}: ${selector} not shown`);
                continue;
            }
            if (own.x < 0 || own.x + own.width > viewport.width) problems.push(`${viewport.name}: ${selector} off screen ${round(own)}`);
            if (overlaps(own, chip)) problems.push(`${viewport.name}: ${selector} ${round(own)} overlaps #room-chip`);
            for (const { selector: other, box } of boxes) {
                if (!box || other === '#player-list') continue;
                if (overlaps(own, box)) problems.push(`${viewport.name}: ${selector} ${round(own)} overlaps ${other} ${round(box)}`);
            }
        }
    }
    expect(problems, 'the race HUD').toEqual([]);
}
