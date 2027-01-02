// Benchmark only. Keep production symbols and buses. Compare Canvas,
// Wasm rasterization and indexed Canvas drawing for scalar nets.
import { webgl, webgpu, type Compositor, type Region } from './gpu';
import { commandWords, writeCommands } from './commands';
import { Tiles } from './tiles';
import type { IndexedLine, OverviewLines } from '../../src/schematic';
import type { Point } from '../../src/routing';
import type { Viewport } from '../../src/schematic-viewport';

declare const __OVERVIEW_WASM__: string;

// Keep one extra ID as the full-repaint sentinel on dense changes.
const sparseLimit = 64;

interface Kernel {
  memory: WebAssembly.Memory;
  reserve(words: number, wires: number): number;
  colors(): number;
  coverage(width: number, height: number, zoom: number, left: number, top: number): number;
  spans(): number;
  enable_hairlines(): void;
  bounds(): number;
  draw(width: number, height: number, zoom: number, left: number, top: number): number;
}

interface Line {
  hit?: SVGPathElement;
  source?: IndexedLine;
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
  private ctx: CanvasRenderingContext2D;
  gpu?: Compositor;
  coverageBytes = 0;
  coverageMs = 0;
  checks = 0;
  maxError = 0;

  private optimized = false;
  private compact = false;
  private readonly pickPaths = new Map<Line, Path2D>();
  commandBytes = 0;
  encodeMs = 0;
  get cachedPaths() { return this.pickPaths.size; }
  private readonly changed: number[] = [];
  forceFull = false;
  uploaded = 0;
  shaded = 0;
  async initialize(software: boolean, optimized: boolean, compact: boolean) {
    this.compact = compact;
    this.optimized = optimized;
    if (this.backend === 'webgl2') this.gpu = webgl(this.canvas, software, optimized);
    if (this.backend === 'webgpu') this.gpu = await webgpu(this.canvas, software, optimized);
  }
  private scratch?: CanvasRenderingContext2D;
  // Cache only a contiguous prefix. Caching arbitrary intersecting nets
  // together would change source-over order at crossings.
  private base?: CanvasRenderingContext2D;
  private baseDirty = true;
  baseCount = 0;
  reused = 0;
  private zoom = 1;
  private left = 0;
  private top = 0;
  private dirty = false;
  private kernel?: Kernel;
  private compiled = false;
  draws = 0;
  paintMs = 0;

  readonly indexed?: OverviewLines['indexed'];
  private tiles?: Tiles;
  private rebuild = true;
  private sources: IndexedLine[] = [];
  private svg?: SVGSVGElement;
  partial = 0;
  repainted = 0;
  private index = new WeakMap<Element, Line>();
  private accentsDirty = false;
  private pinned?: Line;
  private hovered?: Line;
  private live = new Map<Line, () => void>();
  private accents = document.createElementNS('http://www.w3.org/2000/svg', 'g');

  private get shader() { return this.backend === 'webgl2' || this.backend === 'webgpu'; }
  get flattenSymbols() { return this.backend === 'retained' || this.shader; }

  constructor(readonly backend: 'canvas' | 'wasm' | 'tiles' | 'retained' | 'webgl2' | 'webgpu', private host: HTMLElement) {
    // Path2D picking still needs a 2D context but may not claim the GPU surface.
    this.ctx = (this.shader ? document.createElement('canvas') : this.canvas).getContext('2d')!;
    this.surface.style.pointerEvents = 'none';
    this.surface.append(this.canvas);
    this.accents.style.pointerEvents = 'none';
    // The host pins the topmost hit path in its capture listener. Only the
    // two active lines need a visible SVG stroke, never the 8px hit region.
    const lineAt = (event: Event) => event.target instanceof Element ? this.index.get(event.target) : undefined;
    if (backend === 'tiles' || this.flattenSymbols) {
      // A foreignObject behind thousands of disjoint SVG symbols forces
      // expensive compositor work on every pan. Share the preview clip but
      // keep the bitmap and SVG as separate siblings.
      this.canvas.style.cssText = 'position:absolute;left:0;top:0;pointer-events:none';
      if (this.flattenSymbols) this.canvas.style.willChange = 'transform';
      this.indexed = {
        canvas: this.canvas,
        addLine: line => {
          this.sources.push(line);
          return this.add(undefined, line.d, line.joints, line);
        },
        pick: (x, y) => this.pick(x, y),
      };
      host.addEventListener('pointermove', event => {
        if (!this.window?.compact || event.buttons) return;
        const hit = event.target === this.svg ? this.pick(event.clientX, event.clientY) : undefined;
        const next = hit && this.index.get(hit);
        if (next === this.hovered) return;
        this.hovered = next;
        this.highlight();
      });
      host.addEventListener('contextmenu', event => {
        if (event.target !== this.svg) return;
        const hit = this.pick(event.clientX, event.clientY);
        if (hit) {
          event.preventDefault();
          hit.dispatchEvent(new MouseEvent('contextmenu', { clientX: event.clientX, clientY: event.clientY }));
        }
      });
    } else {
      host.addEventListener('pointerover', event => {
        this.hovered = lineAt(event);
        if (this.hovered) this.highlight();
      });
    }
    host.addEventListener('pointerout', () => {
      if (this.hovered) { this.hovered = undefined; this.highlight(); }
    });
    host.addEventListener('click', event => {
      const hit = event.target === this.svg && this.indexed?.pick(event.clientX, event.clientY);
      this.pinned = hit ? this.index.get(hit) : lineAt(event);
      this.highlight();
    });
  }

  // Materialize only the few paths that need a tooltip, selection or menu.
  target(line: Line) {
    if (line.hit) return line.hit;
    const hit = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    hit.setAttribute('d', line.d);
    hit.setAttribute('class', 'wire-hit net-route');
    hit.style.pointerEvents = 'none';
    hit.dataset.net = line.source!.net;
    // Retain at most the hovered and pinned lines plus the new candidate.
    // Otherwise a long pointer sweep would recreate every SVG hit region.
    for (const [prior, release] of this.live) {
      if (prior === this.pinned || prior === this.hovered) continue;
      release();
      prior.hit = undefined;
      this.live.delete(prior);
    }
    this.live.set(line, line.source!.bind(hit));
    this.index.set(hit, line);
    return line.hit = hit;
  }

  // Only Canvas needs persistent paths for painting. Shaders use the
  // command buffer. Keep a bounded working set for exact pointer hits.
  private pickPath(line: Line, exhaustive: boolean) {
    if (line.path) return line.path;
    if (exhaustive) return new Path2D(line.d);
    const prior = this.pickPaths.get(line);
    if (prior) return prior;
    if (this.pickPaths.size >= 512) this.pickPaths.clear();
    const path = new Path2D(line.d);
    this.pickPaths.set(line, path);
    return path;
  }

  pick(x: number, y: number, exhaustive = false) {
    if (!this.tiles || !this.window?.compact) return;
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const p = { x: (x - rect.left) * this.canvas.width / rect.width, y: (y - rect.top) * this.canvas.height / rect.height };
    if (p.x < 0 || p.y < 0 || p.x >= this.canvas.width || p.y >= this.canvas.height) return;
    const ids = exhaustive ? undefined : this.tiles.pick(p.x, p.y);
    const ctx = this.ctx;
    ctx.save();
    ctx.setTransform(this.zoom, 0, 0, this.zoom, this.left, this.top);
    ctx.lineWidth = 8 / this.zoom;
    try {
      for (let n = 0; n < (ids?.length ?? this.lines.length); n++) {
        const line = this.lines[ids ? ids[n] : this.lines.length - n - 1];
        if (ctx.isPointInStroke(this.pickPath(line, exhaustive), p.x, p.y)) return this.target(line);
      }
    } finally { ctx.restore(); }
  }

  color(hit: Element) {
    return this.index.get(hit)?.color;
  }

  private highlight() {
    this.accentsDirty = false;
    this.accents.replaceChildren();
    if (this.indexed) this.host.title = this.hovered?.hit?.textContent ?? '';
    for (const line of new Set([this.hovered, this.pinned])) if (line) {
      if (this.indexed) {
        const hit = this.target(line);
        hit.classList.toggle('pinned', line === this.pinned);
        this.accents.append(hit);
      }
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', line.d);
      path.setAttribute('class', 'schematic-wire');
      path.setAttribute('stroke', line.color);
      path.style.stroke = 'rgb(from ' + line.color + ' calc(r * 1.65) calc(g * 1.65) calc(b * 1.65))';
      this.accents.append(path);
    }
  }

  resize(svg: SVGSVGElement, margin: number) {
    this.svg = svg;
    this.baseDirty = true;
    this.rebuild = true;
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
    this.live.clear();
    this.pickPaths.clear();
    this.baseCount = 0;
    this.baseDirty = true;
    if (!window.compact) this.base = undefined;
    this.lines.length = this.sources.length = 0;
    if (this.indexed) this.host.removeAttribute('title');
    this.rebuild = true;
    this.compiled = false;
    this.index = new WeakMap();
    this.hovered = this.pinned = undefined;
    this.accents.replaceChildren();
    if (this.indexed) {
      this.canvas.hidden = !window.compact;
      if (window.compact) {
        // Without the network of SVG hit paths, Chromium can spend tens
        // of seconds in Layerize on 100k disjoint symbols. Give it one
        // continuous paint extent covering the retained viewport.
        const bounds = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        for (const key of ['x', 'y', 'width', 'height'] as const) bounds.setAttribute(key, String(window[key] * 8));
        bounds.setAttribute('fill', 'transparent');
        bounds.style.pointerEvents = 'none';
        layer.append(bounds, this.accents);
      }
    } else if (window.compact) layer.append(this.surface, this.accents);
  }

  add(hit: SVGPathElement | undefined, d: string, joints: Point[], source?: IndexedLine) {
    const w = this.window, dots: number[] = [];
    for (const p of joints) {
      if (p.x >= w.x && p.x <= w.x + w.width && p.y >= w.y && p.y <= w.y + w.height) dots.push(p.x * 8, p.y * 8);
    }
    const line: Line = { hit, d, dots, color: '', source };
    if (this.backend !== 'wasm' && !this.compact) {
      line.path = new Path2D(d);
      if (dots.length) {
        const circles = line.circles = new Path2D();
        for (let j = 0; j < dots.length; j += 2) {
          circles.moveTo(dots[j] + 2.9, dots[j + 1]);
          circles.arc(dots[j], dots[j + 1], 2.9, 0, 2 * Math.PI);
        }
      }
    }
    const id = this.lines.push(line) - 1;
    // High-fanout inputs often precede local connections. Bound the
    // number of nets that can invalidate this one extra bitmap.
    if (this.backend === 'retained' && id < 64 && source && source.strokes.length >= 1024) this.baseCount = id + 1;
    if (hit) this.index.set(hit, line);
    if (hit?.classList.contains('pinned') || source?.pinned) this.pinned = line;
    return (color: string) => {
      line.color = color;
      if (line === this.hovered || line === this.pinned) this.accentsDirty = true;
      if (id < this.baseCount) this.baseDirty = true;
      if (!this.rebuild) {
        if (this.optimized) {
          if (this.changed.length <= sparseLimit) this.changed.push(id);
        } else if (!this.gpu) this.tiles?.mark(id);
      }
      this.dirty = true;
    };
  }

  flush() {
    if (!this.window?.compact) return;
    if (this.flattenSymbols && this.hovered) {
      // Arrival time and radix can change independently of the wire color.
      const title = this.hovered.hit?.textContent ?? '';
      if (this.host.title !== title) this.host.title = title;
    }
    if (!this.dirty) return;
    const start = performance.now();
    if (this.backend === 'wasm') this.pixels();
    else {
      if (this.indexed && this.rebuild) {
        this.tiles ??= new Tiles();
        this.tiles.build(this.sources, this.canvas, this.zoom, this.left, this.top);
      }
      if (this.gpu) this.pixels();
      else this.paths(this.rebuild ? undefined : this.tiles?.plan(this.lines.length));
    }
    if (!this.flattenSymbols || this.rebuild || this.accentsDirty) this.highlight();
    this.rebuild = false;
    this.paintMs += performance.now() - start;
    this.dirty = false;
    this.draws++;
  }

  private paths(plan?: ReturnType<Tiles['plan']>, reference = false) {
    const { canvas } = this;
    // Clipping an antialiased path can change edge coverage. Draw the
    // selected paths without clipping, then copy whole device pixels.
    if (this.indexed && !this.scratch) {
      this.scratch = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
    }
    const ctx = this.scratch ?? this.ctx;
    if (ctx.canvas.width !== canvas.width) ctx.canvas.width = canvas.width;
    if (ctx.canvas.height !== canvas.height) ctx.canvas.height = canvas.height;
    if (plan) this.partial++;
    const prefix = reference ? 0 : this.baseCount;
    if (prefix && this.baseDirty) {
      this.base ??= document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
      if (this.base.canvas.width !== canvas.width) this.base.canvas.width = canvas.width;
      if (this.base.canvas.height !== canvas.height) this.base.canvas.height = canvas.height;
      this.base.clearRect(0, 0, canvas.width, canvas.height);
      this.strokeLines(this.base, 0, prefix);
      this.baseDirty = false;
    } else if (prefix) this.reused++;
    // Only pixels inside these spans will be published. Clear and seed
    // those spans, but keep the strokes themselves unclipped for Skia.
    if (prefix) this.copyPixels(ctx, this.base!.canvas, plan?.clips);
    else ctx.clearRect(0, 0, canvas.width, canvas.height);
    this.strokeLines(ctx, prefix, plan?.wires.length ?? this.lines.length, plan?.wires);
    if (this.scratch) this.copyPixels(this.ctx, ctx.canvas, plan?.clips);
  }

  private strokeLines(ctx: CanvasRenderingContext2D, first: number, end: number, ids?: Uint32Array) {
    ctx.save();
    ctx.setTransform(this.zoom, 0, 0, this.zoom, this.left, this.top);
    ctx.lineWidth = .27 / this.zoom;
    let i = ids ? 0 : first;
    while (ids && i < end && ids[i] < first) i++;
    this.repainted += end - i;
    for (; i < end; i++) {
      const line = this.lines[ids ? ids[i] : i];
      ctx.globalAlpha = .62;
      ctx.strokeStyle = line.color;
      ctx.stroke(line.path!);
      if (line.circles) {
        ctx.globalAlpha = 1;
        ctx.fillStyle = line.color;
        ctx.fill(line.circles);
      }
    }
    ctx.restore();
  }

  private copyPixels(dest: CanvasRenderingContext2D, source: HTMLCanvasElement, clips?: Uint32Array) {
    const copy = (x: number, y: number, w: number, h: number) => {
      w = Math.min(w, source.width - x);
      h = Math.min(h, source.height - y);
      dest.clearRect(x, y, w, h);
      dest.drawImage(source, x, y, w, h, x, y, w, h);
    };
    if (!clips) copy(0, 0, source.width, source.height);
    else for (let i = 0; i < clips.length; i += 4) {
      copy(clips[i], clips[i + 1], clips[i + 2], clips[i + 3]);
    }
  }

  // Untimed correctness check against a clean full repaint.
  compareFull() {
    const { ctx, canvas: { width, height } } = this;
    // On accelerated canvases getImageData can switch backing stores
    // between calls, changing unpremultiplication by one level. Use one
    // software readback path without changing the live canvas.
    const probe = document.createElement('canvas');
    probe.width = width;
    probe.height = height;
    const reader = probe.getContext('2d', { willReadFrequently: true })!;
    const sample = () => {
      reader.clearRect(0, 0, width, height);
      reader.drawImage(ctx.canvas, 0, 0);
      return reader.getImageData(0, 0, width, height).data;
    };
    const before = sample();
    this.paths(undefined, true);
    const after = sample();
    let max = 0, count = 0;
    for (let i = 0; i < before.length; i++) if (before[i] !== after[i]) {
      max = Math.max(max, Math.abs(before[i] - after[i]));
      count++;
    }
    if (count) throw Error('Incremental pixels differ from full redraw: ' + count + ' channels, max ' + max);
  }

  // Read back only in the untimed audit. The Rust reference rasterizes
  // the original path commands, bypassing the cached per-pixel index.
  async verifyShader() {
    const { width, height } = this.canvas;
    const pixels = await this.gpu!.read();
    const k = this.kernel!;
    // Repack every color independently of the submitted dirty range.
    this.pack(k, 0, this.lines.length);
    const at = k.draw(width, height, this.zoom, this.left, this.top);
    const expected = new Uint8Array(k.memory.buffer, at, pixels.length);
    let max = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const a = expected[i + 3];
      max = Math.max(max, Math.abs(a - pixels[i + 3]));
      for (let c = i; c < i + 3; c++)
        max = Math.max(max, Math.abs((this.optimized ? expected[c] : Math.round(expected[c] * a / 255)) - pixels[c]));
    }
    if (max) throw Error('Shader differs from Rust, max premultiplied RGBA error ' + max);
    this.maxError = Math.max(max, this.maxError);
    this.checks++;
  }

  private pack(kernel: Kernel, start: number, end: number) {
    const lines = this.lines;
    const rgb = new Uint32Array(kernel.memory.buffer, kernel.colors(), lines.length);
    const values = new Map<string, number>();
    for (let i = start; i < end; i++) {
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
    return rgb.subarray(start, end);
  }

  private pixels() {
    if (!this.kernel) {
      const bytes = Uint8Array.from(atob(__OVERVIEW_WASM__), c => c.charCodeAt(0));
      this.kernel = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports as unknown as Kernel;
      if (this.optimized) this.kernel.enable_hairlines();
    }
    const { kernel, lines, canvas: { width, height } } = this;
    if (!this.compiled) {
      const before = performance.now();
      const words = this.compact ? undefined : encode(lines);
      const length = words?.length ?? commandWords(lines);
      const offset = kernel.reserve(length, lines.length);
      const target = new Float64Array(kernel.memory.buffer, offset, length);
      if (words) target.set(words);
      else writeCommands(lines, target);
      this.commandBytes = target.byteLength;
      this.encodeMs = performance.now() - before;
      this.compiled = true;
    }
    if (this.gpu && this.rebuild) {
      const start = performance.now();
      const count = kernel.coverage(width, height, this.zoom, this.left, this.top);
      this.gpu.build(new Uint32Array(kernel.memory.buffer, kernel.spans(), count), lines.length);
      this.coverageBytes = count * 4;
      this.coverageMs += performance.now() - start;
    }
    let start = 0, end = lines.length, region: Region | undefined;
    // Only scan a bounded list for sparse changes. Rebuilds always seed
    // every pixel and every palette entry, including after detail mode.
    if (this.optimized && !this.forceFull && !this.rebuild && this.changed.length && this.changed.length <= sparseLimit) {
      const bounds = new Uint32Array(kernel.memory.buffer, kernel.bounds(), lines.length * 4);
      let x = width, y = height, right = 0, bottom = 0;
      start = lines.length;
      end = 0;
      for (const id of this.changed) {
        start = Math.min(start, id);
        end = Math.max(end, id + 1);
        x = Math.min(x, bounds[id * 4]);
        y = Math.min(y, bounds[id * 4 + 1]);
        right = Math.max(right, bounds[id * 4 + 2]);
        bottom = Math.max(bottom, bounds[id * 4 + 3]);
      }
      if (right <= x || bottom <= y) {
        // No covered pixels. A future resize rebuilds the whole palette.
        this.changed.length = 0;
        return;
      }
      if ((right - x) * (bottom - y) < width * height) {
        region = { x, y, width: right - x, height: bottom - y };
        this.partial++;
      }
    }
    this.changed.length = 0;
    const rgb = this.pack(kernel, start, end);
    if (this.gpu) {
      this.uploaded += rgb.byteLength;
      this.shaded += region ? region.width * region.height : width * height;
      return this.gpu.draw(rgb, start, region);
    }
    const offset = kernel.draw(width, height, this.zoom, this.left, this.top);
    const pixels = new Uint8ClampedArray(kernel.memory.buffer, offset, 4 * width * height);
    this.ctx.putImageData(new ImageData(pixels, width, height), 0, 0);
  }
}
