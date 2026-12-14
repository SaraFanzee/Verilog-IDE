import { t, type MessageKey } from './i18n';

type EditorMode = 'full' | 'split' | 'hidden';

export function bindDivider(bar: HTMLElement, resize: (event: PointerEvent) => void) {
  bar.onpointerdown = event => {
    if (event.button === 0) bar.setPointerCapture(event.pointerId);
  };
  bar.onpointermove = event => {
    if (bar.hasPointerCapture(event.pointerId)) resize(event);
  };
}

function labelButton(button: HTMLButtonElement, key: MessageKey) {
  button.dataset.i18nTitle = button.dataset.i18nAriaLabel = key;
  button.title = button.ariaLabel = t(key);
}

export function bindWorkspace(workspace: HTMLElement, transport: HTMLElement) {
  const editor = workspace.querySelector<HTMLElement>('#source-panel')!;
  const panels = workspace.querySelector<HTMLElement>('.simulation-panels')!;
  const split = workspace.querySelector<HTMLElement>('#editor-split')!;
  const less = split.querySelector<HTMLButtonElement>('#editor-less')!;
  const more = split.querySelector<HTMLButtonElement>('#editor-more')!;
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  let mode: EditorMode = 'full';
  let animations: Animation[] = [];

  function settle() {
    delete workspace.dataset.transitioning;
    transport.hidden = mode === 'full';
    for (const animation of animations) animation.cancel();
    animations = [];
  }

  function slide(single: 'full' | 'hidden') {
    // Reversing an unfinished slide keeps the divider at its current position.
    if (workspace.dataset.transitioning === single) {
      for (const animation of animations) animation.reverse();
      return;
    }
    settle();
    workspace.dataset.transitioning = single;
    transport.hidden = false;
    const timing: KeyframeAnimationOptions = {
      duration: 210, easing: 'cubic-bezier(.22, .76, .24, 1)', fill: 'both',
    };
    const frames = (open: string, closed: string) => mode === 'split' ? [closed, open] : [open, closed];
    if (single === 'full') {
      // Slide each surface by its own width, keeping the circuit at its split size.
      const move = { transform: frames('translateX(0)', 'translateX(100%)') };
      animations = [
        panels.animate(move, timing),
        transport.animate(move, timing),
        editor.animate({ flexBasis: frames('var(--split-width)', 'calc(100% - var(--divider-width))') }, timing),
      ];
    } else {
      animations = [editor.animate({ marginLeft: frames('0px', 'calc(-1 * (var(--split-width) + var(--divider-width)))') }, timing)];
    }
    animations[0].onfinish = () => {
      if (animations[0]?.playState === 'finished') settle();
    };
  }

  function show(next: EditorMode) {
    const previous = mode;
    mode = next;
    workspace.dataset.editor = mode;
    const focused = document.activeElement;
    less.hidden = editor.inert = mode === 'hidden';
    more.hidden = transport.inert = panels.inert = mode === 'full';
    labelButton(less, mode === 'full' ? 'editorSide' : 'editorHide');
    labelButton(more, mode === 'hidden' ? 'editorSide' : 'editorFull');
    if (less.hidden && focused === less) more.focus({ preventScroll: true });
    if (more.hidden && focused === more) less.focus({ preventScroll: true });
    if (previous === mode) return;
    if (reducedMotion.matches) settle();
    else if (mode !== 'split') slide(mode);
    else if (previous !== 'split') slide(previous);
  }
  less.onclick = () => show(mode === 'full' ? 'split' : 'hidden');
  more.onclick = () => show(mode === 'hidden' ? 'split' : 'full');
  show('full');

  const toggle = workspace.querySelector<HTMLButtonElement>('#panel-toggle')!;
  const inspector = workspace.querySelector<HTMLElement>('#inspector')!;
  const divider = workspace.querySelector<HTMLElement>('#inspect-split')!;
  function setInspector(open: boolean) {
    inspector.hidden = divider.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    labelButton(toggle, open ? 'collapseInspector' : 'expandInspector');
  }
  toggle.onclick = () => setInspector(inspector.hidden);

  // Keep the split ratio independent of the two single-pane modes.
  split.querySelector<HTMLElement>('.split-actions')!.onpointerdown = event => event.stopPropagation();
  bindDivider(split, event => {
    if (mode !== 'split' || animations.length) return;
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
