// Benchmark only. Keep the production symbols, buses and interactive hit
// paths. Compare native Canvas paths and a Wasm pixel buffer for scalar nets.
import type { OverviewLines } from '../../src/schematic';
import type { Point } from '../../src/routing';
import type { Viewport } from '../../src/schematic-viewport';

declare const __OVERVIEW_WASM__: string;

interface Kernel {
  memory: WebAssembly.Memory;
  reserve(words: number, wires: number): number;
  colors(): number;
  draw(width: number, height: number, zoom: number, left: number, top: number): number;
}

interface Line {
  hit: SVGPathElement;
  d: string;
  dots: number[];
  color: string;
  path?: Path2D;
  circles?: Path2D;
}

// Serialize the same M/L commands that the SVG targets and Path2D use.
// Fail closed if the router ever adds curves or diagonal segments.
function encode(lines: Line[]) {
  const words: number[] = [];
  lines.forEach(({ d, dots }, i) => {
    let x = NaN, y = NaN;
    const tokens = d.split(' ');
    for (let j = 0; j < tokens.length; j += 3) {
      const a = Number(tokens[j + 1]), b = Number(tokens[j + 2]);
      if (!Number.isFinite(a) || !Number.isFinite(b)) throw Error('Invalid coordinate');
      if (tokens[j] === 'L') {
        if (x !== a && y !== b) throw Error('Non-orthogonal wire');
        words.push(i, x, y, a, b);
      } else if (tokens[j] !== 'M') throw Error('Unexpected wire command');
      x = a; y = b;
    }
    for (let j = 0; j < dots.length; j += 2) words.push(-1 - i, dots[j], dots[j + 1], 0, 0);
  });
  return words;
}

export class Overview implements OverviewLines {
  readonly lines: Line[] = [];
  private window!: Viewport;
  private surface = document.createElementNS('http://www.w3.org/2000/svg', 'foreignObject');
  private canvas = document.createElement('canvas');
  private ctx = this.canvas.getContext('2d')!;
  private zoom = 1;
  private left = 0;
  private top = 0;
  private dirty = false;
  private kernel?: Kernel;
  private compiled = false;
  draws = 0;
  paintMs = 0;

  private index = new WeakMap<Element, Line>();
  private pinned?: Line;
  private hovered?: Line;
  private accents = document.createElementNS('http://www.w3.org/2000/svg', 'g');

  constructor(readonly backend: 'canvas' | 'wasm', host: HTMLElement) {
    this.surface.style.pointerEvents = 'none';
    this.surface.append(this.canvas);
    this.accents.style.pointerEvents = 'none';
    // The host pins the topmost hit path in its capture listener. Only the
    // two active lines need a visible SVG stroke, never the 8px hit region.
    const lineAt = (event: Event) => event.target instanceof Element ? this.index.get(event.target) : undefined;
    host.addEventListener('pointerover', event => {
      this.hovered = lineAt(event);
      if (this.hovered) this.highlight();
    });
    host.addEventListener('pointerout', () => {
      if (this.hovered) { this.hovered = undefined; this.highlight(); }
    });
    host.addEventListener('click', event => {
      this.pinned = lineAt(event);
      this.highlight();
    });
  }

  color(hit: Element) {
    return this.index.get(hit)?.color;
  }

  private highlight() {
    this.accents.replaceChildren();
    for (const line of new Set([this.hovered, this.pinned])) if (line) {
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', line.d);
      path.setAttribute('class', 'schematic-wire');
      path.setAttribute('stroke', line.color);
      path.style.stroke = 'rgb(from ' + line.color + ' calc(r * 1.65) calc(g * 1.65) calc(b * 1.65))';
      this.accents.append(path);
    }
  }

  resize(svg: SVGSVGElement, margin: number) {
    const view = svg.viewBox.baseVal;
    this.zoom = svg.width.baseVal.value / view.width;
    this.left = margin - view.x * this.zoom;
    this.top = margin - view.y * this.zoom;
    const w = svg.width.baseVal.value + 2 * margin, h = svg.height.baseVal.value + 2 * margin;
    if (this.canvas.width !== w) this.canvas.width = w;
    if (this.canvas.height !== h) this.canvas.height = h;
    this.surface.setAttribute('width', String(w));
    this.surface.setAttribute('height', String(h));
    this.surface.setAttribute('transform', `translate(${-this.left / this.zoom} ${-this.top / this.zoom}) scale(${1 / this.zoom})`);
    this.dirty = true;
  }

  begin(layer: DocumentFragment, window: Viewport) {
    this.window = window;
    this.lines.length = 0;
    this.compiled = false;
    this.index = new WeakMap();
    this.hovered = this.pinned = undefined;
    this.accents.replaceChildren();
    if (window.compact) layer.append(this.surface, this.accents);
  }

  add(hit: SVGPathElement, d: string, joints: Point[]) {
    const w = this.window, dots: number[] = [];
    for (const p of joints) {
      if (p.x >= w.x && p.x <= w.x + w.width && p.y >= w.y && p.y <= w.y + w.height) dots.push(p.x * 8, p.y * 8);
    }
    const line: Line = { hit, d, dots, color: '' };
    if (this.backend === 'canvas') {
      line.path = new Path2D(d);
      if (dots.length) {
        const circles = line.circles = new Path2D();
        for (let j = 0; j < dots.length; j += 2) {
          circles.moveTo(dots[j] + 2.9, dots[j + 1]);
          circles.arc(dots[j], dots[j + 1], 2.9, 0, 2 * Math.PI);
        }
      }
    }
    this.lines.push(line);
    this.index.set(hit, line);
    if (hit.classList.contains('pinned')) this.pinned = line;
    return (color: string) => { line.color = color; this.dirty = true; };
  }

  flush() {
    if (!this.dirty || !this.window?.compact) return;
    const start = performance.now();
    if (this.backend === 'canvas') this.paths();
    else this.pixels();
    this.highlight();
    this.paintMs += performance.now() - start;
    this.dirty = false;
    this.draws++;
  }

  private paths() {
    const { ctx, canvas, zoom, left, top } = this;
    ctx.resetTransform();
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(zoom, 0, 0, zoom, left, top);
    ctx.lineWidth = .27 / zoom;
    for (const line of this.lines) {
      ctx.globalAlpha = .62;
      ctx.strokeStyle = line.color;
      ctx.stroke(line.path!);
      if (line.circles) {
        ctx.globalAlpha = 1;
        ctx.fillStyle = line.color;
        ctx.fill(line.circles);
      }
    }
  }

  private pixels() {
    if (!this.kernel) {
      const bytes = Uint8Array.from(atob(__OVERVIEW_WASM__), c => c.charCodeAt(0));
      this.kernel = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports as unknown as Kernel;
    }
    const { kernel, lines, canvas: { width, height } } = this;
    if (!this.compiled) {
      const words = encode(lines);
      const offset = kernel.reserve(words.length, lines.length);
      new Float64Array(kernel.memory.buffer, offset, words.length).set(words);
      this.compiled = true;
    }
    const rgb = new Uint32Array(kernel.memory.buffer, kernel.colors(), lines.length);
    const values = new Map<string, number>();
    for (let i = 0; i < lines.length; i++) {
      const color = lines[i].color;
      let code = values.get(color);
      if (code === undefined) {
        if (!/^#[0-9a-f]{6}$/i.test(color)) throw Error('Expected RGB palette');
        const n = parseInt(color.slice(1), 16);
        code = ((n & 255) << 16) | (n & 65280) | (n >> 16);
        values.set(color, code);
      }
      rgb[i] = code;
    }
    const offset = kernel.draw(width, height, this.zoom, this.left, this.top);
    const pixels = new Uint8ClampedArray(kernel.memory.buffer, offset, 4 * width * height);
    this.ctx.putImageData(new ImageData(pixels, width, height), 0, 0);
  }
}
