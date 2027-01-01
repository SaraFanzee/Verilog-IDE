import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';

// Inline the portable module so the file:// worker needs no fetch, filesystem
// access or native Node addon. A reference build can omit Rust entirely.
export function routingDefines(backend = process.env.ROUTING_BACKEND || 'rust', placement = process.env.PLACEMENT_BACKEND || 'rust') {
  if (!['rust', 'legacy'].includes(placement)) throw new Error('PLACEMENT_BACKEND must be rust or legacy');
  if (backend === 'ts') return { __RUST_PLACEMENT__: 'false', __ROUTING_WASM__: '""' };
  if (backend !== 'rust') throw new Error('ROUTING_BACKEND must be rust or ts');
  return { __RUST_PLACEMENT__: String(placement === 'rust'), __ROUTING_WASM__: inlineWasm('lib') };
}

export function simulationDefines(backend = process.env.SIMULATION_BACKEND || process.env.ROUTING_BACKEND || 'rust') {
  if (!['ts', 'rust'].includes(backend)) throw new Error('SIMULATION_BACKEND must be rust or ts');
  return { __SIMULATION_WASM__: backend === 'ts' ? '""' : inlineWasm('simulation') };
}

export function inlineWasm(name) {
  mkdirSync('.test-output', { recursive: true });
  const wasm = '.test-output/' + name + '-' + process.pid + '.wasm';
  try {
    execFileSync('rustc', ['--edition', '2021', '--crate-type', 'cdylib', '--target', 'wasm32-unknown-unknown',
      '-O', '-C', 'strip=symbols', 'rust/' + name + '.rs', '-o', wasm], { stdio: 'inherit' });
    return JSON.stringify(readFileSync(wasm).toString('base64'));
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Install Rust with wasm32-unknown-unknown or set ROUTING_BACKEND=ts.');
    throw error;
  } finally {
    rmSync(wasm, { force: true });
  }
}
