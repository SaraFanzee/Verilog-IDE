// One deterministic shortcut / junction / compaction pass. Branch ids
// retain the order produced by routePaths, including equal-cost ties.
use super::Reader;
use std::collections::{BTreeMap, HashMap};
type P = [i32; 2];
type Path = Vec<P>;

fn distance(a: P, b: P) -> i32 {
    (a[0] - b[0]).abs() + (a[1] - b[1]).abs()
}
fn length(path: &[P]) -> i32 {
    path.windows(2).map(|p| distance(p[0], p[1])).sum()
}
fn aligned(a: P, b: P) -> bool {
    a[0] == b[0] || a[1] == b[1]
}

#[derive(Clone, Copy)]
struct Rect {
    lo: P,
    hi: P,
}
impl Rect {
    fn new(a: P, b: P) -> Self {
        Self {
            lo: [a[0].min(b[0]), a[1].min(b[1])],
            hi: [a[0].max(b[0]), a[1].max(b[1])],
        }
    }
    fn overlap(self, b: Self) -> Option<Self> {
        let lo = [self.lo[0].max(b.lo[0]), self.lo[1].max(b.lo[1])];
        let hi = [self.hi[0].min(b.hi[0]), self.hi[1].min(b.hi[1])];
        (lo[0] <= hi[0] && lo[1] <= hi[1]).then_some(Self { lo, hi })
    }
    fn tiles(self) -> impl Iterator<Item = P> {
        (self.lo[1] >> 5..=self.hi[1] >> 5)
            .flat_map(move |y| (self.lo[0] >> 5..=self.hi[0] >> 5).map(move |x| [x, y]))
    }
}

#[derive(Default)]
struct Obstacles {
    tiles: HashMap<P, Vec<usize>>,
    spans: Vec<Option<Rect>>,
    parts: usize,
}
impl Obstacles {
    fn add(&mut self, r: Rect) -> usize {
        let id = self.spans.len();
        for tile in r.tiles() {
            self.tiles.entry(tile).or_default().push(id);
        }
        self.spans.push(Some(r));
        id
    }
    fn insert(&mut self, path: &[P]) -> Vec<usize> {
        path.windows(2)
            .map(|w| self.add(Rect::new(w[0], w[1])))
            .collect()
    }
    fn hide(&mut self, ids: &[usize]) {
        for &i in ids {
            self.spans[i] = None;
        }
    }
    fn restore(&mut self, ids: &[usize], path: &[P]) {
        for (&i, w) in ids.iter().zip(path.windows(2)) {
            self.spans[i] = Some(Rect::new(w[0], w[1]));
        }
    }
    fn clear(&self, a: P, b: P, from: P, to: P) -> bool {
        let span = Rect::new(a, b);
        for tile in span.tiles() {
            let Some(ids) = self.tiles.get(&tile) else {
                continue;
            };
            for &id in ids {
                let Some(r) = self.spans[id] else { continue };
                let Some(hit) = span.overlap(r) else { continue };
                let p = hit.lo;
                if p != hit.hi {
                    return false;
                }
                let corner = id < self.parts || p == r.lo || p == r.hi;
                if (p == from || p == to) && corner {
                    continue;
                }
                if corner || p == a || p == b {
                    return false;
                }
            }
        }
        true
    }
}

fn shortcuts(path: &[P], doglegs: bool) -> Vec<Path> {
    let a = path[0];
    let b = *path.last().unwrap();
    let mut options = if aligned(a, b) {
        vec![vec![a, b]]
    } else {
        vec![vec![a, [a[0], b[1]], b], vec![a, [b[0], a[1]], b]]
    };
    if doglegs && path.len() > 3 {
        for d in 0..2 {
            if a[1 - d] == b[1 - d] {
                continue;
            }
            let mut tracks = vec![a[d], b[d]];
            for pos in path.iter().map(|p| p[d]).chain([
                (a[d] + b[d] + 1) >> 1,
                a[d] - 1,
                a[d] + 1,
                b[d] - 1,
                b[d] + 1,
            ]) {
                if tracks.contains(&pos) {
                    continue;
                }
                tracks.push(pos);
                let (mut u, mut v) = (a, b);
                u[d] = pos;
                v[d] = pos;
                options.push(vec![a, u, v, b]);
            }
        }
    }
    options
}

struct Branch {
    path: Path,
    ids: Vec<usize>,
}
impl Branch {
    fn simplify(&mut self, index: &mut Obstacles) -> bool {
        let mut changed = false;
        let mut first = 0;
        while first + 2 < self.path.len() {
            let mut last = self.path.len() - 1;
            if first > 0 {
                last = last.min(first + 6);
            }
            while last >= first + 2 {
                let old = &self.path[first..=last];
                let a = old[0];
                let b = self.path[last];
                if old.len() == 3 && !aligned(a, b) {
                    break;
                }
                let len = length(old);
                let min = distance(a, b);
                index.hide(&self.ids[first..last]);
                let mut best = None;
                let mut cost = i32::MAX;
                for path in shortcuts(old, old.len() > 4 || len > min) {
                    let n = length(&path);
                    if n > len || n >= cost || (n == len && path.len() >= old.len()) {
                        continue;
                    }
                    if path.windows(2).all(|p| index.clear(p[0], p[1], a, b)) {
                        cost = n;
                        best = Some(path);
                        if n == min {
                            break;
                        }
                    }
                }
                if let Some(path) = best {
                    self.ids.splice(first..last, index.insert(&path));
                    self.path.splice(first..=last, path);
                    changed = true;
                    break;
                }
                index.restore(&self.ids[first..last], old);
                last = (last - 1).min(first + 6);
            }
            first += 1;
        }
        changed
    }
}

fn merge(path: &[P]) -> Path {
    let mut result = vec![path[0]];
    for w in path.windows(3) {
        if !aligned(w[0], w[2]) || distance(w[0], w[2]) != length(w) {
            result.push(w[1]);
        }
    }
    result.push(*path.last().unwrap());
    result
}

fn choices(path: &[P], next: P, index: &Obstacles) -> Vec<Path> {
    let cut = 3.min(path.len() - 1);
    if next == path[cut] {
        return vec![];
    }
    let mut guide = path[..=cut].to_vec();
    guide[0] = next;
    let mut options = Vec::new();
    if next == path[1] {
        options.push(guide[1..].to_vec());
    } else if aligned(next, path[1]) {
        options.push(guide.clone());
    }
    options.extend(shortcuts(&guide, true));
    let mut result = Vec::new();
    let end = *path.last().unwrap();
    'candidate: for mut prefix in options {
        prefix.extend_from_slice(&path[cut + 1..]);
        let points = merge(&prefix);
        if result.contains(&points) {
            continue;
        }
        for (i, w) in points.windows(2).enumerate() {
            if w[0] == w[1] || !index.clear(w[0], w[1], end, end) {
                continue 'candidate;
            }
            let r = Rect::new(w[0], w[1]);
            for (j, prev) in points[..=i].windows(2).enumerate() {
                if let Some(hit) = r.overlap(Rect::new(prev[0], prev[1])) {
                    if j + 1 != i || hit.lo != w[0] || hit.hi != w[0] {
                        continue 'candidate;
                    }
                }
            }
        }
        result.push(points);
    }
    result.sort_by_key(|p| (p.len(), length(p)));
    result
}

struct Best {
    cost: (usize, i32),
    point: P,
    paths: Vec<Path>,
}
// Only three- and four-way junctions enter this search.
fn select<'a>(
    options: &'a [Vec<Path>],
    next: P,
    chosen: &mut Vec<&'a Path>,
    cost: (usize, i32),
    best: &mut Best,
) {
    if cost >= best.cost {
        return;
    }
    if chosen.len() == options.len() {
        best.cost = cost;
        best.point = next;
        best.paths = chosen.iter().map(|&p| p.clone()).collect();
        return;
    }
    'path: for path in &options[chosen.len()] {
        for pair in path.windows(2) {
            let r = Rect::new(pair[0], pair[1]);
            for other in chosen.iter().flat_map(|p| p.windows(2)) {
                if let Some(hit) = r.overlap(Rect::new(other[0], other[1])) {
                    if hit.lo != next || hit.hi != next {
                        continue 'path;
                    }
                }
            }
        }
        chosen.push(path);
        select(
            options,
            next,
            chosen,
            (cost.0 + path.len() - 2, cost.1 + length(path)),
            best,
        );
        chosen.pop();
    }
}

fn relocate(joint: P, ids: &[usize], branches: &mut [Branch], index: &mut Obstacles) -> P {
    if !(3..=4).contains(&ids.len()) || ids.iter().all(|&i| branches[i].path.len() == 2) {
        return joint;
    }
    let spokes: Vec<_> = ids
        .iter()
        .map(|&i| {
            let mut p = branches[i].path.clone();
            if p[0] != joint {
                p.reverse()
            }
            p
        })
        .collect();
    let mut candidates = Vec::new();
    for p in &spokes {
        let d = usize::from(p[1][0] == joint[0]);
        for q in spokes.iter().flat_map(|s| s.iter().skip(1).take(3)) {
            let delta = q[d] - joint[d];
            let len = p[1][d] - joint[d];
            if delta.signum() != len.signum()
                || delta.abs() > len.abs()
                || (delta == len && p.len() == 2)
            {
                continue;
            }
            let mut next = joint;
            next[d] = q[d];
            if !candidates.contains(&next) {
                candidates.push(next);
            }
        }
    }
    if candidates.is_empty() {
        return joint;
    }
    for &i in ids {
        index.hide(&branches[i].ids);
    }
    let mut best = Best {
        point: joint,
        paths: vec![],
        cost: (
            spokes.iter().map(|p| p.len() - 2).sum(),
            spokes.iter().map(|p| length(p)).sum(),
        ),
    };
    for next in candidates {
        let mut options = Vec::new();
        for path in &spokes {
            let list = choices(path, next, index);
            if list.is_empty() {
                break;
            }
            options.push(list);
        }
        if options.len() == ids.len() {
            select(&options, next, &mut vec![], (0, 0), &mut best);
        }
    }
    if best.paths.is_empty() {
        for &i in ids {
            index.restore(&branches[i].ids, &branches[i].path);
        }
    } else {
        for (&i, mut path) in ids.iter().zip(best.paths) {
            if branches[i].path[0] != joint {
                path.reverse();
            }
            branches[i] = Branch {
                ids: index.insert(&path),
                path,
            };
        }
    }
    best.point
}

fn compact(d: usize, boxes: &[Rect], branches: &[Branch]) -> (i32, BTreeMap<i32, i32>) {
    let mut tracks = BTreeMap::new();
    for b in boxes {
        *tracks.entry(b.lo[d]).or_insert(0) += 1;
        *tracks.entry(b.hi[d]).or_insert(0) -= 1;
    }
    let mut positions: BTreeMap<_, _> = tracks.keys().map(|&x| (x, 0)).collect();
    for p in branches.iter().flat_map(|b| &b.path) {
        positions.insert(p[d], 0);
    }
    let mut prev = positions.keys().next().copied().unwrap_or(0);
    let (mut occupied, mut at) = (0, 4);
    for (&pos, value) in &mut positions {
        let gap = pos - prev;
        let limit = if tracks.contains_key(&prev) && tracks.contains_key(&pos) {
            4
        } else {
            2
        };
        at += if occupied > 0 { gap } else { gap.min(limit) };
        *value = at;
        occupied += tracks.get(&pos).copied().unwrap_or(0);
        prev = pos;
    }
    (at + 4, positions)
}

pub(super) fn round(input: &mut Reader, out: &mut Vec<i32>) {
    let mut index = Obstacles::default();
    let boxes = input.list(|r| {
        let lo = [r.int(), r.int()];
        let b = Rect {
            lo,
            hi: [lo[0] + r.int(), lo[1] + r.int()],
        };
        index.add(b);
        b
    });
    index.parts = boxes.len();
    let mut branches = Vec::new();
    let mut nets = input.list(|r| {
        let start = branches.len();
        for _ in 0..r.index() {
            let path = r.list(|r| [r.int(), r.int()]);
            branches.push(Branch {
                ids: index.insert(&path),
                path,
            });
        }
        (start..branches.len(), r.list(|r| [r.int(), r.int()]))
    });
    let mut order: Vec<_> = (0..branches.len()).collect();
    order.sort_by_key(|&i| std::cmp::Reverse(branches[i].path.len()));
    let mut changed = false;
    for id in order {
        changed |= branches[id].simplify(&mut index);
    }
    for (range, joints) in &mut nets {
        if joints.is_empty() {
            continue;
        }
        let mut incident = HashMap::new();
        for i in range.clone() {
            let p = &branches[i].path;
            for &end in [&p[0], p.last().unwrap()] {
                incident.entry(end).or_insert_with(Vec::new).push(i);
            }
        }
        for p in joints {
            if let Some(ids) = incident.get(p) {
                let next = relocate(*p, ids, &mut branches, &mut index);
                changed |= next != *p;
                *p = next;
            }
        }
    }
    let (width, x) = compact(0, &boxes, &branches);
    let (height, y) = compact(1, &boxes, &branches);
    let map = |p: P| [x[&p[0]], y[&p[1]]];
    changed |= x.iter().chain(&y).any(|(a, b)| a != b);
    out.extend([width, height, changed as i32]);
    if !changed {
        return;
    }
    for b in boxes {
        out.extend(map(b.lo));
    }
    for (range, joints) in nets {
        let offset = out.len();
        out.push(0);
        for i in range {
            for w in branches[i].path.windows(2) {
                let (a, b) = (map(w[0]), map(w[1]));
                out.extend(a.min(b));
                out.extend(a.max(b));
            }
        }
        out[offset] = ((out.len() - offset - 1) / 4) as i32;
        out.push(joints.len() as i32);
        for p in joints {
            out.extend(map(p));
        }
    }
}
