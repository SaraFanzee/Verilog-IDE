import '../../src/style.css';
import { waveform } from './wave';
import { Overview } from './overview';
import { compile, type Design, type Logic, type Radix, type Signal } from '../../src/design';
import type { LayoutResult } from '../../src/layout-worker';
import { bindPaletteEditor } from '../../src/palette-editor';
import type { Module } from '../../src/protocol';
import { Schematic } from '../../src/schematic';

// Same topology as the layout bank, with real symbol pins and editable ports.
function bank(size: number) {
  const top: Module = { cells: {}, ports: {}, netnames: {} };
  let bit = 2;
  function input(name: string) {
    top.ports[name] = { direction: 'input', bits: [bit] };
    return bit++;
  }
  const clk = input('clk'), d = input('d');
  function register(data: number) {
    top.cells['ff' + bit] = { type: '$dff', parameters: { CLK_POLARITY: '1', WIDTH: '1' },
      port_directions: { D: 'input', CLK: 'input', Q: 'output' }, connections: { D: [data], CLK: [clk], Q: [bit] } };
    return bit++;
  }
  let level = Array.from({ length: size / 2 }, () => register(d));
  while (level.length > 1) {
    const select = input('s' + level.length);
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      if (i + 1 === level.length) { next.push(level[i]); break; }
      top.cells['mux' + bit] = { type: '$mux', parameters: { WIDTH: '1' },
        port_directions: { A: 'input', B: 'input', S: 'input', Y: 'output' },
        connections: { A: [level[i]], B: [level[i + 1]], S: [select], Y: [bit] } };
      next.push(bit++);
    }
    level = next;
  }
  top.ports.q = { direction: 'output', bits: [register(level[0])] };
  return { modules: { top } };
}

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message);
}
const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
async function settle() { await frame(); await frame(); }
const host = document.getElementById('schematic')!;
const palette = bindPaletteEditor(() => {});
let ratio = 1;
let menu: string | undefined;
const params = new URLSearchParams(location.search);
const backend = params.get('backend');
const comparison = params.has('comparison');
const overview = backend === 'webgl2' || backend === 'webgpu' || backend === 'retained' || backend === 'tiles' || backend === 'canvas' || backend === 'wasm' ? new Overview(backend, host) : undefined;
// The fixed fixtures use ASCII labels. Match the Liberation Mono advance in
// viewport.json exactly, including fractions that cross an 8px grid boundary.
// Installed fonts still render the labels, but cannot move pins or routes.
const layoutMeasure = {
  font: '',
  measureText(text: string) {
    return { width: text.length * parseFloat(this.font) * (1229 / 2048) };
  },
};
const diagram = new Schematic(host, () => {}, signal => { menu = signal.id; }, value => { ratio = value ?? 1; }, overview, layoutMeasure);
const radix = (signal: Signal): Radix => signal.width === 1 ? 'bin' : 'hex';
const update = (values: Logic[]) => diagram.update(values, palette, radix, '');
let design: Design, low: Logic[], high: Logic[], sparse: Logic[], svg: SVGSVGElement;
let layout: Exclude<LayoutResult, { error: unknown }>;
let received: number;

// Observe delivery before Schematic's own handler without patching production code.
const ready = new Promise<void>((resolve, reject) => {
  window.addEventListener('error', event => reject(Error(event.message)));
  window.Worker = class extends Worker {
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options);
      this.addEventListener('error', event => reject(Error(event.message)));
      this.addEventListener('message', (event: MessageEvent<LayoutResult>) => {
        const data = event.data;
        if ('error' in data) { reject(Error(JSON.stringify(data.error))); return; }
        layout = data;
        received = performance.now();
      });
    }
  };
  const observer = new MutationObserver(() => {
    const drawing = host.querySelector('svg');
    if (drawing) { observer.disconnect(); svg = drawing; resolve(); }
  });
  observer.observe(host, { childList: true });
});

async function prepare(input: string) {
  design = compile(input === 'ram' ? await (await fetch('ram.json')).json() : bank(Number(input)), 'top');
  check(input === 'ram' || design.cells.length === Number(input), 'Wrong bank size');
  const bit = design.signals.find(s => s.name === 'q')?.bits?.[0];
  check(typeof bit === 'number', 'No output');
  low = Array(design.bitCount).fill('0');
  high = Array(design.bitCount).fill('1');
  sparse = low.slice();
  sparse[bit] = '1';
  update(low);
  await document.fonts.ready;
  await settle();
}

async function show() {
  const init = performance.now();
  if (backend === 'webgl2' || backend === 'webgpu')
    await overview!.initialize(params.has('software'), params.has('optimized'), params.has('compact'));
  const start = performance.now();
  diagram.show(design.scopes[0], design.signals, design.scopes);
  const sent = performance.now();
  await ready;
  const built = performance.now();
  await settle();
  const end = performance.now();
  check(received >= sent && received <= built, 'Missing layout timing');
  return { ...(overview?.gpu && { initMs: start - init, commandBytes: overview.commandBytes, encodeMs: overview.encodeMs, adapter: overview.gpu.adapter, software: overview.gpu.software }),
    cells: design.cells.length, prepareMs: sent - start, workerMs: received - sent,
    svgMs: built - received, framesMs: end - built };
}

let route: Element, pointer: PointerEvent | undefined;
host.addEventListener('pointerdown', event => { pointer = event; });
host.addEventListener('pointerup', () => { pointer = undefined; });
const click = new Promise<void>(resolve => host.addEventListener('click', () => resolve(), { once: true }));
async function clicked() {
  await click;
  check(route.classList.contains('pinned'), 'Wrong wire selected');
  await settle();
}
async function pressed() { while (!pointer) await frame(); }
async function released() {
  while (pointer) await frame();
  check(!host.classList.contains('panning'), 'Drag did not end');
  await settle();
}
function target() {
  if (overview?.indexed) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    for (const line of overview.lines) {
      path.setAttribute('d', line.d);
      const p = path.getPointAtLength(path.getTotalLength() / 2).matrixTransform(svg.getScreenCTM()!);
      const x = Math.round(p.x), y = Math.round(p.y);
      if (document.elementFromPoint(x, y) !== svg) continue;
      const hit = overview.pick(x, y);
      check(hit && hit === overview.pick(x, y, true), 'Indexed pointer target differs from full scan');
      svg.dispatchEvent(new MouseEvent('contextmenu', { clientX: x, clientY: y, bubbles: true }));
      check(menu === hit.dataset.net, 'Wrong indexed signal menu');
      menu = undefined;
      route = hit;
      return { x, y };
    }
    throw Error('No indexed wire to select');
  }
  // Overlapping hit regions in the overview can select a different wire.
  // Pick the actual topmost wire at the integer mouse position.
  for (const path of svg.querySelectorAll<SVGPathElement>('.wire-hit')) {
    const p = path.getPointAtLength(path.getTotalLength() / 2).matrixTransform(path.getScreenCTM()!);
    const x = Math.round(p.x), y = Math.round(p.y);
    const hit = document.elementFromPoint(x, y)?.closest('.net-route');
    if (hit) { route = hit; return { x, y }; }
  }
  throw Error('No clickable wire');
}

async function motion(step: (i: number) => void) {
  const times: number[] = [];
  await frame();
  for (let i = 0; i < 6; i++) {
    const start = performance.now();
    step(i);
    await frame();
    times.push(performance.now() - start);
  }
  return { fps: 1000 * times.length / times.reduce((a, b) => a + b), times };
}

async function pan() {
  const before = svg.getScreenCTM()!.e;
  const offset = parseFloat(svg.style.left);
  const { pointerId, clientX, clientY } = pointer!;
  // Return to the starting position without forcing an extra full fit.
  const result = await motion(i => {
    const dx = 6 * (i < 3 ? i + 1 : 5 - i);
    host.dispatchEvent(new PointerEvent('pointermove', {
      pointerId, buttons: 1, clientX: clientX + dx, clientY, bubbles: true,
    }));
    const transform = svg.parentElement!.style.transform;
    const shift = new DOMMatrix(transform || undefined).m41 + parseFloat(svg.style.left);
    check(host.classList.contains('panning') && Math.abs(shift - offset - dx) < .01, 'Pan failed');
  });
  check(Math.abs(svg.getScreenCTM()!.e - before) < .01, 'Pan did not return');
  return { panFps: result.fps, panIntervals: result.times };
}

async function zoom() {
  const before = svg.getAttribute('viewBox');
  const result = await motion(i => host.dispatchEvent(new WheelEvent('wheel', {
    clientX: host.clientWidth / 2, clientY: host.clientHeight / 2, deltaY: i < 4 ? -100 : 100, bubbles: true,
  })));
  const start = performance.now();
  await frame();
  while (svg.parentElement!.classList.contains('zooming')) await frame();
  await settle();
  const zoomSettleMs = performance.now() - start;
  check(ratio > 1 && svg.getAttribute('viewBox') !== before, 'Zoom failed');
  diagram.fit();
  await settle();
  check(svg.getAttribute('viewBox') === before, 'Fit failed');
  return { zoomFps: result.fps, zoomIntervals: result.times, zoomSettleMs };
}

async function refresh(values: Logic[]) {
  await frame();
  const start = performance.now();
  update(values);
  const updated = performance.now();
  await frame();
  return { js: updated - start, frame: performance.now() - start };
}

function stroke(wire: Element) {
  return overview?.color(wire) ?? wire.getAttribute('stroke');
}

function outputRoute(id: string) {
  const line = overview?.indexed && overview.lines.find(l => l.source?.net === id);
  return line ? overview!.target(line) : svg.querySelector('.net-route[data-net="' + CSS.escape(id) + '"]')!;
}

async function signals() {
  const output = svg.querySelector('.part[data-name="q"] .schematic-text:last-child')!;
  const q = design.signals.find(s => s.name === 'q')!;
  const target = outputRoute(q.id);
  const wire = target?.matches('.wire-hit') ? target : target?.querySelector('.schematic-wire');
  check(wire && stroke(wire) === palette[0], 'Expected a low output wire');
  const stable = await refresh(low.slice());
  const prior = overview?.repainted ?? 0;
  const uploaded = overview?.uploaded ?? 0, shaded = overview?.shaded ?? 0;
  const change = await refresh(sparse);
  const transfer = overview?.gpu && { sparseBytes: overview.uploaded - uploaded, sparsePixels: overview.shaded - shaded };
  const sparseWires = (overview?.repainted ?? 0) - prior;
  check(output.textContent?.endsWith('1') && stroke(wire) === palette[1],
    'Output label or wire did not change');
  update(low);
  await settle();
  return { ...transfer, ...(overview?.indexed && !overview.gpu && { sparseWires }), stableMs: stable.js, stableFrameMs: stable.frame, sparseMs: change.js, sparseFrameMs: change.frame };
}

async function dense() {
  const all = await refresh(high);
  return { denseMs: all.js, denseFrameMs: all.frame };
}

// Run the full DOM walk and geometry checks after timing and memory sampling.
async function verify() {
  const parts = svg.querySelectorAll('.part');
  const hits = svg.querySelectorAll('.wire-hit');
  const wires: (Element | Entry)[] = [];
  type Entry = (typeof Overview.prototype.lines)[number];
  function order(item: Element | Entry) {
    return item instanceof Element ? Number(item.parentElement!.dataset.order) : item.source!.order;
  }
  if (overview?.indexed) {
    for (const hit of hits) if (!hit.classList.contains('net-route')) wires.push(hit);
    for (const line of overview.lines) wires.push(line);
    wires.sort((a, b) => order(a) - order(b));
  } else for (const hit of hits) wires.push(hit);
  let batchIndex = 0;
  const coordinates: string[] = [];
  check(parts.length === layout.boxes.length, 'Missing part');
  check(wires.length === layout.routes.filter(r => r.segments.length).length, 'Missing wire');
  let joints = 0;
  const geometry: string[] = [];
  let flattened = 0;
  parts.forEach((part, i) => {
    // Compact bodies carry their local artwork transform after placement.
    let transform = part.getAttribute('transform')?.match(/^translate\([^)]+\)/)?.[0];
    const box = layout.boxes[i];
    if (!transform && overview?.flattenSymbols) {
      // Derive placement from the actual outline, independent of the layout hash.
      const rect = part instanceof SVGRectElement;
      const demux = part.classList.contains('demux');
      const and = part.classList.contains('and');
      check(rect || and || demux || part.classList.contains('mux'), 'Missing artwork transform');
      const bounds = (part as SVGGraphicsElement).getBBox();
      const x = bounds.x - (rect ? 8 : and ? 15 : 1 + (demux ? 8 : 9) * .75);
      const y = bounds.y - (rect ? 0 : and ? 4 : 3);
      check(bounds.width === box.width * 8 - (rect ? 16 : and ? 27 : 14.75) &&
        bounds.height === box.height * 8 - (rect ? 0 : and ? 8 : 6), 'Wrong symbol size');
      transform = 'translate(' + x + ',' + y + ')';
      flattened++;
    }
    check(transform === 'translate(' + box.x * 8 + ',' + box.y * 8 + ')', 'Misplaced part');
    geometry.push(part.getAttribute('data-name')!, transform);
  });
  for (const wire of wires) {
    if (!(wire instanceof Element)) {
      const id = wire.source!.net;
      check(wire.color === palette[1] && (params.has('compact') && overview?.gpu ? !wire.path && !wire.circles : wire.path) && wire.d && !/NaN|Infinity/.test(wire.d), 'Stale indexed path');
      reference.push([id, wire.d]);
      geometry.push(id, wire.d);
      for (const n of wire.dots) coordinates.push(String(n));
      joints += wire.dots.length / 2;
      batchIndex++;
      continue;
    }
    const batch = wire.classList.contains('net-route');
    const line = batch ? overview!.lines[batchIndex++] : undefined;
    const painted = batch ? wire : wire.previousElementSibling!;
    const d = line ? line.d : painted.getAttribute('d');
    const net = wire.closest<SVGGElement>('.net-route')!.dataset.net!;
    check(d && d === wire.getAttribute('d') && !/NaN|Infinity/.test(d), 'Invalid wire or hit path');
    check(stroke(painted) === palette[1], 'Stale wire color');
    reference.push([net, d]);
    geometry.push(net, d);
    if (line) {
      check(line.hit === wire && line.color === palette[1], 'Incorrect batch entry');
      for (const n of line.dots) coordinates.push(String(n));
      joints += line.dots.length / 2;
      continue;
    }
    for (let dot = wire.nextElementSibling; dot; dot = dot.nextElementSibling) {
      if (dot instanceof SVGPathElement) {
        check(dot.getAttribute('stroke') === palette[1] && dot.getAttribute('stroke-linecap') === 'round'
          && dot.getAttribute('stroke-width') === '5.8', 'Incorrect packed junctions');
        for (const [, x, y] of dot.getAttribute('d')!.matchAll(/M(\d+) (\d+)h0/g)) {
          coordinates.push(x, y);
          joints++;
        }
      } else {
        check(dot.getAttribute('fill') === palette[1], 'Stale junction color');
        coordinates.push(dot.getAttribute('cx')!, dot.getAttribute('cy')!);
        joints++;
      }
    }
  }
  if (overview) check(batchIndex > 0 && batchIndex === overview.lines.length, 'Missing overview lines');
  for (const coordinate of coordinates) geometry.push(coordinate);
  check(joints === layout.routes.reduce((n, r) => n + r.joints.length, 0), 'Missing junction');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(geometry.join('\n')));
  const walker = document.createTreeWalker(svg);
  let nodes = 1;
  while (walker.nextNode()) nodes++;
  return { ...(overview?.flattenSymbols && { flattened }), nodes, parts: parts.length, wires: wires.length, dots: joints,
    ...(overview?.gpu && { cachedPaths: overview.cachedPaths }),
    ...(overview && { batched: batchIndex, draws: overview.draws, paintMs: overview.paintMs }),
    geometry: Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('') };
}

// Check the full-resolution viewport after the overview measurements.
// Compare against the actual paths in the fitted SVG independently of the
// renderer's bounds. This also catches through-wires with both ends outside.
let reference: [string, string][] = [];
let qPosition: DOMPoint;
function checkDetail() {
  const { x, y, width, height } = svg.viewBox.baseVal;
  const right = x + width, bottom = y + height;
  const parts = svg.querySelectorAll('.part');
  const positions = new Set(Array.from(parts, p => p.getAttribute('transform')));
  for (const b of layout.boxes) {
    if (8 * b.x > right || 8 * b.y > bottom || 8 * (b.x + b.width) < x || 8 * (b.y + b.height) < y) continue;
    check(positions.has(`translate(${b.x * 8},${b.y * 8})`), 'Visible part missing after clipping');
  }
  const paths = new Set<string>();
  for (const wire of svg.querySelectorAll('.schematic-wire')) {
    const d = wire.getAttribute('d')!;
    check(d === wire.nextElementSibling?.getAttribute('d'), 'Detail hit geometry changed');
    for (const path of d.split('M ').slice(1)) paths.add(wire.parentElement!.dataset.net + path.trim());
  }
  let visible = 0;
  for (const [id, d] of reference) for (const path of d.split('M ').slice(1)) {
    let lastX = NaN, lastY = NaN;
    for (const point of path.trim().split(' L ')) {
      const [a, b] = point.split(' ').map(Number);
      if (Math.min(a, lastX) <= right && Math.max(a, lastX) >= x && Math.min(b, lastY) <= bottom && Math.max(b, lastY) >= y) {
        check(paths.has(id + path.trim()), 'Visible stroke clipped from ' + id);
        visible++;
        break;
      }
      lastX = a; lastY = b;
    }
  }
  check(visible && parts.length && parts.length < layout.boxes.length / 2, 'Ineffective viewport clipping');
  return { parts: parts.length, visible };
}

async function detail() {
  const output = svg.querySelector<SVGGElement>('.part[data-name="q"]')!;
  const box = output.getBBox(), pos = output.transform.baseVal.getItem(0).matrix;
  qPosition = new DOMPoint(pos.e + box.x + box.width / 2, pos.f + box.y + box.height / 2);
  const q = design.signals.find(s => s.name === 'q')!;
  const target = outputRoute(q.id);
  const hit = target.matches('.wire-hit') ? target : target.querySelector('.wire-hit')!;
  const painted = target === hit ? target : hit.previousElementSibling!;
  const bit = q.bits![0];
  check(typeof bit === 'number', 'No output bit');
  diagram.setArrivals(Array(design.bitCount).fill(7), ticks => ticks + ' ticks');
  hit.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
  check(hit.querySelector('title')?.textContent?.includes('7 ticks'), 'Missing overview delay');
  for (const state of ['x', 'z'] as const) {
    const values = high.slice();
    for (const lane of q.bits!) if (typeof lane === 'number') values[lane] = state;
    update(values);
    check(stroke(painted) === palette[state], 'Wrong four-state color');
    check(hit.querySelector('title')?.textContent?.includes('· ' + state.toUpperCase().repeat(Math.ceil(q.width / 4)) + ' ('), 'Stale wire tooltip');
  }
  update(high);
  hit.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
  check(menu === q.id, 'Wrong overview signal menu');

  const start = performance.now();
  diagram.scale(svg.viewBox.baseVal.width / host.clientWidth);
  await settle();
  const detailMs = performance.now() - start;
  check(!svg.querySelector('foreignObject'), 'Stale overview surface');
  check(!svg.classList.contains('overview') && svg.querySelector('.part .schematic-label'), 'Missing detailed pin labels');
  const { parts: detailParts, visible: detailStrokes } = checkDetail();
  check(!svg.querySelector('.part[data-name="q"]'), 'Output was expected offscreen');
  return { detailMs, detailParts, detailStrokes };
}

async function changeOffscreen() {
  const q = design.signals.find(s => s.name === 'q')!;
  const bit = q.bits![0];
  check(typeof bit === 'number', 'No output bit');
  diagram.update(low, { ...palette, 0: '#87adcc' }, radix, '$mux');
  const to = design.scopes[0].parts.find(p => p.signal === q.id)!;
  const from = design.cells.find(p => p.pins.some(pin => pin.direction === 'output' && pin.bits.includes(bit)))!;
  check(from, 'Missing output driver');
  diagram.setCriticalPath({ parts: new Set([from.id, to.id]), ticks: 1, steps: [],
    links: [{ bit, from: { part: from, pin: '' }, to: { part: to, pin: '' } }] });
  await settle();
}

async function revealOutput() {
  await pressed();
  const { pointerId, clientX, clientY } = pointer!;
  const at = qPosition.matrixTransform(svg.getScreenCTM()!);
  const start = performance.now();
  host.dispatchEvent(new PointerEvent('pointermove', { pointerId, buttons: 1, bubbles: true,
    clientX: clientX + host.clientWidth / 2 - at.x, clientY: clientY + host.clientHeight / 2 - at.y }));
  await settle();
  const jumpMs = performance.now() - start;
  checkDetail();
  const output = svg.querySelector('.part[data-name="q"].critical-part');
  check(output?.querySelector('.schematic-text:last-child')?.textContent?.endsWith('0'), 'Stale offscreen output');
  check(svg.querySelector('.critical-wires path'), 'Missing critical path after pan');
  check([...svg.querySelectorAll('.schematic-wire')].every(w => w.getAttribute('stroke') === '#87adcc'),
    'Revealed wire has stale palette or value');
  reference = [];
  return { jumpMs };
}

async function restore() {
  await released();
  diagram.setCriticalPath();
  diagram.fit();
  await settle();
  check(svg.querySelectorAll('.part').length === layout.boxes.length, 'Fit did not restore all parts');
  check(svg.querySelector('.net-route.pinned')?.getAttribute('data-net') === route.getAttribute('data-net'), 'Pin lost');
  check(svg.querySelector('.part.highlight'), 'Part highlight lost');
  check(!svg.querySelector('.critical-part,.critical-wires path'), 'Stale critical path');
}

// Run the extra image readbacks after all measurements. On 100k cells,
// allocating the RGBA snapshots can distort the subsequent 1:1 timing.
let auditFrames: Logic[][] | undefined;
async function audit() {
  if (!auditFrames || !overview?.flattenSymbols) throw Error('Missing retained replay');
  for (const values of auditFrames) {
    update(values);
    if (overview.gpu) await overview.verifyShader();
    else overview.compareFull();
  }
  diagram.update(low, { ...palette, 0: '#87adcc' }, radix, '');
  if (overview.gpu) await overview.verifyShader();
  else overview.compareFull();
  const auditChecks = auditFrames.length + 1;
  auditFrames = undefined;
  const probe = overview.gpu && params.has('optimized') ? await singleBit(overview) : {};
  if (comparison) return { auditChecks, ...probe, ...(overview.gpu && { shaderChecks: overview.checks, maxError: overview.maxError }) };
}

// Isolate clipping from differences in the rasterizer or driver. Alternate
// full/partial/partial/full on one visible register output, using the same
// shaders and retained surface, and wait for the queue after every change.
async function singleBit(view: Overview) {
  const gpu = view.gpu!;
  update(low);
  const on = low.slice();
  let bit: number | undefined;
  for (const cell of design.cells) {
    if (!/dff/i.test(cell.type)) continue;
    const lane = cell.pins.find(p => p.direction === 'output')?.bits[0];
    if (typeof lane !== 'number') continue;
    const pixels = view.shaded, before = view.partial;
    on[lane] = '1';
    update(on);
    update(low);
    if (view.partial > before && view.shaded - pixels <= 8192) { bit = lane; break; }
    on[lane] = '0';
  }
  check(bit !== undefined, 'Missing visible register probe');
  await gpu.drain();
  const blocks: { full: boolean; times: number[]; pixels: number; bytes: number }[] = [];
  let high = false;
  for (const full of [true, false, false, true]) {
    view.forceFull = full;
    const pixels = view.shaded, bytes = view.uploaded, partial = view.partial;
    const times = [];
    for (let j = 0; j < 3; j++) {
      high = !high;
      const start = performance.now();
      update(high ? on : low);
      await gpu.drain();
      times.push(performance.now() - start);
    }
    check(view.partial - partial === (full ? 0 : 3), 'Wrong single-bit redraw mode');
    blocks.push({ full, times, pixels: view.shaded - pixels, bytes: view.uploaded - bytes });
    await view.verifyShader();
  }
  view.forceFull = false;
  const mean = (full: boolean) => blocks.filter(b => b.full === full)
    .flatMap(b => b.times).reduce((a, b) => a + b) / 6;
  return { probeBit: bit, blocks, fullBitMs: mean(true), partialBitMs: mean(false) };
}

function signalProbes() {
  // RAM q is a bus. Also exercise a single internal flip-flop.
  const ff = design.cells.find(c => /dff/i.test(c.type));
  const lane = ff?.pins.find(p => p.direction === 'output')?.bits[0];
  check(typeof lane === 'number', 'Missing test flip-flop');
  const one = sparse.slice();
  one[lane] = '1';
  const probes = [sparse, one];
  for (const level of ['x', 'z'] as const) {
    const values = low.slice();
    for (let i = 13; i < values.length; i += 997) values[i] = level;
    probes.push(values);
  }
  return probes;
}

let replayStart: number;
async function finishReplay() {
  const elapsed = performance.now() - replayStart;
  update(high);
  await settle();
  return elapsed;
}

async function replay() {
  const { frames, changes, output, waveHash } = await waveform(design);
  update(frames[0]);
  await settle();
  const uploaded = overview?.uploaded ?? 0, shaded = overview?.shaded ?? 0;
  const partial = overview?.partial ?? 0;
  const reused = overview?.reused ?? 0;
  const work: number[] = [], intervals: number[] = [];
  const start = performance.now();
  replayStart = start;
  for (const values of frames.slice(1)) {
    const t = performance.now();
    update(values);
    work.push(performance.now() - t);
    await frame();
    intervals.push(performance.now() - t);
  }
  const replayMs = performance.now() - start;
  if (overview?.gpu) await overview.gpu.drain();
  const drainedMs = performance.now() - start;
  const reusedFrames = (overview?.reused ?? 0) - reused;
  const partialFrames = (overview?.partial ?? 0) - partial;
  const transfer = overview?.gpu && { replayBytes: overview.uploaded - uploaded, replayPixels: overview.shaded - shaded, partialFrames };
  await settle();
  if (comparison) {
    // Keep the final frame visible for capture. All backends run the same
    // readback probes after timing the detail view and offscreen updates.
    auditFrames = [...frames, low, ...signalProbes()];
  } else {
    if (overview?.indexed) {
      overview.compareFull();
      if (overview.flattenSymbols) {
        auditFrames = frames;
        if (overview.baseCount && design.signals.find(s => s.name === 'q')?.width === 1)
          check(reusedFrames > 0 && reusedFrames < frames.length - 1, 'Missing cache reuse or invalidation');
      }
      update(low);
      for (const values of signalProbes()) {
        update(values);
        overview.compareFull();
      }
      check(overview.partial > 0, 'Expected a partial update');
    }
    await finishReplay();
  }
  return { ...transfer, ...(overview?.gpu && { drainedMs, coverageBytes: overview.coverageBytes, coverageMs: overview.coverageMs }),
    ...(overview?.flattenSymbols && !overview.gpu && { reusedFrames, baseCount: overview.baseCount }),
    ...(!overview?.gpu && { partialFrames }), waveHash, changes, output, work, intervals, replayMs,
    replaySyncMs: work.reduce((a, b) => a + b), worstFrameMs: Math.max(...intervals) };
}

Object.assign(window, { bench: { audit, replay, finishReplay, detail, changeOffscreen, revealOutput, restore, prepare, show, target, clicked, pressed, pan, released, zoom, signals, dense, verify, settle } });
