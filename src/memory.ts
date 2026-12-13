import type { Logic, Part, Vector } from './design';
import type { Bit, Cell, Module, Netlist } from './protocol';

export interface Memory {
  id: string;
  label: string;
  module: string;
  name: string;
  width: number;
  start: number;
  rom: boolean;
  initial: Vector[];
  words: (Bit[] | undefined)[];
  writable: boolean[];
}
export interface Deposit { id: string; index: number; time: number; value: Vector }
export interface Image { module: string; name: string; start: number; words: Vector[] }

const integer = (bits: Bit[]) => parseInt([...bits].reverse().join(''), 2);
const priority = (c: Cell) => parseInt(c.parameters.PRIORITY ?? '0', 2);
export function memoriesOf(mod: Module, module: string, path: string[], lookup: (name: string) => Bit[] | undefined) {
  const result: Memory[] = [];
  for (const [name, spec] of Object.entries(mod.memories ?? {})) {
    if (spec.hide_name || name.startsWith('$')) continue;
    const { width, size, start_offset: start } = spec;
    const ports = Object.values(mod.cells).filter(c => c.parameters.MEMID === '\\' + name);
    const rom = !ports.some(c => c.type.startsWith('$memwr'));
    const initial = Array.from({ length: size }, () => Array<Logic>(width).fill('x'));
    for (const c of ports.filter(c => c.type.startsWith('$meminit')).sort((a,b) => priority(a) - priority(b))) {
      const { ADDR, DATA, EN } = c.connections;
      const first = integer(ADDR) - start;
      for (let i = 0; i < DATA.length; i++) {
        const word = initial[first + Math.floor(i / width)];
        const bit = DATA[i];
        if (word && (!EN || EN[i % width] === '1')) word[i % width] = typeof bit === 'number' ? 'x' : bit;
      }
    }
    const words = initial.map((_, i) => lookup(name + '[' + (start + i) + ']'));
    result.push({ id: JSON.stringify([...path, name]), label: [...path.slice(1), name].join('.'),
      module, name, width, start, rom, initial, words, writable: [] });
  }
  return result;
}

// Only complete, unshared, clocked Q vectors may be deposited. A pending
// event belongs to a whole cell, so never cancel it for a partial vector.
export function checkStorage(memories: Memory[], cells: Part[], blocked: number[]) {
  const owners = new Map<number, Bit[]>();
  const used = new Set<number>();
  const unsafe = new Set(blocked);
  for (const cell of cells) for (const pin of cell.pins) if (pin.direction !== 'input') {
    const safe = pin.name === 'Q' && /^\$(?:s?dff(?:e|ce)?|_DFFE?_[PN]+_)$/.test(cell.type);
    for (const bit of pin.bits) if (typeof bit === 'number') {
      if (!safe || owners.has(bit)) unsafe.add(bit);
      else owners.set(bit, pin.bits);
    }
  }
  for (const m of memories) for (const word of m.words) for (const bit of word ?? []) {
    if (typeof bit !== 'number') continue;
    if (used.has(bit)) unsafe.add(bit);
    used.add(bit);
  }
  for (const m of memories) m.writable = m.words.map(word => {
    if (m.rom || word?.length !== m.width) return false;
    const bits = new Set(word);
    return word.every(b => typeof b === 'number' && !unsafe.has(b) && owners.get(b)?.every(q => bits.has(q)));
  });
}

// Rebuild from the pre-map design so even constant-folded ROM bits can change.
export function applyImages(netlist: Netlist, images: Image[]) {
  for (const { module, name, start, words } of images) {
    const mod = netlist.modules[module];
    const spec = mod?.memories?.[name];
    if (!spec || spec.start_offset !== start || spec.size !== words.length ||
        words.some(w => w.length !== spec.width || w.some(b => !['0','1','x','z'].includes(b)))) throw Error('Invalid memory image: ' + name);
    const MEMID = '\\' + name;
    for (const [id, cell] of Object.entries(mod.cells)) {
      if (cell.parameters.MEMID === MEMID && cell.type.startsWith('$meminit')) delete mod.cells[id];
    }
    const binary = (n: number) => (n >>> 0).toString(2).padStart(32, '0');
    let key = '$ide_init';
    while (mod.cells[key]) key += '_';
    mod.cells[key] = {
      type: '$meminit_v2', parameters: { MEMID, ABITS: binary(32), WIDTH: binary(spec.width), WORDS: binary(words.length), PRIORITY: binary(0) },
      port_directions: { ADDR: 'input', EN: 'input', DATA: 'input' },
      connections: { ADDR: [...binary(start)].reverse() as Logic[], DATA: words.flat(), EN: Array(spec.width).fill('1') },
    };
  }
}
