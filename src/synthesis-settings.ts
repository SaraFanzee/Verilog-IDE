import { bindLintSettings } from './lint-settings';
import { bindTabs } from './tabs';
import { t } from './i18n';
import type { BuildOptions } from './protocol';

export function bindSynthesisSettings(onChange: () => void, onLintChange: () => void) {
  const dialog = document.querySelector<HTMLDialogElement>('#settings-dialog')!;
  const form = dialog.querySelector('form')!;
  const lint = bindLintSettings();
  const standard = form.querySelector<HTMLSelectElement>('#standard')!;
  const input = (id: string) => form.querySelector<HTMLInputElement>('#' + id)!;
  const area = (id: string) => form.querySelector<HTMLTextAreaElement>('#' + id)!;
  const lines = (id: string) => area(id).value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);

  function read(): Omit<BuildOptions, 'mode' | 'lint'> {
    return {
      standard: standard.value as BuildOptions['standard'], top: input('top').value.trim(),
      hierarchy: input('hierarchy').checked, optimize: input('optimize').checked,
      abc: input('abc').checked, observe: input('observe').checked,
      includes: lines('includes'), defines: lines('defines'), parameters: lines('parameters'),
      extraCommands: lines('extra-commands'),
    };
  }

  // A pending lint job must never see edits in an unconfirmed dialog.
  let saved = read();
  form.onsubmit = () => {
    const changed = lint.save();
    if (changed === 'invalid') return false;
    const next = read();
    for (const option of standard.options) option.defaultSelected = option.selected;
    for (const field of form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')) {
      if (field instanceof HTMLInputElement && field.type === 'checkbox') field.defaultChecked = field.checked;
      else field.defaultValue = field.value;
    }
    if (JSON.stringify(next) !== JSON.stringify(saved)) {
      saved = next;
      onChange();
    } else if (changed === 'changed') onLintChange();
  };
  document.getElementById('add-include')!.onclick = async () => {
    const path = await window.desktop.directory();
    if (path && dialog.open) area('includes').value = [...lines('includes'), path].join('\n');
  };

  const activate = bindTabs({ general: 'general-tab', inputs: 'inputs-tab', lint: 'lint-tab', commands: 'commands-tab' });
  // Reveal the invalid control before Chromium tries to focus it on submission.
  input('lint-extra').oninvalid = () => activate('lint');
  input('top').oninvalid = () => activate('general');

  const hint = document.getElementById('option-hint')!;
  const descriptions: Record<string, () => string> = {
    standard: () => 'read_slang --std ' + standard.value + '  ·  slang --std ' + standard.value,
    top: () => input('top').value ? 'read_slang --top ' + input('top').value +
      (lint.config.mode === 'full' ? '  ·  slang --top ' + input('top').value : '') : 'hierarchy -check -auto-top',
    hierarchy: () => input('hierarchy').checked ? 'read_slang --best-effort-hierarchy' : t('hierarchyOff'),
    observe: () => t(input('observe').checked ? 'observeHint' : 'observeOff'),
    optimize: () => t(input('optimize').checked ? 'optimizeHint' : 'optimizeOff'),
    abc: () => t(input('abc').checked ? 'abcHint' : 'abcOff'),
  };
  for (const [id, describe] of Object.entries(descriptions)) {
    const field = document.getElementById(id)!;
    const show = () => { hint.textContent = describe(); };
    field.onfocus = field.oninput = field.closest('label')!.onmouseenter = show;
  }
  document.getElementById('settings')!.onclick = () => {
    form.reset();
    lint.open();
    activate('general');
    hint.textContent = descriptions.standard();
    dialog.showModal();
  };
  return {
    get options() { return saved; },
    get lint() { return lint.config; },
    get liveLint() { return lint.live; },
  };
}
