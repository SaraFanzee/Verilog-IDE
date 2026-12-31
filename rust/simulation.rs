// One Wasm instance per simulation. The two buffers are sized once, before
// JS creates its views. evaluate() never allocates or grows Wasm memory.
use std::cell::RefCell;

thread_local! {
    static WORDS: RefCell<Vec<u32>> = const { RefCell::new(Vec::new()) };
    static BYTES: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

#[no_mangle]
pub fn reserve_words(len: usize) -> *mut u32 {
    WORDS.with_borrow_mut(|v| {
        v.resize(len, 0);
        v.as_mut_ptr()
    })
}

#[no_mangle]
pub fn reserve_bytes(len: usize) -> *mut u8 {
    BYTES.with_borrow_mut(|v| {
        v.resize(len, 0);
        v.as_mut_ptr()
    })
}

const X: u8 = 2;
const Z: u8 = 3;
const FIRST: u8 = 4;

fn inv(a: u8) -> u8 {
    if a < X {
        a ^ 1
    } else {
        X
    }
}

fn and(a: u8, b: u8) -> u8 {
    if a == 0 || b == 0 {
        0
    } else if a == 1 && b == 1 {
        1
    } else {
        X
    }
}

fn or(a: u8, b: u8) -> u8 {
    if a == 1 || b == 1 {
        1
    } else if a == 0 && b == 0 {
        0
    } else {
        X
    }
}

fn xor(a: u8, b: u8) -> u8 {
    if a < X && b < X {
        a ^ b
    } else {
        X
    }
}

fn choose(a: u8, b: u8, control: u8) -> u8 {
    if control == 0 || a == b {
        a
    } else if control == 1 {
        b
    } else {
        X
    }
}

// Header and opcodes are shared with src/rust-simulation.ts. The cache stores
// the last requested output, not the possibly delayed value on the wire.
fn cell(plan: &[u32], bits: &[u8], cache: &mut [u8]) -> bool {
    let op = plan[0];
    let width = plan[1] as usize;
    let start = plan[2] as usize;
    let control = bits[plan[3] as usize];
    let prev = cache[start];
    let mut changed = prev == FIRST;
    cache[start] = control;
    let out = &mut cache[start + 1..][..width];
    let inputs = &plan[5..][..width * 2];

    // DFF opcodes 20..23 encode negative clock and negative enable in
    // their low bits. An unenabled FF has a constant high enable.
    let mut enable = 1;
    if op >= 20 {
        let before = if prev == FIRST { X } else { prev };
        let inactive = (op & 1) as u8;
        if before == control || (before != inactive && control != 1 - inactive) {
            return changed;
        }
        enable = bits[plan[4] as usize];
        if op & 2 != 0 {
            enable = inv(enable);
        }
        if enable == 0 {
            return changed;
        }
    }
    // As in the reference BigInt model, one unknown operand bit makes
    // the entire sum or difference unknown, including lower bits.
    if (op == 18 || op == 19) && inputs.iter().any(|&id| bits[id as usize] >= X) {
        changed |= out.iter().any(|&bit| bit != X);
        out.fill(X);
        return changed;
    }
    let mut carry = u8::from(op == 19);
    for (pair, old) in inputs.chunks_exact(2).zip(out) {
        let a = bits[pair[0] as usize];
        let b = bits[pair[1] as usize];
        let value = match op {
            1 => a,
            2 => inv(a),
            3 => and(a, b),
            4 => or(a, b),
            5 => xor(a, b),
            6 => inv(xor(a, b)),
            7 => inv(and(a, b)),
            8 => inv(or(a, b)),
            9 => and(a, inv(b)),
            10 => or(a, inv(b)),
            11 => u8::from(a == b),
            12 => choose(a, b, control),
            13 => inv(choose(a, b, control)),
            14 => choose(Z, a, control),
            18 | 19 => {
                let sum = a + (b ^ u8::from(op == 19)) + carry;
                carry = sum >> 1;
                sum & 1
            }
            20..=23 => choose(*old, a, enable),
            _ => unreachable!(),
        };
        changed |= *old != value;
        *old = value;
    }
    changed
}

#[no_mangle]
pub fn evaluate(count: usize, cells: usize, signals: usize) {
    WORDS.with_borrow(|words| {
        BYTES.with_borrow_mut(|bytes| {
            let (bits, rest) = bytes.split_at_mut(signals);
            let (changed, cache) = rest.split_at_mut(cells);
            let (program, dirty) = words.split_at(words.len() - cells);
            for &index in &dirty[..count] {
                let id = index as usize;
                let offset = program[id] as usize;
                if offset != 0 {
                    changed[id] = u8::from(cell(&program[offset..], bits, cache));
                }
            }
        })
    });
}
