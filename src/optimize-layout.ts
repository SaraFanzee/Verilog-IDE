import { rustRound } from './rust-routing';
import { routeNets, routePaths } from './routing';
import type { Box, Point, Route, Terminal } from './routing';

type Segment = [Point, Point];
interface Extent { left: number; right: number; top: number; bottom: number; part?: boolean; hidden?: boolean }
export interface Layout { boxes: Box[]; routes: Route[]; width: number; height: number }
interface Branch { path: Point[]; spans: Extent[] }

const bounds = (a: Point, b: Point): Extent => ({
  left: Math.min(a.x, b.x), right: Math.max(a.x, b.x), top: Math.min(a.y, b.y), bottom: Math.max(a.y, b.y), hidden: false,
});
const same = (a: Point, b: Point) => a.x === b.x && a.y === b.y;
const distance = (a: Point, b: Point) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
const pathLength = (path: Point[]) => path.reduce((n, p, i) => i ? n + distance(path[i - 1], p) : n, 0);
const cornerAt = (p: Point, e: Extent) => (p.x === e.left || p.x === e.right) && (p.y === e.top || p.y === e.bottom);
const pointKey = (p: Point) => p.x + ',' + p.y;
const spansFor = (path: Point[]) => path.slice(1).map((p, i) => bounds(path[i], p));

function onlyMeetsAt(a: Extent, b: Extent, joint?: Point) {
  const left = Math.max(a.left, b.left), right = Math.min(a.right, b.right);
  const top = Math.max(a.top, b.top), bottom = Math.min(a.bottom, b.bottom);
  return left > right || top > bottom || (left === right && top === bottom && left === joint?.x && top === joint.y);
}

function mergeStraight(path: Point[]) {
  return path.filter((p, i) => {
    if (!i || i === path.length - 1) return true;
    return distance(path[i - 1], path[i + 1]) !== distance(path[i - 1], p) + distance(p, path[i + 1])
      || !(path[i - 1].x === p.x && p.x === path[i + 1].x || path[i - 1].y === p.y && p.y === path[i + 1].y);
  });
}

// Index line spans rather than expanding a long wire into individual grid cells.
const tileIndex = (coordinate: number) => Math.floor(coordinate / 32);
class Obstacles {
  private rows = new Map<number, Map<number, Extent[]>>();

  add(e: Extent) {
    for (let y = tileIndex(e.top); y <= tileIndex(e.bottom); y++) {
      let row = this.rows.get(y);
      if (!row) this.rows.set(y, row = new Map());
      for (let x = tileIndex(e.left); x <= tileIndex(e.right); x++) {
        let tile = row.get(x);
        if (!tile) row.set(x, tile = []);
        tile.push(e);
      }
    }
  }

  clear(a: Point, b: Point, start: Point, end: Point, span = bounds(a, b)) {
    for (let ty = tileIndex(span.top); ty <= tileIndex(span.bottom); ty++) {
      const row = this.rows.get(ty);
      if (!row) continue;
      for (let tx = tileIndex(span.left); tx <= tileIndex(span.right); tx++) {
        const tile = row.get(tx);
        if (!tile) continue;
        for (const e of tile) {
          if (e.hidden || e.left > span.right || e.right < span.left || e.top > span.bottom || e.bottom < span.top) continue;
          const x = Math.max(e.left, span.left), y = Math.max(e.top, span.top);
          if (x !== Math.min(e.right, span.right) || y !== Math.min(e.bottom, span.bottom)) return false;
          const p = { x, y };
          const endpoint = same(p, start) || same(p, end);
          if (endpoint && (e.part || cornerAt(p, e))) continue;
          // Both wires must pass straight through an unconnected crossing.
          if (e.part || cornerAt(p, e) || same(p, a) || same(p, b)) return false;
        }
      }
    }
    return true;
  }
}

// A trial can ignore its own spans without updating every tile they touch.
// Superseded spans stay hidden until the next round rebuilds the index.
function setHidden(spans: Extent[], hidden: boolean) {
  for (const span of spans) span.hidden = hidden;
}

// First try a direct connection, then both one-elbow paths, then doglegs
// using existing tracks. Detours are kept when a shorter path is obstructed.
function* shortcuts(path: Point[], doglegs = true): Generator<Point[]> {
  const a = path[0], b = path.at(-1)!;
  if (a.x === b.x || a.y === b.y) yield [a, b];
  else {
    yield [a, { x: a.x, y: b.y }, b];
    yield [a, { x: b.x, y: a.y }, b];
  }
  if (!doglegs || path.length <= 3) return;
  for (const axis of ['x', 'y'] as const) {
    const other = axis === 'x' ? 'y' : 'x';
    if (a[other] === b[other]) continue;
    const positions = new Set(path.map(p => p[axis]));
    positions.add(Math.round((a[axis] + b[axis]) / 2));
    for (const p of [a, b]) { positions.add(p[axis] - 1); positions.add(p[axis] + 1); }
    for (const pos of positions) if (pos !== a[axis] && pos !== b[axis])
      yield axis === 'x' ? [a, { x: pos, y: a.y }, { x: pos, y: b.y }, b]
        : [a, { x: a.x, y: pos }, { x: b.x, y: pos }, b];
  }
}

function optimizePath(path: Point[], spans: Extent[], obstacles: Obstacles) {
  let changes = 0;
  for (let first = 0; first < path.length - 2; first++) {
    // Try the whole branch once, then local windows around remaining elbows.
    const stop = first ? Math.min(first + 6, path.length - 1) : path.length - 1;
    for (let last = stop; last >= first + 2; last = Math.min(last - 1, first + 6)) {
      const old = path.slice(first, last + 1);
      const start = old[0], end = old.at(-1)!;
      if (old.length === 3 && start.x !== end.x && start.y !== end.y) continue;
      const length = pathLength(old);
      const removed = spans.slice(first, last);
      setHidden(removed, true);
      let replacement: Point[] | undefined;
      // A two-bend path at Manhattan distance cannot improve with two bends.
      const minimum = distance(start, end);
      const doglegs = old.length > 4 || length > minimum;
      // One-elbow paths come first. All remaining doglegs have two bends,
      // so keep the first shortest legal one and stop at Manhattan distance.
      let bestLength = Infinity;
      for (const candidate of shortcuts(old, doglegs)) {
        const cost = pathLength(candidate);
        if (cost > length || cost >= bestLength || (cost === length && candidate.length >= old.length)) continue;
        if (candidate.every((p, i) => !i || obstacles.clear(candidate[i - 1], p, start, end))) {
          replacement = candidate;
          bestLength = cost;
          if (cost === minimum) break;
        }
      }
      if (!replacement) { setHidden(removed, false); continue; }
      path.splice(first, old.length, ...replacement);
      const inserted = spansFor(replacement);
      spans.splice(first, removed.length, ...inserted);
      inserted.forEach(s => obstacles.add(s));
      changes++;
      break;
    }
  }
  return changes;
}

interface Choice { points: Point[]; spans: Extent[]; length: number }

function branchChoices(path: Point[], cut: number, next: Point, obstacles: Obstacles): Choice[] {
  if (same(next, path[cut])) return [];
  const first = path[1];
  const guide = [next, ...path.slice(1, cut + 1)];
  const prefixes: Point[][] = [];
  // Reuse the old track only if the moved junction still lines up with it.
  if (same(next, first)) prefixes.push(guide.slice(1));
  else if (next.x === first.x || next.y === first.y) prefixes.push(guide);
  prefixes.push(...shortcuts(guide));
  const distinct: Choice[] = [];
  const tail = path.slice(cut + 1);
  prefix: for (const prefix of prefixes) {
    const points = mergeStraight([...prefix, ...tail]);
    if (distinct.some(choice => choice.points.length === points.length &&
      points.every((p, i) => same(p, choice.points[i])))) continue;
    const end = points.at(-1)!;
    const spans: Extent[] = [];
    for (let i = 0; i < points.length - 1; i++) {
      const a = points[i], b = points[i + 1];
      const span = bounds(a, b);
      if (same(a, b) || !obstacles.clear(a, b, end, end, span)) continue prefix;
      for (let j = 0; j < i; j++)
        if (!onlyMeetsAt(span, spans[j], j === i - 1 ? a : undefined)) continue prefix;
      spans.push(span);
    }
    distinct.push({ points, spans, length: pathLength(points) });
  }
  return distinct.sort((a, b) => a.points.length - b.points.length || a.length - b.length);
}

function moveJunction(joint: Point, branches: Branch[], obstacles: Obstacles): Point {
  if (branches.every(({ path }) => path.length === 2)) return joint;
  // Keep the far end of every branch fixed. Try the nearby elbows and
  // projections of adjacent branches onto the existing tracks.
  const spokes = branches.map(branch => {
    const reverse = !same(branch.path[0], joint);
    const path = reverse ? [...branch.path].reverse() : branch.path;
    return { branch, path, reverse, cut: Math.min(3, path.length - 1) };
  });
  const candidates = new Map<string, Point>();
  for (const { path } of spokes) {
    const next = path[1];
    const axis = next.x === joint.x ? 'y' : 'x';
    const length = next[axis] - joint[axis];
    for (const { path: other, cut } of spokes) for (const p of other.slice(1, cut + 1)) {
      const ratio = (p[axis] - joint[axis]) / length;
      if (ratio <= 0 || ratio > 1 || (ratio === 1 && path.length === 2)) continue;
      const candidate = axis === 'x' ? { x: p.x, y: joint.y } : { x: joint.x, y: p.y };
      candidates.set(pointKey(candidate), candidate);
    }
  }
  if (!candidates.size) return joint;

  const removed = branches.flatMap(branch => branch.spans);
  setHidden(removed, true);
  let best = { joint, corners: spokes.reduce((n, s) => n + s.path.length - 2, 0),
    length: spokes.reduce((n, s) => n + pathLength(s.path), 0), paths: [] as Point[][] };
  candidate: for (const next of candidates.values()) {
    const choices: Choice[][] = [];
    for (const { path, cut } of spokes) {
      const options = branchChoices(path, cut, next, obstacles);
      // Every branch must reconnect to the new junction.
      if (!options.length) continue candidate;
      choices.push(options);
    }
    const selected: Choice[] = [];
    function select(index: number, corners: number, length: number) {
      if (corners > best.corners) return;
      if (index === choices.length) {
        if (corners < best.corners || (corners === best.corners && length < best.length)) {
          best = { joint: next, corners, length, paths: selected.map(choice => choice.points) };
        }
        return;
      }
      for (const choice of choices[index]) {
        if (!selected.every(other => other.spans.every(span =>
          choice.spans.every(candidate => onlyMeetsAt(span, candidate, next))))) continue;
        selected.push(choice);
        select(index + 1, corners + choice.points.length - 2, length + choice.length);
        selected.pop();
      }
    }
    select(0, 0, 0);
  }
  if (!best.paths.length) {
    setHidden(removed, false);
    return joint;
  }
  spokes.forEach(({ branch, reverse }, i) => {
    const path = reverse ? best.paths[i].reverse() : best.paths[i];
    branch.path.splice(0, branch.path.length, ...path);
    branch.spans = spansFor(path);
    branch.spans.forEach(span => obstacles.add(span));
  });
  return best.joint;
}

// Contract unused coordinate bands monotonically. Components translate rigidly,
// and every wire track, pin, crossing and junction retains its relative order.
function compactAxis(boxes: Box[], paths: Point[][][], axis: 'x' | 'y') {
  const size = axis === 'x' ? 'width' : 'height';
  const events = new Map<number, number>();
  for (const box of boxes) {
    const a = box[axis], b = a + box[size];
    events.set(a, (events.get(a) ?? 0) + 1);
    events.set(b, (events.get(b) ?? 0) - 1);
  }
  const tracks = new Set(events.keys());
  for (const net of paths) for (const path of net) for (const p of path) tracks.add(p[axis]);
  const positions = [...tracks].sort((a, b) => a - b);
  const mapped = new Map<number, number>();
  let occupied = 0, at = 4, previous = positions[0];
  for (const pos of positions) {
    const gap = pos - previous;
    at += occupied ? gap : Math.min(gap, events.has(previous) && events.has(pos) ? 4 : 2);
    mapped.set(pos, at);
    occupied += events.get(pos) ?? 0;
    previous = pos;
  }
  return { mapped, size: at + 4 };
}

function optimizeRound(layout: Layout) {
  const paths = layout.routes.map(routePaths);
  const result = rustRound(layout, paths);
  if (result) return result;
  const obstacles = new Obstacles();
  for (const b of layout.boxes)
    obstacles.add({ left: b.x, right: b.x + b.width, top: b.y, bottom: b.y + b.height, part: true });
  const nets = paths.map(net => net.map(path => {
    const spans = spansFor(path);
    spans.forEach(s => obstacles.add(s));
    return { path, spans };
  }));
  const branches = nets.flat().sort((a, b) => b.path.length - a.path.length);
  let changes = 0;
  for (const { path, spans } of branches) changes += optimizePath(path, spans, obstacles);
  const joints = layout.routes.map(({ joints }, index) => {
    if (!joints.length) return joints;
    const incident = new Map<string, Branch[]>();
    for (const branch of nets[index]) for (const end of [branch.path[0], branch.path.at(-1)!]) {
      const id = pointKey(end);
      if (!incident.has(id)) incident.set(id, []);
      incident.get(id)!.push(branch);
    }
    return joints.map(joint => {
      const spokes = incident.get(pointKey(joint));
      if (!spokes || spokes.length < 3 || spokes.length > 4) return joint;
      const next = moveJunction(joint, spokes, obstacles);
      if (next !== joint) changes++;
      return next;
    });
  });
  const x = compactAxis(layout.boxes, paths, 'x'), y = compactAxis(layout.boxes, paths, 'y');
  const moved = (axis: typeof x) => [...axis.mapped].some(([from, to]) => from !== to);
  if (!changes && !moved(x) && !moved(y)) return { layout: { ...layout, width: x.size, height: y.size }, stable: true };
  const move = (p: Point) => ({ x: x.mapped.get(p.x)!, y: y.mapped.get(p.y)! });
  const routes = paths.map((net, index) => ({
    joints: joints[index].map(move),
    segments: net.flatMap(path => path.slice(1).map((p, i): Segment => {
      const a = move(path[i]), b = move(p);
      return a.x > b.x || a.y > b.y ? [b, a] : [a, b];
    })),
  }));
  return { layout: { boxes: layout.boxes.map(b => ({ ...b, ...move(b) })), routes, width: x.size, height: y.size }, stable: false };
}

// Channel trunks can span thousands of pins. Check one promising segment
// for an uninterrupted run before constructing a graph of every branch.
// Only marked junctions split a segment. A negative result is inconclusive.
function fitsOnTrunk(route: Route, required: number) {
  const segment = route.segments.find(([a, b]) => distance(a, b) >= required);
  if (!segment) return false;
  const [a, b] = segment;
  const axis = a.x === b.x ? 'y' : 'x';
  const fixed = axis === 'x' ? 'y' : 'x';
  const lo = Math.min(a[axis], b[axis]), hi = Math.max(a[axis], b[axis]);
  const cuts: number[] = [];
  for (const p of route.joints)
    if (p[fixed] === a[fixed] && lo < p[axis] && p[axis] < hi) cuts.push(p[axis]);
  let last = lo;
  for (const cut of cuts.sort((a, b) => a - b)) {
    if (cut - last >= required) return true;
    last = cut;
  }
  return hi - last >= required;
}

// Insert space only between grid columns (or rows) that no component spans.
// Moving all tracks at a cut together preserves pins, crossings and junctions.
export function spaceWireLabels(layout: Layout, lengths: number[], channelTrunks = false): Layout {
  function axisPlan(axis: 'x' | 'y', size: 'width' | 'height') {
    const cuts = new Int32Array(layout[size] + 1);
    for (const box of layout.boxes) {
      cuts[box[axis]]++;
      cuts[box[axis] + box[size]]--;
    }
    // For each coordinate, remember the latest safe cut before it.
    let occupied = 0, last = 0;
    for (let i = 0; i < cuts.length; i++) {
      occupied += cuts[i];
      cuts[i] = last;
      if (!occupied) last = i + 1;
    }
    const needs = new Map<number, { start: number; extra: number }[]>();
    function offsets() {
      const offset = new Int32Array(cuts.length);
      for (let i = 1; i < offset.length; i++) {
        offset[i] = offset[i - 1];
        // Parallel labels sharing a gap need only the largest shortfall.
        for (const { start, extra } of needs.get(i) ?? []) offset[i] = Math.max(offset[i], offset[start] + extra);
      }
      return offset;
    }
    return { cuts, needs, offsets };
  }
  const x = axisPlan('x', 'width'), y = axisPlan('y', 'height');
  layout.routes.forEach((route, index) => {
    const required = lengths[index];
    if (!required || (channelTrunks && route.joints.length > 32 && fitsOnTrunk(route, required))) return;
    let best: { axis: typeof x; cut: number; start: number; extra: number } | undefined;
    for (const path of routePaths(route)) for (let i = 1; i < path.length; i++) {
      const a = path[i - 1], b = path[i];
      const extra = required - distance(a, b);
      if (extra <= 0) return;
      const key = a.x === b.x ? 'y' : 'x';
      const axis = key === 'x' ? x : y;
      const start = Math.min(a[key], b[key]);
      const cut = axis.cuts[Math.max(a[key], b[key])];
      if (cut > start && (!best || extra < best.extra)) best = { axis, cut, start, extra };
    }
    if (best) {
      const { axis, cut, start, extra } = best;
      if (!axis.needs.has(cut)) axis.needs.set(cut, []);
      axis.needs.get(cut)!.push({ start, extra });
    }
  });
  if (!x.needs.size && !y.needs.size) return layout;
  const dx = x.offsets(), dy = y.offsets();
  const move = (p: Point) => ({ x: p.x + dx[p.x], y: p.y + dy[p.y] });
  return {
    width: layout.width + dx[layout.width], height: layout.height + dy[layout.height],
    boxes: layout.boxes.map(box => ({ ...box, ...move(box) })),
    routes: layout.routes.map(route => ({
      joints: route.joints.map(move),
      segments: route.segments.map(([a,b]): Segment => [move(a), move(b)]),
    })),
  };
}

export function optimizeLayout(initial: Layout): Layout {
  // Shortcuts strictly reduce grid length or segment count. Compaction only
  // contracts gaps. Rebuild the obstacle index on each new set of coordinates.
  let layout = initial;
  for (;;) {
    const result = optimizeRound(layout);
    if (result.stable) return result.layout;
    layout = result.layout;
  }
}

interface Pin { part: number; at: Terminal }
const externalKinds = new Set(['input', 'output', 'clock', 'inout']);
const rectangle = (box: Box) => bounds(box, { x: box.x + box.width, y: box.y + box.height });

function measureNet(route: Route, index: number) {
  const paths = routePaths(route);
  const tracks = paths.flatMap(path => spansFor(path).map(span => ({ span, index })));
  const horizontal = tracks.filter(({ span }) => span.top === span.bottom);
  const vertical = tracks.filter(({ span }) => span.left === span.right);
  const score = paths.reduce((total, path) => total + pathLength(path) + 5 * (path.length - 2), 0);
  return { route, paths, horizontal, vertical, score };
}

function measureRoutes(routes: Route[], previous?: ReturnType<typeof measureNet>[]) {
  // Local trials replace only the rerouted nets. Preserve track order when
  // rescoring crossings so that ties in the next trial are resolved as before.
  const nets = routes.map((route, index) =>
    previous?.[index]?.route === route ? previous[index] : measureNet(route, index));
  const horizontal = nets.flatMap(net => net.horizontal);
  const vertical = nets.flatMap(net => net.vertical);
  const crossings = new Map<number, Set<number>>();
  let score = nets.reduce((sum, net) => sum + net.score, 0);
  for (const h of horizontal) for (const v of vertical) {
    if (h.index === v.index || h.span.left >= v.span.left || h.span.right <= v.span.left
      || v.span.top >= h.span.top || v.span.bottom <= h.span.top) continue;
    score += 8;
    for (const [a, b] of [[h.index, v.index], [v.index, h.index]]) {
      if (!crossings.has(a)) crossings.set(a, new Set());
      crossings.get(a)!.add(b);
    }
  }
  return { nets, paths: nets.map(net => net.paths), crossings, score };
}

function roomFor(box: Box, part: number, layout: Layout) {
  const padded = { x: box.x - 1, y: box.y - 1, width: box.width + 2, height: box.height + 2 };
  return box.x >= 2 && box.y >= 2 && box.x + box.width <= layout.width - 2 && box.y + box.height <= layout.height - 2
    && layout.boxes.every((other, i) => i === part || onlyMeetsAt(rectangle(padded), rectangle(other)));
}

// Refine the initial placement while there is still room to move components.
// Each trial preserves unaffected routes and has a shared interactive time budget.
export function refineLayout(initial: Layout, groups: Pin[][], kinds: string[], budget = 150): Layout {
  if (groups.length > 128 || initial.boxes.length > 160 || initial.width * initial.height > 400_000
    || initial.routes.reduce((n, route) => n + route.segments.length, 0) > 900) return initial;
  const deadline = performance.now() + budget;
  let layout = initial;
  let quality = measureRoutes(initial.routes);
  let attempts = 0;
  const canTry = () => attempts < 24 && performance.now() < deadline;
  const terminalsFor = (boxes: Box[]) => groups.map(group => group.map(({ part, at }) => ({
    side: at.side, point: { x: boxes[part].x + at.point.x, y: boxes[part].y + at.point.y },
  })));
  const partNets = initial.boxes.map(() => new Set<number>());
  groups.forEach((group, i) => group.forEach(({ part }) => partNets[part].add(i)));

  function trial(boxes: Box[], order: number[]) {
    if (!canTry()) return false;
    attempts++;
    let routes: Route[];
    try {
      routes = routeNets(layout.width, layout.height, boxes, terminalsFor(boxes), deadline, { routes: layout.routes, order });
    } catch {
      return false;
    }
    const candidate = measureRoutes(routes, quality.nets);
    if (candidate.score >= quality.score) return false;
    quality = candidate;
    layout = { ...layout, boxes, routes };
    return true;
  }

  const detours = quality.paths.flatMap((net, index) => net.filter(path => path.length > 3).map(path => ({
    index, path, excess: pathLength(path) - distance(path[0], path.at(-1)!) + 5 * (path.length - 2),
  }))).sort((a, b) => b.excess - a.excess);

  // Compare swaps in the same column when the parts participate in a crossing.
  const columns = new Map<number, number[]>();
  layout.boxes.forEach((box, part) => {
    if (externalKinds.has(kinds[part])) return;
    if (!columns.has(box.x)) columns.set(box.x, []);
    columns.get(box.x)!.push(part);
  });
  for (const parts of columns.values()) {
    parts.sort((a, b) => layout.boxes[a].y - layout.boxes[b].y);
    for (let row = 1; row < parts.length && canTry(); row++) {
      const a = parts[row - 1], b = parts[row];
      const affected = new Set([...partNets[a], ...partNets[b]]);
      if (affected.size > 8 || ![...affected].some(net => quality.crossings.has(net))) continue;
      const top = layout.boxes[a], bottom = layout.boxes[b];
      if (top.width !== bottom.width || top.height !== bottom.height) continue;
      const boxes = layout.boxes.map((box, part) => part === a ? { ...box, y: bottom.y }
        : part === b ? { ...box, y: top.y } : box);
      if (trial(boxes, [...affected])) [parts[row - 1], parts[row]] = [b, a];
    }
  }

  // Find the obstacles to a simpler path and try shifts that clear that path.
  for (const { path, index } of detours.slice(0, 10)) {
    if (!canTry()) break;
    if (layout.routes[index] !== initial.routes[index]) continue;
    let improved = false;
    for (const shortcut of [...shortcuts([path[0], path[1], path.at(-1)!])]) {
      for (const span of spansFor(shortcut)) {
        for (const [part, box] of layout.boxes.entries()) {
          if (!canTry() || improved) break;
          if (externalKinds.has(kinds[part]) || partNets[part].has(index) || onlyMeetsAt(span, rectangle(box))) continue;
          const shifts = span.top === span.bottom
            ? [{ ...box, y: span.top - box.height - 1 }, { ...box, y: span.top + 1 }]
            : [{ ...box, x: span.left - box.width - 1 }, { ...box, x: span.left + 1 }];
          shifts.sort((a, b) => distance(a, box) - distance(b, box));
          for (const moved of shifts) {
            if (distance(moved, box) > 8 || !roomFor(moved, part, layout)) continue;
            const affected = new Set([index, ...partNets[part]]);
            const area = rectangle(moved);
            layout.routes.forEach(({ segments }, net) => {
              if (segments.some(([a, b]) => !onlyMeetsAt(bounds(a, b), area))) affected.add(net);
            });
            if (affected.size > 8) continue;
            const boxes = layout.boxes.map((b, i) => i === part ? moved : b);
            if (trial(boxes, [...affected])) { improved = true; break; }
          }
        }
        if (improved) break;
      }
      if (improved) break;
    }
  }

  // Give a detouring or crossing net first choice of its track, then reconnect
  // the crossing nets or tracks occupying its short route.
  const priority = new Set([...detours.map(({ index }) => index), ...quality.crossings.keys()]);
  for (const index of priority) {
    if (!canTry()) break;
    const related = new Set(quality.crossings.get(index));
    for (const path of quality.paths[index]) {
      if (path.length < 4) continue;
      const direct = [...shortcuts([path[0], path[1], path.at(-1)!])].flatMap(spansFor);
      layout.routes.forEach(({ segments }, net) => {
        if (net === index) return;
        if (segments.some(([a, b]) => direct.some(span => !onlyMeetsAt(bounds(a, b), span)))) related.add(net);
      });
    }
    related.delete(index);
    const partners = [...related].slice(0, 4);
    for (const partner of partners) if (trial(layout.boxes, [index, partner])) break;
    if (partners.length > 1) trial(layout.boxes, [index, ...partners]);
  }
  return layout;
}
