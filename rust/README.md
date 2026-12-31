# Placement and routing kernel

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
| 3, placement and channels | same as 0 with an empty column list, kind 0 for logic, 1 for inputs and clocks, 2 for outputs | same as 0 |

Directions are east, south, west and north in order. A search state is
`4 * cell + direction`. Bits 0–3 mark existing wires, bit 4 marks obstacles,
bit 5 blocks reserved pins and bit 6 marks the current tree. The imported
`expired` callback reads the deadline of the current synchronous search.

TypeScript still owns small-grid pin alignment, pin reservations,
straight runs, sparse searches, incremental rerouting trials, extraction of
paths and wire label spacing. Rust handles row ordering, channel and bridge
allocation, wire generation, dense directional search, shortcuts, junction
relocation and coordinate compaction. The interactive time budgets are
retained, so different machines may finish different numbers of trials.

## Placement

By default, operation 3 uses a nonrecursive traversal from outputs toward
drivers. Feedback arcs are excluded from the ordering constraints but kept in
the routed nets. A longest-path feasible tree initializes network simplex.
Weights decrease with fanout, limiting the influence of clocks and enables.
A bounded number of pivots keeps the computation predictable on large graphs.
The result is feasible, with no guarantee of a global minimum.

Power-of-two strip counts align pairs of drivers with common consumers.
A priority queue emits a downstream strip once all its forward dependencies
are placed. Outside ports stay in dedicated outer columns. The channel router
then reorders each column and shares top and bottom exit tracks between
disjoint columns. Grid routing can still replace the channel result for small
designs. The renderer skips building ELK graph objects in this configuration.

Build with `PLACEMENT_BACKEND=legacy` to use the previous layout worker path.
That path keeps its original channel geometry. `ROUTING_BACKEND=ts` also
selects legacy placement.

## Verification

`npm test` compares deterministic fixtures before and after enabling Rust,
then runs the suite with Rust enabled. Run `npm run bench:layout -- 3 --compare`
for end-to-end layout comparisons or append `--kernels` for grid search and
optimization in isolation. The comparison exits nonzero on differing geometry.
Inspect timing variation and the time budgets before attributing a difference
to a routing change.

Use `npm run bench:layout -- 3 --placement` to compare connectivity, quality
and timing under the two placement paths. Exact coordinates can differ.
Run the standalone rank tests from the project root after building.

```sh
rustc --edition 2021 --test rust/placement.rs -o .test-output/placement-tests
.test-output/placement-tests
```
