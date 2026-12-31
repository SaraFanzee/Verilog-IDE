import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { cpus } from 'node:os';

const runs = Number(process.argv[2] ?? 3);
if (!Number.isSafeInteger(runs) || runs < 1) throw new Error('Expected a positive run count');
const cases = [['bank', 32], ['bank', 1000], ['bank', 1000, 'iterative'], ['bank', 10000], ['bank', 50000], ['bank', 100000], ['chain', 20000]];
const bundle = '.test-output/layout-' + process.pid + '.cjs';
const report = { node: process.version, platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model, samples: [] };
const summary = [];
const median = values => {
  values.sort((a, b) => a - b);
  return (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) / 2;
};

try {
  await build({ entryPoints: ['test/layout/run.ts'], outfile: bundle, bundle: true, packages: 'external', platform: 'node' });
  for (const [shape, size, mode = 'default'] of cases) {
    const samples = [];
    for (let trial = 1; trial <= runs; trial++) {
      execFileSync(process.execPath, [bundle, shape, String(size), mode, bundle + '.json'], {
        encoding: 'utf8', timeout: 300_000, stdio: 'inherit',
      });
      const result = JSON.parse(await readFile(bundle + '.json', 'utf8'));
      await rm(bundle + '.json');
      console.log(shape, size, mode, trial + '/' + runs, result.ms + 'ms', result.pins + ' pins OK');
      samples.push(result);
      report.samples.push({ shape, size, mode, trial, ...result });
    }
    const row = { shape, size, mode };
    for (const field of Object.keys(samples[0])) row[field] = median(samples.map(s => s[field]));
    summary.push(row);
  }
  console.table(summary);
  await mkdir('output', { recursive: true });
  await writeFile('output/layout.json', JSON.stringify({ ...report, medians: summary }, null, 2) + '\n');
} finally {
  await rm(bundle, { force: true });
  await rm(bundle + '.json', { force: true });
}
