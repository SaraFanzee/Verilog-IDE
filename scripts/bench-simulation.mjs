import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { build } from 'esbuild';
import { simulationDefines } from './routing.mjs';

const runs = Number(process.argv[2] ?? 3);
if (!Number.isSafeInteger(runs) || runs < 1) throw new Error('Expected a positive run count');
const base = '.test-output/simulation-' + process.pid;
const ram = base + '.ram.json', bundle = base + '.cjs', file = base + '.json';
const root = process.env.VERILOG_IDE_TOOLCHAIN;
const yosys = root ? join(root, 'bin', process.platform === 'win32' ? 'yosys.exe' : 'yosys') : 'yosys';
const samples = [], medians = [];
await mkdir('.test-output', { recursive: true });
try {
  execFileSync(yosys, ['-q', '-m', 'slang', '-p',
    'read_slang test/layout/ram.sv; hierarchy -auto-top; proc; memory_map; opt -keepdc; write_json ' + ram],
    { stdio: 'inherit' });
  await build({ define: simulationDefines('rust'), entryPoints: ['test/simulation/run.ts'], outfile: bundle,
    bundle: true, packages: 'external', platform: 'node' });
  for (const shape of ['counter', 'gates', 'wide', 'registers', 'ram']) {
    let reference;
    for (let trial = 1; trial <= runs; trial++) {
      for (const backend of trial % 2 ? ['ts', 'rust'] : ['rust', 'ts']) {
        execFileSync(process.execPath, [bundle, shape, backend, file, ram], { stdio: 'inherit', timeout: 300_000 });
        const result = JSON.parse(await readFile(file, 'utf8'));
        reference ??= result;
        if (result.original !== reference.original || result.edited !== reference.edited)
          throw Error('Waveform mismatch for ' + shape + ' ' + backend + ' trial ' + trial);
        samples.push({ shape, backend, trial, ...result });
        console.log(shape, backend, trial, result.accelerated, '/', result.cells, 'cells in Rust,', result.totalMs, 'ms');
      }
    }
    for (const backend of ['ts', 'rust']) {
      const group = samples.filter(s => s.shape === shape && s.backend === backend);
      const row = { shape, backend };
      for (const field of ['setupMs', 'advanceMs', 'totalMs', 'replayMs', 'peakKiB']) {
        const sorted = group.map(s => s[field]).sort((a, b) => a - b);
        row[field] = (sorted[Math.floor((runs - 1) / 2)] + sorted[Math.floor(runs / 2)]) / 2;
      }
      medians.push(row);
    }
  }
  console.table(medians);
  await mkdir('output', { recursive: true });
  const report = { node: process.version, platform: process.platform, arch: process.arch,
    yosys: JSON.parse(await readFile(ram, 'utf8')).creator, samples, medians };
  await writeFile('output/simulation.json', JSON.stringify(report, null, 2) + '\n');
} finally {
  for (const path of [file, bundle, ram]) await rm(path, { force: true });
}
