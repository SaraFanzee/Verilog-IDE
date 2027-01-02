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
import { bounds, intersects, viewport, type Viewport } from './schematic-viewport';
import { routeBranch, routePaths } from './routing';

export type Palette = Record<Logic, string>;
export const defaultPalette: Palette = { '0': '#638ba4', '1': '#5ae9bd', x: '#f3b966', z: '#bd9df7' };
const ns = 'http://www.w3.org/2000/svg';
const grid = 8;
const overviewZoom = .15;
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
// Optional batch for compact, single-bit strokes. The schematic owns hit
// testing, signal state and all detailed SVG rendering in either case.
export interface IndexedLine {
  net: string;
  order: number;
  d: string;
  joints: Point[];
  strokes: { box: Box }[];
  pinned: boolean;
  bind(hit: SVGPathElement): () => void;
}
export interface OverviewLines {
  flattenSymbols?: boolean;
  indexed?: {
    canvas: HTMLCanvasElement;
    addLine(line: IndexedLine): (color: string) => void;
    pick(x: number, y: number): SVGPathElement | undefined;
  };
  resize(svg: SVGSVGElement, margin: number): void;
  begin(layer: DocumentFragment, window: Viewport): void;
  add(hit: SVGPathElement, path: string, joints: Point[]): (color: string) => void;
  flush(): void;
}
interface WireShape {
  paintBatch?: (color: string) => void;
  bits: Bit[];
  signal?: Signal;
  delay: string;
  stroke?: SVGElement;
  dots: SVGCircleElement[];
  junctions?: SVGPathElement;
  title?: SVGTitleElement;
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
interface Contact { part: Part; pin: Slot['pin']; point: Point; edge: Point }
interface Trace {
  route: Route;
  contacts: Contact[];
  net: WireNet;
  strokes?: { d: string; box: Box }[];
  label?: [Point, Point];
}
interface Scene {
  nodes: LayoutNode[];
  signals: Map<string, Signal>;
  virtual: boolean;
  traces: Trace[];
  window?: Viewport;
}
// Routing and label placement use the grid. Only the SVG endpoints move to the
// artwork, along the same axis as the first and last segments.
const pointKey = (point: Point) => point.x + ',' + point.y;
function wirePath(points: Point[], from?: Point, to?: Point) {
  return points.map((p, i) => {
    const edge = i === 0 ? from : i === points.length - 1 ? to : undefined;
    return `${i ? 'L' : 'M'} ${edge?.x ?? px(p.x)} ${edge?.y ?? px(p.y)}`;
  }).join(' ');
}

function artwork({ box, kind, barX }: LayoutNode) {
  const width = px(box.width);
  const height = px(box.height);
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
  const bar = barX === undefined ? undefined : px(barX);
  return { width, height, gate, selector, sx, localX, shape, bodyTip, bar, transform,
    terminal({ pin, at }: Slot, signal: boolean) {
      const right = at.side === 'right';
      const vertical = at.side === 'top' || at.side === 'bottom';
      const x = px(at.point.x), y = px(at.point.y);
      const end = bar ?? (right ? (signal ? width - shape.inputAt(y) : outputTip) : localX(shape.inputAt(y)));
      const inputBubble = !right && pin.name === 'B' && ['andnot', 'ornot'].includes(kind);
      const edge = vertical ? x : inputBubble ? end - 6 : end;
      const roof = vertical ? shape.roofAt((x - inset) / sx) : 0;
      const edgeY = !vertical ? y : at.side === 'top' ? roof : height - roof;
      return { x, y, edge, edgeY, end, inputBubble };
    },
  };
}

// Compute contacts for every endpoint, including offscreen drivers and
// sinks. A visible segment need not have either endpoint inside the window.
function connect(node: LayoutNode, traces: Trace[]) {
  const art = artwork(node);
  for (const slot of node.ports) {
    const trace = slot.net === undefined ? undefined : traces[slot.net];
    if (!trace?.route.segments.length || !trace.net.signal.bits) continue;
    const { edge, edgeY } = art.terminal(slot, !!node.part.signal);
    trace.contacts.push({
      part: node.part, pin: slot.pin,
      point: { x: node.box.x + slot.at.point.x, y: node.box.y + slot.at.point.y },
      edge: { x: px(node.box.x) + edge, y: px(node.box.y) + edgeY },
    });
  }
}

function strokes(trace: Trace) {
  if (trace.strokes) return trace.strokes;
  const edges = new Map(trace.contacts.map(c => [pointKey(c.point), c.edge]));
  let longest = -1;
  // Keep uninterrupted strokes together. Clip a fanout one branch at a time
  // and anchor the net label to the same segment at every zoom level.
  trace.strokes = routePaths(trace.route).map(path => {
    if (trace.net.aliases.length) for (let i = 1; i < path.length; i++) {
      const a = path[i - 1], b = path[i];
      const length = Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
      if (length > longest) { longest = length; trace.label = [a, b]; }
    }
    const from = edges.get(pointKey(path[0])), to = edges.get(pointKey(path.at(-1)!));
    return { box: bounds(path, grid, from, to), d: wirePath(path, from, to) };
  });
  return trace.strokes;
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

interface LayoutMeasure { font: string; measureText(text: string): { width: number } }

export function layoutNodes(parts: Part[], nets: WireNet[], portWidths: Map<string, number>,
  measure: LayoutMeasure = document.createElement('canvas').getContext('2d')!,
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
  private scene?: Scene;
  private tooltips = new WeakMap<Element, LayoutNode | number>();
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
  // A compact scalar wire without a tooltip only needs the signal color.
  // Keep these bit IDs contiguous so a stable frame skips the SVG objects.
  private colorBits: number[] = [];
  private labels: { shape: SVGTextElement; signal: Signal; title: SVGTitleElement; color?: string; radix?: Radix }[] = [];
  private current?: { scope: Scope; signals: Signal[]; scopes: Scope[] };
  private portWidths = new Map<string, number>();
  private portRadices = new Map<Signal, Radix>();
  private groups = new Map<Part, SVGGraphicsElement>();

  constructor(
    private host: HTMLElement,
    private onPart: (part: Part, alternate: boolean) => void,
    private onWire: WireMenu,
    private onZoom: (ratio?: number) => void,
    private overviewLines?: OverviewLines,
    private layoutMeasure?: LayoutMeasure,
  ) {
    this.layer.className = 'diagram-layer';
    // Overview titles are only needed for the item under the pointer.
    host.addEventListener('pointerover', event => {
      if (!(event.target instanceof Element)) return;
      const item = this.tooltips.get(event.target);
      if (item === undefined) return;
      this.tooltips.delete(event.target);
      const title = svg('title');
      if (typeof item === 'number') {
        const wire = this.wires[item];
        this.colorBits[item] = -1;
        wire.title = title;
        wire.delay = this.wireDelay(wire.bits);
        this.paintWire(wire, this.lastValues, true);
      } else title.textContent = this.partTooltip(item);
      event.target.prepend(title);
    });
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
      if (this.scene?.virtual) {
        const x = this.shift.x - this.viewBoxShift.x, y = this.shift.y - this.viewBoxShift.y;
        if (Math.max(Math.abs(x), Math.abs(y)) >= this.previewMargin) this.resize();
        else this.layer.style.transform = `translate3d(${x}px, ${y}px, 0)`;
        return;
      }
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
      const route = event.target === this.drawing ? this.overviewLines?.indexed?.pick(event.clientX, event.clientY)
        : event.target instanceof Element ? event.target.closest<SVGGElement>('.net-route') : null;
      if (route?.dataset.net === this.pinnedNet) return;
      this.drawing.querySelector('.net-route.pinned')?.classList.remove('pinned');
      this.pinnedNet = route?.dataset.net;
      route?.classList.add('pinned');
    }, true);
  }

  private clearDrawing() {
    this.wires = []; this.colorBits = []; this.labels = []; this.groups.clear();
    this.tooltips = new WeakMap();
  }

  private clearScene() {
    this.scene = undefined; this.overlay = undefined;
    this.layer.classList.remove('virtual');
    this.clearDrawing(); this.traces.clear();
    this.feedthroughs.clear();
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
      this.clearScene();
      this.onZoom();
    }
    const signalById = new Map(signals.map(signal => [signal.id, signal]));
    const { nets, parts } = diagramConnections(scope, signals);
    const { nodes, elkNodes, edges, ends, labelLengths } = layoutNodes(parts, nets, this.portWidths, this.layoutMeasure);
    const layout = new Worker('./layout-worker.js');
    this.layout = layout;
    const done = () => { layout.terminate(); this.layout = undefined; };
    const fail = (error: Message | string) => {
      done();
      this.layoutError = error;
      this.cancelZoom();
      this.drawing = undefined;
      this.clearScene();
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
      const oldPort = keepDrawing && this.manualView ? this.scene?.nodes.find(n => n.part.id === resizedPort)?.box : undefined;
      this.traces.clear();
      this.feedthroughs = diagramFeedthroughs(scope, scopes);
      this.view = { width: px(data.width), height: px(data.height) };
      const drawing = svg('svg', { 'aria-label': scope.label });
      const traces: Trace[] = data.routes.map((route, index) => ({ route, contacts: [], net: nets[index] }));
      nodes.forEach((node, index) => {
        node.box = data.boxes[index];
        connect(node, traces);
      });
      for (const trace of traces) {
        if (!trace.contacts.length) continue;
        for (const bit of new Set(trace.net.signal.bits)) if (typeof bit === 'number') {
          const list = this.traces.get(bit) ?? [];
          list.push(trace); this.traces.set(bit, list);
        }
      }
      // Keep small diagrams mounted to avoid churn during routine zooms.
      this.scene = { nodes, signals: signalById, traces, virtual: nodes.length >= 800 || traces.length >= 1500 };
      this.layer.classList.toggle('virtual', this.scene.virtual);
      this.drawing = drawing;
      const newPort = oldPort && nodes.find(n => n.part.id === resizedPort)?.box;
      if (oldPort && newPort) {
        this.shift.x += px(oldPort.x - newPort.x) * this.zoom;
        this.shift.y += px(oldPort.y - newPort.y) * this.zoom;
        this.resize();
      } else this.fit();
      const canvas = this.overviewLines?.indexed?.canvas;
      if (canvas) this.layer.replaceChildren(canvas, drawing);
      else this.layer.replaceChildren(drawing);
      this.host.replaceChildren(this.layer);
    };
    layout.postMessage({ boxes: nodes.map(node => node.box), kinds: nodes.map(node => node.kind), nodes: elkNodes, edges, groups: ends, labelLengths } satisfies LayoutRequest);
  }

  private renderViewport(width: number, height: number) {
    const scene = this.scene, drawing = this.drawing;
    if (!scene || !drawing) return;
    const { nodes, signals, traces } = scene;
    if (scene.window && !scene.virtual) return;
    const rect = scene.virtual ? viewport(scene.window,
      { width: this.view.width / grid, height: this.view.height / grid },
      { width, height }, this.shift, this.zoom * grid, this.previewMargin, this.zoom < overviewZoom)
      : { x: 0, y: 0, width: Infinity, height: Infinity, compact: false };
    if (rect === scene.window) return;
    scene.window = rect;
    const focus = document.activeElement;
    let active: Part | undefined;
    if (focus && drawing.contains(focus)) {
      for (const [part, shape] of this.groups) if (shape === focus) { active = part; break; }
    }
    this.clearDrawing();
    const layer = document.createDocumentFragment();
    const labels = svg('g', { class: 'net-labels' });
    const pinLabels = svg('g', { class: 'pin-labels' });
    for (const node of nodes) if (intersects(rect, node.box)) this.drawPart(pinLabels, node, signals, traces, rect.compact);
    this.overviewLines?.begin(layer, rect);
    for (const trace of traces) if (trace.contacts.length) this.drawWire(layer, labels, trace, rect);
    this.overlay = svg('g', { class: 'critical-wires', 'aria-hidden': 'true' });
    layer.append(this.overlay);
    for (const shape of this.groups.values()) layer.append(shape);
    layer.append(pinLabels, labels);
    this.update(this.lastValues, this.palette, this.radixFor, this.highlights);
    if (this.critical) this.setCriticalPath(this.critical);
    drawing.replaceChildren(layer);
    if (active) this.groups.get(active)?.focus({ preventScroll: true });
  }

  private partTooltip({ part, kind, ports }: LayoutNode) {
    const text = `${this.displayPartName(part)}\n${part.type}`;
    if (kind !== 'register' || !this.scene) return text;
    const { traces } = this.scene;
    const names = new Set(ports.flatMap(({ pin, net }) =>
      pin.direction !== 'output' || net === undefined ? [] : traces[net].net.aliases
        .filter(alias => !alias.signal.direction).map(alias => alias.label)));
    return names.size ? text + '\n' + [...names].join(', ') : text;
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
    for (const [part, shape] of this.groups) {
      if (isAdapter(part)) shape.querySelector('title')!.textContent = `${this.displayPartName(part)}\n${part.type}`;
    }
  }

  private trackWire(stroke: SVGElement | undefined, title: SVGTitleElement | undefined, bits: Bit[], signal?: Signal): WireShape {
    const wire: WireShape = { bits, signal, delay: title ? this.wireDelay(bits) : '', stroke, title, dots: [] };
    this.colorBits.push(!title && bits.length === 1 && typeof bits[0] === 'number' ? bits[0] : -1);
    this.wires.push(wire);
    return wire;
  }

  private drawWire(drawing: DocumentFragment, labels: SVGGElement, trace: Trace, rect: Viewport) {
    const { route, net } = trace;
    if (!net.signal.bits) return;
    const lines = strokes(trace);
    const data = lines.length === 1 ? intersects(rect, lines[0].box) && lines[0].d
      : lines.filter(line => intersects(rect, line.box)).map(line => line.d).join(' ');
    if (!data) return;
    const bits = net.signal.bits;
    const aliases = exactAliases(net);
    const batch = rect.compact && bits.length === 1 ? this.overviewLines : undefined;
    const context = (event: MouseEvent) => {
      event.preventDefault();
      this.onWire(net.signal, event.clientX, event.clientY, aliases);
    };
    if (batch?.indexed) {
      const order = this.wires.length;
      const paint = this.trackWire(undefined, undefined, bits, net.signal);
      if (aliases.length > 1) paint.aliases = { signals: aliases, radices: [] };
      paint.paintBatch = batch.indexed.addLine({
        net: net.signal.id, order, d: data, joints: route.joints, strokes: lines,
        pinned: net.signal.id === this.pinnedNet,
        bind: hit => {
          this.colorBits[order] = -1;
          paint.title = svg('title');
          paint.delay = this.wireDelay(bits);
          paint.tooltip = undefined;
          this.paintWire(paint, this.lastValues, true);
          hit.append(paint.title);
          hit.addEventListener('contextmenu', context);
          return () => {
            paint.title = undefined;
            paint.tooltip = undefined;
            this.colorBits[order] = typeof bits[0] === 'number' ? bits[0] : -1;
          };
        },
      });
      return;
    }
    const hit = batch
      ? svg('path', { class: 'wire-hit net-route', d: data, 'data-net': net.signal.id })
      : svg('path', { class: 'wire-hit', d: data });
    const group = batch ? hit : svg('g', { class: 'net-route', 'data-net': net.signal.id });
    if (rect.compact && this.overviewLines?.indexed) group.dataset.order = String(this.wires.length);
    if (net.signal.id === this.pinnedNet) group.classList.add('pinned');
    const wire = batch ? hit : svg('path', { class: bits.length > 1 ? 'schematic-wire bus-wire' : 'schematic-wire', d: data });
    const title = rect.compact ? undefined : svg('title');
    const paint = this.trackWire(wire, title, bits, net.signal);
    if (title) hit.append(title);
    else this.tooltips.set(hit, this.wires.length - 1);
    if (aliases.length > 1) paint.aliases = { signals: aliases, radices: [] };
    if (batch) {
      paint.paintBatch = batch.add(hit, data, route.joints);
    } else {
      if (bits.length > 1) group.append(svg('path', { class: 'bus-outline', d: data }));
      group.append(wire, hit);
      // A round cap on a zero-length subpath draws the same circle. Pack
      // high-fanout dots into one stroke, keeping outlined bus dots separate.
      const pack = rect.compact && bits.length === 1 && route.joints.length >= 8;
      let dots = '';
      for (const joint of route.joints) {
        if (joint.x < rect.x || joint.x > rect.x + rect.width || joint.y < rect.y || joint.y > rect.y + rect.height) continue;
        if (pack) { dots += `M${px(joint.x)} ${px(joint.y)}h0`; continue; }
        const dot = svg('circle', { class: bits.length > 1 ? 'junction bus-junction' : 'junction', cx: px(joint.x), cy: px(joint.y), r: bits.length > 1 ? 3.7 : 2.9 });
        paint.dots.push(dot);
        group.append(dot);
      }
      if (dots) {
        paint.junctions = svg('path', { class: 'junction', d: dots, fill: 'none', 'stroke-linecap': 'round', 'stroke-width': 5.8 });
        group.append(paint.junctions);
      }
    }
    group.addEventListener('contextmenu', context);
    if (!rect.compact && trace.label) {
      const [a, b] = trace.label;
      labels.append(wireLabel(net, { x: px(a.x), y: px(a.y) }, { x: px(b.x), y: px(b.y) }));
    }
    drawing.append(group);
  }

  private drawPart(pinLabels: SVGGElement, node: LayoutNode, signals: Map<string, Signal>, traces: Trace[], compact: boolean) {
    const { box, kind, part, ports } = node;
    const { width, height, gate, selector, sx, localX, shape, bodyTip, bar, transform, terminal } = artwork(node);
    const position = `translate(${px(box.x)},${px(box.y)})`;
    const pinRows = bar === undefined ? [] : ports.map(port => px(port.at.point.y));
    const body = bar !== undefined
      ? svg('line', { class: 'schematic-node bus-bar', x1: bar, x2: bar, y1: Math.min(...pinRows) - 7, y2: Math.max(...pinRows) + 7 })
      : shape.body
      ? svg('path', { class: 'schematic-node ' + kind, d: shape.body, transform })
      : svg('rect', { class: 'schematic-node ' + kind, x: 8, width: width - 16, height, rx: 2 });
    // A passive cell can use its own outline as the translated part. Keep
    // inputs, child modules, adapters, inversion bubbles and isolated stubs.
    const simple = compact && !part.signal && !part.child && bar === undefined;
    if (simple && !shape.extra && !shape.inverted && kind !== 'andnot' && kind !== 'ornot'
      && ports.every(p => p.net !== undefined && traces[p.net].route.segments.length)) {
      body.classList.add('part');
      body.classList.toggle('highlight', part.type === this.highlights);
      body.setAttribute('data-name', part.name);
      if (this.overviewLines?.flattenSymbols && !shape.body) {
        body.setAttribute('x', String(px(box.x) + 8));
        body.setAttribute('y', String(px(box.y)));
      } else if (this.overviewLines?.flattenSymbols && shape.placedBody) {
        body.removeAttribute('transform');
        body.setAttribute('d', shape.placedBody(px(box.x) + localX(0), px(box.y), sx));
      } else body.setAttribute('transform', shape.body ? position + ' ' + transform : position);
      this.tooltips.set(body, node);
      this.groups.set(part, body);
      return;
    }
    const group = svg('g', { class: 'part', 'data-name': part.name, transform: position });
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
    title.textContent = signal ? `${part.name} · ${signal.width} bit` : this.partTooltip(node);
    group.append(title, body);
    if (shape.extra) group.append(svg('path', { d: shape.extra, class: 'symbol-detail gate-detail', transform }));
    if (!simple && blockGlyphs[kind]) group.append(svg('path', {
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
    if (!simple && selector) {
      display(partTitle(part), { x: width / 2, y: 28 }, 'schematic-text mux-caption', 'middle');
    } else if (!simple && bar === undefined && !gate && kind !== 'tribuf') {
      display(short(partTitle(part), Math.floor((width - (kind === 'clock' ? 35 : 21)) / 7)), { x: kind === 'clock' ? 29 : 14, y: 15 }, 'schematic-text');
    }
    for (const slot of ports) {
      const { pin, at, net } = slot;
      const right = at.side === 'right';
      const vertical = at.side === 'top' || at.side === 'bottom';
      const { x, y, edge, edgeY, end, inputBubble } = terminal(slot, !!signal);
      const trace = net === undefined ? undefined : traces[net];
      const available = trace?.net;
      const clock = (kind === 'register' || kind === 'fsm' || kind === 'memory') && /^(C|CLK|RD_CLK|WR_CLK)$/.test(pin.name);
      if ((!trace?.route.segments.length || !trace.net.signal.bits) && (edge !== x || edgeY !== y)) {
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
      if (simple) continue;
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
    this.groups.set(part, group);
  }

  update(values: Logic[], palette: Palette, radixFor: (signal: Signal) => Radix, highlight: string) {
    if (highlight !== this.highlights) {
      for (const [part, shape] of this.groups) shape.classList.toggle('highlight', part.type === highlight);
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
    // Rebuilding a viewport mounts a fresh set even for an unchanged frame.
    const initial = this.wires[0]?.color === undefined;
    for (let i = 0; i < this.wires.length; i++) {
      const bit = this.colorBits[i];
      if (bit < 0) this.paintWire(this.wires[i], previous, repaint);
      else if (initial || repaint || previous[bit] !== values[bit]) {
        this.paintColor(this.wires[i], palette[values[bit] ?? 'x']);
      }
    }
    this.overviewLines?.flush();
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

  private paintColor(wire: WireShape, color: string) {
    if (wire.color !== color) {
      if (wire.paintBatch) wire.paintBatch(color);
      else wire.stroke!.setAttribute('stroke', color);
      wire.junctions?.setAttribute('stroke', color);
      for (const dot of wire.dots) dot.setAttribute('fill', color);
      wire.color = color;
    }
  }

  private paintWire(wire: WireShape, previous: Logic[], repaint: boolean) {
    const { lastValues: values, radixFor, palette } = this;
    const { bits, signal, aliases, delay } = wire;
    if (!wire.title && !repaint && wire.color && !changed(bits, previous, values)) return;
    const radix = !wire.title ? undefined : signal ? radixFor(signal) : bits.length > 1 ? 'hex' : 'bin';
    if (radix && !repaint && wire.radix === radix && !changed(bits, previous, values)
      && !aliases?.signals.some((alias, i) => radixFor(alias) !== aliases.radices[i])) return;
    wire.radix = radix;
    const value = bits.map(b => typeof b === 'number' ? values[b] ?? 'x' : b);
    this.paintColor(wire, palette[logicState(value)]);
    if (!wire.title || !radix) return;
    const arrival = '\n' + t('arrivalDelay') + ' · ';
    if (aliases) aliases.radices = aliases.signals.map(radixFor);
    const info = (aliases
      ? aliases.signals.map((s, i) => s.name + ' · ' + bits.length + ' bit · ' + valueTitle(value, aliases.radices[i])).join('\n')
      : (signal ? signal.name + ' · ' : '') + bits.length + ' bit · ' + valueTitle(value, radix)) + arrival + delay;
    if (wire.tooltip !== info) {
      wire.title.textContent = info;
      wire.tooltip = info;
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
      if (!wire.title) continue;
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
    for (const [part, shape] of this.groups) shape.classList.toggle('critical-part', !!path?.parts.has(part.id));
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
            if (isAdapter(start.part) || start.part.child) this.groups.get(start.part)?.classList.add('critical-part');
            const points = routeBranch(trace.route, start.point, end.point);
            const window = this.scene?.window;
            if (points.length && (!window || intersects(window, bounds(points, grid, start.edge, end.edge)))) {
              this.overlay.append(svg('path', { d: wirePath(points, start.edge, end.edge) }));
            }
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
    this.drawing.classList.toggle('overview', this.zoom < overviewZoom);
    this.drawing.style.setProperty('--wire-width', Math.max(0.27, 1.4 * this.zoom) + 'px');
    const core = Math.max(0.65, 3 * this.zoom);
    this.drawing.style.setProperty('--bus-width', core + 'px');
    this.drawing.style.setProperty('--bus-outer-width', core + 2 * Math.max(.3, 1.1 * this.zoom) + 'px');
    this.overviewLines?.resize(this.drawing, this.previewMargin);
    this.renderViewport(width, height);
    this.overviewLines?.flush();
  }
}
