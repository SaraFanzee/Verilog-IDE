const assert = require('node:assert/strict');
const { mkdirSync, writeFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, net, protocol } = require('electron');

const dir = resolve(process.argv.at(-2));
const input = process.argv.at(-1);
const backend = process.argv.at(-3);
const profile = join(dir, 'profile-' + process.pid);
mkdirSync(profile);
app.setPath('userData', profile);
protocol.registerSchemesAsPrivileged([{ scheme: 'verilog-ide', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

app.whenReady().then(async () => {
  protocol.handle('verilog-ide', request => {
    const url = new URL(request.url);
    if (url.hostname !== 'workbench') return new Response(null, { status: 404 });
    if (url.pathname === '/index.html') return new Response(`<!doctype html><meta charset="utf-8">
      <link rel="stylesheet" href="renderer.css">
      <div hidden><span id="legend"></span><div id="logic-colors"></div><div id="part-colors"></div>
      <div id="canvas-colors"></div><button id="colors"></button><dialog id="color-dialog"></dialog></div>
      <div id="schematic"></div><script src="renderer.js"></script>`, { headers: { 'Content-Type': 'text/html' } });
    if (!['/renderer.js', '/renderer.css', '/layout-worker.js', '/ram.json'].includes(url.pathname))
      return new Response(null, { status: 404 });
    return net.fetch(pathToFileURL(join(dir, url.pathname.slice(1))).href);
  });
  const win = new BrowserWindow({ width: 1200, height: 720, useContentSize: true, frame: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false } });
  const wc = win.webContents;
  wc.on('render-process-gone', (_, details) => { console.error(details); app.exit(1); });
  const errors = [];
  wc.on('console-message', details => {
    if (details.level === 'error') errors.push(details.message);
  });
  const comparison = process.argv.includes('--gpu-comparison');
  const query = new URLSearchParams({ backend });
  if (process.argv.includes('--compact')) query.set('compact', '1');
  if (process.argv.includes('--optimized')) query.set('optimized', '1');
  if (comparison) query.set('comparison', '1');
  if (process.argv.includes('--swiftshader')) query.set('software', '1');
  await win.loadURL('verilog-ide://workbench/index.html?' + query);
  win.focus();
  const run = script => wc.executeJavaScript('bench.' + script).catch(error => { throw Error(script + ' ' + error.message); });
  let gpuProcessPeakMiB = 0;
  const memory = () => {
    const metrics = app.getAppMetrics();
    for (const p of metrics) if (p.type === 'GPU')
      gpuProcessPeakMiB = Math.max(gpuProcessPeakMiB, p.memory.workingSetSize / 1024);
    return metrics.find(p => p.pid === wc.getOSProcessId()).memory.workingSetSize / 1024;
  };
  await run('prepare(' + JSON.stringify(input) + ')');
  const empty = (await wc.capturePage()).toBitmap();
  const initialMiB = memory();
  let peak = initialMiB;
  const poll = setInterval(() => {
    peak = Math.max(peak, memory());
    if (peak > 6912) { console.error('Renderer exceeded 6.75 GiB'); app.exit(1); }
  }, 100);
  // Two animation callbacks may still leave the previous frame in the
  // compositor. Exclude the small "layout running" message from detection.
  async function capture(previous, start, high) {
    for (let attempts = 1; attempts <= 300; attempts++) {
      const image = await wc.capturePage();
      const ms = performance.now() - start;
      const pixels = image.toBitmap();
      assert.equal(pixels.length, previous.length);
      let changed = 0, colored = 0;
      // NativeImage uses BGRA on these platforms. Allow antialiasing of
      // blue low and green high wires, rejecting blank or stale frames.
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels.readUInt32LE(i) === previous.readUInt32LE(i)) continue;
        changed++;
        const b = pixels[i], g = pixels[i + 1], r = pixels[i + 2];
        if (high ? g > b + 2 && g > r + 20 : b > g && b > r + 28 && g > r + 14) colored++;
      }
      if (changed >= 5000 && colored >= 1000) return { image, ms, changed, colored, attempts };
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw Error('No visible diagram change');
  }
  // The compositor can still return the overview after two callbacks.
  // Wait for the light text of the full-size labels (#e6eef4 in the theme).
  async function captureDetail() {
    let previous;
    for (let attempt = 0; attempt < 60; attempt++) {
      const image = await wc.capturePage();
      const pixels = image.toBitmap();
      let text = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        const b = pixels[i], g = pixels[i + 1], r = pixels[i + 2];
        if (r > 200 && r < g && g < b && ++text >= 200) {
          if (previous?.equals(pixels)) return image;
          previous = pixels;
          break;
        }
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw Error('Missing full-size schematic labels in screenshot');
  }
  const start = performance.now();
  const timing = await run('show()');
  const { image, ms: firstMs, changed, colored, attempts: captures } = await capture(empty, start, false);
  const firstMiB = memory();
  console.log('First view', Math.round(firstMs), 'ms', Math.round(firstMiB), 'MiB', timing);
  const environment = { electron: process.versions.electron, chrome: process.versions.chrome,
    size: image.getSize(), gpu: app.getGPUFeatureStatus().gpu_compositing };
  if (process.argv.includes('--startup-only')) {
    clearInterval(poll);
    assert.deepEqual(errors, []);
    writeFileSync(join(dir, 'startup.bgra'), image.toBitmap());
    writeFileSync(join(dir, 'startup.json'), JSON.stringify({ environment, ...timing,
      firstMs, firstMiB, initialMiB, peakMiB: Math.max(peak, firstMiB), captures, lowPixels: colored },
      (_, v) => typeof v === 'number' ? +v.toFixed(2) : v));
    app.quit();
    return;
  }
  const signals = await run('signals()');
  const beforeRefresh = image.toBitmap();
  const denseStart = performance.now();
  const dense = await run('dense()');
  const refreshed = await capture(beforeRefresh, denseStart, true);
  console.log('Signal refresh', Math.round(refreshed.ms), 'ms', signals, dense);
  const send = (type, point) => wc.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
  const point = await run('target()');
  send('mouseMove', point);
  await run('settle()');
  const click = performance.now();
  send('mouseDown', point);
  send('mouseUp', point);
  await run('clicked()');
  const clickMs = performance.now() - click;
  send('mouseDown', point);
  await run('pressed()');
  const pan = await run('pan()');
  send('mouseUp', point);
  await run('released()');
  console.log('Click', Math.round(clickMs), 'ms, pan', pan.panFps.toFixed(2), 'fps', Math.round(memory()), 'MiB');
  const zoom = await run('zoom()');
  console.log('Zoom', zoom.zoomFps.toFixed(1), 'fps', Math.round(memory()), 'MiB');
  const peakMiB = Math.max(peak, firstMiB, memory());
  const incremental = process.argv.includes('--replay');
  const replay = incremental ? await run('replay()') : {};
  if (comparison) {
    // End-to-end sample includes two settling callbacks, IPC and a compositor
    // capture. It does not imply all 12 intermediate frames were displayed.
    const last = await wc.capturePage();
    assert(!last.isEmpty());
    replay.replayCaptureMs = await run('finishReplay()');
  }
  const replayPeakMiB = Math.max(peak, peakMiB, memory());
  if (comparison) replay.gpuProcessPeakMiB = gpuProcessPeakMiB;
  const checks = await run('verify()');
  const detail = await run('detail()');
  // Pointer hover can settle one frame later in a fresh SVG tree. Keep
  // pinned selection, but exclude the moving cursor from pixel comparisons.
  const css = await wc.insertCSS('#schematic .wire-hit { pointer-events: none !important; }');
  await run('settle()');
  const detailImage = await captureDetail();
  await wc.removeInsertedCSS(css);
  await run('changeOffscreen()');
  send('mouseDown', { x: 600, y: 360 });
  const jump = await run('revealOutput()');
  send('mouseUp', { x: 600, y: 360 });
  await run('restore()');
  const audit = ['retained', 'webgl2', 'webgpu'].includes(backend) ? await run('audit()') : {};
  clearInterval(poll);
  assert.deepEqual(errors, []);
  const result = { environment, ...audit, ...timing, firstMs, initialMiB, firstMiB, peakMiB,
    ...(incremental && { ...replay, replayPeakMiB }),
    changed, captures, lowPixels: colored, highPixels: refreshed.colored, denseCaptures: refreshed.attempts,
    clickMs, ...pan, ...zoom, ...signals, ...dense, denseVisibleMs: refreshed.ms, ...checks, ...detail, ...jump };
  if (['svg', 'canvas', 'wasm', 'tiles', 'retained', 'webgl2', 'webgpu'].includes(backend)) {
    for (const [key, frame] of Object.entries({ initial: image, high: refreshed.image, detail: detailImage }))
      writeFileSync(join(dir, backend + '-' + key + '.bgra'), frame.toBitmap());
  }
  writeFileSync(join(dir, 'detail.png'), detailImage.toPNG());
  writeFileSync(join(dir, 'diagram.png'), image.toPNG());
  writeFileSync(join(dir, 'result.json'), JSON.stringify(result, (_, v) => typeof v === 'number' ? +v.toFixed(2) : v));
  app.quit();
}).catch(error => { console.error(error); app.exit(1); });
