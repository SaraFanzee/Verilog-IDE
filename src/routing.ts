import { rustChannels, rustSearch } from './rust-routing';
import { LocalizedError, message } from './i18n';
import type { Direction } from './protocol';
export interface Point { x: number; y: number }
export interface Box extends Point { width: number; height: number }
export interface Terminal { point: Point; side: 'left' | 'right' | 'top' | 'bottom' }
export interface RoutedEndpoint { part: number; at: Terminal; direction?: Direction }
const sideDirection = { right: 0, bottom: 1, left: 2, top: 3 };
export interface Route { segments: [Point, Point][]; joints: Point[] }

const key = (point: Point) => point.x + ',' + point.y;

// Only marked junctions split a through segment. Bare crossings stay independent.
function indexJoints(joints: Point[], fixed: 'x' | 'y') {
  const axis = fixed === 'x' ? 'y' : 'x';
  const lines = new Map<number, Point[]>();
  for (const p of joints) {
    if (!lines.has(p[fixed])) lines.set(p[fixed], []);
    lines.get(p[fixed])!.push(p);
  }
  for (const line of lines.values()) line.sort((a, b) => a[axis] - b[axis]);
  return lines;
}

interface Vertex {
  point: Point;
  neighbours: Vertex[];
  used?: Set<Vertex>;
}

function connections(route: Route) {
  const columns = route.joints.length > 16 ? indexJoints(route.joints, 'x') : undefined;
  const rows = columns && indexJoints(route.joints, 'y');
  // Resolve coordinates once. Traversals can then follow vertex references
  // without formatting point and edge keys at each step.
  const vertices = new Map<string, Vertex>();
  const vertex = (point: Point) => {
    const id = key(point);
    let result = vertices.get(id);
    if (!result) {
      result = { point, neighbours: [] };
      vertices.set(id, result);
    }
    return result;
  };
  const link = (a: Vertex, b: Vertex) => {
    a.neighbours.push(b);
    b.neighbours.push(a);
  };
  for (const [a, b] of route.segments) {
    if (a.x === b.x && a.y === b.y) continue;
    const axis = a.x === b.x ? 'y' : 'x';
    const fixed = axis === 'y' ? 'x' : 'y';
    const low = Math.min(a[axis], b[axis]), high = Math.max(a[axis], b[axis]);
    const lines = fixed === 'x' ? columns : rows;
    const line = lines ? lines.get(a[fixed]) : route.joints.length && route.joints
      .filter(p => p[fixed] === a[fixed]).sort((u, v) => u[axis] - v[axis]);
    let prev = vertex(a[axis] === low ? a : b);
    if (line) {
      // Skip joints at the endpoint and on earlier portions of this line.
      let left = 0, right = line.length;
      while (left < right) {
        const mid = (left + right) >>> 1;
        if (line[mid][axis] <= low) left = mid + 1;
        else right = mid;
      }
      for (let i = left; i < line.length && line[i][axis] < high; i++) {
        const next = vertex(line[i]);
        link(prev, next);
        prev = next;
      }
    }
    link(prev, vertex(a[axis] === low ? b : a));
  }
  return vertices;
}

// Draw each uninterrupted wire as a single stroke, including all its elbows.
export function routePaths(route: Route): Point[][] {
  const paths: Point[][] = [];
  for (const start of connections(route).values()) {
    if (start.neighbours.length === 2) continue;
    for (const next of start.neighbours) {
      if (start.used?.has(next)) continue;
      const path = [start.point];
      let prev = start;
      let at = next;
      while (at.neighbours.length === 2) {
        const other = at.neighbours[0] === prev ? at.neighbours[1] : at.neighbours[0];
        const p = at.point;
        if (!(prev.point.x === p.x && p.x === other.point.x || prev.point.y === p.y && p.y === other.point.y))
          path.push(p);
        prev = at;
        at = other;
      }
      (at.used ??= new Set()).add(prev);
      path.push(at.point);
      paths.push(path);
    }
  }
  return paths;
}

export function routeBranch(route: Route, from: Point, to: Point): Point[] {
  if (from.x === to.x && from.y === to.y) return [from];
  const vertices = connections(route);
  const start = vertices.get(key(from)), end = vertices.get(key(to));
  if (!start || !end) return [];
  const previous = new Map<Vertex, Vertex | undefined>([[start, undefined]]);
  const queue = [start];
  for (let i = 0; i < queue.length; i++) {
    const at = queue[i];
    if (at === end) {
      const path: Point[] = [];
      for (let p: Vertex | undefined = at; p; p = previous.get(p)) path.push(p.point);
      return path.reverse();
    }
    for (const next of at.neighbours) if (!previous.has(next)) {
      previous.set(next, at); queue.push(next);
    }
  }
  return [];
}

interface Search { id: number; cost: number; priority: number; previous?: Search }
const directions = [1, 2, 4, 8]; // east, south, west, north
const junction = Array.from({ length: 16 }, (_, mask) => directions.filter(d => mask & d).length >= 3);
const horizontal = 5;
const vertical = 10;

class Queue {
  private items: Search[] = [];

  push(item: Search) {
    let position = this.items.length;
    this.items.push(item);
    while (position > 0) {
      const parent = (position - 1) >>> 1;
      if (this.items[parent].priority <= item.priority) break;
      this.items[position] = this.items[parent];
      position = parent;
    }
    this.items[position] = item;
  }

  pop() {
    const first = this.items[0];
    const last = this.items.pop();
    if (!last || this.items.length === 0) return first;
    let position = 0;
    while (position * 2 + 1 < this.items.length) {
      let child = position * 2 + 1;
      if (this.items[child + 1]?.priority < this.items[child].priority) child++;
      if (last.priority <= this.items[child].priority) break;
      this.items[position] = this.items[child];
      position = child;
    }
    this.items[position] = last;
    return first;
  }
}

// A* keeps a separate best cost per incoming direction. Reuse the table
// across connections and clear only visited states. Zero means unseen.
class SearchCosts {
  private readonly costs: Uint32Array;
  private readonly used: number[] = [];

  constructor(area: number) {
    this.costs = new Uint32Array(area * 4);
  }

  get(id: number) {
    const value = this.costs[id];
    return value ? value - 1 : undefined;
  }

  set(id: number, cost: number) {
    if (!this.costs[id]) this.used.push(id);
    this.costs[id] = cost + 1;
  }

  clear() {
    for (const id of this.used) this.costs[id] = 0;
    this.used.length = 0;
  }
}

interface Reroute { routes: Route[]; order: number[] }

export function routeNets(width: number, height: number, boxes: Box[], nets: Terminal[][], deadline = Infinity, reroute?: Reroute): Route[] {
  const stride = width + 1;
  const key = ({ x, y }: Point) => y * stride + x;
  const point = (key: number) => ({ x: key % stride, y: Math.floor(key / stride) });
  const offsets = [1, stride, -1, -stride];
  const sparse = new Map<number, number>();
  const reservations = new Map<number, number>();
  // Cache obstacle, reservation and direction flags for the inner search loop.
  // Large canvases retain sparse lookups.
  const area = stride * (height + 1);
  const grid = area > 0 && area <= 1_000_000 && Number.isInteger(area) ? new Uint8Array(area) : undefined;
  let costs: SearchCosts | undefined;
  const wire = 15, obstacle = 16, reservedPin = 32;
  const flagsAt = (at: number) => grid?.[at] ?? sparse.get(at) ?? 0;
  const mark = (at: number, flags: number) => {
    if (grid?.[at] !== undefined) grid[at] |= flags;
    else sparse.set(at, (sparse.get(at) ?? 0) | flags);
  };
  let searches = 0;
  const checkTime = () => {
    if ((++searches & 511) === 0 && performance.now() > deadline) throw new LocalizedError(message('routingTimeout'));
  };
  for (const box of boxes) {
    for (let y = box.y; y <= box.y + box.height; y++) {
      for (let x = box.x; x <= box.x + box.width; x++) mark(y * stride + x, obstacle);
    }
  }
  if (reroute) {
    const selected = new Set(reroute.order);
    reroute.routes.forEach((route, index) => {
      if (selected.has(index)) return;
      for (const [a, b] of route.segments) {
        const direction = a.x === b.x ? (a.y < b.y ? 1 : 3) : (a.x < b.x ? 0 : 2);
        const step = offsets[direction];
        const end = key(b);
        if (key(a) === end) continue;
        for (let at = key(a); at !== end; at += step) {
          checkTime();
          mark(at, directions[direction]);
          mark(at + step, directions[(direction + 2) % 4]);
        }
      }
    });
  }
  const starts = nets.map((terminals, index) => terminals.map(terminal => {
    const direction = sideDirection[terminal.side];
    const anchor = key(terminal.point);
    const start = anchor + offsets[direction];
    reservations.set(start, index);
    mark(start, reservedPin);
    return { anchor, start, direction };
  }));

  function route(terminals: typeof starts[number], index: number): Route {
    if (reroute && terminals.length > 1 && terminals.some(({ start }) =>
      flagsAt(start) & (obstacle | wire) || reservations.get(start) !== index)) {
      throw new LocalizedError(message('pinClearance'));
    }
    const tree = new Map<number, number>();
    const added: number[] = [];
    const put = (at: number, mask: number) => {
      if (!tree.has(at)) added.push(at);
      tree.set(at, (tree.get(at) ?? 0) | mask);
    };
    const link = (from: number, to: number, direction: number) => {
      put(from, directions[direction]);
      put(to, directions[(direction + 2) % 4]);
    };
    const distance = (a: Point, b: Point) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
    const pinBlocked = (at: number, flags: number) =>
      (flags & reservedPin) && (reservations.get(at) !== index || !tree.has(at));

    // On an unobstructed straight run toward the target, each forward
    // step strictly lowers A* priority. No alternative can be popped first.
    function direct(start: number, direction: number, target: Point) {
      const { x, y } = point(start);
      const alongX = direction % 2 === 0;
      if (alongX ? y !== target.y : x !== target.x) return false;
      const step = offsets[direction];
      const length = (alongX ? target.x - x : target.y - y) * Math.sign(step);
      if (length <= 0 || !Number.isInteger(length) || flagsAt(start) & wire ||
        x < 1 || x >= width || y < 1 || y >= height ||
        target.x < 1 || target.x >= width || target.y < 1 || target.y >= height) return false;
      let at = start, steps = 0;
      while (steps < length && !tree.has(at)) {
        checkTime();
        at += step;
        steps++;
        const flags = flagsAt(at);
        if (flags & (obstacle | wire) || pinBlocked(at, flags)) return false;
      }
      if (!tree.has(at)) return false;
      // Backtrack in the same order as the queue-based search.
      for (; steps > 0; steps--, at -= step) link(at - step, at, direction);
      return true;
    }

    function connect(start: number, direction: number, target: Point) {
      if (direct(start, direction, target)) return true;
      const estimate = (at: Point) => distance(at, target);
      const origin = start * 4 + direction;
      if (grid) {
        const found = rustSearch(grid, stride, origin, target, index, tree, reservations, deadline, link);
        if (found !== undefined) return found;
      }
      const queue = new Queue();
      const canIndex = grid && area <= 131_072 && grid[start] !== undefined && Number.isInteger(stride);
      if (canIndex) costs?.clear();
      let visited = canIndex && costs ? costs : new Map<number, number>();
      visited.set(origin, 0);
      queue.push({ id: origin, cost: 0, priority: estimate(point(start)) });
      for (let next = queue.pop(); next; next = queue.pop()) {
        checkTime();
        if (visited.get(next.id) !== next.cost) continue;
        // Short searches avoid allocating the dense table (up to 2 MiB).
        if (canIndex && visited instanceof Map && visited.size >= 1024) {
          costs = new SearchCosts(area);
          for (const [id, cost] of visited) costs.set(id, cost);
          visited = costs;
        }
        const at = Math.floor(next.id / 4);
        const arrival = next.id % 4;
        const foreign = flagsAt(at) & wire;
        if (!foreign && tree.has(at)) {
          for (let current = next; current.previous; current = current.previous) {
            link(Math.floor(current.previous.id / 4), Math.floor(current.id / 4), current.id % 4);
          }
          return true;
        }
        const { x, y } = point(at);
        for (let step = 0; step < 4; step++) {
          if (step === (arrival + 2) % 4 || (foreign && step !== arrival)) continue;
          if ((step === 0 && x >= width - 1) || (step === 1 && y >= height - 1)
            || (step === 2 && x <= 1) || (step === 3 && y <= 1)) continue;
          const target = at + offsets[step];
          const flags = flagsAt(target);
          if (flags & obstacle || pinBlocked(target, flags)) continue;
          const mask = flags & wire;
          if (mask && mask !== (step % 2 === 0 ? vertical : horizontal)) continue;
          if (mask && tree.has(target)) continue;
          const state = target * 4 + step;
          const cost = next.cost + 1 + (step === arrival ? 0 : 3) + (mask ? 2 : 0);
          if (cost >= (visited.get(state) ?? Infinity)) continue;
          visited.set(state, cost);
          queue.push({ id: state, cost, priority: cost + 1.7 * estimate(point(target)), previous: next });
        }
      }
      return false;
    }

    if (terminals.length < 2) return { segments: [], joints: [] };
    const [first, ...rest] = terminals;
    link(first.anchor, first.start, first.direction);
    const pending = rest.map(terminal => ({
      terminal, origin: point(terminal.start), best: Infinity, result: undefined as Point | undefined,
    }));
    while (pending.length) {
      // Only the newly added tree points can improve a candidate's distance.
      // Equal distances keep the earlier point and terminal in insertion order.
      let nearest = pending[0];
      for (const value of added) {
        if (flagsAt(value) & (obstacle | wire)) continue;
        const at = point(value);
        for (const candidate of pending) {
          const length = distance(candidate.origin, at);
          if (length >= candidate.best) continue;
          candidate.result = at;
          candidate.best = length;
        }
      }
      added.length = 0;
      for (const candidate of pending) if (candidate.best < nearest.best) nearest = candidate;
      const tryConnect = ({ terminal, result }: typeof nearest) =>
        result && connect(terminal.start, terminal.direction, result);
      // Most searches succeed on the nearest terminal. Sort only on failure.
      const connected = tryConnect(nearest) ? nearest : pending.filter(c => c !== nearest)
        .sort((a, b) => a.best - b.best).find(tryConnect);
      if (!connected) throw new LocalizedError(message('routingChannels'));
      const { terminal } = connected;
      link(terminal.anchor, terminal.start, terminal.direction);
      pending.splice(pending.indexOf(connected), 1);
    }

    const segments: Route['segments'] = [];
    const joints: Point[] = [];
    for (const [at, mask] of tree) {
      mark(at, mask);
      if (junction[mask]) joints.push(point(at));
      for (const [direction, group] of [[0, horizontal], [1, vertical]] as const) {
        if (!(mask & directions[direction]) || mask === group) continue;
        let end = at + offsets[direction];
        while (tree.get(end) === group) end += offsets[direction];
        segments.push([point(at), point(end)]);
      }
    }
    return { segments, joints };
  }

  if (reroute) {
    const result = [...reroute.routes];
    for (const index of reroute.order) result[index] = route(starts[index], index);
    return result;
  }
  const result: Route[] = [];
  // Route constrained, short nets before long trunks, preserving input order in output.
  const ordered = starts.map((terminals, index) => ({ terminals, index })).sort((a, b) => a.terminals.length - b.terminals.length);
  for (const { terminals, index } of ordered) result[index] = route(terminals, index);
  return result;
}

interface Span { lo: number; hi: number; lane: number }

// Disjoint spans reuse a lane. A shared endpoint still requires separate lanes.
function assignLanes(spans: Span[]) {
  if (!spans.length) return 0;
  // Each subtree stores the earliest end in its range of lanes. Descend
  // left first to preserve the original lowest-free-lane tie break.
  let base = 1;
  while (base < spans.length) base *= 2;
  const ends = new Float64Array(base * 2).fill(-Infinity);
  let count = 0;
  for (const span of spans.sort((a, b) => a.lo - b.lo || b.hi - a.hi)) {
    let node = 1;
    while (node < base) {
      node *= 2;
      if (ends[node] >= span.lo) node++;
    }
    span.lane = node - base;
    count = Math.max(count, span.lane + 1);
    ends[node] = span.hi;
    while (node > 1) {
      node >>= 1;
      ends[node] = Math.min(ends[node * 2], ends[node * 2 + 1]);
    }
  }
  return count;
}

type Endpoint = RoutedEndpoint;
export function routeChannels(boxes: Box[], groups: Endpoint[][], kinds: string[] = []) {
  // Recover the layered order from ELK. Overwide ranks are folded locally
  // into adjacent columns. External ports each keep their own outside column.
  const ranks: number[][] = [];
  let rankRight = -Infinity;
  const byX = boxes.map((_, i) => i).sort((a, b) => boxes[a].x - boxes[b].x);
  for (const i of byX) {
    const box = boxes[i];
    if (box.x >= rankRight) ranks.push([]);
    ranks[ranks.length - 1].push(i);
    rankRight = Math.max(rankRight, box.x + box.width);
  }
  return routeRanks(boxes, groups, kinds, ranks);
}

// ELK's network simplex layerer recursively walks connected components.
// For large graphs compute ranks with an explicit DFS stack instead. A back
// edge still gets routed, but imposes no rank constraint on a feedback loop.
export function routeLargeGraph(boxes: Box[], groups: Endpoint[][], kinds: string[]) {
  const successors = boxes.map(() => [] as number[]);
  for (const group of groups) {
    const source = group.find(end => end.direction === 'output') ?? group[0];
    for (const end of group) if (end.part !== source.part) successors[source.part].push(end.part);
  }
  const depth = new Int32Array(boxes.length).fill(-1);
  const stack: number[] = [];
  const next = new Uint32Array(boxes.length);
  let maxDepth = 0;
  for (let start = 0; start < boxes.length; start++) {
    if (depth[start] >= 0) continue;
    stack.push(start);
    while (stack.length) {
      const part = stack[stack.length - 1];
      const targets = successors[part];
      if (next[part] < targets.length) {
        const target = targets[next[part]++];
        if (depth[target] < 0 && !next[target]) stack.push(target);
        continue;
      }
      stack.pop();
      let level = 0;
      for (const target of targets) level = Math.max(level, depth[target] + 1);
      depth[part] = level;
      maxDepth = Math.max(maxDepth, level);
    }
  }
  const ranks = Array.from({ length: maxDepth + 3 }, () => [] as number[]);
  kinds.forEach((kind, i) => {
    const rank = kind === 'output' ? ranks.length - 1
      : ['input', 'clock', 'inout'].includes(kind) ? 0 : maxDepth + 1 - depth[i];
    ranks[rank].push(i);
  });
  return routeRanks(boxes, groups, kinds, ranks.filter(rank => rank.length));
}

function routeRanks(boxes: Box[], groups: Endpoint[][], kinds: string[], ranks: number[][]) {
  const margin = 4;
  let columns: number[][] = [];
  const targetHeight = Math.max(10, Math.ceil(Math.sqrt(boxes.length) * 1.5));
  for (const rank of ranks) {
    rank.sort((a, b) => boxes[a].y - boxes[b].y);
    const external = ['input', 'output', 'clock', 'inout'].includes(kinds[rank[0]]);
    const count = external ? 1 : Math.ceil(rank.length / targetHeight);
    const start = columns.length;
    for (let i = 0; i < count; i++) columns.push([]);
    rank.forEach((part, index) => columns[start + index % count].push(part));
  }

  const routed = rustChannels(boxes, groups, kinds, columns);
  if (routed) return routed;

  // Folding a wide logic layer can separate a gate from its consumers.
  // Sweep in both directions and keep the order with the shortest net spans.
  const neighbours = boxes.map(() => [] as { part: number; weight: number }[]);
  for (const group of groups) {
    const source = group.find(end => end.direction === 'output') ?? group[0];
    if (!source) continue;
    for (const end of group) if (end.part !== source.part) {
      const weight = 1 / Math.sqrt(group.length - 1);
      neighbours[source.part].push({ part: end.part, weight });
      neighbours[end.part].push({ part: source.part, weight });
    }
  }
  const rowOf = new Float64Array(boxes.length);
  const score = new Float64Array(boxes.length);
  const updateRows = (parts: number[]) => parts.forEach((id, i) => { rowOf[id] = i - (parts.length - 1) / 2; });
  columns.forEach(updateRows);
  const cost = () => groups.reduce((sum, group) => {
    if (group.length < 2) return sum;
    let lo = Infinity, hi = -Infinity;
    for (const end of group) {
      const row = rowOf[end.part];
      lo = Math.min(lo, row);
      hi = Math.max(hi, row);
    }
    return sum + hi - lo;
  }, 0);
  let best = columns.map(parts => [...parts]);
  let bestCost = cost();
  for (let pass = 0; pass < 6; pass++) {
    const order = pass % 2 ? [...columns].reverse() : columns;
    for (const parts of order) {
      if (parts.length < 2 || ['input', 'output', 'clock', 'inout'].includes(kinds[parts[0]])) continue;
      for (const id of parts) {
        let sum = rowOf[id] * .4;
        let total = .4;
        for (const { part, weight } of neighbours[id]) { sum += rowOf[part] * weight; total += weight; }
        score[id] = sum / total;
      }
      parts.sort((a, b) => score[a] - score[b]);
      updateRows(parts);
    }
    const length = cost();
    if (length < bestCost) { bestCost = length; best = columns.map(parts => [...parts]); }
  }
  columns = best;
  const location: { column: number; row: number }[] = [];
  const rows = columns.reduce((max, parts) => Math.max(max, parts.length), 0);
  columns.forEach((parts, column) => parts.forEach((part, row) => {
    location[part] = { column, row: row + Math.floor((rows - parts.length) / 2) };
  }));
  const placed = boxes.map(box => ({ ...box }));
  const rowHeights = Array<number>(rows).fill(0);
  type PinRow = { y: number; net: number };
  const pins = boxes.map(() => ({ left: [] as PinRow[], right: [] as PinRow[] }));
  const exits = Array.from({ length: rows }, () => ({ top: [] as Endpoint[], bottom: [] as Endpoint[] }));
  groups.forEach((group, net) => {
    if (group.length < 2) return;
    for (const end of group) {
      const { part, at } = end;
      if (at.side === 'top' || at.side === 'bottom') exits[location[part].row][at.side].push(end);
      else pins[part][at.side].push({ y: at.point.y, net });
    }
  });

  // Adjacent pin stubs must never share a row within the same channel.
  let previous = new Map<number, Map<number, number>>();
  for (const parts of columns) {
    const next = new Map<number, Map<number, number>>();
    for (const i of parts) {
      const row = location[i].row;
      const blocked = previous.get(row);
      let shift = 0;
      const conflicts = (offset: number) => pins[i].left.some(({ y, net }) => {
        const other = blocked?.get(y + offset);
        return other !== undefined && (other !== net || groups[net].length !== 2);
      });
      while (conflicts(shift)) shift++;
      // Keep facing terminals of a point-to-point net on one horizontal line.
      if (blocked) {
        const aligned = (offset: number) => pins[i].left.filter(p => blocked.get(p.y + offset) === p.net).length;
        const limit = shift + 2;
        for (let offset = shift + 1; offset <= limit; offset++)
          if (!conflicts(offset) && aligned(offset) > aligned(shift)) shift = offset;
      }
      placed[i].y = shift;
      rowHeights[row] = Math.max(rowHeights[row], shift + placed[i].height);
      next.set(row, new Map(pins[i].right.map(({ y, net }) => [y + shift, net])));
    }
    previous = next;
  }

  // A net confined to one gap needs only a local vertical trunk. Longer
  // nets bridge between trunks in the row gutter nearest their median pin.
  const bridges = Array.from({ length: rows }, () => [] as Span[]);
  const channels = Array.from({ length: columns.length + 1 }, () => [] as Span[]);
  const plans = groups.map(group => {
    const byGap = new Map<number, Endpoint[]>();
    if (group.length > 1) for (const end of group) {
      const gap = location[end.part].column + (end.at.side === 'left' ? 0 : 1);
      if (!byGap.has(gap)) byGap.set(gap, []);
      byGap.get(gap)!.push(end);
    }
    const gaps = [...byGap.keys()].sort((a, b) => a - b);
    const trunks = gaps.map(gap => ({ gap, ends: byGap.get(gap)!, lo: 0, hi: 0, lane: 0 }));
    const rowOrder = group.map(e => location[e.part].row).sort((a, b) => a - b);
    const row = rowOrder[Math.floor(rowOrder.length / 2)];
    const bridge = gaps.length > 1 ? { lo: gaps[0], hi: gaps[gaps.length - 1], lane: 0 } : undefined;
    if (bridge) bridges[row].push(bridge);
    return { trunks, row, bridge };
  });
  const rowTop: number[] = [];
  const gutterY: number[] = [];
  const exitY = new Map<Endpoint, number>();
  let height = margin;
  for (let row = 0; row < rows; row++) {
    // Each vertical terminal turns in a gutter clear of every symbol in its row.
    for (const end of exits[row].top) exitY.set(end, height++);
    rowTop.push(height);
    height += rowHeights[row] + 2;
    for (const end of exits[row].bottom) exitY.set(end, height++);
    gutterY.push(height);
    height += assignLanes(bridges[row]) + 3;
  }
  placed.forEach((box, i) => { box.y += rowTop[location[i].row]; });
  for (const { trunks, bridge, row } of plans) for (const trunk of trunks) {
    trunk.lo = bridge ? gutterY[row] + bridge.lane : Infinity;
    trunk.hi = bridge ? trunk.lo : -Infinity;
    for (const end of trunk.ends) {
      const y = exitY.get(end) ?? placed[end.part].y + end.at.point.y;
      trunk.lo = Math.min(trunk.lo, y);
      trunk.hi = Math.max(trunk.hi, y);
    }
    channels[trunk.gap].push(trunk);
  }
  let width = margin;
  const gapX: number[] = [];
  channels.forEach((channel, gap) => {
    gapX.push(width);
    width += assignLanes(channel) + 2;
    const parts = columns[gap];
    if (parts) {
      for (const i of parts) placed[i].x = width;
      width += parts.reduce((max, i) => Math.max(max, placed[i].width), 0) + 2;
    }
  });
  const routes = plans.map(({ trunks, bridge, row }): Route => {
    const segments: Route['segments'] = [];
    const joints: Point[] = [];
    const bridgeY = bridge ? gutterY[row] + bridge.lane : undefined;
    const xs = trunks.map(t => gapX[t.gap] + t.lane);
    if (bridgeY !== undefined) segments.push([{ x: xs[0], y: bridgeY }, { x: xs[xs.length - 1], y: bridgeY }]);
    trunks.forEach(({ ends, lo, hi }, i) => {
      const x = xs[i];
      if (lo < hi) segments.push([{ x, y: lo }, { x, y: hi }]);
      if (bridgeY !== undefined && ((i > 0 && i < xs.length - 1) || (lo < bridgeY && bridgeY < hi))) {
        joints.push({ x, y: bridgeY });
      }
      for (const end of ends) {
        const { part, at } = end;
        const pinY = placed[part].y + at.point.y;
        const y = exitY.get(end) ?? pinY;
        const pinX = placed[part].x + at.point.x;
        if (y !== pinY) segments.push([{ x: pinX, y: Math.min(y, pinY) }, { x: pinX, y: Math.max(y, pinY) }]);
        segments.push([{ x: Math.min(x, pinX), y }, { x: Math.max(x, pinX), y }]);
        if (lo < y && y < hi) joints.push({ x, y });
      }
    });
    return { segments, joints };
  });
  return { boxes: placed, routes, width: width + margin, height: height + margin };
}
