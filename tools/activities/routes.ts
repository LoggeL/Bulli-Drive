// Ways along the road network for the activities: the shortest road from
// one gate to the next, and the run-up before a speed trap.

import type { RoadNetwork } from '../../src/shared/map/roadNetwork.js';
import { nearestRoad } from '../../src/shared/map/roadNetwork.js';
import { pointAt } from '../../src/shared/map/spline.js';

export type Way = [number, number][];

const STEP = 4;
// How far a gate may stand beside its road
const ON_ROAD = 8;

interface Spot { x: number; z: number }

function edgePoints(net: RoadNetwork, edge: number, from: number, to: number): Way {
    const { samples } = net.edges[edge];
    const n = Math.max(1, Math.ceil(Math.abs(to - from) / STEP));
    const out: Way = [];
    for (let i = 0; i <= n; i++) {
        const p = pointAt(samples, from + (to - from) * i / n);
        out.push([p.x, p.z]);
    }
    return out;
}

function roadAt(net: RoadNetwork, spot: Spot): { edge: number; s: number } | null {
    const hit = nearestRoad(net, spot.x, spot.z, ON_ROAD);
    return hit && { edge: hit.edge.index, s: hit.s };
}

/** The shortest way by road between two spots, null when one is off the road or no road leads there. */
export function roadWay(net: RoadNetwork, from: Spot, to: Spot): Way | null {
    const a = roadAt(net, from), b = roadAt(net, to);
    if (!a || !b) return null;
    if (a.edge === b.edge) return edgePoints(net, a.edge, a.s, b.s);
    // Dijkstra over the nodes; the network has at most a few hundred of them
    const n = net.nodes.length;
    const cost = new Float64Array(n).fill(Infinity);
    const via = new Int32Array(n).fill(-1);
    const done = new Uint8Array(n);
    const first = net.edges[a.edge], last = net.edges[b.edge];
    cost[first.from] = a.s;
    cost[first.to] = Math.min(cost[first.to], first.length - a.s);
    for (;;) {
        let node = -1;
        for (let i = 0; i < n; i++) if (!done[i] && cost[i] < Infinity && (node < 0 || cost[i] < cost[node])) node = i;
        if (node < 0) break;
        done[node] = 1;
        for (const end of net.nodes[node].ends) {
            const edge = net.edges[end.edge];
            const other = end.atStart ? edge.to : edge.from;
            if (cost[node] + edge.length < cost[other]) {
                cost[other] = cost[node] + edge.length;
                via[other] = end.edge;
            }
        }
    }
    const byFrom = cost[last.from] + b.s, byTo = cost[last.to] + last.length - b.s;
    if (!(Math.min(byFrom, byTo) < Infinity)) return null;
    let node = byFrom <= byTo ? last.from : last.to;
    const parts: Way[] = [edgePoints(net, b.edge, node === last.from ? 0 : last.length, b.s)];
    while (via[node] >= 0) {
        const edge = net.edges[via[node]];
        const start = edge.to === node ? edge.from : edge.to;
        parts.unshift(edge.to === node ? edgePoints(net, edge.index, 0, edge.length) : edgePoints(net, edge.index, edge.length, 0));
        node = start;
    }
    parts.unshift(edgePoints(net, a.edge, a.s, node === first.from ? 0 : first.length));
    return joined(parts);
}

function joined(parts: readonly Way[]): Way {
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
