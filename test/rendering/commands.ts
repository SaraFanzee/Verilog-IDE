// The schematic emits space-separated absolute M/L paths. Count segments
// first so the writer can fill Wasm memory without a growing JS number[].
interface Geometry { d: string; dots: number[] }

export function commandWords(lines: readonly Geometry[]) {
  let count = 0;
  for (const { d, dots } of lines) {
    if (dots.length % 2) throw Error('Incomplete junction');
    count += dots.length / 2;
    for (let i = d.indexOf('L'); i >= 0; i = d.indexOf('L', i + 1)) count++;
  }
  return count * 5;
}

export function writeCommands(lines: readonly Geometry[], words: Float64Array) {
  let out = 0;
  for (let id = 0; id < lines.length; id++) {
    const { d, dots } = lines[id];
    let x = NaN, y = NaN;
    for (let pos = 0; pos < d.length;) {
      const op = d[pos];
      const begin = pos + 2;
      const split = d.indexOf(' ', begin);
      const next = d.indexOf(' ', split + 1);
      const end = next < 0 ? d.length : next;
      if (d[pos + 1] !== ' ' || split <= begin || end <= split + 1)
        throw Error('Incomplete wire command');
      const a = Number(d.slice(begin, split)), b = Number(d.slice(split + 1, end));
      if (!Number.isFinite(a) || !Number.isFinite(b)) throw Error('Invalid coordinate');
      if (op === 'L') {
        if (x !== a && y !== b) throw Error('Non-orthogonal wire');
        words[out++] = id;
        words[out++] = x;
        words[out++] = y;
        words[out++] = a;
        words[out++] = b;
      } else if (op !== 'M') throw Error('Unexpected wire command');
      x = a;
      y = b;
      pos = end + 1;
    }
    for (let j = 0; j < dots.length; j += 2) {
      words[out++] = -1 - id;
      words[out++] = dots[j];
      words[out++] = dots[j + 1];
      words[out++] = 0;
      words[out++] = 0;
    }
  }
  if (out !== words.length) throw Error('Incorrect command buffer size');
}
