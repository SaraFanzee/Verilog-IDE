// Spatial index for the experimental overview. Indices are in paint order.
// A tile lists its wires (for picking and repaint), and each wire owns a
// compact slice of tile ids (for invalidation). No path strings cross Wasm.
use std::cell::RefCell;

const TILE: usize = 24;
const PAD: f64 = 5.0; // 4 px on either side of a hit path, plus edge coverage.

#[derive(Default)]
struct Index {
    columns: usize,
    bins: Vec<Vec<u32>>,
    offsets: Vec<usize>,
    tiles: Vec<u32>,
    pending: Vec<bool>,
    visible: Vec<u64>,
    result: Vec<u32>,
}

impl Index {
    fn build(
        &mut self,
        width: usize,
        height: usize,
        count: usize,
        boxes: &[f32],
        zoom: f64,
        left: f64,
        top: f64,
    ) {
        self.columns = width.div_ceil(TILE);
        let rows = height.div_ceil(TILE);
        self.bins.resize_with(rows * self.columns, Vec::new);
        for list in &mut self.bins {
            list.clear();
        }
        self.pending = vec![false; self.bins.len()];
        self.visible = vec![0; count.div_ceil(64)];
        self.tiles.clear();
        self.offsets.clear();
        let tile = |v: f64, limit: usize| ((v / TILE as f64) as usize).min(limit);
        let mut bounds = boxes.chunks_exact(5).peekable();
        for wire in 0..count as u32 {
            self.offsets.push(self.tiles.len());
            while bounds.peek().is_some_and(|b| b[0] as u32 == wire) {
                let b = bounds.next().unwrap();
                let x = |i: usize| left + zoom * b[i] as f64;
                let y = |i: usize| top + zoom * b[i] as f64;
                if x(3) + PAD < 0. || y(4) + PAD < 0. {
                    continue;
                }
                let x0 = tile(x(1) - PAD, self.columns);
                let y0 = tile(y(2) - PAD, rows);
                let x1 = (tile(x(3) + PAD, self.columns) + 1).min(self.columns);
                let y1 = (tile(y(4) + PAD, rows) + 1).min(rows);
                for row in y0..y1 {
                    for col in x0..x1 {
                        let id = row * self.columns + col;
                        let list = &mut self.bins[id];
                        if list.last() != Some(&wire) {
                            list.push(wire);
                            self.tiles.push(id as u32);
                        }
                    }
                }
            }
        }
        self.offsets.push(self.tiles.len());
        assert!(bounds.next().is_none());
    }

    // Output [rectangle count, x, y, w, h, ..., ordered wire ids ...].
    // Merge neighbouring dirty tiles in each row. Repaint *all* overlapping
    // wires so clearing a tile cannot erase unrelated or crossing signals.
    fn repaint(&mut self, changed: &[u32]) {
        for &id in changed {
            let i = id as usize;
            for &tile in &self.tiles[self.offsets[i]..self.offsets[i + 1]] {
                self.pending[tile as usize] = true;
            }
        }
        self.result.clear();
        self.result.push(0);
        self.visible.fill(0);
        for (row, flags) in self.pending.chunks_mut(self.columns).enumerate() {
            let mut col = 0;
            while col < flags.len() {
                if !flags[col] {
                    col += 1;
                    continue;
                }
                let begin = col;
                while col < flags.len() && flags[col] {
                    flags[col] = false;
                    for &wire in &self.bins[row * self.columns + col] {
                        self.visible[wire as usize / 64] |= 1u64 << (wire % 64);
                    }
                    col += 1;
                }
                self.result[0] += 1;
                self.result.extend([
                    (begin * TILE) as u32,
                    (row * TILE) as u32,
                    ((col - begin) * TILE) as u32,
                    TILE as u32,
                ]);
            }
        }
        for (block, &bits) in self.visible.iter().enumerate() {
            let mut word = bits;
            while word != 0 {
                self.result
                    .push((block * 64) as u32 + word.trailing_zeros());
                word &= word - 1;
            }
        }
    }

    fn pick(&mut self, x: usize, y: usize) {
        self.result.clear();
        if x / TILE < self.columns {
            if let Some(bin) = self.bins.get((y / TILE) * self.columns + x / TILE) {
                self.result.extend(bin.iter().rev());
            }
        }
    }
}

thread_local! {
    static INDEX: RefCell<Index> = RefCell::default();
    static BOXES: RefCell<Vec<f32>> = const { RefCell::new(Vec::new()) };
    static CHANGES: RefCell<Vec<u32>> = const { RefCell::new(Vec::new()) };
}

#[no_mangle]
pub fn boxes(words: usize) -> *mut f32 {
    BOXES.with_borrow_mut(|v| {
        v.resize(words, 0.);
        v.as_mut_ptr()
    })
}

#[no_mangle]
pub fn changes(count: usize) -> *mut u32 {
    CHANGES.with_borrow_mut(|v| {
        v.resize(count, 0);
        v.as_mut_ptr()
    })
}

#[no_mangle]
pub fn build(width: usize, height: usize, count: usize, zoom: f64, left: f64, top: f64) {
    INDEX.with_borrow_mut(|index| {
        BOXES.with_borrow(|v| index.build(width, height, count, v, zoom, left, top))
    });
}

#[no_mangle]
pub fn repaint(count: usize) -> usize {
    INDEX.with_borrow_mut(|index| {
        CHANGES.with_borrow(|v| index.repaint(&v[..count]));
        index.result.len()
    })
}

#[no_mangle]
pub fn pick(x: usize, y: usize) -> usize {
    INDEX.with_borrow_mut(|index| {
        index.pick(x, y);
        index.result.len()
    })
}

#[no_mangle]
pub fn result() -> *const u32 {
    INDEX.with_borrow(|index| index.result.as_ptr())
}

#[test]
fn crossing_and_repeated_bounds() {
    let mut index = Index::default();
    index.build(
        72,
        72,
        4,
        &[
            0., 0., 36., 72., 36., 0., 0., 36., 72., 36., 1., 36., 0., 36., 72., 2., 60., 60., 65.,
            65., 3., 34., 34., 38., 38.,
        ],
        1.,
        0.,
        0.,
    );
    index.repaint(&[0, 0]);
    assert_eq!(index.result, [1, 0, 24, 72, 24, 0, 1, 3]);
    index.pick(36, 36);
    assert_eq!(index.result, [3, 1, 0]);
    index.repaint(&[2]);
    assert_eq!(index.result, [1, 48, 48, 24, 24, 2]);
    index.repaint(&[]);
    assert_eq!(index.result, [0]);
}

#[test]
fn edges_offscreen_rebuild_and_bit_order() {
    let mut index = Index::default();
    index.build(
        48,
        48,
        130,
        &[
            0., -90., -90., -20., -20., 64., 22., 1., 23., 2., 129., 25., 10., 47., 10.,
        ],
        1.,
        0.,
        0.,
    );
    index.repaint(&[0]);
    assert_eq!(index.result, [0]);
    index.repaint(&[129, 64]);
    assert_eq!(index.result, [1, 0, 0, 48, 24, 64, 129]);
    index.pick(24, 2);
    assert_eq!(index.result, [129, 64]);
    index.build(51, 25, 1, &[0., -10., 1., 10., 4.], 2., 60., 0.);
    index.repaint(&[0]);
    assert_eq!(index.result, [1, 24, 0, 48, 24, 0]);
    index.pick(4, 1);
    assert!(index.result.is_empty());
}
