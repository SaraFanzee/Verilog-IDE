import assert from 'node:assert/strict';
import { makeCell } from '../../src/cells';
import { Simulation } from '../../src/simulation';
import type { Design, Logic } from '../../src/design';

function inverter(): Design {
  return {
    root: 'top', scopes: [], bitCount: 2, initial: new Map(), constants: [],
    signals: [{ id: 'd', name: 'd', bits: [0], width: 1, editable: true, signed: false, clock: false }],
    cells: [{ id: 'inv', name: 'inv', type: '$not', pins: [
      { name: 'A', bits: [0], direction: 'input' }, { name: 'Y', bits: [1], direction: 'output' },
    ] }],
  };
}

export function sparseSchedule() {
  const s = new Simulation(inverter(), { end: 100_000, period: 10 });
  s.setDelay('$not', 0);
  for (const t of [31, 63, 99_999]) s.edit('d', t, ['1'], 'step');
  assert.equal(s.advance(100_000, 0), -1);
  assert.equal(s.advance(100_000, 31), 30);
  assert.equal(s.advance(100_000, 1), 31);
  assert.deepEqual(s.valuesAt(31), ['1', '0']);
  assert.equal(s.advance(100_000, 32), 63);
  assert.equal(s.advance(100_000), 100_000);
  const trace = () => s.wave([0, 1], 0, 100_000).map(x => [x.time, x.value.join('')]);
  assert.deepEqual(trace(), [[0, '01'], [31, '10'], [32, '01'], [63, '10'], [64, '01'], [99_999, '10'], [100_000, '01']]);
  s.edit('d', 32_768, ['z'], 'step');
  s.advance(100_000);
  assert.deepEqual(trace().slice(-4), [[32_768, 'zx'], [32_769, '01'], [99_999, '10'], [100_000, '01']]);
}

export function restoredSchedule() {
  const s = new Simulation(inverter(), { end: 40, period: 8 });
  s.setDelay('$not', 31);
  s.edit('d', 32, ['1'], 'end');
  s.advance(40); // Output due at 63 falls outside the original time range.
  s.setTiming({ end: 256, period: 8 }, false);
  s.advance(48);
  s.edit('d', 63, ['x'], 'end');
  s.edit('d', 96, ['0'], 'end');
  s.advance(256);
  const trace = () => s.wave([1], 0, 256).map(x => [x.time, x.value[0]]);
  assert.deepEqual(trace(), [[0, 'x'], [31, '1'], [63, '0'], [94, 'x'], [127, '1']]);
  // Rewind to a checkpoint with an outstanding inertial event, then
  // cancel it with a later input before the original due time.
  s.edit('d', 80, ['1'], 'end');
  s.advance(256);
  assert.deepEqual(trace(), [[0, 'x'], [31, '1'], [63, '0']]);
}

export function clockSchedule(rust: boolean) {
  const design = inverter();
  design.signals.push({ id: 'clk', name: 'clk', bits: [2], width: 1, clock: true, editable: true, signed: false });
  design.bitCount = 3;
  const slow = new Simulation(design, { end: 4095, period: 16 });
  const fast = new Simulation(design, { end: 4095, period: 2 });
  assert.equal(slow.acceleratedCells, 0);
  assert.equal(fast.acceleratedCells, rust ? 1 : 0);
  slow.setClock('clk', 5);
  slow.advance(100);
  for (let t = 0; t <= 100; t++)
    assert.equal(slow.value([2], t)[0], Math.floor(t / 2.5) % 2 ? '1' : '0');
  slow.setClock('clk', 128);
  slow.advance(256);
  assert.deepEqual(slow.wave([2], 0, 256).map(c => c.time), [0, 64, 128, 192, 256]);
}

export function sampledEnable() {
  const design: Design = {
    root: 'top', scopes: [], bitCount: 4, initial: new Map([[3, '0']]), constants: [],
    signals: ['clk', 'd', 'en'].map((id, i) => ({ id, name: id, bits: [i], width: 1,
      editable: true, signed: false, clock: i === 0 })),
    cells: [{ id: 'ff', name: 'ff', type: '$dffe', parameters: { CLK_POLARITY: '1', EN_POLARITY: '1' }, pins: [
      { name: 'CLK', bits: [0], direction: 'input' }, { name: 'D', bits: [1], direction: 'input' },
      { name: 'EN', bits: [2], direction: 'input' }, { name: 'Q', bits: [3], direction: 'output' },
    ] }],
    memories: [{ id: 'mem', module: 'top', name: 'mem', label: 'mem', width: 1, start: 0, initial: [['0']],
      words: [[3]], rom: false, writable: [true], ports: [] }],
  };
  for (const mode of ['ts', 'rust'] as const) {
    const s = new Simulation(design, { end: 256, period: 64 }, mode);
    s.setDelay('$dffe', 9);
    const edit = (id: string, time: number, value: Logic) => s.edit(id, time, [value], 'end');
    edit('d', 32, '1');
    edit('en', 32, '1');
    edit('d', 55, '0');
    edit('en', 96, '0');
    edit('en', 160, '1');
    s.advance(64);
    s.replaceDeposits([{ id: 'mem', index: 0, time: 65, value: ['x'] }]);
    s.advance(256);
    const trace = () => s.wave([3], 0, 256).map(x => [x.time, x.value[0]]);
    assert.deepEqual(trace(), [[0, '0'], [41, '1'], [65, 'x'], [169, '0']]);
    s.replaceDeposits([]);
    s.advance(256);
    assert.deepEqual(trace(), [[0, '0'], [41, '1'], [169, '0']]);
  }
}

export function workerBudget() {
  const s = new Simulation(inverter(), { end: 100_000, period: 10 });
  s.setDelay('$not', 12);
  s.edit('d', 48_000, ['1'], 'end');
  assert.equal(s.advance(100_000, Infinity, 0), -1);
  assert.equal(s.advance(100_000, Infinity, 1), 0);
  assert.equal(s.advance(100_000, Infinity, 1), 12);
  assert.equal(s.advance(100_000, Infinity, 1), 48_000);
  assert.equal(s.advance(100_000, 10, 1), 48_010);
  assert.equal(s.advance(100_000, Infinity, 1), 48_012);
  assert.equal(s.advance(100_000, Infinity, 1), 100_000);
  assert.deepEqual(s.wave([1], 0, 100_000).map(x => [x.time, x.value[0]]),
    [[0, 'x'], [12, '1'], [48_012, '0']]);
}

export function narrowArithmetic() {
  const bits = (value: bigint, width: number) =>
    [...BigInt.asUintN(width, value).toString(2).padStart(width, '0')].reverse() as Logic[];
  for (const type of ['$add', '$sub']) for (const signed of [false, true]) {
    const flag = signed ? '1' : '0';
    for (const [aw, bw, w] of [[1, 1, 1], [8, 13, 32], [32, 32, 32], [32, 3, 8], [31, 32, 1]]) {
      const model = makeCell({ id: type, name: type, type, parameters: { A_SIGNED: flag, B_SIGNED: flag }, pins: [
        { name: 'Y', bits: bits(0n, w), direction: 'output' },
        { name: 'A', bits: bits(0n, aw), direction: 'input' },
        { name: 'B', bits: bits(0n, bw), direction: 'input' },
      ] });
      const asInt = signed ? BigInt.asIntN : BigInt.asUintN;
      for (const a of [-1n, 0n, 1n, 128n, 0x80000000n, 0xffffffffn]) {
        for (const b of [-1n, 0n, 1n, 0x7fffffffn, 0x80000000n]) {
          const expected = asInt(aw, a) + (type === '$add' ? 1n : -1n) * asInt(bw, b);
          const result = model(pin => pin === 'A' ? bits(a, aw) : bits(b, bw), {});
          assert.deepEqual(result.Y, bits(expected, w));
        }
      }
      for (const unknown of ['x', 'z'] as const) {
        const a = bits(0n, aw);
        a[aw - 1] = unknown;
        assert.deepEqual(model(pin => pin === 'A' ? a : bits(1n, bw), {}).Y, Array(w).fill('x'));
      }
    }
  }
}
