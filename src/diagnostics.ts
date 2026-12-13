import { t, translate } from './i18n';
import type { BuildResult, Diagnostic } from './protocol';
import { bindDivider } from './workspace';

type Output = Pick<BuildResult, 'log' | 'logMessage'>;
type View = 'diagnostics' | 'log';
const labels = { error: 'diagError', warning: 'diagWarning', note: 'diagNote' } as const;

// Keep raw output selectable, without creating a DOM node for every log line.
function renderOutput(host: HTMLElement, output: Output) {
  const text = output.logMessage ? [translate(output.logMessage), output.log].filter(Boolean).join('\n') : output.log;
  const parts: (string | HTMLElement)[] = [];
  let offset = 0;
  for (const match of text.matchAll(/^.*?\b(error|warning|note):/gim)) {
    const prefix = document.createElement('span');
    prefix.dataset.severity = match[1].toLowerCase();
    prefix.textContent = match[0];
    parts.push(text.slice(offset, match.index), prefix);
    offset = match.index + match[0].length;
    if (parts.length >= 1000) break;
  }
  if (offset < text.length) parts.push(text.slice(offset));
  host.replaceChildren(...parts);
}

export function bindDiagnostics(filename: (id: string) => string, navigate: (item: Diagnostic) => void) {
  const pane = document.getElementById('log-pane')!;
  const grip = document.getElementById('diagnostic-grip')!;
  const toggle = document.getElementById('log-toggle')!;
  const list = document.getElementById('diagnostics')!;
  const log = document.getElementById('log')!;
  const tabs = {
    diagnostics: document.getElementById('diagnostic-tab')!,
    log: document.getElementById('log-tab')!,
  };
  const icons = {
    error: document.querySelector('.summary[data-severity="error"] svg')!,
    warning: document.querySelector('.summary[data-severity="warning"] svg')!,
    note: document.querySelector('.diagnostic-bar > svg')!,
  };
  let items: Diagnostic[] = [];
  let selected: Diagnostic | undefined;
  let output: Output = { log: '' };

  function expand(open: boolean) {
    grip.hidden = pane.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    toggle.title = t(open ? 'diagCollapse' : 'diagExpand');
    toggle.setAttribute('aria-label', toggle.title);
  }
  function show(view: View) {
    list.hidden = view !== 'diagnostics';
    log.hidden = view !== 'log';
    for (const [name, tab] of Object.entries(tabs)) {
      tab.setAttribute('aria-selected', String(view === name));
      tab.tabIndex = view === name ? 0 : -1;
    }
    expand(true);
  }
  toggle.onclick = () => expand(pane.hidden);
  for (const view of ['diagnostics', 'log'] as const) {
    const tab = tabs[view];
    tab.onclick = () => show(view);
    tab.onkeydown = event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === 'Home' ? 'diagnostics' : event.key === 'End' ? 'log'
        : view === 'log' ? 'diagnostics' : 'log';
      show(next);
      tabs[next].focus();
    };
  }
  bindDivider(grip, event => {
    const bounds = pane.getBoundingClientRect();
    const editor = document.getElementById('editor')!;
    const limit = bounds.bottom - editor.getBoundingClientRect().top - 100;
    const delta = grip.getBoundingClientRect().top - event.clientY;
    const height = Math.max(60, Math.min(limit, bounds.height + delta));
    pane.style.setProperty('--diagnostic-height', height + 'px');
  });

  function renderList() {
    const counts = { error: 0, warning: 0, note: 0 };
    list.replaceChildren(...items.map(item => {
      const { id, line, column, message, severity } = item;
      counts[severity]++;
      const row = document.createElement('button');
      row.type = 'button';
      row.dataset.severity = severity;
      const description = document.createElement('span');
      const location = document.createElement('small');
      location.textContent = t('diagLocation', { file: filename(id), line, column });
      description.append(message, location);
      row.append(icons[severity].cloneNode(true), description);
      row.setAttribute('aria-label', [t(labels[severity]), message, location.textContent].join(', '));
      if (item === selected) row.setAttribute('aria-current', 'true');
      row.onclick = () => {
        selected = item;
        list.querySelector('[aria-current]')?.removeAttribute('aria-current');
        row.setAttribute('aria-current', 'true');
        navigate(item);
      };
      return row;
    }));
    document.getElementById('problem-count')!.textContent = items.length ? String(items.length) : '';
    for (const severity of ['error', 'warning'] as const) {
      const counter = document.getElementById(severity + '-count')!;
      counter.textContent = String(counts[severity]);
      counter.parentElement!.setAttribute('aria-label', t(labels[severity]) + ' ' + counts[severity]);
    }
    return counts.error;
  }

  return {
    update(next: Diagnostic[]) {
      items = next;
      selected = undefined;
      list.scrollTop = 0;
      return renderList();
    },
    setOutput({ log: text, logMessage }: Output) {
      output = { log: text, logMessage };
      renderOutput(log, output);
      log.scrollTop = 0;
    },
    show,
    language() {
      expand(!pane.hidden);
      list.dataset.empty = t('diagEmpty');
      log.dataset.empty = t('logEmpty');
      renderList();
      renderOutput(log, output);
    },
  };
}
