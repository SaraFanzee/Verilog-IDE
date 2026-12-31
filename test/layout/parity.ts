import assert from 'node:assert/strict';
import { enableRust } from '../../src/rust-routing';
import { routeChannels, routeLargeGraph, routeNets, type Terminal } from '../../src/routing';
import { optimizeLayout } from '../../src/optimize-layout';
import { circuit } from './circuits';

// Run exactly the same jobs on the reference implementation first, then
// on the compiled kernel. Leave the kernel enabled for all subsequent tests.
export function checkRoutingParity() {
  function fixtures() {
    const results = [];
    for (const size of [6, 14, 30, 62, 100]) {
      const { boxes, groups, kinds } = circuit('bank', size);
      // Exercise the other vertical exit, reverse the order of the drivers
      // and vary symbol heights without changing pin clearance.
      boxes.forEach((box, i) => { box.height += i % 4; });
      for (const group of groups) {
        group.reverse();
        for (const { part, at } of group) if (at.side === 'top' && part % 2) {
          at.side = 'bottom';
          at.point.y = boxes[part].height;
        }
      }
      const layout = routeLargeGraph(boxes, groups, kinds);
      results.push(layout, optimizeLayout(layout));
      results.push(routeChannels(layout.boxes, groups, kinds));
    }
    const terminal = (x: number, y: number, side: Terminal['side']): Terminal => ({ point: { x, y }, side });
    for (let offset = 0; offset < 12; offset++) {
      const boxes = [{ x: 24, y: 5, width: 4, height: 30 - offset }];
      const nets = [
        [terminal(3, 8 + offset, 'right'), terminal(50, 38 - offset, 'left')],
        [terminal(8, 2, 'bottom'), terminal(39, 42, 'top'), terminal(51, 5, 'left')],
      ];
      const routes = routeNets(56, 48, boxes, nets);
      results.push(routes, routeNets(56, 48, boxes, nets, Infinity, { routes, order: [1] }));
    }
    return results;
  }
  const expected = fixtures();
  enableRust();
  assert.deepEqual(fixtures(), expected);
}
