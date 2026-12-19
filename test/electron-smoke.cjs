const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { mkdirSync, mkdtempSync } = require('node:fs');
const { mkdir, readFile, writeFile } = require('node:fs/promises');
const { basename, resolve } = require('node:path');
const { promisify } = require('node:util');
const { app, BrowserWindow, ipcMain, Menu } = require('electron');
const smokeData = resolve('.test-output');
mkdirSync(smokeData, { recursive: true });
app.setPath('userData', mkdtempSync(resolve(smokeData, 'electron-profile-')));
const synthesisModes = [];
const synthesisScripts = [];
const handle = ipcMain.handle;
ipcMain.handle = function (channel, handler) {
  if (channel !== 'hdl') return handle.call(this, channel, handler);
  return handle.call(this, channel, (event, sources, options, lint) => {
    if (!lint) { synthesisModes.push(options.mode); synthesisScripts.push(options.script); }
    return handler(event, sources, options, lint);
  });
};
require(process.env.VERILOG_IDE_SMOKE_MAIN || '../dist/main.cjs');

const timeout = setTimeout(() => { console.error('UI verification timed out'); app.exit(1); }, 90_000);

app.whenReady().then(async () => {
  ipcMain.handle = handle;
  const window = BrowserWindow.getAllWindows()[0];
  const { webContents } = window;
  webContents.setBackgroundThrottling(false);
  const errors = [];
  webContents.on('console-message', (details, level, message) => {
    errors.push(details.message ?? message ?? String(level));
  });
  webContents.debugger.attach('1.3');
  webContents.debugger.on('message', (_, method, params) => {
    if (method === 'Runtime.exceptionThrown') errors.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
    if (method === 'Log.entryAdded') errors.push(params.entry.text);
  });
  await webContents.debugger.sendCommand('Runtime.enable');
  await webContents.debugger.sendCommand('Log.enable');
  if (webContents.isLoading()) await new Promise(resolve => webContents.once('did-finish-load', resolve));
  const evaluate = expression => webContents.executeJavaScript(expression);
  const nextFrame = () => evaluate('new Promise(requestAnimationFrame)');
  const language = locale => evaluate(`
    document.getElementById('interface-language').click();
    document.querySelector(${JSON.stringify(`#language-options:popover-open button[value="${locale}"]`)}).click();
  `);
  const value = id => evaluate(`document.getElementById(${JSON.stringify(id)}).textContent`);
  // Collect both ends of each uninterrupted stroke, then work in symbol-local coordinates.
  const symbolPins = `
    const wireEnds = [];
    for (const wire of document.querySelectorAll('#schematic .schematic-wire')) {
      for (const path of wire.getAttribute('d').split('M ').slice(1)) {
        const points = path.trim().split(' L ').map(pair => pair.split(' ').map(Number));
        wireEnds.push([points[0], points[1], wire], [points.at(-1), points.at(-2), wire]);
      }
    }
    function symbolPins(part) {
      const { e, f } = part.transform.baseVal.getItem(0).matrix;
      const box = part.getBBox();
      const pins = [...part.querySelectorAll('.symbol-pin')].map(line => ({
        x: line.x2.baseVal.value, y: line.y2.baseVal.value,
        outerX: line.x1.baseVal.value, outerY: line.y1.baseVal.value, routed: false,
      }));
      for (const [[x, y], [outerX, outerY]] of wireEnds) {
        if (x - e < box.x - .01 || x - e > box.x + box.width + .01 ||
            y - f < box.y - .01 || y - f > box.y + box.height + .01) continue;
        pins.push({ x: x - e, y: y - f, outerX: outerX - e, outerY: outerY - f, routed: true });
      }
      return pins;
    }
  `;
  const checkWires = async name => {
    const metrics = await evaluate(`(() => {
      ${symbolPins}
      const svg = document.querySelector('#schematic svg');
      const tracks = new Map();
      const pins = new Set();
      const dimensions = new Map();
      for (const group of svg.querySelectorAll('.part')) {
        const type = group.querySelector(':scope > title').textContent.split(String.fromCharCode(10))[1];
        if (type && !group.classList.contains('bus-adapter')) {
          const body = group.querySelector('.schematic-node');
          const box = body.getBBox(), matrix = body.transform.baseVal.consolidate()?.matrix;
          const size = [box.width * (matrix?.a ?? 1), box.height * (matrix?.d ?? 1)].join(',');
          if (dimensions.has(type) && dimensions.get(type) !== size) throw Error('inconsistent size: ' + type);
          dimensions.set(type, size);
        }
        const m = group.transform.baseVal.getItem(0).matrix;
        const outlines = [...group.querySelectorAll('.schematic-node, .gate-detail')];
        const contacts = symbolPins(group);
        for (const pin of contacts) {
          if (!pin.routed) continue;
          const point = new DOMPoint(pin.x, pin.y);
          if (!outlines.some(shape => shape.isPointInStroke(point.matrixTransform(
              shape.transform.baseVal.consolidate()?.matrix.inverse() ?? new DOMMatrix())))) continue;
          if (contacts.some(other => !other.routed && Math.hypot(other.x - pin.x, other.y - pin.y) < .01 &&
              Math.sign(other.outerX - pin.x) === Math.sign(pin.outerX - pin.x))) throw Error('pin painted twice');
          pins.add([m.e + pin.x, m.f + pin.y].join(','));
        }
      }
      let bends = 0, length = 0;
      for (const wire of svg.querySelectorAll('.schematic-wire')) {
        let prior;
        const ends = new Map();
        const connected = new Map();
        const strokes = new Set();
        for (const [,command,x,y] of wire.getAttribute('d').matchAll(/([ML]) (-?[0-9.]+) (-?[0-9.]+)/g)) {
          const point = [+x, +y];
          if (command === 'M') {
            if (prior) strokes.add(prior.join(','));
            strokes.add(point.join(','));
          }
          if (command === 'L') {
            const h = prior[1] === point[1];
            if (!h && prior[0] !== point[0]) throw Error('diagonal wire');
            const axis = h ? 0 : 1;
            const track = (h ? 'h' : 'v') + point[1-axis];
            if (!tracks.has(track)) tracks.set(track, []);
            tracks.get(track).push([Math.min(prior[axis],point[axis]),Math.max(prior[axis],point[axis])]);
            length += Math.abs(prior[axis]-point[axis]);
            for (const p of [prior, point]) {
              const key = p.join(',');
              const list = ends.get(key) || [];
              list.push(axis);
              ends.set(key, list);
              if (!connected.has(key)) connected.set(key, []);
              connected.get(key).push((p === prior ? point : prior).join(','));
            }
          }
          prior = point;
        }
        strokes.add(prior.join(','));
        const joints = new Set([...wire.parentNode.querySelectorAll('.junction')].map(j=>j.getAttribute('cx')+','+j.getAttribute('cy')));
        for (const [key, axes] of ends) {
          if (axes.length === 1 && !pins.has(key)) throw Error('wire misses terminal at ' + key);
          if ((axes.length >= 3) !== joints.has(key)) throw Error('incorrect junction at ' + key);
          if (!joints.has(key) && axes.length === 2 && axes[0] !== axes[1]) {
            if (strokes.has(key)) throw Error('discontinuous elbow at ' + key);
            bends++;
          }
        }
        const seen = new Set([prior.join(',')]);
        for (const p of seen) for (const next of connected.get(p)) seen.add(next);
        if (seen.size !== ends.size) throw Error('disconnected network');
      }
      for (const spans of tracks.values()) {
        spans.sort((a,b)=>a[0]-b[0]);
        for (let i=1;i<spans.length;i++) if (spans[i][0]<spans[i-1][1]) throw Error('overlapping wire spans');
      }
      const bounds = svg.getBBox();
      return { bends, length, width:Math.round(bounds.width), height:Math.round(bounds.height) };
    })()`);
    console.log(name, metrics);
  };
  const click = id => evaluate(`document.getElementById(${JSON.stringify(id)}).click()`);
  const buildMode = async mode => {
    const tab = 'mode-' + mode;
    const selected = await evaluate(`document.getElementById('${tab}').getAttribute('aria-selected') === 'true'`);
    await click(selected ? 'synthesize' : tab);
  };
  const editField = (id, text) => evaluate(`(() => {
    const field = document.getElementById(${JSON.stringify(id)});
    field.value = ${JSON.stringify(text)};
    field.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const checkCircles = () => evaluate(`[...document.querySelectorAll('#schematic circle')].every(circle => {
    const r = circle.getBoundingClientRect();
    return r.width > 0 && Math.abs(r.width - r.height) < .01;
  })`);
  const waveClick = (time, row) => evaluate(`(() => {
    const wave = document.getElementById('wave');
    const rect = wave.getBoundingClientRect();
    const start = Number(document.getElementById('range-start').getAttribute('aria-valuenow'));
    const end = Number(document.getElementById('range-end').getAttribute('aria-valuenow'));
    const x = 1 + (wave.clientWidth - 2) * (${time} - start) / (end - start);
    const target = ${row} < 0 ? document.querySelector('.watch-heading') : document.querySelectorAll('.watch-row')[${row}];
    const box = target.getBoundingClientRect();
    wave.dispatchEvent(new MouseEvent('click', { clientX: Math.ceil(rect.left + x), clientY: box.top + box.height / 2, bubbles: true }));
  })()`);
  async function wait(expression, info) {
    for (let attempt = 0; attempt < 90; attempt++) {
      if (await evaluate(expression)) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error(info + ': ' + JSON.stringify({ status: await value('status'), lint: await value('lint-status'), tabs: await value('tabs'), preview: await value('preview'), log: (await value('log')).slice(-1000), errors,
      page: await evaluate("({ href: location.href, editor: !!document.querySelector('.monaco-editor'), desktop: typeof window.desktop, diagram: document.querySelector('#schematic').textContent.slice(0,120), visibility: document.visibilityState, rows: document.querySelectorAll('.watch-row').length })"),
    }));
  }
  const launchPath = process.argv.find((arg, index) => index >= 2 && /\.v$/i.test(arg));
  if (launchPath) {
    const activeTab = "document.querySelector('#tabs [aria-selected=true]')";
    const launchName = JSON.stringify(basename(launchPath));
    await wait(`${activeTab}?.textContent === ${launchName}`, 'file passed on the command line');
    assert.deepEqual(await evaluate("[...document.querySelectorAll('#tabs [role=tab]')].map(tab => tab.textContent)"), [basename(launchPath)]);
    const source = await readFile(launchPath, 'utf8');
    const moduleName = source.match(/\bmodule\s+(\w+)/)[1];
    await wait(`document.querySelector('.view-lines')?.textContent.includes(${JSON.stringify(moduleName)})`, 'editor shows file contents');
    const followup = 'second HDL source.v';
    const directory = app.getPath('userData');
    await writeFile(resolve(directory, followup), 'module opened_second; endmodule\n');
    const flags = process.argv.includes('--no-sandbox') ? ['--no-sandbox'] : [];
    await promisify(execFile)(process.execPath, [...flags, `--user-data-dir=${directory}`, resolve('.'), followup], { cwd: directory, timeout: 10000 });
    await wait(`${activeTab}?.textContent === ${JSON.stringify(followup)} && document.querySelector('.view-lines')?.textContent.includes('opened_second')`, 'file from a second process');
    assert.equal(await evaluate("document.querySelectorAll('#tabs [role=tab]').length"), 2);
    clearTimeout(timeout);
    console.log('OK launch argument opens the HDL source and a second launch opens another source in the same window');
    app.exit();
    return;
  }
  await wait("document.querySelector('.monaco-editor') && document.getElementById('lint-status').textContent.includes('语法通过')", 'live lint');
  assert.equal(await value('source-filename'), 'counter.sv');
  assert.equal(await value('source-module'), 'counter');
  assert(await evaluate("document.getElementById('lint-status').classList.contains('passed')"));
  await evaluate("window.initialSourceTab = document.querySelector('#tabs [role=tab]'); void 0");
  assert.deepEqual(await evaluate(`[...document.querySelectorAll(
    '#active-file, #file-name, #file-kind, #editor-layout, #editor-full, #editor-side, #editor-hide, #timing-toggle, #playback-settings, #playback-rate'
  )].map(node => node.id)`), [], 'retired title bar controls are removed');
  const waitLayout = mode => wait(`document.querySelector('#workspace[data-editor="${mode}"]:not([data-transitioning])')`, 'settled ' + mode + ' layout');
  const checkTransition = async (arrow, mode) => {
    const motion = await evaluate(`(async () => {
      document.getElementById('${arrow}').click();
      if (matchMedia('(prefers-reduced-motion: reduce)').matches) return null;
      await new Promise(requestAnimationFrame);
      const timing = selector => document.querySelector(selector).getAnimations().map(animation => {
        const { duration, delay, easing } = animation.effect.getTiming();
        return [duration, delay, easing, animation.startTime];
      });
      return {
        active: !!document.querySelector('#workspace[data-transitioning]'),
        panels: timing('.simulation-panels'), transport: timing('.transport'),
      };
    })()`);
    if (motion) {
      assert(motion.active, 'workspace marks the transition in progress');
      assert(motion.panels.some(([duration]) => duration === 210), 'simulation panels animate for 210 ms');
      assert.deepEqual(motion.transport, motion.panels, 'playback and simulation panels animate together');
    }
    await waitLayout(mode);
  };
  await checkTransition('editor-less', 'split');
  await click('show-parts');
  assert(await evaluate(`(() => {
    const heading = document.querySelector('.part-delay-heading').getBoundingClientRect();
    const zero = document.getElementById('zero-delays').getBoundingClientRect();
    const reset = document.getElementById('reset-delays').getBoundingClientRect();
    return heading.width > 0 && zero.bottom <= heading.top && zero.top === reset.top && zero.right <= reset.left;
  })()`), 'delay actions share a row above the component columns');
  await click('show-signals');
  await checkTransition('editor-more', 'full');
  assert.equal(Menu.getApplicationMenu(), null);
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.editor-panel .panel-header .file-actions button')].map(button => button.id)"), ['new', 'open', 'save']);
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.diagram-zoom > *')].map(control => control.id)"),
    ['diagram-out', 'diagram-scale', 'diagram-in', 'diagram-fit']);
  assert(await evaluate("document.querySelector('#wave-out + #wave-in + #wave-fit') !== null"));
  assert(await evaluate("['diagram-fit', 'wave-fit', 'colors'].every(id => { const b = document.getElementById(id); return b.querySelector('svg path') && b.getAttribute('aria-label'); })"));
  assert(await evaluate("[...document.querySelectorAll('.diagram-zoom button')].every(b => b.disabled)"));
  assert.equal(await value('diagram-scale'), '—');
  assert.equal(await evaluate("document.getElementById('colors').getAttribute('aria-label')"), '配色');
  assert.equal(await evaluate("document.querySelector('.appbar').getBoundingClientRect().height"), 52);
  if (process.platform === 'win32') {
    await wait("navigator.windowControlsOverlay?.visible", 'native window controls are visible');
  }
  const titlebarRule = `(() => {
    const main = document.querySelector('main');
    const rule = main.getBoundingClientRect();
    const titlebar = document.querySelector('.appbar').getBoundingClientRect();
    const controls = navigator.windowControlsOverlay;
    const overlayBottom = controls?.visible ? controls.getTitlebarAreaRect().bottom : 0;
    return rule.left === 0 && Math.abs(rule.right - innerWidth) < 1 && rule.top === titlebar.bottom
      && getComputedStyle(main).borderTopWidth !== '0px' && rule.top >= overlayBottom - 0.5;
  })()`;
  assert(await evaluate(titlebarRule), 'full-width divider below the native title bar at default zoom');
  const key = async (keyCode, modifiers = []) => {
    const received = new Promise(resolve => webContents.once('before-input-event', (_,input) => resolve(input)));
    for (const type of ['keyDown','keyUp']) webContents.sendInputEvent({type,keyCode,modifiers});
    return received;
  };
  const originalZoom = webContents.getZoomLevel();
  const zoomKey = await key('=', ['control','shift']);
  assert(webContents.getZoomLevel() > originalZoom, JSON.stringify(zoomKey));
  await wait(titlebarRule, 'title bar divider at increased zoom');
  await key('-', ['control']);
  assert.equal(webContents.getZoomLevel(), originalZoom);
  await key('-', ['control']);
  assert(webContents.getZoomLevel() < originalZoom);
  await wait(titlebarRule, 'title bar divider below native controls at reduced zoom');
  await key('=', ['control']);
  await key('=', ['control']);
  await key('0', ['control']);
  assert.equal(webContents.getZoomLevel(), 0);
  const pressAt = async selector => {
    const point = await evaluate(`(() => {
      const rect = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
    })()`);
    for (const type of ['mouseDown', 'mouseUp']) webContents.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
  };
  const languageOpen = "document.querySelector('#language-options:popover-open')";
  assert.equal(await evaluate(`Boolean(${languageOpen})`), false);
  assert(await evaluate(`['.brand-mark', '#interface-language svg', '#synthesize svg'].every(selector =>
    document.querySelector(selector).getBBox().width > 0)`), 'toolbar vector icons are visible');
  assert.equal(await evaluate("document.querySelector('.tabs [aria-selected=true]').textContent"), 'counter.sv');
  assert.equal(await evaluate("document.querySelector('.tabs [aria-selected=true]').dataset.kind"), 'SV');
  assert.equal(await value('source-language'), 'SystemVerilog');
  assert.equal(await value('language-name'), '简体中文');
  assert(await evaluate("document.getElementById('simulation-state').hidden"));
  assert.equal(await value('build-state'), '未综合');
  await pressAt('#interface-language');
  await wait(languageOpen, 'mouse opens the language chooser');
  assert(await evaluate(`(() => {
    const trigger = document.getElementById('interface-language').getBoundingClientRect();
    const menu = (${languageOpen}).getBoundingClientRect();
    return menu.top >= trigger.bottom && Math.abs(menu.right - trigger.right) < 1;
  })()`), 'language choices are aligned below the icon');
  assert.deepEqual(await evaluate(`[...(${languageOpen}).querySelectorAll('button')].map(button => [button.textContent, button.getAttribute('aria-pressed')])`),
    [['简体中文', 'true'], ['English', 'false']]);
  await pressAt('#language-options button[lang=en]');
  await wait(`!(${languageOpen}) && document.documentElement.lang === 'en' && document.activeElement.id === 'interface-language'`, 'choosing English closes the popover');
  await key('Space');
  await wait(`${languageOpen} && document.querySelector('#language-options button[lang=en]').getAttribute('aria-pressed') === 'true'`, 'keyboard opens the menu and English is marked active');
  await key('Escape');
  await wait(`!(${languageOpen}) && document.activeElement.id === 'interface-language'`, 'Escape closes the language chooser');
  await pressAt('#interface-language');
  await wait(languageOpen, 'reopen the language menu');
  await pressAt('.editor-panel h2');
  await wait(`!(${languageOpen})`, 'clicking outside closes the language chooser');
  await language('zh-CN');
  await key('F11');
  assert(window.isFullScreen());
  await key('F11');
  assert(!window.isFullScreen());
  const editorPoint = await evaluate("(() => {const r=document.querySelector('.view-lines .view-line').getBoundingClientRect(); return {x:Math.round(r.left+12),y:Math.round(r.top+r.height/2)};})()");
  for (const type of ['mouseDown','mouseUp']) webContents.sendInputEvent({type, ...editorPoint, button:'right',clickCount:1});
  const editMenu = "(document.querySelector('.monaco-editor .shadow-root-host')?.shadowRoot ?? document).querySelector('.monaco-menu')";
  await wait(editMenu, 'editor context menu');
  const actions = await evaluate(`[...${editMenu}.querySelectorAll('.action-label')].map(el=>el.textContent.trim())`);
  assert.deepEqual(actions.filter(Boolean), ['更改所有匹配项', '撤销', '重做', '剪切', '复制', '粘贴', '删除', '全选', '命令面板']);
  await new Promise(resolve => setTimeout(resolve, 150));
  await evaluate(`[...${editMenu}.querySelectorAll('.action-label')].at(-1).dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))`);
  await wait("document.querySelector('.quick-input-list .monaco-list-row')", 'editor command palette');
  const paletteItems = "[...document.querySelectorAll('.quick-input-list .monaco-list-row .label-name')].map(label => label.textContent)";
  // Monaco only renders the visible rows, so search for each translated label.
  const trimLabel = '裁剪尾随空格';
  await webContents.insertText(trimLabel);
  await wait(`${paletteItems}.includes(${JSON.stringify(trimLabel)})`, 'search for the translated trim command');
  const previousSearchSelected = await evaluate(`(() => {
    const input = document.activeElement;
    if (!(input instanceof HTMLInputElement) || !input.value.endsWith(${JSON.stringify(trimLabel)})) return false;
    input.setSelectionRange(input.value.length - ${trimLabel.length}, input.value.length);
    return true;
  })()`);
  assert(previousSearchSelected, 'the command palette search input retains focus');
  await webContents.insertText('删除单词');
  await wait(`${paletteItems}.includes('删除单词')`, 'search for the translated delete-word command');
  webContents.sendInputEvent({type:'keyDown', keyCode:'Escape'});
  webContents.sendInputEvent({type:'keyUp', keyCode:'Escape'});
  await wait('!(' + editMenu + ')', 'editor menu closed');
  for (const type of ['mouseDown','mouseUp']) webContents.sendInputEvent({type, ...editorPoint, button:'left',clickCount:1});
  await key('a', ['control']);
  await wait("document.querySelectorAll('.view-overlays .selected-text').length > 1", 'editor multi-line selection');
  await webContents.insertText('Q');
  const sampleRestored = "document.querySelector('.view-lines').textContent.includes('counter')";
  await wait("document.querySelector('.view-lines').textContent.trim() === 'Q'", 'editor select all');
  await wait("document.getElementById('source-module').textContent === ''", 'clear breadcrumb after removing a module');
  assert(await evaluate("window.initialSourceTab === document.querySelector('#tabs [role=tab]')"));
  await click('new');
  assert.equal(await evaluate("document.querySelectorAll('#tabs [role=tab]').length"), 2);
  await evaluate("document.querySelector('.monaco-editor textarea').focus()");
  await webContents.insertText('module first; endmodule\n// module ignored;\nmodule second; endmodule');
  await wait("document.getElementById('source-module').textContent === 'second'", 'follow edited module');
  await key('Home', ['control']);
  await wait("document.getElementById('source-module').textContent === 'first'", 'follow source cursor');
  await evaluate("window.initialSourceTab.click()");
  assert.equal(await value('source-module'), '');
  await evaluate("document.querySelectorAll('#tabs [role=tab]')[1].click()");
  assert.equal(await value('source-module'), 'first');
  await evaluate("document.querySelector('.monaco-editor textarea').focus()");
  await key('a', ['control']); await key('Backspace');
  await wait("!document.querySelector('#tabs [aria-selected=true]').hasAttribute('data-dirty')", 'clear unsaved mark when text matches saved content');
  await evaluate("document.querySelector('#tabs [aria-selected=true] + .close-tab').click()");
  assert.equal(await value('source-filename'), 'counter.sv');
  await language('en');
  assert.equal(await evaluate("document.querySelector('.view-lines').textContent.trim()"), 'Q');
  assert(await evaluate("document.querySelector('#tabs [aria-selected=true]').hasAttribute('data-dirty')"));
  assert.equal(await evaluate("document.querySelector('#tabs [data-dirty]').getAttribute('aria-label')"), 'counter.sv (unsaved)');
  await language('zh-CN');
  await evaluate("document.querySelector('.monaco-editor textarea').focus()");
  await key('z', ['control']); await wait(sampleRestored, 'editor undo');
  await key('y', ['control']); await wait('!' + sampleRestored, 'editor redo');
  await key('z', ['control']); await wait(sampleRestored, 'restore source');
  await wait("!document.querySelector('#tabs [data-dirty]')", 'undo restored the saved model');
  await key('Home', ['control']);
  await wait("document.getElementById('source-module').textContent === 'counter'", 'restore module after undo');
  const checkLayout = async mode => {
    await waitLayout(mode);
    const layout = await evaluate(`(() => {
      const width = selector => document.querySelector(selector).clientWidth;
      const rect = selector => document.querySelector(selector).getBoundingClientRect();
      const visible = control => control?.checkVisibility({ visibilityProperty: true, opacityProperty: true });
      const workspace = rect('#workspace');
      const actions = rect('#editor-split .split-actions');
      const divider = rect('#editor-split');
      const diagram = rect('.diagram-panel');
      const progress = rect('#playback-progress');
      const bar = rect('.appbar .transport');
      const controls = ['#play', '#time-readout', '#timing', '#step-size', '#period', '#end', '#speed', '#speed-label'];
      return {
        editor: width('.editor-panel'), diagram: width('.diagram-row'), divider: width('#editor-split'),
        wave: width('.wave-panel'), total: width('#workspace'),
        arrows: [...document.querySelectorAll('#editor-split .split-actions button')].filter(visible)
          .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left).map(button => button.id),
        hitTargets: [actions.left - 2, actions.left + 2, actions.right - 2, actions.right + 2]
          .map(x => document.elementFromPoint(x, actions.top + actions.height / 2)
            ?.closest('.split-actions button')?.id ?? null),
        size: [actions.width, actions.height],
        leftGap: actions.left - workspace.left, rightGap: workspace.right - actions.right,
        offset: (actions.left + actions.right - divider.left - divider.right) / 2,
        centered: Math.abs(actions.top + actions.bottom - workspace.top - workspace.bottom) < 2,
        transport: bar.width > 0, progress: progress.height > 0,
        aligned: Math.abs(progress.left - diagram.left) < 1 && Math.abs(progress.right - diagram.right) < 1,
        fits: bar.left >= rect('.transport-slot').left - 1 && bar.right <= rect('.transport-slot').right + 1
          && bar.top >= 0 && bar.bottom <= rect('main').top,
        clipped: controls.filter(selector => {
          const control = document.querySelector('.appbar .transport ' + selector);
          if (!visible(control)) return true;
          const box = control.getBoundingClientRect();
          return !box.width || !box.height || box.left < bar.left - 1 || box.right > bar.right + 1
            || box.top < bar.top - 1 || box.bottom > bar.bottom + 1;
        }),
      };
    })()`);
    const { editor, diagram, divider, transport, wave, total } = layout;
    assert.deepEqual(layout.arrows, mode === 'full' ? ['editor-less'] : mode === 'hidden' ? ['editor-more'] : ['editor-less', 'editor-more']);
    assert.deepEqual(layout.hitTargets, [null, layout.arrows[0], layout.arrows.at(-1), null],
      'only visible arrow bounds intercept clicks, including over the editor scrollbar');
    // Device scaling rounds each edge to a fractional CSS pixel.
    const expectedSize = mode === 'split' ? [13, 36] : [6.75, 48];
    assert(layout.size.every((value, i) => Math.abs(value - expectedSize[i]) < .05), 'slim arrow dimensions');
    assert(layout.centered, 'arrows are vertically centered');
    assert.equal(editor > 0, mode !== 'hidden');
    assert.equal(diagram > 0, mode !== 'full');
    if (mode === 'split') {
      assert.equal(divider, 6);
      assert(Math.abs(editor + diagram + divider - total) <= 1);
      assert(Math.abs(layout.offset) < 1, 'arrows straddle the divider');
    } else {
      assert.equal(editor + diagram, total, 'edge arrow takes no workspace width');
      assert(Math.abs(mode === 'full' ? layout.rightGap : layout.leftGap) < 1, 'arrow sits on the workspace edge');
    }
    assert.equal(transport, mode !== 'full');
    assert.equal(layout.progress, mode !== 'full');
    assert.equal(wave, diagram);
    if (editor) assert(await evaluate("document.querySelector('.editor-panel').clientHeight === document.getElementById('workspace').clientHeight"));
    if (transport) {
      assert(layout.fits, 'playback fits between the brand and language selector');
      assert.deepEqual(layout.clipped, [], 'playback, timing and speed controls are visible in the title bar');
      assert(layout.aligned, 'progress spans the schematic, excluding the inspector');
    }
    return editor;
  };
  const switchLayout = async (arrow, mode) => {
    await pressAt('#editor-' + arrow);
    return checkLayout(mode);
  };
  await checkLayout('full');
  await switchLayout('less', 'split');
  await switchLayout('less', 'hidden');
  await switchLayout('more', 'split');
  await switchLayout('more', 'full');
  assert(await evaluate("!!document.querySelector('.editor-panel .panel-header .synth-actions #synthesize + #settings')"));
  assert.equal(await evaluate("document.getElementById('settings').getBoundingClientRect().width"), 24);
  assert(await evaluate("!!document.querySelector('.diagram-panel .panel-header [role=tablist] #mode-rtl[aria-selected=true] + #mode-gate[aria-selected=false]')"));
  await pressAt('#settings');
  const settingsTab = "document.querySelector('#settings-form [aria-selected=true]').id";
  const settingsOpen = "document.getElementById('settings-dialog').open";
  await wait(settingsOpen, 'synthesis settings opened from the source header');
  assert.equal(await evaluate(settingsTab), 'general-tab');
  assert.equal(await value('settings-save'), '保存');
  assert(await evaluate("document.getElementById('general-settings').scrollHeight <= document.getElementById('general-settings').clientHeight"), 'general settings fit without scrolling');
  assert.match(await value('option-hint'), /--std 1800-2023/);
  const setField = (id, value) => evaluate(`(() => {
    const field = document.getElementById('${id}');
    field.value = '${value}';
    field.dispatchEvent(new Event('input'));
    field.dispatchEvent(new Event('change'));
  })()`);
  const fieldValue = id => evaluate(`document.getElementById('${id}').value`);
  const setTemplate = name => setField('synth-template', name);
  const scriptText = () => fieldValue('yosys-script');
  const rtlScript = await scriptText();
  assert.match(rtlScript, /^read_slang -F inputs.f[\s\S]*write_json source.json[\s\S]*opt -keepdc\nwrite_json design.json$/);
  assert.equal(await evaluate("document.querySelectorAll('#settings-form [role=tab]').length"), 3);
  await click('optimize');
  assert.doesNotMatch(await scriptText(), /opt -keepdc/);
  await click('observe');
  assert.doesNotMatch(await scriptText(), /setattr/);
  await setTemplate('gate');
  assert.match(await scriptText(), /synth -noabc -nofsm/);
  await click('abc');
  assert.match(await scriptText(), /synth -nofsm/);
  await setTemplate('area');
  assert.match(await scriptText(), /share -aggressive/);
  await setTemplate('arithmetic');
  assert.match(await scriptText(), /alumacc\nmaccmap/);
  await setTemplate('timing');
  const timingScript = await scriptText();
  assert.match(timingScript, /ltp -noff[\s\S]*balance;rewrite[\s\S]*ltp -noff/);
  assert.doesNotMatch(await value('option-hint'), /--best-effort-hierarchy/);
  await nextFrame();
  await writeFile('.test-output/synthesis.png', (await webContents.capturePage()).toPNG());
  await editField('yosys-script', timingScript + '\nstat');
  assert(await evaluate("document.getElementById('abc').disabled && !document.getElementById('script-edited').hidden"));
  await click('hierarchy');
  await setTemplate('rtlFull');
  assert.match(await scriptText(), /opt -full/);
  await setTemplate('timing');
  assert.equal(await scriptText(), timingScript + '\nstat');
  await click('script-reset');
  assert.equal(await scriptText(), timingScript);
  assert(await evaluate("!document.getElementById('abc').disabled && !document.getElementById('hierarchy').checked"));
  const moveTab = async (keyName, id) => {
    await key(keyName);
    await wait(`document.activeElement.id === '${id}'`, 'focus ' + id);
    assert(await evaluate(`(() => {
      const active = document.activeElement;
      const panel = document.getElementById(active.getAttribute('aria-controls'));
      return !panel.hidden && panel.getAttribute('aria-labelledby') === active.id &&
        [...active.closest('[role=tablist]').querySelectorAll('[role=tab]')].every(tab =>
          tab.tabIndex === (tab === active ? 0 : -1) && tab.getAttribute('aria-selected') === String(tab === active));
    })()`), 'one selected tab connected to the visible panel: ' + id);
  };
  const settingsBounds = "document.getElementById('settings-dialog').getBoundingClientRect().toJSON()";
  const generalBounds = await evaluate(settingsBounds);
  const moveSettingsTab = async (keyName, id) => {
    await moveTab(keyName, id);
    assert.deepEqual(await evaluate(settingsBounds), generalBounds, 'stable settings dialog on ' + id);
  };
  await evaluate("document.getElementById('general-tab').focus()");
  await moveSettingsTab('End', 'lint-tab');
  await moveSettingsTab('Home', 'general-tab');
  await moveSettingsTab('Right', 'inputs-tab');
  await evaluate("document.getElementById('defines').value='WIDTH=8'");
  await moveSettingsTab('Right', 'lint-tab');
  assert.equal(await fieldValue('lint-mode'), 'full');
  assert.equal(await fieldValue('lint-preset'), 'strict');
  assert.equal(await fieldValue('lint-unsigned-arith-shift'), 'warning');
  assert.equal(await evaluate("document.querySelectorAll('#lint-rules select').length"), 250);
  assert(await evaluate("document.getElementById('lint-settings').scrollWidth <= document.getElementById('lint-settings').clientWidth"));
  await writeFile('.test-output/lint.png', (await webContents.capturePage()).toPNG());
  await setField('lint-category', '0');
  assert.equal(await evaluate("document.querySelectorAll('#lint-rules label:not([hidden])').length"), 16);
  await setField('lint-preset', 'default');
  assert.equal(await fieldValue('lint-unsigned-arith-shift'), 'ignore');
  assert.equal(await fieldValue('lint-multiple-always-assigns'), 'error');
  await setField('lint-preset', 'all');
  assert.equal(await fieldValue('lint-empty-output-connection'), 'warning');
  await setField('lint-preset', 'strict');
  await setField('lint-search', 'W013');
  assert.equal(await evaluate("document.querySelectorAll('#lint-rules label:not([hidden])').length"), 1);
  await setField('lint-unsigned-arith-shift', 'error');
  assert.equal(await fieldValue('lint-preset'), 'custom');
  assert.equal(await fieldValue('lint-width-trunc'), 'warning');
  await setField('lint-mode', 'quick');
  await setField('lint-extra', '--diag-json unsafe');
  await click('settings-save');
  assert(await evaluate(settingsOpen + " && document.activeElement.id === 'lint-extra'"));
  await setField('lint-extra', '--error-limit 15');
  await click('general-tab');
  await editField('yosys-script', 'check');
  await click('inputs-tab');
  await click('settings-save');
  assert(await evaluate(settingsOpen + " && document.activeElement.id === 'yosys-script'"));
  await click('script-reset');
  await evaluate("document.getElementById('top').value='invalid module'");
  await click('inputs-tab');
  await click('settings-save');
  assert(await evaluate(settingsOpen + " && document.activeElement.id === 'top'"));
  assert.equal(await evaluate(settingsTab), 'general-tab');
  await click('settings-cancel');
  await click('settings');
  assert.equal(await fieldValue('lint-unsigned-arith-shift'), 'warning');
  assert.equal(await fieldValue('lint-mode'), 'full');
  await click('lint-tab');
  await setField('lint-unsigned-arith-shift', 'error');
  await setField('lint-extra', '--error-limit 15');
  assert(await evaluate("['defines', 'top'].every(id => !document.getElementById(id).value)"));
  await click('general-tab');
  assert.equal(await scriptText(), rtlScript);
  await setTemplate('timing');
  await click('settings-save');
  assert(await evaluate("document.querySelector('#mode-gate[aria-selected=true]') !== null"));
  await click('settings');
  assert.equal(await scriptText(), timingScript);
  await setTemplate('rtl');
  const customScript = rtlScript.replace('write_json design.json', 'check\nwrite_json design.json');
  await editField('yosys-script', customScript);
  await click('settings-save');
  assert.equal(await evaluate(settingsOpen), false);
  await click('settings');
  assert.equal(await scriptText(), customScript);
  await editField('yosys-script', 'discard');
  await key('Escape');
  await wait('!' + settingsOpen, 'Escape cancels setting changes');
  assert.deepEqual(synthesisModes, []);
  console.log('OK synthesis settings tabs, contextual hints, validation, cancel and save without synthesis');
  await click('synthesize');
  await wait("document.querySelector('#schematic svg') && document.getElementById('preview').textContent.includes('100 ns')", 'synthesis and waveform');
  const originalEditorWidth = await checkLayout('split');
  await click('mode-rtl');
  await evaluate("document.getElementById('mode-rtl').focus()");
  await moveTab('Home', 'mode-rtl');
  assert.deepEqual(synthesisScripts, [customScript]);
  assert.deepEqual(synthesisModes, ['rtl'], 'reselecting the active mode does not trigger synthesis');
  assert.equal(await evaluate("document.getElementById('duration').value"), 'period');
  assert((await value('log')).includes('check\nwrite_json design.json'));
  assert(await evaluate("Math.abs(document.querySelector('.editor-panel').clientWidth / document.getElementById('workspace').clientWidth - .35) < .01"));
  assert.equal(await value('scope-name'), 'counter');
  assert.equal(await value('build-level'), 'RTL行为级');
  assert.equal(await value('mode-rtl'), 'RTL');
  assert.equal(await value('diagram-scale'), '100%');
  await click('diagram-in');
  assert.equal(await value('diagram-scale'), '125%');
  await click('diagram-out');
  assert.equal(await value('diagram-scale'), '100%');
  assert(await evaluate("document.querySelector('#critical-delay').hidden && !!document.querySelector('.diagram-actions #critical-path + #colors')"));
  assert.equal(await value('simulation-label'), '已暂停');
  assert.equal(await value('simulation-time'), await value('time-readout'));
  assert(await evaluate("!document.querySelector('#tabs [aria-selected=true]').hasAttribute('data-dirty')"));
  const dragHandle = async (id, dx, dy = 0, duringDrag) => {
    const point = await evaluate(`(() => {
      const rect = document.getElementById('${id}').getBoundingClientRect();
      const fraction = '${id}' === 'editor-split' ? 0.25 : 0.5;
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height * fraction) };
    })()`);
    const target = { x: point.x + dx, y: point.y + dy };
    webContents.sendInputEvent({ type: 'mouseDown', ...point, button: 'left', clickCount: 1 });
    webContents.sendInputEvent({ type: 'mouseMove', ...target, modifiers: ['leftButtonDown'] });
    if (duringDrag) await duringDrag();
    webContents.sendInputEvent({ type: 'mouseUp', ...target, button: 'left', clickCount: 1 });
  };
  const waveHeight = await evaluate("document.querySelector('.wave-panel').clientHeight");
  const editorHeight = await evaluate("document.getElementById('editor').clientHeight");
  await dragHandle('wave-split', 0, -60);
  await wait(`document.querySelector('.wave-panel').clientHeight > ${waveHeight + 50}`, 'resize waveform');
  assert.equal(await evaluate("document.getElementById('editor').clientHeight"), editorHeight, 'waveform only resizes the diagram row');
  await evaluate("document.getElementById('workspace').style.removeProperty('--wave-height')");
  const diagramWidth = await evaluate("document.querySelector('.diagram-panel').clientWidth");
  await pressAt('#panel-toggle');
  await wait("document.querySelector('#panel-toggle[aria-expanded=false]') && document.getElementById('inspector').hidden", 'collapse inspector');
  assert(await evaluate("document.querySelector('.diagram-panel').clientWidth === document.querySelector('.wave-panel').clientWidth"));
  await checkLayout('split');
  await click('panel-toggle');
  assert.equal(await evaluate("document.querySelector('.diagram-panel').clientWidth"), diagramWidth);
  await checkLayout('split');
  console.log('OK full-height editor, independent waveform resize and collapsible inspector');
  await dragHandle('editor-split', 60);
  await wait(`document.querySelector('.editor-panel').clientWidth > ${originalEditorWidth + 50}`, 'resize source panel');
  const resizedWidth = await checkLayout('split');
  await switchLayout('less', 'hidden');
  assert.equal(await switchLayout('more', 'split'), resizedWidth, 'restore split after hiding the editor');
  await switchLayout('more', 'full');
  assert.equal(await switchLayout('less', 'split'), resizedWidth, 'restore split after maximizing the editor');
  assert(await evaluate("document.querySelector('.bus-wire + .wire-hit title').textContent.includes('4 bit')"));
  assert.match(await evaluate("document.querySelector('.bus-wire + .wire-hit title').textContent"), /\n到达延迟 · \d+(?:\.\d+)? (ps|ns)$/);
  assert.equal(await value('show-signals'), '信号');
  assert.equal(await evaluate("document.querySelectorAll('.signal-columns span').length"), 5);
  const signalSizes = await evaluate(`(() => {
    const pane = document.querySelector('.inspector');
    const row = document.querySelector('#signals .signal-row');
    const value = row.querySelector('.signal-value');
    const saved = [pane.style.cssText, value.textContent];
    try {
      value.textContent = '0123456789ABCDEF';
      return [174, 280, 286, 360, 540].map(width => {
        pane.style.cssText += ';flex: none; max-width: none; width:' + width + 'px';
        const tracks = element => getComputedStyle(element).gridTemplateColumns.split(' ').map(parseFloat);
        return { columns: tracks(row), header: tracks(document.querySelector('.signal-columns')),
          fits: value.scrollWidth <= value.clientWidth, overflow: row.scrollWidth > row.clientWidth };
      });
    } finally {
      [pane.style.cssText, value.textContent] = saved;
    }
  })()`);
  for (const size of signalSizes) {
    assert.deepEqual(size.columns, size.header);
    assert(!size.overflow);
  }
  assert(signalSizes.every(({ columns }, i) => !i || columns[4] > signalSizes[i - 1].columns[4]),
    'value column keeps growing across compact layout breakpoints');
  assert(!signalSizes[2].fits && signalSizes.at(-1).fits, 'widening reveals a full 64-bit hex value');
  const ratio = signalSizes[4].columns[0] / signalSizes[3].columns[0];
  assert(ratio > 1 && signalSizes[4].columns.every((width, i) =>
    Math.abs(width / signalSizes[3].columns[i] - ratio) < 0.01), 'all signal columns scale together');
  await evaluate("document.getElementById('show-signals').focus()");
  await moveTab('Right', 'show-parts');
  await moveTab('Left', 'show-signals');
  await moveTab('Left', 'show-memory');
  await moveTab('Right', 'show-signals');
  assert(await evaluate("document.querySelector('#step path').getAttribute('d') !== document.querySelector('#cycle path').getAttribute('d')"), 'distinct step and cycle icons');
  assert(await evaluate(`[...document.querySelectorAll('#signals .signal-row')].every(row => {
    const columns = ['.watch-mark', '.signal-name', '.tag', '.signal-value', '.radix-chip']
      .map(selector => row.querySelector(selector)?.getBoundingClientRect()).filter(Boolean);
    return columns.every((box, i) => box.width > 0 && (!i || columns[i - 1].right <= box.left));
  })`), 'signal rows show watch state, name, width, value and radix from left to right');
  const offCenterIcons = await evaluate(`(() => {
    const centerY = rect => rect.y + rect.height / 2;
    const icons = document.querySelectorAll('button > svg, button > img, button .watch-mark');
    return [...icons].filter(icon => {
      if (!icon.getClientRects().length) return false;
      const box = icon instanceof SVGSVGElement ? icon.getBBox() : icon.getBoundingClientRect();
      const y = icon instanceof SVGSVGElement
        ? new DOMPoint(0, centerY(box)).matrixTransform(icon.getScreenCTM()).y
        : centerY(box);
      return Math.abs(y - centerY(icon.closest('button').getBoundingClientRect())) > 0.25;
    }).map(icon => icon.closest('button').id || icon.closest('button').className);
  })()`);
  assert.deepEqual(offCenterIcons, [], 'visible button icons are vertically centered');
  const signalTips = () => evaluate(`['clock', 'input', 'output'].map(kind =>
    document.querySelector('#signals .signal-icon.' + kind + ' title')?.textContent)`);
  assert.deepEqual(await signalTips(), ['时钟信号', '输入信号', '输出信号']);
  assert(await evaluate(`[...document.querySelectorAll('#signals .signal-icon')].every(icon =>
    icon.nextElementSibling.matches('.signal-name'))`));
  assert(await evaluate(`['added', 'available'].every(state => {
    const mark = document.querySelector('#signals .watch-mark[data-state="' + state + '"]');
    return mark?.title === '点击以在波形图中添加/移除' && !mark.parentElement.title;
  })`), 'only the check and plus marks show the waveform action');
  assert.equal(await evaluate("document.querySelector('.signal-icon.clock').getAttribute('aria-label')"), '时钟');
  assert.equal(await evaluate("document.getElementById('follow').getAttribute('aria-pressed')"), 'true');
  const followColor = await evaluate("getComputedStyle(document.getElementById('follow')).backgroundColor");
  await click('follow');
  assert.equal(await evaluate("document.getElementById('follow').getAttribute('aria-pressed')"), 'false');
  assert.notEqual(await evaluate("getComputedStyle(document.getElementById('follow')).backgroundColor"), followColor);
  await click('follow');
  assert.equal(await evaluate("document.getElementById('follow').getAttribute('aria-pressed')"), 'true');
  assert(await evaluate("['new','open','save'].every(id => { const b=document.getElementById(id); return b.querySelector('svg') && !b.textContent.trim() && b.title === b.getAttribute('aria-label'); })"));
  assert(await evaluate("document.querySelector('.schematic-node.not') && document.querySelector('circle.inversion')").then(Boolean));
  assert(await checkCircles());
  const sameRow = `(() => {
    const play = document.getElementById('play').getBoundingClientRect();
    const time = document.getElementById('time-readout').getBoundingClientRect();
    return Math.abs((play.top + play.bottom - time.top - time.bottom) / 2) < 1 && play.right <= time.left;
  })()`;
  const headersFit = `(() => {
    const bounds = selector => document.querySelector(selector).getBoundingClientRect();
    const editor = bounds('.editor-panel .panel-header');
    const buttons = [...document.querySelectorAll('.editor-panel .panel-header button')];
    const diagram = bounds('.diagram-panel .panel-header');
    const name = bounds('#scope-path');
    const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    return buttons.every(button => {
      const r = button.getBoundingClientRect();
      return r.width > 0 && r.left >= editor.left && r.right <= editor.right && r.top >= editor.top && r.bottom <= editor.bottom;
    }) && name.width > 0 && Math.abs((name.left + name.right - diagram.left - diagram.right) / 2) < 1
      && !overlaps(name, bounds('.mode-tabs')) && !overlaps(name, bounds('.diagram-actions'));
  })()`;
  assert(await evaluate(headersFit), 'editor buttons and centered module name at normal width');
  assert(await evaluate(sameRow));
  const setSpeed = position => evaluate(`(() => {
    const slider = document.getElementById('speed');
    slider.valueAsNumber = ${position};
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    return slider.getAttribute('aria-valuetext');
  })()`);
  assert.equal(await value('speed-label'), '10 ns/s');
  for (const [position, rate] of [[0, 1], [25, 3.16], [50, 10], [75, 31.62], [100, 100]]) {
    assert.equal(await setSpeed(position), rate + ' ns/s');
    assert.equal(await value('speed-label'), rate + ' ns/s');
  }
  await pressAt('#speed');
  await wait("document.getElementById('speed-label').textContent === '10 ns/s'", 'pointer at logarithmic midpoint');
  console.log('OK inline timing controls, logarithmic speed range, pointer midpoint and accessible rate');
  const [initialWidth, initialHeight] = window.getSize();
  window.setSize(950, initialHeight);
  await wait('innerWidth <= 950', 'narrow window');
  await checkLayout('split');
  const narrowWidth = await evaluate('innerWidth');
  for (let step = 0; step < 3; step++) await key('=', ['control']);
  await wait('innerWidth < 740', 'zoomed narrow window');
  await checkLayout('split');
  await key('0', ['control']);
  await wait('innerWidth === ' + narrowWidth, 'restored narrow window');
  assert(await evaluate(headersFit), 'editor buttons and centered module name at minimum window width');
  assert(await evaluate(sameRow));
  const clippedButtons = `(() => {
    const controls = [...document.querySelectorAll('.panel-header button, .diagram-zoom button, .appbar button, .part-actions button, .diagnostic-bar button')]
      .filter(button => button.getClientRects().length);
    const outside = (inner, outer) => inner.left < outer.left - 1 || inner.right > outer.right + 1
      || inner.top < outer.top - 1 || inner.bottom > outer.bottom + 1;
    return controls.filter((button, index) => {
      const rect = button.getBoundingClientRect();
      const panel = button.closest('.panel, .transport, .appbar').getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(button);
      return outside(rect, panel) || [...range.getClientRects()].some(label => outside(label, rect))
        || controls.slice(index + 1).some(other => {
          const r = other.getBoundingClientRect();
          return r.left < rect.right - 1 && r.right > rect.left + 1 && r.top < rect.bottom - 1 && r.bottom > rect.top + 1;
        });
    }).map(button => button.id);
  })()`;
  const setEditorSplit = fraction => evaluate(`document.getElementById('workspace').style.setProperty('--editor-width', '${fraction}%')`);
  const diagramBeforeSwitch = await evaluate("window.schematicBeforeSwitch = document.querySelector('#schematic svg'); !!window.schematicBeforeSwitch");
  assert(diagramBeforeSwitch);
  await language('en');
  assert.deepEqual(await signalTips(), ['Clock signal', 'Input signal', 'Output signal']);
  assert.equal(await evaluate('document.documentElement.lang'), 'en');
  assert.equal((await value('synthesize')).trim(), 'Synthesize');
  assert.equal(await evaluate("document.getElementById('save').getAttribute('aria-label')"), 'Save');
  assert.equal(await evaluate("document.querySelector('#schematic svg') === window.schematicBeforeSwitch"), true);
  assert(await evaluate("[...document.querySelectorAll('.wire-hit title, .symbol-pin title')].every(t => t.textContent.includes('Arrival delay · '))"),
    'stable wires and pins refresh their tooltip language');
  assert.equal(await value('language-name'), 'English');
  assert.equal(await evaluate("document.querySelector('#legend > span:last-child').title"), 'Z · High impedance');
  assert.equal(await evaluate("document.getElementById('panel-toggle').title"), 'Collapse inspector');
  assert.equal(await value('simulation-label'), 'Paused');
  assert.equal(await value('build-level'), 'RTL');
  assert.equal(await value('play-label'), 'Run');
  assert.equal(await evaluate("document.querySelector('.appbar .transport').getAttribute('aria-label')"), 'Simulation controls');
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.split-actions button')].map(button => button.getAttribute('aria-label'))"),
    ['Hide editor', 'Editor only'], 'split actions describe the destination in English');
  await checkLayout('split');
  await click('play');
  assert.equal(await value('play-label'), 'Pause');
  assert.equal(await value('simulation-label'), 'Running');
  await click('play');
  await click('rewind');
  await click('show-parts');
  for (const fraction of [25, 4, 95]) {
    await setEditorSplit(fraction);
    assert.deepEqual(await evaluate(clippedButtons), [], `English buttons fit at editor split ${fraction}%`);
  }
  await setEditorSplit(4);
  await evaluate("document.querySelector('#synthesize [data-i18n]').textContent = 'Synthesize the current design and verify timing'");
  assert.deepEqual(await evaluate(clippedButtons), [], 'long button labels wrap inside the narrow editor');
  await language('zh-CN');
  for (const fraction of [4, 95]) {
    await setEditorSplit(fraction);
    assert.deepEqual(await evaluate(clippedButtons), [], `Chinese buttons fit at editor split ${fraction}%`);
  }
  await setEditorSplit(35);
  await click('show-signals');
  window.setSize(initialWidth, initialHeight);
  await wait('innerWidth > 950', 'normal window');
  assert.equal(await evaluate("document.querySelector('#timing button')"), null);
  await editField('end', '80');
  await wait("document.getElementById('time-readout').textContent === '0 / 80 ns'", 'end applied while typing');
  await editField('period', '.075');
  await wait("document.getElementById('status').textContent.includes('正偶数倍')", 'invalid draft');
  assert.equal(await evaluate("document.getElementById('notice').dataset.tone"), 'error');
  await click('cycle');
  await wait("document.getElementById('time-readout').textContent === '1 / 80 ns'", 'previous valid period retained');
  await editField('period', '2');
  await evaluate("document.getElementById('period').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))");
  await click('cycle');
  await wait("document.getElementById('time-readout').textContent === '3 / 80 ns'", 'revised period applied');
  const wireDelays = () => evaluate(`[...document.querySelectorAll('.wire-hit title')].map(t => t.textContent.split('到达延迟 · ').at(-1))`);
  const initialDelays = await wireDelays();
  assert(initialDelays.some(delay => /^[1-9]/.test(delay)));
  await editField('step-size', '100');
  await wait("document.getElementById('time-readout').textContent === '0 / 80 ns'", 'new step resets cursor');
  const ps = delay => parseFloat(delay) * (delay.endsWith('ns') ? 1000 : 1);
  assert.deepEqual((await wireDelays()).map(ps), initialDelays.map(delay => 2 * ps(delay)), 'step size rescales wire delays');
  await click('step');
  await wait("document.getElementById('time-readout').textContent === '0.1 / 80 ns'", 'new step applied');
  await editField('end', '100'); await editField('step-size', '50'); await editField('period', '1');
  await wait("document.getElementById('time-readout').textContent === '0 / 100 ns'", 'restored timing');
  await click('step');
  await wait("document.getElementById('time-readout').textContent === '0.05 / 100 ns'", '50 ps step');
  assert.equal(await evaluate("document.getElementById('playback-progress').value"), 0.0005);
  assert.equal(await value('simulation-time'), '0.05 / 100 ns');
  await click('rewind');
  const fieldsAligned = (a, b) => evaluate(`(() => {
    const mid = id => { const r = document.getElementById(id).getBoundingClientRect(); return r.y + r.height / 2; };
    return Math.abs(mid('${a}') - mid('${b}')) < 1;
  })()`);
  const changeSelect = (id, option) => evaluate(`(() => {
    const select = document.getElementById('${id}');
    select.value = '${option}';
    select.dispatchEvent(new Event('change'));
  })()`);
  const openPart = name => evaluate(`document.querySelector('.part[data-name="${name}"]').dispatchEvent(new MouseEvent('click',{bubbles:true}))`);
  await click('wave-in');
  await click('wave-in');
  await waveClick(6.25, 3);
  assert.equal(await value('value-name'), 'data_in');
  assert.equal(await value('value-time'), '6.25 ns');
  assert.equal(await value('value-range'), '6–7 ns');
  assert(await fieldsAligned('value-duration', 'value-range'));
  await changeSelect('value-duration', 'step');
  assert.equal(await value('value-range'), '6.25–6.3 ns');
  await changeSelect('value-duration', 'end');
  assert.equal(await value('value-range'), '6.25–100 ns');
  await changeSelect('value-radix', 'hex');
  await editField('value-input', 'A');
  assert.equal(await value('value-binary'), '1010');
  await changeSelect('value-radix', 'int');
  assert.equal(await evaluate("document.getElementById('value-input').value"), '-6');
  await changeSelect('value-radix', 'bin');
  await editField('value-input', '10XZ');
  await changeSelect('value-radix', 'hex');
  assert.equal(await evaluate("document.getElementById('value-radix').value"), 'bin');
  assert.equal(await value('value-binary'), '10XZ');
  await editField('value-input', 'ZZZZ');
  await changeSelect('value-radix', 'hex');
  assert.equal(await evaluate("document.getElementById('value-input').value"), 'Z');
  await click('value-cancel');
  assert.equal(await evaluate("document.querySelector('#value-dialog').open"), false);
  await click('wave-fit');
  await openPart('data_in');
  assert(await evaluate("document.querySelector('#value-duration:disabled').value === 'end'"));
  await click('value-cancel');

  const clockState = () => evaluate(`[document.querySelector('#clock-follow').checked, document.querySelector('#clock-period').disabled,
    document.querySelector('#clock-period').value, document.querySelector('#clock-frequency').textContent]`);
  const saveClock = () => evaluate("document.getElementById('clock-form').requestSubmit()");
  await openPart('clk');
  assert.deepEqual(await clockState(), [true, true, '1', '1000 MHz']);
  assert(await fieldsAligned('clock-period', 'clock-frequency'));
  await click('clock-follow');
  assert.equal(await evaluate("document.querySelector('#clock-period').stepUp(); document.querySelector('#clock-period').value"), '1.1');
  await editField('clock-period', '0.05');
  await saveClock();
  assert(await evaluate("document.querySelector('#clock-dialog').open && !!document.querySelector('#clock-error').textContent"));
  await editField('clock-period', '2');
  await click('clock-follow');
  assert.deepEqual(await clockState(), [true, true, '1', '1000 MHz']);
  await click('clock-follow');
  assert.deepEqual(await clockState(), [false, false, '2', '500 MHz']);
  await saveClock();
  await openPart('clk');
  assert.deepEqual(await clockState(), [false, false, '2', '500 MHz']);
  await click('clock-follow');
  await saveClock();
  await openPart('clk');
  assert.deepEqual(await clockState(), [true, true, '1', '1000 MHz']);
  await click('clock-follow');
  await editField('clock-period', '4');
  await click('clock-cancel');
  assert.equal(await evaluate("document.querySelector('#clock-dialog').open"), false);
  await openPart('clk');
  assert.deepEqual(await clockState(), [true, true, '1', '1000 MHz'], 'cancel discards an independent period');
  await click('clock-cancel');
  console.log('OK clock modes, frequency, stimulus intervals and lossless radix changes');
  await click('colors');
  assert.equal(await evaluate("document.querySelectorAll('#color-controls input').length"), 15);
  assert.deepEqual(await evaluate("[...document.querySelectorAll('#logic-colors label span')].map(l=>l.textContent)"),
    ['0 · 低电平', '1 · 高电平', 'X · 不确定', 'Z · 高阻']);
  await wait("document.getElementById('preview').textContent.includes('100 ns')", 'clock trace computed');
  assert(await evaluate(`(() => {
    const inputs = [...document.querySelectorAll('#logic-colors input')];
    const defaults = inputs.map(input => input.value);
    const ctx = document.getElementById('wave').getContext('2d');
    const stroke = ctx.stroke, strokes = new Set();
    const apply = colors => inputs.forEach((input, i) => {
      input.value = colors[i];
      strokes.clear();
      input.dispatchEvent(new Event('input'));
    });
    const matches = colors => {
      apply(colors);
      const style = document.createElement('span').style;
      const legend = ['0', '1', 'X', 'Z'].every((state, i) => {
        const dot = document.querySelector('#legend [data-state="' + state + '"] i');
        style.color = colors[i];
        return dot && getComputedStyle(dot).backgroundColor === style.color;
      });
      style.color = colors[0];
      return legend && strokes.has(colors[0]) && strokes.has(colors[1])
        && getComputedStyle(document.querySelector('.watch-value')).color === style.color
        && document.querySelector('.schematic-wire[stroke="' + colors[0] + '"]') !== null;
    };
    try {
      // Observe real canvas draws without depending on antialiasing or pixel density.
      ctx.stroke = function (...args) { strokes.add(this.strokeStyle); return stroke.apply(this, args); };
      return matches(defaults) && matches(['#137ac9', '#29de64', '#ea7588', '#ccad95']);
    } finally { delete ctx.stroke; apply(defaults); }
  })()`), 'waveform strokes, current value, wires and legend follow the default and edited logic colors');
  assert.equal(await evaluate(`(() => {
    const observer = new MutationObserver(() => {});
    observer.observe(document.querySelector('#schematic svg'), {
      subtree: true, attributes: true, childList: true, characterData: true,
    });
    document.querySelector('#logic-colors input').dispatchEvent(new Event('input'));
    const count = observer.takeRecords().length;
    observer.disconnect();
    return count;
  })()`), 0, 'redrawing identical values and colors leaves the schematic untouched');
  console.log('OK synchronized waveform, current value, wire and legend colors');
  await evaluate("document.querySelector('[aria-controls=part-colors]').click()");
  assert(await evaluate(`(() => {
    const rows = [...document.querySelectorAll('#part-colors .color-row')];
    return rows.length === 4 && rows.every(row => {
      const [stroke, fill] = row.querySelectorAll('input');
      return stroke.offsetWidth && stroke.offsetTop === fill.offsetTop;
    });
  })()`), 'part border and fill pickers share a row');
  assert(await evaluate(`(() => {
    const input = document.querySelector('#color-input-colorFill + input');
    const output = document.querySelector('#color-output-colorFill + input');
    const previous = [input.value, output.value];
    const set = (control, value) => { control.value = value; control.dispatchEvent(new Event('input')); };
    try {
      set(input, '#28759a'); set(output, '#985124');
      return ['clock', 'input', 'output'].every(kind => {
        const icon = document.querySelector('.signal-icon.' + kind + ' path');
        const node = document.querySelector('.schematic-node.' + kind);
        const expected = kind === 'output' ? 'rgb(152, 81, 36)' : 'rgb(40, 117, 154)';
        return getComputedStyle(icon).fill === expected && getComputedStyle(node).fill === expected;
      });
    } finally { set(input, previous[0]); set(output, previous[1]); }
  })()`), 'signal symbols update with the schematic palette');
  await evaluate("document.querySelector('[aria-controls=canvas-colors]').click()");
  assert(await evaluate(`(() => {
    const control = document.querySelector('#canvas-colors [data-i18n=busBorder] ~ input');
    const buses = [...document.querySelectorAll('path.bus-wire, line.bus-wire')];
    const old = control.value, core = buses[0].getAttribute('stroke');
    control.value = '#de139c'; control.dispatchEvent(new Event('input'));
    const valid = buses.length && buses.every(bus => {
      const outline = bus.previousElementSibling;
      return outline?.classList.contains('bus-outline') && getComputedStyle(outline).stroke === 'rgb(222, 19, 156)'
        && parseFloat(getComputedStyle(outline).strokeWidth) > parseFloat(getComputedStyle(bus).strokeWidth);
    }) && buses[0].getAttribute('stroke') === core && localStorage.getItem('--bus-outline') === '#de139c'
      && !document.querySelector('.bus-outline + .schematic-wire:not(.bus-wire)');
    control.value = old; control.dispatchEvent(new Event('input'));
    return valid;
  })()`));
  await evaluate("document.querySelector('#color-dialog button').click()");
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.watch-heading span')].map(item => item.textContent)"), ['信号', '值', '进制']);
  assert(await evaluate(`(() => {
    const [name, value, base] = document.querySelectorAll('.watch-heading span');
    const box = el => el.getBoundingClientRect();
    const center = el => box(el).left + box(el).width / 2;
    return box(name).right <= box(value).left && [...document.querySelectorAll('.watch-row')].every(row =>
      center(value) === center(row.querySelector('.watch-value')) && center(base) === center(row.querySelector('.radix-chip'))
      && box(row.querySelector('.watch-name')).right <= box(value).left);
  })()`), 'waveform columns match their headings');
  const marker = "parseFloat(document.getElementById('range-cursor').style.left)";
  const cursorVisible = `(() => {
    const wave = document.getElementById('wave');
    const pixels = wave.getContext('2d').getImageData(0, Math.round(7 * devicePixelRatio), wave.width, 1).data;
    let amber = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i] === 250 && pixels[i+1] === 196 && pixels[i+2] === 107) amber++;
    }
    return amber > 52 * devicePixelRatio;
  })()`;
  assert(await evaluate(cursorVisible), 'cursor badge fits at time zero');
  // A 100 ns span has 2,000 time steps. Align the quarter points with whole pixels
  // so 50 ns and the zoomed 37.5 ns are both reachable on the narrower split canvas.
  await evaluate(`(() => {
    const wave = document.getElementById('wave');
    const width = document.querySelector('.editor-panel').clientWidth;
    document.getElementById('workspace').style.setProperty('--editor-width', width + (wave.clientWidth - 2) % 4 + 'px');
  })()`);
  await waveClick(50, -1);
  await wait(marker + " === 50", 'time scale seeks to 50 ns and updates the window marker');
  await click('wave-in');
  assert.equal(await value('range-label'), '25–75 ns');
  await waveClick(37.5, -1);
  await wait(marker + " === 37.5", 'time scale accounts for zoom and window offset');
  await click('wave-out');
  await waveClick(100, -1);
  await wait(marker + " === 100", 'seek to end');
  assert(await evaluate(cursorVisible), 'cursor badge fits at the end');
  await click('rewind');
  await wait(marker + " === 0", 'rewind resets the window marker');
  console.log('OK waveform columns, cursor labels at both edges and timeline seeks after zoom');
  await dragHandle('range-start', 80);
  await wait("Number(document.getElementById('range-start').getAttribute('aria-valuenow')) > 0", 'range start drag');
  assert(!await evaluate(cursorVisible), 'hide the time badge outside the visible interval');
  assert.equal(await evaluate(marker), 0, 'panning leaves the absolute time marker in place');
  await dragHandle('range-end', -80);
  await wait("Number(document.getElementById('range-end').getAttribute('aria-valuenow')) < 100", 'range end drag');
  const initialSpan = await evaluate("document.getElementById('range-window').style.width");
  const initialStart = await evaluate("document.getElementById('range-window').style.left");
  await dragHandle('range-window', 30);
  await wait(`document.getElementById('range-window').style.left !== ${JSON.stringify(initialStart)}`, 'range pan');
  assert.equal(await evaluate("document.getElementById('range-window').style.width"), initialSpan);
  await click('wave-fit');
  await setSpeed(100);
  await click('play');
  assert(await evaluate("document.querySelectorAll('.pause-icon rect').length === 2 && getComputedStyle(document.querySelector('.pause-icon')).display !== 'none' && document.getElementById('play').textContent.trim() === '暂停'"));
  await wait("parseFloat(document.getElementById('time-readout').textContent) >= 10", 'wall-clock playback');
  await click('play');
  assert(await evaluate("getComputedStyle(document.querySelector('.pause-icon')).display === 'none' && document.getElementById('play').textContent.trim() === '运行'"));
  await click('rewind');
  assert(await evaluate("document.querySelector('.schematic-node.mux') && document.querySelector('.schematic-node.input').tagName === 'path' && document.querySelector('.schematic-node.output').tagName === 'path'").then(Boolean));
  assert(await evaluate("[...document.querySelectorAll('.wire-label')].some(label => label.textContent.includes('next_count'))"));
  assert(await evaluate("document.querySelector('#schematic svg').lastElementChild.matches('.net-labels')"),
    'wire labels paint above components and pin stubs');
  await checkWires('counter');
  const wireLabelKinds = await evaluate(`[...document.querySelectorAll('.net-labels .wire-label')].map(label => {
    const route = document.querySelector('.net-route[data-net="' + CSS.escape(label.dataset.net) + '"] .schematic-wire');
    const x = Number(label.getAttribute('x'));
    const y = Number(label.getAttribute('y'));
    const vertical = label.hasAttribute('transform');
    const commands = [...route.getAttribute('d').matchAll(/([ML]) (-?[0-9.]+) (-?[0-9.]+)/g)];
    const aligned = commands.some(([_, command, toX, toY], index) => {
      if (command !== 'L') return false;
      const [, , fromX, fromY] = commands[index - 1];
      // Only terminal segments extend past the free span used for centering.
      const terminal = commands[index - 1][1] === 'M' || commands[index + 1]?.[1] !== 'L';
      const centered = (p, a, b) => p === (+a + +b) / 2 ||
        (terminal && p % 4 === 0 && p > Math.min(a, b) && p < Math.max(a, b));
      return vertical ? x === +fromX && x === +toX && centered(y, fromY, toY)
                      : y === +fromY && y === +toY && centered(x, fromX, toX);
    });
    if (!aligned || label.getAttribute('text-anchor') !== 'middle' || label.getAttribute('dominant-baseline') !== 'central'
        || (vertical && label.getAttribute('transform') !== 'rotate(90 ' + x + ' ' + y + ')')) {
      return 'misaligned: ' + label.textContent;
    }
    return (vertical ? 'vertical' : 'horizontal') + (route.classList.contains('bus-wire') ? ' bus' : ' wire');
  })`);
  assert(wireLabelKinds.every(kind => !kind.startsWith('misaligned')), JSON.stringify(wireLabelKinds));
  assert(wireLabelKinds.some(kind => kind.startsWith('horizontal')) && wireLabelKinds.some(kind => kind.startsWith('vertical')), JSON.stringify(wireLabelKinds));
  assert(wireLabelKinds.some(kind => kind.endsWith('bus')) && wireLabelKinds.some(kind => kind.endsWith('wire')), JSON.stringify(wireLabelKinds));
  assert(await evaluate("document.querySelectorAll('.junction').length") >= 1);
  await evaluate("document.getElementById('duration').value = 'step'");
  await wait("document.querySelector('#schematic [aria-label=reset]')", 'interactive input visible');
  await evaluate("document.querySelector('#schematic [aria-label=reset]').dispatchEvent(new MouseEvent('click', { bubbles: true }))");
  await wait("document.querySelector('#schematic [aria-label=reset] text:last-child').textContent === '1'", 'schematic click');
  const listedValue = name => evaluate(`[...document.querySelectorAll('.signal-name')].find(n => n.textContent === ${JSON.stringify(name)}).parentElement.querySelector('.signal-value').textContent`);
  assert.equal(await listedValue('reset'), '1');
  await click('cycle');
  await wait("document.getElementById('time-readout').textContent === '1 / 100 ns'", 'cycle step');
  assert.equal(await listedValue('reset'), '1');
  await waveClick(45, 1);
  await wait("/4[45](?:[.][0-9]+)? ns/.test(document.getElementById('status').textContent)", 'future waveform edit scheduled');
  assert.equal(await value('time-readout'), '1 / 100 ns');
  await waveClick(0, 1);
  await wait("document.getElementById('time-readout').textContent === '0 / 100 ns'", 'historical waveform edit');
  await wait("document.getElementById('preview').textContent.includes('已计算至 100 ns')", 'future resimulation');
  await wait("document.querySelector('#schematic [aria-label=reset] text:last-child').textContent === '0'", 'schematic and waveform agree after rewind');
  assert.equal(await listedValue('reset'), '0');
  await click('show-parts');
  assert(await evaluate(`(() => {
    const rows = [...document.querySelectorAll('#parts li')];
    const total = rows.reduce((sum, row) => sum + Number(row.querySelector('.part-quantity').textContent), 0);
    return total > 0 && Number(document.getElementById('inspector-count').textContent) === total;
  })()`), 'component count is the sum of instances');
  const pinPaint = `[...document.querySelectorAll('#schematic .schematic-wire, #schematic .symbol-pin')].map(pin => {
    const { stroke, strokeWidth, opacity, vectorEffect } = getComputedStyle(pin);
    return [stroke, strokeWidth, opacity, vectorEffect];
  })`;
  const normalPins = await evaluate(pinPaint);
  await click('critical-path');
  assert.equal(await evaluate("document.getElementById('critical-path').getAttribute('aria-pressed')"), 'true');
  assert(await evaluate(`(() => {
    const bounds = id => document.querySelector(id).getBoundingClientRect();
    const delay = bounds('#critical-delay'), zoom = bounds('.diagram-zoom'), canvas = bounds('#schematic');
    return delay.width > 0 && delay.top >= canvas.bottom && delay.left < canvas.left + 15
      && delay.right < zoom.left && zoom.right >= canvas.right - 10 && zoom.top >= canvas.bottom;
  })()`), 'critical delay and zoom controls occupy opposite ends below the drawing');
  const timing = await value('critical-delay');
  assert.match(timing, /[1-9]\d* (ps|ns)/);
  assert(await evaluate("document.querySelectorAll('.critical-wires path').length >= 2 && document.querySelectorAll('.critical-part').length >= 2"));
  const criticalStrokes = `(() => {
    const diagram = document.querySelector('#schematic svg');
    const highlights = [...diagram.querySelectorAll('.critical-wires path')];
    ${symbolPins}
    const ends = new Set(wireEnds.map(([p]) => p.join(' ')));
    const busEnds = new Set(wireEnds.filter(([, , wire]) => wire.matches('.bus-wire')).map(([p]) => p.join(' ')));
    const contacts = highlights.flatMap(path => {
      const points = path.getAttribute('d').slice(2).split(' L ');
      return [points[0], points.at(-1)];
    });
    if (!contacts.every(p => ends.has(p))) throw Error('highlight ends short of symbol');
    return {
      busWidth: parseFloat(getComputedStyle(diagram).getPropertyValue('--bus-width')),
      busPins: contacts.filter(p => busEnds.has(p)).length,
      strokes: [...new Set(highlights.map(node => {
        const { strokeWidth, vectorEffect } = getComputedStyle(node);
        return strokeWidth + ' ' + vectorEffect;
      }))],
    };
  })()`;
  assert.deepEqual(await evaluate(pinPaint), normalPins, 'highlight preserves signal paint on every pin');
  assert(await evaluate(`[...document.querySelectorAll('.critical-wires path')].every(path =>
    getComputedStyle(path).pointerEvents === 'none')`), 'highlight leaves tooltips and context menus accessible');
  const alignedPins = `[...document.querySelectorAll('.schematic-wire')].every(wire => {
    const d = wire.getAttribute('d');
    return getComputedStyle(wire).strokeLinecap === 'butt' && wire.nextElementSibling.getAttribute('d') === d
      && (!wire.matches('.bus-wire') || wire.previousElementSibling.getAttribute('d') === d);
  })`;
  assert(await evaluate(alignedPins), 'single wires and buses share their path with hit areas and outlines');
  const fittedStrokes = await evaluate(criticalStrokes);
  assert(fittedStrokes.busPins > 0, 'fixture includes critical bus pins');
  assert.deepEqual(fittedStrokes.strokes, ['2.6px non-scaling-stroke']);
  for (let step = 0; step < 10; step++) await click('diagram-out');
  await nextFrame();
  const settled = "document.querySelector('.diagram-layer:not(.zooming)')?.style.transform === ''";
  await wait(settled, 'zoomed-out SVG committed');
  assert(await evaluate(alignedPins), 'contacts remain continuous in overview');
  assert(await evaluate(`(() => {
    const wire = document.querySelector('.overview .schematic-wire:not(.bus-wire)');
    const { opacity, strokeOpacity } = getComputedStyle(wire);
    return opacity === '1' && strokeOpacity === '0.62' && getComputedStyle(wire.nextElementSibling).strokeWidth === '8px';
  })()`), 'overview fades only the stroke and preserves the wire hit area');
  const reducedStrokes = await evaluate(criticalStrokes);
  assert(reducedStrokes.busWidth < 1 && reducedStrokes.busWidth < fittedStrokes.busWidth);
  assert.equal(reducedStrokes.busPins, fittedStrokes.busPins);
  assert.deepEqual(reducedStrokes.strokes, fittedStrokes.strokes);
  assert.equal(await value('diagram-scale'), '11%');
  await click('diagram-fit');
  assert.equal(await value('diagram-scale'), '100%');
  await click('colors');
  assert(await evaluate(`(() => {
    const pick = key => document.querySelector('#canvas-colors [data-i18n=' + key + '] ~ input');
    const set = (c, value) => { c.value = value; c.dispatchEvent(new Event('input')); };
    const path = pick('criticalPath'), canvas = pick('canvasColor');
    const oldPath = path.value, oldCanvas = canvas.value;
    try {
      set(path, '#28d7ad'); set(canvas, '#354456');
      return ['.critical-wires path','.critical-part .schematic-node'].every(selector =>
        [...document.querySelectorAll(selector)].length && [...document.querySelectorAll(selector)].every(node => getComputedStyle(node).stroke === 'rgb(40, 215, 173)'))
        && getComputedStyle(document.querySelector('#critical-delay')).color === 'rgb(40, 215, 173)'
        && getComputedStyle(document.querySelector('#schematic')).backgroundColor === 'rgb(53, 68, 86)'
        && localStorage.getItem('--critical-color') === path.value && localStorage.getItem('--diagram-background') === canvas.value;
    } finally { set(path, oldPath); set(canvas, oldCanvas); }
  })()`));
  await evaluate("document.querySelector('#color-dialog button').click()");
  assert((await value('parts')).includes('$'));
  assert(await evaluate("new Set([...document.querySelectorAll('#parts input')].map(input => input.value)).size") > 1);
  await click('zero-delays');
  assert.equal(await value('critical-delay'), '关键路径 · 0 ps');
  assert((await wireDelays()).every(delay => delay === '0 ps' || delay === '—'));
  assert(await evaluate("[...document.querySelectorAll('#parts input')].every(input => input.value === '0')"));
  await click('reset-delays');
  assert.equal(await value('critical-delay'), timing);
  assert.deepEqual(await wireDelays(), initialDelays);
  await click('critical-path');
  assert.equal(await evaluate("document.getElementById('critical-path').getAttribute('aria-pressed')"), 'false');
  assert.equal(await evaluate("document.querySelectorAll('.critical-wires path, .critical-part, .critical-pin').length"), 0);
  await click('critical-path');
  assert(await evaluate("[...document.querySelectorAll('#parts input')].every(input => input.value !== '0')"));
  await click('show-signals');
  await wait("document.getElementById('signal-pane').hidden === false", 'inspector tabs switch');
  const unnamed = await evaluate(`(() => {
    const wire = [...document.querySelectorAll('.net-route')].find(wire => JSON.parse(wire.dataset.net)[0] === '@wire');
    if (!wire) return '';
    return wire.dataset.net;
  })()`);
  assert(unnamed, 'unnamed wire exists');
  await evaluate(`[...document.querySelectorAll('.net-route')].find(wire => wire.dataset.net === ${JSON.stringify(unnamed)}).querySelector('.wire-hit').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:500,clientY:450}))`);
  await wait("!document.getElementById('signal-menu').hidden", 'wire context menu');
  await evaluate("document.querySelector('#signal-menu button').click()");
  await wait("document.getElementById('wave-scroll').scrollTop > 0", 'added anonymous watch scrolled into view');
  await evaluate(`[...document.querySelectorAll('.net-route')].find(wire => wire.dataset.net === ${JSON.stringify(unnamed)}).querySelector('.wire-hit').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:500,clientY:450}))`);
  assert((await value('signal-menu')).includes('从波形观察窗移除'));
  await evaluate("document.querySelector('[aria-label=\"data_in 的显示进制\"]').click()");
  await evaluate("[...document.querySelectorAll('#signal-menu button')].find(button => button.textContent === '无符号十进制').click()");
  assert.equal(await evaluate("document.querySelector('[aria-label=\"data_in 的显示进制\"]').textContent"), 'DEC');
  assert.equal(await evaluate("document.querySelector('[aria-label=\"data_out 的显示进制\"]').textContent"), 'HEX');
  await evaluate("document.getElementById('wave-scroll').scrollTop = 0");
  await wait("document.querySelector('[title=\"data_in 的波形显示进制\"]')?.textContent === 'DEC'", 'wave radix follows inspector');
  await evaluate("document.querySelector('[title=\"data_in 的波形显示进制\"]').click()");
  assert(!(await value('signal-menu')).includes('从波形观察窗移除'));
  await evaluate("[...document.querySelectorAll('#signal-menu button')].find(b => b.textContent === '二进制').click()");
  assert.equal(await evaluate("document.querySelector('[aria-label=\"data_in 的显示进制\"]').textContent"), 'BIN');
  await wait("document.querySelector('.part[data-name=data_in] > title')?.textContent.includes('(BIN)')", 'port hover follows wave radix');
  assert.match(await listedValue('data_in'), /^[01]{4}$/);
  await evaluate("document.querySelector('[title=\"移除 data_in\"]').click()");
  assert.equal(await evaluate("[...document.querySelectorAll('#signals .signal-control')].find(button => button.querySelector('.signal-name').textContent === 'data_in').getAttribute('aria-pressed')"), 'false');
  assert.match(await listedValue('data_in'), /^[01]{4}$/);
  assert(await evaluate("getComputedStyle(document.querySelector('.watch-name')).cursor === 'default' && getComputedStyle(document.querySelector('#wave')).cursor === 'crosshair'"));
  assert(await evaluate("[...document.querySelectorAll('circle.inversion')].every(c => getComputedStyle(c).fill === 'none')"));
  // Click a real segment. The center of a branched path's bounding box may be empty.
  const wirePoint = await evaluate(`(() => {
    for (const path of document.querySelectorAll('#schematic .wire-hit')) {
      const length = path.getTotalLength();
      for (let d = 5; d < length; d += 10) {
        const p = path.getPointAtLength(d).matrixTransform(path.getScreenCTM());
        const x = Math.round(p.x), y = Math.round(p.y);
        if (document.elementFromPoint(x, y) === path) return { x, y };
      }
    }
  })()`);
  assert(wirePoint);
  webContents.sendInputEvent({ type: 'mouseMove', ...wirePoint });
  const wireLit = selector => `[...document.querySelectorAll('${selector} .schematic-wire')].some(w => {
    const base = document.createElement('span');
    base.style.color = w.getAttribute('stroke');
    const { stroke, filter } = getComputedStyle(w);
    return filter === 'none' && stroke !== 'none' && stroke !== base.style.color;
  })`;
  await wait(wireLit('.net-route:hover'), 'wire brightens on hover');
  for (const type of ['mouseDown', 'mouseUp']) webContents.sendInputEvent({ type, ...wirePoint, button: 'left', clickCount: 1 });
  webContents.sendInputEvent({ type: 'mouseMove', x: 15, y: 120 });
  await wait(wireLit('.net-route.pinned:not(:hover)'), 'wire stays bright after leaving it');
  const pinned = "document.querySelector('.net-route.pinned')?.dataset.net";
  const pinnedId = await evaluate(pinned);
  const viewport = "document.querySelector('#schematic svg').getAttribute('viewBox')";
  const position = "document.querySelector('#schematic svg').getScreenCTM()";
  const fitted = await evaluate(`[${position}.e, ${position}.f]`);
  // Sixteen wheel ticks reach 936% on a large diagram. Small fixtures can hit
  // the absolute zoom limit first. Large jumps must skip the preview.
  await evaluate(`(async () => {
    const host = document.getElementById('schematic');
    const svg = host.querySelector('svg');
    const layer = svg.parentElement;
    const { left, top, width, height } = host.getBoundingClientRect();
    let { a, e, f } = svg.getScreenCTM();
    let writes = 0;
    const observer = new MutationObserver(changes => writes += changes.length);
    observer.observe(svg, { attributes: true, attributeFilter: ['viewBox'] });
    for (let i = 0; i < 16; i++) {
      const clientX = Math.round(left + width / 2) + i;
      const clientY = Math.round(top + height / 2) - i;
      const next = Math.min(6, a * 1.15);
      e = clientX + (e - clientX) * next / a;
      f = clientY + (f - clientY) * next / a;
      a = next;
      host.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, clientX, clientY }));
      if (layer.style.transform) throw Error('scaled the layer before the frame');
    }
    await new Promise(requestAnimationFrame);
    observer.disconnect();
    const actual = svg.getScreenCTM();
    if (writes !== 1) throw Error('expected one viewport update, got ' + writes);
    if (Math.abs(actual.a - a) > .001 || Math.hypot(actual.e - e, actual.f - f) > .01)
      throw Error('wheel burst lost a zoom step or anchor');
    const margin = -parseFloat(layer.style.left);
    if (layer.style.transform || getComputedStyle(layer).willChange !== 'auto' ||
        margin > 576 / devicePixelRatio + 2 || layer.getBoundingClientRect().width > width + 2 * margin + .01)
      throw Error('zoom left an oversized layer');
    host.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, clientX: 500, clientY: 400 }));
    document.getElementById('diagram-fit').click();
  })()`);
  await nextFrame();
  assert.deepEqual(await evaluate(`[${position}.e, ${position}.f]`), fitted, 'fit overrides a queued zoom');
  assert.equal(await value('diagram-scale'), '100%');
  // A zoom-out must reveal content beyond the old SVG viewport before the
  // deferred redraw. Test hit detection as well as the transform matrix.
  await evaluate(`(async () => {
    const host = document.getElementById('schematic'), svg = host.querySelector('svg');
    const box = host.getBoundingClientRect();
    const clientX = Math.round(box.left + box.width / 2), clientY = Math.round(box.top + box.height / 2);
    const point = new DOMPoint(box.right + 8, clientY).matrixTransform(svg.getScreenCTM().inverse());
    const mark = document.createElementNS(svg.namespaceURI, 'circle');
    mark.setAttribute('cx', point.x);
    mark.setAttribute('cy', point.y);
    mark.setAttribute('r', 5 / svg.getScreenCTM().a);
    svg.append(mark);
    host.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, clientX, clientY }));
    await new Promise(requestAnimationFrame);
    const x = clientX + (box.right + 8 - clientX) / 1.15;
    if (!svg.parentElement.classList.contains('zooming') || document.elementFromPoint(x, clientY) !== mark)
      throw Error('zoom-out clipped offscreen content');
    mark.remove();
    document.getElementById('diagram-fit').click();
  })()`);
  assert(await evaluate(settled), 'fit clears the zoom-out preview');
  // Reverse direction over several frames, with a different cursor anchor on
  // each tick. Even when the ratio returns to one, the translation can change.
  const expected = await evaluate(`(async () => {
    const host = document.getElementById('schematic');
    const svg = host.querySelector('svg'), layer = svg.parentElement;
    const view = svg.getAttribute('viewBox');
    const { left, top, width, height } = host.getBoundingClientRect();
    let { a, e, f } = svg.getScreenCTM();
    for (const [deltaY, offset] of [[-100, 12], [100, -8], [-100, 0]]) {
      const clientX = Math.round(left + width / 2) + offset;
      const clientY = Math.round(top + height / 2) - offset;
      const ratio = deltaY < 0 ? 1.15 : 1 / 1.15;
      e = clientX + (e - clientX) * ratio;
      f = clientY + (f - clientY) * ratio;
      a *= ratio;
      host.dispatchEvent(new WheelEvent('wheel', { deltaY, clientX, clientY }));
      await new Promise(requestAnimationFrame);
      const style = getComputedStyle(layer);
      if (style.overflow !== 'clip' || style.willChange !== 'transform' || svg.getAttribute('viewBox') !== view)
        throw Error('expected a clipped preview with the original viewport');
      const m = svg.getScreenCTM();
      if (Math.abs(m.a - a) > .001 || Math.hypot(m.e - e, m.f - f) > .01)
        throw Error('preview moved away from the cursor');
    }
    return [a, e, f];
  })()`);
  await wait(settled, 'wheel preview released');
  const [scale, x, y] = await evaluate(`[${position}.a, ${position}.e, ${position}.f]`);
  assert(Math.abs(scale - expected[0]) < .001 && Math.hypot(x - expected[1], y - expected[2]) < .01,
    'final SVG agrees with the preview');
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.diagram-layer')).willChange"), 'auto');
  assert.equal(await value('diagram-scale'), '115%');
  const pan = await evaluate(viewport);
  const atPosition = (x, y) => `Math.abs(${position}.e - ${x}) < .01 && Math.abs(${position}.f - ${y}) < .01`;
  await dragHandle('schematic', 40, 30, async () => {
    await wait(atPosition(x + 40, y + 30), 'pan moves the visible diagram before button release');
    assert(await evaluate(wireLit('.net-route.pinned')), 'wire stays bright while panning');
    assert.equal(await evaluate(viewport), pan, 'dragging avoids changing the SVG viewport');
  });
  await wait("!document.getElementById('schematic').classList.contains('panning')", 'finish panning');
  assert(await evaluate(atPosition(x + 40, y + 30)), 'release preserves the translated position');
  await dragHandle('schematic', -12, -8);
  await wait(atPosition(x + 28, y + 22), 'successive pans accumulate');
  assert.equal(await value('diagram-scale'), '115%');
  await evaluate("document.getElementById('schematic').dispatchEvent(new WheelEvent('wheel',{deltaY:100,clientX:500,clientY:400,cancelable:true}))");
  await nextFrame();
  assert(await evaluate(atPosition(500 + (x + 28 - 500) / 1.15, 400 + (y + 22 - 400) / 1.15)),
    'zoom after panning stays anchored under the cursor');
  await click('diagram-fit');
  assert(await evaluate(settled), 'fit cancels an active preview');
  assert(await evaluate(atPosition(...fitted)), 'fit clears the pan offset');
  assert.equal(await evaluate(pinned), pinnedId, 'pan, zoom and fit preserve the pinned net');
  const clickShape = selector => evaluate(`document.querySelector('${selector}').dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
  await clickShape('.net-route:not(.pinned) .wire-hit');
  assert.notEqual(await evaluate(pinned), pinnedId);
  assert.equal(await evaluate("document.querySelectorAll('.net-route.pinned').length"), 1);
  await clickShape('.part:not(.action) .schematic-node');
  assert.equal(await evaluate(pinned), undefined);
  await clickShape('.net-route .wire-hit');
  assert(await evaluate(pinned));
  await clickShape('#schematic svg');
  assert.equal(await evaluate(pinned), undefined);
  console.log('OK wire hover, pin, pan, switch and click-away');
  console.log('OK schematic header and footer, relative zoom, mouse wheel, panning, fit and palette');
  await mkdir('.test-output', { recursive: true });
  await writeFile('.test-output/workbench.png', (await webContents.capturePage()).toPNG());
  await switchLayout('less', 'hidden');
  await evaluate("for (const id of ['mode-gate','mode-rtl','mode-gate','mode-rtl']) document.getElementById(id).click()");
  await wait("document.querySelector('#schematic[aria-busy=false][aria-labelledby=mode-rtl] svg')", 'rapid mode switches');
  assert.deepEqual(synthesisModes, ['rtl', 'gate', 'rtl']);
  assert.deepEqual(synthesisScripts, [customScript, timingScript, customScript]);
  assert.equal(await evaluate("document.getElementById('workspace').dataset.editor"), 'hidden');
  await switchLayout('more', 'split');
  await click('settings');
  await setTemplate('timing');
  const brokenScript = timingScript.replace('wreduce', 'unknown_test_pass');
  await editField('yosys-script', brokenScript);
  await click('settings-save');
  await click('synthesize');
  await wait("!document.getElementById('synthesize').disabled && document.getElementById('log').textContent.includes('unknown_test_pass')", 'custom command failure in log');
  await click('settings');
  assert.equal(await scriptText(), brokenScript);
  await click('script-reset');
  await click('settings-save');
  await click('synthesize');
  await wait("!document.getElementById('synthesize').disabled && document.getElementById('log').textContent.includes('Longest topological path')", 'timing script runs after reset');
  await click('settings');
  await setTemplate('gate');
  await click('settings-save');
  await buildMode('rtl');
  await wait("document.querySelector('#schematic[aria-busy=false][aria-labelledby=mode-rtl] svg')", 'return to saved RTL profile');
  const source = process.env.VERILOG_IDE_SMOKE_SOURCE;
  if (source) {
    ipcMain.removeHandler('open');
    ipcMain.handle('open', async () => [{ id: 'routing-fixture', name: basename(source), path: source, text: await readFile(source, 'utf8') }]);
    await click('open');
    await wait("document.getElementById('tabs').textContent.includes('Lab5_6.v')", 'real workspace sample');
    for (const mode of ['rtl', 'gate']) {
      await buildMode(mode);
      await wait(`document.getElementById('net-status').textContent.includes('${mode === 'gate' ? '门级' : 'RTL'}') && document.querySelector('#schematic svg[aria-label=Lab5_6] .schematic-wire')`, mode + ' Lab5_6 routes');
      const nets = await evaluate("document.querySelectorAll('#schematic .net-route').length");
      assert(await checkCircles(), mode + ' circles retain equal screen dimensions');
      assert(await evaluate("document.querySelectorAll('.critical-wires path').length >= 2"));
      console.log('Lab5_6', mode, await value('critical-delay'));
      assert(nets > (mode === 'gate' ? 100 : 20));
      await checkWires('Lab5_6 ' + mode);
      const geometry = await evaluate(`(() => {
        const parts = [...document.querySelectorAll('#schematic .part')].map(group => ({
          x: group.transform.baseVal.getItem(0).matrix.e,
          type: group.querySelector('.schematic-node').classList[1],
        }));
        const xs = parts.map(p => p.x);
        return { columns: new Set(xs).size, parts: parts.length,
          io: parts.every(p => ['clock','input','inout'].includes(p.type) ? p.x === Math.min(...xs)
            : p.type === 'output' ? p.x === Math.max(...xs) : p.x > Math.min(...xs) && p.x < Math.max(...xs)) };
      })()`);
      assert(geometry.io && geometry.columns >= (mode === 'gate' ? 5 : 3));
      console.log(geometry);
      console.log(`OK Lab5_6 ${mode}: ${nets} routed nets`);
      await writeFile(`.test-output/lab-${mode}.png`, (await webContents.capturePage()).toPNG());
    }
  }
  const lab6 = process.env.VERILOG_IDE_SMOKE_LAB6;
  if (lab6) {
    ipcMain.removeHandler('open');
    const files = await Promise.all(['Lab6_1.v', 'Lab6_2.v'].map(async name => {
      const path = require('node:path').join(lab6, name);
      return { id: name, name, path, text: await readFile(path, 'utf8') };
    }));
    ipcMain.handle('open', async () => files);
    await click('open'); await wait("document.getElementById('tabs').textContent.includes('Lab6_2.v')", 'ALU fixtures');
    await click('settings');
    await evaluate("document.getElementById('top').value='ALU'; document.getElementById('settings-save').click()");
    await buildMode('rtl');
    await wait("document.querySelector('#schematic svg[aria-label=ALU] .bus-adapter')", 'ALU adapters');
    assert.deepEqual(await evaluate(`(() => {
      ${symbolPins}
      return ['src1', '$8'].map(name => symbolPins(document.querySelector('.part[data-name="' + name + '"]')).length);
    })()`), [1, 3]);
    await checkWires('Lab6 ALU');
    const adapterGeometry = await evaluate(`(() => {
      ${symbolPins}
      const labels = [];
      for (const group of document.querySelectorAll('.bus-adapter')) {
        const bar = group.querySelector('line.bus-bar');
        if (!bar || group.querySelector('rect, .schematic-text') || bar.x1.baseVal.value !== bar.x2.baseVal.value) return 'unexpected bar shape';
        const x = bar.x1.baseVal.value;
        const pins = symbolPins(group);
        const texts = [...group.querySelectorAll('.schematic-label')];
        if (pins.length !== texts.length) return 'unexpected bar pin count';
        for (const text of texts) {
          const bounds = text.getBBox();
          const right = text.getAttribute('text-anchor') === 'start';
          const pin = pins.find(p => p.x === x && p.y === Number(text.getAttribute('y')) + 3 &&
            p.outerY === p.y && (p.outerX > x) === right);
          if (!pin) return 'disconnected bar pin';
          const outer = pin.outerX;
          if (bounds.x < Math.min(outer, x) || bounds.x + bounds.width > Math.max(outer, x)) return 'label outside pin: ' + JSON.stringify({label: text.firstChild.textContent, x, outer, bounds: [bounds.x, bounds.width], count: text.getNumberOfChars(), anchor:text.getAttribute('text-anchor'), font:getComputedStyle(text).font});
          labels.push(text.firstChild.textContent);
        }
      }
      return labels;
    })()`);
    assert(Array.isArray(adapterGeometry), String(adapterGeometry));
    assert(adapterGeometry.includes('32×sel[0]'), 'replicated select: ' + adapterGeometry.join(', '));
    assert(adapterGeometry.includes('$8.B[31:0]'), 'qualified XNOR input: ' + adapterGeometry.join(', '));
    assert(adapterGeometry.includes("31'b0"), 'zero padding: ' + adapterGeometry.join(', '));
    const curves = await evaluate(`(() => {
      ${symbolPins}
      const kinds = new Set();
      for (const body of document.querySelectorAll('.schematic-node.xor, .schematic-node.xnor')) {
        const group = body.parentNode;
        const arc = group.querySelector('path.symbol-detail');
        kinds.add(body.classList[1]);
        const inputs = symbolPins(group).filter(pin => pin.outerX < pin.x);
        if (!inputs.length) return [];
        for (const pin of inputs) {
          let low = 0, high = arc.getTotalLength();
          for (let i = 0; i < 24; i++) {
            const mid = (low + high) / 2;
            if (arc.getPointAtLength(mid).y < pin.y) low = mid; else high = mid;
          }
          const point = arc.getPointAtLength((low + high) / 2).matrixTransform(arc.transform.baseVal.consolidate().matrix);
          if (pin.outerY !== pin.y || Math.abs(point.x - pin.x) > 0.05) return [];
        }
      }
      return [...kinds].sort();
    })()`);
    assert.deepEqual(curves, ['xnor', 'xor'], 'all XOR and XNOR inputs land on the outer arc');
    assert(await evaluate("document.querySelectorAll('.critical-wires path').length > 1"));
    const width = await evaluate("document.querySelector('.part[data-name=src1] .schematic-node').getBBox().width");
    await evaluate("document.querySelector('.part[data-name=src1]').dispatchEvent(new MouseEvent('click',{bubbles:true}))");
    const binary = '1' + '0'.repeat(30) + '1';
    await evaluate(`document.getElementById('value-radix').value='bin'; document.getElementById('value-radix').dispatchEvent(new Event('change')); document.getElementById('value-input').value='${binary}'; document.getElementById('value-form').requestSubmit()`);
    await wait(`document.querySelector('.part[data-name=src1] text:last-child')?.textContent === '${binary}'`, 'all 32 bits displayed');
    await wait(`document.querySelector('.part[data-name=src1] .schematic-node')?.getBBox().width > ${width}`, 'port layout resized for binary');
    assert(await evaluate("document.querySelector('.part[data-name=src1] text:last-child').getBBox().width < document.querySelector('.part[data-name=src1] .schematic-node').getBBox().width"));
    assert.equal(await evaluate("document.querySelector('[aria-label=\"src1 的显示进制\"]').textContent"), 'BIN');
    assert(await evaluate("document.querySelector('.net-route[data-net*=src1] title').textContent.includes('32 bit') && document.querySelector('.net-route[data-net*=src1] title').textContent.includes('(BIN)')"));
    await click('cycle');
    await wait("[...document.querySelectorAll('.net-route title')].some(t => /arithmetic_b · 32 bit · 7FFFFFFE/.test(t.textContent))", 'XNOR result across replicated and sliced buses');
    await evaluate("document.querySelector('.net-route[data-net*=src0] .wire-hit').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:700,clientY:190}))");
    await evaluate(`(() => {
      const choice = document.querySelector('#signal-menu select');
      choice.value = [...choice.options].find(o => o.text === 'arithmetic_a').value;
      choice.dispatchEvent(new Event('change'));
      [...document.querySelectorAll('#signal-menu button')].find(b => b.textContent === '二进制').click();
    })()`);
    assert.equal(await evaluate("document.querySelector('[aria-label=\"arithmetic_a 的显示进制\"]').textContent"), 'BIN');
    assert.equal(await evaluate("document.querySelector('[aria-label=\"src0 的显示进制\"]').textContent"), 'HEX');
    assert(await evaluate("document.querySelector('.net-route[data-net*=src0] title').textContent.includes('arithmetic_a · 32 bit · ' + '0'.repeat(32) + ' (BIN)')"));
    await writeFile('.test-output/lab6-alu.png', (await webContents.capturePage()).toPNG());
    console.log('OK Lab6 ALU: 32-bit src1 trunk, XNOR A/B/Y, replicated select, synchronized binary port value');
  }
  ipcMain.removeHandler('open');
  ipcMain.handle('open', async () => [{id:'tri_test',name:'tri_test.v',text:
    `module tri_test(input [15:0] a, input [63:0] data, input en, output [15:0] y, k, output [63:0] wide, mux_y);
       assign y=en?a:16'bz; assign k=en?16'hbeef:16'bz; assign wide=en?64'h123456789abcdef0:64'bz;
       assign mux_y=en?64'hdeadbeef01234567:data; endmodule
     module tri_gate(input a,en, output y,k,t);
       bufif1 u0(y,a,en); bufif1 u1(k,1'b1,en); bufif1 u2(t,1'b0,en); endmodule
     module gate_outlines(input a,b,c, output y);
       wire inverted = ~a;
       wire mixed = inverted ^ b;
       assign y = mixed ~^ c;
     endmodule
     module long_ports(input a, output y);
       child u(.incoming_data_with_a_long_name(a), .outgoing_data_with_a_long_name(y));
     endmodule
     module child(input incoming_data_with_a_long_name, output outgoing_data_with_a_long_name);
       assign outgoing_data_with_a_long_name = ~incoming_data_with_a_long_name;
     endmodule
     module bus_fanout(input [7:0] a,b, input sel, output reg [7:0] c, output [7:0] temp);
       assign temp = {a[7:1], 1'b1};
       always @* case (sel)
         1'b0: c = a;
         1'b1: c = b;
       endcase
     endmodule
     module binary_select(input [7:0] d0, d1, d2, d3, input [1:0] sel, output [7:0] y);
       wire [3:0][7:0] data = {d3, d2, d1, d0};
       assign y = data[sel];
     endmodule
     module feedback_loop(input a, b, output y);
       wire w;
       assign w = y ^ a;
       assign y = w & b;
     endmodule
     module through_path(input [7:0] a, b, output [5:0] y);
       wire [7:0] res, mem_addr;
       path_alu alu(a, b, res);
       path_lsu lsu(res, mem_addr);
       path_memory data_memory(mem_addr, y);
     endmodule
     module path_alu(input [7:0] a, b, output [7:0] res);
       assign res = a ^ b;
     endmodule
     module path_lsu(input [7:0] addr, output [7:0] mem_addr);
       path_alignment alignment(addr, mem_addr);
     endmodule
     module path_alignment(input [7:0] addr, output [7:0] aligned);
       assign aligned = {addr[7:2], 2'b00};
     endmodule
     module memory_test(input clk,we,input [1:0] a,input [7:0] d,output [7:0] y,z,b);
       reg [7:0] high[0:3];
       initial high[0]=8'h34;
       always @(posedge clk) if(!we) high[a]<=~d;
       assign b=high[a];
       reg [7:0] ram[0:3],rom[0:3];
       initial begin ram[0]=7;rom[0]=12;rom[1]=13;rom[2]=8;rom[3]=9;end
       always @(posedge clk) if(we) ram[a]<=d;
       assign y=ram[a];assign z=rom[a];
     endmodule
     module path_memory(input [7:0] addr, output [5:0] y);
       assign y = addr[7:2] ^ 6'b101010;
     endmodule`}]);
  await click('open');
  await wait("document.getElementById('tabs').textContent.includes('tri_test.v')", 'tri-state fixture');
  assert.equal(await evaluate("document.querySelector('#tabs [aria-selected=true]').dataset.kind"), 'V');
  await click('settings');
  await setTemplate('rtl');
  await editField('yosys-script', rtlScript.replace('write_json design.json', 'tribuf\nwrite_json design.json'));
  await editField('top', 'tri_test');
  await click('settings-save');
  await buildMode('rtl');
  await wait("document.querySelectorAll('#schematic svg[aria-label=tri_test] .schematic-node.tribuf').length === 3", 'tri-state buffers');
  const busMatchesLegend = state => `(() => {
    const value = document.querySelector('.watch-name[title=y] + .watch-value');
    const dot = document.querySelector('#legend [data-state=${state}] i');
    return value?.textContent === '${state}'.repeat(4) && getComputedStyle(value).color === getComputedStyle(dot).backgroundColor;
  })()`;
  // At t=0 the buffer is still propagating. The disabled output settles to Z.
  await wait(busMatchesLegend('X'), 'unknown bus uses the X color');
  await click('cycle');
  await wait(busMatchesLegend('Z'), 'high impedance bus uses the Z color');
  console.log('OK bus value follows the X and Z legend across propagation delay');
  async function checkSymbolBounds(kind) {
    const geometry = await evaluate(`[...document.querySelectorAll('.schematic-node.${kind}')].map(body => {
      const labels = [...body.parentNode.querySelectorAll('.${kind === 'mux' ? 'mux-caption' : 'tribuf-label'}')];
      const matrix = body.transform.baseVal.consolidate().matrix;
      const inverse = matrix.inverse();
      const boxes = labels.map(l => l.getBBox());
      if ('${kind}' === 'tribuf') {
        const names = labels.map(l => l.firstChild.textContent).sort().join(',');
        if (names !== 'A,Y') return names;
        const triangle = body.getBBox(), width = triangle.width * matrix.a;
        const tip = new DOMPoint(triangle.x + triangle.width, triangle.y + triangle.height / 2).matrixTransform(matrix);
        const output = boxes[labels.findIndex(l => l.firstChild.textContent === 'Y')];
        const gap = tip.x - output.x - output.width;
        if (Math.abs(width - 122 / 3) > .01 || Math.abs(triangle.height * matrix.d - 40) > .01 ||
            gap <= 0 || gap >= width * .45) return {width,gap,height:triangle.height};
      }
      const fits = boxes.every((b,i) => [b.x-1.5,b.x+b.width+1.5].every(x => [b.y-1.5,b.y+b.height+1.5].every(y =>
        body.isPointInFill(new DOMPoint(x,y).matrixTransform(inverse)))) &&
        boxes.slice(i+1).every(other => b.x+b.width < other.x || other.x+other.width < b.x || b.y+b.height < other.y || other.y+other.height < b.y));
      return fits || {body:body.getAttribute('d'), labels:boxes.map((b,i)=>[labels[i].textContent,b.x,b.y,b.width,b.height])};
    })`);
    assert(geometry.length && geometry.every(g => g === true), kind + ' label bounds: ' + JSON.stringify(geometry));
  }
  assert(await evaluate(`[...document.querySelectorAll('.mux-caption')].some(label =>
    label.firstChild.textContent === 'B=D…' && label.querySelector('title')?.textContent === 'B=DEADBEEF01234567')`));
  for (let i=0; i<2; i++) {
    await checkSymbolBounds('tribuf');
    await checkSymbolBounds('mux');
    await click('diagram-in');
  }
  await click('settings');
  await evaluate("document.getElementById('top').value='tri_gate'; document.getElementById('script-reset').click(); document.getElementById('settings-save').click()");
  await buildMode('gate');
  await wait("document.querySelectorAll('#schematic svg[aria-label=tri_gate] .schematic-node.tribuf').length === 3", 'three separately mapped TBUFs');
  await click('show-parts');
  assert(await evaluate(`(() => {
    const rows = [...document.querySelectorAll('#parts li')];
    const total = rows.reduce((sum, row) => sum + Number(row.querySelector('.part-quantity').textContent), 0);
    return total > rows.length && Number(document.getElementById('inspector-count').textContent) === total;
  })()`), 'repeated component types count once per instance');
  assert.equal(await evaluate("[...document.querySelectorAll('.part-row')].find(r=>r.querySelector('.part-name').textContent==='$_TBUF_').querySelector('.part-quantity').textContent"), '3');
  console.log('OK component badge sums all instances, including three identical TBUFs');
  assert(await evaluate("[...document.querySelectorAll('.schematic-node.tribuf')].every(body => body.parentNode.querySelector('title').textContent.includes('$_TBUF_'))"));
  await checkSymbolBounds('tribuf');
  const topControl = `(() => {
    ${symbolPins}
    return [...document.querySelectorAll('.schematic-node.mux, .schematic-node.tribuf')].every(body => {
      const controls = [...body.parentNode.querySelectorAll('.control-caption')];
      const pins = symbolPins(body.parentNode);
      const inverse = body.transform.baseVal.consolidate().matrix.inverse();
      return controls.length && controls.every(control => pins.some(pin =>
        pin.outerY <= 0 && pin.y > 0 && pin.outerX === pin.x && pin.x + 4 === Number(control.getAttribute('x'))
        && body.isPointInStroke(new DOMPoint(pin.x, pin.y).matrixTransform(inverse))));
    });
  })()`;
  assert(await evaluate(topControl));
  await checkWires('tri-state');
  assert.equal(await evaluate("document.querySelectorAll('.part:has(.schematic-node.tribuf) .symbol-pin title').length"), 2,
    'only the two constant inputs retain individual pin strokes and tooltips');
  console.log('OK tri-state symbols preserve their size and route their controls from above');
  await click('settings');
  await setTemplate('rtl');
  await evaluate("document.getElementById('top').value='gate_outlines'; document.getElementById('optimize').click(); document.getElementById('settings-save').click()");
  await buildMode('rtl');
  await wait("document.querySelector('#schematic svg[aria-label=gate_outlines] .schematic-node.xnor')", 'NOT, XOR and XNOR in one path');
  await checkWires('gate outlines');
  assert(await evaluate(`(() => {
    const [xor, xnor] = ['xor', 'xnor'].map(kind => document.querySelector('.schematic-node.' + kind));
    const bubble = xnor.parentNode.querySelector('circle.inversion');
    const tip = xnor.getBBox().x + xnor.getBBox().width;
    const artwork = xnor.transform.baseVal.consolidate().matrix;
    return xor.getAttribute('d') === xnor.getAttribute('d') && xor.getAttribute('transform') === xnor.getAttribute('transform')
      && bubble.cx.baseVal.value - bubble.r.baseVal.value === tip * artwork.a + artwork.e
      && xor.parentNode.querySelector('.symbol-detail').getAttribute('d') === xnor.parentNode.querySelector('.symbol-detail').getAttribute('d');
  })()`), 'XNOR adds the bubble without changing the XOR artwork');
  await click('colors');
  await evaluate(`for (const [selector, color] of [['#color-other-colorBorder + input', '#7554b0'], ['#canvas-colors [data-i18n=criticalPath] ~ input', '#28d7ad']]) {
    const input = document.querySelector(selector);
    input.value = color;
    input.dispatchEvent(new Event('input'));
  }`);
  await evaluate("document.querySelector('#color-dialog button').click()");
  const outlines = () => evaluate(`['not', 'xor', 'xnor'].map(kind => {
    const body = document.querySelector('#schematic .schematic-node.' + kind);
    const group = body.parentElement;
    const outline = getComputedStyle(body);
    const details = [...group.querySelectorAll('.symbol-detail, .inversion')].map(node => {
      const style = getComputedStyle(node);
      return style.fill === 'none' && style.stroke === outline.stroke
        && style.strokeWidth === outline.strokeWidth && style.vectorEffect === outline.vectorEffect;
    });
    return [outline.stroke, group.classList.contains('critical-part'), details];
  })`);
  assert.deepEqual(await outlines(), [
    ['rgb(40, 215, 173)', true, [true]],
    ['rgb(40, 215, 173)', true, [true]],
    ['rgb(40, 215, 173)', true, [true, true]],
  ]);
  await click('critical-path');
  assert.deepEqual(await outlines(), [
    ['rgb(117, 84, 176)', false, [true]],
    ['rgb(117, 84, 176)', false, [true]],
    ['rgb(117, 84, 176)', false, [true, true]],
  ]);
  console.log('OK NOT, XOR and XNOR details follow the critical-path and component border colors');
  await click('settings');
  await evaluate("document.getElementById('top').value='long_ports'; document.getElementById('settings-save').click()");
  await buildMode('rtl');
  await wait("document.querySelector('#schematic svg[aria-label=long_ports] .schematic-node.module')", 'custom module with long ports');
  const moduleLabels = await evaluate(`(() => {
    const body = document.querySelector('#schematic .schematic-node.module');
    const labels = [...body.parentNode.querySelectorAll('.schematic-label')];
    const [input, output] = labels.map(label => label.getBBox());
    const box = body.getBBox();
    return {
      captions: labels.map(label => label.textContent),
      fits: box.x < input.x && input.x + input.width + 7 <= output.x
        && output.x + output.width < box.x + box.width,
    };
  })()`);
  assert.deepEqual(moduleLabels, {
    captions: ['incoming_data_with_a_long_name', 'outgoing_data_with_a_long_name'],
    fits: true,
  });
  console.log('OK custom module port labels fit with a gap between them');
  await click('settings');
  await evaluate("document.getElementById('top').value='bus_fanout'; document.getElementById('optimize').click(); document.getElementById('settings-save').click()");
  await buildMode('rtl');
  await wait("document.querySelector('#schematic svg[aria-label=bus_fanout] .bus-direction')", 'direction markers on bus adapters');
  await checkWires('bus fanout');
  const busFanout = await evaluate(`(() => {
    const parts = [...document.querySelectorAll('#schematic .bus-adapter')];
    const marker = part => {
      const bar = part.querySelector('.bus-bar');
      const mark = part.querySelector('text.bus-direction');
      const label = part.querySelector('.schematic-label');
      if (!bar || !mark || !label || mark.textContent !== '>') return false;
      const x = bar.x1.baseVal.value;
      const top = bar.y1.baseVal.value;
      const bottom = bar.y2.baseVal.value;
      const halfWidth = parseFloat(getComputedStyle(bar).strokeWidth) / 2;
      const bounds = mark.getBBox();
      const style = getComputedStyle(mark);
      const labelStyle = getComputedStyle(label);
      return mark.x.baseVal.getItem(0).value === x && mark.y.baseVal.getItem(0).value === (top + bottom) / 2
        && bounds.x >= x - halfWidth && bounds.x + bounds.width <= x + halfWidth
        && bounds.y >= top && bounds.y + bounds.height <= bottom
        && style.fill === labelStyle.fill && parseFloat(style.fontSize) < parseFloat(labelStyle.fontSize);
    };
    const labels = [...document.querySelectorAll('#schematic .wire-label')].map(label => label.textContent);
    const mux = document.querySelector('.schematic-node.mux').parentElement;
    const candidates = [...mux.querySelectorAll('.mux-caption')].map(label => label.firstChild.textContent);
    return {
      marked: parts.some(part => part.dataset.name === '@split') && parts.every(marker),
      input: candidates.includes('B0') && candidates.includes('B1'),
      alias: labels.some(label => label.includes('temp[7:1]')),
    };
  })()`);
  assert.deepEqual(busFanout, { marked: true, input: true, alias: false });
  assert(await evaluate(topControl));
  console.log('OK adapters show direction and PMUX candidates have independent input pins');
  await click('settings');
  await evaluate("document.getElementById('top').value='binary_select'; document.getElementById('settings-save').click()");
  await buildMode('rtl');
  await wait("document.querySelector('#schematic svg[aria-label=binary_select] .schematic-node.mux')", 'binary-select mux');
  assert(await evaluate(topControl));
  assert.deepEqual(await evaluate(`[...document.querySelector('.schematic-node.mux').parentElement.querySelectorAll('.mux-caption')]
    .map(label => label.firstChild.textContent).filter(name => /^D[0-3]$/.test(name))`), ['D0','D1','D2','D3']);
  await checkWires('binary-select mux with a vertical control');
  await click('settings');
  await evaluate("document.getElementById('top').value='feedback_loop'; document.getElementById('settings-save').click()");
  await buildMode('rtl');
  await wait("document.querySelector('#schematic svg[aria-label=feedback_loop]')", 'combinational feedback schematic');
  await click('critical-path');
  const feedback = await evaluate(`document.querySelector('#critical-delay .feedback-detail')?.textContent`);
  assert(feedback?.includes('环路') && feedback.includes(' → ') && feedback.includes('受影响终点 y'), feedback);
  await click('critical-path');
  console.log('OK feedback diagnostics display the loop and the affected endpoint');
  await click('settings');
  await evaluate("document.getElementById('top').value='through_path'; document.getElementById('settings-save').click()");
  await buildMode('rtl');
  await wait("document.querySelector('#schematic svg[aria-label=through_path] .part[data-name=data_memory]')", 'hierarchical path through an address slice');
  const addressTitle = await evaluate(`[...document.querySelectorAll('.wire-hit title')]
    .find(title => title.textContent.includes('mem_addr · 8 bit'))?.textContent`);
  assert.match(addressTitle, /到达延迟 · [1-9]\d* ps/, 'constant low lanes preserve the aligned bus delay');
  await click('show-signals');
  const groups = () => evaluate(`[...document.querySelectorAll('#signals .scope-toggle')].map(b => [b.querySelector('.group-name').textContent,b.getAttribute('aria-expanded')])`);
  const toggleGroup = name => evaluate(`[...document.querySelectorAll('#signals .scope-toggle')].find(b => b.querySelector('.group-name').textContent === ${JSON.stringify(name)}).click()`);
  const filterSignals = text => evaluate(`(() => {
    const input = document.querySelector('#signal-filter');
    input.value = ${JSON.stringify(text)};
    input.dispatchEvent(new Event('input'));
  })()`);
  const initialGroups = await groups();
  assert.deepEqual(initialGroups[0], ['through_path','true']);
  assert.deepEqual(initialGroups.slice(1).sort(), [['alu','false'],['data_memory','false'],['lsu','false']]);
  await toggleGroup('lsu');
  const expandedGroups = await groups();
  assert(expandedGroups.some(([name,state]) => name === 'alignment' && state === 'false'));
  const signalsFirst = "document.querySelector('#signals .signal-group ~ .signal-row') === null";
  assert(await evaluate(signalsFirst), 'local signals precede child modules at every level');
  const fullCount = await value('inspector-count');
  await filterSignals('THROUGH_PATH');
  assert.equal(await value('inspector-count'), fullCount, 'search also matches top module name');
  assert.equal(await evaluate("document.querySelectorAll('#signals .signal-row').length"), Number(fullCount));
  await filterSignals('not_a_signal');
  assert.equal(await value('inspector-count'), '0');
  assert(await evaluate("!document.querySelector('#no-signals').hidden"));
  await filterSignals('lsu');
  assert(await evaluate(signalsFirst), 'filtered signals also precede child modules');
  await filterSignals('LSU.alignment.aligned');
  assert.equal(await value('inspector-count'), '1');
  assert(await evaluate("document.querySelector('#no-signals').hidden"));
  assert.equal(await evaluate("document.querySelectorAll('#signals .signal-row').length"), 1);
  assert.equal(await evaluate("document.querySelector('#signals .signal-name').textContent"), 'aligned');
  assert((await groups()).every(([,state]) => state === 'true'));
  await filterSignals('');
  assert.deepEqual(await groups(), expandedGroups);
  await toggleGroup('alignment');
  const nested = "document.querySelector('#signals .signal-name[title=\"lsu.alignment.aligned\"]')";
  await evaluate(nested + ".parentElement.click()");
  await toggleGroup('through_path');
  assert.deepEqual(await groups(), [['through_path','false']]);
  await toggleGroup('through_path');
  await click('show-parts');
  await click('show-signals');
  assert.equal(await evaluate(nested + ".parentElement.getAttribute('aria-pressed')"), 'true');
  await evaluate(nested + ".parentElement.click()");
  console.log('OK hierarchical signal expansion, search and watch state');
  await click('critical-path');
  const addressPath = await evaluate(`(() => {
    const contact = (partName, pinName) => {
      const part = document.querySelector('.part[data-name="' + partName + '"]');
      const label = [...part.querySelectorAll('.schematic-label')].find(node => node.textContent === pinName);
      const right = label.getAttribute('text-anchor') === 'end';
      const body = part.querySelector('.schematic-node').getBBox();
      const group = part.transform.baseVal.getItem(0).matrix;
      return { x: group.e + body.x + (right ? body.width : 0), y: group.f + Number(label.getAttribute('y')) - 4 };
    };
    const matches = (point, contact) => Math.abs(point.x - contact.x) < .01 && Math.abs(point.y - contact.y) < .01;
    const painted = (from, to) => !!from && !!to && [...document.querySelectorAll('#schematic .critical-wires path')].some(path => {
      const start = path.getPointAtLength(0);
      const end = path.getPointAtLength(path.getTotalLength());
      return matches(start, from) && matches(end, to);
    });
    return [painted(contact('alu', 'res'), contact('lsu', 'addr')),
      painted(contact('lsu', 'mem_addr'), contact('data_memory', 'addr'))];
  })()`);
  assert.deepEqual(addressPath, [true, true], 'highlight both routed nets across hierarchical address forwarding');
  const topDelay = await value('critical-delay');
  for (const instance of ['lsu', 'alignment']) {
    await evaluate(`document.querySelector('.part[data-name=${instance}]').dispatchEvent(new MouseEvent('click'))`);
    await wait(`document.querySelector('#schematic svg[aria-label$=" / ${instance}"] .critical-wires path')`, 'critical wires inside ' + instance);
    assert.equal(await value('critical-delay'), topDelay);
  }
  await evaluate("document.querySelector('#scope-path button').click()");
  await wait("document.querySelector('.part[data-name=data_memory]')", 'back to top');
  await evaluate("document.querySelector('.part[data-name=data_memory]').dispatchEvent(new MouseEvent('click'))");
  assert.equal(await value('scope-name'), 'through_path / data_memory');
  assert.equal(await value('critical-delay'), topDelay);
  await click('critical-path');
  await evaluate("document.querySelector('#scope-path button').click()");
  assert.equal(await value('scope-name'), 'through_path');
  console.log('OK critical path follows both wires across a nested module feedthrough');
  await click('settings');
  await evaluate("document.getElementById('top').value='memory_test'; document.getElementById('settings-save').click()");
  await wait("document.getElementById('build-state').classList.contains('stale')", 'stale synthesis in status bar');
  await buildMode('rtl');
  await wait("document.querySelector('#schematic svg[aria-label=memory_test]')", 'memory schematic');
  await click('show-memory');
  assert.equal(await evaluate("document.querySelectorAll('.memory-list button').length"), Number(await value('inspector-count')));
  assert.match(await evaluate("document.querySelector('#memory-pane button[title=ram] small').textContent"), /^\d+ × \d+$/);
  const word = "document.querySelector('#memory-editor [data-index=\"0\"]')?.textContent";
  const setWord = async text => {
    await click('mem-edit');
    await wait("document.querySelector('#memory-change').open", 'word editor');
    await evaluate(`document.querySelector('#memory-change textarea').value=${JSON.stringify(text)};document.querySelector('#memory-change .primary').click()`);
  };
  await evaluate("document.querySelector('#memory-pane button[title=ram]').click()");
  await wait(word + " === '07'", 'RAM initial value');
  assert(await evaluate("document.querySelector('#mem-live').checked && !document.querySelector('#mem-apply').getClientRects().length"));
  assert.equal(await value('mem-selection'), '0x00 · 07 · HEX');
  assert.equal(await value('mem-page'), '1 / 1');
  assert(await evaluate(`(() => {
    const grid = document.querySelector('.mem-grid');
    return getComputedStyle(grid.querySelector('thead th')).position === 'sticky'
      && getComputedStyle(grid.querySelector('tbody th')).position === 'sticky'
      && document.querySelectorAll('.mem-key span').length === 5;
  })()`));
  await click('mem-more');
  await wait("document.querySelector('#mem-files:popover-open')", 'memory import/export menu');
  assert.equal(await evaluate("document.querySelectorAll('#mem-file option').length"), 6);
  await key('Escape');
  await wait("!document.querySelector('#mem-files:popover-open')", 'close memory file menu');
  const selectMemoryFormat = (id, option) => evaluate(`(() => {
    const control = document.getElementById('mem-' + ${JSON.stringify(id)});
    control.value = ${JSON.stringify(option)};
    control.dispatchEvent(new Event('change'));
  })()`);
  await selectMemoryFormat('cols', '2');
  assert.equal(await evaluate("document.querySelectorAll('.mem-grid tbody tr').length"), 2);
  await selectMemoryFormat('base', 'bin');
  assert.equal(await value('mem-selection'), '0x00 · 00000111 · BIN');
  await selectMemoryFormat('base', 'hex');
  await evaluate("document.querySelector('#mem-address').value='0x03'");
  await click('mem-go');
  assert.match(await value('mem-selection'), /^0x03/);
  await evaluate("document.querySelector('#mem-search').value='07'");
  await click('mem-find');
  assert.equal(await value('mem-selection'), '0x00 · 07 · HEX');
  await evaluate("document.querySelector('.mem-grid').focus()");
  await key('Right', ['shift']);
  await wait("document.querySelectorAll('.mem-grid .picked').length === 2", 'keyboard range selection');
  await click('mem-fill');
  assert.equal(await evaluate("document.querySelector('#memory-change .primary').textContent"), '单次写入');
  await evaluate("document.querySelector('#memory-change textarea').value='2A';document.querySelector('#memory-change .primary').click()");
  await wait("[...document.querySelectorAll('.mem-grid .picked')].every(cell => cell.textContent === '2A')", 'range fill');
  await click('mem-undo');
  await wait(word + " === '07'", 'undo range fill');
  await selectMemoryFormat('cols', '4');
  await evaluate("document.querySelector('#mem-address').value='0'");
  await click('mem-go');
  console.log('OK memory tabs, file menu, selection details, radix, address, search and range fill');
  await setWord('A5');
  await wait(word + " === 'A5'", 'deposit');
  await click('mem-undo');
  await wait(word + " === '07'", 'undo deposit');
  await click('mem-redo');
  await wait(word + " === 'A5'", 'redo deposit');
  await click('mem-events');
  await evaluate("document.querySelector('.mem-log button').click()");
  await wait(word + " === '07'", 'delete deposit');
  await evaluate("document.querySelector('#memory-pane input[aria-label=ram]').click();document.querySelector('#memory-pane input[aria-label=high]').click();document.querySelector('#memory-pane > button').click()");
  await wait(word + " === '3407'", 'two bank order');
  await setWord('DEAD');
  await wait(word + " === 'DEAD'", 'atomic two bank deposit');
  await evaluate("document.querySelector('#memory-pane button[title=ram]').click()");
  assert.equal(await evaluate(word),'AD');
  await click('mem-undo');
  await wait(word + " === '07'", 'undo both banks');
  await setWord('11 22 33 44 55');
  assert(await evaluate("document.querySelector('#memory-change').open && !!document.querySelector('.mem-error').textContent"));
  await evaluate("document.querySelector('#memory-change button').click()");
  assert.equal(await evaluate("document.querySelector('#memory-change').open"), false);
  assert.equal(await evaluate(word),'07');
  await evaluate("document.querySelector('#memory-pane button[title=rom]').click()");
  assert(await evaluate("document.querySelector('#mem-edit').disabled"));
  assert.match(await value('mem-readonly'), /ROM/);
  await click('mem-init');
  assert(await evaluate("document.querySelector('#mem-init').checked && document.querySelector('.mem-key').hidden && document.querySelector('#mem-events').hidden && document.querySelector('#mem-apply').disabled"));
  assert.equal(await value('mem-apply'), '应用并重新综合');
  await setWord('3C');
  assert.equal(await evaluate(word), '3C');
  await click('mem-live');
  assert.equal(await evaluate(word), '0C', 'staged value does not replace live ROM');
  await click('mem-init');
  assert.equal(await evaluate(word), '3C');
  assert(await evaluate("!document.querySelector('#mem-apply').disabled"));
  await language('en');
  assert.equal(await value('mem-apply'), 'Apply & synthesize');
  assert(await evaluate("document.querySelector('#mem-init').checked && document.querySelector('#mem-cols').value === '4'"));
  await language('zh-CN');
  await click('mem-apply');
  await wait("!document.querySelector('#synthesize').disabled && document.querySelector('#mem-apply').disabled", 'ROM synthesis');
  await click('cycle');
  await wait("document.getElementById('time-readout').textContent.startsWith('1 /')", 'settled ROM output');
  await click('show-signals');
  assert.equal(await listedValue('z'), '3C');
  await click('mem-close');
  console.log('OK RAM deposits, history and ROM initialization');
  await language('en');
  await new Promise(resolve => {
    webContents.once('did-finish-load', resolve);
    webContents.reload();
  });
  window.show();
  webContents.focus();
  await wait("document.documentElement.lang === 'en' && document.getElementById('lint-status').textContent === 'Syntax OK' && document.querySelector('.view-lines .view-line')", 'English and the editor are ready after reload');
  assert(await evaluate("document.getElementById('editor-language-note').hidden"));
  const point = await evaluate("(() => {const r=document.querySelector('.view-lines .view-line').getBoundingClientRect(); return {x:Math.round(r.left+12),y:Math.round(r.top+r.height/2)};})()");
  for (const type of ['mouseDown','mouseUp']) webContents.sendInputEvent({type, ...point, button:'right',clickCount:1});
  await wait(editMenu, 'English editor context menu');
  const englishActions = await evaluate(`[...${editMenu}.querySelectorAll('.action-label')].map(el => el.textContent.trim())`);
  assert(englishActions.includes('Cut') && englishActions.includes('Undo') && englishActions.includes('Command Palette'));
  assert.equal(await value('settings-save'), 'Save');
  await key('Escape');
  await click('settings');
  assert.equal(await value('general-tab'), 'Synthesis & commands');
  assert.match(await value('template-hint'), /debugging/);
  await nextFrame();
  await nextFrame();
  await nextFrame();
  await writeFile('.test-output/synthesis-en.png', (await webContents.capturePage()).toPNG());
  await click('lint-tab');
  assert.equal(await fieldValue('lint-preset'), 'custom');
  assert.equal(await fieldValue('lint-unsigned-arith-shift'), 'error');
  assert.equal(await fieldValue('lint-extra'), '--error-limit 15');
  await click('lint-reset');
  assert.equal(await fieldValue('lint-preset'), 'strict');
  assert.equal(await fieldValue('lint-extra'), '');
  await click('settings-save');
  console.log('OK bilingual workbench, narrow layouts, saved locale and English Monaco menu');
  await key('Escape');
  ipcMain.removeHandler('open');
  ipcMain.handle('open', async () => [
    { id: 'diag-counter', name: 'counter.sv', text: `module counter (
  input logic clk, reset, en,
  input logic [7:0] data_in,
  output logic [3:0] count
);
  always_ff @(posedge clk)
    if (reset)
      count <= 4'd32;
    else if (enb)
      count <= data_in;
endmodule` },
    { id: 'diag-bus', name: 'bus.v', text: 'module bus; endmodule' },
  ]);
  await click('open');
  await wait("document.querySelector('#diagnostics [data-severity=error]')", 'live diagnostics');
  assert.equal(await value('source-filename'), 'bus.v');
  assert.equal(await value('error-count'), '1');
  assert.equal(await value('warning-count'), '3');
  assert.equal(await value('problem-count'), '5');
  assert.match(await value('diagnostics'), /implicit conversion truncates from 8 to 4/);
  assert(await evaluate("document.getElementById('log-pane').hidden"));
  await click('diagnostic-tab');
  const errorRow = '#diagnostics [data-severity=error]';
  assert.match(await evaluate("document.querySelector('#diagnostics [data-severity=error] small').textContent"), /counter.sv.*Ln 9, Col 14/);
  // Wait for the newly expanded panel and Monaco's resized viewport to be painted.
  await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))");
  await pressAt(errorRow);
  await wait("document.querySelector('#diagnostics [data-severity=error][aria-current]')", 'diagnostic row selected');
  await wait("document.getElementById('source-filename').textContent === 'counter.sv' && document.querySelector('.monaco-editor textarea:focus')", 'diagnostic jumps to its file');
  await wait("document.querySelector('.line-numbers.active-line-number')?.textContent.trim() === '9'", 'Monaco selects the right line');
  const rawLog = await value('log');
  assert(rawLog.includes('enb') && rawLog.includes('warning:'));
  await language('zh-CN');
  assert.match(await value('diagnostics'), /未声明.*enb.*en/);
  assert.match(await value('diagnostics'), /8 位变为 4 位/);
  assert.match(await evaluate("document.querySelector('#diagnostics [aria-current] small').textContent"), /9 行，14 列/);
  await click('log-tab');
  assert.equal(await value('log'), rawLog);
  assert(await evaluate("document.getElementById('diagnostics').hidden && !document.getElementById('log').hidden"));
  await evaluate("document.getElementById('log-tab').focus()");
  await moveTab('Left', 'diagnostic-tab');
  const resize = await evaluate(`(() => {
    const r = document.getElementById('diagnostic-grip').getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  })()`);
  const panelHeight = "document.getElementById('log-pane').clientHeight";
  const initialPanel = await evaluate(panelHeight);
  webContents.sendInputEvent({ type:'mouseDown', ...resize, button:'left', clickCount:1 });
  webContents.sendInputEvent({ type:'mouseMove', ...resize, y: resize.y - 90, modifiers:['leftButtonDown'] });
  webContents.sendInputEvent({ type:'mouseUp', ...resize, y: resize.y - 90, button:'left', clickCount:1 });
  await wait(panelHeight + ' > ' + (initialPanel + 60), 'drag output panel up');
  const resizedPanel = await evaluate(panelHeight);
  await click('log-toggle');
  assert.equal(await evaluate(panelHeight), 0);
  await click('log-toggle');
  assert.equal(await evaluate(panelHeight), resizedPanel);
  await click('log-toggle');
  await click('synthesize');
  await wait("!document.getElementById('synthesize').disabled && !document.getElementById('log-pane').hidden", 'build failure opens output panel');
  assert((await value('log')).includes('[job.ys]'));
  assert.match(await value('diagnostics'), /8 位变为 4 位/, 'lint survives failed synthesis');
  assert.equal(await value('problem-count'), '5', 'do not double count shared diagnostics');
  assert.match(await evaluate("document.querySelector('#diagnostics [aria-current] small').textContent"), /9 行，14 列/);
  const editCounter = async width => {
    await evaluate("document.querySelector('.monaco-editor textarea').focus()");
    await key('a', ['control']);
    await wait("document.querySelectorAll('.view-overlays .selected-text').length > 1", "counter source selected before replacing it");
    await webContents.insertText(`module counter(input wire [7:0] data_in, output wire [3:0] count);
  assign count = data_in${width === 4 ? '[3:0]' : ''};
endmodule`);
  };
  await editCounter(8);
  const oneWarning = "document.getElementById('problem-count').textContent === '1' && document.getElementById('diagnostics').textContent.includes('-Wwidth-trunc')";
  await wait(oneWarning, 'new lint replaces diagnostics from failed synthesis');
  await click('synthesize');
  await wait("!document.getElementById('synthesize').disabled && document.querySelector('#schematic svg')", 'successful synthesis with lint warning');
  assert(await evaluate(oneWarning), 'lint survives successful synthesis');
  await waitLayout('split');
  await editCounter(4);
  await wait("document.getElementById('lint-status').classList.contains('passed') && !document.getElementById('problem-count').textContent", 'fixed warning removed');
  console.log('OK diagnostic counts, source navigation, tab switching, raw output, resize and collapse');
  clearTimeout(timeout);
  console.log('OK Electron UI: editor, live lint, synthesis, schematic input, stepping and historical edit');
  app.exit();
}).catch(error => {
  console.error(error);
  app.exit(1);
});
