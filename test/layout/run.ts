import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { routeLargeGraph, routeNets } from '../../src/routing';
import { spaceWireLabels, optimizeLayout } from '../../src/optimize-layout';
import { circuit, detour } from './circuits';
import { measure } from './metrics';
import type { LayoutRequest, LayoutResult } from '../../src/layout-worker';

import { compile } from '../../src/design';
import { diagramConnections } from '../../src/schematic-nets';
import { layoutNodes } from '../../src/schematic';

function synthesized(file: string): LayoutRequest {
  const design = compile(JSON.parse(readFileSync(file, 'utf8')), 'top');
  const { parts, nets } = diagramConnections(design.scopes[0], design.signals);
  const { nodes, elkNodes, edges, ends, labelLengths } = layoutNodes(parts, nets, new Map(),
    { font: '', measureText: text => ({ width: text.length * 6 }) }, 'monospace');
  return { boxes: nodes.map(n => n.box), kinds: nodes.map(n => n.kind), nodes: elkNodes, edges, groups: ends, labelLengths };
}

async function run() {
  const [, , shape, size, mode, output] = process.argv;
  const data = shape === 'ram' ? synthesized(process.argv[6]) : shape === 'detour' ? detour() : circuit(shape, Number(size));
  // Load the Node adapter before defining self, otherwise ELK assumes a browser.
  const { Worker } = require('elkjs/lib/elk-worker.min.js');
  let result: LayoutResult | undefined;
  const self = {
    onmessage: undefined as unknown as (event: { data: LayoutRequest }) => Promise<void>,
    postMessage(value: LayoutResult) { result = value; },
  };
  Object.assign(globalThis, { self, Worker });
  require('../../src/layout-worker');
  const initial = mode === 'optimize' ? routeLargeGraph(data.boxes, data.groups, data.kinds) : undefined;
  const terminals = mode === 'grid' ? data.groups.map(group => group.map(({ part, at }) => ({
    side: at.side, point: { x: data.boxes[part].x + at.point.x, y: data.boxes[part].y + at.point.y },
  }))) : undefined;
  const start = performance.now();
  if (initial) result = optimizeLayout(initial);
  else if (terminals) {
    const boxes = data.boxes;
    result = { boxes, width: 160, height: 110, routes: routeNets(160, 110, boxes, terminals) };
  } else if (mode === 'iterative') {
    result = spaceWireLabels(routeLargeGraph(data.boxes, data.groups, data.kinds), data.labelLengths);
  } else await self.onmessage({ data });
  const ms = Math.round(performance.now() - start);
  const peakKiB = process.resourceUsage().maxRSS;
  if (!result || 'error' in result) throw new Error(JSON.stringify(result));
  // Include ordering and every coordinate, independently of object key order.
  const hash = createHash('sha256');
  hash.update(JSON.stringify([result.width, result.height]));
  for (const b of result.boxes) hash.update(JSON.stringify([b.x, b.y, b.width, b.height]));
  for (const r of result.routes) hash.update(JSON.stringify([r.segments, r.joints]));
  writeFileSync(output, JSON.stringify({ ms, peakKiB, ...measure(data, result), geometry: hash.digest('hex') }));
}

run().catch(error => { console.error(error); process.exitCode = 1; });
