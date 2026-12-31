import type { Box, Point } from './routing';

// The retained window and layout both use routing grid units. Include the
// zoom preview clip and some extra travel before the next viewport rebuild.
export interface Viewport extends Box { compact: boolean }
export function viewport(previous: Viewport | undefined, diagram: Pick<Box, 'width' | 'height'>, size: Pick<Box, 'width' | 'height'>,
  shift: Point, scale: number, margin: number, compact: boolean) {
  const left = (-shift.x - margin) / scale, top = (-shift.y - margin) / scale;
  const right = (size.width - shift.x + margin) / scale, bottom = (size.height - shift.y + margin) / scale;
  const width = right - left, height = bottom - top;
  // Release distant geometry after a large zoom, even if the old window
  // still covers the screen. At fit, keep the entire diagram while dragging.
  if (previous && previous.compact === compact &&
    previous.width <= 2.5 * width && previous.height <= 2.5 * height &&
    Math.max(left, 0) >= previous.x && Math.max(top, 0) >= previous.y &&
    Math.min(right, diagram.width) <= previous.x + previous.width &&
    Math.min(bottom, diagram.height) <= previous.y + previous.height) return previous;
  const pad = Math.max(96, margin) / scale;
  return { x: left - pad, y: top - pad, width: width + 2 * pad, height: height + 2 * pad, compact };
}

export function intersects(a: Box, b: Box) {
  return a.x <= b.x + b.width && a.y <= b.y + b.height && a.x + a.width >= b.x && a.y + a.height >= b.y;
}

export function bounds(points: Point[], grid = 1, from?: Point, to?: Point): Box {
  let x = Infinity, y = Infinity, right = -Infinity, bottom = -Infinity;
  for (const point of points) {
    x = Math.min(x, point.x); y = Math.min(y, point.y);
    right = Math.max(right, point.x); bottom = Math.max(bottom, point.y);
  }
  // Pin artwork extends beyond grid endpoints, especially at bus adapters.
  if (from) {
    x = Math.min(x, from.x / grid); y = Math.min(y, from.y / grid);
    right = Math.max(right, from.x / grid); bottom = Math.max(bottom, from.y / grid);
  }
  if (to) {
    x = Math.min(x, to.x / grid); y = Math.min(y, to.y / grid);
    right = Math.max(right, to.x / grid); bottom = Math.max(bottom, to.y / grid);
  }
  return { x, y, width: right - x, height: bottom - y };
}
