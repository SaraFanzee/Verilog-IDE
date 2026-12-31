import { LocalizedError, message } from './i18n';
import type { Logic, Part, Vector } from './design';

export interface CellMemory { clock?: Logic; load?: Logic; state?: Vector; }
type Read = (name: string) => Vector;
type Evaluation = (read: Read, memory: CellMemory) => Record<string, Vector>;

const unknown = (width: number): Vector => Array<Logic>(width).fill('x');
const logic = (bit?: Logic): Logic => bit === '0' || bit === '1' ? bit : 'x';
const inv = (bit: Logic): Logic => bit === '0' ? '1' : bit === '1' ? '0' : 'x';
const and = (a: Logic, b: Logic): Logic => a === '0' || b === '0' ? '0' : a === '1' && b === '1' ? '1' : 'x';
const or = (a: Logic, b: Logic): Logic => a === '1' || b === '1' ? '1' : a === '0' && b === '0' ? '0' : 'x';
const xor = (a: Logic, b: Logic): Logic => logic(a) === 'x' || logic(b) === 'x' ? 'x' : a === b ? '0' : '1';
const truth = (a: Vector): Logic => a.reduce(or, '0');
const choose = (a: Logic, b: Logic, s: Logic): Logic => s === '0' ? a : s === '1' ? b : a === b ? a : 'x';
function mux(a: Vector, b: Vector, s: Logic) {
  // State and pending outputs are immutable. A known select can share the
  // chosen vector when no padding or truncation is needed.
  if (s === '0') return a;
  if (s === '1' && a.length === b.length) return b;
  return a.map((bit, index) => choose(bit, b[index] ?? 'x', s));
}
const extend = (bits: Vector, width: number, signed = false) =>
  bits.length === width ? bits : Array.from({ length: width }, (_, index) => bits[index] ?? (signed ? bits.at(-1) ?? '0' : '0'));
const fromBig = (value: bigint, width: number): Vector =>
  [...BigInt.asUintN(width, value).toString(2).padStart(width, '0')].reverse() as Vector;
function toBig(bits: Vector, signed: boolean) {
  if (bits.some(bit => logic(bit) === 'x')) return undefined;
  const value = BigInt('0b' + (bits.toReversed().join('') || '0'));
  return signed ? BigInt.asIntN(bits.length, value) : value;
}
// Narrow sums and differences fit exactly in a JS number. Read every
// operand bit even when Y is shorter, since any X/Z poisons the whole sum.
function narrowValue(bits: Vector, signed: boolean) {
  let value = signed && bits.at(-1) === '1' ? -1 : 0;
  for (let i = bits.length - 1; i >= 0; i--) {
    const bit = bits[i];
    if (bit !== '0' && bit !== '1') return NaN;
    value = value * 2 + Number(bit === '1');
  }
  return value;
}

function edge(before: Logic, after: Logic, positive: boolean) {
  const start = positive ? '0' : '1';
  const end = positive ? '1' : '0';
  return before !== after && (before === start || after === end);
}

function selectBinary(data: Vector, select: Vector, width: number): Vector {
  function branch(bit: number, offset: number): Vector {
    if (offset >= data.length) return unknown(width);
    if (bit < 0) return Array.from({ length: width }, (_, index) => data[offset + index] ?? 'x');
    const upper = offset + width * 2 ** bit;
    if (select[bit] === '0') return branch(bit - 1, offset);
    if (select[bit] === '1') return branch(bit - 1, upper);
    return mux(branch(bit - 1, offset), branch(bit - 1, upper), select[bit]);
  }
  return branch(select.length - 1, 0);
}

function carries(propagate: Vector, generate: Vector, carry: Logic): Vector {
  if (logic(carry) === 'x' || propagate.some(b => logic(b) === 'x') || generate.some(b => logic(b) === 'x')) {
    return unknown(propagate.length);
  }
  return propagate.map((p, i) => {
    carry = or(generate[i], and(p, carry));
    return carry;
  });
}

// Packed parameters are written MSB first. The first field occupies the low bits.
function field(bits: string, offset: number, width: number) {
  return parseInt(bits.slice(Math.max(0, bits.length - offset - width), Math.max(0, bits.length - offset)), 2);
}

function makeAccumulator(part: Part, width: number): Evaluation {
  const params = part.parameters!;
  type Factor = { port: string; offset: number; size: number; signed: boolean };
  const terms: { a: Factor; b?: Factor; subtract: boolean }[] = [];
  const offsets: Record<string, number> = { A: 0, B: 0, C: 0 };
  function factor(port: string, size: number, signed: boolean) {
    const offset = offsets[port];
    offsets[port] += size;
    return { port, offset, size, signed };
  }
  if (part.type === '$macc') {
    const bits = params.CONFIG;
    const size = field(bits, 0, 4) || 1;
    const stride = 2 + 2 * size;
    const length = Math.min(bits.length, parseInt(params.CONFIG_WIDTH, 2) || bits.length);
    for (let pos = 4; pos + stride <= length; pos += stride) {
      const signed = bits.at(-1 - pos) === '1';
      const a = factor('A', field(bits, pos + 2, size), signed);
      const b = factor('A', field(bits, pos + 2 + size, size), signed);
      terms.push({ a, b: b.size ? b : undefined, subtract: bits.at(-2 - pos) === '1' });
    }
  } else {
    const operand = (port: string, index: number) => factor(port,
      field(params[port + '_WIDTHS'], index * 16, 16), params[port + '_SIGNED'].at(-1 - index) === '1');
    for (let i = 0; i < parseInt(params.NPRODUCTS, 2); i++) {
      terms.push({ a: operand('A', i), b: operand('B', i), subtract: params.PRODUCT_NEGATED.at(-1 - i) === '1' });
    }
    for (let i = 0; i < parseInt(params.NADDENDS, 2); i++) {
      terms.push({ a: operand('C', i), subtract: params.ADDEND_NEGATED.at(-1 - i) === '1' });
    }
  }
  return read => {
    const inputs: Record<string, Vector> = { A: read('A'), B: read('B'), C: read('C') };
    const value = ({ port, offset, size, signed }: Factor) =>
      toBig(inputs[port].slice(offset, offset + Math.min(size, width)), signed);
    let sum = 0n;
    for (const term of terms) {
      const a = value(term.a);
      const b = term.b ? value(term.b) : 1n;
      if (a === undefined || b === undefined) return { Y: unknown(width) };
      sum += term.subtract ? -a * b : a * b;
    }
    if (part.type === '$macc') for (const bit of inputs.B) {
      if (logic(bit) === 'x') return { Y: unknown(width) };
      if (bit === '1') sum++;
    }
    return { Y: fromBig(sum, width) };
  };
}

function makeFsm(part: Part): Evaluation {
  const p = part.parameters!;
  const size = (key: string) => parseInt(p[key], 2);
  const stateWidth = size('STATE_BITS');
  const indexWidth = size('STATE_NUM_LOG2');
  const inputWidth = size('CTRL_IN_WIDTH');
  const outputWidth = size('CTRL_OUT_WIDTH');
  // Yosys JSON encodes casez don't-care fields with '-'.
  const table = [...p.STATE_TABLE.replaceAll('-', 'z')].reverse() as Vector;
  const stateAt = (index: number) => table.slice(index * stateWidth, (index + 1) * stateWidth);
  const reset = stateAt(size('STATE_RST'));
  const rows = [...p.TRANS_TABLE.replaceAll('-', 'z')].reverse() as Vector;
  let pos = 0;
  function take(length: number) {
    const bits = rows.slice(pos, pos + length);
    pos += length;
    return bits;
  }
  const getState = () => stateAt(parseInt(take(indexWidth).reverse().join(''), 2) || 0);
  const transitions = Array.from({ length: size('TRANS_NUM') }, () => {
    const output = take(outputWidth);
    const next = getState();
    const input = take(inputWidth);
    return { output: output.map(bit => bit === 'z' ? 'x' : bit), next, input, state: getState() };
  });
  const matches = (pattern: Vector, bits: Vector) =>
    pattern.every((bit, i) => bit === 'z' || bits[i] === 'z' || bit === bits[i]);
  return (read, memory) => {
    const input = read('CTRL_IN');
    const clock = read('CLK')[0];
    const rising = edge(memory.clock ?? 'x', clock, !!size('CLK_POLARITY'));
    memory.clock = clock;
    let state = memory.state ?? unknown(stateWidth);
    const transition = () => transitions.findLast(row => matches(row.state, state) && matches(row.input, input));
    const resetting = read('ARST')[0] === (size('ARST_POLARITY') ? '1' : '0');
    if (resetting || rising) {
      const next = resetting ? reset : transition()?.next ?? reset;
      state = next.map(bit => bit === 'z' ? '0' : bit);
    }
    memory.state = state;
    return { CTRL_OUT: transition()?.output ?? unknown(outputWidth) };
  };
}

export function makeCell(part: Part): Evaluation {
  const width = (name: string) => part.pins.find(pin => pin.name === name)?.bits.length ?? 0;
  const params = part.parameters ?? {};
  const flag = (name: string) => Number.parseInt(params[name] ?? '0', 2) === 1;
  const signed = flag('A_SIGNED') && flag('B_SIGNED');
  const type = part.type;
  const w = width('Y');
  const y = (evaluate: (read: Read) => Vector): Evaluation => read => ({ Y: evaluate(read) });
  const unary = (op: (a: Logic) => Logic) => y(read => extend(read('A'), w, flag('A_SIGNED')).map(op));
  const binary = (op: (a: Logic, b: Logic) => Logic) => y(read => {
    const a = extend(read('A'), w, signed);
    const b = extend(read('B'), w, signed);
    return a.map((bit, index) => op(bit, b[index]));
  });
  const reduce = (op: (a: Logic, b: Logic) => Logic, start: Logic, negate = false) =>
    y(read => extend([negate ? inv(read('A').reduce(op, start)) : read('A').reduce(op, start)], w));
  switch (type) {
    case '$pos': case '$buf': case '$_BUF_': case '$barrier': case '$future_ff': return unary(bit => bit);
    case '$bweqx': return binary((a, b) => a === b ? '1' : '0');
    case '$bwmux': return y(read => {
      const a = read('A'), b = read('B');
      return read('S').map((s, i) => choose(a[i], b[i], s));
    });
    case '$_MUX4_': case '$_MUX8_': case '$_MUX16_': {
      const count = parseInt(type.slice(5), 10);
      const data = [...'ABCDEFGHIJKLMNOP'].slice(0, count);
      const select = [...'STUV'].slice(0, Math.log2(count));
      return y(read => selectBinary(data.flatMap(read), select.flatMap(read), 1));
    }
    case '$lut': {
      const lut = [...params.LUT].reverse() as Vector;
      return y(read => selectBinary(lut, read('A'), 1));
    }
    case '$sop': {
      const table = [...params.TABLE].reverse();
      const depth = parseInt(params.DEPTH, 2);
      return y(read => {
        const a = read('A');
        for (let row = 0; row < depth; row++) {
          // simlib's procedural if only rejects a definite mismatch.
          const mismatch = a.some((bit, i) => {
            const offset = 2 * (row * a.length + i);
            return bit === '1' && table[offset] === '1' || bit === '0' && table[offset + 1] === '1';
          });
          if (!mismatch) return ['1'];
        }
        return ['0'];
      });
    }
    case '$fa': return read => {
      const a = read('A'), b = read('B'), c = read('C');
      const sum = a.map((bit, i) => xor(xor(bit, b[i]), c[i]));
      const carry = sum.map((bit, i) => bit === 'x' ? 'x' : or(and(a[i], b[i]), and(c[i], xor(a[i], b[i]))));
      return { X: carry, Y: sum };
    };
    case '$lcu': return read => ({ CO: carries(read('P'), read('G'), read('CI')[0]) });
    case '$alu': return read => {
      const rawA = read('A'), rawB = read('B');
      const a = extend(rawA, w, signed);
      const bi = read('BI')[0], ci = read('CI')[0];
      const b = extend(rawB, w, signed).map(bit => xor(bit, bi));
      const x = a.map((bit, i) => xor(bit, b[i]));
      if ([...rawA, ...rawB, ci, bi].some(bit => logic(bit) === 'x')) return { X: x, Y: unknown(w), CO: unknown(w) };
      const co = carries(x, a.map((bit, i) => and(bit, b[i])), ci);
      return { X: x, Y: x.map((bit, i) => xor(bit, i ? co[i - 1] : ci)), CO: co };
    };
    case '$macc': case '$macc_v2': return makeAccumulator(part, w);
    case '$fsm': return makeFsm(part);
    case '$ff': case '$_FF_': return (read, memory) => {
      memory.state = read('D');
      return { Q: memory.state };
    };
    case '$not': case '$_NOT_': return unary(inv);
    case '$and': case '$_AND_': return binary(and);
    case '$or': case '$_OR_': return binary(or);
    case '$xor': case '$_XOR_': return binary(xor);
    case '$xnor': case '$_XNOR_': return binary((a, b) => inv(xor(a, b)));
    case '$_NAND_': return binary((a, b) => inv(and(a, b)));
    case '$_NOR_': return binary((a, b) => inv(or(a, b)));
    case '$_ANDNOT_': return binary((a, b) => and(a, inv(b)));
    case '$_ORNOT_': return binary((a, b) => or(a, inv(b)));
    case '$_AOI3_': return y(r => [inv(or(and(r('A')[0], r('B')[0]), r('C')[0]))]);
    case '$_OAI3_': return y(r => [inv(and(or(r('A')[0], r('B')[0]), r('C')[0]))]);
    case '$_AOI4_': return y(r => [inv(or(and(r('A')[0], r('B')[0]), and(r('C')[0], r('D')[0])))]);
    case '$_OAI4_': return y(r => [inv(and(or(r('A')[0], r('B')[0]), or(r('C')[0], r('D')[0])))]);
    case '$mux': case '$_MUX_': return y(r => mux(r('A'), r('B'), r('S')[0]));
    case '$_NMUX_': return y(r => mux(r('A'), r('B'), r('S')[0]).map(inv));
    case '$pmux': return y(r => {
      const selects = r('S');
      let active = -1;
      for (let i = 0; i < selects.length; i++) {
        if (selects[i] === '0') continue;
        if (selects[i] !== '1' || active !== -1) return unknown(w);
        active = i;
      }
      return active === -1 ? r('A') : r('B').slice(active * w, (active + 1) * w);
    });
    case '$bmux': return y(r => selectBinary(r('A'), r('S'), w));
    case '$demux': return y(r => {
      const data = r('A');
      const select = r('S');
      const output: Vector = Array<Logic>(w).fill('0');
      if (!data.length) return output;
      const uncertain = select.some(bit => logic(bit) === 'x');
      for (let offset = 0; offset < w; offset += data.length) {
        const lane = offset / data.length;
        // A known mismatch makes Verilog equality false even if another bit is X/Z.
        const matches = select.every((bit, i) => logic(bit) === 'x' || Number(bit) === Math.floor(lane / 2 ** i) % 2);
        if (!matches) continue;
        for (let i = 0; i < data.length; i++) {
          output[offset + i] = choose('0', data[i], uncertain ? 'x' : '1');
        }
      }
      return output;
    });
    case '$tribuf': case '$_TBUF_': return y(r => {
      const enable = r(type === '$tribuf' ? 'EN' : 'E')[0];
      const data = r('A');
      return enable === '1' ? data : data.map(bit => choose('z', bit, enable));
    });
    case '$reduce_and': return reduce(and, '1');
    case '$reduce_or': case '$reduce_bool': return reduce(or, '0');
    case '$reduce_xor': return reduce(xor, '0');
    case '$reduce_xnor': return reduce(xor, '0', true);
    case '$logic_not': return reduce(or, '0', true);
    case '$logic_and': return y(r => extend([and(truth(r('A')), truth(r('B')))], w));
    case '$logic_or': return y(r => extend([or(truth(r('A')), truth(r('B')))], w));
    case '$eq': case '$ne': case '$eqx': case '$nex': return y(r => {
      const size = Math.max(width('A'), width('B'));
      const a = extend(r('A'), size, signed);
      const b = extend(r('B'), size, signed);
      const exact = type.endsWith('x');
      const equal = a.reduce<Logic>((current, bit, i) =>
        and(current, exact ? (bit === b[i] ? '1' : '0') : inv(xor(bit, b[i]))), '1');
      return extend([type.startsWith('$n') ? inv(equal) : equal], w);
    });
    case '$concat': return y(r => [...r('A'), ...r('B')]);
    case '$slice': return y(r => {
      const offset = parseInt(params.OFFSET, 2);
      return r('A').slice(offset, offset + w);
    });
    case '$shift': case '$shiftx': case '$shl': case '$sshl': case '$shr': case '$sshr': return y(r => {
      const offset = toBig(r('B'), (type === '$shift' || type === '$shiftx') && flag('B_SIGNED'));
      if (offset === undefined) return unknown(w);
      const a = r('A');
      const amount = Number(type === '$shl' || type === '$sshl' ? -offset : offset);
      const padding = type === '$shiftx' ? 'x' : '0';
      const most = type === '$sshr' && flag('A_SIGNED') ? a.at(-1) ?? '0' : padding;
      return Array.from({ length: w }, (_, i) => i + amount < 0 ? padding : a[i + amount] ?? most);
    });
  }
  if ((type === '$add' || type === '$sub') && w > 0 && Math.max(w, width('A'), width('B')) <= 32) {
    return y(read => {
      const a = narrowValue(read('A'), signed), b = narrowValue(read('B'), signed);
      const result = type === '$add' ? a + b : a - b;
      if (Number.isNaN(result)) return unknown(w);
      const bits = new Array<Logic>(w);
      for (let i = 0; i < w; i++) bits[i] = (result >>> i) & 1 ? '1' : '0';
      return bits;
    });
  }
  if (['$add', '$sub', '$mul', '$div', '$mod', '$divfloor', '$modfloor', '$neg', '$pow', '$lt', '$le', '$gt', '$ge'].includes(type)) {
    return y(r => {
      const a = toBig(r('A'), type === '$neg' || type === '$pow' ? flag('A_SIGNED') : signed);
      const b = toBig(r('B'), type === '$pow' ? flag('B_SIGNED') : signed);
      if (a === undefined || b === undefined) return unknown(w);
      let result: bigint;
      switch (type) {
        case '$add': result = a + b; break;
        case '$sub': result = a - b; break;
        case '$mul': result = a * b; break;
        case '$neg': result = -a; break;
        case '$div': case '$mod': case '$divfloor': case '$modfloor': {
          if (!b) return unknown(w);
          const adjust = a % b !== 0n && (a < 0n) !== (b < 0n);
          const floor = a / b - (adjust ? 1n : 0n);
          result = type === '$div' ? a / b : type === '$mod' ? a % b : type === '$divfloor' ? floor : a - b * floor;
          break;
        }
        case '$pow': {
          if (b < 0n) return a === 0n ? unknown(w) : fromBig(a === 1n ? 1n : a === -1n ? (b & 1n ? -1n : 1n) : 0n, w);
          result = 1n;
          let base = BigInt.asUintN(w, a);
          for (let power = b; power; power >>= 1n) {
            if (power & 1n) result = BigInt.asUintN(w, result * base);
            base = BigInt.asUintN(w, base * base);
          }
          break;
        }
        case '$lt': result = a < b ? 1n : 0n; break;
        case '$le': result = a <= b ? 1n : 0n; break;
        case '$gt': result = a > b ? 1n : 0n; break;
        default: result = a >= b ? 1n : 0n;
      }
      return fromBig(result, w);
    });
  }
  const seq = makeSequential(part, width('Q'), flag);
  if (seq) return seq;
  throw new LocalizedError(message('unsupportedCell', { type, name: part.name }));
}

function makeSequential(part: Part, width: number, flag: (name: string) => boolean): Evaluation | undefined {
  const type = part.type;
  const params = part.parameters ?? {};
  const gate = /^\$_(DFF|DFFE|SDFF|SDFFE|SDFFCE|DLATCH|DFFSR|DFFSRE|DLATCHSR|ALDFF|ALDFFE|SR)_([PN01]+)_$/.exec(type);
  const model = gate ? '$' + gate[1].toLowerCase() : type;
  if (!['$dff', '$dffe', '$adff', '$adffe', '$aldff', '$aldffe', '$sdff', '$sdffe', '$sdffce', '$dlatch', '$adlatch', '$dffsr', '$dffsre', '$dlatchsr', '$sr'].includes(model)) return;
  const code = gate?.[2] ?? '';
  const latch = model.includes('latch');
  const synchronous = model.startsWith('$sdff');
  const setClear = model.includes('sr');
  const loading = model.startsWith('$aldff');
  const gateAsync = !synchronous && !setClear && /[01]/.test(code);
  const resetting = synchronous || gateAsync || model.startsWith('$ad');
  const enabled = latch || model.endsWith('e');
  const clock = gate ? 'C' : 'CLK';
  const enable = gate ? 'E' : 'EN';
  const reset = gate ? 'R' : synchronous ? 'SRST' : 'ARST';
  const positive = (code.at(0) ?? (latch ? 'P' : flag('CLK_POLARITY') ? 'P' : 'N')) === 'P';
  const activeEnable = gate ? (latch ? code[0] : code.at(-1)) === 'P' : flag('EN_POLARITY');
  const activeReset = gate ? code[1] === 'P' : flag(synchronous ? 'SRST_POLARITY' : 'ARST_POLARITY');
  const resetValue = gate ? [code[2] as Logic] : [...(params[synchronous ? 'SRST_VALUE' : 'ARST_VALUE'] ?? '').padStart(width, 'x')].reverse() as Vector;
  const setPositive = gate ? code[model === '$sr' ? 0 : 1] === 'P' : flag('SET_POLARITY');
  const clearPositive = gate ? code[model === '$sr' ? 1 : 2] === 'P' : flag('CLR_POLARITY');
  const active = (bit: Logic, polarity: boolean) => polarity ? logic(bit) : inv(bit);
  return (read, memory) => {
    const state = memory.state ?? unknown(width);
    let next = state;
    const clk = read(clock)[0] ?? 'x';
    const clocked = edge(memory.clock ?? 'x', clk, positive);
    memory.clock = clk;
    const en = enabled ? active(read(enable)[0], activeEnable) : '1';
    const rst = resetting ? active(read(reset)[0], activeReset) : '0';
    if (loading && gate) {
      const load = active(read('L')[0], code[1] === 'P');
      const asserted = edge(memory.load ?? 'x', load, true);
      memory.load = load;
      if (asserted || clocked) {
        if (load === '1') next = read('AD');
        else if (en === '1') next = read('D');
      }
    } else if (latch || clocked) {
      next = mux(state, extend(read('D'), width), en);
      if (synchronous) {
        next = model === '$sdffce' ? mux(state, mux(read('D'), resetValue, rst), en) : mux(next, resetValue, rst);
      }
    }
    if (resetting && !synchronous) next = mux(next, resetValue, rst);
    if (loading && !gate) next = mux(next, read('AD'), active(read('ALOAD')[0], flag('ALOAD_POLARITY')));
    if (setClear) {
      const set = read(gate ? 'S' : 'SET');
      const clear = read(gate ? 'R' : 'CLR');
      if (gate && model === '$sr') {
        if (active(clear[0], clearPositive) === '1') next = ['0'];
        else if (active(set[0], setPositive) === '1') next = ['1'];
      } else next = next.map((bit, i) => choose(choose(bit, '1', active(set[i], setPositive)), '0', active(clear[i], clearPositive)));
    }
    memory.state = next;
    return { Q: next };
  };
}
