import { bindLintSettings } from './lint-settings';
import { bindTabs } from './tabs';
import { t } from './i18n';
import { scriptProblem, synthesisScript } from './synthesis-script';
import type { BuildOptions } from './protocol';

type Mode = BuildOptions['mode'];
type Template = NonNullable<BuildOptions['template']>;
type Profile = Pick<BuildOptions, 'mode' | 'hierarchy' | 'observe' | 'abc' | 'optimize'> & {
  template: Template;
  script: string;
};

const hints = {
  rtl: 'templateRtlHint', rtlFull: 'templateRtlFullHint', gate: 'templateGateHint',
  area: 'templateAreaHint', timing: 'templateTimingHint', arithmetic: 'templateArithmeticHint',
} as const;

function defaults(template: Template): Profile {
  const mode: Mode = template === 'rtl' || template === 'rtlFull' ? 'rtl' : 'gate';
  const debug = template === 'rtl' || template === 'gate';
  const flags = { mode, template, hierarchy: debug, observe: debug, optimize: true, abc: mode === 'gate' && !debug };
  return { ...flags, script: synthesisScript(flags) };
}

export function bindSynthesisSettings(getMode: () => Mode, onChange: (mode: Mode) => void, onLintChange: () => void) {
  const dialog = document.querySelector<HTMLDialogElement>('#settings-dialog')!;
  const form = dialog.querySelector('form')!;
  const lint = bindLintSettings();
  const standard = form.querySelector<HTMLSelectElement>('#standard')!;
  const template = form.querySelector<HTMLSelectElement>('#synth-template')!;
  const reset = form.querySelector<HTMLButtonElement>('#script-reset')!;
  const input = (id: string) => form.querySelector<HTMLInputElement>('#' + id)!;
  const area = (id: string) => form.querySelector<HTMLTextAreaElement>('#' + id)!;
  const lines = (id: string) => area(id).value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const script = area('yosys-script');
  const numbers = document.getElementById('script-lines')!;
  const switches = ['hierarchy', 'observe', 'optimize', 'abc'] as const;
  const activate = bindTabs({ general: 'general-tab', inputs: 'inputs-tab', lint: 'lint-tab' });

  function readInputs() {
    return {
      standard: standard.value as BuildOptions['standard'], top: input('top').value.trim(),
      includes: lines('includes'), defines: lines('defines'), parameters: lines('parameters'),
    };
  }

  // The two schematic tabs recall their own last saved template. Drafts never
  // reach a pending lint or synthesis job, even while switching templates.
  let saved = readInputs();
  const selected: Record<Mode, Template> = { rtl: 'rtl', gate: 'gate' };
  const profiles = new Map<Template, Profile>();
  const drafts = new Map<Template, Profile>();
  let current: Profile;
  let initial: Profile;
  let lineCount = 0;
  const profile = (name: Template) => profiles.get(name) ?? defaults(name);

  function showArguments() {
    const args = ['inputs.f', '--std ' + standard.value];
    if (input('top').value) args.push('--top ' + input('top').value);
    if (input('hierarchy').checked) args.push('--best-effort-hierarchy');
    document.getElementById('option-hint')!.textContent = args.join('  ·  ');
  }

  function updateEditor() {
    current.script = script.value;
    const custom = current.script !== synthesisScript(current);
    const skipBalance = current.template === 'timing' && !current.abc && !custom;
    document.getElementById('template-hint')!.textContent = t(skipBalance ? 'abcOff' : hints[current.template]);
    for (const id of ['observe', 'optimize', 'abc']) input(id).disabled = custom;
    document.getElementById('script-edited')!.hidden = !custom;
    document.getElementById('commands-hint')!.textContent = t(custom ? 'scriptCustomHint' : 'commandsHint');
    reset.disabled = !custom && switches.every(id => current[id] === initial[id]);
    script.setCustomValidity('');
    const count = script.value.split('\n').length;
    if (lineCount !== count) {
      lineCount = count;
      numbers.textContent = Array.from({ length: count }, (_, i) => i + 1).join('\n');
    }
    numbers.scrollTop = script.scrollTop;
  }

  function showProfile(next: Profile) {
    current = { ...next };
    initial = defaults(current.template);
    template.value = current.template;
    for (const id of switches) input(id).checked = current[id];
    input('abc').closest('label')!.hidden = current.mode !== 'gate';
    input('optimize').closest('label')!.hidden = current.mode !== 'rtl';
    script.value = current.script;
    script.scrollTop = script.scrollLeft = 0;
    showArguments();
    updateEditor();
  }

  template.onchange = () => {
    drafts.set(current.template, current);
    const name = template.value as Template;
    showProfile(drafts.get(name) ?? profile(name));
  };
  reset.onclick = () => showProfile(initial);
  script.oninput = updateEditor;
  script.onscroll = () => { numbers.scrollTop = script.scrollTop; };
  standard.onchange = input('top').oninput = showArguments;
  for (const id of switches) {
    input(id).onchange = () => {
      current[id] = input(id).checked;
      if (id === 'hierarchy') showArguments();
      else script.value = synthesisScript(current);
      updateEditor();
    };
  }

  // Reveal the invalid control before Chromium focuses it on submission.
  input('lint-extra').oninvalid = () => activate('lint');
  input('top').oninvalid = script.oninvalid = () => activate('general');

  form.onsubmit = () => {
    const issue = scriptProblem(script.value);
    if (issue) {
      script.setCustomValidity(t(issue === 'source' ? 'scriptSourceRequired' : 'scriptDesignRequired'));
      script.reportValidity();
      return false;
    }
    const changed = lint.save();
    if (changed === 'invalid') return false;
    const next = readInputs();
    current.script = script.value;
    const previous = profile(selected[getMode()]);
    selected[current.mode] = current.template;
    profiles.set(current.template, { ...current });
    if (JSON.stringify([next, current]) !== JSON.stringify([saved, previous])) {
      saved = next;
      onChange(current.mode);
    } else if (changed === 'changed') onLintChange();
  };
  document.getElementById('add-include')!.onclick = async () => {
    const path = await window.desktop.directory();
    if (path && dialog.open) area('includes').value = [...lines('includes'), path].join('\n');
  };

  document.getElementById('settings')!.onclick = () => {
    standard.value = saved.standard;
    input('top').value = saved.top;
    for (const id of ['includes', 'defines', 'parameters'] as const) area(id).value = saved[id].join('\n');
    lint.open();
    activate('general');
    drafts.clear();
    showProfile(profile(selected[getMode()]));
    dialog.showModal();
  };
  return {
    get options(): BuildOptions { return { ...saved, ...profile(selected[getMode()]) }; },
    get lint() { return lint.config; },
    get liveLint() { return lint.live; },
  };
}
