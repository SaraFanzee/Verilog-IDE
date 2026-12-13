import { t } from './i18n';
import type { BuildOptions } from './protocol';

export function bindSynthesisSettings(onChange: () => void) {
  const dialog = document.querySelector<HTMLDialogElement>('#settings-dialog')!;
  const form = dialog.querySelector('form')!;
  const tabs = [...form.querySelectorAll<HTMLButtonElement>('[role=tab]')];
  const standard = form.querySelector('select')!;
  const input = (id: string) => form.querySelector<HTMLInputElement>('#' + id)!;
  const area = (id: string) => form.querySelector<HTMLTextAreaElement>('#' + id)!;
  const lines = (id: string) => area(id).value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);

  function read() {
    const options: Omit<BuildOptions, 'mode'> = {
      standard: standard.value as BuildOptions['standard'], top: input('top').value.trim(),
      hierarchy: input('hierarchy').checked, optimize: input('optimize').checked,
      abc: input('abc').checked, observe: input('observe').checked,
      includes: lines('includes'), defines: lines('defines'), parameters: lines('parameters'),
      extraCommands: lines('extra-commands'),
    };
    return { options, liveLint: input('live-lint').checked };
  }

  // A pending lint job must never see edits in an unconfirmed dialog.
  let saved = read();
  form.onsubmit = () => {
    const next = read();
    for (const option of standard.options) option.defaultSelected = option.selected;
    for (const field of form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')) {
      if (field instanceof HTMLInputElement && field.type === 'checkbox') field.defaultChecked = field.checked;
      else field.defaultValue = field.value;
    }
    if (JSON.stringify(next) !== JSON.stringify(saved)) {
      saved = next;
      onChange();
    }
  };
  document.getElementById('settings-cancel')!.onclick = () => dialog.close();
  document.getElementById('add-include')!.onclick = async () => {
    const path = await window.desktop.directory();
    if (path && dialog.open) area('includes').value = [...lines('includes'), path].join('\n');
  };

  function activate(active: HTMLButtonElement) {
    for (const tab of tabs) {
      const selected = tab === active;
      tab.tabIndex = selected ? 0 : -1;
      tab.setAttribute('aria-selected', String(selected));
      document.getElementById(tab.getAttribute('aria-controls')!)!.hidden = !selected;
    }
  }
  tabs.forEach((tab, index) => {
    tab.onclick = () => activate(tab);
    tab.onkeydown = event => {
      const keys: Record<string, number> = {
        ArrowLeft: (index + tabs.length - 1) % tabs.length, ArrowRight: (index + 1) % tabs.length,
        Home: 0, End: tabs.length - 1,
      };
      const next = tabs[keys[event.key]];
      if (!next) return;
      event.preventDefault();
      activate(next);
      next.focus();
    };
  });
  // Reveal the invalid control before Chromium tries to focus it on submission.
  input('top').oninvalid = () => activate(tabs[0]);

  const hint = document.getElementById('option-hint')!;
  const descriptions: Record<string, () => string> = {
    standard: () => 'read_slang --std ' + standard.value + '  ·  slang --std ' + standard.value,
    top: () => input('top').value ? 'read_slang --top ' + input('top').value : 'hierarchy -check -auto-top',
    hierarchy: () => input('hierarchy').checked ? 'read_slang --best-effort-hierarchy' : t('hierarchyOff'),
    observe: () => t(input('observe').checked ? 'observeHint' : 'observeOff'),
    optimize: () => t(input('optimize').checked ? 'optimizeHint' : 'optimizeOff'),
    abc: () => t(input('abc').checked ? 'abcHint' : 'abcOff'),
    'live-lint': () => t(input('live-lint').checked ? 'lintHint' : 'lintDisabledHint'),
  };
  for (const [id, describe] of Object.entries(descriptions)) {
    const field = document.getElementById(id)!;
    const show = () => { hint.textContent = describe(); };
    field.onfocus = field.oninput = field.closest('label')!.onmouseenter = show;
  }
  document.getElementById('settings')!.onclick = () => {
    form.reset();
    activate(tabs[0]);
    hint.textContent = descriptions.standard();
    dialog.showModal();
  };
  return { get options() { return saved.options; }, get liveLint() { return saved.liveLint; } };
}
