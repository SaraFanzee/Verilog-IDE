// Single-threaded Wasm instance, owned by one layout worker. JS borrows
// INPUT only until execute, and reads OUTPUT before making another call.
use std::cell::RefCell;
mod channels;
mod optimize;
mod placement;
mod search;
thread_local! {
    static INPUT: RefCell<Vec<i32>> = const { RefCell::new(Vec::new()) };
    static OUTPUT: RefCell<Vec<i32>> = const { RefCell::new(Vec::new()) };
}

#[no_mangle]
pub fn reserve(words: usize) -> *mut i32 {
    INPUT.with_borrow_mut(|data| {
        data.resize(words, 0);
        data.as_mut_ptr()
    })
}

#[no_mangle]
pub fn execute(op: u32) -> *const i32 {
    INPUT.with_borrow(|data| {
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            out.push(0);
            let mut input = Reader(data);
            match op {
                0 | 3 => channels::route(&mut input, out, op == 3),
                1 => optimize::round(&mut input, out),
                2 => search::search(&mut input, out),
                _ => unreachable!(),
            }
            assert!(input.0.is_empty());
            out[0] = out.len() as i32 - 1;
            out.as_ptr()
        })
    })
}

struct Reader<'a>(&'a [i32]);
impl Reader<'_> {
    fn int(&mut self) -> i32 {
        let (&v, rest) = self.0.split_first().unwrap();
        self.0 = rest;
        v
    }
    fn index(&mut self) -> usize {
        self.int() as usize
    }
    fn list<T>(&mut self, mut f: impl FnMut(&mut Self) -> T) -> Vec<T> {
        (0..self.index()).map(|_| f(self)).collect()
    }
}
