import type { Part } from './design';
import { isMemoryCell } from './native-memory';

export function symbolKind(part: Part) {
  if (part.signal) return part.type;
  if (part.child) return 'module';
  const name = part.type.toLowerCase().replace(/^\$_?|_$/g, '');
  if (/^(logic_|reduce_)?(and|or|xor|xnor|nand|nor|not|buf|andnot|ornot)$/.test(name)) return name.replace(/^(logic_|reduce_)/, '');
  if (/^(?:[pbn]?mux|bwmux|mux\d+)$/.test(name)) return 'mux';
  if (name === 'demux') return 'demux';
  if (isMemoryCell(part.type)) return 'memory';
  if (name === 'macc_v2') return 'macc';
  if (/^(fa|lcu|alu|macc|lut|sop|bweqx|barrier|future_ff|fsm)$/.test(name)) return name;
  if (/^(?:tri?buf|tbuf)$/.test(name)) return 'tribuf';
  if (/dff|latch|^sr(?:_|$)|^ff$/.test(name)) return 'register';
  return 'block';
}

export const gateKinds = new Set(['and', 'nand', 'or', 'nor', 'xor', 'xnor', 'not', 'buf', 'andnot', 'ornot']);
export const outputInvertedGates = new Set(['not', 'nand', 'nor', 'xnor']);
export const isSelector = (kind: string) => kind === 'mux' || kind === 'demux';

// Header glyphs live above the pin rows to keep port names and buses clear.
export const blockGlyphs: Record<string, string> = {
  fa: 'M2 8 H14 M8 2 V14',
  lcu: 'M1 13 H5 V9 H9 V5 H14 M11 2 L14 5 L11 8',
  alu: 'M1 2 L14 5 V11 L1 14 V10 L5 8 L1 6 Z',
  macc: 'M1 3 L7 9 M7 3 L1 9 M8 10 H16 M12 6 V14',
  lut: 'M2 2 H14 V14 H2 Z M2 6 H14 M2 10 H14 M8 2 V14',
  sop: 'M1 3 H5 L10 8 H15 M1 8 H10 M1 13 H5 L10 8',
  bweqx: 'M2 4 H14 M2 8 H14 M2 12 H14',
  barrier: 'M1 8 H15 M6 2 V14 M10 2 V14',
  future_ff: 'M1 8 H12 M7 3 L12 8 L7 13 M15 2 V14',
  fsm: 'M6 5 a3 3 0 1 1 -6 0 a3 3 0 1 1 6 0 M16 11 a3 3 0 1 1 -6 0 a3 3 0 1 1 6 0 M6 5 H13 V8 M10 11 H3 V8',
  memory: 'M1 3 H15 V13 H1 Z M1 8 H15 M6 3 V13 M10 3 V13',
};

export function symbolShape(kind: string, w: number, h: number) {
  const middle = h / 2;
  const left = 10;
  const top = 4;
  const bottom = h - 4;
  const inverted = outputInvertedGates.has(kind);
  const tip = w - (kind === 'demux' ? 9 : 8);
  let body: string | undefined;
  // For simple shapes we can also emit the same outline directly in
  // diagram coordinates, avoiding a transform per cell in the overview.
  let placedBody: ((x: number, y: number, scaleX: number) => string) | undefined;
  let extra: string | undefined;
  let inputAt = (_y: number) => left;
  let roofAt = (_x: number) => 0;
  if (['and', 'nand', 'andnot'].includes(kind)) {
    const shoulder = w * 0.46;
    placedBody = (x, y, sx) => {
      const a = x + left * sx, b = x + shoulder * sx, c = x + tip * sx;
      return `M ${a} ${y + top} H ${b} Q ${c} ${y + top}, ${c} ${y + middle} Q ${c} ${y + bottom}, ${b} ${y + bottom} H ${a} Z`;
    };
    body = placedBody(0, 0, 1);
  } else if (['or', 'nor', 'xor', 'xnor', 'ornot'].includes(kind)) {
    const bend = 17;
    body = `M ${left} ${top} Q ${w * .65} ${top}, ${tip} ${middle} Q ${w * .65} ${bottom}, ${left} ${bottom} Q ${left + bend} ${middle}, ${left} ${top} Z`;
    const xor = kind === 'xor' || kind === 'xnor';
    const outerX = xor ? 5 : left;
    if (xor) extra = `M ${outerX} ${top} Q ${outerX + bend} ${middle}, ${outerX} ${bottom}`;
    inputAt = y => {
      const t = (y - top) / (bottom - top);
      return outerX + 2 * bend * t * (1 - t);
    };
  } else if (['not', 'buf', 'tribuf'].includes(kind)) {
    body = `M ${left} ${top} L ${tip} ${middle} L ${left} ${bottom} Z`;
    roofAt = x => top + (middle - top) * (x - left) / (tip - left);
  } else if (isSelector(kind)) {
    const reversed = kind === 'demux';
    const start = reversed ? 8 : 9;
    const inputY = reversed ? 15 : 3;
    const outputY = reversed ? 3 : 15;
    placedBody = (x, y, sx) => {
      const a = x + start * sx, b = x + tip * sx;
      return `M ${a} ${y + inputY} L ${b} ${y + outputY} V ${y + h - outputY} L ${a} ${y + h - inputY} Z`;
    };
    body = placedBody(0, 0, 1);
    inputAt = () => start;
    roofAt = x => inputY + (outputY - inputY) * (x - start) / (tip - start);
  } else if (blockGlyphs[kind]) {
    inputAt = () => 8;
    const cut = kind === 'memory' ? 0 : 5;
    body = `M 8 ${cut} L ${8 + cut} 0 H ${tip - cut} L ${tip} ${cut} V ${h} H 8 Z`;
    extra = `M8 22 H${tip}`;
  } else if (['input', 'clock', 'output', 'inout'].includes(kind)) {
    const hasRight = kind !== 'output';
    const hasLeft = kind === 'output' || kind === 'inout';
    const start = hasLeft ? 12 : 2;
    const finish = hasRight ? w - 12 : w - 2;
    body = `M ${start} 3 H ${finish}${hasRight ? ` L ${w} ${middle} L ${finish} ${h - 3}` : ` V ${h - 3}`} H ${start}${hasLeft ? ` L 0 ${middle}` : ''} Z`;
    // Separate slices on a port can meet the sloping sides above or below its tip.
    inputAt = y => 12 * Math.abs(y - middle) / (middle - 3);
  } else {
    inputAt = () => 8;
  }
  return { body, placedBody, extra, inputAt, roofAt, tip, inverted };
}
