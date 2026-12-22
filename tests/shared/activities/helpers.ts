import type { MapActivities } from '../../../src/shared/activities/schema.js';
import {
    ActivityTracker, compileActivities, type AbortReason, type ActivityListener, type ActivityResult
} from '../../../src/shared/activities/tracker.js';
import { resetStepEvents, createStepEvents, createVehicleState, type StepEvents, type VehicleState } from '../../../src/shared/sim/types.js';

// Drives a bare car state along by hand: the activities only look at the
// state and the events, so no physics is needed to test their rules.

/** One log entry per report of the tracker, in order. */
export type LogEntry = ActivityResult | { started: string } | { aborted: string; reason: AbortReason } | { sign: string }
    | { collectible: string } | { lost: number } | { gate: number };

export interface Driver {
    state: VehicleState;
    events: StepEvents;
    tracker: ActivityTracker;
    log: LogEntry[];
    results(): ActivityResult[];
    /** One tick; `change` edits the state and events before the tracker sees them. */
    tick(change?: (state: VehicleState, events: StepEvents) => void): void;
    /** Straight on at `speed` m/s along `yaw` for so many ticks. */
    go(ticks: number, yaw: number, speed: number, change?: (state: VehicleState, events: StepEvents) => void): void;
}

export function driver(map: Partial<MapActivities>, x = 0, z = 0, groundAt: (x: number, z: number) => number = () => 0): Driver {
    const log: LogEntry[] = [];
    const listener: ActivityListener = {
        result: result => log.push(result),
        started: attempt => log.push({ started: attempt.activity.id }),
        aborted: (attempt, reason) => log.push({ aborted: attempt.activity.id, reason }),
        gate: attempt => log.push({ gate: attempt.gate }),
        chainLost: (_attempt, points) => log.push({ lost: points }),
        sign: sign => log.push({ sign: sign.id }),
        collectible: piece => log.push({ collectible: piece.id })
    };
    const tracker = new ActivityTracker(compileActivities({ activities: [], signs: [], collectibles: [], ...map }, groundAt), listener);
    const state = createVehicleState();
    const events = createStepEvents();
    state.x = x;
    state.z = z;
    state.wallTicks = 255;
    tracker.step(state, events);
    const self: Driver = {
        state, events, tracker, log,
        results: () => log.filter((entry): entry is ActivityResult => 'activity' in entry),
        tick(change) {
            resetStepEvents(events);
            change?.(state, events);
            tracker.step(state, events);
        },
        go(ticks, yaw, speed, change) {
            for (let i = 0; i < ticks; i++) {
                self.tick((s, e) => {
                    s.vx = Math.sin(yaw) * speed;
                    s.vz = Math.cos(yaw) * speed;
                    s.yaw = yaw;
                    s.x += s.vx / 60;
                    s.z += s.vz / 60;
                    change?.(s, e);
                });
            }
        }
    };
    return self;
}
