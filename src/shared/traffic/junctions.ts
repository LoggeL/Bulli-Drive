// Who may cross a junction now (docs/sim-v3-design.md, 5). A driver reserves
// its whole way through (one curve of the lane graph) before it drives in,
// and gets it only while nobody holds a way that crosses it. Everything or
// nothing: a car never waits inside for a second reservation, so no ring of
// cars can wait for each other. Pure, no allocation per tick.

import type { LaneGraph } from './laneGraph.js';

// One bit per driver
export const MAX_DRIVERS = 31;

export class JunctionBook {
    // Per lane: the drivers that hold it, as bits
    private readonly holders: Int32Array;

    constructor(private readonly graph: LaneGraph) {
        this.holders = new Int32Array(graph.lanes.length);
    }

    /** Reserves a curve for a driver; false while a crossing way is taken. */
    reserve(curve: number, driver: number): boolean {
        const mine = 1 << driver;
        if (this.holders[curve] & mine) return true;
        const conflicts = this.graph.lanes[curve].conflicts;
        for (let i = 0; i < conflicts.length; i++) {
            if (this.holders[conflicts[i]] & ~mine) return false;
        }
        this.holders[curve] |= mine;
        return true;
    }

    holds(curve: number, driver: number): boolean {
        return (this.holders[curve] & (1 << driver)) !== 0;
    }

    release(curve: number, driver: number): void {
        this.holders[curve] &= ~(1 << driver);
    }

    /** Everything a driver holds (it is placed elsewhere or gone). */
    releaseAll(driver: number): void {
        const keep = ~(1 << driver);
        for (let i = 0; i < this.holders.length; i++) this.holders[i] &= keep;
    }

    /** Reservations held now (tests). */
    get held(): number {
        let n = 0;
        for (const bits of this.holders) for (let b = bits; b !== 0; b &= b - 1) n++;
        return n;
    }
}
