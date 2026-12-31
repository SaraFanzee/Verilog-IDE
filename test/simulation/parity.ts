import assert from 'node:assert/strict';
import type { Design, Logic, Vector } from '../../src/design';
import type { Bit } from '../../src/protocol';
import { Simulation } from '../../src/simulation';

function fixture() {
  const design: Design = { root: 'top', scopes: [], bitCount: 4, cells: [], constants: [], initial: new Map(),
    signals: [{ id: 'in', name: 'in', width: 4, signed: false, clock: false, editable: true, bits: [0, 1, 2, 3], direction: 'input' }] };
  function cell(type: string, inputs: Record<string, Bit[]>, width: number, parameters: Record<string, string> = {}, shared?: number[]) {
    const id = String(design.cells.length);
    const bits = shared ?? Array.from({ length: width }, () => design.bitCount++);
    design.cells.push({ id, name: id, type, parameters, pins: [
      { name: 'D' in inputs ? 'Q' : 'Y', bits, direction: 'output' },
      ...Object.entries(inputs).map(([name, bits]) => ({ name, bits, direction: 'input' as const })),
    ] });
    return bits;
  }
  return { design, cell };
}

const states: Logic[] = ['0', '1', 'x', 'z'];
function check(design: Design, fallback: number, run: (sim: Simulation) => void) {
  const end = 320;
  const reference = new Simulation(design, { end, period: 10 }, 'ts');
  const candidate = new Simulation(design, { end, period: 10 }, 'rust');
  assert.equal(candidate.acceleratedCells, design.cells.length - fallback);
  assert.equal(reference.acceleratedCells, 0);
  // Another Wasm instance must not alias the first one's buffers.
  const other = new Simulation(design, { end, period: 10 }, 'rust');
  const bits = Array.from({ length: design.bitCount }, (_, i) => i);
  for (const sim of [reference, candidate]) run(sim);
  for (const sim of [reference, candidate]) while (sim.computed < end) {
    sim.advance(end, 13);
    other.advance(end, 3);
  }
  const compare = () => {
    assert.deepEqual(candidate.wave(bits, 0, end), reference.wave(bits, 0, end));
    for (let t = 0; t <= end; t++) assert.deepEqual(candidate.valuesAt(t), reference.valuesAt(t), 'tick ' + t);
  };
  compare();
  for (const s of [reference, candidate]) {
    s.edit('in', 141, ['z', '0', '1', 'x'], 'period');
    s.advance(end);
    s.edit('in', 64, ['1', '1', '0', '1'], 'step');
    s.advance(end);
  }
  compare();
  for (const s of [reference, candidate]) {
    s.replaceDeposits([]);
    s.setDelays({});
    s.advance(end);
  }
  compare();
}

export function fourStateParity() {
  const { design, cell } = fixture();
  for (const type of ['$pos', '$buf', '$_BUF_', '$barrier', '$future_ff', '$not', '$_NOT_'])
    cell(type, { A: [0] }, 3, { A_SIGNED: '1' });
  for (const type of ['$and', '$_AND_', '$or', '$_OR_', '$xor', '$_XOR_', '$xnor', '$_XNOR_', '$_NAND_',
    '$_NOR_', '$_ANDNOT_', '$_ORNOT_', '$bweqx']) cell(type, { B: [1], A: [0] }, 1);
  for (const type of ['$mux', '$_MUX_', '$_NMUX_']) cell(type, { S: [2], A: [0], B: [1] }, 1);
  for (const type of ['$add', '$sub']) {
    cell(type, { A: [0, 1], B: [2, 3, '0'] }, 67, { A_SIGNED: '1', B_SIGNED: '1' });
    cell(type, { A: [2, 1, 0], B: ['1'] }, 3);
  }
  const bus = cell('$tribuf', { A: [0], EN: [2] }, 1);
  cell('$_TBUF_', { A: [1], E: [3] }, 1, {}, bus);
  const reduced = cell('$reduce_xor', { A: [...bus, 1, '1'] }, 1);
  cell('$xor', { A: reduced, B: bus }, 1);
  cell('$add', { A: [0, 'x'], B: [1] }, 1); // Unknown discarded bit still affects arithmetic.
  check(design, 2, sim => {
    sim.setDelays(Object.fromEntries(design.cells.map(c => [c.type, 0])));
    for (let t = 0; t < 256; t++) sim.edit('in', t, [0, 2, 4, 6].map(i => states[(t >> i) & 3]), 'end');
  });
}

export function clockParity() {
  const { design, cell } = fixture();
  for (const type of ['$_DFF_P_', '$_DFF_N_', '$_DFFE_PP_', '$_DFFE_PN_', '$_DFFE_NP_', '$_DFFE_NN_'])
    cell(type, { C: [0], D: [1], E: [2] }, 1);
  const word = cell('$dffe', { CLK: [0], D: [1, 3], EN: [2] }, 2, { CLK_POLARITY: '1', EN_POLARITY: '0' });
  design.initial.set(word[0], '0');
  design.initial.set(word[1], '1');
  design.memories = [{ id: 'ram', module: 'top', name: 'ram', label: 'ram', width: 2, start: 0, initial: [['0', '1']],
    words: [word], rom: false, writable: [true], ports: [] }];
  const q = cell('$dff', { CLK: [0], D: word }, 2);
  cell('$adff', { CLK: [0], ARST: [2], D: q }, 2, { ARST_POLARITY: '1', ARST_VALUE: '00', CLK_POLARITY: '1' });
  check(design, 1, sim => {
    sim.setDelay('$dffe', 9);
    sim.setDelay('$dff', 0);
    for (let t = 0; t < 256; t++) {
      const input: Vector = [states[t % 4], states[(t >> 2) % 4], states[(t >> 4) % 4], states[t >> 6]];
      sim.edit('in', t, input, 'end');
    }
    sim.replaceDeposits([{ id: 'ram', index: 0, time: 67, value: ['z', '1'] }]);
  });
}
