// What the picture scripts of this directory share (keyart.ts, map-cards.ts):
// the production server in E2E mode, Chromium on the GPU, cwebp.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { chromium, type Browser } from '@playwright/test';

/** The command line's --key=value pairs. */
export function options(): Record<string, string | undefined> {
    return Object.fromEntries(process.argv.slice(2).map(arg => {
        const [key, value = ''] = arg.replace(/^--/, '').split('=');
        return [key, value];
    }));
}

export const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export async function startServer(port: number): Promise<ChildProcess> {
    if (!fs.existsSync('dist/server/index.js')) throw new Error('No production build - run "npm run build" first');
    const server = spawn(process.execPath, ['dist/server/index.js'], {
        env: { ...process.env, PORT: String(port), E2E: '1' },
        stdio: ['ignore', 'ignore', 'inherit']
    });
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
        if (server.exitCode !== null) throw new Error(`Server exited with code ${server.exitCode}`);
        try {
            if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) return server;
        } catch { /* not up yet */ }
        await sleep(200);
    }
    server.kill();
    throw new Error('Server did not start within 30 s');
}

/** Headless Chromium on the GPU (ANGLE/Metal on macOS). */
export function launchBrowser(): Promise<Browser> {
    return chromium.launch({ args: ['--use-gl=angle', '--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'] });
}

export function cwebp(input: string, output: string, args: string[]): void {
    const result = spawnSync('cwebp', [...args, input, '-o', output], { encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`cwebp failed: ${result.stderr}`);
}
