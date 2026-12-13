import { exportWords, importWords, parseWords, type FileFormat } from './memory-file';
import { formatValue, parseValue, type Radix, type Vector } from './design';
import { getLocale } from './i18n';
import type { Memory, Image, Deposit } from './memory';
import type { Frame } from './sim-worker';

const tr = (zh: string, en: string) => getLocale() === 'en' ? en : zh;
const hex = (n: number) => (n < 0 ? '-' : '') + Math.abs(n).toString(16).toUpperCase().padStart(4, '0');
const key = (m: Memory | Image) => JSON.stringify([m.module, m.name]);
const title = (m: Memory) => (m.rom ? 'ROM' : 'RAM') + ' · ' + m.words.length + ' × ' + m.width + ' b';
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
  const win = document.createElement('section');
  win.id = 'memory-editor';
  win.hidden = true;
  win.innerHTML = `
    <header><strong></strong><button id="mem-close">×</button></header>
    <div class="mem-tools">
      <select id="mem-mode"></select>
      <select id="mem-base"><option value="hex">HEX</option><option value="bin">BIN</option><option value="uint">DEC</option><option value="int">SDEC</option></select>
      <select id="mem-cols"><option>1</option><option>2</option><option selected>4</option><option>8</option><option>16</option></select>
      <select id="mem-view"></select>
      <button id="mem-prev">‹</button><input id="mem-address" spellcheck="false" size="7">
      <button id="mem-go"></button><button id="mem-next">›</button>
      <input id="mem-search" size="9"><button id="mem-find"></button>
    </div>
    <div class="mem-grid"><table><thead></thead><tbody></tbody></table></div>
    <div class="mem-info"></div>
    <div class="mem-tools">
      <button id="mem-edit" class="primary"></button><button id="mem-fill"></button>
      <button id="mem-copy"></button><select id="mem-file"></select><button id="mem-import"></button><button id="mem-export"></button>
      <button id="mem-undo">↶</button><button id="mem-redo">↷</button>
      <button id="mem-events"></button><button id="mem-apply"></button>
    </div>
    <div class="mem-key"></div>
    <div class="mem-log" hidden></div><div class="mem-note" role="status"></div>`;
  const modal = document.createElement('dialog');
  modal.id = 'memory-change';
  modal.innerHTML = `<form><h2></h2><label><span></span><textarea rows="5" spellcheck="false" required></textarea></label>
    <div class="mem-error" role="alert"></div><div class="dialog-actions"><button type="button"></button><button class="primary"></button></div></form>`;
  document.body.append(win, modal);
  const button = (id: string) => win.querySelector<HTMLButtonElement>('#mem-' + id)!;
  const input = (id: string) => win.querySelector<HTMLInputElement>('#mem-' + id)!;
  const mode = win.querySelector<HTMLSelectElement>('#mem-mode')!;
  const view = win.querySelector<HTMLSelectElement>('#mem-view')!;
  const fileType = win.querySelector<HTMLSelectElement>('#mem-file')!;
  const cols = win.querySelector<HTMLSelectElement>('#mem-cols')!;
  const base = win.querySelector<HTMLSelectElement>('#mem-base')!;
  const log = win.querySelector<HTMLElement>('.mem-log')!;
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
  const init = () => mode.value === 'init';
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
    selected = Math.max(0, Math.min(i, count() - 1));
    if (!extend) anchor = selected;
    page = Math.floor(selected / pageSize()) * pageSize();
    input('address').value = address(selected);
    note();
    render();
    win.querySelector<HTMLElement>('[data-index="' + selected + '"]')?.scrollIntoView({ block:'nearest', inline:'nearest' });
  }
  function open(group: Memory[]) {
    banks = group;
    win.style.height = 'min(' + Math.min(685, 315 + 26*Math.ceil(count()/4)) + 'px, 78vh)';
    win.hidden = false;
    log.hidden = true;
    win.style.left = Math.min(win.offsetLeft, Math.max(0,innerWidth-win.offsetWidth))+'px';
    win.style.top = Math.min(win.offsetTop, Math.max(0,innerHeight-win.offsetHeight))+'px';
    mode.value = 'live';
    view.value = 'words';
    view.options[2].disabled = count() !== 32 || banks[0].start !== 0;
    cols.value = width() > 64 ? '1' : width() > 32 ? '2' : '4';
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
    const labels = {
      close: ['关闭','Close'], go: ['跳转','Go'], find: ['查找','Find'], edit: ['编辑','Edit'],
      fill: ['填充','Fill'], copy: ['复制','Copy'], import: ['导入','Import'], export: ['导出','Export'],
      undo: ['撤销','Undo'], redo: ['重做','Redo'], events: ['写入记录','Deposits'],
      apply: ['应用并重新综合','Apply & synthesize'], prev: ['上一页','Previous'], next: ['下一页','Next'],
    };
    for (const [id, [zh,en]] of Object.entries(labels)) {
      const b = button(id);
      b.title = tr(zh,en);
      if (!['close','undo','redo','prev','next'].includes(id)) b.textContent = b.title;
    }
    displayedLog = undefined;
    const layout = view.value, format = fileType.value;
    view.replaceChildren(new Option(tr('字地址','Word'),'words'), new Option(tr('字节地址','Byte'),'bytes'), new Option('RISC-V','abi'));
    view.value = layout || 'words';
    view.options[2].disabled = !banks.length || count() !== 32 || banks[0].start !== 0;
    fileType.replaceChildren(new Option(tr('文本','Text'),'text'), new Option('HEX','hex'), new Option('BIN TXT','binary'),
      new Option('CSV','csv'), new Option(tr('原始小端','Raw LE'),'le'), new Option(tr('原始大端','Raw BE'),'be'));
    fileType.value = format || 'text';
    fileType.title = tr('导入导出格式 · 文本使用当前进制','File format · text uses display radix');
    button('export').title = tr('导出选区，单选时导出全部','Export range or all if one selected');
    button('import').title = tr('从选区起点导入，未覆盖的字保持不变','Import from selection start, keep remaining words');
    const current = mode.value;
    mode.replaceChildren(new Option(tr('仿真值','Simulation'),'live'), new Option(tr('初始值','Initial'),'init'));
    mode.value = current || 'live';
    cols.title = tr('每行字数','Words per row');
    input('address').title = tr('字地址 · HEX','Word address · HEX');
    input('search').placeholder = tr('数值','Value');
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
  function render() {
    if (win.hidden) return;
    const [lo,hi] = range();
    const n = Number(cols.value);
    const changed = new Set(frame?.storageChanges);
    const reads = new Set<number>(), writes = new Set<number>();
    if (!init() && frame && frame.computed >= frame.cursor) for (const bank of banks) {
      for (const port of bank.ports) {
        const bit = (b: import('./protocol').Bit) => typeof b === 'number' ? frame!.values[b] : b;
        const addr = port.address.map(bit).reverse().join('');
        if (!port.enable.some(b => bit(b) === '1') || !/^[01]+$/.test(addr)) continue;
        (port.write ? writes : reads).add(parseInt(addr,2)-bank.start);
      }
    }
    const legend = win.querySelector<HTMLElement>('.mem-key')!;
    legend.hidden = init();
    legend.textContent = tr('蓝线 读地址 · 橙线 写使能地址 · 绿色 本步变化 · 黄色 手动写入 · 红色 X/Z',
      'Blue line: read · Orange line: write enabled · Green: changed · Gold: deposit · Red: X/Z');
    const time = frame ? actions.ns(frame.cursor) + ' ns' : '…';
    const caption = win.querySelector('strong')!;
    caption.title = caption.textContent = (banks.length > 1 ? tr('低 → 高  ','Low → high  ') : '') + banks.map(m => m.label).join(' → ') + ' · ' + count() + ' × ' + width() + ' b' + (init() ? '' : ' · ' + time);
    const head = win.querySelector('thead')!;
    head.replaceChildren();
    const row = head.insertRow();
    row.insertCell().textContent = view.selectedOptions[0].text + ' · HEX';
    for (let j = 0; j < n; j++) row.insertCell().textContent = '+' + (j*stride()).toString(16).toUpperCase();
    const body = win.querySelector('tbody')!;
    body.replaceChildren();
    const marked = new Set(state.events.filter(e => e.time === frame?.cursor && banks.some(m => m.id === e.id)).map(e => e.index));
    for (let i = page; i < Math.min(count(), page + pageSize()); i += n) {
      const line = body.insertRow();
      line.insertCell().textContent = address(i);
      for (let j = i; j < Math.min(i + n, count()); j++) {
        const cell = line.insertCell();
        cell.dataset.index = String(j);
        const value = read(j);
        cell.textContent = value ? formatValue(value, radix()) : '—';
        if (view.value === 'abi') cell.dataset.register = register(j);
        cell.classList.toggle('changed',!init() && banks.some(m => m.words[j]?.some(b => typeof b === 'number' && changed.has(b))));
        cell.classList.toggle('reading',reads.has(j));
        cell.classList.toggle('writing',writes.has(j));
        cell.title = address(j) + ' · ' + cell.textContent;
        cell.classList.toggle('picked', j >= lo && j <= hi);
        cell.classList.toggle('unknown', !!value?.some(b => b === 'x' || b === 'z'));
        cell.classList.toggle('modified', init() ? banks.some(m => draft(m)[j].join('') !== m.initial[j].join('')) : marked.has(j));
        cell.tabIndex = j === selected ? 0 : -1;
      }
    }
    const allowed = editable(selected);
    win.querySelector('.mem-info')!.textContent = (lo === hi ? address(lo) : address(lo) + ' – ' + address(hi)) +
      ' · ' + (allowed ? init() ? tr('暂存初值，应用后从零开始，清除写入记录','Draft · applying restarts and clears deposits') :
      tr('双击写入一次 · 拖动选择范围','Double-click to deposit · drag to select') :
      banks.some(m => m.rom) ? tr('ROM 只读，请切换到初始值','ROM · switch to Initial to edit') :
      tr('只读 · 无独立存储映射','Read-only · no independent storage'));
    for (const id of ['edit','import','fill']) button(id).disabled = !allowed || (!init() && !frame?.values.length);
    button('prev').disabled = !page;
    button('next').disabled = page + pageSize() >= count();
    button('undo').disabled = !undo.length;
    button('redo').disabled = !redo.length;
    button('apply').hidden = !init();
    button('apply').disabled = state.images === applied;
    button('events').textContent = tr('写入','Deposits') + ' (' + state.events.length + ')';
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
    cancel.textContent = tr('取消','Cancel');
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
  button('events').onclick = () => { log.hidden = !log.hidden; renderLog(); };
  button('close').onclick = () => { win.hidden = true; };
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
  mode.onchange = () => select(selected);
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
    grid.focus();
    if (e.detail === 2 && !e.shiftKey) edit();
  };
  grid.tabIndex = 0;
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
    if (e.target === button('close')) return;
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
