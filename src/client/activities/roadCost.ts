import { nearestRoad, type RoadNetwork } from '../../shared/map/roadNetwork.js';
import { pointAt } from '../../shared/map/spline.js';

// How far it is by road from the car to anywhere on the network, in the
// direction it drives: a turn costs a few metres, turning round many. For
// choosing a goal (target.ts), so it runs every few seconds, not per tick.

// Metres of driving on that a corner is worth, by its angle
const CORNER = 100;
const SHARP = 200;
const TURN_ROUND = 500;
// Off the road, getting back to it counts a bit more than it is long
const OPEN_GROUND = 1.3;
const REACH = 120;

/** What turning by this angle (rad, either way) costs in metres. */
export function turnCost(angle: number): number {
    const off = Math.abs(Math.atan2(Math.sin(angle), Math.cos(angle))) * 180 / Math.PI;
    return off < 35 ? 0 : off < 110 ? CORNER : off < 150 ? SHARP : TURN_ROUND;
}

interface Arc { from: number; to: number; yawIn: number; yawOut: number }

export class RoadCost {
    // Two per edge: along it (2 i) and against it (2 i + 1)
    private readonly arcs: Arc[];
    // Metres to the beginning of each arc
    private readonly cost: Float64Array;
    private readonly done: Uint8Array;
    private start: { edge: number; s: number; way: 1 | -1; extra: number } | null = null;

    constructor(private readonly net: RoadNetwork) {
        this.arcs = net.edges.flatMap(({ from, to, samples, length }) => {
            const a = pointAt(samples, 0), b = pointAt(samples, length);
            const yawA = Math.atan2(a.tx, a.tz), yawB = Math.atan2(b.tx, b.tz);
            return [{ from, to, yawIn: yawA, yawOut: yawB }, { from: to, to: from, yawIn: yawB + Math.PI, yawOut: yawA + Math.PI }];
        });
        this.cost = new Float64Array(this.arcs.length);
        this.done = new Uint8Array(this.arcs.length);
    }

    /** From here, heading this way; false with no road in reach. */
    from(x: number, z: number, yaw: number): boolean {
        const { net, arcs, cost, done } = this;
        cost.fill(Infinity);
        done.fill(0);
        const hit = nearestRoad(net, x, z, REACH);
        this.start = null;
        if (!hit) return false;
        const way = hit.tx * Math.sin(yaw) + hit.tz * Math.cos(yaw) >= 0 ? 1 : -1;
        const extra = Math.max(0, hit.distance - hit.edge.halfWidth) * OPEN_GROUND;
        const { index: edge, length } = hit.edge;
        this.start = { edge, s: hit.s, way, extra };
        const ahead = way === 1 ? length - hit.s : hit.s;
        this.leave(2 * edge + (way === 1 ? 0 : 1), extra + ahead);
        this.leave(2 * edge + (way === 1 ? 1 : 0), extra + TURN_ROUND + length - ahead);
        // Dijkstra over the arcs, a few hundred of them
        for (;;) {
            let next = -1;
            for (let i = 0; i < arcs.length; i++) if (!done[i] && cost[i] < Infinity && (next < 0 || cost[i] < cost[next])) next = i;
            if (next < 0) return true;
            done[next] = 1;
            this.leave(next, cost[next] + net.edges[next >> 1].length);
        }
    }

    // At the end of an arc, on into every road that begins there
    private leave(arc: number, cost: number): void {
        const { to, yawOut } = this.arcs[arc];
        for (const end of this.net.nodes[to].ends) {
            const next = 2 * end.edge + (end.atStart ? 0 : 1);
            const total = cost + (next === (arc ^ 1) ? TURN_ROUND : turnCost(this.arcs[next].yawIn - yawOut));
            if (total < this.cost[next]) this.cost[next] = total;
        }
    }

    /** To this station of an edge, driving along (1) or against (-1) it; after `from`. */
    to(edge: number, s: number, way: 1 | -1): number {
        const { start } = this;
        if (!start) return Infinity;
        const { length } = this.net.edges[edge];
        const total = this.cost[2 * edge + (way === 1 ? 0 : 1)] + (way === 1 ? s : length - s);
        if (start.edge !== edge) return total;
        const ahead = (s - start.s) * way;
        if (ahead < 0) return total;
        return Math.min(total, start.extra + ahead + (start.way === way ? 0 : TURN_ROUND));
    }
}
