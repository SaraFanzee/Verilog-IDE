import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { build } from 'esbuild';
import { inlineWasm, routingDefines } from './routing.mjs';

// Shared by the development benchmark and the portable offline build.
export async function renderingBundle(dir, { ram, incremental, compareLines }) {
  if (ram) {
    const root = process.env.VERILOG_IDE_TOOLCHAIN;
    const yosys = root ? join(root, 'bin', process.platform === 'win32' ? 'yosys.exe' : 'yosys') : 'yosys';
    execFileSync(yosys, ['-q', '-m', 'slang', '-p',
      'read_slang test/layout/ram.sv; hierarchy -auto-top; proc; memory_map; opt -keepdc; write_json ' + dir.replaceAll('\\', '/') + '/ram.json'],
      { stdio: 'inherit' });
  }
  await build({
    entryPoints: { renderer: 'test/rendering/renderer.ts', 'layout-worker': 'src/layout-worker.ts' },
    bundle: true, platform: 'browser', target: 'chrome130', format: 'iife', outdir: dir,
    define: { ...routingDefines('rust', 'rust'),
      __TILES_WASM__: incremental ? inlineWasm('tiles') : '""',
      __SIMULATION_WASM__: incremental ? inlineWasm('simulation') : '""',
      __OVERVIEW_WASM__: compareLines ? inlineWasm('overview') : '""' },
  });
}
