import type { LayoutRequest } from '../../src/layout-worker';
import type { RoutedEndpoint, Terminal } from '../../src/routing';

// Generate the worker input directly so synthesis, font metrics and DOM work
// cannot change the graph between backends. Size counts logic, excluding I/O.
export function circuit(shape: string, size: number): LayoutRequest {
  const data: LayoutRequest = { boxes: [], kinds: [], nodes: [], edges: [], groups: [], labelLengths: [] };
  const { boxes, kinds, nodes, edges, groups, labelLengths } = data;
  function part(kind: string) {
    const id = boxes.length;
    const width = kind === 'mux' ? 10 : 8, height = 8;
    boxes.push({ x: 0, y: 0, width, height });
    kinds.push(kind);
    nodes.push({ id: 'n' + id, width, height, layoutOptions: { 'elk.portConstraints': 'FIXED_POS' }, ports: [] });
    return id;
  }
  function pin(id: number, side: Terminal['side'], x: number, y: number) {
    const ports = nodes[id].ports!;
    const name = 'n' + id + 'p' + ports.length;
    const compass = { left: 'WEST', right: 'EAST', top: 'NORTH', bottom: 'SOUTH' };
    ports.push({ id: name, x, y, width: 0, height: 0, layoutOptions: { 'elk.port.side': compass[side] } });
    const end: RoutedEndpoint = { part: id, direction: side === 'right' ? 'output' : 'input',
      at: { side, point: { x, y } } };
    return { name, end };
  }
  function drive(id: number, label = 0) {
    const source = pin(id, 'right', boxes[id].width, 4);
    const group = [source.end];
    groups.push(group);
    labelLengths.push(label);
    return (target: number, y: number) => {
      const sink = y === 0 ? pin(target, 'top', 5, 0) : pin(target, 'left', 0, y);
      group.push(sink.end);
      edges.push({ id: 'e' + edges.length, sources: [source.name], targets: [sink.name] });
    };
  }

  const clock = drive(part('clock'), 6);
  function register() {
    const id = part('dff');
    clock(id, 6);
    return id;
  }
  if (shape === 'chain') {
    const first = register();
    let out = drive(first);
    for (let i = 1; i < size; i++) {
      const next = register();
      out(next, 2);
      out = drive(next);
    }
    out(first, 2);
    out(part('output'), 4);
  } else if (shape === 'bank') {
    // N/2 registers with shared data and clock, a binary read mux tree
    // with one select net per level, and one registered output.
    const input = drive(part('input'), 8);
    let level = Array.from({ length: size / 2 }, () => {
      const id = register();
      input(id, 2);
      return id;
    });
    while (level.length > 1) {
      const select = drive(part('input'), 7);
      const next: number[] = [];
      for (let i = 0; i < level.length; i += 2) {
        if (i + 1 === level.length) { next.push(level[i]); break; }
        const mux = part('mux');
        drive(level[i])(mux, 2);
        drive(level[i + 1])(mux, 6);
        select(mux, 0);
        next.push(mux);
      }
      level = next;
    }
    const last = register();
    drive(level[0])(last, 2);
    drive(last)(part('output'), 4);
  } else throw new Error('Unknown circuit ' + shape);
  return data;
}

// Force three neighboring pairs around a tall obstacle. No placement or
// shortcut pass is involved in this isolated grid-search measurement.
export function detour(): LayoutRequest {
  const boxes = [{ x: 77, y: 5, width: 6, height: 100 }];
  const groups = [55, 54, 56].map(y => {
    const part = boxes.length;
    boxes.push({ x: 1, y, width: 4, height: 1 }, { x: 155, y, width: 4, height: 1 });
    return [
      { part, at: { side: 'right' as const, point: { x: 4, y: 0 } } },
      { part: part + 1, at: { side: 'left' as const, point: { x: 0, y: 0 } } },
    ];
  });
  return { boxes, groups, nodes: [], edges: [], labelLengths: [], kinds: [] };
}
