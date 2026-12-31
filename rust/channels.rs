use super::Reader;
use std::cmp::Reverse;
use std::collections::BinaryHeap;

#[derive(Default)]
struct Part {
    w: i32,
    h: i32,
    x: i32,
    y: i32,
    row: usize,
    col: usize,
    kind: i32,
    neighbours: Vec<(usize, f64)>,
    left: Vec<(i32, usize)>,
    right: Vec<(i32, usize)>,
}

struct End {
    part: usize,
    x: i32,
    y: i32,
    side: usize,
    exit: Option<i32>,
}

#[derive(Default, Clone, Copy)]
struct Span {
    lo: i32,
    hi: i32,
    lane: i32,
}

struct Trunk {
    gap: usize,
    ends: Vec<usize>,
    span: usize,
}
#[derive(Default)]
struct Plan {
    row: usize,
    bridge: Option<usize>,
    trunks: Vec<Trunk>,
}

// Release lanes in order of right endpoint, always taking the lowest
// available number. Shared endpoints still conflict. Sort ties stably.
fn lanes(ids: &mut [usize], spans: &mut [Span]) -> i32 {
    ids.sort_by_key(|&i| (spans[i].lo, Reverse(spans[i].hi)));
    let mut free = BinaryHeap::new();
    let mut busy = BinaryHeap::new();
    let mut count = 0;
    for &id in ids.iter() {
        let span = &mut spans[id];
        while let Some(&Reverse((hi, lane))) = busy.peek() {
            if hi >= span.lo {
                break;
            }
            busy.pop();
            free.push(Reverse(lane));
        }
        span.lane = free.pop().map(|Reverse(i)| i).unwrap_or_else(|| {
            count += 1;
            count - 1
        });
        busy.push(Reverse((span.hi, span.lane)));
    }
    count
}

fn order(parts: &mut [Part], nets: &[Vec<End>], mut columns: Vec<Vec<usize>>) -> Vec<Vec<usize>> {
    if columns
        .iter()
        .all(|col| col.len() <= 1 || parts[col[0]].kind != 0)
    {
        return columns;
    }
    let mut rows = vec![0.; parts.len()];
    let mut score = rows.clone();
    let update = |col: &[usize], rows: &mut [f64]| {
        for (r, &p) in col.iter().enumerate() {
            rows[p] = r as f64 - (col.len() - 1) as f64 / 2.;
        }
    };
    for col in &columns {
        update(col, &mut rows)
    }
    let cost = |rows: &[f64]| -> f64 {
        nets.iter()
            .filter(|g| g.len() > 1)
            .map(|g| {
                let mut lo = rows[g[0].part];
                let mut hi = lo;
                for e in g {
                    lo = lo.min(rows[e.part]);
                    hi = hi.max(rows[e.part]);
                }
                hi - lo
            })
            .sum()
    };
    let mut best = columns.clone();
    let mut least = cost(&rows);
    for pass in 0..6 {
        let n = columns.len();
        for i in 0..n {
            let col = &mut columns[if pass % 2 == 0 { i } else { n - 1 - i }];
            if col.len() < 2 || parts[col[0]].kind != 0 {
                continue;
            }
            for &p in col.iter() {
                let (mut sum, mut total) = (rows[p] * 0.4, 0.4);
                for &(other, w) in &parts[p].neighbours {
                    sum += rows[other] * w;
                    total += w;
                }
                score[p] = sum / total;
            }
            col.sort_by(|&a, &b| score[a].partial_cmp(&score[b]).unwrap());
            update(col, &mut rows);
        }
        let length = cost(&rows);
        if length < least {
            least = length;
            best.clone_from(&columns);
        }
    }
    best
}

pub(super) fn route(input: &mut Reader, out: &mut Vec<i32>, place: bool) {
    let mut parts = input.list(|r| Part {
        w: r.int(),
        h: r.int(),
        kind: r.int(),
        ..Part::default()
    });
    let columns = input.list(|r| r.list(|r| r.index()));
    let mut incoming = if place {
        vec![vec![]; parts.len()]
    } else {
        vec![]
    };
    let nets = input.list(|r| {
        let source = r.index();
        let group = r.list(|r| End {
            part: r.index(),
            x: r.int(),
            y: r.int(),
            side: r.index(),
            exit: None,
        });
        if group.len() > 1 {
            let w = 1. / ((group.len() - 1) as f64).sqrt();
            for e in &group {
                if source != e.part {
                    if place {
                        incoming[e.part].push((source, (1024. * w).ceil() as i64));
                    }
                    parts[source].neighbours.push((e.part, w));
                    parts[e.part].neighbours.push((source, w));
                }
            }
        }
        group
    });
    let columns = if place {
        super::placement::columns(&parts.iter().map(|p| p.kind).collect::<Vec<_>>(), &incoming)
    } else {
        columns
    };
    drop(incoming);
    let columns = order(&mut parts, &nets, columns);
    let rows = columns.iter().map(Vec::len).max().unwrap_or(0);
    for (c, col) in columns.iter().enumerate() {
        for (r, &i) in col.iter().enumerate() {
            parts[i].col = c;
            parts[i].row = r + (rows - col.len()) / 2;
        }
    }
    let mut nets = nets;
    let mut exits = vec![[Vec::new(), Vec::new()]; rows];
    for (net, g) in nets.iter().enumerate() {
        if g.len() < 2 {
            continue;
        }
        for (idx, e) in g.iter().enumerate() {
            let p = &mut parts[e.part];
            match e.side {
                0 => p.right.push((e.y, net)),
                2 => p.left.push((e.y, net)),
                side => exits[p.row][side / 2].push((net, idx)),
            }
        }
    }
    // Reserve facing stubs in each row, preferring straight two-pin wires.
    let mut heights = vec![0; rows];
    let mut prev: Vec<Option<usize>> = vec![None; rows];
    for (c, col) in columns.iter().enumerate() {
        for &i in col {
            let p = &parts[i];
            let row = p.row;
            let mut shift = 0;
            if let Some(other) = prev[row].map(|id| &parts[id]).filter(|o| o.col + 1 == c) {
                let lookup = |y| {
                    other
                        .right
                        .iter()
                        .rev()
                        .find(|&&(v, _)| v + other.y == y)
                        .map(|&(_, n)| n)
                };
                let conflicts = |s| {
                    p.left
                        .iter()
                        .any(|&(y, n)| lookup(y + s).is_some_and(|m| m != n || nets[n].len() != 2))
                };
                let aligned = |s| {
                    p.left
                        .iter()
                        .filter(|&&(y, n)| lookup(y + s) == Some(n))
                        .count()
                };
                while conflicts(shift) {
                    shift += 1;
                }
                for s in shift + 1..=shift + 2 {
                    if !conflicts(s) && aligned(s) > aligned(shift) {
                        shift = s;
                    }
                }
            }
            heights[row] = heights[row].max(shift + p.h);
            parts[i].y = shift;
            prev[row] = Some(i);
        }
    }

    let mut spans = Vec::new();
    let mut bridges = vec![Vec::new(); rows];
    let mut channels = vec![Vec::new(); columns.len() + 1];
    let mut plans = Vec::with_capacity(nets.len());
    for group in &nets {
        let mut plan = Plan::default();
        if group.len() > 1 {
            let gap = |i: usize| parts[group[i].part].col + usize::from(group[i].side != 2);
            let mut ids: Vec<_> = (0..group.len()).collect();
            ids.sort_by_key(|&i| gap(i));
            for ends in ids.chunk_by(|&a, &b| gap(a) == gap(b)) {
                let g = gap(ends[0]);
                channels[g].push(spans.len());
                plan.trunks.push(Trunk {
                    gap: g,
                    ends: ends.to_vec(),
                    span: spans.len(),
                });
                spans.push(Span::default());
            }
            if plan.trunks.len() > 1 {
                let mid = ids.len() / 2;
                let median = *ids
                    .select_nth_unstable_by_key(mid, |&i| parts[group[i].part].row)
                    .1;
                plan.row = parts[group[median].part].row;
                plan.bridge = Some(spans.len());
                bridges[plan.row].push(spans.len());
                spans.push(Span {
                    lo: plan.trunks[0].gap as i32,
                    hi: plan.trunks.last().unwrap().gap as i32,
                    lane: 0,
                });
            }
        }
        plans.push(plan);
    }
    let mut height = 4;
    let mut gutter = vec![0; rows];
    // Top/bottom stubs turn only into the gap to their right. Distinct
    // columns have disjoint x ranges and can occupy the same gutter track.
    let mut used = vec![0; columns.len()];
    let mut assign_exits = |exits: &[(usize, usize)], base: i32| {
        let mut depth = 0;
        for &(g, e) in exits {
            let end = &mut nets[g][e];
            let c = if place { parts[end.part].col } else { 0 };
            used[c] = used[c].max(base) + 1;
            end.exit = Some(used[c] - 1);
            depth = depth.max(used[c] - base);
        }
        depth
    };
    for r in 0..rows {
        // Direction ids are east, south, west, north.
        height += assign_exits(&exits[r][1], height);
        let h = heights[r];
        heights[r] = height;
        height += h + 2;
        height += assign_exits(&exits[r][0], height);
        gutter[r] = height;
        height += lanes(&mut bridges[r], &mut spans) + 3;
    }
    for p in &mut parts {
        p.y += heights[p.row];
    }
    for (plan, group) in plans.iter().zip(&nets) {
        let bridge = plan.bridge.map(|b| gutter[plan.row] + spans[b].lane);
        for trunk in &plan.trunks {
            let span = &mut spans[trunk.span];
            span.lo = bridge.unwrap_or(i32::MAX);
            span.hi = bridge.unwrap_or(i32::MIN);
            for &idx in &trunk.ends {
                let e = &group[idx];
                let y = e.exit.unwrap_or(parts[e.part].y + e.y);
                span.lo = span.lo.min(y);
                span.hi = span.hi.max(y);
            }
        }
    }
    let mut width = 4;
    let mut gaps = Vec::new();
    for (g, channel) in channels.iter_mut().enumerate() {
        gaps.push(width);
        width += lanes(channel, &mut spans) + 2;
        if let Some(col) = columns.get(g) {
            let mut w = 0;
            for &i in col {
                parts[i].x = width;
                w = w.max(parts[i].w);
            }
            width += w + 2;
        }
    }

    out.extend([width + 4, height + 4]);
    for p in &parts {
        out.extend([p.x, p.y]);
    }
    let mut joints = Vec::new();
    for (plan, group) in plans.iter().zip(&nets) {
        let offset = out.len();
        out.push(0);
        let x_at = |t: &Trunk| gaps[t.gap] + spans[t.span].lane;
        let bridge = plan.bridge.map(|b| gutter[plan.row] + spans[b].lane);
        if let Some(y) = bridge {
            out.extend([
                x_at(&plan.trunks[0]),
                y,
                x_at(plan.trunks.last().unwrap()),
                y,
            ]);
        }
        for (i, t) in plan.trunks.iter().enumerate() {
            let x = x_at(t);
            let Span { lo, hi, .. } = spans[t.span];
            if lo < hi {
                out.extend([x, lo, x, hi]);
            }
            if let Some(y) = bridge {
                if (i > 0 && i + 1 < plan.trunks.len()) || (lo < y && y < hi) {
                    joints.extend([x, y]);
                }
            }
            for &idx in &t.ends {
                let e = &group[idx];
                let px = parts[e.part].x + e.x;
                let py = parts[e.part].y + e.y;
                let y = e.exit.unwrap_or(py);
                if y != py {
                    out.extend([px, y.min(py), px, y.max(py)]);
                }
                out.extend([x.min(px), y, x.max(px), y]);
                if lo < y && y < hi {
                    joints.extend([x, y]);
                }
            }
        }
        out[offset] = ((out.len() - offset - 1) / 4) as i32;
        out.push((joints.len() / 2) as i32);
        out.append(&mut joints);
    }
}
