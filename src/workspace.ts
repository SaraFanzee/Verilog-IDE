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

  // Keep the split ratio independent of the two single-pane modes.
  bindDivider(workspace.querySelector('#editor-split')!, event => {
    const bounds = workspace.getBoundingClientRect();
    const width = Math.max(126, Math.min(event.clientX - bounds.left, bounds.width - 320));
    workspace.style.setProperty('--editor-width', width / bounds.width * 100 + '%');
  });
  bindDivider(workspace.querySelector('#inspect-split')!, event => {
    const bounds = workspace.querySelector('.diagram-row')!.getBoundingClientRect();
    const width = Math.max(174, Math.min(bounds.width * .38, bounds.right - event.clientX));
    workspace.style.setProperty('--inspect-width', width + 'px');
  });
  bindDivider(workspace.querySelector('#wave-split')!, event => {
    const bounds = workspace.getBoundingClientRect();
    const height = Math.max(130, Math.min(bounds.height - 280, bounds.bottom - event.clientY));
    workspace.style.setProperty('--wave-height', height + 'px');
  });
  return {
    showSplit: () => show('split'),
    revealEditor: () => { if (workspace.dataset.editor === 'hidden') show('split'); },
  };
}
