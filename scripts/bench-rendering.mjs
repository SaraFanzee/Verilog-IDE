import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import { join } from 'node:path';
import electron from 'electron';
import { build } from 'esbuild';
import { inlineWasm, routingDefines } from './routing.mjs';

const args = process.argv.slice(2);
const runs = Number(args.find(arg => !arg.startsWith('--')) ?? 3);
const optimized = args.includes('--optimized');
const gpu = optimized || args.includes('--gpu');
const software = args.includes('--swiftshader');
if (gpu && ['--retained', '--lines', '--incremental'].some(arg => args.includes(arg)))
  throw Error('Select one rendering comparison at a time');
if ((gpu && args.includes('--disable-gpu')) || (software && !gpu))
  throw Error('Use --gpu for hardware or --gpu --swiftshader for explicit software emulation');
const retained = !gpu && args.includes('--retained');
const incremental = gpu || retained || args.includes('--incremental');
const compareLines = incremental || args.includes('--lines');
const baseline = compareLines || args.includes('--compare')
  ? JSON.parse(await readFile(compareLines ? 'test/rendering/viewport.json' : 'test/rendering/baseline.json', 'utf8')) : undefined;
const priorReplay = gpu ? JSON.parse(await readFile('test/rendering/retained.json', 'utf8')).samples : undefined;
const backends = gpu ? ['retained', 'webgl2', 'webgpu']
  : retained ? ['svg', 'tiles', 'retained'] : incremental ? ['svg', 'wasm', 'tiles']
  : compareLines ? ['svg', 'canvas', 'wasm'] : ['default'];
const inputs = ['1000', '10000', 'ram', '50000', '100000'];
const cases = args.find(arg => arg.startsWith('--cases='))?.slice(8).split(',') ?? inputs;
if (!Number.isSafeInteger(runs) || runs < 1 || cases.some(c => !inputs.includes(c)))
  throw Error('Expected a positive run count and optional --cases=1000,10000,ram,50000,100000');
const flags = args.filter(arg => ['--no-sandbox', '--disable-gpu'].includes(arg));
// Keep SVG tile rasterization deterministic while SwiftShader renders both APIs.
if (software) flags.push('--disable-gpu-rasterization', '--use-angle=swiftshader', '--enable-features=Vulkan',
  '--use-vulkan=swiftshader', '--enable-unsafe-swiftshader', '--enable-unsafe-webgpu');
const report = { ...(gpu && { optimized, mode: software ? 'swiftshader' : 'hardware' }), platform: process.platform, cpu: cpus()[0]?.model, flags, samples: [], medians: [] };
const output = gpu ? 'output/' + (optimized ? 'optimized-' : '') + (software ? 'swiftshader' : 'gpu')
  : retained ? 'output/retained' : incremental ? 'output/incremental' : compareLines ? 'output/lines' : 'output/rendering';
const save = () => writeFile(output + '.json', JSON.stringify(report, null, 2) + '\n');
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
    define: { ...routingDefines('rust', 'rust'),
      __TILES_WASM__: incremental ? inlineWasm('tiles') : '""',
      __SIMULATION_WASM__: incremental ? inlineWasm('simulation') : '""',
      __OVERVIEW_WASM__: compareLines ? inlineWasm('overview') : '""' },
  });
  for (const input of cases) {
    for (let trial = 1; trial <= runs; trial++) {
      // Rotate process order so each backend runs first once per three trials.
      const round = [];
      for (let i = 0; i < backends.length; i++) {
        const backend = backends[(i + trial - 1) % backends.length];
        console.log('Rendering', input, trial + '/' + runs, backend);
        await rm(join(dir, 'result.json'), { force: true });
        execFileSync(electron, [...flags, 'test/rendering/electron.cjs', ...(incremental ? ['--replay'] : []),
          ...(optimized ? ['--optimized'] : []), ...(gpu ? ['--gpu-comparison'] : []), ...(software ? ['--swiftshader'] : []), backend, dir, input],
          { stdio: 'inherit', timeout: 300_000 });
        const { environment, ...metrics } = JSON.parse(await readFile(join(dir, 'result.json'), 'utf8'));
        if (gpu && metrics.waveHash !== priorReplay.find(s => s.input === input && s.backend === 'retained')?.waveHash)
          throw Error('Waveform differs from stage ten for ' + input);
        if (gpu && (metrics.auditChecks !== 19 || !(metrics.replayCaptureMs >= metrics.replayMs)))
          throw Error('Incomplete replay: ' + backend);
        if (gpu && backend !== 'retained') {
          if (metrics.software !== software || !metrics.adapter || metrics.shaderChecks !== (optimized ? 23 : 19) || metrics.maxError !== 0)
            throw Error('Unverified GPU backend: ' + backend);
          console.log(backend, metrics.adapter, 'shader checks', metrics.shaderChecks);
        }
        report.environment = environment;
        const reference = (baseline ?? report).samples.find(s => s.input === input);
        if (baseline && !reference) throw Error('Missing rendering baseline for ' + input);
        for (const key of ['cells', 'parts', 'wires', 'dots', 'geometry']) {
          if (reference && metrics[key] !== reference[key]) throw Error('Inconsistent ' + key + ' for ' + input);
        }
        if (trial === 1) {
          const prefix = output + '-' + input + (compareLines ? '-' + backend : '');
          await copyFile(join(dir, 'diagram.png'), prefix + '.png');
          await copyFile(join(dir, 'detail.png'), prefix + '-detail.png');
        }
        round.push({ input, trial, ...(compareLines && { backend }), ...metrics });
        console.log(metrics.firstMs, 'ms to capture,', metrics.peakMiB, 'MiB peak,', metrics.nodes, 'SVG nodes');
      }
      if (incremental && round.some(s => !s.waveHash || s.waveHash !== round[0].waveHash))
        throw Error('Inconsistent waveform for ' + input);
      if (optimized) {
        const shaders = round.filter(s => s.backend !== 'retained');
        for (const sample of shaders) {
          const [full, clip, again, last] = sample.blocks;
          if (sample.probeBit !== shaders[0].probeBit || !full.full || clip.full || again.full || !last.full ||
              !clip.pixels || clip.pixels >= full.pixels || !clip.bytes || clip.bytes > full.bytes ||
              clip.pixels !== again.pixels || clip.bytes !== again.bytes || full.pixels !== last.pixels ||
              full.bytes !== last.bytes || sample.blocks.some(b => b.times.length !== 3))
            throw Error('Inconsistent single-bit comparison for ' + input);
        }
      }
      if (compareLines) await compareImages(dir, round);
      report.samples.push(...round);
      await save();
    }
    for (const backend of backends) {
      const group = report.samples.filter(s => s.input === input && (!compareLines || s.backend === backend));
      const row = { input, ...(compareLines && { backend }) };
      for (const [key, value] of Object.entries(group[0])) {
        if (key !== 'trial' && typeof value === 'number') row[key] = median(group.map(s => s[key]));
      }
      report.medians.push(row);
    }
    await save();
  }
  if (report.samples.some(s => s.detailDelta)) throw Error('Inspect detail screenshot differences in output/');
  console.table(report.medians, ['input', 'backend', 'firstMs', 'nodes', 'peakMiB', 'panFps', 'zoomFps', 'denseVisibleMs']);
} finally {
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
}

// Compare actual composited frames after timing. Count a pixel once if
// any channel differs by at least 16 levels, and retain the mean error too.
async function compareImages(dir, round) {
  for (const key of ['initial', 'high', 'detail']) {
    const reference = gpu ? 'retained' : 'svg';
    const ref = await readFile(join(dir, reference + '-' + key + '.bgra'));
    const gl = gpu && await readFile(join(dir, 'webgl2-' + key + '.bgra'));
    const previous = retained && key !== 'detail' && await readFile(join(dir, 'tiles-' + key + '.bgra'));
    for (const sample of round) {
      if (sample.backend === reference) continue;
      const pixels = await readFile(join(dir, sample.backend + '-' + key + '.bgra'));
      if (pixels.length !== ref.length) throw Error('Screenshot size mismatch');
      if (gl && sample.backend === 'webgpu') sample[key + 'MatchesWebGL2'] = pixels.equals(gl);
      let delta = 0, changed = 0, priorDelta = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        const b = Math.abs(pixels[i] - ref[i]), g = Math.abs(pixels[i + 1] - ref[i + 1]), r = Math.abs(pixels[i + 2] - ref[i + 2]);
        delta += b + g + r;
        if (previous && sample.backend === 'retained') {
          for (let c = i; c < i + 3; c++) priorDelta += Math.abs(pixels[c] - previous[c]);
        }
        if (Math.max(b, g, r) >= 16) changed++;
      }
      sample[key + 'MAE'] = +(delta / (pixels.length / 4 * 3)).toFixed(4);
      if (previous && sample.backend === 'retained') sample[key + 'VsTilesMAE'] = +(priorDelta / (pixels.length / 4 * 3)).toFixed(5);
      if (key === 'detail') sample.detailDelta = delta;
      sample[key + 'DiffPct'] = +(changed * 400 / pixels.length).toFixed(4);
      if (key === 'detail' && delta) {
        const diff = output + '-' + sample.input + '-' + sample.trial + '-' + sample.backend;
        await writeFile(diff + '-ref.bgra', ref);
        await writeFile(diff + '-actual.bgra', pixels);
        console.warn('Detail mismatch', diff, delta, changed);
      }
    }
  }
}
