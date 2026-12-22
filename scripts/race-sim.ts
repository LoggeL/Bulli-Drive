// Races of the server bots, measured in the real race room
// (tools/race/fieldRace.ts, docs/sim-v3-design.md, 5.8). A tool for tuning
// the bots and the tracks, not a test.
//
//   npx tsx scripts/race-sim.ts                        # every track, medium bots, 6 seeds
//   npx tsx scripts/race-sim.ts --track=hill,dune --level=easy,medium,hard --seeds=10
//   npx tsx scripts/race-sim.ts --solo                 # one bot alone: track × class × level
//   npx tsx scripts/race-sim.ts --pace=0.8             # the player's seat drives slower
//   npx tsx scripts/race-sim.ts --stand=10             # ... touches nothing for 10 s after the start
//   npx tsx scripts/race-sim.ts --across=0.5           # ... stands across the road halfway round, all race
//
// The tracks run in parallel, one process each (--jobs=6).

import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadMap } from '../src/server/maps.js';
import { mapTracks } from '../src/shared/race/tracks/index.js';
import type { BotLevel, TrackId } from '../src/shared/race/types.js';
import { CAR_CLASS_IDS } from '../src/shared/sim/vehicleClasses.js';
import type { MapTrackDef } from '../src/shared/map/routeToTrack.js';
import { MAP_REGISTRY } from '../src/shared/map/registry.js';
import { driveTrack } from '../tools/map/driveTrack.js';
import { fieldRace, type FieldResult } from '../tools/race/fieldRace.js';

const arg = (name: string): string | undefined => process.argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const solo = process.argv.includes('--solo');
const tracks = arg('track')?.split(',');
const levels = (arg('level') ?? (solo ? 'easy,medium,hard' : 'medium')).split(',') as BotLevel[];
const seeds = Number(arg('seeds') ?? (solo ? 4 : 6));
const pace = Number(arg('pace') ?? 1);
const stand = Number(arg('stand') ?? 0);
const across = arg('across') === undefined ? undefined : Number(arg('across'));

const median = (values: number[]): number => values.length ? [...values].sort((a, b) => a - b)[values.length >> 1] : NaN;
const mean = (values: number[]): number => values.length ? values.reduce((a, b) => a + b, 0) / values.length : NaN;
const f = (v: number, width = 6, digits = 1): string => v.toFixed(digits).padStart(width);

function soloRow(mapId: string, track: string, level: BotLevel): string {
    const map = loadMap(mapId);
    const def = mapTracks(map)[track as TrackId] as unknown as MapTrackDef;
    let resets = 0, missed = 0, unfinished = 0, off = 0;
    const cells = CAR_CLASS_IDS.map(car => {
        const times: number[] = [];
        for (let seed = 1; seed <= seeds; seed++) {
            const run = driveTrack(map, def, car, level, seed);
            if (run.time === null) unfinished++;
            else times.push(run.time);
            resets += run.resets;
            missed += run.missedGates;
            off = Math.max(off, run.maxLineDistance);
        }
        return f(median(times));
    });
    return `${track.padEnd(21)} ${level.padEnd(6)} ${cells.join(' ')} | ${String(resets).padStart(3)} ${String(missed).padStart(3)} ${String(unfinished).padStart(3)} ${f(off, 5)}`;
}

function fieldRow(mapId: string, track: string, level: BotLevel): string {
    const map = loadMap(mapId);
    const runs: FieldResult[] = [];
    for (let seed = 1; seed <= seeds; seed++) runs.push(fieldRace({ map, track: track as TrackId, seed, level, player: { pace, stand, across } }));
    const finished = runs.map(run => run.racers.filter(r => r.time !== null).map(r => r.time!).sort((a, b) => a - b));
    const all = runs.flatMap(run => run.racers);
    const sum = (key: 'resets' | 'walls' | 'rams') => all.reduce((n, r) => n + r[key], 0) / runs.length;
    const player = runs.map(run => run.racers.find(r => r.player)!);
    return `${track.padEnd(21)} ${level.padEnd(6)} ${f(mean(finished.map(t => t[0])))} ${f(mean(finished.map(t => t[1] - t[0])), 5)} ${f(mean(finished.map(t => t[t.length - 1] - t[0])), 5)}`
        + ` ${f(mean(runs.map(r => r.leadChanges)), 5)} ${f(mean(runs.map(r => r.overtakes)), 5)} ${f(100 * mean(runs.map(r => r.duel)), 5, 0)}`
        + ` ${f(sum('resets'), 6, 2)} ${f(sum('walls'), 6, 2)} ${f(sum('rams'), 6, 2)} ${f(Math.max(...all.map(r => r.worstRam)), 5)}`
        + ` ${String(all.filter(r => r.status !== 'finished').length).padStart(3)} ${f(Math.max(...all.map(r => r.stalled)), 5)} ${f(mean(player.map(r => r.place)), 5)} ${f(mean(player.map(r => r.rammed)), 6, 2)}`
        // The field without the player: mean time, last one past its car, hardest hit into it
        + ` ${f(mean(runs.map(run => mean(run.racers.filter(r => !r.player && r.time !== null).map(r => r.time!)))))} ${f(mean(runs.map(r => r.away)), 5)} ${f(Math.max(...all.map(r => r.intoPlayer)), 5)}`;
}

if (process.send) {
    const [mapId, track] = process.env.RACE_SIM_JOB!.split('/');
    process.send(levels.map(level => solo ? soloRow(mapId, track, level) : fieldRow(mapId, track, level)).join('\n'));
} else {
    const jobs = Object.keys(MAP_REGISTRY).flatMap(mapId => loadMap(mapId).sources.tracks.tracks
        .filter(t => !tracks || tracks.some(name => t.id.includes(name))).map(t => `${mapId}/${t.id}`));
    console.log(solo
        ? `${'track'.padEnd(21)} level  ${CAR_CLASS_IDS.map(id => id.padStart(6)).join(' ')} | resets, missed gates, unfinished, farthest off the line (m); median time (s) of ${seeds} seeds`
        : `${'track'.padEnd(21)} level  winner   2nd  last  lead  over duel% resets  walls   rams worst dnf stall place rammed   bots  away  into   (${seeds} seeds, means per race)`);
    const rows = new Map<string, string>();
    let next = 0;
    const run = (): void => {
        const job = jobs[next++];
        if (!job) return;
        const child = fork(fileURLToPath(import.meta.url), process.argv.slice(2), { env: { ...process.env, RACE_SIM_JOB: job }, execArgv: process.execArgv });
        child.on('message', message => { rows.set(job, String(message)); });
        child.on('exit', () => {
            if (!rows.has(job)) rows.set(job, `${job} failed`);
            while (jobs.length && rows.has(jobs[0]!)) { console.log(rows.get(jobs.shift()!)); next--; }
            run();
        });
    };
    for (let i = 0; i < Number(arg('jobs') ?? 6); i++) run();
}
