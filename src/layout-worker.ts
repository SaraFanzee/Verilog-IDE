import { enableRust, rustChannels } from './rust-routing';
import { errorMessage } from './i18n';
import type { Message } from './i18n';
import ELK from 'elkjs/lib/elk-api.js';
import type { ElkExtendedEdge, ElkNode } from 'elkjs/lib/elk-api';
import { routeChannels, routeLargeGraph, routeNets } from './routing';
import { optimizeLayout, refineLayout, spaceWireLabels } from './optimize-layout';
import type { Box, Route, RoutedEndpoint } from './routing';

export interface LayoutRequest {
  boxes: Box[];
  kinds: string[];
  nodes: ElkNode[];
  edges: ElkExtendedEdge[];
  groups: RoutedEndpoint[][];
  labelLengths: number[];
}

export type LayoutResult = { width: number; height: number; boxes: Box[]; routes: Route[] } | { error: Message | string };

enableRust();
const worker = self as DedicatedWorkerGlobalScope;
worker.onmessage = async ({ data }: MessageEvent<LayoutRequest>) => {
  const { boxes, nodes, edges, groups, kinds } = data;
  try {
    if (__RUST_PLACEMENT__) {
      const channels = rustChannels(boxes, groups, kinds)!;
      const large = boxes.length >= 10_000 || groups.reduce((n, group) => n + Math.max(0, group.length - 1), 0) >= 30_000;
      const initial = !large && groups.length <= 100
        ? alignedGrid(channels.boxes, kinds, groups, channels.width, channels.height) ?? channels : channels;
      const result = large ? initial : optimizeLayout(refineLayout(initial, groups, kinds));
      worker.postMessage(spaceWireLabels(result, data.labelLengths, large));
      return;
    }
    const largeLayout = () => spaceWireLabels(routeLargeGraph(boxes, groups, kinds), data.labelLengths);
    // Avoid sending very large graphs through ELK and building the dense
    // obstacle index for repeated wire optimization passes.
    if (boxes.length >= 10_000 || edges.length >= 30_000) {
      worker.postMessage(largeLayout());
      return;
    }
    const elk = new ELK({ workerUrl: './elk-worker.js', workerFactory: url => new Worker(url!) });
    const margin = 8;
    const graph = await elk.layout<ElkNode>({
      id: 'circuit', children: nodes, edges,
      layoutOptions: {
        'elk.algorithm': 'layered', 'elk.direction': 'RIGHT', 'elk.edgeRouting': 'ORTHOGONAL',
        'elk.padding': `[top=${margin},left=${margin},bottom=${margin},right=${margin}]`,
        'elk.spacing.nodeNode': '6', 'elk.layered.spacing.nodeNodeBetweenLayers': '12',
        'elk.layered.spacing.edgeNodeBetweenLayers': '2', 'elk.spacing.componentComponent': '6',
        'elk.separateConnectedComponents': 'false',
      },
    }).catch(error => {
      // Stack limits vary by runtime and even smaller graphs can be deep.
      if (error instanceof RangeError && /call stack/i.test(error.message)) return undefined;
      throw error;
    });
    if (!graph) {
      worker.postMessage(largeLayout());
      return;
    }
    let width = margin * 2;
    let height = margin * 2;
    for (const node of graph.children ?? []) {
      const box = boxes[Number(node.id.slice(1))];
      box.x = Math.round(node.x ?? margin);
      box.y = Math.round(node.y ?? margin);
      width = Math.max(width, box.x + box.width + margin);
      height = Math.max(height, box.y + box.height + margin);
    }
    // Reserve the outer columns even for isolated ports and feedback networks.
    const inputs: Box[] = [], outputs: Box[] = [];
    let inputWidth = 0;
    boxes.forEach((box, i) => {
      if (kinds[i] === 'output') outputs.push(box);
      else if (['input', 'clock', 'inout'].includes(kinds[i])) {
        inputs.push(box);
        inputWidth = Math.max(inputWidth, box.width);
      }
    });
    for (const box of boxes) box.x += inputWidth + 6;
    // Only ports in the same column compete for vertical space.
    for (const column of [inputs, outputs]) {
      const x = column === inputs ? margin : width + inputWidth + 12;
      let top = margin;
      column.sort((a, b) => a.y - b.y);
      for (const box of column) {
        box.x = x;
        box.y = Math.max(box.y, top);
        top = box.y + box.height + 4;
      }
    }
    for (const box of boxes) {
      width = Math.max(width, box.x + box.width + margin);
      height = Math.max(height, box.y + box.height + margin);
    }
    const layout = gridLayout(boxes, groups, width, height);
    const initial = layout ?? routeChannels(boxes, groups, kinds);
    const optimized = optimizeLayout(refineLayout(initial, groups, kinds));
    worker.postMessage(spaceWireLabels(optimized, data.labelLengths) satisfies LayoutResult);
  } catch (error) {
    worker.postMessage({ error: errorMessage(error) } satisfies LayoutResult);
  }
};

function gridLayout(boxes: Box[], groups: RoutedEndpoint[][], width: number, height: number) {
  if (groups.length > 100 || boxes.length >= 10_000) return;
  const terminals = groups.map(group => group.map(({ part, at }) => ({
    side: at.side, point: { x: boxes[part].x + at.point.x, y: boxes[part].y + at.point.y },
  })));
  try {
    const routes = routeNets(width, height, boxes, terminals, performance.now() + 700);
    return { width, height, boxes, routes };
  } catch {
    // A congested grid uses the channel router.
    return;
  }
}

// Small diagrams have room for grid routing. Align facing pins directly,
// retaining the independent channel solution if the grid is congested.
function alignedGrid(placed: Box[], kinds: string[], groups: RoutedEndpoint[][], width: number, height: number) {
  const boxes = placed.map(b => ({ ...b }));
  const columns = new Map<number, number[]>();
  boxes.forEach(({ x }, i) => {
    if (!columns.has(x)) columns.set(x, []);
    columns.get(x)!.push(i);
  });
  const align = new Map<number, [RoutedEndpoint, RoutedEndpoint]>();
  const reach = boxes.map(() => 0);
  for (const group of groups) {
    if (group.length < 2) continue;
    const from = group.find(e => e.direction === 'output') ?? group[0];
    for (const to of group) {
      if (from === to) continue;
      reach[from.part] += boxes[to.part].x / (group.length - 1);
      if (group.length !== 2 || from.at.side !== 'right' || to.at.side !== 'left'
        || boxes[from.part].x >= boxes[to.part].x) continue;
      const old = align.get(to.part);
      if (!old || to.at.point.y < old[1].at.point.y) align.set(to.part, [from, to]);
    }
  }
  for (const [, parts] of [...columns].sort(([a], [b]) => a - b)) {
    const external = ['clock', 'input', 'inout'].includes(kinds[parts[0]]);
    // Long control nets can run above the shorter data paths.
    parts.sort((a, b) => external ? reach[b] - reach[a] : boxes[a].y - boxes[b].y);
    let top = 5;
    for (const id of parts) {
      const pair = align.get(id);
      const goal = pair ? boxes[pair[0].part].y + pair[0].at.point.y - pair[1].at.point.y : top;
      const b = boxes[id];
      b.y = Math.max(top, goal);
      top = b.y + b.height + 4;
      height = Math.max(height, top + 2);
    }
  }
  return gridLayout(boxes, groups, width, height);
}
