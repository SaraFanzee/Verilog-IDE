import { exportWords, importWords, parseWords, type FileFormat } from './memory-file';
import { formatValue, parseValue, type Radix, type Vector } from './design';
import { getLocale } from './i18n';
import type { Memory, Image, Deposit } from './memory';
import type { Frame } from './sim-worker';

const tr = (zh: string, en: string) => getLocale() === 'en' ? en : zh;
const hex = (n: number) => (n < 0 ? '-0x' : '0x') + Math.abs(n).toString(16).toUpperCase().padStart(2, '0');
const key = (m: Memory | Image) => JSON.stringify([m.module, m.name]);
interface History { events: Deposit[]; images: Image[] }
interface Actions {
  pause(): void;
  ready(initial: boolean): boolean;
  deposit(events: Deposit[]): void;
  apply(images: Image[]): void;
  ns(time: number): number;
  go(time: number): boolean;
}
export function memoryEditor(actions: Actions) {
  const panel = document.getElementById('memory-pane')!;
  const win = document.getElementById('memory-editor')!;
  const modal = document.querySelector<HTMLDialogElement>('#memory-change')!;
  const files = document.getElementById('mem-files')!;
  const button = (id: string) => win.querySelector<HTMLButtonElement>('#mem-' + id)!;
  const input = (id: string) => win.querySelector<HTMLInputElement>('#mem-' + id)!;
  const view = win.querySelector<HTMLSelectElement>('#mem-view')!;
  const fileType = win.querySelector<HTMLSelectElement>('#mem-file')!;
  const cols = win.querySelector<HTMLSelectElement>('#mem-cols')!;
  const base = win.querySelector<HTMLSelectElement>('#mem-base')!;
  const log = win.querySelector<HTMLElement>('.mem-log')!;
  const table = win.querySelector('table')!;
  const initialMode = input('init');
  let gridKey = '';
  const note = (text = '') => { win.querySelector('.mem-note')!.textContent = text; };
  let memories: Memory[] = [], banks: Memory[] = [];
  let frame: Frame | undefined;
  let state: History = { events: [], images: [] };
  let undo: History[] = [], redo: History[] = [];
  let applied: Image[] = [];
  let selected = 0, anchor = 0, page = 0, logPage = 0;
  let displayedLog: Deposit[] | undefined;
  let displayedRadix: Radix | undefined;
  let filter = '';
  const init = () => initialMode.checked;
  const width = () => banks.reduce((n,m) => n + m.width, 0);
  const count = () => banks[0].words.length;
  const stride = () => view.value === 'bytes' ? Math.ceil(width()/8) : 1;
  const address = (i: number) => hex((i + banks[0].start) * stride());
  const abi = 'zero ra sp gp tp t0 t1 t2 s0 s1 a0 a1 a2 a3 a4 a5 a6 a7 s2 s3 s4 s5 s6 s7 s8 s9 s10 s11 t3 t4 t5 t6'.split(' ');
  const register = (i: number) => 'x' + i + (abi[i] ? ' · ' + abi[i] : '');
  const range = () => [Math.min(anchor, selected), Math.max(anchor, selected)];
  const pageSize = () => Number(cols.value) * 16;
  const radix = () => base.value as Radix;
  const draft = (m: Memory) => state.images.find(image => key(image) === key(m))?.words ?? m.initial;
  const editable = (i: number) => init() || banks.every(m => m.writable[i]);
  function read(i: number): Vector | undefined {
    const value: Vector = [];
    for (const m of banks) {
      if (init() || m.rom) value.push(...(init() ? draft(m) : m.initial)[i]);
      else {
        const word = m.words[i];
        if (!frame || frame.computed < frame.cursor || !word || word.length !== m.width) return;
        for (const b of word) value.push(typeof b === 'number' ? frame.values[b] ?? 'x' : b);
      }
    }
    return value;
  }
  function select(i: number, extend = false) {
    const focused = table.contains(document.activeElement);
    selected = Math.max(0, Math.min(i, count() - 1));
    if (!extend) anchor = selected;
    page = Math.floor(selected / pageSize()) * pageSize();
    input('address').value = address(selected);
    note();
    render();
    const cell = table.querySelector<HTMLElement>('[data-index="' + selected + '"]');
    if (focused) cell?.focus({ preventScroll: true });
    cell?.scrollIntoView({ block:'nearest', inline:'nearest' });
  }
  function open(group: Memory[]) {
    banks = group;
    cols.value = width() > 64 ? '1' : width() > 32 ? '2' : '4';
    const rows = Math.min(16, Math.ceil(count()/Number(cols.value)));
    win.style.height = 'min(' + (290 + 32*rows) + 'px, 78vh)';
    win.hidden = false;
    log.hidden = true;
    win.style.left = Math.min(win.offsetLeft, Math.max(0,innerWidth-win.offsetWidth))+'px';
    win.style.top = Math.min(win.offsetTop, Math.max(0,innerHeight-win.offsetHeight))+'px';
    input('live').checked = true;
    view.value = 'words';
    view.options[2].disabled = count() !== 32 || banks[0].start !== 0;
    select(0);
  }
  function list() {
    panel.replaceChildren();
    const search = document.createElement('input');
    search.type = 'search';
    search.placeholder = tr('搜索存储器','Find memory');
    search.setAttribute('aria-label', search.placeholder);
    search.value = filter;
    const rows = document.createElement('div');
    const merge = document.createElement('button');
    const group: Memory[] = [];
    const order = document.createElement('small');
    order.className = 'bank-order';
    merge.disabled = true;
    merge.textContent = tr('合并查看 · 先选低位','Combine · LSB first');
    merge.onclick = () => open([...group]);
    const columns = document.createElement('div');
    columns.className = 'memory-columns';
    const dimensions = document.createElement('span');
    dimensions.textContent = tr('深度 × 位宽','Depth × width');
    columns.append(tr('存储器','Memory'), dimensions);
    rows.className = 'memory-list';
    panel.append(search, merge, order, columns, rows);
    if (!memories.length) rows.textContent = tr('未识别到存储器','No memories found');
    for (const m of memories) {
      const row = document.createElement('div');
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.setAttribute('aria-label', m.label);
      const item = document.createElement('button');
      const name = document.createElement('span');
      name.textContent = m.label;
      item.title = m.label;
      const detail = document.createElement('small');
      detail.textContent = m.words.length + ' × ' + m.width;
      const type = document.createElement('span');
      type.textContent = m.rom ? 'ROM' : 'RAM';
      type.className = 'memory-kind';
      item.append(type, name, detail);
      item.onclick = () => open([m]);
      check.onchange = () => {
        if (check.checked) group.push(m);
        else group.splice(group.indexOf(m), 1);
        merge.disabled = group.length < 2 || group.some(b => b.start !== group[0].start || b.words.length !== group[0].words.length);
        merge.title = group.map(b => b.label).join(' → ');
        order.textContent = !group.length ? '' : group.length > 1 && merge.disabled ?
          tr('深度和起始下标必须一致','Depth and start index must match') :
          tr('低 → 高  ','Low → high  ') + merge.title;
      };
      row.append(check,item);
      rows.append(row);
    }
    const searchRows = () => {
      filter = search.value.toLowerCase();
      for (const row of rows.children) (row as HTMLElement).hidden = !row.textContent?.toLowerCase().includes(filter);
    };
    search.oninput = searchRows;
    searchRows();
  }
  function language() {
    const columns = cols.value || '4';
    cols.replaceChildren(...[1,2,4,8,16].map(n => new Option(n + tr(' 列', n === 1 ? ' col' : ' cols'), String(n))));
    cols.value = columns;
    displayedLog = undefined;
    const layout = view.value, format = fileType.value;
    view.replaceChildren(new Option(tr('字地址','Word'),'words'), new Option(tr('字节地址','Byte'),'bytes'), new Option('RISC-V','abi'));
    view.value = layout || 'words';
    view.options[2].disabled = !banks.length || count() !== 32 || banks[0].start !== 0;
    fileType.replaceChildren(new Option(tr('文本','Text'),'text'), new Option('HEX','hex'), new Option('BIN TXT','binary'),
      new Option('CSV','csv'), new Option(tr('原始小端','Raw LE'),'le'), new Option(tr('原始大端','Raw BE'),'be'));
    fileType.value = format || 'text';
    table.title = tr('双击编辑，拖动选择范围','Double-click to edit, drag to select');
    list();
    render();
  }
  function change(next: History) {
    undo.push(state);
    if (undo.length > 50) undo.shift();
    redo = [];
    restore(next);
  }
  function restore(next: History) {
    actions.pause();
    if (state.events !== next.events) actions.deposit(next.events);
    state = next;
    note();
    render();
  }
  function renderLog() {
    if (log.hidden || (displayedLog === state.events && displayedRadix === radix())) return;
    displayedLog = state.events;
    displayedRadix = radix();
    log.replaceChildren();
    const events = [...state.events].sort((a,b) => a.time - b.time);
    const pages = Math.ceil(events.length / 50);
    logPage = Math.max(0, Math.min(logPage, pages-1));
    if (pages > 1) {
      const prev = document.createElement('button'), next = document.createElement('button');
      prev.textContent = '‹'; next.textContent = '›';
      prev.disabled = !logPage; next.disabled = logPage === pages-1;
      prev.onclick = () => { logPage--; displayedLog = undefined; renderLog(); };
      next.onclick = () => { logPage++; displayedLog = undefined; renderLog(); };
      log.append(prev, ' ' + (logPage+1) + ' / ' + pages + ' ', next);
    }
    for (const event of events.slice(logPage*50,logPage*50+50)) {
      const m = memories.find(m => m.id === event.id)!;
      const row = document.createElement('div');
      const remove = document.createElement('button');
      remove.textContent = '×';
      remove.title = tr('删除写入','Remove deposit');
      remove.onclick = () => change({ ...state, events: state.events.filter(e => e !== event) });
      const jump = document.createElement('button');
      jump.title = tr('定位到写入时刻和地址','Go to time and address');
      jump.textContent = actions.ns(event.time) + ' ns · ' + m.label + ' [' + hex(event.index + m.start) + '] ← ' + formatValue(event.value,radix());
      jump.onclick = () => {
        if (!actions.go(event.time)) { note(tr('超出仿真时长','Beyond simulation end')); return; }
        open([m]);
        select(event.index);
      };
      row.append(remove, jump);
      log.append(row);
    }
    if (!events.length) log.textContent = tr('暂无写入记录','No deposits');
  }
  // Keep cells and keyboard focus intact while a running simulation updates their values.
  function layoutGrid(n: number) {
    const label = view.selectedOptions[0].text;
    const next = [page, count(), n, label, stride(), banks[0].start].join('/');
    if (gridKey === next) return;
    gridKey = next;
    const heading = (row: HTMLTableRowElement, text: string, scope: 'col' | 'row') => {
      const cell = document.createElement('th');
      cell.scope = scope;
      cell.textContent = text;
      row.append(cell);
    };
    const head = table.tHead!, body = table.tBodies[0];
    head.replaceChildren();
    const row = head.insertRow();
    heading(row, label + ' · HEX', 'col');
    for (let j = 0; j < n; j++) heading(row, '+' + (j*stride()).toString(16).toUpperCase(), 'col');
    body.replaceChildren();
    for (let i = page; i < Math.min(count(), page + pageSize()); i += n) {
      const line = body.insertRow();
      heading(line, address(i), 'row');
      for (let j = i; j < Math.min(i + n, count()); j++) {
        const cell = line.insertCell();
        cell.dataset.index = String(j);
        if (view.value === 'abi') cell.dataset.register = register(j);
      }
    }
  }
  function render() {
    if (win.hidden) return;
    const [lo,hi] = range();
    const n = Number(cols.value);
    const initial = init();
    const changed = new Set(frame?.storageChanges);
    const reads = new Set<number>(), writes = new Set<number>();
    if (!initial && frame && frame.computed >= frame.cursor) for (const bank of banks) {
      for (const port of bank.ports) {
        const bit = (b: import('./protocol').Bit) => typeof b === 'number' ? frame!.values[b] : b;
        const addr = port.address.map(bit).reverse().join('');
        if (!port.enable.some(b => bit(b) === '1') || !/^[01]+$/.test(addr)) continue;
        (port.write ? writes : reads).add(parseInt(addr,2)-bank.start);
      }
    }
    win.querySelector<HTMLElement>('.mem-key')!.hidden = initial;
    win.querySelector<HTMLElement>('.mem-apply')!.hidden = !initial;
    const time = win.querySelector('time')!;
    time.hidden = initial;
    time.textContent = frame ? actions.ns(frame.cursor) + ' ns' : '…';
    const caption = win.querySelector('strong')!;
    caption.title = caption.textContent = (banks.length > 1 ? tr('低 → 高  ','Low → high  ') : '') + banks.map(m => m.label).join(' → ');
    win.querySelector('#mem-size')!.textContent = count() + ' × ' + width() + ' b';
    win.querySelector('#mem-page')!.textContent = (page / pageSize() + 1) + ' / ' + Math.ceil(count() / pageSize());
    layoutGrid(n);
    const marked = new Set(state.events.filter(e => e.time === frame?.cursor && banks.some(m => m.id === e.id)).map(e => e.index));
    let current = '';
    for (const cell of table.querySelectorAll<HTMLTableCellElement>('td[data-index]')) {
      const j = Number(cell.dataset.index);
      const value = read(j);
      const text = value ? formatValue(value, radix()) : '—';
      if (j === selected) current = text;
      if (cell.textContent !== text) {
        cell.textContent = text;
        cell.title = address(j) + ' · ' + text;
      }
      cell.classList.toggle('changed', !initial && banks.some(m => m.words[j]?.some(b => typeof b === 'number' && changed.has(b))));
      cell.classList.toggle('reading', reads.has(j));
      cell.classList.toggle('writing', writes.has(j));
      cell.classList.toggle('picked', j >= lo && j <= hi);
      cell.classList.toggle('unknown', !!value?.some(b => b === 'x' || b === 'z'));
      cell.classList.toggle('modified', initial ? banks.some(m => draft(m)[j].join('') !== m.initial[j].join('')) : marked.has(j));
      cell.tabIndex = j === selected ? 0 : -1;
    }
    const allowed = editable(selected);
    const selection = win.querySelector<HTMLElement>('#mem-selection')!;
    selection.title = selection.textContent = lo === hi ? address(lo) + ' · ' + current + ' · ' + base.selectedOptions[0].text
      : address(lo) + ' – ' + address(hi) + ' · ' + (hi-lo+1) + tr(' 个字',' words');
    win.querySelector('#mem-readonly')!.textContent = allowed ? '' : banks.some(m => m.rom)
      ? tr('ROM 只读，请切换到初始值','ROM · switch to Initial to edit')
      : tr('只读 · 无独立存储映射','Read-only · no independent storage');
    for (const id of ['edit','import','fill']) button(id).disabled = !allowed || (!initial && !frame?.values.length);
    button('prev').disabled = !page;
    button('next').disabled = page + pageSize() >= count();
    button('undo').disabled = !undo.length;
    button('redo').disabled = !redo.length;
    button('apply').disabled = state.images === applied;
    button('events').hidden = initial;
    button('events').setAttribute('aria-expanded', String(!log.hidden));
    button('events').textContent = tr('写入记录','Deposits') + ' (' + state.events.length + ')';
    renderLog();
  }
  function write(entries: Map<number, Vector>, time: number) {
    if (!entries.size || [...entries.keys()].some(i => !Number.isInteger(i) || i < 0 || i >= count() || !editable(i))) {
      throw Error(tr('目标越界或只读，未写入','Empty, out of range or read-only. No changes.'));
    }
    if (!actions.ready(init()) || (!init() && frame?.cursor !== time)) throw Error(tr('请等待当前时刻计算完成','Wait for the current frame'));
    let offset = 0;
    const images = [...state.images];
    const events = state.events.filter(e => e.time !== time || !entries.has(e.index) || !banks.some(m => m.id === e.id));
    for (const m of banks) {
      if (init() && memories.filter(b => key(b) === key(m)).length !== 1) throw Error(tr('多个实例共享此模块，无法单独修改初值','Shared module · cannot initialize a single instance'));
      const words = init() ? [...draft(m)] : [];
      for (const [index,bits] of entries) {
        const value = bits.slice(offset, offset + m.width);
        if (init()) words[index] = value;
        else events.push({id:m.id, index, time, value});
      }
      if (init()) {
        const image = {module:m.module, name:m.name, start:m.start, words};
        const index = images.findIndex(x => key(x) === key(m));
        if (index < 0) images.push(image);
        else images[index] = image;
      }
      offset += m.width;
    }
    change(init() ? { ...state, images } : { ...state, events });
  }
  function edit(fill = false, pasted?: string) {
    actions.pause();
    if (button('edit').disabled || modal.open) return;
    if (!actions.ready(init())) { note(tr('正在计算，请稍后再试','Computing. Try again shortly.')); return; }
    const time = frame?.cursor ?? 0;
    const [lo,hi] = range();
    const area = modal.querySelector('textarea')!;
    const error = modal.querySelector('.mem-error')!;
    const value = read(lo);
    const format = !fill && pasted === undefined && value?.some(b => b === 'x' || b === 'z') ? 'bin' : radix();
    area.value = pasted ?? (fill ? '0' : value ? formatValue(value,format) : '');
    error.textContent = '';
    modal.querySelector('h2')!.textContent = address(lo) + (fill ? ' – ' + address(hi) : '') + ' · ' + format.toUpperCase() +
      ' · ' + (init() ? tr('初始值','Initial') : actions.ns(time) + ' ns');
    modal.querySelector('span')!.textContent = fill ? tr('填充值','Fill with') : tr('输入数值或粘贴连续数据','Enter a word or paste consecutive values');
    const [cancel,save] = modal.querySelectorAll('button');
    cancel.onclick = () => modal.close();
    save.textContent = init() ? tr('暂存','Stage') : tr('写入一次','Deposit');
    modal.querySelector('form')!.onsubmit = e => {
      e.preventDefault();
      try {
        const entries = parseWords(area.value,width(),format,lo,banks[0].start);
        if (lo !== hi && [...entries.keys()].some(i => i < lo || i > hi)) throw Error(tr('超出选区，未写入','Paste exceeds selection'));
        if (fill) {
          const word = parseValue(area.value,width(),format);
          for (let i=lo; i<=hi; i++) entries.set(i,word);
        }
        write(entries,time);
        modal.close();
      } catch (err) { error.textContent = String(err); }
    };
    area.onkeydown = e => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); save.click(); }
    };
    modal.showModal();
    area.select();
  }
  function output(all: boolean) {
    const [lo,hi] = range();
    const full = all && lo === hi;
    const words = [];
    for (let i = full ? 0 : lo; i <= (full ? count()-1 : hi); i++) {
      const word = read(i);
      if (!word) throw Error(tr('范围内有不可见数据','Unavailable word in range'));
      words.push(word);
    }
    return words;
  }
  button('copy').onclick = async () => {
    try { await navigator.clipboard.writeText(output(false).map(w => formatValue(w,radix())).join('\n')); note(tr('已复制','Copied')); }
    catch (e) { note(String(e)); }
  };
  button('export').onclick = () => {
    files.hidePopover();
    try {
      const a = document.createElement('a');
      const format = fileType.value as FileFormat;
      const suffix = { text: 'txt', hex: 'hex', binary: 'mem', csv: 'csv', le: 'bin', be: 'bin' };
      a.href = URL.createObjectURL(new Blob([exportWords(output(true),format,radix())]));
      a.download = banks[0].label + '.' + suffix[format];
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    } catch (e) { note(String(e)); }
  };
  button('import').onclick = () => {
    files.hidePopover();
    actions.pause();
    const file = document.createElement('input');
    file.type = 'file';
    const codec = fileType.value as FileFormat, prior = state;
    const last = range()[1];
    const target = banks, time = frame?.cursor, initial = init(), first = range()[0], format = radix();
    file.onchange = async () => {
      try {
        const data = file.files?.[0];
        if (!data) return;
        const bytes = new Uint8Array(await data.arrayBuffer());
        if (state !== prior || banks !== target || init() !== initial || time !== frame?.cursor) throw Error(tr('目标已变化，请重新导入','Target changed. Import again.'));
        const entries = importWords(bytes,codec,width(),format,first,banks[0].start);
        if (first !== last && [...entries.keys()].some(i => i < first || i > last)) {
          throw Error(tr('超出选区，未导入','Import exceeds selection'));
        }
        write(entries,time ?? 0);
        note(entries.size + tr(' 个字已导入',' words imported'));
      } catch (e) { note(String(e)); }
    };
    file.click();
  };
  button('edit').onclick = () => edit();
  button('fill').onclick = () => edit(true);
  button('undo').onclick = () => { redo.push(state); restore(undo.pop()!); };
  button('redo').onclick = () => { undo.push(state); restore(redo.pop()!); };
  button('apply').onclick = () => {
    if (state.events.length && !window.confirm(tr('应用全部初值并清除仿真写入记录？','Apply all images and clear deposits?'))) return;
    actions.pause();
    actions.apply(state.images);
  };
  button('events').onclick = () => { log.hidden = !log.hidden; render(); };
  button('close').onclick = () => { files.hidePopover(); win.hidden = true; };
  button('prev').onclick = () => select(page - pageSize());
  button('next').onclick = () => select(page + pageSize());
  button('go').onclick = () => {
    const text = input('address').value.trim();
    const i = /^-?(0x)?[\da-f]+$/i.test(text) ? parseInt(text,16) / stride() - banks[0].start : NaN;
    if (Number.isInteger(i) && i >= 0 && i < count()) select(i);
    else note(tr('地址越界','Address out of range'));
  };
  button('find').onclick = () => {
    try {
      const value = parseValue(input('search').value,width(),radix()).join('');
      for (let j = 1; j <= count(); j++) {
        const i = (selected+j)%count();
        if (read(i)?.join('') === value) { select(i); return; }
      }
      note(tr('未找到','Not found'));
    } catch (e) { note(String(e)); }
  };
  for (const [id,action] of [['address','go'],['search','find']]) input(id).onkeydown = e => {
    if (e.key === 'Enter') button(action).click();
  };
  view.onchange = () => {
    if (view.value === 'abi') cols.value = '2';
    select(selected);
  };
  input('live').onchange = initialMode.onchange = () => {
    log.hidden = true;
    select(selected);
  };
  base.onchange = cols.onchange = () => select(selected,true);
  const grid = win.querySelector<HTMLElement>('.mem-grid')!;
  function cellIndex(e: MouseEvent) {
    const cell = (e.target as Element).closest<HTMLElement>('[data-index]');
    return cell ? Number(cell.dataset.index) : undefined;
  }
  grid.onmousedown = e => {
    const i = cellIndex(e);
    if (i === undefined || e.button !== 0) return;
    e.preventDefault();
    select(i,e.shiftKey);
    grid.focus({ preventScroll: true });
    if (e.detail === 2 && !e.shiftKey) edit();
  };
  grid.onmousemove = e => {
    const i = cellIndex(e);
    if (e.buttons === 1 && i !== undefined && i !== selected) select(i,true);
  };
  grid.onpaste = e => { e.preventDefault(); edit(false,e.clipboardData?.getData('text')); };
  grid.onkeydown = e => {
    const delta: Record<string,number> = {ArrowRight:1,ArrowLeft:-1,ArrowUp:-Number(cols.value),ArrowDown:Number(cols.value),PageDown:pageSize(),PageUp:-pageSize()};
    if (e.key in delta) { e.preventDefault(); select(selected + delta[e.key],e.shiftKey); }
    if (e.key === 'Enter') edit();
    if (e.ctrlKey || e.metaKey) {
      if (e.key === 'a') { e.preventDefault(); anchor=0; select(count()-1,true); }
      if (e.key === 'c') { e.preventDefault(); button('copy').click(); }
    }
  };
  window.addEventListener('resize', () => {
    if (win.hidden) return;
    if (win.offsetLeft + win.offsetWidth > innerWidth) win.style.left = Math.max(0, innerWidth-win.offsetWidth)+'px';
    if (win.offsetTop + win.offsetHeight > innerHeight) win.style.top = Math.max(0, innerHeight-win.offsetHeight)+'px';
  });
  const header = win.querySelector('header')!;
  header.onpointerdown = e => {
    if (e.button !== 0 || button('close').contains(e.target as Node)) return;
    const dx = e.clientX - win.offsetLeft, dy = e.clientY - win.offsetTop;
    header.setPointerCapture(e.pointerId);
    header.onpointermove = ev => {
      win.style.left = Math.max(0,Math.min(innerWidth-win.offsetWidth,ev.clientX-dx))+'px';
      win.style.top = Math.max(0,Math.min(innerHeight-win.offsetHeight,ev.clientY-dy))+'px';
    };
    header.onlostpointercapture = () => { header.onpointermove = null; };
  };
  return {
    language,
    openScope(scope: string) {
      const path = JSON.parse(scope) as string[];
      const matches = memories.filter(m => {
        const names = JSON.parse(m.id);
        return path.every((name, i) => names[i] === name);
      });
      if (!matches.length) return false;
      filter = path.slice(1).join('.').toLowerCase();
      list();
      if (matches.length === 1) open(matches);
      else win.hidden = true;
      return true;
    },
    update(next?: Frame) {
      if (frame === next) return;
      frame = next;
      render();
    },
    resetEvents() { state = { ...state, events: [] }; undo=[]; redo=[]; render(); },
    changed: () => state.events.length > 0 || state.images.length > 0,
    load(next: Memory[], images: Image[] = []) {
      files.hidePopover();
      modal.close();
      const ids = banks.map(m => m.id);
      memories = next;
      banks = ids.flatMap(id => memories.find(m => m.id === id) ?? []);
      if (!banks.length || banks.length !== ids.length || !images.length) win.hidden = true;
      frame = undefined;
      applied = images;
      state = { events: [], images };
      undo=[]; redo=[]; filter='';
      list();
      if (!win.hidden) select(Math.min(selected,count()-1));
    }
  };
}
