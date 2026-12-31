import assert from 'node:assert/strict';
import { rustChannels } from '../../src/rust-routing';
import { routeLargeGraph, type RoutedEndpoint } from '../../src/routing';
import { circuit } from './circuits';
import { measure } from './metrics';

// No ELK nodes or edges are available on this path. Exercise the real Wasm
// bridge with reversed endpoint order and non-power-of-two ranks.
export function foldedPlacement() {
  for (const size of [126, 510, 1000]) {
    const data = circuit('bank', size);
    const { boxes, groups, kinds } = data;
    for (const group of groups) {
      group.reverse();
      for (const { part, at } of group) if (at.side === 'top' && part % 2) {
        at.side = 'bottom';
        at.point.y = boxes[part].height;
      }
    }
    const layout = rustChannels(boxes, groups, kinds)!;
    const quality = measure(data, layout);
    for (const group of groups) {
      const driver = group.find(e => e.direction === 'output')!;
      for (const sink of group) if (sink !== driver)
        assert(layout.boxes[driver.part].x < layout.boxes[sink.part].x);
    }
    assert.deepEqual(rustChannels(boxes, groups, kinds), layout);
    if (size === 1000) {
      const reference = measure(data, routeLargeGraph(boxes, groups, kinds));
      assert(quality.length < reference.length && quality.crossings < reference.crossings);
      assert(quality.bends <= reference.bends && quality.area <= reference.area);
    }
  }
}

export function feedbackPlacement() {
  assert.deepEqual(rustChannels([], [], [])!.boxes, []);
  const data = circuit('chain', 20_000);
  const { boxes, groups, kinds } = data;
  const layout = rustChannels(boxes, groups, kinds)!;
  assert.equal(measure(data, layout).pins, 60_002);
  for (let i = 1; i < boxes.length; i++) assert(layout.boxes[i - 1].x < layout.boxes[i].x);

  const kinds2 = ['output', 'gate', 'gate', 'gate', 'gate', 'gate', 'inout', 'input', 'clock', 'output'];
  const boxes2 = kinds2.map(() => ({ x: 0, y: 0, width: 9, height: 8 }));
  const pin = (part: number, output: boolean, y: number): RoutedEndpoint => ({
    part, direction: output ? 'output' : 'input',
    at: { side: output ? 'right' : 'left', point: { x: output ? 9 : 0, y } },
  });
  const groups2 = [
    [pin(1, true, 2), pin(2, false, 2), pin(0, false, 2)],
    [pin(2, true, 4), pin(1, false, 4)],
    [pin(3, true, 3), pin(3, false, 3)],
    [pin(6, true, 2), pin(4, false, 2)],
  ];
  const disconnected = rustChannels(boxes2, groups2, kinds2)!;
  measure({ boxes: boxes2, groups: groups2 }, disconnected);
  const x = disconnected.boxes.map(b => b.x);
  for (const i of [1, 2, 3, 4, 5]) assert(x[6] < x[i] && x[i] < x[0]);
  assert.equal(x[0], x[9]);
  assert.equal(x[6], x[7]);
  assert.equal(x[7], x[8]);
}
