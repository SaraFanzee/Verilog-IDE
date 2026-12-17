import { getLocale, t } from './i18n';
import { categories, rules } from './lint-rules';
import { defaultLint, extraLintArgs, levelFor, validConfig, type Level, type LintConfig } from './lint-config';

const storageKey = 'verilog-ide-lint-v1';

function loadSettings() {
  try {
    const stored = JSON.parse(localStorage.getItem(storageKey) ?? 'null');
    if (typeof stored?.live === 'boolean' && validConfig(stored.config)) {
      extraLintArgs(stored.config.extra);
      return { live: stored.live as boolean, config: stored.config as LintConfig };
    }
  } catch { /* Use the built-in settings if storage is unavailable or invalid. */ }
  return { live: true, config: defaultLint };
}

export function bindLintSettings() {
  let saved = loadSettings();
  let draft: LintConfig;
  const live = document.querySelector<HTMLInputElement>('#live-lint')!;
  const mode = document.querySelector<HTMLSelectElement>('#lint-mode')!;
  const preset = document.querySelector<HTMLSelectElement>('#lint-preset')!;
  const category = document.querySelector<HTMLSelectElement>('#lint-category')!;
  const search = document.querySelector<HTMLInputElement>('#lint-search')!;
  const list = document.getElementById('lint-rules')!;
  const extra = document.querySelector<HTMLInputElement>('#lint-extra')!;
  const hint = document.getElementById('lint-mode-hint')!;
  const count = document.getElementById('lint-count')!;
  live.defaultChecked = saved.live;

  function updateHint() {
    hint.textContent = !live.checked ? t('lintDisabledHint') : t(mode.value === 'full' ? 'fullHint' : 'quickHint');
  }
  live.onchange = mode.onchange = updateHint;

  function filter() {
    const query = search.value.trim().toLowerCase();
    let matches = 0;
    rules.forEach(({ id, option, zh, en, category: group }, i) => {
      const row = list.children[i] as HTMLElement;
      row.hidden = (category.value !== '' && group !== Number(category.value)) ||
        ![id, '-W' + option, zh, en].some(term => term.toLowerCase().includes(query));
      if (!row.hidden) matches++;
    });
    count.textContent = t('lintCount', { matches, total: rules.length });
    document.getElementById('lint-empty')!.hidden = !!matches;
    list.scrollTop = 0;
  }
  category.onchange = search.oninput = filter;
  search.onkeydown = event => { if (event.key === 'Enter') event.preventDefault(); };

  function customize() {
    if (draft.preset !== 'custom') {
      draft.custom = Object.fromEntries(rules.map(rule => [rule.option, levelFor(draft, rule)]));
      draft.preset = 'custom';
      preset.value = 'custom';
    }
  }

  function render() {
    const en = getLocale() === 'en';
    list.replaceChildren(...rules.map(rule => {
      const row = document.createElement('label');
      const info = document.createElement('span');
      const name = document.createElement('code');
      name.textContent = rule.id + '  -W' + rule.option;
      info.append(name, en ? rule.en : rule.zh);
      const severity = document.createElement('select');
      severity.id = 'lint-' + rule.option;
      severity.append(new Option(t('lintIgnore'), 'ignore'), new Option(t('diagWarning'), 'warning'), new Option(t('diagError'), 'error'));
      severity.value = levelFor(draft, rule);
      severity.dataset.level = severity.value;
      severity.onchange = () => {
        customize();
        draft.custom[rule.option] = severity.value as Level;
        severity.dataset.level = severity.value;
      };
      row.append(info, severity);
      return row;
    }));
    filter();
  }

  preset.onchange = () => {
    if (preset.value === 'custom' && !Object.keys(draft.custom).length) customize();
    draft.preset = preset.value as LintConfig['preset'];
    render();
  };
  extra.oninput = () => extra.setCustomValidity('');

  function reset(config: LintConfig, enabled: boolean) {
    draft = structuredClone(config);
    mode.value = draft.mode;
    preset.value = draft.preset;
    live.checked = enabled;
    extra.value = draft.extra;
    extra.setCustomValidity('');
    search.value = '';
    category.replaceChildren(new Option(t('lintAllCategories'), ''),
      ...categories.map((pair, i) => new Option(pair[getLocale() === 'en' ? 1 : 0], String(i))));
    updateHint();
    render();
  }
  document.getElementById('lint-reset')!.onclick = () => reset(defaultLint, true);

  return {
    get config() { return saved.config; },
    get live() { return saved.live; },
    open() { reset(saved.config, saved.live); },
    save() {
      draft.mode = mode.value as LintConfig['mode'];
      draft.extra = extra.value.trim();
      try { extraLintArgs(draft.extra); }
      catch (error) {
        extra.setCustomValidity((error as Error).message);
        extra.reportValidity();
        return 'invalid';
      }
      const next = { live: live.checked, config: draft };
      if (JSON.stringify(next) === JSON.stringify(saved)) return 'same';
      try { localStorage.setItem(storageKey, JSON.stringify(next)); }
      catch { /* Still apply the preference for this session. */ }
      saved = next;
      return 'changed';
    },
  };
}
