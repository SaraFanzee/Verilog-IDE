// Layer assignment on a flat netlist. All traversals use heap storage, even
// when an entire design forms a single feedback loop.

#[derive(Clone, Copy)]
struct Edge {
    from: usize,
    to: usize,
    weight: i64,
}

// Minimize total weighted edge length with a feasible tight spanning tree.
// The initial longest paths give one tight incoming edge per vertex. Removing
// a tree edge splits it into two components. The sum of node derivatives on
// the detached side gives the cost of translating that entire component.
fn simplex(rank: &mut [i32], edges: &[Edge], mut tree: Vec<usize>, root: usize) {
    let n = rank.len();
    let mut derivative = vec![0i64; n];
    for e in edges {
        derivative[e.from] -= e.weight;
        derivative[e.to] += e.weight;
    }
    let mut children = vec![vec![]; n];
    let mut start = vec![0; n];
    let mut count = vec![1; n];
    let mut order = Vec::with_capacity(n);
    let mut stack = vec![];
    let mut cut = derivative.clone();
    // Bound full graph scans for huge designs. Each pivot preserves
    // feasibility, so even an early stop gives a legal layering.
    let limit = (4_000_000 / edges.len().max(1)).clamp(4, 32);
    for _ in 0..limit {
        for list in &mut children {
            list.clear();
        }
        let parent = |v: usize, tree: &[usize]| {
            let e = edges[tree[v]];
            if e.to == v {
                e.from
            } else {
                e.to
            }
        };
        for v in 0..n {
            if v != root {
                children[parent(v, &tree)].push(v);
            }
        }
        stack.push(root);
        order.clear();
        while let Some(v) = stack.pop() {
            start[v] = order.len();
            order.push(v);
            stack.extend_from_slice(&children[v]);
        }
        debug_assert_eq!(order.len(), n);
        count.fill(1);
        cut.copy_from_slice(&derivative);
        let mut best = 0;
        let mut leaving = root;
        for &v in order.iter().rev() {
            if v == root {
                continue;
            }
            let p = parent(v, &tree);
            count[p] += count[v];
            cut[p] += cut[v];
            let slope = if edges[tree[v]].to == v {
                cut[v]
            } else {
                -cut[v]
            };
            if slope < best {
                best = slope;
                leaving = v;
            }
        }
        if leaving == root {
            break;
        }
        let down = edges[tree[leaving]].to == leaving;
        let range = start[leaving]..start[leaving] + count[leaving];
        let inside = |v: usize| range.contains(&start[v]);
        let Some((slack, enter)) = edges
            .iter()
            .enumerate()
            .filter(|(_, e)| inside(e.from) == down && inside(e.to) != down)
            .map(|(id, e)| (rank[e.to] - rank[e.from] - 1, id))
            .min()
        else {
            break;
        };
        if slack > 0 {
            for &v in &order[range] {
                rank[v] += if down { slack } else { -slack };
            }
        }
        // Re-root the detached subtree at the new tight edge.
        let mut v = if down {
            edges[enter].from
        } else {
            edges[enter].to
        };
        let mut incoming = enter;
        loop {
            let p = parent(v, &tree);
            std::mem::swap(&mut tree[v], &mut incoming);
            if v == leaving {
                break;
            }
            v = p;
        }
    }
}

// Kind 0 is logic, 1 is an input/clock/inout, 2 is an output. Collapse
// external columns to virtual source and sink vertices during ranking.
pub(crate) fn columns(kinds: &[i32], incoming: &[Vec<(usize, i64)>]) -> Vec<Vec<usize>> {
    let n = kinds.len();
    let root = n;
    let sink = n + 1;
    let mut seen = vec![0; n];
    let mut stack = Vec::new();
    let mut order = Vec::with_capacity(n);
    // Walk drivers from the outputs. Consumers with related fan-in stay
    // adjacent even if their cells were emitted in unrelated source order.
    for start in (0..n).filter(|&i| kinds[i] == 2).chain(0..n) {
        if seen[start] != 0 {
            continue;
        }
        stack.push((start, 0));
        seen[start] = 1;
        while let Some((v, index)) = stack.last_mut() {
            if let Some(&(p, _)) = incoming[*v].get(*index) {
                *index += 1;
                if seen[p] == 0 && kinds[p] == 0 {
                    seen[p] = 1;
                    stack.push((p, 0));
                }
            } else {
                order.push(*v);
                stack.pop();
            }
        }
    }
    drop(stack);
    let mut rank = vec![0; n + 2];
    let mut tree = vec![0; n + 2];
    let mut edges = Vec::new();
    let mut connect = |from: usize, to: usize, weight: i64| {
        if rank[to] < rank[from] + 1 {
            rank[to] = rank[from] + 1;
            tree[to] = edges.len();
        }
        edges.push(Edge { from, to, weight });
    };
    // External vertices are represented by the two virtual nodes. Give
    // their unused slots a zero-cost leaf so every tree index is valid.
    for &id in &order {
        connect(root, id, 0);
        if kinds[id] != 0 {
            continue;
        }
        for &(p, w) in &incoming[id] {
            if kinds[p] == 1 {
                connect(root, id, w);
            } else if kinds[p] == 0 && seen[p] == 2 {
                connect(p, id, w);
            }
            // A back edge still belongs to its net, but cannot constrain ranks.
        }
        seen[id] = 2;
    }
    connect(root, sink, 0);
    for i in 0..n {
        if kinds[i] == 0 {
            connect(i, sink, 0);
        }
        if kinds[i] == 2 {
            for &(p, w) in &incoming[i] {
                if kinds[p] == 0 {
                    connect(p, sink, w);
                }
            }
        }
    }
    simplex(&mut rank, &edges, tree, root);
    drop(edges);
    let mut layers = vec![vec![]; rank[sink] as usize + 1];
    for &i in &order {
        let level = match kinds[i] {
            1 => 0,
            2 => rank[sink],
            _ => rank[i],
        };
        layers[level as usize].push(i);
    }
    // Fold wide layers into power-of-two strips. Two-to-one fan-in
    // then puts related drivers on the same row of adjacent columns.
    let height = ((n as f64).sqrt() * 1.5).ceil().max(32.) as usize;
    if layers
        .iter()
        .all(|layer| layer.len() <= height || kinds[layer[0]] != 0)
    {
        return layers.into_iter().filter(|l| !l.is_empty()).collect();
    }
    let mut cols = vec![];
    let mut column = vec![0; n];
    for layer in layers.into_iter().filter(|l| !l.is_empty()) {
        let width = if kinds[layer[0]] == 0 {
            layer.len().div_ceil(height).next_power_of_two()
        } else {
            1
        };
        let first = cols.len();
        cols.resize_with(first + width, Vec::new);
        for (i, id) in layer.into_iter().enumerate() {
            let c = first + i % width;
            cols[c].push(id);
            column[id] = c;
        }
    }
    // Interleave folded layers. As soon as a column has all its
    // drivers, keep it close to them instead of crossing a whole wide rank.
    let mut pending = vec![0; cols.len()];
    let mut next = vec![vec![]; cols.len()];
    for i in 0..n {
        if kinds[i] != 0 {
            continue;
        }
        for &(p, _) in &incoming[i] {
            if kinds[p] == 0 && rank[p] < rank[i] {
                pending[column[i]] += 1;
                next[column[p]].push(column[i]);
            }
        }
    }
    let mut ready = std::collections::BinaryHeap::new();
    let mut result = Vec::new();
    for (i, col) in cols.iter().enumerate() {
        if pending[i] == 0 && kinds[col[0]] != 2 {
            let priority = if kinds[col[0]] == 1 { usize::MAX } else { i };
            ready.push((priority, i));
        }
    }
    while let Some((_, i)) = ready.pop() {
        result.push(std::mem::take(&mut cols[i]));
        for &j in &next[i] {
            pending[j] -= 1;
            if pending[j] == 0 {
                ready.push((j, j));
            }
        }
    }
    result.extend(cols.into_iter().filter(|c| !c.is_empty()));
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn simplex_moves_a_slack_branch_without_shortening_a_tight_chain() {
        // 0 -> 1 -> 2 -> 3 -> 4 and 0 -> 5 -> 4. The last edge is
        // expensive, so the second path should put 5 just before 4.
        let edges = [
            (0, 1, 1),
            (1, 2, 1),
            (2, 3, 1),
            (3, 4, 1),
            (0, 5, 1),
            (5, 4, 10),
        ]
        .map(|(from, to, weight)| Edge { from, to, weight });
        let mut rank = [0, 1, 2, 3, 4, 1];
        simplex(&mut rank, &edges, vec![0, 0, 1, 2, 3, 4], 0);
        assert_eq!(rank, [0, 1, 2, 3, 4, 3]);
    }

    #[test]
    fn irregular_dags_keep_every_forward_edge_and_place_each_vertex_once() {
        let mut seed = 1u32;
        for n in [3, 17, 98, 1025] {
            let mut incoming = vec![vec![]; n];
            for (i, links) in incoming.iter_mut().enumerate().skip(1) {
                for weight in 1..=i % 5 {
                    seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                    links.push((seed as usize % i, weight as i64));
                }
            }
            let result = columns(&vec![0; n], &incoming);
            let mut location = vec![None; n];
            for (x, col) in result.iter().enumerate() {
                for &part in col {
                    assert!(location[part].replace(x).is_none());
                }
            }
            for (i, links) in incoming.iter().enumerate() {
                let x = location[i].unwrap();
                for &(p, _) in links {
                    assert!(location[p].unwrap() < x);
                }
            }
        }
    }
}
