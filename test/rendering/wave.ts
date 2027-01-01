import { Simulation } from '../../src/simulation';
import type { Design, Logic } from '../../src/design';

// Drive the actual compiled design over three cycles. Register banks see
// clock/data fanout and lower activity select edges. RAM writes alternate
// between addresses. Zero delays isolate logic transitions from timing.
export async function waveform(design: Design) {
  const end = 12;
  const sim = new Simulation(design, { period: 4, end }, 'rust');
  sim.setDelays(Object.fromEntries([...new Set(design.cells.map(c => c.type))].map(type => [type, 0])));
  if (!design.signals.some(s => s.clock)) throw Error('Expected a clock');
  for (const s of design.signals) {
    if (!s.editable || s.clock) continue;
    for (let time = 0; time < end; time++) {
      const cycle = Math.floor(time / 4);
      const word = s.name === 'we' ? 1 : s.name === 'addr' ? cycle % 2
        : s.name === 'd' ? [0x55, 0xaa, 0x33][cycle] : s.name === 's2' ? time % 2 : 0;
      sim.edit(s.id, time, Array.from({ length: s.width }, (_, bit): Logic => (word >> bit) & 1 ? '1' : '0'), 'end');
    }
  }
  sim.advance(end);
  const frames = Array.from({ length: end + 1 }, (_, t) => sim.valuesAt(t));
  const q = design.signals.find(s => s.name === 'q')!;
  const output = frames.map(v => q.bits!.map(b => typeof b === 'number' ? v[b] : b).join(''));
  if (new Set(output).size < 2) throw Error('Static output during waveform replay');
  const changes = frames.slice(1).map((frame, i) =>
    frame.reduce((n, bit, j) => n + Number(bit !== frames[i][j]), 0));
  const bytes = new TextEncoder().encode(frames.map(v => v.join('')).join('\n'));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const waveHash = Array.from(digest, x => x.toString(16).padStart(2, '0')).join('');
  return { frames, changes, output, waveHash };
}
