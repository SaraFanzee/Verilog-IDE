import type { Deposit } from './memory';
import { LocalizedError, message } from './i18n';
import { makeCell } from './cells';
import type { CellMemory } from './cells';
import type { Design, Logic, Signal, Vector } from './design';
import type { Bit } from './protocol';

export type Duration = 'step' | 'period' | 'end';
export interface Timing { end: number; period: number }
export interface Change<T> { time: number; value: T }
interface Event { cell: number; values: Record<string, Vector>; token: number }
interface Snapshot {
  values: Logic[];
  drivers: (Logic | Map<number, Logic>)[];
  memory: CellMemory[];
  pending: Map<number, Event[]>;
  requested: string[];
  tokens: number[];
}

// Single-driver bits only need the pending logic level. Keep it separate from
// values so every zero-delay cell in a batch reads the same settled signals.
function driveBit(state: Snapshot, bit: number, driver: number, value: Logic) {
  const current = state.drivers[bit];
  if (typeof current === 'string') {
    if (current === value) return false;
    state.drivers[bit] = value;
  } else {
    if (current.get(driver) === value) return false;
    current.set(driver, value);
  }
  return true;
}

// Cell models replace output vectors. Deposits also copy Q before writing,
// so snapshots may share the vectors and the corresponding immutable events.
function copyState(state: Snapshot): Snapshot {
  const pending = new Map<number, Event[]>();
  for (const [time, events] of state.pending) pending.set(time, events.slice());
  return {
    values: state.values.slice(),
    drivers: state.drivers.map(d => typeof d === 'string' ? d : new Map(d)),
    // All sequential cells have initialized their state by the end of tick 0.
    // Combinational cells never write to their empty memory objects.
    memory: state.memory.map(m => m.state ? { ...m } : m),
    requested: state.requested.slice(),
    tokens: state.tokens.slice(),
    pending,
  };
}

function upperBound<T>(changes: Change<T>[], time: number) {
  let low = 0;
  let high = changes.length;
  if (high && changes[high - 1].time <= time) return high;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (changes[middle].time <= time) low = middle + 1;
    else high = middle;
  }
  return low;
}

function sample(trace: Change<Logic>[], time: number): Logic {
  return trace[upperBound(trace, time) - 1]?.value ?? 'x';
}

// Keep the checkpoint key format without allocating arrays of pin values
// and strings on every evaluation. Scalar outputs already are strings.
function encodeOutputs(values: Record<string, Vector>): string {
  let encoded: string | undefined;
  for (const pin in values) {
    const output = values[pin];
    const level = output.length === 1 ? output[0] : output.join('');
    encoded = encoded === undefined ? level : encoded + '|' + level;
  }
  return encoded ?? '';
}

// Track identifiers once in insertion order, clearing only the used slots.
class IndexSet {
  private readonly marks: Uint8Array;
  readonly items: number[] = [];

  constructor(size: number) {
    this.marks = new Uint8Array(size);
  }

  add(index: number) {
    if (this.marks[index]) return;
    this.marks[index] = 1;
    this.items.push(index);
  }

  clear() {
    for (const index of this.items) this.marks[index] = 0;
    this.items.length = 0;
  }
}

export class Simulation {
  private readonly changed: IndexSet;
  private readonly touched: IndexSet;
  private readonly dirty: IndexSet;
  private deposits = new Map<number, Deposit[]>();
  private readonly storage = new Map<number, {cell: number; lane: number}>();
  private readonly traces: Change<Logic>[][];
  private readonly inputs: Signal[];
  private readonly sharedBits: number[] = [];
  private readonly clocks: number[] = [];
  private inputsAtTime?: Map<number, number[]>;
  private readonly timeline = new Map<string, Change<Vector>[]>();
  private readonly clockPeriods = new Map<string, number>();
  private delays: Record<string, number> = {};
  private readonly defaults = new Map<string, number>();
  private readonly checkpoints = new Map<number, Snapshot>();
  private unchangedSnapshot?: Snapshot;
  private readonly dependents: number[][];
  private readonly models: ReturnType<typeof makeCell>[];
  private state: Snapshot;
  computed = -1;

  constructor(readonly design: Design, public timing: Timing) {
    this.changed = new IndexSet(design.bitCount);
    this.touched = new IndexSet(design.bitCount);
    this.dirty = new IndexSet(design.cells.length);
    this.traces = Array.from({ length: design.bitCount }, () => []);
    this.inputs = design.signals.filter(signal => signal.editable);
    const counts = new Uint8Array(design.bitCount);
    const countDriver = (bit: Bit) => {
      if (typeof bit !== 'number' || counts[bit] >= 2) return;
      if (++counts[bit] === 2) this.sharedBits.push(bit);
    };
    this.inputs.forEach((signal, index) => {
      if (signal.clock) this.clocks.push(index);
      signal.bits!.forEach(countDriver);
    });
    for (const { bit } of design.constants) countDriver(bit);
    this.models = design.cells.map(makeCell);
    this.dependents = Array.from({ length: design.bitCount }, () => []);
    for (const [index, cell] of design.cells.entries()) {
      for (const pin of cell.pins) if (pin.direction === 'output') pin.bits.forEach(countDriver);
      if (design.memories?.length) cell.pins.find(p => p.name === 'Q')?.bits.forEach((bit, lane) => {
        if (typeof bit === 'number') this.storage.set(bit, { cell: index, lane });
      });
      const bits = new Set(cell.pins.filter(pin => pin.direction !== 'output').flatMap(pin => pin.bits));
      for (const bit of bits) if (typeof bit === 'number') this.dependents[bit].push(index);
    }
    this.state = this.initialState();
  }

  private initialState(): Snapshot {
    const { cells, bitCount } = this.design;
    const state: Snapshot = {
      values: Array<Logic>(bitCount).fill('z'),
      drivers: Array<Logic>(bitCount).fill('z'),
      memory: cells.map(cell => {
        const output = cell.pins.find(pin => pin.name === 'Q' && pin.direction === 'output');
        return output ? { state: output.bits.map(bit => typeof bit === 'number' ? this.design.initial.get(bit) ?? 'x' : bit) } : {};
      }),
      pending: new Map(), requested: cells.map(() => ''), tokens: cells.map(() => 0),
    };
    for (const bit of this.sharedBits) state.drivers[bit] = new Map();
    const seed = (bit: Bit, driver: number, value: Logic) => {
      if (typeof bit === 'number') driveBit(state, bit, driver, value);
    };
    for (const [index, { bit, value }] of this.design.constants.entries()) seed(bit, -1 - this.inputs.length - index, value);
    for (const [index, cell] of cells.entries()) for (const pin of cell.pins) if (pin.direction === 'output') {
      pin.bits.forEach((bit, i) => seed(bit, index, pin.name === 'Q' ? state.memory[index].state?.[i] ?? 'x' : 'x'));
    }
    state.values = state.drivers.map(resolveDrivers);
    return state;
  }

  setTiming(timing: Timing, resetInputs: boolean) {
    if (resetInputs) { this.deposits.clear(); this.timeline.clear(); this.inputsAtTime = undefined; this.clockPeriods.clear(); }
    if (resetInputs || timing.period !== this.timing.period) this.invalidate(0);
    this.timing = timing;
  }

  setClock(id: string, period: number | undefined) {
    if (!this.inputs.find(signal => signal.id === id && signal.clock)) return;
    if (period === undefined) this.clockPeriods.delete(id);
    else this.clockPeriods.set(id, period);
    this.invalidate(0);
  }

  setDelay(type: string, delay: number) {
    this.delays[type] = delay;
    this.invalidate(0);
  }

  setDelays(delays: Record<string, number>) {
    this.delays = { ...delays };
    this.invalidate(0);
  }

  delay(type: string) {
    const known = this.delays[type] ?? this.defaults.get(type);
    if (known !== undefined) return known;
    const delay = defaultDelay(type);
    this.defaults.set(type, delay);
    return delay;
  }

  reuseInputs(previous: Simulation) {
    this.inputsAtTime = undefined;
    const byId = new Map(previous.inputs.map(input => [input.id, input]));
    for (const signal of this.inputs) {
      const match = byId.get(signal.id);
      if (!match || match.width !== signal.width || match.direction !== signal.direction) continue;
      const changes = previous.timeline.get(signal.id);
      if (changes) this.timeline.set(signal.id, changes);
      const clock = previous.clockPeriods.get(signal.id);
      if (clock !== undefined) this.clockPeriods.set(signal.id, clock);
    }
    for (const type of Object.keys(previous.delays)) this.delays[type] = previous.delays[type];
  }

  private inputAt(signal: Signal, time: number): Vector {
    if (signal.clock) return [Math.floor(time / ((this.clockPeriods.get(signal.id) ?? this.timing.period) / 2)) % 2 ? '1' : '0'];
    const changes = this.timeline.get(signal.id);
    return changes?.[upperBound(changes, time) - 1]?.value ?? Array<Logic>(signal.width).fill(signal.direction === 'inout' ? 'z' : '0');
  }

  edit(id: string, time: number, value: Vector, duration: Duration) {
    const signal = this.inputs.find(input => input.id === id && !input.clock);
    if (!signal || signal.width !== value.length || time < 0 || time > this.timing.end) return undefined;
    const start = duration === 'period' ? time - time % this.timing.period : time;
    const stop = duration === 'end' ? Infinity : start + (duration === 'period' ? this.timing.period : 1);
    const restored = stop < Infinity ? this.inputAt(signal, stop) : undefined;
    const old = this.timeline.get(id) ?? [];
    const prefix = old.slice(0, upperBound(old, start - 1));
    const suffix = restored ? [{ time: stop, value: restored }, ...old.slice(upperBound(old, stop))] : [];
    this.inputsAtTime = undefined;
    this.timeline.set(id, [...prefix, { time: start, value: [...value] }, ...suffix]);
    this.invalidate(start);
    return start;
  }

  replaceDeposits(events: Deposit[]) {
    const next = new Map<number, Deposit[]>();
    const memories = new Map(this.design.memories?.map(m => [m.id, m]));
    for (const event of events) {
      const m = memories.get(event.id);
      if (!m?.writable[event.index] || !Number.isSafeInteger(event.time) || event.time < 0 ||
          event.value.length !== m.width || event.value.some(b => !['0','1','x','z'].includes(b))) throw Error('Invalid memory deposit');
      if (!next.has(event.time)) next.set(event.time, []);
      next.get(event.time)!.push(event);
    }
    let first = Infinity;
    for (const time of new Set([...next.keys(), ...this.deposits.keys()])) {
      if (JSON.stringify(next.get(time)) !== JSON.stringify(this.deposits.get(time))) first = Math.min(first, time);
    }
    this.deposits = next;
    if (first !== Infinity) this.invalidate(first);
  }

  private invalidate(start: number) {
    if (start > this.computed) return;
    let checkpoint = -1;
    for (const time of this.checkpoints.keys()) if (time < start && time > checkpoint) checkpoint = time;
    const saved = this.checkpoints.get(checkpoint);
    this.state = saved ? copyState(saved) : this.initialState();
    this.unchangedSnapshot = saved;
    for (const time of this.checkpoints.keys()) if (time > checkpoint) this.checkpoints.delete(time);
    for (const trace of this.traces) trace.length = upperBound(trace, start - 1);
    for (let time = checkpoint + 1; time < start; time++) this.tick(time, false);
    this.computed = start - 1;
  }

  advance(target: number, maxTicks = Infinity) {
    target = Math.min(target, this.timing.end, this.computed + maxTicks);
    const capacity = Math.max(3, Math.min(96, Math.floor(1_000_000 / Math.max(1, this.design.bitCount))));
    const checkpointInterval = Math.max(32, Math.ceil((this.timing.end + 1) / capacity));
    for (let time = this.computed + 1; time <= target; time++) {
      this.tick(time);
      this.computed = time;
      if ((time + 1) % checkpointInterval === 0) {
        // Several checkpoint boundaries can pass with no circuit activity.
        this.unchangedSnapshot ??= copyState(this.state);
        this.checkpoints.set(time, this.unchangedSnapshot);
        if (this.checkpoints.size > capacity) this.checkpoints.delete(this.checkpoints.keys().next().value!);
      }
    }
    return this.computed;
  }

  private clockEdgeAt(time: number) {
    for (const index of this.clocks) {
      const half = (this.clockPeriods.get(this.inputs[index].id) ?? this.timing.period) / 2;
      // Nonintegral periods use inputAt's original sampled-clock semantics.
      if (!Number.isSafeInteger(half) || half <= 0 || time % half === 0) return true;
    }
    return false;
  }

  private tick(time: number, record = true) {
    // Index edit and restore boundaries lazily so consecutive edits share one scan.
    // Absolute times also work during checkpoint replay.
    const rebuild = !this.inputsAtTime;
    if (!this.inputsAtTime) {
      this.inputsAtTime = new Map();
      for (const [index, signal] of this.inputs.entries()) {
        if (signal.clock) continue;
        const changes = this.timeline.get(signal.id);
        if (!changes) continue;
        for (const change of changes) {
          const at = Math.ceil(change.time);
          const list = this.inputsAtTime.get(at);
          if (!list) this.inputsAtTime.set(at, [index]);
          else if (list.at(-1) !== index) list.push(index);
        }
      }
    }
    const refreshInputs = rebuild || time === 0 || !Number.isInteger(time);
    const updates = this.inputsAtTime.get(time);
    const due = this.state.pending.get(time);
    let edits = this.deposits.get(time);
    if (!refreshInputs && !updates && !due && !edits && !this.clockEdgeAt(time)) return;
    this.unchangedSnapshot = undefined;
    const state = this.state;
    const { changed, touched, dirty } = this;
    changed.clear();
    touched.clear();
    dirty.clear();
    const readBit = (bit: Bit) => typeof bit === 'number' ? state.values[bit] : bit;
    const drive = (bits: Bit[], values: Vector, driver: number) => {
      for (let i = 0; i < bits.length; i++) {
        const bit = bits[i];
        if (typeof bit === 'number' && driveBit(state, bit, driver, values[i] ?? 'x')) touched.add(bit);
      }
    };
    const settle = () => {
      for (const bit of touched.items) {
        const value = resolveDrivers(state.drivers[bit]);
        if (value === state.values[bit]) continue;
        state.values[bit] = value;
        changed.add(bit);
        for (const dependent of this.dependents[bit]) dirty.add(dependent);
      }
      touched.clear();
    };
    const commit = ({ cell, values, token }: Event) => {
      if (token !== state.tokens[cell]) return;
      for (const pin of this.design.cells[cell].pins) {
        if (pin.direction === 'output' && values[pin.name]) drive(pin.bits, values[pin.name], cell);
      }
    };
    const driveInput = (index: number) => {
      const signal = this.inputs[index];
      drive(signal.bits!, this.inputAt(signal, time), -1 - index);
    };
    if (refreshInputs) {
      for (let i = 0; i < this.inputs.length; i++) driveInput(i);
    } else {
      // Merge the two sorted lists to preserve driver order at clock edges.
      let clock = 0;
      if (updates) for (const index of updates) {
        while (this.clocks[clock] < index) driveInput(this.clocks[clock++]);
        driveInput(index);
      }
      while (clock < this.clocks.length) driveInput(this.clocks[clock++]);
    }
    if (due) {
      state.pending.delete(time);
      for (const event of due) commit(event);
    }
    settle();
    if (time === 0) this.models.forEach((_, index) => dirty.add(index));
    for (let delta = 0; dirty.items.length || edits; delta++) {
      // Finish normal delta cycles, then atomically replace storage and Q.
      // Invalidate older delayed Q events without suppressing future edges.
      if (!dirty.items.length && edits) {
        const written = new Set<number>();
        for (const edit of edits) {
          const memory = this.design.memories!.find(m => m.id === edit.id)!;
          memory.words[edit.index]!.forEach((bit, i) => {
            const {cell, lane} = this.storage.get(bit as number)!;
            if (!written.has(cell)) {
              state.memory[cell].state = state.memory[cell].state!.slice();
              written.add(cell);
            }
            state.memory[cell].state![lane] = edit.value[i];
          });
        }
        for (const cell of written) {
          const q = state.memory[cell].state!;
          state.requested[cell] = q.join('');
          state.tokens[cell]++;
          drive(this.design.cells[cell].pins.find(p => p.name === 'Q')!.bits, q, cell);
        }
        edits = undefined;
        settle();
        continue;
      }
      if (delta >= 128) throw new LocalizedError(message('unstableFeedback', { time }));
      // Even zero-delay commits only touch drivers. New dirty cells are
      // collected by settle() after the entire batch has read its inputs.
      for (const index of dirty.items) {
        const cell = this.design.cells[index];
        const read = (name: string) => cell.pins.find(pin => pin.name === name)?.bits.map(readBit) ?? [];
        const values = this.models[index](read, state.memory[index]);
        const encoded = encodeOutputs(values);
        if (state.requested[index] === encoded) continue;
        state.requested[index] = encoded;
        const event = { cell: index, values, token: ++state.tokens[index] };
        const delay = this.delay(cell.type);
        if (delay === 0) commit(event);
        else {
          const events = state.pending.get(time + delay);
          if (events) events.push(event);
          else state.pending.set(time + delay, [event]);
        }
      }
      dirty.clear();
      settle();
    }
    if (!record) return;
    if (time === 0) state.values.forEach((_, bit) => changed.add(bit));
    for (const bit of changed.items) {
      const trace = this.traces[bit];
      if (trace.at(-1)?.value !== state.values[bit]) trace.push({ time, value: state.values[bit] });
    }
  }

  storageChanges(time: number) {
    const changed: number[] = [];
    if (time > 0 && time <= this.computed) for (const bit of this.storage.keys()) {
      const trace = this.traces[bit];
      if (trace[upperBound(trace,time)-1]?.time === time) changed.push(bit);
    }
    return changed;
  }

  value(bits: Bit[], time: number): Vector {
    return bits.map(bit => typeof bit === 'number' ? sample(this.traces[bit], time) : bit);
  }

  valuesAt(time: number): Vector {
    return this.traces.map(trace => sample(trace, time));
  }

  wave(bits: Bit[], start: number, end: number): Change<Vector>[] {
    if (end < start) return [];
    // Merge ordered bit traces directly. Each cursor points at the first
    // change after the current sample, including for repeated bus bits.
    const value: Vector = [];
    const lanes: { trace: Change<Logic>[]; next: number; index: number }[] = [];
    for (const bit of bits) {
      if (typeof bit !== 'number') {
        value.push(bit);
        continue;
      }
      const trace = this.traces[bit];
      const next = upperBound(trace, start);
      if (next < trace.length && trace[next].time <= end) lanes.push({ trace, next, index: value.length });
      value.push(trace[next - 1]?.value ?? 'x');
    }
    const result = [{ time: start, value: value.slice() }];
    while (lanes.length) {
      let time = Infinity;
      for (const lane of lanes) time = Math.min(time, lane.trace[lane.next].time);
      for (let i = lanes.length - 1; i >= 0; i--) {
        const lane = lanes[i];
        if (lane.trace[lane.next].time !== time) continue;
        value[lane.index] = lane.trace[lane.next++].value;
        if (lane.next === lane.trace.length || lane.trace[lane.next].time > end) {
          lanes[i] = lanes[lanes.length - 1];
          lanes.pop();
        }
      }
      result.push({ time, value: value.slice() });
    }
    return result;
  }
}

function resolveDrivers(drivers: Logic | Map<number, Logic>): Logic {
  if (typeof drivers === 'string') return drivers;
  let value: Logic = 'z';
  for (const driver of drivers.values()) {
    if (driver === 'z') continue;
    if (value !== 'z' && driver !== value) return 'x';
    value = driver;
  }
  return value;
}

export function defaultDelay(type: string) {
  const name = type.toLowerCase().replace(/^\$_?|_$/g, '');
  if (/^(div|mod|pow|divfloor|modfloor)$/.test(name)) return 12;
  if (/^(mul|macc)$/.test(name)) return 8;
  if (/^(bmux|pmux|bwmux|shift\w*|ss?hl|ss?hr)$/.test(name)) return 5;
  if (/^(add|sub|alu|neg|lt|le|gt|ge|eq|eqx|ne|nex)$/.test(name)) return 4;
  if (/^(reduce_|xor$|xnor$|.*mux|.*dffe|.*dffsr|.*dffse|sdff|adff)/.test(name)) return 3;
  if (/^(and|or|logic_and|logic_or|[ao][oi][ia][34]|tribuf|tbuf|dff|latch|dlatch|sr)/.test(name)) return 2;
  return 1;
}
