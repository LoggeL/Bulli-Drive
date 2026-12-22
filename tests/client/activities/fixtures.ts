import type { ActivityDef, MapActivities } from '../../../src/shared/activities/schema.js';

// A small set with one activity of each sort the tests of the display need.
// The thresholds are round numbers of their own, not those of a map.

export const TRAP: ActivityDef = { id: 'trap', kind: 'speedTrap', name: 'Quay', x: 0, z: 100, yaw: 0, width: 10, stars: [90, 120, 150] };
export const JUMP: ActivityDef = { id: 'jump', kind: 'stuntJump', name: 'Dune', x: 50, z: 0, yaw: 0, width: 8, length: 6, stars: [10, 20, 30] };
export const RUN: ActivityDef = {
    id: 'run', kind: 'timeRun', name: 'Loop', stars: [60, 45, 30],
    gates: [{ x: 0, z: 0, yaw: 0, width: 12 }, { x: 0, z: 200, yaw: 0, width: 12 }, { x: 0, z: 400, yaw: 0, width: 12 }]
};

export const SET: MapActivities = {
    activities: [TRAP, JUMP, RUN],
    signs: [{ id: 'board-1', x: 10, z: 10, yaw: 0 }, { id: 'board-2', x: 20, z: 10, yaw: 0 }],
    collectibles: [{ id: 'cap-1', x: 30, z: 10 }]
};
