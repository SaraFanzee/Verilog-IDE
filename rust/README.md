# Routing kernel

`scripts/routing.mjs` builds this dependency-free crate directly with rustc for
`wasm32-unknown-unknown` (tested with Rust 1.88). The module is embedded at build
time in the layout worker. No file loading, native addon, or new Electron
privilege is required. Each diagram owns a worker and therefore a Wasm instance.

The TypeScript entry points in `src/routing.ts` and `src/optimize-layout.ts`
keep their original signatures. The renderer still uses the same path and
connectivity routines. The alternative build with `ROUTING_BACKEND=ts` omits
the module. Use it to isolate regressions.

## Data exchange

`src/rust-routing.ts` and `lib.rs` share one synchronous request per channel
layout, optimization round or dense A* search. Coordinates and indices are
32-bit integers. A list starts with its count. A point is x,y. A route is a
list of segment endpoint pairs followed by a list of junctions. Each output
starts with a word count. Never keep a JS typed array view across a call that
can grow Wasm memory.

| Operation | Input | Output |
| --- | --- | --- |
| 0, channels | part sizes and external flags, columns of part ids, then nets with driver and pins (part, x, y, direction) | drawing dimensions, part positions, routes |
| 1, optimize | boxes and nets with paths and junctions | dimensions, changed flag and, only if changed, positions and routes |
| 2, search | stride, origin state, target, flags per grid cell | reverse path of directional states, empty if blocked, −1 on timeout |

Directions are east, south, west and north in order. A search state is
`4 * cell + direction`. Bits 0–3 mark existing wires, bit 4 marks obstacles,
bit 5 blocks reserved pins and bit 6 marks the current tree. The imported
`expired` callback reads the deadline of the current synchronous search.

TypeScript still owns rank generation, column folding, pin reservations,
straight runs, sparse searches, incremental rerouting trials, extraction of
paths and wire label spacing. Rust handles row ordering, channel and bridge
allocation, wire generation, dense directional search, shortcuts, junction
relocation and coordinate compaction. The interactive time budgets are
retained, so different machines may finish different numbers of trials.

## Verification

`npm test` compares deterministic fixtures before and after enabling Rust,
then runs the suite with Rust enabled. Run `npm run bench:layout -- 3 --compare`
for end-to-end layout comparisons or append `--kernels` for grid search and
optimization in isolation. The comparison exits nonzero on differing geometry.
Inspect timing variation and the time budgets before attributing a difference
to a routing change.
