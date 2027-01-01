// Experimental software rasterizer for orthogonal, single-bit overview lines.
// The renderer uploads geometry once. Colors are little-endian RGB words.
// Each command is [wire, x0, y0, x1, y1]; a negative wire encodes a dot as
// -1 - wire. Coordinates are unscaled schematic units, including pin artwork.
use std::cell::RefCell;

#[derive(Default)]
struct Scene {
    commands: Vec<f64>,
    colors: Vec<u32>,
    pixels: Vec<u32>,
    spans: Vec<u32>,
}

thread_local! {
    static SCENE: RefCell<Scene> = RefCell::default();
}

#[no_mangle]
pub fn reserve(words: usize, wires: usize) -> *mut f64 {
    SCENE.with_borrow_mut(|s| {
        s.commands.resize(words, 0.0);
        s.colors.resize(wires, 0);
        s.commands.as_mut_ptr()
    })
}

#[no_mangle]
pub fn colors() -> *mut u32 {
    SCENE.with_borrow_mut(|s| s.colors.as_mut_ptr())
}

struct Surface<F> {
    width: usize,
    height: usize,
    emit: F,
}

// Source-over with straight alpha, ready for Canvas ImageData.
fn blend(pixel: &mut u32, rgb: u32, a: u32) {
    let b = ((*pixel >> 24) * (255 - a) + 127) / 255;
    let old = *pixel & 0xffffff;
    let color = if b == 0 || old == rgb {
        rgb
    } else {
        let mix = |shift: u32| {
            let top = (rgb >> shift) & 255;
            let bottom = (old >> shift) & 255;
            (top * a + bottom * b + (a + b) / 2) / (a + b)
        };
        mix(0) | (mix(8) << 8) | (mix(16) << 16)
    };
    *pixel = color | ((a + b) << 24);
}

impl<F: FnMut(usize, u32, u32)> Surface<F> {
    fn sample(&mut self, x: usize, y: usize, wire: u32, coverage: f64) {
        let alpha = (coverage * 255.0 + 0.5) as u32;
        if alpha != 0 {
            (self.emit)(y * self.width + x, wire, alpha);
        }
    }

    fn rect(&mut self, l: f64, t: f64, r: f64, b: f64, wire: u32) {
        for y in t as usize..(b.ceil() as usize).min(self.height) {
            let dy = b.min(y as f64 + 1.0) - t.max(y as f64);
            for x in l as usize..(r.ceil() as usize).min(self.width) {
                let dx = r.min(x as f64 + 1.0) - l.max(x as f64);
                self.sample(x, y, wire, 0.62 * dx * dy);
            }
        }
    }

    // Overview radius is under half a pixel. Integrate the circular cap
    // over each covered pixel instead of rounding the center to a pixel.
    fn dot(&mut self, cx: f64, cy: f64, r: f64, wire: u32) {
        for y in (cy - r) as usize..((cy + r).ceil() as usize).min(self.height) {
            let start = (cy - r).max(y as f64);
            let step = ((cy + r).min(y as f64 + 1.0) - start) / 8.0;
            for x in (cx - r) as usize..((cx + r).ceil() as usize).min(self.width) {
                let mut area = 0.0;
                for i in 0..8 {
                    let dy = start + (i as f64 + 0.5) * step - cy;
                    let dx = (r * r - dy * dy).sqrt();
                    area +=
                        ((cx + dx).min(x as f64 + 1.0) - (cx - dx).max(x as f64)).max(0.0) * step;
                }
                self.sample(x, y, wire, area);
            }
        }
    }
}

fn rasterize(
    commands: &[f64],
    width: usize,
    height: usize,
    zoom: f64,
    left: f64,
    top: f64,
    emit: impl FnMut(usize, u32, u32),
) {
    let mut image = Surface {
        width,
        height,
        emit,
    };
    let half = 0.135; // 0.27 CSS pixels throughout the compact range.
    for cmd in commands.chunks_exact(5) {
        let x = left + cmd[1] * zoom;
        let y = top + cmd[2] * zoom;
        if cmd[0] < 0.0 {
            image.dot(x, y, 2.9 * zoom, (-1.0 - cmd[0]) as u32);
        } else {
            let wire = cmd[0] as u32;
            if cmd[1] == cmd[3] {
                let end = top + cmd[4] * zoom;
                image.rect(x - half, y.min(end), x + half, y.max(end), wire);
            } else {
                assert_eq!(cmd[2], cmd[4]);
                let end = left + cmd[3] * zoom;
                image.rect(x.min(end), y - half, x.max(end), y + half, wire);
            }
        }
    }
}

#[no_mangle]
pub fn draw(width: usize, height: usize, zoom: f64, left: f64, top: f64) -> *const u32 {
    SCENE.with_borrow_mut(|s| {
        s.pixels.resize(width * height, 0);
        s.pixels.fill(0);
        rasterize(
            &s.commands,
            width,
            height,
            zoom,
            left,
            top,
            |i, wire, alpha| blend(&mut s.pixels[i], s.colors[wire as usize], alpha),
        );
        s.pixels.as_ptr()
    })
}

// One sparse row per pixel, in the same paint order as draw(). Store
// absolute word offsets followed by [alpha:8 | wire:24] entries. Two
// passes avoid per-pixel allocations and preserve repeated crossings.
#[no_mangle]
pub fn coverage(width: usize, height: usize, zoom: f64, left: f64, top: f64) -> usize {
    SCENE.with_borrow_mut(|s| {
        let n = width * height;
        assert!(s.colors.len() <= 1 << 24);
        let table = &mut s.spans;
        table.resize(n + 1, 0);
        table.fill(0);
        rasterize(&s.commands, width, height, zoom, left, top, |i, _, _| {
            table[i] += 1
        });
        let mut cursor = n as u32 + 1;
        for count in table.iter_mut() {
            let start = cursor;
            cursor = cursor.checked_add(*count).expect("coverage too large");
            *count = start;
        }
        table.resize(cursor as usize, 0);
        rasterize(
            &s.commands,
            width,
            height,
            zoom,
            left,
            top,
            |i, wire, alpha| {
                let slot = table[i] as usize;
                table[slot] = (alpha << 24) | wire;
                table[i] += 1;
            },
        );
        table.copy_within(0..n, 1);
        table[0] = n as u32 + 1;
        table.len()
    })
}

#[no_mangle]
pub fn spans() -> *const u32 {
    SCENE.with_borrow(|s| s.spans.as_ptr())
}

#[test]
fn clipped_strokes_and_mixed_colors() {
    let mut pixels = [0; 9];
    let mut image = Surface {
        width: 3,
        height: 3,
        emit: |i, rgb, alpha| blend(&mut pixels[i], rgb, alpha),
    };
    image.rect(-10.0, 1.0, 20.0, 2.0, 0xff);
    image.rect(1.0, 0.0, 2.0, 3.0, 0xff0000);
    image.dot(0.0, 0.0, 0.4, 0x00ff00);
    assert_eq!(pixels[8], 0);
    assert_eq!(pixels[0] & 0xffffff, 0x00ff00);
    assert_eq!(pixels[3], 0x9e0000ff);
    assert_eq!(pixels[7], 0x9eff0000);
    assert_eq!(pixels[4] >> 24, 218);
    assert_eq!(pixels[4] & 255, 70);
}

#[test]
fn reverse_segments_dot_and_repaint() {
    reserve(15, 2);
    SCENE.with_borrow_mut(|s| {
        s.commands.copy_from_slice(&[
            0., 50., 15., -10., 15., // right to left
            1., 15., 50., 15., -10., // bottom to top
            -2., 25., 25., 0., 0., // junction on wire 1
        ]);
        s.colors.copy_from_slice(&[0x112233, 0x445566]);
    });
    draw(3, 3, 0.1, 0.0, 0.0);
    SCENE.with_borrow_mut(|s| {
        assert_eq!(s.pixels[0], 0);
        assert_eq!(s.pixels[3] & 0xffffff, 0x112233);
        assert_eq!(s.pixels[7] & 0xffffff, 0x445566);
        assert_eq!(s.pixels[8] & 0xffffff, 0x445566);
        s.colors[0] = 0x778899;
    });
    draw(3, 3, 0.1, 0.0, -1.0);
    SCENE.with_borrow(|s| {
        assert_eq!(s.pixels[0] & 0xffffff, 0x778899);
        assert_eq!(s.pixels[3], 0);
        assert_eq!(s.pixels[8], 0);
    });
    reserve(0, 0);
    draw(1, 1, 0.1, 0.0, 0.0);
    SCENE.with_borrow(|s| assert_eq!(s.pixels, [0]));
}

#[test]
fn coverage_preserves_order_and_recolors_without_rebuilding() {
    reserve(20, 2);
    SCENE.with_borrow_mut(|s| {
        s.commands.copy_from_slice(&[
            0., -5., 13., 24., 13., 1., 12., 0., 12., 40., 0., 0., 13., 30., 13., -2., 12., 14.,
            0., 0.,
        ]);
    });
    for left in [0., 1., -100.] {
        let len = coverage(4, 4, 0.1, left, 0.);
        for color in [0x112233, 0xff00ff] {
            SCENE.with_borrow_mut(|s| s.colors.copy_from_slice(&[color, 0x456789]));
            draw(4, 4, 0.1, left, 0.);
            SCENE.with_borrow(|s| {
                assert_eq!(s.spans[0], 17);
                assert_eq!(s.spans[16] as usize, len);
                if left == 0. {
                    let ids: Vec<_> = s.spans[s.spans[5] as usize..s.spans[6] as usize]
                        .iter()
                        .map(|v| v & 0xffffff)
                        .collect();
                    assert_eq!(ids, [0, 1, 0, 1]);
                }
                for i in 0..16 {
                    let mut pixel = 0;
                    for &v in &s.spans[s.spans[i] as usize..s.spans[i + 1] as usize] {
                        blend(&mut pixel, s.colors[(v & 0xffffff) as usize], v >> 24);
                    }
                    assert_eq!(pixel, s.pixels[i]);
                }
            });
        }
    }
}
