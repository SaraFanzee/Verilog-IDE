import type { editor } from 'monaco-editor';
import { t } from './i18n';
import type { Source } from './protocol';

// Lexical hints for the editor only, including unsaved and incomplete declarations.
// Ignore comments, quoted text and macro definitions without preprocessing the file.
export function moduleRanges(text: string) {
  const tokens = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*"?|`define\b(?:\\\r?\n|[^\r\n])*|\\\S+|[\w$]+|[^\s]/g;
  const ranges: { name: string; start: number; nameOffset: number; end: number }[] = [];
  let start: number | undefined;
  for (const match of text.matchAll(tokens)) {
    const word = match[0];
    if (word.startsWith('//') || word.startsWith('/*')) continue;
    if (word === 'module' || word === 'macromodule') {
      start = match.index;
    } else if (word === 'endmodule') {
      const last = ranges.at(-1);
      if (last && last.end === text.length) last.end = match.index + word.length;
      start = undefined;
    } else if (start !== undefined && word !== 'static' && word !== 'automatic') {
      if (/^[a-zA-Z_\\]/.test(word)) ranges.push({ name: word, start, nameOffset: match.index, end: text.length });
      start = undefined;
    }
  }
  return ranges;
}

export function bindModulePath(editor: editor.IStandaloneCodeEditor, label: HTMLElement) {
  const decorations = editor.createDecorationsCollection();
  let ranges: ReturnType<typeof moduleRanges> = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  function followCursor() {
    const model = editor.getModel();
    const position = editor.getPosition();
    if (!model || !position || timer) return;
    const offset = model.getOffsetAt(position);
    const current = ranges.findLast(range => range.start <= offset && offset <= range.end);
    if (label.textContent !== (current?.name ?? '')) {
      label.textContent = label.title = current?.name ?? '';
    }
  }
  function refresh() {
    clearTimeout(timer);
    timer = undefined;
    const model = editor.getModel();
    if (!model) { label.textContent = ''; return; }
    ranges = moduleRanges(model.getValue());
    decorations.set(ranges.map(({ name, nameOffset }) => {
      const { lineNumber, column } = model.getPositionAt(nameOffset);
      return {
        range: { startLineNumber: lineNumber, endLineNumber: lineNumber, startColumn: column, endColumn: column + name.length },
        options: { inlineClassName: 'hdl-module' },
      };
    }));
    followCursor();
  }
  editor.onDidChangeModel(refresh);
  editor.onDidChangeModelContent(() => {
    clearTimeout(timer);
    timer = setTimeout(refresh, 120);
  });
  editor.onDidChangeCursorPosition(followCursor);
}

export function fileKind(name: string) {
  return /\.(svh?|vh?)$/i.exec(name)?.[1].toUpperCase() ?? 'HDL';
}

export function createTab(source: Source, select: () => void, close: () => void) {
  const group = document.createElement('div');
  group.className = 'file-tab';
  const tab = document.createElement('button');
  tab.type = 'button';
  tab.setAttribute('role', 'tab');
  tab.setAttribute('aria-controls', 'editor');
  tab.onclick = select;
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'close-tab close-icon';
  remove.onclick = close;
  group.append(tab, remove);
  return {
    group,
    update(selected: boolean, dirty: boolean) {
      const { name, path } = source;
      tab.dataset.kind = fileKind(name);
      tab.textContent = name;
      tab.title = path ?? name;
      tab.setAttribute('aria-selected', String(selected));
      tab.toggleAttribute('data-dirty', dirty);
      tab.setAttribute('aria-label', dirty ? t('dirtyFile', { name }) : name);
      remove.title = t('closeFile', { name });
      remove.setAttribute('aria-label', remove.title);
    },
  };
}
