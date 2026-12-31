import '../../src/style.css';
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
const diagram = new Schematic(host, () => {}, () => {}, value => { ratio = value ?? 1; });
const radix = (signal: Signal): Radix => signal.width === 1 ? 'bin' : 'hex';
const update = (values: Logic[]) => diagram.update(values, palette, radix, '');
let design: Design, low: Logic[], high: Logic[], sparse: Logic[], svg: SVGSVGElement;
let layout: Exclude<LayoutResult, { error: unknown }>;
let received: number;

// Observe delivery before Schematic's own handler without patching production code.
const ready = new Promise<void>((resolve, reject) => {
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
  const start = performance.now();
  diagram.show(design.scopes[0], design.signals, design.scopes);
  const sent = performance.now();
  await ready;
  const built = performance.now();
  await settle();
  const end = performance.now();
  check(received >= sent && received <= built, 'Missing layout timing');
  return { cells: design.cells.length, prepareMs: sent - start, workerMs: received - sent,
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
  const before = svg.style.left;
  const { pointerId, clientX, clientY } = pointer!;
  // Return to the starting position without forcing an extra full fit.
  const result = await motion(i => {
    const dx = 6 * (i < 3 ? i + 1 : 5 - i);
    host.dispatchEvent(new PointerEvent('pointermove', {
      pointerId, buttons: 1, clientX: clientX + dx, clientY, bubbles: true,
    }));
    check(host.classList.contains('panning') && parseFloat(svg.style.left) - parseFloat(before) === dx, 'Pan failed');
  });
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

async function signals() {
  const output = svg.querySelector('.part[data-name="q"] .schematic-text:last-child')!;
  const q = design.signals.find(s => s.name === 'q')!;
  const wire = svg.querySelector('.net-route[data-net="' + CSS.escape(q.id) + '"] .schematic-wire');
  check(wire && wire.getAttribute('stroke') === palette[0], 'Expected a low output wire');
  const stable = await refresh(low.slice());
  const change = await refresh(sparse);
  check(output.textContent?.endsWith('1') && wire.getAttribute('stroke') === palette[1],
    'Output label or wire did not change');
  update(low);
  await settle();
  return { stableMs: stable.js, stableFrameMs: stable.frame, sparseMs: change.js, sparseFrameMs: change.frame };
}

async function dense() {
  const all = await refresh(high);
  return { denseMs: all.js, denseFrameMs: all.frame };
}

// Run the full DOM walk and geometry checks after timing and memory sampling.
async function verify() {
  const parts = svg.querySelectorAll('.part');
  const wires = svg.querySelectorAll('.schematic-wire');
  const dots = svg.querySelectorAll('.junction');
  check(parts.length === layout.boxes.length, 'Missing part');
  check(wires.length === layout.routes.filter(r => r.segments.length).length, 'Missing wire');
  check(dots.length === layout.routes.reduce((n, r) => n + r.joints.length, 0), 'Missing junction');
  const geometry: string[] = [];
  parts.forEach((part, i) => {
    const transform = part.getAttribute('transform');
    const box = layout.boxes[i];
    check(transform === 'translate(' + box.x * 8 + ',' + box.y * 8 + ')', 'Misplaced part');
    geometry.push(part.getAttribute('data-name')!, transform);
  });
  for (const wire of wires) {
    const d = wire.getAttribute('d');
    check(d && d === wire.nextElementSibling?.getAttribute('d') && !/NaN|Infinity/.test(d), 'Invalid wire or hit path');
    check(wire.getAttribute('stroke') === palette[1], 'Stale wire color');
    geometry.push(wire.parentElement!.dataset.net!, d);
  }
  for (const dot of dots) {
    check(dot.getAttribute('fill') === palette[1], 'Stale junction color');
    geometry.push(dot.getAttribute('cx')!, dot.getAttribute('cy')!);
  }
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(geometry.join('\n')));
  const walker = document.createTreeWalker(svg);
  let nodes = 1;
  while (walker.nextNode()) nodes++;
  return { nodes, parts: parts.length, wires: wires.length, dots: dots.length,
    geometry: Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('') };
}

Object.assign(window, { bench: { prepare, show, target, clicked, pressed, pan, released, zoom, signals, dense, verify, settle } });
