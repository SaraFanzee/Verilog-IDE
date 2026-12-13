// Keep keyboard and pointer activation on the same path. Callers can also
// select a tab directly, e.g. to restore the last successful synthesis mode.
export function bindTabs<Key extends string>(ids: Record<Key, string>, onRequest?: (key: Key) => void) {
  const tabs = (Object.keys(ids) as Key[]).map(key => {
    const button = document.getElementById(ids[key]) as HTMLButtonElement;
    const panel = document.getElementById(button.getAttribute('aria-controls')!)!;
    return { key, button, panel };
  });

  function select(key: Key) {
    const active = tabs.find(tab => tab.key === key)!;
    for (const tab of tabs) {
      const selected = tab === active;
      tab.button.tabIndex = selected ? 0 : -1;
      tab.button.setAttribute('aria-selected', String(selected));
      // The RTL and gate tabs share the same schematic panel.
      tab.panel.hidden = tab.panel !== active.panel;
    }
    active.panel.setAttribute('aria-labelledby', active.button.id);
  }

  tabs.forEach(({ button, key }, index) => {
    button.onclick = () => (onRequest ?? select)(key);
    button.onkeydown = event => {
      const count = tabs.length;
      let next: number;
      switch (event.key) {
        case 'ArrowLeft': next = (index + count - 1) % count; break;
        case 'ArrowRight': next = (index + 1) % count; break;
        case 'Home': next = 0; break;
        case 'End': next = count - 1; break;
        default: return;
      }
      event.preventDefault();
      const target = tabs[next].button;
      target.click();
      if (target.getAttribute('aria-selected') === 'true') target.focus();
    };
  });
  return select;
}
