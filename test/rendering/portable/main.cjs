const { app, BrowserWindow, dialog, shell } = require('electron');
const { spawn } = require('node:child_process');
const { join } = require('node:path');
const { createWriteStream, mkdirSync, mkdtempSync } = require('node:fs');
const { createInterface } = require('node:readline');

if (process.argv.includes('--benchmark-sample')) {
  require('./test/rendering/electron.cjs');
} else {
  app.whenReady().then(launch).catch(error => {
    dialog.showErrorBox('电路图测试无法启动', error.message);
    app.exit(1);
  });
}

async function launch() {
  const single = process.argv.includes('--ram') ? 'ram' : process.argv.includes('--quick') ? '1000' : undefined;
  const runs = process.argv.includes('--repeat') ? 3 : 1;
  const total = (single ? 1 : 5) * 4 * runs;
  const folder = app.getPath('downloads');
  mkdirSync(folder, { recursive: true });
  const dir = mkdtempSync(join(folder, 'Verilog-IDE-Benchmark-'));
  const log = createWriteStream(join(dir, 'benchmark.log'));
  const win = new BrowserWindow({ width: 540, height: 280, resizable: false, autoHideMenuBar: true,
    webPreferences: { nodeIntegration: false, sandbox: true, contextIsolation: true } });
  await win.loadFile(join(__dirname, 'progress.html'));
  const args = [join(__dirname, 'run.mjs'), String(runs), '--compact', '--include-svg'];
  if (single) args.push('--cases=' + single);
  const child = spawn(process.execPath, args, { cwd: dir, windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let step = 0;
  let issue = '';
  win.on('closed', () => { if (child.exitCode === null) child.kill(); });
  child.on('error', error => { issue = error.message; });
  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on('line', line => {
      log.write(line + '\n');
      if (/^Error:/.test(line) && !issue) issue = line.slice(7);
      const match = /^Rendering (\w+) (\d+\/\d+) (\w+)$/.exec(line);
      if (!match || win.isDestroyed()) return;
      const [, id, trial, backend] = match;
      const name = { retained: 'Canvas 2D', svg: 'SVG', webgl2: 'WebGL2', webgpu: 'WebGPU' }[backend];
      const size = id === 'ram' ? 'RAM · 37,012' : Number(id).toLocaleString('en-US');
      const status = ++step + ' / ' + total + '　' + size + ' 元件　' + name + '　轮次 ' + trial;
      win.setProgressBar((step - 1) / total);
      win.webContents.executeJavaScript('document.getElementById("status").textContent=' + JSON.stringify(status));
    });
  }
  child.on('close', async code => {
    log.end();
    if (win.isDestroyed()) return;
    win.setProgressBar(-1);
    const ok = code === 0;
    const hint = /^Inconsistent (cells|parts|wires|dots|geometry) for /.test(issue)
      ? '电路布局与基准不一致。请保留 benchmark.log 中的预期值和实测值。'
      : /WebGL|WebGPU|adapter|GPU backend/i.test(issue) ? '请检查 WebGL2、WebGPU 和显卡驱动。' : '';
    const result = await dialog.showMessageBox(win, {
      type: ok ? 'info' : 'error',
      message: ok ? '测试完成，结果已保存到下载目录' : '测试未完成，请查看 benchmark.log',
      detail: ok ? '可分享 output 目录中的 compact-gpu.json。结果仅保存在本机。\n' + dir
        : [issue || '子进程退出码 ' + code, hint, dir].filter(Boolean).join('\n'),
      buttons: ok ? ['查看报告', '打开目录', '退出'] : ['打开目录', '退出'],
    });
    if (ok && result.response === 0) await shell.openPath(join(dir, 'output', 'compact-gpu-report.html'));
    else if (result.response === Number(ok)) await shell.openPath(dir);
    app.quit();
  });
}
