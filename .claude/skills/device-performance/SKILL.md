---
name: device-performance
description: Use when measuring or optimizing frame time, worker cost or bundle size, and before believing or quoting any performance number from an emulator, a headless browser or a build sandbox.
---

# Device performance

Method, tools below the browser and load synthesis: `docs/verifying.md`. Budgets: `docs/design.md` §8.

- Frame times from software GL, an emulator or DevTools throttling are not evidence. Never quote them against a
  budget.
- Measure on a real phone with `?hud=1`: p50/p95/p99, never the mean, for at least 5 minutes, recorded at minute
  1 and minute 5. Thermal throttling arrives after the first minute.
- `packs/s` near 60 on a quiet market means that something derives a per-frame value into the packed frame, and
  the unchanged-book skip has stopped working.
- Worker cost can be measured anywhere: `npx vitest run test/perf/pack-bench.test.ts`. It is a wall-clock
  benchmark, so run it alone when the machine is busy.
- Never commit a hot calibration used to synthesize load.
- Record device, date, percentiles and duration in the README's performance section. A missed budget is stated
  there as missed, never quietly relaxed. If there is no real-device number for a change, say so.
