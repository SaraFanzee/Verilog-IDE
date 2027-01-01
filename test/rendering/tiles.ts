import type { IndexedLine } from '../../src/schematic';

declare const __TILES_WASM__: string;
interface Kernel {
  memory: WebAssembly.Memory;
  boxes(words: number): number;
  changes(count: number): number;
  build(width: number, height: number, count: number, zoom: number, left: number, top: number): void;
  repaint(count: number): number;
  pick(x: number, y: number): number;
  result(): number;
}

// Only the existing conservative stroke bounds are uploaded. Rust owns
// invalidation and paint order. Canvas retains the exact paths for both
// rasterization and the narrow phase of point picking.
export class Tiles {
  private kernel: Kernel;
  private offset = 0;
  private readonly changed: number[] = [];

  constructor() {
    const bytes = Uint8Array.from(atob(__TILES_WASM__), c => c.charCodeAt(0));
    this.kernel = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports as unknown as Kernel;
  }

  build(lines: IndexedLine[], canvas: HTMLCanvasElement, zoom: number, left: number, top: number) {
    const k = this.kernel;
    this.changed.length = 0;
    this.offset = k.changes(lines.length);
    const count = lines.reduce((n, line) => n + line.strokes.length, 0) * 5;
    const offset = k.boxes(count);
    const data = new Float32Array(k.memory.buffer, offset, count);
    let pos = 0;
    for (let i = 0; i < lines.length; i++) for (const { box } of lines[i].strokes) {
      data[pos++] = i;
      data[pos++] = box.x * 8;
      data[pos++] = box.y * 8;
      data[pos++] = (box.x + box.width) * 8;
      data[pos++] = (box.y + box.height) * 8;
    }
    k.build(canvas.width, canvas.height, lines.length, zoom, left, top);
  }

  mark(index: number) {
    this.changed.push(index);
  }

  private result(length: number) {
    const k = this.kernel;
    return new Uint32Array(k.memory.buffer, k.result(), length);
  }

  pick(x: number, y: number) {
    return this.result(this.kernel.pick(x, y));
  }

  plan(count: number) {
    const k = this.kernel, size = this.changed.length;
    if (size > count / 4) {
      this.changed.length = 0;
      return;
    }
    new Uint32Array(k.memory.buffer, this.offset, size).set(this.changed);
    this.changed.length = 0;
    const data = this.result(k.repaint(size));
    const start = 1 + data[0] * 4;
    if (data.length - start > count * .65) return;
    return { clips: data.subarray(1, start), wires: data.subarray(start) };
  }
}
