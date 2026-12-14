import { t } from './i18n';

type EditorMode = 'full' | 'split' | 'hidden';

export function bindDivider(bar: HTMLElement, resize: (event: PointerEvent) => void) {
  bar.onpointerdown = event => {
    if (event.button === 0) bar.setPointerCapture(event.pointerId);
  };
  bar.onpointermove = event => {
    if (bar.hasPointerCapture(event.pointerId)) resize(event);
  };
}

export function bindWorkspace(workspace: HTMLElement, controls: HTMLElement) {
  const buttons = controls.querySelectorAll('button');
  function show(mode: EditorMode) {
    workspace.dataset.editor = mode;
    for (const button of buttons) button.setAttribute('aria-pressed', String(button.value === mode));
  }
  for (const button of buttons) button.onclick = () => show(button.value as EditorMode);
  show('full');

  const toggle = workspace.querySelector<HTMLButtonElement>('#panel-toggle')!;
  const inspector = workspace.querySelector<HTMLElement>('#inspector')!;
  const divider = workspace.querySelector<HTMLElement>('#inspect-split')!;
  function setInspector(open: boolean) {
    inspector.hidden = divider.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    const key = open ? 'collapseInspector' : 'expandInspector';
    toggle.dataset.i18nTitle = toggle.dataset.i18nAriaLabel = key;
    toggle.title = toggle.ariaLabel = t(key);
  }
  toggle.onclick = () => setInspector(inspector.hidden);

  // Keep the split ratio independent of the two single-pane modes.
  bindDivider(workspace.querySelector('#editor-split')!, event => {
    const bounds = workspace.getBoundingClientRect();
    const width = Math.max(126, Math.min(event.clientX - bounds.left, bounds.width - 400));
    workspace.style.setProperty('--editor-width', width / bounds.width * 100 + '%');
  });
  bindDivider(divider, event => {
    const bounds = workspace.querySelector('.diagram-row')!.getBoundingClientRect();
    const width = Math.max(174, Math.min(bounds.width * .38, bounds.right - event.clientX));
    workspace.style.setProperty('--inspect-width', width + 'px');
  });
  bindDivider(workspace.querySelector('#wave-split')!, event => {
    const bounds = workspace.getBoundingClientRect();
    const height = Math.min(bounds.height - 280, bounds.bottom - event.clientY);
    workspace.style.setProperty('--wave-height', height + 'px');
  });
  return {
    revealInspector: () => setInspector(true),
    showSplit: () => show('split'),
    revealEditor: () => { if (workspace.dataset.editor === 'hidden') show('split'); },
  };
}
