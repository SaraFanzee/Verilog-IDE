// Package a self-contained Windows x64 benchmark. The unpacked app is
// also runnable with the development Electron for offline smoke tests.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, copyFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { renderingBundle } from './rendering-bundle.mjs';

const require = createRequire(import.meta.url);
const version = require('electron/package.json').version;
const file = 'electron-v' + version + '-win32-x64.zip';
const expected = require('electron/checksums.json')[file];
const zip = resolve('runtime', file);
const win = process.platform === 'win32';
const name = 'Verilog-IDE-Benchmark';
await mkdir('runtime', { recursive: true });
await mkdir('output', { recursive: true });
const staging = await mkdtemp('runtime/benchmark-');
const root = join(staging, name);
const app = join(root, 'resources', 'app');
const hash = async path => {
  const h = createHash('sha256');
  for await (const part of createReadStream(path)) h.update(part);
  return h.digest('hex');
};
try {
  try { await access(zip); } catch {
    execFileSync('curl', ['--fail', '--location', '--retry', '2', '-o', zip,
      'https://github.com/electron/electron/releases/download/v' + version + '/' + file], { stdio: 'inherit' });
  }
  if (!expected || await hash(zip) !== expected) throw Error('Electron ZIP checksum mismatch');
  await mkdir(root);
  if (win) execFileSync('tar.exe', ['-xf', zip, '-C', root]);
  else execFileSync('unzip', ['-q', zip, '-d', root]);
  await rename(join(root, 'electron.exe'), join(root, name + '.exe'));
  await rm(join(root, 'resources', 'default_app.asar'), { force: true });
  for (const folder of ['bundle', 'scripts', 'test/rendering'])
    await mkdir(join(app, folder), { recursive: true });
  await renderingBundle(join(app, 'bundle'), { ram: true, incremental: true, compareLines: true });
  await writeFile(join(app, 'package.json'), JSON.stringify({ name: 'verilog-ide-benchmark', version: '1.0.0', main: 'main.cjs' }));
  for (const asset of ['main.cjs', 'run.mjs', 'progress.html'])
    await copyFile(join('test/rendering/portable', asset), join(app, asset));
  for (const asset of ['scripts/bench-rendering.mjs', 'scripts/rendering-report.mjs', 'test/rendering/electron.cjs',
    'test/rendering/viewport.json', 'test/rendering/retained.json', 'test/rendering/swiftshader.json'])
    await copyFile(asset, join(app, asset));
  await copyFile('LICENSE', join(root, 'LICENSE-Verilog-IDE.txt'));
  await copyFile('test/rendering/portable/README.txt', join(root, 'README.txt'));
  await writeFile(join(root, 'RAM-only.cmd'), `@echo off\r\nstart "" "%~dp0${name}.exe" --ram\r\n`);
  const filename = name + '-win32-x64.zip';
  if (win) execFileSync('tar.exe', ['-a', '-cf', filename, name], { cwd: staging });
  else execFileSync('zip', ['-qr', filename, name], { cwd: staging });
  const archive = resolve('output', filename);
  await copyFile(join(staging, filename), archive);
  await writeFile(archive + '.sha256', await hash(archive) + '  ' + filename + '\n');
  console.log(archive);
} finally {
  await rm(staging, { recursive: true, force: true });
}
