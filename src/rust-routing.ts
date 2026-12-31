import type { Box, Point, Route, RoutedEndpoint } from './routing';
import type { Layout } from './optimize-layout';

declare const __ROUTING_WASM__: string;
interface Kernel {
  memory: WebAssembly.Memory;
  reserve(words: number): number;
  execute(operation: number): number;
}
let kernel: Kernel | undefined;
let searchDeadline = Infinity;
export function enableRust() {
  if (typeof __ROUTING_WASM__ === 'undefined' || !__ROUTING_WASM__) return;
  const bytes = Uint8Array.from(atob(__ROUTING_WASM__), c => c.charCodeAt(0));
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {
    env: { expired: () => Number(performance.now() > searchDeadline) },
  });
  kernel = instance.exports as unknown as Kernel;
}

// All offsets crossing the boundary are byte addresses. The words inside
// the buffer are i32. Never retain a view across calls that may grow memory.
function call(op: number, size: number, write: (words: Int32Array) => number) {
  const k = kernel!;
  const ptr = k.reserve(size);
  if (write(new Int32Array(k.memory.buffer, ptr, size)) !== size) throw new Error('Invalid routing input length');
  const result = k.execute(op);
  const count = new Int32Array(k.memory.buffer, result, 1)[0];
  return new Reader(new Int32Array(k.memory.buffer, result + 4, count));
}

class Reader {
  private pos = 0;
  constructor(private data: Int32Array) {}
  get remaining() { return this.data.length - this.pos; }
  int() { return this.data[this.pos++]; }
  point() { return { x: this.int(), y: this.int() }; }
  route(): Route {
    const segments: Route['segments'] = [], joints = [];
    for (let n = this.int(); n > 0; n--) segments.push([this.point(), this.point()]);
    for (let n = this.int(); n > 0; n--) joints.push(this.point());
    return { segments, joints };
  }
  done() {
    if (this.pos !== this.data.length) throw new Error('Invalid routing output length');
  }
}

const side = { right: 0, bottom: 1, left: 2, top: 3 };
export function rustChannels(boxes: Box[], groups: RoutedEndpoint[][], kinds: string[], columns?: number[][]): Layout | undefined {
  if (!kernel) return;
  const size = 3 + 3 * boxes.length + (columns ? boxes.length + columns.length : 0) + groups.reduce((s, g) => s + 2 + 4 * g.length, 0);
  const reader = call(columns ? 0 : 3, size, words => {
    let i = 0;
    words[i++] = boxes.length;
    for (let j = 0; j < boxes.length; j++) {
      words[i++] = boxes[j].width;
      words[i++] = boxes[j].height;
      words[i++] = kinds[j] === 'output' ? 2 : Number(['input', 'clock', 'inout'].includes(kinds[j]));
    }
    words[i++] = columns?.length ?? 0;
    for (const col of columns ?? []) {
      words[i++] = col.length;
      words.set(col, i);
      i += col.length;
    }
    words[i++] = groups.length;
    for (const group of groups) {
      words[i++] = (group.find(e => e.direction === 'output') ?? group[0])?.part ?? 0;
      words[i++] = group.length;
      for (const { part, at } of group) {
        words[i++] = part;
        words[i++] = at.point.x;
        words[i++] = at.point.y;
        words[i++] = side[at.side];
      }
    }
    return i;
  });
  const width = reader.int(), height = reader.int();
  const placed = boxes.map(box => ({ ...box, x: reader.int(), y: reader.int() }));
  const routes = groups.map(() => reader.route());
  reader.done();
  return { width, height, boxes: placed, routes };
}

export function rustRound(layout: Layout, paths: Point[][][]) {
  if (!kernel) return;
  let size = 2 + layout.boxes.length * 4;
  for (let i = 0; i < paths.length; i++) {
    size += 2 + layout.routes[i].joints.length * 2;
    for (const path of paths[i]) size += 1 + path.length * 2;
  }
  const reader = call(1, size, words => {
    let i = 0;
    const points = (list: Point[]) => {
      words[i++] = list.length;
      for (const p of list) { words[i++] = p.x; words[i++] = p.y; }
    };
    words[i++] = layout.boxes.length;
    for (const box of layout.boxes) {
      words[i++] = box.x; words[i++] = box.y;
      words[i++] = box.width; words[i++] = box.height;
    }
    words[i++] = paths.length;
    for (let n = 0; n < paths.length; n++) {
      words[i++] = paths[n].length;
      for (const path of paths[n]) points(path);
      points(layout.routes[n].joints);
    }
    return i;
  });
  const width = reader.int(), height = reader.int(), stable = !reader.int();
  const boxes = stable ? layout.boxes : layout.boxes.map(b => ({ ...b, ...reader.point() }));
  const routes = stable ? layout.routes : layout.routes.map(() => reader.route());
  reader.done();
  return { stable, layout: { boxes, routes, width, height } };
}

export function rustSearch(grid: Uint8Array, stride: number, origin: number, target: Point, net: number,
  tree: Map<number, number>, reservations: Map<number, number>, deadline: number,
  link: (from: number, to: number, direction: number) => void) {
  if (!kernel || origin < 0 || origin >= grid.length * 4 || !Number.isInteger(stride)) return;
  searchDeadline = deadline;
  const reader = call(2, 4 + grid.length, words => {
    words.set([stride, origin, target.x, target.y]);
    words.set(grid, 4);
    for (const id of tree.keys()) {
      if (id < 0 || id >= grid.length) continue;
      words[4 + id] |= 64;
      if (reservations.get(id) === net) words[4 + id] &= ~32;
    }
    return words.length;
  });
  if (!reader.remaining) return false;
  let state = reader.int();
  if (state < 0) throw new Error('Routing deadline exceeded');
  while (reader.remaining) {
    const previous = reader.int();
    link(previous >>> 2, state >>> 2, state & 3);
    state = previous;
  }
  return true;
}
