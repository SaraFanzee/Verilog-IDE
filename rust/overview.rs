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
    hairlines: bool,
    bounds: Vec<[u32; 4]>,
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

// Stage 12 uses the top bit of the wire field for filled junctions.
// Strokes store a filter weight, dots store alpha directly.
const DOT: u32 = 1 << 23;
// Canvas hairline alpha for the overview style: floor(255 * 0.27 * 0.62).
const INK: u32 = 42;

#[no_mangle]
pub fn enable_hairlines() {
    SCENE.with_borrow_mut(|s| s.hairlines = true);
}

#[no_mangle]
pub fn bounds() -> *const [u32; 4] {
    SCENE.with_borrow(|s| s.bounds.as_ptr())
}

// Canvas scales premultiplied ink by the antialiasing weight, then
// composites in byte precision. Keep the reference premultiplied too.
fn paint(pixel: &mut u32, rgb: u32, dot: bool, weight: u32) {
    let (ink, scale) = if dot {
        (weight, 256)
    } else {
        (INK, weight + 1)
    };
    let alpha = ink * scale >> 8;
    let mut result = (alpha + ((*pixel >> 24) * (256 - alpha) >> 8)) << 24;
    for shift in [0, 8, 16] {
        let color = (rgb >> shift) & 255;
        let src = ((color * ink + 127) / 255) * scale >> 8;
        let dst = (*pixel >> shift) & 255;
        result |= (src + (dst * (256 - alpha) >> 8)) << shift;
    }
    *pixel = result;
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

    // Split an orthogonal hairline between the two nearest pixel centers.
    // Quantize to 1/64 px, then attenuate the ends by their covered length.
    fn hairline(&mut self, vertical: bool, across: f64, start: f64, end: f64, wire: u32) {
        let snap = |v: f64| (v * 64.).trunc() / 64.;
        let center = snap(across) - 0.5;
        let base = center.floor();
        let fraction = ((center - base) * 256.) as u32;
        let lo = snap(start.min(end));
        let hi = snap(start.max(end));
        let (length, breadth) = if vertical {
            (self.height, self.width)
        } else {
            (self.width, self.height)
        };
        for (row, scale) in [(base, 256 - fraction), (base + 1., (fraction + 1).min(256))] {
            if row < 0. || row >= breadth as f64 || scale * INK < 256 {
                continue;
            }
            for i in lo as usize..(hi.ceil() as usize).min(length) {
                let extent = hi.min(i as f64 + 1.) - lo.max(i as f64);
                let weight = (extent * scale as f64) as u32;
                if weight * INK < 256 {
                    continue;
                }
                let pos = if vertical {
                    i * self.width + row as usize
                } else {
                    row as usize * self.width + i
                };
                (self.emit)(pos, wire, weight - 1);
            }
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
    hairlines: bool,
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
            let wire = (-1.0 - cmd[0]) as u32;
            image.dot(x, y, 2.9 * zoom, if hairlines { wire | DOT } else { wire });
        } else if hairlines {
            let vertical = cmd[1] == cmd[3];
            let wire = cmd[0] as u32;
            if vertical {
                image.hairline(true, x, y, top + cmd[4] * zoom, wire);
            } else {
                assert_eq!(cmd[2], cmd[4]);
                image.hairline(false, y, x, left + cmd[3] * zoom, wire);
            }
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
            s.hairlines,
            width,
            height,
            zoom,
            left,
            top,
            |i, wire, alpha| {
                if s.hairlines {
                    paint(
                        &mut s.pixels[i],
                        s.colors[(wire & !DOT) as usize],
                        wire & DOT != 0,
                        alpha,
                    );
                } else {
                    blend(&mut s.pixels[i], s.colors[wire as usize], alpha);
                }
            },
        );
        s.pixels.as_ptr()
    })
}

// One sparse row per pixel, in the same paint order as draw(). Store
// absolute word offsets followed by [alpha:8 | wire:24] entries or
// [weight:8 | dot:1 | wire:23] in filtered mode. Two passes avoid
// per-pixel allocations and preserve repeated crossings.
#[no_mangle]
pub fn coverage(width: usize, height: usize, zoom: f64, left: f64, top: f64) -> usize {
    SCENE.with_borrow_mut(|s| {
        let n = width * height;
        assert!(s.colors.len() <= 1 << 24);
        if s.hairlines {
            assert!(s.colors.len() <= DOT as usize);
            s.bounds.resize(s.colors.len(), [0; 4]);
            s.bounds.fill([width as u32, height as u32, 0, 0]);
        }
        let table = &mut s.spans;
        table.resize(n + 1, 0);
        table.fill(0);
        rasterize(
            &s.commands,
            s.hairlines,
            width,
            height,
            zoom,
            left,
            top,
            |i, _, _| table[i] += 1,
        );
        let mut cursor = n as u32 + 1;
        for count in table.iter_mut() {
            let start = cursor;
            cursor = cursor.checked_add(*count).expect("coverage too large");
            *count = start;
        }
        table.resize(cursor as usize, 0);
        rasterize(
            &s.commands,
            s.hairlines,
            width,
            height,
            zoom,
            left,
            top,
            |i, wire, alpha| {
                // Bounds come from actual nonzero samples, including dots.
                // A partial redraw must also repaint all crossing wires here.
                if s.hairlines {
                    let b = &mut s.bounds[(wire & !DOT) as usize];
                    let (x, y) = ((i % width) as u32, (i / width) as u32);
                    b[0] = b[0].min(x);
                    b[1] = b[1].min(y);
                    b[2] = b[2].max(x + 1);
                    b[3] = b[3].max(y + 1);
                }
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

#[test]
fn hairlines_match_canvas_samples() {
    // Electron 42, Canvas2D, 0.27 px, globalAlpha 0.62, #5ae9bd.
    // Readback values are premultiplied RGBA bytes, not shader output.
    let mut pixels = [0; 12 * 6];
    let mut image = Surface {
        width: 12,
        height: 6,
        emit: |i: usize, _, weight| paint(&mut pixels[i], 0xbde95a, false, weight),
    };
    image.hairline(false, 2.5, 8.25, 1.75, 0);
    assert_eq!(pixels[24], 0);
    assert_eq!(pixels[25] >> 24, 10);
    assert_eq!(pixels[26].to_le_bytes(), [15, 38, 31, 42]);
    assert_eq!(pixels[32] >> 24, 10);
    assert_eq!(pixels[33], 0);

    let mut image = Surface {
        width: 12,
        height: 6,
        emit: |i: usize, _, weight| paint(&mut pixels[i], 0xbde95a, false, weight),
    };
    for _ in 0..5 {
        image.hairline(true, 10., -1., 7., 0);
    }
    assert_eq!(pixels[9].to_le_bytes(), [28, 79, 61, 88]);
    assert_eq!(pixels[10], pixels[9]);
    assert_eq!(pixels[5 * 12 + 9], pixels[9]);
    assert_eq!(pixels[11], 0);
}

#[test]
fn dirty_bounds_include_crossings_dots_and_reset_on_resize() {
    reserve(20, 3);
    enable_hairlines();
    SCENE.with_borrow_mut(|s| {
        s.commands.copy_from_slice(&[
            0., -20., 20., 40., 20., // clipped horizontal, y=2
            1., 25., 40., 25., 0., // reversed vertical at x=2.5
            -1., 55., 45., 0., 0., // isolated junction, extends wire 0 bounds
            2., 0., 70., 40., 70., // outside the viewport
        ]);
        s.colors.copy_from_slice(&[0xbde95a, 0xa48b63, 0xffffff]);
    });
    coverage(6, 5, 0.1, 0., 0.);
    draw(6, 5, 0.1, 0., 0.);
    SCENE.with_borrow(|s| {
        assert_eq!(s.bounds, [[0, 1, 6, 5], [2, 0, 3, 4], [6, 5, 0, 0]]);
        assert_ne!(s.pixels[29], 0);
        for i in 0..30 {
            let mut pixel = 0;
            for &v in &s.spans[s.spans[i] as usize..s.spans[i + 1] as usize] {
                let id = (v & (DOT - 1)) as usize;
                let [l, t, r, b] = s.bounds[id];
                assert!((l..r).contains(&(i as u32 % 6)) && (t..b).contains(&(i as u32 / 6)));
                paint(&mut pixel, s.colors[id], v & DOT != 0, v >> 24);
            }
            assert_eq!(pixel, s.pixels[i]);
        }
    });
    coverage(3, 2, 0.1, -50., 0.);
    SCENE.with_borrow(|s| assert_eq!(s.bounds, [[3, 2, 0, 0]; 3]));
    SCENE.with_borrow_mut(|s| *s = Scene::default());
}
