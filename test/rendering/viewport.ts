import assert from 'node:assert/strict';
import { bounds, intersects, viewport } from '../../src/schematic-viewport';

export function viewportCoverage() {
  const diagram = { width: 8000, height: 6000 };
  const size = { width: 1200, height: 720 };
  const margin = 181;
  const offset = { x: -700, y: -900 };
  assert.deepEqual(bounds([{ x: 10, y: 2 }, { x: 21, y: 2 }], 8, { x: 20, y: 16 }, { x: 188, y: 16 }),
    { x: 2.5, y: 2, width: 21, height: 0 });
  const window = viewport(undefined, diagram, size, offset, 1, margin, true);
  assert(intersects(window, bounds([{ x: 0, y: 1000 }, { x: 5000, y: 1000 }])));
  assert(!intersects(window, bounds([{ x: 0, y: 0 }, { x: 200, y: 200 }])));
  assert(intersects(window, { x: window.x - 3, y: window.y, width: 3, height: 4 }));
  assert.equal(viewport(window, diagram, size, { x: -790, y: -910 }, 1, margin, true), window);
  assert.notEqual(viewport(window, diagram, size, offset, 1, margin, false), window);
  assert.notEqual(viewport(window, diagram, size, offset, 4, margin, true), window);

  let previous = window;
  for (const scale of [.05, .5, 1, 8, 48, 1, .05]) for (let i = -3; i <= 103; i++) {
    const shift = { x: size.width / 2 - scale * diagram.width * i / 100,
      y: size.height / 2 - scale * diagram.height * (100 - i) / 100 };
    previous = viewport(previous, diagram, size, shift, scale, margin, scale < 1.2);
    for (const x of [-margin, size.width / 2, size.width + margin])
      for (const y of [-margin, size.height / 2, size.height + margin]) {
        const point = { x: (x - shift.x) / scale, y: (y - shift.y) / scale, width: 0, height: 0 };
        if (intersects(point, { x: 0, y: 0, ...diagram })) assert(intersects(previous, point));
      }
  }
}
