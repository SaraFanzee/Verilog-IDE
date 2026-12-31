import { writeFileSync } from 'node:fs';
import { routeLargeGraph } from '../../src/routing';
import { spaceWireLabels } from '../../src/optimize-layout';
import { circuit } from './circuits';
import { measure } from './metrics';
import type { LayoutRequest, LayoutResult } from '../../src/layout-worker';

async function run() {
  const [, , shape, size, mode, output] = process.argv;
  const data = circuit(shape, Number(size));
  // Load the Node adapter before defining self, otherwise ELK assumes a browser.
  const { Worker } = require('elkjs/lib/elk-worker.min.js');
  let result: LayoutResult | undefined;
  const self = {
    onmessage: undefined as unknown as (event: { data: LayoutRequest }) => Promise<void>,
    postMessage(value: LayoutResult) { result = value; },
  };
  Object.assign(globalThis, { self, Worker });
  require('../../src/layout-worker');
  const start = performance.now();
  if (mode === 'iterative') {
    result = spaceWireLabels(routeLargeGraph(data.boxes, data.groups, data.kinds), data.labelLengths);
  } else await self.onmessage({ data });
  const ms = Math.round(performance.now() - start);
  const peakKiB = process.resourceUsage().maxRSS;
  if (!result || 'error' in result) throw new Error(JSON.stringify(result));
  writeFileSync(output, JSON.stringify({ ms, peakKiB, ...measure(data, result) }));
}

run().catch(error => { console.error(error); process.exitCode = 1; });
