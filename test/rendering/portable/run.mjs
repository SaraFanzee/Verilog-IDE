// Executed by the bundled runtime in Node mode. Keep each sample in
// a fresh Electron process, and only report fully verified runs.
await import('./scripts/bench-rendering.mjs');
await import('./scripts/rendering-report.mjs');
