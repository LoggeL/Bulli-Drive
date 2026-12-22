// The shortest road from one gate of a time run to the next.

import type { RoadNetwork } from '../../src/shared/map/roadNetwork.js';
import { edgePoints, joined, roadAt, type Spot, type Way } from '../../src/shared/activities/ways.js';

export { runUp, type Way } from '../../src/shared/activities/ways.js';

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
