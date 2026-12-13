import type { Part, Pin, Scope, Signal } from './design';
import type { Bit } from './protocol';

export interface Endpoint { part: number; pin: number; key: string }
export interface WireNet {
  endpoints: Endpoint[];
  signal: Signal;
  localBits: Bit[];
  aliases: { label: string; signal: Signal }[];
}

function title(signal: Signal) {
  return (JSON.parse(signal.id) as string[]).at(-1) ?? signal.name;
}

interface BusName { name: string; width: number; offset?: number; upto?: boolean }
interface Lane { bus: BusName; index: number }

function portName(part: Part, pin: Part['pins'][number]) {
  return part.signal ? pin.name : `${part.name}.${pin.name}`;
}

// Callers supply lanes from most to least significant, as written in Verilog.
function selection(bus: BusName, high: number, low = high) {
  const index = (i: number) => (bus.offset ?? 0) + (bus.upto ? bus.width - 1 - i : i);
  if (bus.width === 1 && !bus.offset) return bus.name;
  return bus.name + '[' + index(high) + (high === low ? '' : ':' + index(low)) + ']';
}

function laneExpression(lanes: Lane[]) {
  const terms: string[] = [];
  for (let i = 0; i < lanes.length;) {
    const { bus, index } = lanes[i++];
    let repeats = 1;
    while (lanes[i]?.bus === bus && lanes[i].index === index) { repeats++; i++; }
    let low = index;
    if (repeats === 1) {
      while (lanes[i]?.bus === bus && lanes[i].index === low - 1) low = lanes[i++].index;
    }
    terms.push((repeats > 1 ? repeats + '×' : '') + selection(bus, index, low));
  }
  return terms.length === 1 ? terms[0] : '{' + terms.join(', ') + '}';
}

const signalBits = (signal: Signal) => signal.localBits ?? signal.bits;
const pinBits = (pin: Pin) => pin.localBits ?? pin.bits;

interface PortLane { name: string; index: number }
interface PortFeedthrough { input: PortLane; output: PortLane }
interface Feedthrough { from: number; output: Pin; to: number }

// Recover zero-logic paths inside module symbols from their own netlists.
// Resolved simulation bits alone cannot tell which instance forwarded a lane.
export function diagramFeedthroughs(scope: Scope, scopes: Scope[]) {
  const byId = new Map(scopes.map(child => [child.id, child]));
  function visitInstances(parent: Scope, add: (input: Pin, from: number, output: Pin, to: number) => void) {
    for (const part of parent.parts) {
      const child = part.child && byId.get(part.child);
      if (!child) continue;
      const pins = new Map(part.pins.map(pin => [pin.name, pin]));
      for (const lane of portFeedthroughs(child)) {
        const input = pins.get(lane.input.name);
        const output = pins.get(lane.output.name);
        if (!input || !output) continue;
        const from = pinBits(input)[lane.input.index];
        const to = pinBits(output)[lane.output.index];
        if (typeof from === 'number' && typeof to === 'number') add(input, from, output, to);
      }
    }
  }
  function portFeedthroughs(child: Scope): PortFeedthrough[] {
    const forward = new Map<number, Set<number>>();
    visitInstances(child, (_, from, _output, to) => {
      const targets = forward.get(from) ?? new Set();
      targets.add(to);
      forward.set(from, targets);
    });
    const outputs = new Map<number, PortLane[]>();
    const inputs: { bit: number; lane: PortLane }[] = [];
    for (const part of child.parts) if (part.signal) for (const pin of part.pins) {
      pinBits(pin).forEach((bit, index) => {
        if (typeof bit !== 'number') return;
        const lane = { name: pin.name, index };
        if (pin.direction === 'output') inputs.push({ bit, lane });
        if (pin.direction === 'input') {
          const lanes = outputs.get(bit) ?? [];
          lanes.push(lane);
          outputs.set(bit, lanes);
        }
      });
    }
    const connections: PortFeedthrough[] = [];
    for (const { bit, lane } of inputs) {
      const reachable = new Set([bit]);
      for (const target of reachable) {
        for (const next of forward.get(target) ?? []) reachable.add(next);
        for (const output of outputs.get(target) ?? []) connections.push({ input: lane, output });
      }
    }
    return connections;
  }
  const connections = new Map<Pin, Feedthrough[]>();
  visitInstances(scope, (input, from, output, to) => {
    const lanes = connections.get(input) ?? [];
    lanes.push({ from, output, to });
    connections.set(input, lanes);
  });
  return connections;
}

function sourceLanes(scope: Scope, signals: Signal[]) {
  const lanes = new Map<Bit, Lane>();
  const add = (bus: BusName, bits?: Bit[]) => bits?.forEach((bit, index) => {
    if (typeof bit === 'number' && !lanes.has(bit)) lanes.set(bit, { bus, index });
  });
  // Prefer input names over aliases created by assignments to output ports.
  for (const input of [true, false]) for (const s of signals) {
    if ((s.direction === 'input') === input) add({ ...s, name: title(s) }, signalBits(s));
  }
  for (const direction of ['output', 'inout', 'input']) for (const part of scope.parts) for (const pin of part.pins) {
    if (pin.direction === direction) add({ name: portName(part, pin), width: pin.bits.length }, pinBits(pin));
  }
  return lanes;
}

function lanePositions(bits: Bit[]) {
  const positions = new Map<Bit, number[]>();
  bits.forEach((bit, i) => {
    const list = positions.get(bit);
    if (list) list.push(i);
    else positions.set(bit, [i]);
  });
  return positions;
}

type LaneIndex = Map<Signal, Map<Bit, number[]>>;

function alias(signal: Signal, bits: Bit[], members: Set<Bit>, lanes: LaneIndex) {
  const local = signalBits(signal)!;
  if (local.length === bits.length && local.every((bit, index) => bit === bits[index])) return title(signal);
  const indices: number[] = [];
  // Scan short declarations directly. For narrow slices of a wider bus,
  // share one index across all slices of the same declaration.
  if (local.length <= 4 * bits.length) {
    for (let i = local.length - 1; i >= 0; i--) if (members.has(local[i])) indices.push(i);
  } else {
    let positions = lanes.get(signal);
    if (!positions) {
      positions = lanePositions(local);
      lanes.set(signal, positions);
    }
    for (const bit of bits) for (const index of positions.get(bit) ?? []) indices.push(index);
    indices.sort((a, b) => b - a);
  }
  const numbers = indices.map(index => (signal.offset ?? 0) + (signal.upto ? signal.width - 1 - index : index));
  if (numbers.length === 1 && signal.width === 1) return title(signal);
  const range = indices.every((index, i) => !i || index === indices[i - 1] - 1);
  return title(signal) + '[' + (range && numbers.length > 1 ? `${numbers[0]}:${numbers.at(-1)}` : numbers.join(',')) + ']';
}

// A bus groups bits with the same terminal set. Different slices route
// independently, so a concat or partial consumer never creates a false join.
export function netsForScope(scope: Scope, signals: Signal[]): WireNet[] {
  const terminalsByBit = new Map<number, Endpoint[]>();
  const namesByBit = new Map<number, Signal[]>();
  // A child can alias distinct wires in this scope for simulation. Group
  // terminals by local netlist bits and use resolved bits only to read values.
  const resolved = new Map<number, Bit>();
  for (const [part, element] of scope.parts.entries()) for (const [index, pin] of element.pins.entries()) {
    const endpoint = { part, pin: index, key: `${part}:${index}` };
    const seen = new Set<number>();
    pinBits(pin).forEach((bit, i) => {
      if (typeof bit !== 'number' || seen.has(bit)) return;
      seen.add(bit);
      resolved.set(bit, pin.bits[i]);
      if (!terminalsByBit.has(bit)) terminalsByBit.set(bit, []);
      terminalsByBit.get(bit)!.push(endpoint);
    });
  }
  for (const signal of signals) for (const bit of new Set(signalBits(signal))) {
    if (typeof bit !== 'number') continue;
    if (!namesByBit.has(bit)) namesByBit.set(bit, []);
    namesByBit.get(bit)!.push(signal);
  }
  const groups = new Map<string, { endpoints: Endpoint[]; bits: number[] }>();
  for (const [bit, endpoints] of terminalsByBit) {
    const key = endpoints.map(endpoint => endpoint.key).join('/');
    if (!groups.has(key)) groups.set(key, { endpoints, bits: [] });
    groups.get(key)!.bits.push(bit);
  }
  const lanes: LaneIndex = new Map();
  return [...groups.values()].map(({ endpoints, bits }) => {
    const names = [...new Set(bits.flatMap(bit => namesByBit.get(bit) ?? []))];
    const members = new Set<Bit>(bits);
    const exact = names.find(signal => {
      const local = signalBits(signal)!;
      return local.length === bits.length && (local.every((bit, i) => bit === bits[i])
        || new Set(local).size === bits.length && local.every(bit => members.has(bit)));
    });
    const localBits = exact ? signalBits(exact)! : bits;
    const aliases = names.map(signal => ({ label: alias(signal, localBits, members, lanes), signal }));
    const netName = aliases[0]?.label ?? `net ${bits[0]}`;
    const signal = exact ?? {
      id: JSON.stringify(['@wire', scope.id, localBits]),
      name: scope.id === JSON.stringify([scope.label]) ? netName : `${scope.label} / ${netName}`,
      bits: bits.map(bit => resolved.get(bit)!), width: bits.length, clock: false, editable: false, signed: false,
    };
    return { endpoints, signal, localBits, aliases };
  });
}

function muxCandidates(part: Part): Part {
  const packed = part.type === '$bmux' ? 'A' : part.type === '$pmux' ? 'B' : undefined;
  if (!packed) return part;
  const input = part.pins.find(pin => pin.name === packed);
  const width = part.pins.find(pin => pin.name === 'Y')?.bits.length;
  if (!input || !width || input.bits.length % width) return part;
  const candidates: Pin[] = [];
  for (let start = 0; start < input.bits.length; start += width) {
    candidates.push({ ...input, modelPin: input.name,
      name: (packed === 'A' ? 'D' : 'B') + start / width,
      bits: input.bits.slice(start, start + width), localBits: input.localBits?.slice(start, start + width) });
  }
  return { ...part, pins: part.pins.flatMap(pin => pin === input ? candidates : [pin]) };
}

// Only the drawing introduces candidate pins and adapters. Their input and
// output nets stay separate even when they use the same simulation bits.
export function diagramConnections(scope: Scope, signals: Signal[]) {
  scope = { ...scope, parts: scope.parts.map(muxCandidates) };
  const slices = netsForScope(scope, signals);
  const parts = [...scope.parts];
  const trunks: WireNet[] = [];
  const byPin = new Map<string, WireNet[]>();
  const pinAt = (end: Endpoint) => parts[end.part].pins[end.pin];
  const canAdapt = new Set<WireNet>();
  for (const net of slices) {
    const outputs = net.endpoints.filter(end => pinAt(end).direction === 'output');
    // Keep real multidriver, undriven and bidirectional connections explicit.
    if (outputs.length === 1 && net.endpoints.every(end => pinAt(end).direction !== 'inout')) canAdapt.add(net);
    for (const end of net.endpoints) {
      const list = byPin.get(end.key) ?? [];
      list.push(net);
      byPin.set(end.key, list);
    }
  }

  const bundles = new Map<string, { ends: Endpoint[]; aliases: WireNet['aliases'] }>();
  for (const [part, element] of scope.parts.entries()) for (const [pin, port] of element.pins.entries()) {
    const key = part + ':' + pin;
    const nets = byPin.get(key);
    const bits = pinBits(port);
    if (!nets || bits.length < 2 || nets.some(net => !canAdapt.has(net))) continue;
    if (nets.length === 1 && nets[0].localBits.length === bits.length
      && nets[0].localBits.every((bit, i) => bit === bits[i])) continue;
    const order = JSON.stringify(bits);
    if (!bundles.has(order)) bundles.set(order, { ends: [], aliases: [] });
    bundles.get(order)!.ends.push({ part, pin, key });
  }

  const emptySplitter = (part: Part) => part.type === '@split' && part.pins.length === 1;
  if (!bundles.size && !parts.some(emptySplitter)) return { parts, nets: slices };
  // Match whole buses by ordered local bits once, keeping declaration order.
  for (const signal of signals) {
    const bits = signalBits(signal);
    if (bits && bits.length > 1) bundles.get(JSON.stringify(bits))?.aliases.push({ signal, label: title(signal) });
  }
  const replaced = new Set<string>();
  const sources = sourceLanes(scope, signals);
  interface Adapter {
    first: Endpoint;
    bits: Bit[];
    split: boolean;
    trunk: BusName;
    hub: Part;
    endpoint: (pin: number) => Endpoint;
  }
  const adapters: Adapter[] = [];
  const splitByFirstBit = new Map<Bit, { wire: WireNet; trunk: BusName }>();
  for (const { ends, aliases } of bundles.values()) {
    const driver = ends.find(end => pinAt(end).direction === 'output');
    const first = driver ?? ends[0];
    const original = pinAt(first);
    const terminalName = portName(parts[first.part], original);
    const bits = pinBits(original);
    const split = !!driver;
    const signal = aliases[0]?.signal ?? {
      id: JSON.stringify(['@wire', scope.id, bits]), name: scope.label + ' / ' + terminalName,
      bits: original.bits, width: bits.length, clock: false, editable: false, signed: false,
    };
    const index = parts.length;
    const endpoint = (pin: number) => ({ part: index, pin, key: index + ':' + pin });
    const trunk: BusName = aliases[0] ? { ...aliases[0].signal, name: aliases[0].label } : { name: terminalName, width: bits.length };
    const type = split ? '@split' : '@join';
    const hub: Part = { id: JSON.stringify(['@adapter', scope.id, index]), name: type, type,
      pins: [{ name: selection(trunk, bits.length - 1, 0), bits: original.bits, direction: split ? 'input' : 'output' }] };
    const wire = { signal, localBits: bits, aliases, endpoints: [...ends, endpoint(0)] };
    parts.push(hub);
    trunks.push(wire);
    adapters.push({ first, bits, split, trunk, hub, endpoint });
    ends.forEach(end => replaced.add(end.key));
    if (split && bits.every(bit => typeof bit === 'number') && new Set(bits).size === bits.length) {
      splitByFirstBit.set(bits[0], { wire, trunk });
    }
  }

  // Connect consumers before expanding splitters, so a whole-bus fanout can
  // bypass the splitter and leave only the slices that somebody actually uses.
  for (const { first, bits, split, trunk, hub, endpoint } of [
    ...adapters.filter(adapter => !adapter.split), ...adapters.filter(adapter => adapter.split),
  ]) {
    const positions = lanePositions(bits);
    const branches: { lanes: number[]; values: Bit[]; net?: WireNet; caption?: string }[] = [];
    const bypassed = new Set<Bit>();
    if (!split) {
      for (const [i, bit] of bits.entries()) {
        const source = splitByFirstBit.get(bit);
        if (!source) continue;
        const { wire, trunk: sourceBus } = source;
        if (!wire.localBits.every((lane, offset) => lane === bits[i + offset] && positions.get(lane)?.length === 1)) continue;
        const lanes = wire.localBits.map((_, offset) => i + offset).reverse();
        wire.localBits.forEach(lane => bypassed.add(lane));
        branches.push({ lanes, values: wire.localBits, net: wire, caption: selection(sourceBus, sourceBus.width - 1, 0) });
      }
    }
    for (const net of byPin.get(first.key)!) {
      if (split && !net.endpoints.some(end => !replaced.has(end.key))) continue;
      const values = net.localBits;
      const lanes = values.flatMap(bit => positions.get(bit)!).sort((a, b) => b - a);
      if (values.every(bit => bypassed.has(bit))) continue;
      branches.push({ lanes, values, net });
    }
    for (let i = bits.length - 1; i >= 0;) {
      if (typeof bits[i] === 'number') { i--; continue; }
      const lanes = [];
      while (i >= 0 && typeof bits[i] !== 'number') lanes.push(i--);
      branches.push({ lanes, values: lanes.toReversed().map(i => bits[i]) });
    }
    for (const { lanes, values, net, caption } of branches.sort((a, b) => b.lanes[0] - a.lanes[0])) {
      const order = split && net ? values.toReversed().flatMap(bit => positions.get(bit)!.toReversed()) : lanes;
      const selected = laneExpression(order.map(index => ({ bus: trunk, index })));
      const name = caption ?? (net
        ? laneExpression(order.map(i => sources.get(bits[i])!))
        : values.length + "'b" + values.toReversed().join('').replace(/^0+(?=[01])/, ''));
      hub.pins.push({ name: split && net ? selected : name, bits: net?.signal.bits ?? values,
        direction: split ? 'output' : 'input', mapping: selected + ' = ' + name });
      net?.endpoints.push(endpoint(hub.pins.length - 1));
    }
  }
  const visible: Part[] = [];
  const partIndices = new Map<number, number>();
  for (const [index, part] of parts.entries()) {
    if (emptySplitter(part)) continue;
    partIndices.set(index, visible.length);
    visible.push(part);
  }
  const sliceNets = slices.map(net => ({ ...net, endpoints: net.endpoints.filter(end => !replaced.has(end.key)) }));
  const nets = [...sliceNets, ...trunks].map(net => ({
    ...net,
    endpoints: net.endpoints.filter(end => partIndices.has(end.part)).map(end => {
      const part = partIndices.get(end.part)!;
      return { ...end, part, key: part + ':' + end.pin };
    }),
  })).filter(net => net.endpoints.length);
  return { parts: visible, nets };
}
