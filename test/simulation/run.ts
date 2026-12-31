import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { compile, type Design, type Vector } from '../../src/design';
import type { Bit } from '../../src/protocol';
import { Simulation } from '../../src/simulation';

function fixture(shape: string): Design {
  const design: Design = { root: 'top', cells: [], signals: [], bitCount: 0, scopes: [], initial: new Map(), constants: [] };
  const bits = (width: number) => Array.from({ length: width }, () => design.bitCount++);
  function input(id: string, width: number) {
    const lanes = bits(width);
    design.signals.push({ id, name: id, bits: lanes, width, editable: true, signed: false, clock: id === 'clk', direction: 'input' });
    return lanes;
  }
  function cell(type: string, inputs: Record<string, Bit[]>, output: number[]) {
    const id = String(design.cells.length);
    design.cells.push({ id, name: id, type, parameters: { CLK_POLARITY: '1', EN_POLARITY: '1' }, pins: [
      ...Object.entries(inputs).map(([name, bits]) => ({ name, bits, direction: 'input' as const })),
      { name: type.startsWith('$dff') ? 'Q' : 'Y', bits: output, direction: 'output' },
    ] });
  }
  if (['counter', 'sparse', 'dense'].includes(shape)) {
    const clk = input('clk', 1), d = input('d', 8), q = bits(16), sum = bits(16);
    for (const bit of q) design.initial.set(bit, '0');
    cell('$add', { A: q, B: d }, sum);
    cell('$dff', { D: sum, CLK: clk }, q);
  } else if (shape === 'registers') {
    const clk = input('clk', 1), d = input('d', 8), we = input('we', 16);
    for (let i = 0; i < 50_000; i++) cell('$dffe', { CLK: clk, D: [d[i % 8]], EN: [we[i % 16]] }, bits(1));
  } else if (shape === 'gates') {
    const d = input('d', 8), addr = input('addr', 8);
    for (let i = 0; i < 2500; i++) {
      const a = bits(1), b = bits(1), y = bits(1);
      cell('$_AND_', { A: [d[i % 8]], B: [addr[i % 8]] }, a);
      cell('$_XOR_', { A: [d[(i + 1) % 8]], B: [addr[(i + 2) % 8]] }, b);
      cell('$_MUX_', { A: a, B: b, S: [addr[(i + 3) % 8]] }, y);
      cell('$reduce_or', { A: [...y, ...a] }, bits(1)); // Mixed Rust and TS.
    }
  } else if (shape === 'wide') {
    const d = input('d', 64), addr = input('addr', 64);
    for (let i = 0; i < 512; i++) cell(i % 2 ? '$add' : '$sub', { A: d, B: addr }, bits(64));
  } else throw Error(shape);
  return design;
}

const [, , shape, backend, file, ram] = process.argv;
const design = shape === 'ram' ? compile(JSON.parse(readFileSync(ram, 'utf8')), 'top') : fixture(shape);
const end = ({ counter: 4095, sparse: 100_000, dense: 4095, wide: 127, ram: 1023 } as Record<string, number>)[shape] ?? 255;
// Let all eleven read mux levels settle between successive addresses.
const period = shape === 'ram' ? 128 : shape === 'sparse' ? 8192 : shape === 'dense' ? 2 : 16;
const start = performance.now();
const sim = new Simulation(design, { period, end }, backend === 'ts' || backend === 'rust' ? backend : 'auto');
const setupMs = performance.now() - start;
const accelerated = sim.acceleratedCells;
const tiny = shape === 'counter' || shape === 'sparse';
assert.equal(accelerated > 0, backend !== 'ts' && !(backend === 'auto' && tiny));
if (shape === 'dense') sim.setDelays({ $add: 0, $dff: 0 });
const inputs = design.signals.filter(s => s.editable && !s.clock);
const data = inputs.find(s => s.name === 'd')!;
for (let t = 0; t <= end; t += period) {
  const cycle = t / period;
  for (const s of inputs) {
    let number = cycle * 109 + 17;
    if (s.name === 'we') number = shape === 'ram' ? Number(cycle < 4) : 1 << (cycle % s.width);
    if (s.name === 'addr') number = (shape === 'ram' ? cycle % 4 : cycle) * 37 + 3;
    const value: Vector = Array.from({ length: s.width }, (_, i) => (number >>> (i % 32)) & 1 ? '1' : '0');
    sim.edit(s.id, t, value, 'end');
  }
}
// Sample every bit's complete change history outside the timing windows.
function digest() {
  const hash = createHash('sha256');
  for (let bit = 0; bit < design.bitCount; bit++) hash.update(JSON.stringify(sim.wave([bit], 0, end)));
  return hash.digest('hex');
}
const before = performance.now();
sim.advance(end);
const advanceMs = performance.now() - before;
const peakKiB = process.resourceUsage().maxRSS;
function checkRam(edited: boolean) {
  if (shape !== 'ram') return;
  const output = design.signals.find(s => s.name === 'q')!;
  for (let i = 0; i < 8; i++) {
    const expected = edited && i % 4 === 3 ? 'xxxxxxxx' : ((i % 4 * 109 + 17) & 255).toString(2).padStart(8, '0');
    assert.equal(sim.value(output.bits!, (i + 1) * period - 1).reverse().join(''), expected, 'RAM cycle ' + i);
  }
}
checkRam(false);
const original = digest();
const rewind = performance.now();
sim.edit(data.id, shape === 'ram' ? 3 * period : Math.floor(end * 0.65), Array(data.width).fill('x'), 'period');
sim.advance(end);
const replayMs = performance.now() - rewind;
checkRam(true);
const edited = digest();
assert.notEqual(original, edited);
const round = (n: number) => Math.round(n * 100) / 100;
writeFileSync(file, JSON.stringify({ cells: design.cells.length, bits: design.bitCount, ticks: end + 1, accelerated,
  setupMs: round(setupMs), advanceMs: round(advanceMs), totalMs: round(setupMs + advanceMs),
  replayMs: round(replayMs), peakKiB, original, edited }));
