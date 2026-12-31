import assert from 'node:assert/strict';
import type { LayoutRequest, LayoutResult } from '../../src/layout-worker';
import { routePaths, type Point } from '../../src/routing';

type Layout = Exclude<LayoutResult, { error: unknown }>;
type Event = { x: number; y: number; end: number; delta: number };

// At equal x, remove ending horizontals, query verticals, then insert
// starting horizontals. Open intervals exclude elbows and T junctions.
// A Fenwick tree avoids enumerating potentially millions of crossings.
function sweep(events: Event[], tree: Int32Array) {
  function through(y: number) {
    let sum = 0;
    for (let i = y + 1; i > 0; i -= i & -i) sum += tree[i];
    return sum;
  }
  let count = 0;
  events.sort((a, b) => a.x - b.x || a.delta - b.delta);
  for (const { y, end, delta } of events) {
    if (delta) {
      for (let i = y + 1; i < tree.length; i += i & -i) tree[i] += delta;
    } else count += through(end - 1) - through(y);
  }
  return count;
}

type Span = { line: number; start: number; end: number };

function checkTracks(spans: Span[]) {
  spans.sort((a, b) => a.line - b.line || a.start - b.start);
  for (let i = 1; i < spans.length; i++) {
    const prev = spans[i - 1], at = spans[i];
    assert(prev.line !== at.line || prev.end <= at.start, 'Overlapping tracks or component interiors');
  }
}

export function measure(data: Pick<LayoutRequest, 'boxes' | 'groups'>, layout: Layout) {
  const { width, height, boxes, routes } = layout;
  assert.equal(boxes.length, data.boxes.length);
  assert.equal(routes.length, data.groups.length);
  const horizontal: Span[] = [], vertical: Span[] = [];
  const inside = ({ x, y }: Point) => Number.isInteger(x) && Number.isInteger(y)
    && x >= 0 && y >= 0 && x <= width && y <= height;
  boxes.forEach((b, i) => {
    assert.equal(b.width, data.boxes[i].width);
    assert.equal(b.height, data.boxes[i].height);
    assert(inside(b) && inside({ x: b.x + b.width, y: b.y + b.height }));
    // Fixtures have small, fixed-size symbols. Reserve their interior grid
    // lines to catch wires through boxes as well as overlapping symbols.
    for (let y = b.y + 1; y < b.y + b.height; y++)
      horizontal.push({ line: y, start: b.x, end: b.x + b.width });
    for (let x = b.x + 1; x < b.x + b.width; x++)
      vertical.push({ line: x, start: b.y, end: b.y + b.height });
  });

  let pins = 0, length = 0, bends = 0, selfCrossings = 0;
  const tree = new Int32Array(height + 2);
  const all: Event[] = [];
  const key = (p: Point) => p.y * (width + 1) + p.x;
  routes.forEach((route, index) => {
    const events: Event[] = [];
    const graph = new Map<number, number[]>();
    function link(a: number, b: number) {
      if (!graph.has(a)) graph.set(a, []);
      graph.get(a)!.push(b);
    }
    for (const path of routePaths(route)) {
      const from = key(path[0]), to = key(path.at(-1)!);
      link(from, to);
      link(to, from);
      bends += path.length - 2;
      for (let i = 1; i < path.length; i++) {
        const a = path[i - 1], b = path[i];
        assert(inside(a) && inside(b) && ((a.x === b.x) !== (a.y === b.y)), 'Invalid wire segment');
        length += Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
        if (a.x === b.x) {
          const start = Math.min(a.y, b.y), end = Math.max(a.y, b.y);
          vertical.push({ line: a.x, start, end });
          events.push({ x: a.x, y: start, end, delta: 0 });
        } else {
          const start = Math.min(a.x, b.x), end = Math.max(a.x, b.x);
          horizontal.push({ line: a.y, start, end });
          events.push({ x: start, y: a.y, end: 0, delta: 1 }, { x: end, y: a.y, end: 0, delta: -1 });
        }
      }
    }
    const terminals = data.groups[index].map(({ part, at }) =>
      key({ x: boxes[part].x + at.point.x, y: boxes[part].y + at.point.y }));
    pins += terminals.length;
    const seen = new Set([terminals[0]]);
    for (const p of seen) for (const next of graph.get(p) ?? []) seen.add(next);
    for (const p of terminals) assert(seen.has(p) && graph.get(p)?.length === 1, 'Disconnected pin on net ' + index);
    assert.equal(seen.size, graph.size, 'Disconnected wire');
    let leaves = 0;
    for (const neighbours of graph.values()) if (neighbours.length === 1) leaves++;
    assert.equal(leaves, terminals.length, 'Unexpected wire end');
    if (events.length > 2) selfCrossings += sweep(events, tree);
    for (const event of events) all.push(event);
  });
  checkTracks(horizontal);
  checkTracks(vertical);
  const crossings = sweep(all, tree) - selfCrossings;
  return { boxes: boxes.length, nets: routes.length, pins, length, bends, crossings, width, height, area: width * height };
}
