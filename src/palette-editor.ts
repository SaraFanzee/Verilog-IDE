import type { Logic } from './design';
import type { MessageKey } from './i18n';
import { defaultPalette, type Palette } from './schematic';

const componentColors = [
  ['input', 'inputColor', '#5b8fb2', '#1b374d'], ['output', 'output', '#bb8b56', '#4a3220'],
  ['inout', 'inoutColor', '#5c9c90', '#203d38'], ['other', 'otherColor', '#445368', '#1c2633'],
] as const;

function caption(key: MessageKey) {
  const span = document.createElement('span');
  span.dataset.i18n = key;
  return span;
}

function colorRow(group: string) {
  const row = document.createElement('div');
  row.className = 'color-row';
  document.getElementById(group)!.append(row);
  return row;
}

function picker(row: HTMLElement, name: MessageKey, value: string, update: (color: string) => void, component?: string) {
  const label = document.createElement('label');
  const text = caption(name);
  const input = document.createElement('input');
  input.type = 'color';
  input.value = value;
  label.append(text);
  if (component) {
    text.id = component + '-' + name;
    input.setAttribute('aria-labelledby', component + ' ' + text.id);
  } else {
    const hex = document.createElement('code');
    hex.setAttribute('aria-hidden', 'true');
    hex.textContent = input.value.toUpperCase();
    input.addEventListener('input', () => { hex.textContent = input.value.toUpperCase(); });
    label.append(hex);
  }
  input.oninput = () => update(input.value);
  label.append(input);
  row.append(label);
}

function diagramColor(row: HTMLElement, variable: string, name: MessageKey, initial: string, component?: string) {
  let color = initial;
  try {
    const saved = localStorage.getItem(variable);
    if (saved && /^#[0-9a-f]{6}$/i.test(saved)) color = saved;
  } catch { /* Use the session color. */ }
  document.documentElement.style.setProperty(variable, color);
  picker(row, name, color, value => {
    document.documentElement.style.setProperty(variable, value);
    try { localStorage.setItem(variable, value); } catch { /* Keep the session color. */ }
  }, component);
}

export function bindPaletteEditor(redraw: () => void) {
  const palette: Palette = { ...defaultPalette };
  try {
    const saved = JSON.parse(localStorage.getItem('verilog-palette') ?? '{}');
    for (const state of Object.keys(palette) as Logic[]) {
      if (/^#[0-9a-f]{6}$/i.test(saved[state] ?? '')) palette[state] = saved[state];
    }
  } catch { /* Defaults also work when storage is unavailable. */ }
  const legend = document.getElementById('legend')!;
  const names = { '0': 'logicLow', '1': 'logicHigh', x: 'logicUnknown', z: 'logicHighZ' } as const;
  for (const state of Object.keys(palette) as Logic[]) {
    const item = document.createElement('span');
    item.dataset.state = state.toUpperCase();
    item.dataset.i18nTitle = names[state];
    const dot = document.createElement('i');
    dot.style.backgroundColor = palette[state];
    item.append(dot, caption(names[state]));
    legend.append(item);
    picker(colorRow('logic-colors'), names[state], palette[state], value => {
      dot.style.backgroundColor = value;
      palette[state] = value;
      try { localStorage.setItem('verilog-palette', JSON.stringify(palette)); } catch { /* Session palette remains available. */ }
      redraw();
    });
  }
  for (const [kind, name, stroke, fill] of componentColors) {
    const row = colorRow('part-colors');
    const title = caption(name);
    title.id = 'color-' + kind;
    row.append(title);
    diagramColor(row, '--' + kind + '-stroke', 'colorBorder', stroke, title.id);
    diagramColor(row, '--' + kind + '-fill', 'colorFill', fill, title.id);
  }
  diagramColor(colorRow('canvas-colors'), '--diagram-background', 'canvasColor', '#121820');
  diagramColor(colorRow('canvas-colors'), '--bus-outline', 'busBorder', '#d4dbea');
  diagramColor(colorRow('canvas-colors'), '--critical-color', 'criticalPath', '#ff73b5');

  const dialog = document.querySelector<HTMLDialogElement>('#color-dialog')!;
  const groups = dialog.querySelectorAll<HTMLInputElement>('input[name="colors"]');
  for (const group of groups) group.onchange = () => {
    for (const choice of groups) document.getElementById(choice.getAttribute('aria-controls')!)!.hidden = !choice.checked;
  };
  document.getElementById('colors')!.onclick = () => dialog.showModal();
  return palette;
}
