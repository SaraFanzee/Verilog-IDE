import { enableRust } from './rust-routing';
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
    let layout;
    if (groups.length <= 100) {
      const terminals = groups.map(group => group.map(({ part, at }) => ({
        side: at.side, point: { x: boxes[part].x + at.point.x, y: boxes[part].y + at.point.y },
      })));
      try {
        const routes = routeNets(width, height, boxes, terminals, performance.now() + 700);
        layout = { width, height, boxes, routes };
      } catch {
        // A congested grid uses the channel router below.
      }
    }
    const initial = layout ?? routeChannels(boxes, groups, kinds);
    const optimized = optimizeLayout(refineLayout(initial, groups, kinds));
    worker.postMessage(spaceWireLabels(optimized, data.labelLengths) satisfies LayoutResult);
  } catch (error) {
    worker.postMessage({ error: errorMessage(error) } satisfies LayoutResult);
  }
};
