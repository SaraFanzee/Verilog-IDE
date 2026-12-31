// One bit per potentially active tick. Only the scheduler uses this index.
// The event maps retain payloads and ordering. Bits behind the cursor can
// stay set until a rewind, when the index is rebuilt from the restored maps.
export class Activity {
  private readonly words: Uint32Array;

  constructor(readonly end: number) {
    // The UI permits 100,000 steps. Avoid allocating by an unbounded time
    // horizon for callers outside the UI, which can still step normally.
    this.words = new Uint32Array(end >= 0 && end <= 100_000 ? Math.floor(end / 32) + 1 : 0);
  }

  add(time: number) {
    if (Number.isInteger(time) && time >= 0 && time <= this.end && this.words.length)
      this.words[time >>> 5] |= 1 << (time & 31);
  }

  next(start: number, limit: number) {
    if (!this.words.length || !Number.isInteger(start)) return start;
    let word = start >>> 5;
    let mask = this.words[word] & (-1 << (start & 31));
    const last = limit >>> 5;
    while (!mask && word < last) mask = this.words[++word];
    return mask ? word * 32 + 31 - Math.clz32(mask & -mask) : Infinity;
  }
}
