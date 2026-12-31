import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import { join } from 'node:path';
import electron from 'electron';
import { build } from 'esbuild';
import { routingDefines } from './routing.mjs';

const args = process.argv.slice(2);
const runs = Number(args.find(arg => !arg.startsWith('--')) ?? 3);
const baseline = args.includes('--compare') ? JSON.parse(await readFile('test/rendering/baseline.json', 'utf8')) : undefined;
const inputs = ['1000', '10000', 'ram', '50000', '100000'];
const cases = args.find(arg => arg.startsWith('--cases='))?.slice(8).split(',') ?? inputs;
if (!Number.isSafeInteger(runs) || runs < 1 || cases.some(c => !inputs.includes(c)))
  throw Error('Expected a positive run count and optional --cases=1000,10000,ram,50000,100000');
const flags = args.filter(arg => ['--no-sandbox', '--disable-gpu'].includes(arg));
const report = { platform: process.platform, cpu: cpus()[0]?.model, flags, samples: [], medians: [] };
const save = () => writeFile('output/rendering.json', JSON.stringify(report, null, 2) + '\n');
function median(values) {
  values.sort((a, b) => a - b);
  return (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) / 2;
}

await mkdir('output', { recursive: true });
await mkdir('.test-output', { recursive: true });
const dir = await mkdtemp('.test-output/rendering-');
try {
  if (cases.includes('ram')) {
    const root = process.env.VERILOG_IDE_TOOLCHAIN;
    const yosys = root ? join(root, 'bin', process.platform === 'win32' ? 'yosys.exe' : 'yosys') : 'yosys';
    execFileSync(yosys, ['-q', '-m', 'slang', '-p',
      'read_slang test/layout/ram.sv; hierarchy -auto-top; proc; memory_map; opt -keepdc; write_json ' + dir + '/ram.json'],
      { stdio: 'inherit' });
    report.yosys = JSON.parse(await readFile(join(dir, 'ram.json'), 'utf8')).creator;
  }
  await build({
    entryPoints: { renderer: 'test/rendering/renderer.ts', 'layout-worker': 'src/layout-worker.ts' },
    bundle: true, platform: 'browser', target: 'chrome130', format: 'iife', outdir: dir,
    define: routingDefines('rust', 'rust'),
  });
  for (const input of cases) {
    const group = [];
    for (let trial = 1; trial <= runs; trial++) {
      console.log('Rendering', input, trial + '/' + runs);
      await rm(join(dir, 'result.json'), { force: true });
      execFileSync(electron, [...flags, 'test/rendering/electron.cjs', dir, input], { stdio: 'inherit', timeout: 300_000 });
      const sample = JSON.parse(await readFile(join(dir, 'result.json'), 'utf8'));
      const { environment, ...metrics } = sample;
      if (trial === 1) await copyFile(join(dir, 'diagram.png'), 'output/rendering-' + input + '.png');
      report.environment = environment;
      if (trial === 1) await copyFile(join(dir, 'detail.png'), 'output/rendering-' + input + '-detail.png');
      const reference = baseline ? baseline.samples.find(s => s.input === input) : group[0];
      if (baseline && !reference) throw Error('Missing rendering baseline for ' + input);
      if (reference && ['cells', 'parts', 'wires', 'dots', 'geometry'].some(key => metrics[key] !== reference[key]))
        throw Error('Inconsistent diagram for ' + input);
      group.push(metrics);
      report.samples.push({ input, trial, ...metrics });
      await save();
      console.log(metrics.firstMs, 'ms to capture,', metrics.peakMiB, 'MiB peak,', metrics.nodes, 'SVG nodes');
    }
    const row = { input };
    for (const [key, value] of Object.entries(group[0])) {
      if (typeof value === 'number') row[key] = median(group.map(s => s[key]));
    }
    report.medians.push(row);
    await save();
  }
  console.table(report.medians, ['input', 'firstMs', 'nodes', 'peakMiB', 'panFps', 'zoomFps', 'denseVisibleMs']);
} finally {
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
}
