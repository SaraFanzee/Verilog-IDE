import { routingDefines } from './routing.mjs';
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cpus } from 'node:os';

const runs = Number(process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 3);
if (!Number.isSafeInteger(runs) || runs < 1) throw new Error('Expected a positive run count');
const kernels = process.argv.includes('--kernels');
const placement = process.argv.includes('--placement');
const compare = process.argv.includes('--compare');
if (placement && (kernels || compare)) throw new Error('Run --placement separately from routing comparisons');
const circuits = kernels ? [['detour', 7, 'grid'], ['bank', 1000, 'optimize']] : [
  ['bank', 32], ['bank', 1000], ['bank', 1000, 'iterative'], ['bank', 10000],
  ['bank', 50000], ['bank', 100000], ['chain', 20000],
];
// The iterative control bypasses placement.
const cases = circuits.filter(([, , mode]) => !placement || mode !== 'iterative');
const backends = placement ? ['legacy', 'rust'] : compare ? ['ts', 'rust'] : [process.env.ROUTING_BACKEND || 'rust'];
const bundle = name => '.test-output/layout-' + process.pid + '-' + name + '.cjs';
const file = '.test-output/layout-' + process.pid + '.json';
const report = { node: process.version, platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model, samples: [] };
const summary = [];
const median = values => {
  values.sort((a, b) => a - b);
  return (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) / 2;
};

const ram = file + '.ram.json';
try {
  if (placement) {
    const root = process.env.VERILOG_IDE_TOOLCHAIN;
    const yosys = root ? join(root, 'bin', process.platform === 'win32' ? 'yosys.exe' : 'yosys') : 'yosys';
    execFileSync(yosys, ['-q', '-m', 'slang', '-p',
      'read_slang test/layout/ram.sv; hierarchy -auto-top; proc; memory_map; opt -keepdc; write_json ' + ram],
      { stdio: 'inherit' });
    const design = JSON.parse(await readFile(ram, 'utf8'));
    cases.push(['ram', Object.keys(design.modules.top.cells).length]);
    report.yosys = design.creator;
  }
  for (const backend of backends) {
    const define = placement ? routingDefines('rust', backend)
      : compare ? routingDefines(backend, 'legacy') : routingDefines(backend);
    await build({ define, entryPoints: ['test/layout/run.ts'], outfile: bundle(backend),
      bundle: true, packages: 'external', platform: 'node' });
  }
  for (const [shape, size, mode = 'default'] of cases) {
    const samples = [];
    for (let trial = 1; trial <= runs; trial++) {
      for (const backend of trial % 2 ? backends : [...backends].reverse()) {
        execFileSync(process.execPath, [bundle(backend), shape, String(size), mode, file, ram], {
          timeout: 300_000, stdio: 'inherit',
        });
        const result = JSON.parse(await readFile(file, 'utf8'));
        await rm(file);
        console.log(shape, size, mode, backend, trial + '/' + runs, result.ms + 'ms', result.pins + ' pins OK');
        const sample = { shape, size, mode, backend, trial, ...result };
        samples.push(sample);
        report.samples.push(sample);
      }
    }
    const identical = samples.every(s => s.geometry === samples[0].geometry);
    if (placement && samples.some(s => ['boxes', 'nets', 'pins'].some(key => s[key] !== samples[0][key])))
      throw new Error('Placement changed the netlist size');
    if (!placement && !identical) console.warn('Geometry varies:', shape, size, mode);
    for (const backend of backends) {
      const row = { shape, size, mode, backend, identical };
      const group = samples.filter(s => s.backend === backend);
      for (const field of ['ms', 'peakKiB', 'boxes', 'nets', 'pins', 'length', 'bends', 'crossings', 'width', 'height', 'area'])
        row[field] = median(group.map(s => s[field]));
      summary.push(row);
    }
  }
  console.table(summary);
  await mkdir('output', { recursive: true });
  const output = placement ? 'output/placement-comparison.json' : kernels ? 'output/kernel-comparison.json' : compare ? 'output/layout-comparison.json' : 'output/layout.json';
  await writeFile(output, JSON.stringify({ ...report, medians: summary }, null, 2) + '\n');
  if (compare && summary.some(row => !row.identical)) process.exitCode = 1;
} finally {
  for (const backend of backends) await rm(bundle(backend), { force: true });
  await rm(file, { force: true });
  await rm(ram, { force: true });
}
