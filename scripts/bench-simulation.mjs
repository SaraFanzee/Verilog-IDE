import { execFile, execFileSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { simulationDefines } from './routing.mjs';

const schedule = process.argv.includes('--schedule');
const runs = Number(process.argv.slice(2).find(a => !a.startsWith('--')) ?? 3);
const baseline = 'dc61452ea253fb6c55aacee1f60ec2576fd52aaa';
const backends = schedule ? ['stage4', 'auto'] : ['ts', 'rust'];
if (!Number.isSafeInteger(runs) || runs < 1) throw new Error('Expected a positive run count');
const base = '.test-output/simulation-' + process.pid;
const ram = base + '.ram.json', bundle = base + '.cjs', file = base + '.json';
const previous = base + '-previous.cjs';
const root = process.env.VERILOG_IDE_TOOLCHAIN;
const yosys = root ? join(root, 'bin', process.platform === 'win32' ? 'yosys.exe' : 'yosys') : 'yosys';
const samples = [], medians = [];
await mkdir('.test-output', { recursive: true });
try {
  execFileSync(yosys, ['-q', '-m', 'slang', '-p',
    'read_slang test/layout/ram.sv; hierarchy -auto-top; proc; memory_map; opt -keepdc; write_json ' + ram],
    { stdio: 'inherit' });
  const options = { define: simulationDefines('rust'), entryPoints: ['test/simulation/run.ts'],
    bundle: true, packages: 'external', platform: 'node' };
  await build({ ...options, outfile: bundle });
  const shapes = ['counter', 'gates', 'wide', 'registers', 'ram'];
  if (schedule) {
    // Both versions share the harness, Wasm and synthesized netlist.
    const files = new Map();
    for (const name of ['simulation.ts', 'cells.ts']) {
      const { stdout } = await promisify(execFile)('git', ['show', baseline + ':src/' + name]);
      files.set(name, stdout);
    }
    await build({ ...options, outfile: previous, plugins: [{
      name: 'stage4',
      setup(ctx) {
        ctx.onLoad({ filter: /[\\/]src[\\/](simulation|cells)\.ts$/ }, args => {
          const name = basename(args.path);
          const contents = files.get(name);
          files.delete(name);
          return { contents, loader: 'ts', resolveDir: dirname(args.path) };
        });
      },
    }] });
    if (files.size) throw Error('Failed to load stage 4 sources');
    shapes.splice(1, 0, 'sparse', 'dense');
  }
  for (const shape of shapes) {
    let reference;
    for (let trial = 1; trial <= runs; trial++) {
      for (const backend of trial % 2 ? backends : backends.toReversed()) {
        execFileSync(process.execPath, [backend === 'stage4' ? previous : bundle, shape, backend, file, ram], { stdio: 'inherit', timeout: 300_000 });
        const result = JSON.parse(await readFile(file, 'utf8'));
        reference ??= result;
        if (result.original !== reference.original || result.edited !== reference.edited)
          throw Error('Waveform mismatch for ' + shape + ' ' + backend + ' trial ' + trial);
        samples.push({ shape, backend, trial, ...result });
        console.log(shape, backend, trial, result.accelerated, '/', result.cells, 'cells in Rust,', result.totalMs, 'ms');
      }
    }
    for (const backend of backends) {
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
  const report = { baseline: schedule ? baseline : undefined, node: process.version, platform: process.platform, arch: process.arch,
    yosys: JSON.parse(await readFile(ram, 'utf8')).creator, samples, medians };
  await writeFile(schedule ? 'output/scheduling.json' : 'output/simulation.json', JSON.stringify(report, null, 2) + '\n');
} finally {
  for (const path of [file, bundle, previous, ram]) await rm(path, { force: true });
}
