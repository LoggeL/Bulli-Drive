// Ways along the road network for the activities: the run-up before a speed
// trap or a zone, for the goals on the client and the tools alike.

import type { RoadNetwork } from '../map/roadNetwork.js';
import { nearestRoad } from '../map/roadNetwork.js';
import { pointAt } from '../map/spline.js';

export type Way = [number, number][];

const STEP = 4;
// How far a gate may stand beside its road
const ON_ROAD = 8;

export interface Spot { x: number; z: number }

/** Points every few metres along an edge, from one station to the other. */
export function edgePoints(net: RoadNetwork, edge: number, from: number, to: number): Way {
    const { samples } = net.edges[edge];
    const n = Math.max(1, Math.ceil(Math.abs(to - from) / STEP));
    const out: Way = [];
    for (let i = 0; i <= n; i++) {
        const p = pointAt(samples, from + (to - from) * i / n);
        out.push([p.x, p.z]);
    }
    return out;
}

/** The road a spot stands on, null beside one. */
export function roadAt(net: RoadNetwork, spot: Spot): { edge: number; s: number } | null {
    const hit = nearestRoad(net, spot.x, spot.z, ON_ROAD);
    return hit && { edge: hit.edge.index, s: hit.s };
}

/** Parts one after the other, without the doubled points between them. */
export function joined(parts: readonly Way[]): Way {
    const out: Way = [];
    for (const part of parts) {
        for (const p of part) {
            const last = out[out.length - 1];
            if (!last || Math.hypot(p[0] - last[0], p[1] - last[1]) > 0.5) out.push(p);
        }
    }
    return out;
}

/**
 * The road leading up to a spot in driving direction `yaw`: up to `length` m
 * back along the straightest continuation, then on past the spot.
 */
export function runUp(net: RoadNetwork, spot: Spot & { yaw: number }, length: number, past = 40): Way | null {
    const at = roadAt(net, spot);
    if (!at) return null;
    const p = pointAt(net.edges[at.edge].samples, at.s);
    const along = p.tx * Math.sin(spot.yaw) + p.tz * Math.cos(spot.yaw) >= 0;
    const back = follow(net, at.edge, at.s, !along, length).reverse();
    return joined([back, follow(net, at.edge, at.s, along, past)]);
}

// Along the network from s on an edge, straight on at every junction
function follow(net: RoadNetwork, edge: number, s: number, forwards: boolean, length: number): Way {
    const parts: Way[] = [];
    let left = length;
    for (let guard = 0; guard < 40 && left > 0; guard++) {
        const road = net.edges[edge];
        const end = forwards ? Math.min(road.length, s + left) : Math.max(0, s - left);
        const part = edgePoints(net, edge, s, end);
        parts.push(part);
        left -= Math.abs(end - s);
        if (left <= 0) break;
        const [q, p] = [part[part.length - 2] ?? part[0], part[part.length - 1]];
        const hx = p[0] - q[0], hz = p[1] - q[1];
        const h = Math.hypot(hx, hz) || 1;
        let best = 0.7, next: { edge: number; atStart: boolean } | null = null;
        for (const candidate of net.nodes[forwards ? road.to : road.from].ends) {
            const other = net.edges[candidate.edge];
            if (candidate.edge === edge) continue;
            const o = pointAt(other.samples, candidate.atStart ? 0 : other.length);
            const sign = candidate.atStart ? 1 : -1;
            const straight = sign * (o.tx * hx + o.tz * hz) / h;
            if (straight > best) {
                best = straight;
                next = candidate;
            }
        }
        if (!next) break;
        edge = next.edge;
        forwards = next.atStart;
        s = forwards ? 0 : net.edges[edge].length;
    }
    return joined(parts);
}
