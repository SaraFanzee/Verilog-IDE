import { diagnosticMessage } from './diagnostic-message';
import { bindTabs } from './tabs';
import { bindDiagnostics } from './diagnostics';
import { memoryEditor } from './memory-editor';
import * as monaco from 'monaco-editor/esm/vs/editor/editor.main.js';
import './style.css';
import { errorMessage, getLocale, isEnglish, localeStorageKey, message, setLocale, startupLocale, t, translate } from './i18n';
import type { Message, MessageKey } from './i18n';
import { compile, formatValue, parseValue, radixShort } from './design';
import type { Design, Part, Radix, Signal, Vector } from './design';
import type { BuildOptions, Desktop, Diagnostic, Source } from './protocol';
import { Schematic } from './schematic';
import { bindPaletteEditor } from './palette-editor';
import type { Frame, Request } from './sim-worker';
import { defaultDelay } from './simulation';
import { criticalPath } from './critical-path';
import type { Duration } from './simulation';
import { Waveform } from './wave';
import { bindModulePath, createTab, fileKind } from './source-editor';
import { bindSynthesisSettings } from './synthesis-settings';
import { bindWorkspace } from './workspace';

declare global {
  interface Window { desktop: Desktop; }
}
Object.assign(globalThis, { MonacoEnvironment: { getWorker: () => new Worker('./editor-worker.js') } });

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const button = (id: string) => el<HTMLButtonElement>(id);
const input = (id: string) => el<HTMLInputElement>(id);
const select = (id: string) => el<HTMLSelectElement>(id);
const dialog = (id: string) => el<HTMLDialogElement>(id);
const on = (id: string, event: string, handler: () => void) => el(id).addEventListener(event, handler);
const workspace = bindWorkspace(el('workspace'), el('transport'));
const languageControl = button('interface-language');
const languageMenu = el('language-options');
const languageChoices = languageMenu.querySelectorAll('button');
let selectedMode: BuildOptions['mode'] = 'rtl';
const settings = bindSynthesisSettings(() => selectedMode, mode => {
  setModeTab(mode);
  inputsChanged();
}, queueLint);

const sample = `module counter (
    input  logic       clk,
    input  logic       reset,
    input  logic       enable,
    input  logic [3:0] data_in,
    input  logic       drive,
    output logic [3:0] count,
    output wire  [3:0] data_out
);
    logic [3:0] next_count;
    assign next_count = count + 4'd1;

    always_ff @(posedge clk or posedge reset)
        if (reset) count <= 4'd0;
        else if (enable) count <= next_count;

    assign data_out = drive ? data_in : 4'bzzzz;
endmodule
`;

monaco.editor.defineTheme('workbench', {
  base: 'vs-dark', inherit: true,
  rules: [
    { token: 'keyword', foreground: 'C4A2FF' },
    ...['input', 'output', 'inout', 'wire', 'logic', 'reg', 'bit', 'int', 'integer', 'signed', 'unsigned', 'tri']
      .map(name => ({ token: 'keyword.' + name, foreground: '89BCFF' })),
    { token: 'number', foreground: 'F7BD83' },
    { token: 'identifier', foreground: 'E6EDF6' },
    { token: 'comment', foreground: '85AA9F' },
    { token: 'string', foreground: 'E9C28F' },
  ],
  colors: {
    'editor.background': '#10151e', 'editor.foreground': '#e6edf6',
    'editorLineNumber.foreground': '#7f91a8', 'editorLineNumber.activeForeground': '#e6edf6',
    'editor.lineHighlightBackground': '#1c293a', 'editor.lineHighlightBorder': '#00000000',
    'editorCursor.foreground': '#54e0be', 'editor.selectionBackground': '#284865',
    'editorBracketMatch.background': '#283b5166', 'editorBracketMatch.border': '#57708a',
  },
});
const editor = monaco.editor.create(el('editor'), {
  model: null, theme: 'workbench', automaticLayout: true, fontSize: 13, lineHeight: 22,
  minimap: { enabled: false }, lineNumbersMinChars: 3, renderLineHighlight: 'all',
  matchBrackets: 'near', guides: { indentation: false },
  fontFamily: 'Consolas, Liberation Mono, monospace', padding: { top: 9 }, scrollBeyondLastLine: false,
});
bindModulePath(editor, el('source-module'));
// Monaco already contributes Cut, Copy and Paste to its editor context menu.
for (const [command, label, order] of [
  ['undo', 'undo', -2], ['redo', 'redo', -1], ['deleteRight', 'delete', 5], ['editor.action.selectAll', 'selectAll', 6],
] as const) {
  editor.addAction({
    id: 'workbench.' + command, label: t(label), contextMenuGroupId: '9_cutcopypaste', contextMenuOrder: order,
    run: target => { target.focus(); target.trigger('contextMenu', command, null); },
  });
}
interface FileTab {
  source: Source;
  model: monaco.editor.ITextModel;
  saved: string;
  dirty: boolean;
  tab: ReturnType<typeof createTab>;
  view?: monaco.editor.ICodeEditorViewState | null;
}
const files = new Map<string, FileTab>();
let active: string;
let revision = 0;
let lintGeneration = 0;
let lintDiagnostics: Diagnostic[] = [];
let synthesisDiagnostics: Diagnostic[] = [];
let lintTimer: ReturnType<typeof setTimeout>;
let lintBusy = false;
let lintQueued = false;
let synthesisBusy = false;
let synthesisQueued = false;
let logMode: 'lint' | 'synth' = 'lint';
let design: Design | undefined;
const signalsById = new Map<string, Signal>();
let scopes: string[] = [];
let watched = new Set<string>();
const probes = new Map<string, Signal>();
const displayRadices = new Map<string, Radix>();
let chipType = '';
type Inspector = 'signals' | 'parts' | 'memory';
let inspector: Inspector = 'signals';
const selectInspector = bindTabs({ signals: 'show-signals', parts: 'show-parts', memory: 'show-memory' }, showInspector);
const palette = bindPaletteEditor(draw);
const clockOverrides = new Map<string, number>();
const cellDelays = new Map<string, number>();

const worker = new Worker('./sim-worker.js');
let version = 0;
let frame: Frame | undefined;
let pendingFrame: Frame | undefined;
let framePaint = 0;
let simulationError: Message | string = '';
let cursor = 0;
let viewStart = 0;
let stepPs = 50;
let period = 20;
let end = 2000;
let viewSpan = end;
const nsAt = (tick: number) => tick * stepPs / 1000;
const simTiming = () => ({ period, end });
const speed = input('speed');
const playbackProgress = el<HTMLProgressElement>('playback-progress');
function readPlaybackRate() {
  // Each half of the track spans one decade: 1 → 10 → 100 ns/s.
  const rate = Number((10 ** (speed.valueAsNumber / 50)).toFixed(2));
  const label = rate + ' ns/s';
  speed.style.setProperty('--fill', speed.value + '%');
  el('speed-label').textContent = label;
  speed.setAttribute('aria-valuetext', label);
  return rate;
}
let playbackRate = readPlaybackRate();
speed.oninput = () => { playbackRate = readPlaybackRate(); };
let playing = false;
let playTimer: ReturnType<typeof setInterval> | undefined;
let buildRevision = -1;
let builtMode: BuildOptions['mode'] | undefined;
const watchedSignals = () => [...watched].flatMap(id => probes.get(id) ?? signalsById.get(id) ?? []);
const radixFor = (signal: Signal): Radix => displayRadices.get(signal.id) ?? (signal.width === 1 ? 'bin' : 'hex');
const viewEnd = () => Math.min(end, viewStart + viewSpan);
const schematic = new Schematic(el('schematic'), handlePart,
  (signal, x, y, aliases) => signalMenu(signal, x, y, false, aliases),
  ratio => {
    for (const id of ['diagram-out', 'diagram-in', 'diagram-fit']) button(id).disabled = ratio === undefined;
    el('diagram-scale').textContent = ratio === undefined ? '—' : ratio < .01 ? '<1%' : Math.round(ratio * 100) + '%';
  },
);
const waveform = new Waveform(el('wave'), el('wave-scroll'), handleWave, zoomWave, openRadixMenu, signal => {
  setWatched(signal, false);
  renderInspector();
});

const radixLabels: Record<Radix, MessageKey> = { bin: 'binary', hex: 'hex', uint: 'unsigned', int: 'signed' };
function setDisplayRadix(signal: Signal, format: Radix) {
  displayRadices.set(signal.id, format);
  draw();
  renderInspector();
}
function openRadixMenu(signal: Signal, x: number, y: number) { signalMenu(signal, x, y, true); }

function setWatched(signal: Signal, watch: boolean) {
  if (watch) {
    if (!signalsById.has(signal.id)) probes.set(signal.id, signal);
    watched.add(signal.id);
  } else watched.delete(signal.id);
  draw();
  request();
}

function signalMenu(signal: Signal, x: number, y: number, radixOnly = false, aliases?: Signal[]) {
  if (!signal.bits) return;
  const menu = el('signal-menu');
  if (aliases && aliases.length > 1) {
    const variable = document.createElement('select');
    variable.setAttribute('aria-label', t('chooseWireSignal'));
    for (const alias of aliases) variable.add(new Option(alias.name, alias.id));
    variable.value = signal.id;
    variable.onchange = () => signalMenu(aliases.find(s => s.id === variable.value)!, x, y, radixOnly, aliases);
    menu.replaceChildren(variable);
  } else {
    const title = document.createElement('div');
    title.className = 'signal-menu-title';
    title.textContent = signal.name;
    menu.replaceChildren(title);
  }
  const action = (label: string, run: () => void, checked?: boolean) => {
    const item = document.createElement('button');
    item.type = 'button';
    item.textContent = label;
    item.setAttribute('role', checked === undefined ? 'menuitem' : 'menuitemradio');
    if (checked !== undefined) item.setAttribute('aria-checked', String(checked));
    item.onclick = () => { menu.hidden = true; run(); };
    menu.append(item);
  };
  const added = watched.has(signal.id);
  if (!radixOnly) action(added ? t('unwatch') : t('watch'), () => {
    setWatched(signal, !added);
    renderInspector();
    if (!added) el('wave-scroll').scrollTop = el('wave-scroll').scrollHeight;
  });
  for (const [format, label] of Object.entries(radixLabels) as [Radix, MessageKey][]) action(t(label), () => {
    setDisplayRadix(signal, format);
  }, radixFor(signal) === format);
  menu.hidden = false;
  menu.style.left = Math.max(0, Math.min(x, innerWidth - menu.offsetWidth - 8)) + 'px';
  menu.style.top = Math.max(0, Math.min(y, innerHeight - menu.offsetHeight - 8)) + 'px';
  menu.querySelector('button')?.focus();
}

document.addEventListener('pointerdown', event => {
  const menu = el('signal-menu');
  if (!menu.contains(event.target as Node)) menu.hidden = true;
});
document.addEventListener('keydown', event => {
  const menu = el('signal-menu');
  if (menu.hidden) return;
  if (event.key === 'Escape') menu.hidden = true;
  if (event.target instanceof HTMLSelectElement) return;
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  event.preventDefault();
  const items = [...menu.querySelectorAll('button')];
  const index = items.indexOf(document.activeElement as HTMLButtonElement);
  items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
});

let statusContent: Message | string = message('ready');
function status(content: Message | string, error = false) {
  statusContent = content;
  el('status').textContent = el('status').title = translate(content);
  const key = typeof content === 'string' ? undefined : content.key;
  const success = key === 'synthDone' || key === 'savedFile' || key === 'ready';
  el('notice').dataset.tone = error ? 'error' : success ? 'success' : 'info';
}

function snapshot() { return [...files.values()].map(({ source, model }) => ({ ...source, text: model.getValue() })); }
function addFile(source: Source) {
  const existing = [...files.values()].find(file => source.path && file.source.path === source.path);
  if (existing) return existing.source.id;
  const language = 'verilog';
  const model = monaco.editor.createModel(source.text, language, monaco.Uri.from({ scheme: 'hdl', path: '/' + source.id + '/' + source.name }));
  // Monaco treats module/endmodule as brackets. Keep their keyword colors in each file.
  model.updateOptions({ bracketColorizationOptions: { enabled: false, independentColorPoolPerBracketType: false } });
  const file: FileTab = {
    source, model, saved: model.getValue(), dirty: false,
    tab: createTab(source, () => switchTab(source.id), () => closeTab(file)),
  };
  files.set(source.id, file);
  el('tabs').append(file.tab.group);
  model.onDidChangeContent(() => {
    const dirty = model.getValueLength() !== file.saved.length || model.getValue() !== file.saved;
    if (dirty !== file.dirty) {
      file.dirty = dirty;
      file.tab.update(source.id === active, dirty);
    }
    inputsChanged();
  });
  return source.id;
}
function switchTab(id: string) {
  const next = files.get(id);
  if (!next) return;
  const current = files.get(active);
  if (current) current.view = editor.saveViewState();
  active = id;
  editor.setModel(next.model);
  if (next.view) editor.restoreViewState(next.view);
  renderTabs();
  next.tab.group.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
function renderTabs() {
  for (const file of files.values()) file.tab.update(file.source.id === active, file.dirty);
  const current = files.get(active);
  el('source-language').hidden = el('source-path').hidden = !current;
  if (!current) return;
  const { name, path } = current.source;
  const kind = fileKind(name);
  el('source-filename').textContent = name;
  el('source-filename').title = path ?? name;
  el('source-language').textContent = kind === 'HDL' ? kind : kind.startsWith('S') ? 'SystemVerilog' : 'Verilog';
}
function disposeFile(file: FileTab) {
  files.delete(file.source.id);
  file.tab.group.remove();
  file.model.dispose();
}
function closeTab(file: FileTab) {
  if (file.dirty && !window.confirm(t('discardFile', { name: file.source.name }))) return;
  const id = file.source.id;
  const before = [...files.keys()];
  disposeFile(file);
  if (active === id) {
    const index = before.indexOf(id);
    const next = before[index + 1] ?? before[index - 1];
    if (next) switchTab(next);
    else { active = ''; editor.setModel(null); renderTabs(); }
  }
  inputsChanged();
}
function renderSynthesisStatus() {
  const stale = !!design && buildRevision !== revision;
  const state = el('build-state');
  state.hidden = !!design && !stale;
  state.textContent = state.title = state.hidden ? '' : t(stale ? 'staleSynthesis' : 'unsynthesized');
  state.classList.toggle('stale', stale);
  el('scope-status').hidden = el('build-level').hidden = !design;
  el('build-level').textContent = design ? t(builtMode === 'gate' ? 'gate' : 'rtl') : '';
}

function renderPlaybackStatus() {
  const unavailable = !design || !!simulationError;
  button('play').disabled = button('rewind').disabled = unavailable;
  button('step').disabled = button('cycle').disabled = unavailable || playing;
  button('play').classList.toggle('playing', playing);
  const label = el('play-label');
  const action = t(playing ? 'pause' : 'run');
  if (label.textContent !== action) label.textContent = action;

  const group = el('simulation-state');
  group.hidden = !design;
  if (!design) return;
  const position = frame?.cursor ?? cursor;
  const state = simulationError ? 'unavailable' : playing ? 'running' : position >= end ? 'ended' : 'paused';
  if (group.dataset.state !== state || group.lang !== getLocale()) {
    const labels = { unavailable: 'simUnavailable', running: 'simRunning', ended: 'simEnded', paused: 'simPaused' } as const;
    group.dataset.state = state;
    group.lang = getLocale();
    el('simulation-label').textContent = t(labels[state]);
  }
}

function inputsChanged() {
  revision++;
  if (synthesisDiagnostics.length || lintDiagnostics.length) {
    synthesisDiagnostics = [];
    lintDiagnostics = [];
    refreshDiagnostics();
  }
  if (design && buildRevision !== revision) renderSynthesisStatus();
  queueLint();
}
async function save(as = false) {
  const file = files.get(active);
  if (!file) return;
  const text = file.model.getValue();
  try {
    const path = await window.desktop.save({ ...file.source, text }, as);
    if (!path || file.model.isDisposed()) return;
    file.source.path = path;
    file.source.name = path.split(/[\\/]/).at(-1)!;
    file.saved = text;
    file.dirty = file.model.getValue() !== text;
    renderTabs();
    inputsChanged();
    status(message('savedFile', { name: file.source.name }));
  } catch (error) { status(errorMessage(error), true); }
}

let lintContent: Message | string = '';
function lintStatus(content: Message | string) {
  lintContent = content;
  const indicator = el('lint-status');
  const key = typeof content === 'string' ? '' : content.key;
  indicator.textContent = indicator.title = translate(content);
  indicator.classList.toggle('passed', key === 'lintPassed');
  indicator.classList.toggle('error', key === 'lintErrors' || key === 'lintFailed');
}
function queueLint() {
  ++lintGeneration;
  clearTimeout(lintTimer);
  lintQueued = false;
  if (lintDiagnostics.length) {
    lintDiagnostics = [];
    refreshDiagnostics();
  }
  if (!files.size) {
    lintStatus('');
    return;
  }
  if (!settings.liveLint) {
    lintStatus(message('lintOff'));
    return;
  }
  logMode = 'lint';
  lintStatus(message('lintPending'));
  lintTimer = setTimeout(() => { void lint(); }, 420);
}

async function lint() {
  if (!settings.liveLint) return;
  if (lintBusy) { lintQueued = true; return; }
  lintBusy = true;
  const generation = lintGeneration;
  lintStatus(message('lintRunning'));
  try {
    const result = await window.desktop.hdl(snapshot(), { ...settings.options, lint: settings.lint }, true);
    if (generation !== lintGeneration) return;
    lintDiagnostics = result.diagnostics;
    refreshDiagnostics();
    const errors = lintDiagnostics.filter(item => item.severity === 'error').length;
    lintStatus(errors ? message('lintErrors', { count: errors }) : !result.ok ? message('lintFailed')
      : result.diagnostics.length ? message('lintDiagnostics', { count: result.diagnostics.length }) : message('lintPassed'));
    if (logMode === 'lint') problems.setOutput(result);
  } catch (error) {
    if (generation === lintGeneration) { lintStatus(message('lintFailed')); status(errorMessage(error), true); }
  } finally {
    lintBusy = false;
    if (lintQueued) { lintQueued = false; void lint(); }
  }
}

const problems = bindDiagnostics(id => files.get(id)?.source.name ?? id, item => {
  if (!files.has(item.id)) return;
  switchTab(item.id);
  const position = { lineNumber: item.line, column: item.column };
  editor.setPosition(position);
  editor.revealPositionInCenter(position);
  editor.focus();
});

const markerSeverity = {
  error: monaco.MarkerSeverity.Error,
  warning: monaco.MarkerSeverity.Warning,
  note: monaco.MarkerSeverity.Info,
};
function updateMarkers(diagnostics: Diagnostic[]) {
  const byFile = new Map<string, monaco.editor.IMarkerData[]>();
  for (const item of diagnostics) {
    const { id, line, column, severity } = item;
    if (!id) continue;
    const message = diagnosticMessage(item);
    const markers = byFile.get(id) ?? [];
    const word = files.get(id)?.model.getWordAtPosition({ lineNumber: line, column });
    markers.push({
      startLineNumber: line, endLineNumber: line, startColumn: column,
      endColumn: word?.endColumn ?? column + 1, message, severity: markerSeverity[severity],
    });
    byFile.set(id, markers);
  }
  for (const [id, file] of files) monaco.editor.setModelMarkers(file.model, 'hdl', byFile.get(id) ?? []);
}

function refreshDiagnostics() {
  // Yosys infers columns from caret lines, so match repeated messages one
  // occurrence at a time and prefer slang's precise locations and codes.
  const key = (item: Diagnostic) =>
    JSON.stringify([item.id, item.line, item.severity, diagnosticMessage(item, 'en')]);
  const remaining = new Map<string, number>();
  for (const item of lintDiagnostics) {
    const k = key(item);
    remaining.set(k, (remaining.get(k) ?? 0) + 1);
  }
  const combined = [...lintDiagnostics];
  for (const item of synthesisDiagnostics) {
    const k = key(item);
    const count = remaining.get(k) ?? 0;
    if (count) remaining.set(k, count - 1);
    else combined.push(item);
  }
  updateMarkers(combined);
  problems.update(combined);
}

const memory = memoryEditor({
  pause: stop, ns: nsAt,
  go(time) {
    if (time > end) return false;
    stop();
    seek(time);
    return true;
  },
  ready: initial => !synthesisBusy && (initial || (!simulationError && frame?.version === version &&
    frame.cursor === cursor && frame.computed >= cursor)),
  deposit(events) { request({type:'deposits', events}); },
  apply(images) {
    if (synthesisBusy || buildRevision !== revision || builtMode !== selectedMode) { status(message('memoryStale'),true); return; }
    void synthesize(images);
  },
});
async function synthesize(images?: BuildOptions['images']) {
  if (!images && memory.changed() && !window.confirm(t('memoryReset'))) {
    if (builtMode) setModeTab(builtMode);
    return;
  }
  if (synthesisBusy) { synthesisQueued = true; return; }
  const currentOptions = settings.options;
  if (images) currentOptions.images = images;
  const started = revision;
  synthesisBusy = true;
  button('synthesize').disabled = true;
  el('schematic').setAttribute('aria-busy', 'true');
  logMode = 'synth';
  status(message('synthRunning'));
  try {
    const result = await window.desktop.hdl(snapshot(), currentOptions, false);
    if (synthesisQueued) return;
    if (started !== revision) { status(message('synthInputsChanged')); return; }
    problems.setOutput(result);
    synthesisDiagnostics = result.diagnostics;
    refreshDiagnostics();
    if (!result.ok || !result.netlist || !result.top) {
      problems.show(result.diagnostics.length ? 'diagnostics' : 'log');
      status(message('synthFailed'), true);
      return;
    }
    const nextDesign = compile(result.netlist, result.top, result.sourceNetlist);
    const sameTop = nextDesign.root === design?.root && !simulationError;
    stop();
    design = nextDesign;
    resetSignalTree(nextDesign);
    if (images) cursor = viewStart = 0;
    memory.load(design.memories ?? [], images);
    for (const id of probes.keys()) displayRadices.delete(id);
    probes.clear();
    buildRevision = revision;
    builtMode = currentOptions.mode;
    scopes = [design.root];
    if (sameTop) watched = new Set([...watched].filter(id => signalsById.get(id)?.bits));
    else {
      watched = new Set(design.signals.filter(signal => signal.direction && (signal.editable || !signal.name.includes('.'))).slice(0, 16).map(signal => signal.id));
      cursor = viewStart = 0; viewSpan = end;
      clockOverrides.clear(); cellDelays.clear();
      displayRadices.clear();
    }
    frame = undefined;
    chipType = ''; simulationError = '';
    renderSynthesisStatus();
    renderInspector();
    showScope();
    updateNavigation();
    draw();
    request({ type: 'load', design, timing: simTiming() });
    status(message('synthDone', { count: design.cells.length }));
  } catch (error) {
    if (synthesisQueued) return;
    const detail = errorMessage(error);
    problems.setOutput(typeof detail === 'string' ? { log: detail } : { log: '', logMessage: detail });
    problems.show('log');
    status(detail, true);
  } finally {
    synthesisBusy = false;
    if (synthesisQueued) {
      synthesisQueued = false;
      void synthesize();
    } else {
      // A saved template can target a different level from the stale diagram.
      // Keep it selected so the user can fix and rerun a failed custom script.
      if (builtMode && buildRevision === revision && selectedMode !== builtMode) setModeTab(builtMode);
      button('synthesize').disabled = false;
      el('schematic').setAttribute('aria-busy', 'false');
    }
  }
}

const signalGlyphs = {
  clock: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 6v6h5',
  input: 'M15 3h6v18h-6M3 12h12m-5-5 5 5-5 5',
  output: 'M9 3H3v18h6M9 12h12m-5-5 5 5-5 5',
  module: 'm12 2 5 3-5 3-5-3zM7 5v6l5 3 5-3V5m-5 3v6M7 10l-5 3 5 3 5-3 5 3 5-3-5-3M2 13v6l5 3 5-3 5 3 5-3v-6M7 16v6m5-8v5m5-3v6',
} as const;

function signalIcon(kind: keyof typeof signalGlyphs) {
  const namespace = 'http://www.w3.org/2000/svg';
  const icon = document.createElementNS(namespace, 'svg');
  icon.setAttribute('class', kind === 'module' ? 'module-icon' : 'signal-icon ' + kind);
  icon.setAttribute('viewBox', '0 0 24 24');
  if (kind === 'module') icon.setAttribute('aria-hidden', 'true');
  else {
    icon.setAttribute('role', 'img');
    icon.setAttribute('aria-label', t(kind));
    const title = document.createElementNS(namespace, 'title');
    title.textContent = t(`${kind}Signal`);
    icon.append(title);
  }
  const shape = document.createElementNS(namespace, 'path');
  shape.setAttribute('d', signalGlyphs[kind]);
  icon.append(shape);
  return icon;
}

const signalValues = new Map<Signal, HTMLSpanElement>();

function updateSignalValues() {
  if (inspector !== 'signals') return;
  for (const [signal, label] of signalValues) {
    const bits = frame && shownValue(signal, frame.cursor);
    const text = bits ? formatValue(bits, radixFor(signal)) : '—';
    if (label.textContent !== text) label.textContent = label.title = text;
  }
}

interface SignalGroup {
  path: string;
  name: string;
  signals: Signal[];
  children: SignalGroup[];
  expanded: boolean;
}

let signalRoot: SignalGroup | undefined;
let searchRoot: SignalGroup | undefined;
let lastFilter = '';

function resetSignalTree(next: Design) {
  signalValues.clear();
  signalsById.clear();
  for (const signal of next.signals) signalsById.set(signal.id, signal);
  el('signals').replaceChildren();
  // IDs encode path segments, including instance names that contain dots.
  const groups = new Map<string, SignalGroup>();
  for (const scope of next.scopes) {
    const path: string[] = JSON.parse(scope.id);
    const group: SignalGroup = {
      path: scope.label, name: path.pop()!, children: [], expanded: scope.id === next.root,
      // Scope IDs also include declarations optimized out of the diagram.
      signals: scope.signalIds.map(id => signalsById.get(id)!),
    };
    groups.set(scope.id, group);
    groups.get(JSON.stringify(path))?.children.push(group);
  }
  signalRoot = groups.get(next.root);
  searchRoot = undefined;
  lastFilter = '';
}

function filterGroup(group: SignalGroup, filter: string): SignalGroup[] {
  const signals = group.path.toLowerCase().includes(filter) ? group.signals
    : group.signals.filter(s => s.name.toLowerCase().includes(filter));
  const children = group.children.flatMap(child => filterGroup(child, filter));
  return signals.length || children.length ? [{ ...group, signals, children, expanded: true }] : [];
}

function signalCount(group: SignalGroup): number {
  return group.children.reduce((sum, child) => sum + signalCount(child), group.signals.length);
}

function renderSignalTree(focus?: SignalGroup) {
  signalValues.clear();
  const list = el('signals');
  let target: HTMLButtonElement | undefined;
  function branch(group: SignalGroup, depth: number) {
    const item = document.createElement('li');
    item.className = 'signal-group';
    item.style.setProperty('--indent', Math.min(depth * 10, 36) + 'px');
    const toggle = document.createElement('button');
    toggle.className = 'scope-toggle';
    toggle.title = group.path;
    const name = document.createElement('span');
    name.className = 'group-name';
    name.textContent = group.name;
    const count = document.createElement('span');
    count.className = 'group-count';
    count.textContent = String(group.signals.length);
    toggle.append(signalIcon('module'), name, count);
    toggle.setAttribute('aria-expanded', String(group.expanded));
    toggle.onclick = () => {
      group.expanded = !group.expanded;
      renderSignalTree(group);
    };
    if (focus === group) target = toggle;
    item.append(toggle);
    if (group.expanded) {
      const rows = document.createElement('ul');
      for (const signal of group.signals) rows.append(signalRow(signal));
      for (const child of group.children) rows.append(branch(child, depth + 1));
      item.append(rows);
    }
    return item;
  }
  const root = lastFilter ? searchRoot : signalRoot;
  list.replaceChildren(...(root ? [branch(root, 0)] : []));
  el('no-signals').hidden = !lastFilter || !!root;
  updateSignalValues();
  target?.focus({ preventScroll: true });
}

function signalRow(signal: Signal) {
  const li = document.createElement('li');
  li.className = 'signal-row';
  const control = document.createElement('button');
  control.disabled = !signal.bits;
  control.className = 'signal-control';
  if (!signal.bits) control.title = t('unobservable');
  const name = document.createElement('span');
  name.className = 'signal-name';
  name.title = signal.name;
  name.textContent = JSON.parse(signal.id).at(-1);
  const value = document.createElement('span');
  value.className = 'signal-value';
  value.textContent = '—';
  if (signal.bits) signalValues.set(signal, value);
  const tag = document.createElement('span');
  tag.className = 'tag';
  const kind = signal.clock ? 'clock' : signal.direction;
  if (kind === 'clock' || kind === 'input' || kind === 'output') control.append(signalIcon(kind));
  const watchMark = document.createElement('span');
  watchMark.className = 'watch-mark';
  if (signal.bits) watchMark.title = t('watchToggle');
  watchMark.setAttribute('aria-hidden', 'true');
  tag.textContent = String(signal.width);
  if (kind === 'inout') name.title = signal.name + ' · ' + t('bidirectional');
  control.prepend(watchMark);
  control.append(name, tag, value);
  const updateWatch = () => {
    const active = watched.has(signal.id);
    control.setAttribute('aria-pressed', String(active));
    watchMark.dataset.state = signal.bits ? (active ? 'added' : 'available') : 'unavailable';
  };
  updateWatch();
  control.onclick = () => { setWatched(signal, !watched.has(signal.id)); updateWatch(); };
  li.append(control);
  if (signal.bits) {
    const display = document.createElement('button');
    display.type = 'button';
    display.className = 'radix-chip';
    display.textContent = radixShort[radixFor(signal)];
    display.setAttribute('aria-label', t('signalRadix', { name: signal.name }));
    display.onclick = () => {
      const rect = display.getBoundingClientRect();
      openRadixMenu(signal, rect.left, rect.bottom);
    };
    li.append(display);
  }
  return li;
}

function showInspector(tab: Inspector) {
  inspector = tab;
  selectInspector(tab);
  renderInspector();
}

function renderInspector() {
  const count = el('inspector-count');
  count.title = t(inspector === 'parts' ? 'totalParts' : inspector === 'signals' ? 'signals' : 'memories');
  if (inspector === 'memory') {
    count.textContent = String(design?.memories?.length ?? 0);
    return;
  }
  if (inspector === 'signals') {
    const filter = input('signal-filter').value.trim().toLowerCase();
    if (filter !== lastFilter) {
      lastFilter = filter;
      searchRoot = filter && signalRoot ? filterGroup(signalRoot, filter)[0] : undefined;
    }
    const matches = searchRoot ? signalCount(searchRoot) : 0;
    count.textContent = String(filter ? matches : design?.signals.length ?? 0);
    renderSignalTree();
    return;
  }

  // Rows group by type, but the badge counts every instance in the design.
  const cells = design?.cells ?? [];
  count.textContent = String(cells.length);
  button('zero-delays').disabled = button('reset-delays').disabled = !cells.length;
  const partCounts = new Map<string, number>();
  for (const cell of cells) partCounts.set(cell.type, (partCounts.get(cell.type) ?? 0) + 1);
  el('parts').replaceChildren(...[...partCounts].sort(([a], [b]) => a.localeCompare(b)).map(([type, count]) => {
    const li = document.createElement('li');
    li.className = 'part-row';
    const control = document.createElement('button');
    control.title = type;
    const label = document.createElement('span');
    label.className = 'part-name'; label.textContent = type;
    const quantity = document.createElement('span');
    quantity.className = 'part-quantity';
    quantity.textContent = String(count);
    control.append(label, quantity);
    control.setAttribute('aria-pressed', String(chipType === type));
    control.onclick = () => {
      chipType = chipType === type ? '' : type;
      const existing = design?.scopes.find(scope => scope.id === scopes.at(-1));
      const containing = chipType && !existing?.parts.some(part => part.type === chipType) && design?.scopes.find(scope => scope.parts.some(part => part.type === chipType));
      if (containing) {
        const path = JSON.parse(containing.id) as string[];
        scopes = path.map((_, index) => JSON.stringify(path.slice(0, index + 1)));
        showScope();
      }
      renderInspector(); draw();
    };
    const delay = document.createElement('input');
    delay.type = 'number'; delay.min = '0'; delay.max = '10000'; delay.step = '1';
    delay.value = String(cellDelays.get(type) ?? defaultDelay(type));
    delay.setAttribute('aria-label', t('componentDelay', { type }));
    delay.onchange = () => {
      if (!delay.checkValidity() || delay.value === '') { delay.reportValidity(); delay.value = String(cellDelays.get(type) ?? defaultDelay(type)); return; }
      cellDelays.set(type, delay.valueAsNumber);
      refreshCriticalPath();
      simulationError = '';
      request({ type: 'delay', cell: type, delay: delay.valueAsNumber });
    };
    li.append(control, delay);
    return li;
  }));
}

function showScope() {
  if (!design) return;
  const path = el('scope-path');
  const icon = el('source-path').querySelector('.path-box')!.cloneNode(true);
  path.replaceChildren(icon, ...scopes.map((id, index) => {
    const element = document.createElement(index === scopes.length - 1 ? 'span' : 'button');
    element.textContent = (JSON.parse(id) as string[]).at(-1)!;
    element.title = element.textContent;
    if (element instanceof HTMLButtonElement) element.onclick = () => { scopes = scopes.slice(0, index + 1); showScope(); };
    else element.setAttribute('aria-current', 'location');
    return element;
  }));
  path.scrollLeft = path.scrollWidth;
  const scope = design.scopes.find(item => item.id === scopes.at(-1))!;
  el('scope-name').textContent = el('scope-name').title = scope.label;
  schematic.show(scope, scope.signalIds.map(id => signalsById.get(id)!), design.scopes);
  refreshCriticalPath();
}

function formatDelay(ticks: number) {
  const ps = ticks * stepPs;
  return ps >= 1000 ? ps / 1000 + ' ns' : ps + ' ps';
}

// Only scope, netlist and cell delay changes require a new timing graph.
let analysis: ReturnType<typeof criticalPath> | undefined;
function refreshCriticalPath() {
  const scope = design?.scopes.find(item => item.id === scopes.at(-1));
  analysis = design && scope ? criticalPath(design, scope, cellDelays) : undefined;
  if (analysis) schematic.setArrivals(analysis.arrivals, formatDelay);
  renderCriticalPath();
}

function renderCriticalPath() {
  const toggle = button('critical-path');
  const label = el('critical-delay');
  toggle.disabled = !design;
  label.hidden = !design || toggle.getAttribute('aria-pressed') !== 'true';
  const result = analysis;
  if (!result || label.hidden) { schematic.setCriticalPath(); return; }
  if ('path' in result) {
    const { ticks, steps } = result.path;
    label.textContent = t('criticalPath') + ' · ' + formatDelay(ticks);
    label.title = t('pathTicks', { count: ticks }) + '\n' + steps.join(' → ');
    schematic.setCriticalPath(result.path);
  } else {
    label.textContent = label.title = translate(result.message);
    if (result.feedback) {
      const detail = document.createElement('span');
      detail.className = 'feedback-detail';
      detail.textContent = t('feedbackLoop', { path: result.feedback.loop.join(' → ') }) + '\n'
        + t('feedbackEndpoint', { name: result.feedback.endpoint });
      label.title += '\n' + detail.textContent;
      label.append(detail);
    }
    schematic.setCriticalPath();
  }
}

function bindWorker() {
  worker.onmessage = ({ data }: MessageEvent<Frame>) => {
    if (data.version !== version) return;
    pendingFrame = data;
    if (framePaint) return;
    framePaint = requestAnimationFrame(() => {
      framePaint = 0;
      if (!pendingFrame || pendingFrame.version !== version) return;
      frame = pendingFrame;
      updateSignalValues();
      pendingFrame = undefined;
      if (frame.error) { stop(); simulationError = frame.error; status(frame.error, true); }
      draw();
    });
  };
  worker.onerror = event => {
    stop();
    simulationError = event.message || message('simWorkerFailed');
    renderPlaybackStatus();
    status(simulationError, true);
  };
}

function request(mutation?: Request['mutation']) {
  if (!design) return;
  const data: Request = { version: ++version, mutation, view: {
    cursor, start: viewStart, end: viewEnd(), watched: watchedSignals().map(({ id, bits }) => ({ id, bits })),
  } };
  worker.postMessage(data);
}
function draw() {
  memory.update(frame);
  const displayCursor = frame?.cursor ?? cursor;
  const values = frame?.values ?? [];
  schematic.update(values, palette, radixFor, chipType);
  waveform.update({ signals: watchedSignals(), start: viewStart, end: viewEnd(), cursor: displayCursor, stepPs, frame, palette, radixFor });
  const now = String(nsAt(displayCursor));
  const total = ` / ${nsAt(end)} ns`;
  el('current-time').textContent = now;
  el('total-time').textContent = total;
  el('simulation-time').textContent = now + total;
  const progress = displayCursor / end;
  playbackProgress.value = progress;
  el('range-cursor').style.left = (100 * progress) + '%';
  renderPlaybackStatus();
  el('preview').textContent = !design ? '' : simulationError ? t('simUnavailable') : (frame?.computed ?? -1) < viewEnd()
    ? t('computing', { time: Math.max(0, nsAt(frame?.computed ?? 0)) })
    : t('computed', { time: nsAt(Math.min(end, frame!.computed)) });
}

function updateNavigation() {
  const band = el('range-window');
  band.style.left = (100 * viewStart / end) + '%';
  band.style.width = (100 * viewSpan / end) + '%';
  for (const [control, position, min, max] of [
    [band, viewStart, 0, end - viewSpan], [el('range-start'), viewStart, 0, viewEnd() - 1],
    [el('range-end'), viewEnd(), viewStart + 1, end],
  ] as const) {
    control.setAttribute('aria-valuemin', String(nsAt(min)));
    control.setAttribute('aria-valuemax', String(nsAt(max)));
    control.setAttribute('aria-valuenow', String(nsAt(position)));
    control.setAttribute('aria-valuetext', nsAt(position) + ' ns');
  }
  el('range-label').textContent = `${nsAt(viewStart)}–${nsAt(viewEnd())} ns`;
}
function setView(start: number, span: number) {
  viewSpan = Math.max(1, Math.min(end, Math.round(span)));
  viewStart = Math.max(0, Math.min(end - viewSpan, Math.round(start)));
  updateNavigation();
  frame = frame && { ...frame, waves: {} };
  draw();
  request();
}
function bindWaveRange() {
  const track = el('wave-range');
  let drag: { handle: string; x: number; start: number; finish: number } | undefined;
  const adjust = (handle: string, start: number, finish: number, delta: number) => {
    if (handle === 'range-start') {
      const next = Math.max(0, Math.min(finish - 1, start + delta));
      setView(next, finish - next);
    } else if (handle === 'range-end') setView(start, Math.max(1, Math.min(end - start, finish + delta - start)));
    else setView(start + delta, finish - start);
  };
  track.onpointerdown = event => {
    if (event.button !== 0) return;
    const handle = (event.target as HTMLElement).id;
    if (handle === track.id) return;
    drag = { handle, x: event.clientX, start: viewStart, finish: viewEnd() };
    track.setPointerCapture(event.pointerId);
  };
  track.onpointermove = event => {
    if (!drag || !track.hasPointerCapture(event.pointerId)) return;
    adjust(drag.handle, drag.start, drag.finish, Math.round((event.clientX - drag.x) * end / Math.max(1, track.clientWidth)));
  };
  track.onlostpointercapture = () => { drag = undefined; };
  track.onkeydown = event => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    adjust((event.target as HTMLElement).id, viewStart, viewEnd(), (event.key === 'ArrowLeft' ? -1 : 1) * (event.shiftKey ? period : 1));
  };
}
function zoomWave(scale: number, anchor?: number) {
  const focal = anchor ?? (cursor >= viewStart && cursor <= viewEnd() ? cursor : Math.round((viewStart + viewEnd()) / 2));
  const next = Math.max(1, Math.min(end, Math.round(viewSpan * scale)));
  if (next !== viewSpan) setView(focal - (focal - viewStart) * next / viewSpan, next);
}
function focusCursor() {
  if (button('follow').getAttribute('aria-pressed') !== 'true' || (cursor >= viewStart && cursor < viewEnd())) return;
  viewStart = Math.max(0, Math.min(end - viewSpan, cursor - Math.floor(viewSpan * .2)));
  updateNavigation();
}
function seek(time: number) {
  cursor = Math.max(0, Math.min(end, time));
  focusCursor();
  request();
}
function stop() {
  playing = false;
  clearInterval(playTimer);
  renderPlaybackStatus();
}
function toggleRun() {
  if (playing) { stop(); return; }
  if (!design || simulationError) return;
  if (cursor >= end) seek(0);
  playing = true;
  renderPlaybackStatus();
  let last = performance.now();
  let accruedPs = 0;
  playTimer = setInterval(() => {
    const now = performance.now();
    accruedPs += (now - last) * playbackRate;
    last = now;
    if (frame?.cursor !== cursor || frame.computed < cursor) return;
    if (cursor >= end) { stop(); return; }
    const ticks = Math.floor(accruedPs / stepPs);
    if (ticks) {
      accruedPs -= ticks * stepPs;
      seek(cursor + ticks);
    }
  }, 30);
}

function shownValue(signal: Signal, time: number) {
  if (!frame || frame.computed < time) return undefined;
  const bits = signal.bits ?? [];
  if (frame.cursor === time && (frame.values.length || bits.every(bit => typeof bit !== 'number'))) {
    return bits.map(bit => typeof bit === 'number' ? frame!.values[bit] : bit);
  }
  return frame.waves[signal.id]?.findLast(change => change.time <= time)?.value;
}
function editStart(time: number, duration: Duration) {
  return duration === 'period' ? time - time % period : time;
}
function submitEdit(signal: Signal, time: number, value: Vector, duration: Duration) {
  const start = editStart(time, duration);
  cursor = Math.min(cursor, start);
  focusCursor();
  simulationError = '';
  request({ type: 'edit', id: signal.id, time, value, duration });
  status(message('stimulusUpdated', { name: signal.name, time: nsAt(start) }));
}
function handlePart(part: Part, alternate: boolean) {
  if (part.child && alternate && memory.openScope(part.child)) {
    workspace.revealInspector();
    showInspector('memory');
    return;
  }
  if (part.child) { scopes.push(part.child); showScope(); return; }
  const signal = part.signal ? signalsById.get(part.signal) : undefined;
  if (!signal?.editable || simulationError) return;
  if (signal.clock) { showClock(signal); return; }
  const time = cursor;
  const value = shownValue(signal, time);
  if (signal.width === 1 && !alternate && value) submitEdit(signal, time, [value[0] === '1' ? '0' : '1'], 'end');
  else showValue(signal, time, 'end', true, value);
}
function handleWave(time: number, signal?: Signal, alternate = false) {
  if (!design || simulationError || playing) return;
  if (!signal?.editable || signal.clock) { if (!alternate) seek(time); return; }
  const duration = select('duration').value as Duration;
  const value = shownValue(signal, time);
  if (!alternate && signal.width === 1 && value) submitEdit(signal, time, [value[0] === '1' ? '0' : '1'], duration);
  else showValue(signal, time, duration, false, value);
}

let editing: { signal: Signal; time: number; diagram: boolean; changedRadix: boolean } | undefined;
let valueBase: Radix = 'bin';
const stimulusInput = input('value-input');
const durationControl = select('value-duration');

function previewStimulus() {
  if (!editing) return;
  el('value-error').textContent = '';
  try {
    const bits = parseValue(stimulusInput.value, editing.signal.width, valueBase);
    el('value-binary').textContent = formatValue(bits, 'bin');
  } catch {
    el('value-binary').textContent = '—';
  }
}

function previewDuration() {
  if (!editing) return;
  const duration = durationControl.value as Duration;
  const start = editStart(editing.time, duration);
  const stop = duration === 'end' ? end : Math.min(end, start + (duration === 'period' ? period : 1));
  el('value-range').textContent = (start === stop ? nsAt(start) : nsAt(start) + '–' + nsAt(stop)) + ' ns';
}

function showValue(signal: Signal, time: number, duration: Duration, diagram: boolean, value?: Vector) {
  editing = { signal, time, diagram, changedRadix: false };
  el('value-name').title = el('value-name').textContent = signal.name;
  el('value-width').textContent = signal.width + ' bit';
  el('value-time').textContent = nsAt(time) + ' ns';
  durationControl.disabled = diagram;
  durationControl.value = duration;
  valueBase = value?.some(bit => bit === 'x' || bit === 'z') ? 'bin' : radixFor(signal);
  select('value-radix').value = valueBase;
  stimulusInput.value = value ? formatValue(value, valueBase) : '';
  previewStimulus();
  previewDuration();
  dialog('value-dialog').showModal();
  stimulusInput.focus();
  stimulusInput.select();
}
stimulusInput.oninput = previewStimulus;
durationControl.onchange = previewDuration;
function convertStimulus(bits: Vector, radix: Radix) {
  const text = formatValue(bits, radix);
  if (radix === 'bin' || !/[XZ]/.test(text)) return text;
  // A mixed nibble may collapse to X in hex, and decimal cannot encode mixed states.
  if (radix === 'hex' && formatValue(parseValue(text, bits.length, radix), 'bin') === formatValue(bits, 'bin')) return text;
  return undefined;
}

on('value-radix', 'change', () => {
  if (!editing) return;
  const next = select('value-radix').value as Radix;
  try {
    const bits = parseValue(stimulusInput.value, editing.signal.width, valueBase);
    const converted = convertStimulus(bits, next);
    if (converted === undefined) {
      select('value-radix').value = 'bin';
      valueBase = 'bin';
      stimulusInput.value = formatValue(bits, 'bin');
      previewStimulus();
      el('value-error').textContent = t('showingBinary');
      return;
    }
    stimulusInput.value = converted;
  } catch { /* Keep unfinished input while selecting a new radix. */ }
  editing.changedRadix = true;
  valueBase = next;
  previewStimulus();
});
el<HTMLFormElement>('value-form').onsubmit = event => {
  event.preventDefault();
  if (!editing) return;
  try {
    const { signal, time, diagram } = editing;
    const value = parseValue(stimulusInput.value, signal.width, valueBase);
    if (editing.changedRadix) setDisplayRadix(signal, valueBase);
    submitEdit(signal, time, value, diagram ? 'end' : durationControl.value as Duration);
    dialog('value-dialog').close();
  } catch (error) { el('value-error').textContent = translate(errorMessage(error)); }
};

const followGlobal = input('clock-follow');
const clockPeriod = input('clock-period');
let clockTarget: Signal | undefined;
let independentPeriod = '';

function previewClock() {
  const mhz = 1000 / clockPeriod.valueAsNumber;
  el('clock-frequency').textContent = Number.isFinite(mhz) && mhz > 0 ? Number(mhz.toPrecision(6)) + ' MHz' : '—';
  el('clock-error').textContent = '';
}
function displayClockMode() {
  clockPeriod.disabled = followGlobal.checked;
  clockPeriod.value = followGlobal.checked ? String(nsAt(period)) : independentPeriod;
  previewClock();
}
function showClock(signal: Signal) {
  clockTarget = signal;
  el('clock-name').title = el('clock-name').textContent = signal.name;
  const ticks = clockOverrides.get(signal.id);
  followGlobal.checked = ticks === undefined;
  independentPeriod = String(nsAt(ticks ?? period));
  const multiple = nsAt(2);
  clockPeriod.min = clockPeriod.step = String(multiple);
  el('clock-hint').textContent = t('clockHint', { step: stepPs, multiple });
  displayClockMode();
  dialog('clock-dialog').showModal();
}
clockPeriod.oninput = () => {
  independentPeriod = clockPeriod.value;
  previewClock();
};
followGlobal.onchange = displayClockMode;
el<HTMLFormElement>('clock-form').onsubmit = event => {
  event.preventDefault();
  if (!clockTarget) return;
  const value = followGlobal.checked ? undefined : Math.round(clockPeriod.valueAsNumber * 1000) / stepPs;
  if (value !== undefined && (!clockPeriod.validity.valid || !Number.isSafeInteger(value) || value < 2 || value % 2)) {
    el('clock-error').textContent = t('invalidClock');
    clockPeriod.focus();
    return;
  }
  if (value === undefined) clockOverrides.delete(clockTarget.id);
  else clockOverrides.set(clockTarget.id, value);
  simulationError = '';
  request({ type: 'clock', id: clockTarget.id, period: value });
  status(message('clockUpdated'));
  dialog('clock-dialog').close();
};

function discardUnchangedDemo() {
  const demo = files.get('demo');
  if (demo && !demo.dirty) disposeFile(demo);
}

bindWorker();
on('new', 'click', () => {
  discardUnchangedDemo();
  let index = files.size;
  while ([...files.values()].some(file => file.source.name === `design${index}.sv`)) index++;
  switchTab(addFile({ id: crypto.randomUUID(), name: `design${index}.sv`, text: '' }));
  inputsChanged();
});
function openSources(sources: Source[]) {
  if (!sources.length) return;
  discardUnchangedDemo();
  const ids = sources.map(addFile);
  switchTab(ids[ids.length - 1]);
  inputsChanged();
}
on('open', 'click', () => {
  void window.desktop.open().then(openSources).catch(error => status(errorMessage(error), true));
});
on('save', 'click', () => { void save(); });
editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => { void save(); });
editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyS, () => { void save(true); });
const selectMode = bindTabs({ rtl: 'mode-rtl', gate: 'mode-gate' }, mode => {
  if (selectedMode === mode) return;
  setModeTab(mode);
  void synthesize();
});
function setModeTab(mode: BuildOptions['mode']) {
  const focusTab = document.activeElement?.closest('.mode-tabs');
  selectedMode = mode;
  selectMode(mode);
  if (focusTab) button('mode-' + mode).focus();
}
on('synthesize', 'click', () => { workspace.showSplit(); void synthesize(); });
on('signal-filter', 'input', renderInspector);
on('rewind', 'click', () => { stop(); seek(0); });
on('step', 'click', () => seek(cursor + 1));
on('cycle', 'click', () => seek(cursor + period));
on('play', 'click', toggleRun);
on('diagram-in', 'click', () => schematic.scale(1.25));
on('diagram-out', 'click', () => schematic.scale(.8));
on('diagram-fit', 'click', () => schematic.fit());
function bindToggle(id: string, changed: () => void) {
  const control = button(id);
  control.onclick = () => {
    control.setAttribute('aria-pressed', String(control.getAttribute('aria-pressed') !== 'true'));
    changed();
  };
}
bindToggle('critical-path', renderCriticalPath);
on('wave-in', 'click', () => zoomWave(.5));
on('wave-out', 'click', () => zoomWave(2));
on('wave-fit', 'click', () => setView(0, end));
bindWaveRange();
bindToggle('follow', () => { focusCursor(); request(); });
function changeAllDelays(zero: boolean) {
  if (!design) return;
  stop();
  cellDelays.clear();
  if (zero) for (const { type } of design.cells) cellDelays.set(type, 0);
  refreshCriticalPath();
  frame = undefined;
  simulationError = '';
  request({ type: 'delays', values: Object.fromEntries(cellDelays) });
  renderInspector();
  draw();
  status(zero ? message('delaysZeroed') : message('delaysRestored'));
}
on('zero-delays', 'click', () => changeAllDelays(true));
on('reset-delays', 'click', () => changeAllDelays(false));
const timingErrors = { 'step-size': 'invalidStepField', period: 'invalidPeriodField', end: 'invalidEndField' } as Record<string, MessageKey>;
const timingForm = el<HTMLFormElement>('timing');
let timingTimer: ReturnType<typeof setTimeout> | undefined;
let timingError: Message | undefined;
function applyTiming() {
  clearTimeout(timingTimer);
  const invalid = timingForm.querySelector<HTMLInputElement>('input:invalid');
  const step = input('step-size').valueAsNumber;
  const nextEnd = Math.round(input('end').valueAsNumber * 1000) / step;
  const nextPeriod = Math.round(input('period').valueAsNumber * 1000) / step;
  let error: Message | undefined;
  if (invalid) error = message(timingErrors[invalid.id]);
  else if (!Number.isSafeInteger(nextPeriod) || nextPeriod < 2 || nextPeriod % 2) error = message('invalidClock');
  else if (!Number.isSafeInteger(nextEnd) || nextEnd < 1 || nextEnd > 100_000) error = message('invalidEnd');
  if (error) {
    timingError = error;
    status(error, true);
    return;
  }
  const previousError = timingError;
  timingError = undefined;
  if (step === stepPs && nextPeriod === period && nextEnd === end) {
    if (previousError && statusContent === previousError) status(message('timingApplied'));
    return;
  }
  stop();
  const resetInputs = stepPs !== step;
  stepPs = step; period = nextPeriod; end = nextEnd;
  if (resetInputs && analysis) schematic.setArrivals(analysis.arrivals, formatDelay);
  renderCriticalPath();
  if (resetInputs) { memory.resetEvents(); cursor = 0; clockOverrides.clear(); }
  cursor = Math.min(cursor, end);
  viewStart = 0; viewSpan = end;
  frame = undefined; simulationError = '';
  updateSignalValues();
  updateNavigation();
  draw();
  request({ type: 'timing', timing: simTiming(), resetInputs });
  status(resetInputs ? message('stepChanged') : message('timingUpdated'));
}
// Let multi-digit edits settle before rescaling time and resetting the stimulus.
timingForm.oninput = () => {
  clearTimeout(timingTimer);
  timingTimer = setTimeout(applyTiming, 450);
};
timingForm.onchange = applyTiming;
timingForm.onkeydown = event => {
  if (event.key === 'Enter') { event.preventDefault(); applyTiming(); }
};
timingForm.onsubmit = event => { event.preventDefault(); applyTiming(); };

function renderLanguage() {
  memory.language();
  const locale = getLocale();
  document.documentElement.lang = locale;
  for (const choice of languageChoices) {
    choice.setAttribute('aria-pressed', String(choice.value === locale));
    if (choice.value === locale) el('language-name').textContent = choice.textContent;
  }
  el('editor-language-note').hidden = locale === startupLocale;
  for (const element of document.querySelectorAll<HTMLElement>('[data-i18n]')) {
    element.textContent = t(element.dataset.i18n as MessageKey);
  }
  for (const name of ['title', 'aria-label', 'placeholder']) {
    for (const element of document.querySelectorAll(`[data-i18n-${name}]`)) {
      element.setAttribute(name, t(element.getAttribute(`data-i18n-${name}`) as MessageKey));
    }
  }
  updateMarkers(problems.language());
  status(statusContent, el('notice').dataset.tone === 'error');
  lintStatus(lintContent);
  renderSynthesisStatus();
  el('signal-menu').hidden = true;
  renderTabs();
  renderInspector();
  renderCriticalPath();
  schematic.refreshLanguage();
  waveform.refreshLanguage();
  draw();
}
for (const choice of languageChoices) {
  choice.onclick = () => {
    languageMenu.hidePopover();
    const locale = isEnglish(choice.value) ? 'en' : 'zh-CN';
    if (locale !== getLocale()) {
      setLocale(locale);
      try { localStorage.setItem(localeStorageKey, locale); } catch { /* Keep the session preference. */ }
      renderLanguage();
    }
    languageControl.focus();
  };
}

updateNavigation();
renderLanguage();
async function openDesktopFiles(startup = false) {
  const { sources, failed } = await window.desktop.takeFiles();
  openSources(sources);
  if (sources.length) workspace.revealEditor();
  if (startup && !sources.length && !failed.length && !files.size) {
    switchTab(addFile({ id: 'demo', name: 'counter.sv', text: sample }));
    queueLint();
  }
  if (failed.length) status(message('openFilesFailed', { paths: failed.join(', ') }), true);
}
let desktopFiles = openDesktopFiles(true).catch(error => status(errorMessage(error), true));
window.desktop.onFilesAvailable(() => {
  desktopFiles = desktopFiles.then(() => openDesktopFiles()).catch(error => status(errorMessage(error), true));
});
