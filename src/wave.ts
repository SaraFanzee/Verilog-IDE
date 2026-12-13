import { t } from './i18n';
import { formatValue, logicState, radixShort } from './design';
import type { Radix, Signal, Vector } from './design';
import type { Frame } from './sim-worker';
import { defaultPalette, type Palette } from './schematic';

const axisHeight = 32;
const laneHeight = 38;
const mono = '11px Consolas, monospace';
interface WaveData {
  signals: Signal[];
  start: number;
  end: number;
  cursor: number;
  stepPs: number;
  frame?: Frame;
  palette: Palette;
  radixFor: (signal: Signal) => Radix;
}

// Distinguish scalar traces from buses while respecting user-defined logic colors.
function waveColor(bits: Vector, palette: Palette, bus = false) {
  const state = logicState(bits);
  if (state === 'x' || state === 'z' || palette[state] !== defaultPalette[state]) return palette[state];
  return bus ? '#81b2ed' : '#58d6b4';
}

function gridStep(span: number, width: number) {
  const approximate = Math.max(1, span / Math.max(1, width / (width < 265 ? 34 : 54)));
  const decade = 10 ** Math.floor(Math.log10(approximate));
  return ([1, 2, 5, 10].find(multiplier => multiplier * decade >= approximate) ?? 10) * decade;
}

export class Waveform {
  private data?: WaveData;
  private readonly spacer = document.createElement('div');
  private readonly list: HTMLElement;
  private readonly rows = new Map<string, { row: HTMLElement; value: HTMLElement; base: HTMLButtonElement; remove: HTMLButtonElement; signal: Signal }>();
  constructor(private canvas: HTMLCanvasElement, private host: HTMLElement, onClick: (time: number, signal?: Signal, alternate?: boolean) => void,
    onZoom: (scale: number, anchor?: number) => void, private onRadix: (signal: Signal, x: number, y: number) => void,
    private remove: (signal: Signal) => void) {
    this.list = host.querySelector<HTMLElement>('.watch-list')!;
    host.querySelector<HTMLElement>('.watch-heading')!.style.height = axisHeight + 'px';
    host.append(this.spacer);
    new ResizeObserver(() => this.paint()).observe(canvas);
    host.addEventListener('scroll', () => this.paint(), { passive: true });
    const click = (event: MouseEvent, alternate: boolean) => {
      if (!this.data) return;
      const { offsetX, offsetY } = event;
      const time = this.tick(offsetX);
      const signal = offsetY >= axisHeight ? this.signalAt(offsetY) : undefined;
      if (offsetY < axisHeight || signal) onClick(time, signal, alternate);
    };
    canvas.addEventListener('click', event => click(event, false));
    canvas.addEventListener('contextmenu', event => { event.preventDefault(); click(event, true); });
    canvas.addEventListener('wheel', event => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      onZoom(event.deltaY < 0 ? .67 : 1.5, this.tick(event.offsetX));
    }, { passive: false });
    canvas.addEventListener('mousemove', event => {
      if (!this.data) return;
      const time = this.tick(event.offsetX);
      const signal = event.offsetY >= axisHeight ? this.signalAt(event.offsetY) : undefined;
      const changes = signal && this.data.frame?.waves[signal.id];
      const value = changes?.findLast(change => change.time <= time)?.value;
      canvas.title = `${time * this.data.stepPs / 1000} ns${value && signal ? ' · ' + formatValue(value, this.data.radixFor(signal)) : ''}${signal?.editable && !signal.clock ? ' · ' + t('rightClickInput') : ''}`;
    });
  }

  private labelRow({ base, remove, signal }: { base: HTMLButtonElement; remove: HTMLButtonElement; signal: Signal }) {
    remove.title = t('removeSignal', { name: signal.name });
    remove.setAttribute('aria-label', remove.title);
    base.title = t('waveRadix', { name: signal.name });
    base.setAttribute('aria-label', base.title);
  }

  refreshLanguage() {
    this.canvas.title = '';
    for (const row of this.rows.values()) this.labelRow(row);
  }

  update(data: WaveData) {
    this.data = data;
    this.paint();
  }

  private tick(x: number) {
    const { start, end } = this.data!;
    const ratio = (x - 1) / Math.max(1, this.canvas.clientWidth - 2);
    return Math.max(start, Math.min(end, start + Math.floor(ratio * (end - start) + 1e-7)));
  }

  private signalAt(y: number) {
    return this.data?.signals[Math.floor((y - axisHeight + this.host.scrollTop) / laneHeight)];
  }

  private paintList(data: WaveData, height: number, scroll: number) {
    const visible = new Set<string>();
    const first = Math.floor(scroll / laneHeight);
    const stop = Math.min(data.signals.length, Math.ceil((scroll + height - axisHeight) / laneHeight));
    for (let i = first; i < stop; i++) {
      const signal = data.signals[i];
      visible.add(signal.id);
      let controls = this.rows.get(signal.id);
      if (controls && controls.signal !== signal) {
        controls.row.remove();
        controls = undefined;
      }
      if (!controls) {
        const row = document.createElement('div');
        row.className = 'watch-row';
        row.style.height = laneHeight + 'px';
        const remove = document.createElement('button');
        remove.className = 'watch-remove close-icon';
        const name = document.createElement('span');
        name.className = 'watch-name'; name.textContent = (signal.clock ? '◷ ' : '') + signal.name; name.title = signal.name;
        const value = document.createElement('span');
        value.className = 'watch-value';
        const base = document.createElement('button');
        base.className = 'radix-chip';
        remove.onclick = () => this.remove(signal);
        base.onclick = () => {
          const rect = base.getBoundingClientRect();
          this.onRadix(signal, rect.left, rect.bottom);
        };
        row.append(remove, name, value, base);
        this.list.append(row);
        controls = { row, value, base, remove, signal };
        this.labelRow(controls);
        this.rows.set(signal.id, controls);
      }
      const { row, value, base } = controls;
      row.style.top = (i * laneHeight - scroll) + 'px';
      const bits = signal.bits?.map(bit => typeof bit === 'number' ? data.frame?.values[bit] ?? 'x' : bit) ?? [];
      const radix = data.radixFor(signal);
      value.textContent = value.title = formatValue(bits, radix);
      value.style.color = waveColor(bits, data.palette);
      base.textContent = radixShort[radix];
    }
    for (const [id, controls] of this.rows) if (!visible.has(id)) {
      controls.row.remove(); this.rows.delete(id);
    }
  }

  private paint() {
    if (!this.data) return;
    const { start, end, signals, cursor, frame, palette, radixFor, stepPs } = this.data;
    const height = this.host.clientHeight;
    if (!height) return;
    this.spacer.style.height = Math.max(0, axisHeight + signals.length * laneHeight - height) + 'px';
    const width = this.canvas.clientWidth;
    if (width <= 2) return;
    const scroll = this.host.scrollTop;
    this.paintList(this.data, height, scroll);
    const device = window.devicePixelRatio;
    this.canvas.width = Math.round(width * device);
    this.canvas.height = Math.round(height * device);
    const ctx = this.canvas.getContext('2d')!;
    ctx.scale(device, device);
    const graphWidth = width - 2;
    const x = (time: number) => 1 + (time - start) * graphWidth / Math.max(1, end - start);
    const ns = (time: number) => time * stepPs / 1000 + ' ns';
    ctx.textBaseline = 'middle';
    const line = (x1: number, y1: number, x2: number, y2: number, color: string, weight = 1) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = weight;
      ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
    };

    // Reserve the cursor label first so that neither end of the timeline clips it.
    const inView = cursor >= start && cursor <= end;
    ctx.font = 'bold ' + mono;
    const label = ns(cursor);
    const badgeWidth = Math.max(60, Math.ceil(ctx.measureText(label).width) + 12);
    const badgeLeft = Math.max(0, Math.min(width - badgeWidth, x(cursor) - badgeWidth / 2));
    ctx.font = mono;
    const grid = gridStep(end - start, graphWidth);
    const minor = grid / 10;
    for (let index = Math.ceil(start / minor); index <= Math.floor(end / minor); index++) {
      if (index % 10 === 0) continue;
      const at = x(index * minor);
      const mid = index % 5 === 0;
      line(at, axisHeight - (mid ? 8 : 4), at, axisHeight, mid ? '#758397' : '#535f70');
      if (minor >= 1) line(at, axisHeight, at, height, mid ? '#222d3a' : '#1a2532');
    }
    let lastRight = 0;
    for (let time = Math.ceil(start / grid) * grid; time <= end; time += grid) {
      const at = x(time);
      line(at, 0, at, height, '#303b4b');
      const text = ns(time);
      const size = ctx.measureText(text).width;
      const left = Math.min(at + 3, width - size - 3);
      if (left < lastRight || (inView && left < badgeLeft + badgeWidth + 5 && left + size > badgeLeft - 5)) continue;
      ctx.fillStyle = '#a5b6cc';
      ctx.fillText(text, left, 14);
      lastRight = left + size + 8;
    }
    ctx.save();
    ctx.beginPath(); ctx.rect(0, axisHeight, width, height - axisHeight); ctx.clip();
    signals.forEach((signal, index) => {
      const y = axisHeight + index * laneHeight - scroll;
      if (y + laneHeight <= axisHeight || y >= height) return;
      const mid = y + laneHeight / 2;
      line(0, y + laneHeight - .5, width, y + laneHeight - .5, '#263141');
      const changes = frame?.waves[signal.id] ?? [];
      const radix = radixFor(signal);
      let previousY: number | undefined;
      changes.forEach((change, i) => {
        const left = x(Math.max(start, change.time));
        const right = x(Math.min(end, changes[i + 1]?.time ?? frame?.computed ?? -1));
        if (right < left) return;
        const color = waveColor(change.value, palette, signal.width > 1);
        if (signal.width === 1) {
          const bit = change.value[0];
          const level = mid + (bit === '1' ? -9 : bit === '0' ? 9 : 0);
          if (previousY !== undefined) line(left, previousY, left, level, color, 1.8);
          if (bit === 'x' || bit === 'z') ctx.setLineDash(bit === 'z' ? [4, 3] : [2, 2]);
          line(left, level, right, level, color, 1.8);
          ctx.setLineDash([]);
          previousY = level;
        } else {
          this.drawBus(ctx, left, right, mid, color, change.value, radix);
        }
      });
    });
    if (!signals.length) {
      ctx.fillStyle = '#a5b6cc';
      ctx.fillText(t('addWatches'), 16, axisHeight + 20);
    }
    ctx.restore();
    line(0, axisHeight - .5, width, axisHeight - .5, '#324054');
    if (inView) {
      line(x(cursor), 24, x(cursor), height, '#fac46b', 1.5);
      ctx.beginPath();
      ctx.roundRect(badgeLeft, 4, badgeWidth, 21, 4);
      ctx.fillStyle = '#fac46b';
      ctx.fill();
      ctx.fillStyle = '#151b24';
      ctx.font = 'bold ' + mono;
      ctx.textAlign = 'center';
      ctx.fillText(label, badgeLeft + badgeWidth / 2, 15);
    }
  }

  private drawBus(ctx: CanvasRenderingContext2D, left: number, right: number, mid: number, color: string, value: Vector, radix: Radix) {
    const inset = Math.min(4, (right - left) / 2);
    ctx.beginPath();
    ctx.moveTo(left, mid);
    ctx.lineTo(left + inset, mid - 10); ctx.lineTo(right - inset, mid - 10);
    ctx.lineTo(right, mid); ctx.lineTo(right - inset, mid + 10);
    ctx.lineTo(left + inset, mid + 10); ctx.closePath();
    ctx.fillStyle = color + '26';
    ctx.fill();
    ctx.lineWidth = 1.1;
    ctx.strokeStyle = color;
    ctx.stroke();
    if (right - left < 14) return;
    const text = formatValue(value, radix);
    const width = ctx.measureText(text).width;
    if (width < right - left - 7) {
      ctx.fillStyle = '#c6ddfa';
      ctx.fillText(text, (left + right - width) / 2, mid);
    }
  }
}
