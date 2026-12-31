import { getLocale, t, translate } from './i18n';
import type { Message } from './i18n';
import type { ElkNode, ElkExtendedEdge } from 'elkjs/lib/elk-api';
import { formatValue, logicState, radixShort } from './design';
import type { Logic, Part, Radix, Scope, Signal } from './design';
import type { Bit } from './protocol';
import type { Box, Point, Route, Terminal } from './routing';
import type { LayoutRequest, LayoutResult } from './layout-worker';
import { diagramConnections, diagramFeedthroughs } from './schematic-nets';
import type { WireNet } from './schematic-nets';
import { blockGlyphs, gateKinds, isSelector, outputInvertedGates, symbolKind, symbolShape } from './symbols';
import type { CriticalPath } from './critical-path';
import { routeBranch, routePaths } from './routing';

export type Palette = Record<Logic, string>;
export const defaultPalette: Palette = { '0': '#638ba4', '1': '#5ae9bd', x: '#f3b966', z: '#bd9df7' };
const ns = 'http://www.w3.org/2000/svg';
const grid = 8;
const px = (value: number) => value * grid;
const gateWidth = 9;
const pinLabelInset = { left: 13, right: 12 };
const bubbleRadius = 4;
// Reference artwork width of the v0.1.12 RTL buffer with A, EN and Y.
const triBufferWidth = px(11) * 2 / 3;
function svg<K extends keyof SVGElementTagNameMap>(tag: K, attributes: Record<string, string | number> = {}) {
  const element = document.createElementNS(ns, tag);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, String(value));
  return element;
}
function wireLabelText(net: WireNet) {
  const input = net.aliases.find(alias => alias.signal.direction === 'input');
  return input?.label ?? net.aliases.map(alias => alias.label).join(', ');
}
function wireLabel(net: WireNet, a: Point, b: Point) {
  const x = (a.x + b.x) / 2;
  const y = (a.y + b.y) / 2;
  const label = svg('text', { class: 'wire-label', 'data-net': net.signal.id, x, y, 'text-anchor': 'middle', 'dominant-baseline': 'central' });
  if (a.x === b.x) label.setAttribute('transform', `rotate(90 ${x} ${y})`);
  label.textContent = wireLabelText(net);
  return label;
}
const short = (name: string, length: number) => name.length > length ? name.slice(0, length - 1) + '…' : name;
const isAdapter = (part: Part) => part.type === '@join' || part.type === '@split';
const partTitle = (part: Part) => part.signal || part.child || isAdapter(part) ? part.name : part.type.replace(/^\$_?/, '').replace(/_$/, '').toUpperCase();
const pinSide = (kind: string, pin: Part['pins'][number]): Terminal['side'] => {
  if (pin.direction === 'output') return 'right';
  if (isSelector(kind) && /^[STUV]$/.test(pin.name) || kind === 'tribuf' && /^(EN|E)$/.test(pin.name)) return 'top';
  return 'left';
};
const elkSide = { left: 'WEST', right: 'EAST', top: 'NORTH', bottom: 'SOUTH' };
interface Slot { net?: number; pin: Part['pins'][number]; at: Terminal }
function pinCaption({ pin, net }: Pick<Slot, 'pin' | 'net'>) {
  const constant = net === undefined && pin.bits.every(bit => typeof bit !== 'number')
    ? '=' + formatValue(pin.bits as Logic[], 'hex') : '';
  return pin.name + constant;
}
interface LayoutNode { box: Box; ports: Slot[]; kind: string; part: Part; barX?: number }
interface WireShape {
  bits: Bit[];
  signal?: Signal;
  delay: string;
  stroke: SVGElement;
  dots: SVGCircleElement[];
  title: SVGTitleElement;
  aliases?: { signals: Signal[]; radices: Radix[] };
  radix?: Radix;
  color?: string;
  tooltip?: string;
}
type WireMenu = (signal: Signal, x: number, y: number, aliases?: Signal[]) => void;
function exactAliases(net: WireNet) {
  return net.aliases.map(a => a.signal).filter(signal => {
    const bits = signal.localBits ?? signal.bits;
    return bits?.length === net.localBits.length && bits.every((bit, i) => bit === net.localBits[i]);
  });
}
interface Contact { part: Part; group: SVGGElement; pin: Slot['pin']; point: Point; edge: Point }
interface Trace { route: Route; contacts: Contact[]; net: WireNet }
// Routing and label placement use the grid. Only the SVG endpoints move to the
// artwork, along the same axis as the first and last segments.
const pointKey = (point: Point) => point.x + ',' + point.y;
function wirePath(points: Point[], from?: Point, to?: Point) {
  return points.map((p, i) => {
    const edge = i === 0 ? from : i === points.length - 1 ? to : undefined;
    return `${i ? 'L' : 'M'} ${edge?.x ?? px(p.x)} ${edge?.y ?? px(p.y)}`;
  }).join(' ');
}

function changed(bits: Bit[], previous: Logic[], values: Logic[]) {
  if (previous === values) return false;
  for (const bit of bits) if (typeof bit === 'number' && previous[bit] !== values[bit]) return true;
  return false;
}
function valueTitle(value: Logic[], radix: Radix, text = formatValue(value, radix)) {
  const decimalUnknown = (radix === 'int' || radix === 'uint') && value.some(v => v === 'x' || v === 'z');
  return text + ' (' + radixShort[radix] + (decimalUnknown ? ', ' + t('showingBinary') : '') + ')';
}

export function layoutNodes(parts: Part[], nets: WireNet[], portWidths: Map<string, number>,
  measure: { font: string; measureText(text: string): { width: number } } = document.createElement('canvas').getContext('2d')!,
  font = getComputedStyle(document.documentElement).getPropertyValue('--mono').trim()) {
  measure.font = '10px ' + font;
  const byPin = new Map<string, number[]>();
  nets.forEach((net, i) => net.endpoints.forEach(endpoint => {
    if (!byPin.has(endpoint.key)) byPin.set(endpoint.key, []);
    byPin.get(endpoint.key)!.push(i);
  }));
  const typeSizes = new Map<string, { width: number; height: number }>();
  const specs = parts.map((part, index) => {
    const kind = symbolKind(part);
    const sides: Record<Terminal['side'], { net?: number; pin: Slot['pin'] }[]> = { left: [], right: [], top: [], bottom: [] };
    part.pins.forEach((pin, p) => {
      if (!pin.bits.length) return;
      const list = sides[pinSide(kind, pin)];
      const connections = byPin.get(`${index}:${p}`);
      list.push(...(connections?.length ? connections.map(net => ({ net, pin })) : [{ pin }]));
    });
    const count = Math.max(sides.left.length, sides.right.length);
    const adapter = isAdapter(part);
    const selector = isSelector(kind);
    const slots = count > 12 && !adapter && !selector ? 1 : 2;
    const header = !adapter && !part.signal && !gateKinds.has(kind) && kind !== 'tribuf';
    const titleRows = selector ? 3 : blockGlyphs[kind] ? 2 : 0;
    const height = Math.max(header ? 8 : 6, (header ? 6 : 4) + slots * (count - 1)) + titleRows;
    const labelWidth = (side: Terminal['side'], caption: (port: Pick<Slot, 'pin' | 'net'>) => string) =>
      sides[side].reduce((max, port) => Math.max(max, measure.measureText(caption(port)).width), 0);
    const adapterSpace = (side: Terminal['side']) => Math.ceil((12 + labelWidth(side, ({ pin }) => pin.name)) / grid);
    const barX = adapter ? adapterSpace('left') : undefined;
    const titleWidth = Math.max(7, Math.min(17, Math.ceil((partTitle(part).length * 7 + 22) / grid)));
    const blockWidth = blockGlyphs[kind] ? Math.ceil(Math.max(partTitle(part).length * 7.5 + 49,
      40 + labelWidth('left', port => short(pinCaption(port), 13))
        + labelWidth('right', port => short(pinCaption(port), 13))) / grid) : 0;
    // Leave room between a constant data caption and numbered DEMUX outputs.
    const demuxWidth = kind === 'demux' ? Math.ceil((labelWidth('left', port => short(pinCaption(port), 4))
      + labelWidth('right', ({ pin }) => pin.name) + 2 * 12 + grid) / grid) : 0;
    const width = barX !== undefined ? barX + adapterSpace('right') : portWidths.get(part.id) ?? (kind === 'tribuf' ? Math.ceil(triBufferWidth / grid)
      : gateKinds.has(kind) ? gateWidth + (outputInvertedGates.has(kind) ? Math.ceil(2 * bubbleRadius / grid) : 0) : selector ? Math.max(7, 2 * Math.max(sides.top.length, sides.bottom.length) + 3,
        demuxWidth,
        Math.ceil((partTitle(part).length * 7 + 22) / grid))
      : kind === 'module' ? Math.max(titleWidth, Math.ceil((pinLabelInset.left + labelWidth('left', pinCaption)
        + grid + labelWidth('right', pinCaption) + pinLabelInset.right) / grid))
      : Math.max(titleWidth, blockWidth));
    const cellType = part.signal || adapter ? undefined : part.type;
    if (cellType) {
      const previous = typeSizes.get(cellType);
      typeSizes.set(cellType, { width: Math.max(width, previous?.width ?? 0), height: Math.max(height, previous?.height ?? 0) });
    }
    return { part, kind, sides, slots, barX, titleRows, cellType, width, height };
  });
  const nodes = specs.map((spec): LayoutNode => {
    const { part, kind, sides, slots, barX, titleRows, cellType } = spec;
    const { width, height } = (cellType && typeSizes.get(cellType)) || spec;
    const ports = (['left', 'right', 'top', 'bottom'] as const).flatMap(side => sides[side].map((port, i, list): Slot => {
      const vertical = side === 'top' || side === 'bottom';
      const point = vertical
        ? { x: Math.floor((width - 2 * (list.length - 1)) / 2) + 2 * i, y: side === 'top' ? 0 : height }
        : { x: side === 'left' ? 0 : width, y: Math.floor((height + titleRows - slots * (list.length - 1)) / 2) + i * slots };
      return { ...port, at: { side, point } };
    }));
    return { box: { x: 0, y: 0, width, height }, ports, kind, part, barX };
  });
  const elkNodes: ElkNode[] = __RUST_PLACEMENT__ ? [] : nodes.map(({ box, ports }, index) => ({
    id: 'n' + index, width: box.width, height: box.height, layoutOptions: { 'elk.portConstraints': 'FIXED_POS' },
    ports: ports.map(({ at }, i) => ({ id: `n${index}p${i}`, x: at.point.x, y: at.point.y, width: 0, height: 0,
      layoutOptions: { 'elk.port.side': elkSide[at.side] } })),
  }));
  const ends = nets.map(() => [] as { part: number; port: number; at: Terminal; direction: Slot['pin']['direction'] }[]);
  nodes.forEach(({ ports }, part) => ports.forEach(({ net, at, pin }, port) => {
    if (net !== undefined) ends[net].push({ part, port, at, direction: pin.direction });
  }));
  const edges: ElkExtendedEdge[] = [];
  if (!__RUST_PLACEMENT__) for (const endpoints of ends) {
    const source = endpoints.find(end => end.direction === 'output') ?? endpoints[0];
    for (const target of endpoints) if (source.part !== target.part) {
      edges.push({ id: 'e' + edges.length, sources: [`n${source.part}p${source.port}`], targets: [`n${target.part}p${target.port}`] });
    }
  }
  measure.font = '11px ' + font;
  const labelLengths = nets.map(net => net.aliases.length && net.endpoints.length > 1
    ? Math.ceil((measure.measureText(wireLabelText(net)).width + 12) / grid) : 0);
  return { nodes, elkNodes, edges, ends, labelLengths };
}

export class Schematic {
  private layoutError?: Message | string;
  private drawing?: SVGSVGElement;
  private readonly layer = document.createElement('div');
  private view = { width: 1, height: 1 };
  private layout?: Worker;
  private zoom = 1;
  private fittedZoom = 1;
  private manualView = false;
  private shift = { x: 0, y: 0 };
  private viewBoxShift = { x: 0, y: 0 };
  private viewBoxZoom = 1;
  private previewMargin = 0;
  private zoomFrame?: number;
  private zoomTimer?: number;
  private lastValues: Logic[] = [];
  private palette = { ...defaultPalette };
  private locale = getLocale();
  private radixFor: (signal: Signal) => Radix = signal => signal.width === 1 ? 'bin' : 'hex';
  private highlights = '';
  private pinnedNet?: string;
  private wireDelay: (bits: Bit[]) => string = () => '—';
  private critical?: CriticalPath;
  private traces = new Map<number, Trace[]>();
  private feedthroughs: ReturnType<typeof diagramFeedthroughs> = new Map();
  private overlay?: SVGGElement;
  private wires: WireShape[] = [];
  private labels: { shape: SVGTextElement; signal: Signal; title: SVGTitleElement; color?: string; radix?: Radix }[] = [];
  private current?: { scope: Scope; signals: Signal[]; scopes: Scope[] };
  private portWidths = new Map<string, number>();
  private portRadices = new Map<Signal, Radix>();
  private groups: { shape: SVGGElement; part: Part }[] = [];

  constructor(
    private host: HTMLElement,
    private onPart: (part: Part, alternate: boolean) => void,
    private onWire: WireMenu,
    private onZoom: (ratio?: number) => void,
  ) {
    this.layer.className = 'diagram-layer';
    new ResizeObserver(() => this.resize()).observe(host);
    // The workbench has no scrolling ancestor. A blocking listener makes
    // Chromium rebuild wheel hit regions for the whole SVG on each pan.
    host.addEventListener('wheel', event => {
      if (!this.drawing || event.deltaY === 0) return;
      const { left, top } = host.getBoundingClientRect();
      this.scale(event.deltaY < 0 ? 1.15 : 1 / 1.15, { x: event.clientX - left, y: event.clientY - top });
    }, { passive: true });
    let drag: { last: Point; id: number; active: boolean } | undefined;
    let suppressClick = false;
    host.addEventListener('pointerdown', event => {
      if (event.button !== 0 || !this.drawing) return;
      suppressClick = false;
      drag = { last: { x: event.clientX, y: event.clientY }, id: event.pointerId, active: false };
    });
    host.addEventListener('pointermove', event => {
      if (!drag || event.pointerId !== drag.id || !(event.buttons & 1) || !this.drawing) return;
      const dx = event.clientX - drag.last.x;
      const dy = event.clientY - drag.last.y;
      if (!drag.active) {
        if (Math.hypot(dx, dy) < 4) return;
        host.setPointerCapture(event.pointerId);
        drag.active = true;
        if (this.zoomTimer !== undefined) this.resize();
        this.manualView = true;
        suppressClick = true;
        host.classList.add('panning');
      }
      drag.last = { x: event.clientX, y: event.clientY };
      this.shift.x += dx;
      this.shift.y += dy;
      // A queued viewport update will include this drag at the new scale.
      if (this.zoomFrame !== undefined) return;
      // Pan the overflowing SVG inside the stationary preview clip without
      // recalculating its viewBox, strokes or text.
      this.drawing.style.left = this.previewMargin + this.shift.x - this.viewBoxShift.x + 'px';
      this.drawing.style.top = this.previewMargin + this.shift.y - this.viewBoxShift.y + 'px';
    });
    const stopDrag = (event: PointerEvent) => {
      if (!drag || drag.id !== event.pointerId) return;
      if (drag.active) host.classList.remove('panning');
      drag = undefined;
    };
    host.addEventListener('pointerup', stopDrag);
    host.addEventListener('pointercancel', stopDrag);
    host.addEventListener('lostpointercapture', stopDrag);
    host.addEventListener('click', event => {
      if (suppressClick) { suppressClick = false; event.stopPropagation(); return; }
      if (event.button !== 0 || !this.drawing) return;
      const route = event.target instanceof Element ? event.target.closest<SVGGElement>('.net-route') : null;
      if (route?.dataset.net === this.pinnedNet) return;
      this.drawing.querySelector('.net-route.pinned')?.classList.remove('pinned');
      this.pinnedNet = route?.dataset.net;
      route?.classList.add('pinned');
    }, true);
  }

  private portWidth(signal: Signal, radix: Radix) {
    const width = signal.width;
    let digits = width;
    if (radix === 'hex') digits = Math.ceil(width / 4);
    if ((radix === 'int' || radix === 'uint') && signal.bits?.every(bit => {
      const value = typeof bit === 'number' ? this.lastValues[bit] : bit;
      return value === '0' || value === '1';
    })) digits = Math.ceil(width * Math.log10(2)) + (radix === 'int' ? 1 : 0);
    const name = (JSON.parse(signal.id) as string[]).at(-1)!;
    return Math.max(7, Math.ceil((digits * 8 + 28) / grid), Math.ceil((name.length * 8 + (signal.clock ? 39 : 26)) / grid));
  }

  show(scope: Scope, signals: Signal[], scopes: Scope[], resizedPort?: string) {
    const keepDrawing = !!resizedPort && !!this.drawing;
    this.current = { scope, signals, scopes };
    this.portWidths.clear(); this.portRadices.clear();
    for (const signal of signals) if (signal.direction) {
      const radix = this.radixFor(signal);
      this.portWidths.set(signal.id, this.portWidth(signal, radix));
      this.portRadices.set(signal, radix);
    }
    this.layout?.terminate();
    const placeholder = document.createElement('div');
    placeholder.className = 'empty';
    this.layoutError = undefined;
    placeholder.textContent = t('layoutRunning');
    if (!keepDrawing) {
      this.pinnedNet = undefined;
      this.layer.replaceChildren();
      this.host.replaceChildren(placeholder);
      this.cancelZoom();
      this.drawing = undefined;
      this.onZoom();
      this.wires = []; this.labels = []; this.groups = [];
      this.overlay = undefined; this.traces.clear();
    }
    const signalById = new Map(signals.map(signal => [signal.id, signal]));
    const { nets, parts } = diagramConnections(scope, signals);
    const { nodes, elkNodes, edges, ends, labelLengths } = layoutNodes(parts, nets, this.portWidths);
    const layout = new Worker('./layout-worker.js');
    this.layout = layout;
    const done = () => { layout.terminate(); this.layout = undefined; };
    const fail = (error: Message | string) => {
      done();
      this.layoutError = error;
      this.cancelZoom();
      this.drawing = undefined;
      this.layer.replaceChildren();
      this.onZoom();
      this.host.replaceChildren(placeholder);
      this.refreshLanguage();
    };
    layout.onerror = event => { if (this.layout === layout) fail(event.message); };
    layout.onmessage = ({ data }: MessageEvent<LayoutResult>) => {
      if (this.layout !== layout) return;
      if ('error' in data) { fail(data.error); return; }
      done();
      const oldPort = keepDrawing && this.manualView ? this.groups.find(g => g.part.id === resizedPort) : undefined;
      const oldPosition = oldPort?.shape.transform.baseVal.getItem(0).matrix;
      this.wires = []; this.labels = []; this.groups = [];
      this.traces.clear();
      this.feedthroughs = diagramFeedthroughs(scope, scopes);
      this.view = { width: px(data.width), height: px(data.height) };
      const drawing = svg('svg', { 'aria-label': scope.label });
      const labels = svg('g', { class: 'net-labels' });
      const pinLabels = svg('g', { class: 'pin-labels' });
      const traces: Trace[] = data.routes.map((route, index) => ({ route, contacts: [], net: nets[index] }));
      // Compute contacts with the symbols, then paint the wires behind them.
      nodes.forEach((node, index) => this.drawPart(pinLabels, { ...node, box: data.boxes[index] }, signalById, traces));
      for (const trace of traces) {
        if (!trace.contacts.length) continue;
        for (const bit of new Set(trace.net.signal.bits)) if (typeof bit === 'number') {
          const list = this.traces.get(bit) ?? [];
          list.push(trace); this.traces.set(bit, list);
        }
        this.drawWire(drawing, labels, trace);
      }
      this.overlay = svg('g', { class: 'critical-wires', 'aria-hidden': 'true' });
      drawing.append(this.overlay);
      for (const { shape } of this.groups) drawing.append(shape);
      drawing.append(pinLabels, labels);
      this.drawing = drawing;
      const newPort = oldPosition ? nodes.findIndex(n => n.part.id === resizedPort) : -1;
      if (oldPosition && newPort >= 0) {
        this.shift.x += (oldPosition.e - px(data.boxes[newPort].x)) * this.zoom;
        this.shift.y += (oldPosition.f - px(data.boxes[newPort].y)) * this.zoom;
        this.resize();
      } else this.fit();
      this.update(this.lastValues, this.palette, this.radixFor, this.highlights);
      if (this.critical) this.setCriticalPath(this.critical);
      this.layer.replaceChildren(drawing);
      this.host.replaceChildren(this.layer);
    };
    layout.postMessage({ boxes: nodes.map(node => node.box), kinds: nodes.map(node => node.kind), nodes: elkNodes, edges, groups: ends, labelLengths } satisfies LayoutRequest);
  }

  private displayPartName(part: Part) {
    return isAdapter(part) ? t(part.type === '@split' ? 'splitter' : 'joiner') : part.name;
  }

  refreshLanguage() {
    if (this.current) {
      const placeholder = this.host.querySelector('.empty');
      if (placeholder) placeholder.textContent = this.layoutError
        ? t('routingFailed', { error: translate(this.layoutError) }) : t('layoutRunning');
    }
    for (const { shape, part } of this.groups) {
      if (isAdapter(part)) shape.querySelector('title')!.textContent = `${this.displayPartName(part)}\n${part.type}`;
    }
  }

  private trackWire(stroke: SVGElement, title: SVGTitleElement, bits: Bit[], signal?: Signal): WireShape {
    const wire: WireShape = { bits, signal, delay: this.wireDelay(bits), stroke, title, dots: [] };
    this.wires.push(wire);
    return wire;
  }

  private drawWire(drawing: SVGSVGElement, labels: SVGGElement, { route, net, contacts }: Trace) {
    if (!net.signal.bits) return;
    const bits = net.signal.bits;
    const aliases = exactAliases(net);
    const paths = routePaths(route);
    const edges = new Map(contacts.map(c => [pointKey(c.point), c.edge]));
    const data = paths.map(path => wirePath(path, edges.get(pointKey(path[0])), edges.get(pointKey(path.at(-1)!)))).join(' ');
    const group = svg('g', { class: 'net-route', 'data-net': net.signal.id });
    if (net.signal.id === this.pinnedNet) group.classList.add('pinned');
    const wire = svg('path', { class: bits.length > 1 ? 'schematic-wire bus-wire' : 'schematic-wire', d: data });
    const hit = svg('path', { class: 'wire-hit', d: data });
    const title = svg('title');
    hit.append(title);
    const paint = this.trackWire(wire, title, bits, net.signal);
    if (aliases.length > 1) paint.aliases = { signals: aliases, radices: [] };
    if (bits.length > 1) group.append(svg('path', { class: 'bus-outline', d: data }));
    group.append(wire, hit);
    for (const joint of route.joints) {
      const dot = svg('circle', { class: bits.length > 1 ? 'junction bus-junction' : 'junction', cx: px(joint.x), cy: px(joint.y), r: bits.length > 1 ? 3.7 : 2.9 });
      paint.dots.push(dot);
      group.append(dot);
    }
    const context = (event: MouseEvent) => {
      event.preventDefault();
      this.onWire(net.signal, event.clientX, event.clientY, aliases);
    };
    group.addEventListener('contextmenu', context);
    if (net.aliases.length && paths.length) {
      const length = ([from, to]: [Point, Point]) => Math.abs(to.x - from.x) + Math.abs(to.y - from.y);
      const segments = paths.flatMap(path => path.slice(1).map((point, index): [Point, Point] => [path[index], point]));
      const [a, b] = segments.reduce((best, next) => length(next) > length(best) ? next : best);
      labels.append(wireLabel(net, { x: px(a.x), y: px(a.y) }, { x: px(b.x), y: px(b.y) }));
    }
    drawing.append(group);
  }

  private drawPart(pinLabels: SVGGElement, node: LayoutNode, signals: Map<string, Signal>, traces: Trace[]) {
    const { box, kind, part, ports } = node;
    const width = px(box.width);
    const height = px(box.height);
    const group = svg('g', { class: 'part', 'data-name': part.name, transform: `translate(${px(box.x)},${px(box.y)})` });
    if (part.type === this.highlights) group.classList.add('highlight');
    if (isAdapter(part)) group.classList.add('bus-adapter');
    const signal = part.signal ? signals.get(part.signal) : undefined;
    const active = part.child || signal?.editable;
    if (signal && !active) group.addEventListener('contextmenu', event => {
      event.preventDefault(); this.onWire(signal, event.clientX, event.clientY);
    });
    if (active) {
      group.classList.add('action');
      group.setAttribute('tabindex', '0');
      group.setAttribute('role', 'button');
      group.setAttribute('aria-label', part.name);
      group.addEventListener('click', () => this.onPart(part, false));
      group.addEventListener('contextmenu', event => { event.preventDefault(); this.onPart(part, true); });
      group.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); this.onPart(part, event.shiftKey); }
      });
    }
    const title = svg('title');
    title.textContent = signal ? `${part.name} · ${signal.width} bit` : `${this.displayPartName(part)}\n${part.type}`;
    const gate = gateKinds.has(kind);
    // Keep terminals on the integer routing grid; scale the artwork exactly.
    const selector = isSelector(kind);
    const sx = gate ? 1.5 : selector ? .75 : 1;
    const baseWidth = gate ? px(gateWidth) / sx : kind === 'tribuf' ? triBufferWidth : selector ? (width - 2) / sx : width;
    const inset = gate ? 0 : (width - baseWidth * sx) / 2;
    const localX = (x: number) => inset + x * sx;
    const transform = `translate(${inset} 0) scale(${sx} 1)`;
    const shape = symbolShape(kind, baseWidth, height);
    const bodyTip = localX(shape.tip);
    const outputTip = bodyTip + (shape.inverted ? 2 * bubbleRadius : 0);
    const bar = node.barX === undefined ? undefined : px(node.barX);
    const pinRows = ports.map(port => px(port.at.point.y));
    const body = bar !== undefined
      ? svg('line', { class: 'schematic-node bus-bar', x1: bar, x2: bar, y1: Math.min(...pinRows) - 7, y2: Math.max(...pinRows) + 7 })
      : shape.body
      ? svg('path', { class: 'schematic-node ' + kind, d: shape.body, transform })
      : svg('rect', { class: 'schematic-node ' + kind, x: 8, width: width - 16, height, rx: 2 });
    group.append(title, body);
    if (shape.extra) group.append(svg('path', { d: shape.extra, class: 'symbol-detail gate-detail', transform }));
    if (blockGlyphs[kind]) group.append(svg('path', {
      d: blockGlyphs[kind], class: 'symbol-detail', transform: `translate(${width - 30} 3)`,
    }));
    if (shape.inverted) group.append(svg('circle', { class: 'inversion gate-detail', cx: bodyTip + bubbleRadius, cy: height / 2, r: bubbleRadius }));
    if (kind === 'clock') group.append(svg('path', { d: 'M 10,18 h 4 v -6 h 5 v 6 h 4', class: 'symbol-detail' }));
    const display = (text: string, at: Point, css: string, anchor = 'start') => {
      const label = svg('text', { x: at.x, y: at.y, class: css, 'text-anchor': anchor });
      label.textContent = text;
      group.append(label);
      return label;
    };
    if (selector) {
      display(partTitle(part), { x: width / 2, y: 28 }, 'schematic-text mux-caption', 'middle');
    } else if (bar === undefined && !gate && kind !== 'tribuf') {
      const outputs = kind === 'register' ? ports.filter(port => port.pin.direction === 'output') : [];
      const names = [...new Set(outputs.flatMap(port => port.net === undefined ? [] : traces[port.net].net.aliases
        .filter(alias => !alias.signal.direction).map(alias => alias.label)))];
      display(short(partTitle(part), Math.floor((width - (kind === 'clock' ? 35 : 21)) / 7)), { x: kind === 'clock' ? 29 : 14, y: 15 }, 'schematic-text');
      if (names.length) title.textContent += '\n' + names.join(', ');
    }
    for (const slot of ports) {
      const { pin, at, net } = slot;
      const right = at.side === 'right';
      const vertical = at.side === 'top' || at.side === 'bottom';
      const x = px(at.point.x);
      const y = px(at.point.y);
      const trace = net === undefined ? undefined : traces[net];
      const available = trace?.net;
      const end = bar ?? (right ? (signal ? width - shape.inputAt(y) : outputTip) : localX(shape.inputAt(y)));
      const clock = (kind === 'register' || kind === 'fsm' || kind === 'memory') && /^(C|CLK|RD_CLK|WR_CLK)$/.test(pin.name);
      const inputBubble = !right && pin.name === 'B' && ['andnot', 'ornot'].includes(kind);
      const edge = vertical ? x : inputBubble ? end - 6 : end;
      const roof = vertical ? shape.roofAt((x - inset) / sx) : 0;
      const edgeY = !vertical ? y : at.side === 'top' ? roof : height - roof;
      if (trace?.route.segments.length && trace.net.signal.bits) {
        trace.contacts.push({
          part, group, pin,
          point: { x: box.x + at.point.x, y: box.y + at.point.y },
          edge: { x: px(box.x) + edge, y: px(box.y) + edgeY },
        });
      } else if (edge !== x || edgeY !== y) {
        // Only constants and isolated pins need their own stroke and tooltip.
        const bits = available?.signal.bits ?? pin.bits;
        const line = { x1: x, y1: y, x2: edge, y2: edgeY };
        if (bits.length > 1) group.insertBefore(svg('line', { class: 'bus-outline', ...line }), body);
        const stub = svg('line', { class: bits.length > 1 ? 'symbol-pin bus-wire' : 'symbol-pin', ...line });
        group.insertBefore(stub, body);
        const pinTitle = svg('title');
        stub.append(pinTitle);
        this.trackWire(stub, pinTitle, bits, available?.signal);
        if (available) {
          stub.addEventListener('contextmenu', event => { event.preventDefault(); event.stopPropagation(); this.onWire(available.signal, event.clientX, event.clientY); });
        }
      }
      if (inputBubble) group.append(svg('circle', { class: 'inversion gate-detail', cx: end - 3, cy: y, r: 3 }));
      if (clock) group.append(svg('path', { d: `M 8 ${y - 5} L 16 ${y} L 8 ${y + 5}`, class: 'symbol-detail' }));
      if (bar !== undefined) {
        const label = display(pin.name, { x: bar + (right ? 6 : -6), y: y - 3 }, 'schematic-label', right ? 'start' : 'end');
        if (pin.mapping) {
          const detail = svg('title'); detail.textContent = pin.mapping; label.append(detail);
        }
      } else if (vertical) {
        const side = at.side === 'top' ? 1 : -1;
        const caption = pinCaption(slot);
        // The DEMUX roof slopes up toward the control label.
        const baseline = (y + edgeY) / 2 + (kind === 'demux' ? 1 : 4) * side;
        const visible = display(pin.name, { x: x + 4, y: baseline }, 'schematic-label control-caption');
        if (caption !== pin.name) {
          const detail = svg('title'); detail.textContent = caption; visible.append(detail);
        }
      } else if (kind === 'tribuf' || selector) {
        const caption = pinCaption(slot);
        let label: SVGTextElement;
        if (selector) {
          label = display(right ? pin.name : short(caption, 4), { x: right ? end - 4 : end + 4, y: y + 4 },
            'schematic-label mux-caption', right ? 'end' : 'start');
        } else {
          const left = localX(shape.inputAt(y));
          const mid = height / 2;
          // Leave clearance between the Y glyph and both edges near the apex.
          const tipClearance = (bodyTip - left) * 7.5 / (mid - 4) + 2;
          label = display(pin.name, { x: right ? bodyTip - tipClearance : left + 3, y: mid + (y - mid) * 0.7 },
            'schematic-label tribuf-label', right ? 'end' : 'start');
        }
        if (label.textContent !== caption) {
          const full = svg('title');
          full.textContent = caption;
          label.append(full);
        }
      } else if (!signal && (!gate || net === undefined)) {
        const caption = pinCaption(slot);
        display(kind === 'module' ? caption : short(caption, 13),
          { x: right ? width - pinLabelInset.right : clock ? 19 : pinLabelInset.left, y: y + 4 },
          'schematic-label', right ? 'end' : 'start');
      }
      if (bar === undefined && available?.endpoints.length === 1 && available.aliases.length && !signal && (edge !== x || edgeY !== y)) {
        pinLabels.append(wireLabel(available, { x: px(box.x) + x, y: px(box.y) + y },
          { x: px(box.x) + edge, y: px(box.y) + edgeY }));
      }
    }
    if (bar !== undefined) {
      const center = (Math.min(...pinRows) + Math.max(...pinRows)) / 2;
      group.append(body);
      const direction = display('>', { x: bar, y: center }, 'bus-direction', 'middle');
      direction.setAttribute('dominant-baseline', 'central');
      direction.setAttribute('aria-hidden', 'true');
    }
    if (signal) {
      const label = display('', { x: width / 2, y: height - 9 }, 'schematic-text', 'middle');
      label.addEventListener('contextmenu', event => {
        event.preventDefault(); event.stopPropagation(); this.onWire(signal, event.clientX, event.clientY);
      });
      this.labels.push({ shape: label, signal, title });
    }
    this.groups.push({ shape: group, part });
  }

  update(values: Logic[], palette: Palette, radixFor: (signal: Signal) => Radix, highlight: string) {
    if (highlight !== this.highlights) {
      for (const { shape, part } of this.groups) shape.classList.toggle('highlight', part.type === highlight);
    }
    // Worker frames are immutable. The palette editor mutates its palette in
    // place, so retain a separate snapshot for comparisons between frames.
    const previous = this.lastValues;
    const repaint = this.locale !== getLocale() || this.palette[0] !== palette[0] || this.palette[1] !== palette[1]
      || this.palette.x !== palette.x || this.palette.z !== palette.z;
    this.locale = getLocale();
    this.lastValues = values; this.palette = { ...palette }; this.radixFor = radixFor; this.highlights = highlight;
    for (const [signal, priorRadix] of this.portRadices) {
      const radix = radixFor(signal);
      // Only decimal ports can grow without a radix change (X/Z fallback).
      if (radix === priorRadix && (radix === 'bin' || radix === 'hex')) continue;
      const width = this.portWidth(signal, radix);
      const prior = this.portWidths.get(signal.id)!;
      this.portRadices.set(signal, radix);
      if (this.current && (width > prior || (radix !== priorRadix && width < prior))) {
        this.show(this.current.scope, this.current.signals, this.current.scopes, signal.id);
        break;
      }
    }
    const read = (bits: Bit[]) => bits.map(bit => typeof bit === 'number' ? values[bit] ?? 'x' : bit);
    const arrival = '\n' + t('arrivalDelay') + ' · ';
    for (const wire of this.wires) {
      const { bits, signal, aliases, delay } = wire;
      const radix = signal ? radixFor(signal) : bits.length > 1 ? 'hex' : 'bin';
      if (!repaint && wire.radix === radix && !changed(bits, previous, values)
        && !aliases?.signals.some((alias, i) => radixFor(alias) !== aliases.radices[i])) continue;
      wire.radix = radix;
      const value = read(bits);
      const color = palette[logicState(value)];
      if (wire.color !== color) {
        wire.stroke.setAttribute('stroke', color);
        for (const dot of wire.dots) dot.setAttribute('fill', color);
        wire.color = color;
      }
      if (aliases) aliases.radices = aliases.signals.map(radixFor);
      const info = (aliases
        ? aliases.signals.map((s, i) => s.name + ' · ' + bits.length + ' bit · ' + valueTitle(value, aliases.radices[i])).join('\n')
        : (signal ? signal.name + ' · ' : '') + bits.length + ' bit · ' + valueTitle(value, radix)) + arrival + delay;
      if (wire.tooltip !== info) {
        wire.title.textContent = info;
        wire.tooltip = info;
      }
    }
    for (const label of this.labels) {
      const { shape, signal, title } = label;
      const radix = radixFor(signal);
      const bits = signal.bits ?? [];
      if (!repaint && label.radix === radix && !changed(bits, previous, values)) continue;
      label.radix = radix;
      const value = read(bits);
      const color = palette[logicState(value)];
      if (label.color !== color) {
        shape.style.fill = color;
        label.color = color;
      }
      const text = formatValue(value, radix);
      if (shape.textContent !== text) shape.textContent = text;
      const info = signal.name + ' · ' + signal.width + ' bit · ' + valueTitle(value, radix, text);
      if (title.textContent !== info) title.textContent = info;
    }
  }

  setArrivals(arrivals: (number | undefined)[], format: (ticks: number) => string) {
    this.wireDelay = bits => {
      let latest = 0;
      for (const bit of bits) {
        const ticks = typeof bit === 'number' ? arrivals[bit] : 0;
        if (ticks === undefined) return '—';
        latest = Math.max(latest, ticks);
      }
      return format(latest);
    };
    for (const wire of this.wires) {
      const delay = this.wireDelay(wire.bits);
      if (wire.delay !== delay) {
        wire.delay = delay;
        wire.radix = undefined; // Invalidate the tooltip even if the signal is stable.
      }
    }
    if (this.wires.length) this.update(this.lastValues, this.palette, this.radixFor, this.highlights);
  }

  setCriticalPath(path?: CriticalPath) {
    this.critical = path;
    for (const { shape, part } of this.groups) shape.classList.toggle('critical-part', !!path?.parts.has(part.id));
    this.overlay?.replaceChildren();
    if (!path || !this.overlay) return;
    for (const { bit, from, to } of path.links) {
      const traces = this.traces.get(bit) ?? [];
      const carries = (trace: Trace, local: number) =>
        trace.net.localBits.some((lane, i) => lane === local && trace.net.signal.bits?.[i] === bit);
      const matches = (end: Contact, contact: typeof from, direction: 'input' | 'output') =>
        end.part.id === contact.part.id && (contact.pin ? (end.pin.modelPin ?? end.pin.name) === contact.pin : end.pin.direction === direction || end.pin.direction === 'inout');
      const segments: { trace: Trace; start: Contact; previous?: number; exit?: Contact }[] = [];
      const seen = new Set<Trace>();
      for (const trace of traces) {
        const start = trace.contacts.find(c => matches(c, from, 'output'));
        if (start) { segments.push({ trace, start }); seen.add(trace); }
      }
      for (let i = 0; i < segments.length; i++) {
        const segment = segments[i];
        const sink = segment.trace.contacts.find(c => matches(c, to, 'input'));
        if (sink) {
          let end = sink;
          let current: typeof segment | undefined = segment;
          while (current) {
            const { start, trace } = current;
            if (isAdapter(start.part) || start.part.child) start.group.classList.add('critical-part');
            const points = routeBranch(trace.route, start.point, end.point);
            if (points.length) this.overlay.append(svg('path', { d: wirePath(points, start.edge, end.edge) }));
            if (current.previous === undefined) break;
            end = current.exit!;
            current = segments[current.previous];
          }
          break;
        }
        for (const exit of segment.trace.contacts) {
          if (exit.pin.direction !== 'input') continue;
          const adapter = isAdapter(exit.part);
          const lanes = this.feedthroughs.get(exit.pin)?.filter(lane => carries(segment.trace, lane.from));
          if (!adapter && !lanes?.length) continue;
          for (const trace of traces) if (!seen.has(trace)) {
            const start = trace.contacts.find(c => c.part === exit.part && c.pin.direction === 'output'
              && (adapter || lanes?.some(lane => lane.output === c.pin && carries(trace, lane.to))));
            if (start) { seen.add(trace); segments.push({ trace, start, previous: i, exit }); }
          }
        }
      }
    }
  }

  fit() {
    if (!this.drawing) return;
    this.manualView = false;
    this.zoom = Math.min(1.35, (this.host.clientWidth || 600) / this.view.width, (this.host.clientHeight || 400) / this.view.height);
    this.fittedZoom = this.zoom;
    this.onZoom(1);
    this.shift = { x: (this.host.clientWidth - this.view.width * this.zoom) / 2, y: (this.host.clientHeight - this.view.height * this.zoom) / 2 };
    this.resize();
  }

  scale(multiplier: number, anchor = { x: this.host.clientWidth / 2, y: this.host.clientHeight / 2 }) {
    if (!this.drawing) return;
    const next = Math.min(6, Math.max(0.005, this.zoom * multiplier));
    if (next === this.zoom) return;
    this.manualView = true;
    const ratio = next / this.zoom;
    this.shift = { x: anchor.x - (anchor.x - this.shift.x) * ratio, y: anchor.y - (anchor.y - this.shift.y) * ratio };
    this.zoom = next;
    this.onZoom(next / this.fittedZoom);
    // Accumulate the exact anchors even when several ticks share one frame.
    clearTimeout(this.zoomTimer);
    this.zoomFrame ??= requestAnimationFrame(() => this.previewZoom());
  }

  private previewZoom() {
    this.zoomFrame = undefined;
    if (!this.drawing) return;
    const ratio = this.zoom / this.viewBoxZoom;
    const x = this.shift.x - this.viewBoxShift.x * ratio;
    const y = this.shift.y - this.viewBoxShift.y * ratio;
    const { clientWidth: width, clientHeight: height } = this.host;
    // A bounded border lets a zoom-out reveal nearby wires. Never transform
    // the full overflowing SVG or expose a clipped edge after a pan.
    // Leave one CSS pixel for fractional panel sizes rounded by clientWidth.
    const extra = (this.previewMargin - 1) * ratio;
    if (ratio > 2 || ratio < .5 || x > extra || y > extra ||
        x + width * ratio + extra < width || y + height * ratio + extra < height ||
        this.host.classList.contains('panning')) {
      this.resize();
      return;
    }
    if (this.zoomTimer === undefined) {
      this.drawing.style.left = this.drawing.style.top = this.previewMargin + 'px';
      this.layer.classList.add('zooming');
    }
    this.layer.style.transform = `translate(${x}px, ${y}px) scale(${ratio})`;
    this.zoomTimer = window.setTimeout(() => this.resize(), 150);
  }

  private cancelZoom() {
    if (this.zoomFrame !== undefined) cancelAnimationFrame(this.zoomFrame);
    this.zoomFrame = undefined;
    clearTimeout(this.zoomTimer);
    this.zoomTimer = undefined;
    this.layer.classList.remove('zooming');
    this.layer.style.transform = '';
  }

  private resize() {
    this.cancelZoom();
    if (!this.drawing) return;
    const width = this.host.clientWidth;
    const height = this.host.clientHeight;
    this.viewBoxShift = { ...this.shift };
    this.viewBoxZoom = this.zoom;
    // Reserve up to one 15% step at the edge of a 4K panel. A real margin
    // keeps newly exposed wires clickable, unlike overflow-clip-margin.
    this.previewMargin = Math.ceil(Math.min(Math.max(width, height), 3840 / devicePixelRatio) * .15) + 1;
    this.layer.style.inset = -this.previewMargin + 'px';
    this.layer.style.transformOrigin = this.previewMargin + 'px ' + this.previewMargin + 'px';
    this.drawing.style.left = this.drawing.style.top = this.previewMargin + 'px';
    this.drawing.setAttribute('width', String(width));
    this.drawing.setAttribute('height', String(height));
    this.drawing.setAttribute('viewBox', `${-this.shift.x / this.zoom} ${-this.shift.y / this.zoom} ${width / this.zoom} ${height / this.zoom}`);
    this.drawing.classList.toggle('overview', this.zoom < .15);
    this.drawing.style.setProperty('--wire-width', Math.max(0.27, 1.4 * this.zoom) + 'px');
    const core = Math.max(0.65, 3 * this.zoom);
    this.drawing.style.setProperty('--bus-width', core + 'px');
    this.drawing.style.setProperty('--bus-outer-width', core + 2 * Math.max(.3, 1.1 * this.zoom) + 'px');
  }
}
