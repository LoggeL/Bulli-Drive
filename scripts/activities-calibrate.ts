// Star thresholds of the activities from the current sim
// (docs/sim-v3-design.md, 4): every car drives every activity as fast as a
// plain pursuit driver can (tools/activities/drive.ts), and the thresholds
// are set to shares of that. Run it again after every change to the physics
// or to the roads; it also reports activities that no longer work.
//
//   npx tsx scripts/activities-calibrate.ts                    # all maps, prints only
//   npx tsx scripts/activities-calibrate.ts --write            # and writes activities.json
//   npx tsx scripts/activities-calibrate.ts --map=bulli-bay --only=jump --cars=bulli,sport
//
// --only takes a part of an activity's ID or kind. Takes about a minute.

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseActivitiesFile } from '../src/shared/activities/schema.js';
import { MAP_IDS, isMapId, type MapId } from '../src/shared/map/registry.js';
import { CAR_CLASS_IDS, isCarClassId } from '../src/shared/sim/vehicleClasses.js';
import { mapFor } from '../src/server/maps.js';
import { formatActivities, proposeStars, reference, withStars } from '../tools/activities/calibrate.js';
import { checkActivities } from '../tools/activities/check.js';
import { bestResult } from '../tools/activities/drive.js';

const args = new Map(process.argv.slice(2).map(arg => {
    const [key, value = ''] = arg.replace(/^--/, '').split('=');
    return [key, value] as const;
}));
for (const key of args.keys()) {
    if (!['map', 'only', 'cars', 'write'].includes(key)) throw new Error(`unknown option --${key}`);
}
const maps: readonly MapId[] = args.has('map') ? args.get('map')!.split(',').filter(isMapId) : MAP_IDS;
const cars = args.has('cars') ? args.get('cars')!.split(',').filter(isCarClassId) : CAR_CLASS_IDS;
if (!maps.length || !cars.length) throw new Error('no such map or car');
const only = args.get('only') ?? '';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let problems = 0;
for (const mapId of maps) {
    const map = mapFor(mapId);
    console.log(`\n${mapId}  (${cars.join(' ')})`);
    for (const problem of checkActivities(map)) {
        problems++;
        console.log(`  PROBLEM ${problem}`);
    }
    const stars = new Map<string, ReturnType<typeof proposeStars>>();
    for (const activity of map.activities.activities) {
        if (!activity.id.includes(only) && !activity.kind.includes(only)) continue;
        const results = cars.map(car => bestResult(map, activity, car));
        const ref = reference(activity.kind, results);
        const reached = results.map(value => value ?? '-').join(' ');
        if (ref === null) {
            problems++;
            console.log(`  PROBLEM ${activity.kind} ${activity.id}: no car finished it, stars stay ${activity.stars.join('/')}`);
            continue;
        }
        const proposed = proposeStars(activity.kind, ref, activity.kind === 'stuntJump' ? activity.clear : undefined);
        const change = proposed.join('/') === activity.stars.join('/') ? 'as before' : `was ${activity.stars.join('/')}`;
        console.log(`  ${activity.kind.padEnd(10)}${activity.id.padEnd(20)}${proposed.join('/').padEnd(16)}${change.padEnd(22)}${reached}`);
        stars.set(activity.id, proposed);
    }
    if (!args.has('write')) continue;
    const file = path.join(root, 'src/shared/maps', mapId, 'activities.json');
    const parsed = parseActivitiesFile(JSON.parse(readFileSync(file, 'utf8')));
    if (!parsed.ok) throw new Error(`${file}:\n  ${parsed.errors.join('\n  ')}`);
    const activities = parsed.value.activities.map(activity => {
        const next = stars.get(activity.id);
        return next ? withStars(activity, next) : activity;
    });
    writeFileSync(file, formatActivities({ ...parsed.value, activities }));
    console.log(`  wrote ${path.relative(root, file)}`);
}
console.log(problems ? `\n${problems} problems` : '\nno problems');
