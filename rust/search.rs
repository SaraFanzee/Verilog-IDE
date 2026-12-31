// Directional A* for the dense routing grid. Keep the reference heap's
// left-child and insertion tie breaks: they affect all subsequent nets.
use super::Reader;

extern "C" {
    fn expired() -> i32;
}

#[derive(Clone, Copy)]
struct State {
    id: usize,
    cost: u32,
    priority: f64,
    previous: usize,
}

#[derive(Default)]
struct Queue {
    states: Vec<State>,
    heap: Vec<usize>,
}

impl Queue {
    fn push(&mut self, state: State) {
        let index = self.states.len();
        self.states.push(state);
        let mut pos = self.heap.len();
        self.heap.push(index);
        while pos > 0 {
            let parent = (pos - 1) / 2;
            let other = self.heap[parent];
            if self.states[other].priority <= state.priority {
                break;
            }
            self.heap[pos] = other;
            pos = parent;
        }
        self.heap[pos] = index;
    }
    fn pop(&mut self) -> Option<usize> {
        let first = *self.heap.first()?;
        let last = self.heap.pop()?;
        if !self.heap.is_empty() {
            let mut pos = 0;
            while pos * 2 + 1 < self.heap.len() {
                let mut child = pos * 2 + 1;
                if child + 1 < self.heap.len()
                    && self.states[self.heap[child + 1]].priority
                        < self.states[self.heap[child]].priority
                {
                    child += 1;
                }
                if self.states[last].priority <= self.states[self.heap[child]].priority {
                    break;
                }
                self.heap[pos] = self.heap[child];
                pos = child;
            }
            self.heap[pos] = last;
        }
        Some(first)
    }
}

pub(super) fn search(input: &mut Reader, out: &mut Vec<i32>) {
    let stride = input.index();
    let origin = input.index();
    let tx = input.index();
    let ty = input.index();
    let flags = std::mem::take(&mut input.0);
    let height = flags.len() / stride - 1;
    const WIRE: i32 = 15;
    const BLOCKED: i32 = 16 | 32;
    const TREE: i32 = 64;
    let estimate = |at: usize| ((at % stride).abs_diff(tx) + (at / stride).abs_diff(ty)) as f64;
    let mut visited = vec![u32::MAX; flags.len() * 4];
    let mut queue = Queue::default();
    queue.push(State {
        id: origin,
        cost: 0,
        priority: estimate(origin / 4),
        previous: usize::MAX,
    });
    visited[origin] = 0;
    let mut count = 0;
    while let Some(index) = queue.pop() {
        count += 1;
        // SAFETY: the host function only reads its clock and deadline.
        if count % 512 == 0 && unsafe { expired() } != 0 {
            out.push(-1);
            return;
        }
        let mut current = queue.states[index];
        if visited[current.id] != current.cost {
            continue;
        }
        let at = current.id / 4;
        let arrival = current.id % 4;
        let foreign = flags[at] & WIRE != 0;
        if !foreign && flags[at] & TREE != 0 {
            loop {
                out.push(current.id as i32);
                if current.previous == usize::MAX {
                    return;
                }
                current = queue.states[current.previous];
            }
        }
        let x = at % stride;
        let y = at / stride;
        for step in 0..4 {
            if step == (arrival + 2) % 4 || (foreign && step != arrival) {
                continue;
            }
            let target = match step {
                0 if x + 2 < stride => at + 1,
                1 if y + 1 < height => at + stride,
                2 if x > 1 => at - 1,
                3 if y > 1 => at - stride,
                _ => continue,
            };
            let f = flags[target];
            if f & BLOCKED != 0 {
                continue;
            }
            let mask = f & WIRE;
            if mask != 0 && (mask != [10, 5, 10, 5][step] || f & TREE != 0) {
                continue;
            }
            let id = target * 4 + step;
            let cost = current.cost + 1 + 3 * u32::from(step != arrival) + 2 * u32::from(mask != 0);
            if cost >= visited[id] {
                continue;
            }
            visited[id] = cost;
            queue.push(State {
                id,
                cost,
                priority: cost as f64 + 1.7 * estimate(target),
                previous: index,
            });
        }
    }
}
