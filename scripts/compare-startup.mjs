import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Compare each API against itself. Stop at the first visible diagram so
// subsequent interactions and shader readbacks cannot inflate peak memory.
export async function compareStartup({ electron, cases, runs, dir, flags, report, output }) {
  for (const input of cases) {
    let reference;
    for (const backend of ['webgl2', 'webgpu']) {
      const group = [];
      for (let trial = 1; trial <= runs; trial++) {
        for (const compact of trial % 2 ? [false, true] : [true, false]) {
          console.log('Startup', input, backend, trial, compact ? 'compact' : 'optimized');
          execFileSync(electron, [...flags, 'test/rendering/electron.cjs', '--startup-only', '--optimized',
            ...(compact ? ['--compact'] : []), ...(report.mode === 'swiftshader' ? ['--swiftshader'] : []),
            backend, dir, input], { stdio: 'inherit', timeout: 300_000 });
          const data = JSON.parse(await readFile(join(dir, 'startup.json'), 'utf8'));
          const pixels = await readFile(join(dir, 'startup.bgra'));
          reference ??= pixels;
          if (!pixels.equals(reference)) throw Error('First frame differs for ' + input);
          if (!data.adapter || data.software !== (report.mode === 'swiftshader') ||
              (group.length && (data.adapter !== group[0].adapter || data.commandBytes !== group[0].commandBytes)))
            throw Error('Startup comparison changed device or geometry');
          const sample = { input, backend, trial, compact, ...data };
          group.push(sample);
          report.samples.push(sample);
        }
      }
      for (const compact of [false, true]) {
        const rows = group.filter(d => d.compact === compact);
        const row = { input, backend, compact };
        for (const key of ['firstMs', 'workerMs', 'svgMs', 'encodeMs', 'firstMiB', 'peakMiB']) {
          const values = rows.map(d => d[key]).sort((a,b) => a - b);
          row[key] = (values[Math.floor((runs - 1) / 2)] + values[Math.floor(runs / 2)]) / 2;
        }
        report.medians.push(row);
      }
      await writeFile(output + '-startup.json', JSON.stringify(report, null, 2) + '\n');
    }
  }
  console.table(report.medians);
}
