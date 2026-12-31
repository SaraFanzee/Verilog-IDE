import type { Design, Logic, Part, Pin, Vector } from './design';
import type { Bit } from './protocol';
import type { CellMemory } from './cells';

declare const __SIMULATION_WASM__: string;
interface Kernel {
  memory: WebAssembly.Memory;
  reserve_words(length: number): number;
  reserve_bytes(length: number): number;
  evaluate(count: number, cells: number, signals: number): void;
}
let compiled: WebAssembly.Module | undefined;
const levels: Vector = ['0', '1', 'x', 'z'];
const codes = { '0': 0, '1': 1, x: 2, z: 3 };

// See rust/simulation.rs. Only single-output cells with the expected shape
// are lowered. Other models keep the full TypeScript evaluation path.
const operations = new Map<string, number>([
  ['$pos', 1], ['$buf', 1], ['$_BUF_', 1], ['$barrier', 1], ['$future_ff', 1],
  ['$not', 2], ['$_NOT_', 2], ['$and', 3], ['$_AND_', 3], ['$or', 4], ['$_OR_', 4],
  ['$xor', 5], ['$_XOR_', 5], ['$xnor', 6], ['$_XNOR_', 6], ['$_NAND_', 7], ['$_NOR_', 8],
  ['$_ANDNOT_', 9], ['$_ORNOT_', 10], ['$bweqx', 11], ['$mux', 12], ['$_MUX_', 12],
  ['$_NMUX_', 13], ['$tribuf', 14], ['$_TBUF_', 14], ['$add', 18], ['$sub', 19],
]);

function lower(part: Part, program: number[], start: number, bitCount: number) {
  const { pins, type } = part;
  const flag = (name: string) => parseInt(part.parameters?.[name] ?? '0', 2) === 1;
  const input = (name: string) => pins.find(p => p.name === name)?.bits;
  const index = (bit: Bit) => typeof bit === 'number' ? bit : bitCount + codes[bit];
  let op = operations.get(type);
  let control: Bit = '0', enable: Bit = '1';
  if (!op) {
    const gate = /^\$_DFF(E?)_([PN])([PN]?)_$/.exec(type);
    if (gate && !!gate[1] !== !!gate[3]) return;
    if (!gate && type !== '$dff' && type !== '$dffe') return;
    const enabled = gate ? !!gate[1] : type === '$dffe';
    const positive = gate ? gate[2] === 'P' : flag('CLK_POLARITY');
    const active = gate ? gate[3] === 'P' : flag('EN_POLARITY');
    op = 20 + Number(!positive) + (enabled && !active ? 2 : 0);
    control = input(gate ? 'C' : 'CLK')?.[0] ?? 'x';
    if (enabled) enable = input(gate ? 'E' : 'EN')?.[0] ?? 'x';
  }
  const output = pins.find(p => p.direction === 'output');
  if (!output || output.name !== (op >= 20 ? 'Q' : 'Y') || !output.bits.length ||
      pins.some(p => p !== output && p.direction === 'output')) return;
  const width = output.bits.length;
  const a = input(op >= 20 ? 'D' : 'A');
  const binary = (op >= 3 && op <= 13) || op === 18 || op === 19;
  const b = binary ? input('B') : undefined;
  if (!a || (binary && !b)) return;
  if (op >= 12 && op <= 14) {
    if (a.length !== width || (b && b.length !== width)) return;
    const select = type === '$tribuf' ? 'EN' : type === '$_TBUF_' ? 'E' : 'S';
    control = input(select)?.[0] ?? 'x';
  }
  // Truncating an arithmetic input could hide an unknown high bit.
  if ((op === 18 || op === 19) && (a.length > width || b!.length > width)) return;
  const signed = op < 20 && flag('A_SIGNED') && (!binary || flag('B_SIGNED'));
  const padA = signed ? a.at(-1) ?? '0' : '0';
  const padB = signed ? b?.at(-1) ?? '0' : '0';
  // Each program entry is a five-word header followed by A/B index pairs.
  // Encode constants as indices after the last signal, also for padding.
  program.push(op, width, start, index(control), index(enable));
  for (let i = 0; i < width; i++) program.push(index(a[i] ?? padA), index(b?.[i] ?? padB));
  return output;
}

export function compileBatch(design: Design) {
  if (typeof __SIMULATION_WASM__ === 'undefined' || !__SIMULATION_WASM__) return;
  const n = design.cells.length;
  const program = new Array<number>(n).fill(0);
  const outputs: (Pin | undefined)[] = new Array(n);
  let size = 0;
  for (let i = 0; i < n; i++) {
    const offset = program.length;
    const pin = lower(design.cells[i], program, size, design.bitCount);
    if (!pin) continue;
    program[i] = offset;
    outputs[i] = pin;
    size += 1 + pin.bits.length;
  }
  if (!size) return;

  // Share compiled code only. Each simulation owns independent mutable data.
  if (!compiled) {
    const encoded = atob(__SIMULATION_WASM__);
    const bytes = new Uint8Array(encoded.length);
    for (let i = 0; i < bytes.length; i++) bytes[i] = encoded.charCodeAt(i);
    compiled = new WebAssembly.Module(bytes);
  }
  const kernel = new WebAssembly.Instance(compiled).exports as unknown as Kernel;
  const signals = design.bitCount + levels.length;
  const wp = kernel.reserve_words(program.length + n);
  const bp = kernel.reserve_bytes(signals + n + size);
  const words = new Uint32Array(kernel.memory.buffer, wp, program.length + n);
  words.set(program);
  const dirty = words.subarray(program.length);
  const bits = new Uint8Array(kernel.memory.buffer, bp, signals);
  bits.set([0, 1, 2, 3], design.bitCount);
  const changed = new Uint8Array(kernel.memory.buffer, bp + signals, n);
  const cache = new Uint8Array(kernel.memory.buffer, bp + signals + n, size);
  const start = (id: number) => words[words[id] + 2] + 1;
  function writeQ(id: number, q: Vector) {
    if (outputs[id]?.name !== 'Q') return;
    const pos = start(id);
    for (let i = 0; i < q.length; i++) cache[pos + i] = codes[q[i]];
  }
  return {
    outputs, changed, cache, writeQ,
    reset(values: Vector, memory: CellMemory[], saved?: Uint8Array) {
      for (let i = 0; i < values.length; i++) bits[i] = codes[values[i]];
      if (saved) cache.set(saved);
      else {
        cache.fill(4); // First evaluation must request an event even for unchanged Q.
        for (let i = 0; i < n; i++) if (memory[i].state) writeQ(i, memory[i].state!);
      }
    },
    settle(bit: number, value: Logic) { bits[bit] = codes[value]; },
    evaluate(ids: number[]) {
      dirty.set(ids);
      kernel.evaluate(ids.length, n, signals);
    },
    result(id: number): Vector {
      const pos = start(id);
      const value = new Array<Logic>(outputs[id]!.bits.length);
      for (let i = 0; i < value.length; i++) value[i] = levels[cache[pos + i]];
      return value;
    },
  };
}
