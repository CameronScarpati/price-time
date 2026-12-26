# Verifying and measuring

"Tests pass" is the floor, not done. This is a visual, temporal, live-data
artifact; most of its failure modes are invisible to the suite. Run the loop
in this order — each step is cheaper than the one after it.

## 1. Static + tests (always)

    pnpm typecheck && pnpm lint && pnpm format:check && pnpm test

The suite includes generated command sequences (engine), the captured-session
golden test (reconstruction + replay), synthetic determinism, and the
packFrame budget. A flaky test here is a bug somewhere — this codebase is
deterministic by construction; never retry-until-green. The one exception is
`test/perf/pack-bench.test.ts`, a wall-clock benchmark: on a busy machine run
it alone.

## 2. Build (when touching anything shipped)

    pnpm build

Confirms strict TS across app code and prints bundle sizes; the 150KB gzip
budget is measured as in "How to measure" below.

## 3. Watch it (always for engine/worker/render/ui changes)

    pnpm dev   # then look — actually look, for a full minute

- Desktop viewport AND a narrow one (`node tools/screenshot.mjs <url> out 20`
  captures rest, engaged, and phone states headlessly).
- `?hud=1`: frame percentiles, msg rate, order count, anomaly count (should be
  0 or single digits in live mode), and `packs/s` — about 24 on
  `?mode=synthetic&seed=42`, or the unchanged-book skip has been broken by
  something deriving a per-frame value into the packed frame. The live feed
  reads near 60 above roughly 100 messages a second.
- `?mode=synthetic&seed=42`: deterministic run for before/after comparison.
- In a sandboxed environment, live mode needs the relay:
  `node tools/dev-relay.mjs` + `?ws=ws://localhost:8975&rest=http://localhost:8975/api/v2`.

Checklist while watching: spread breathing at center · arrivals joining queue
backs at their side's color, never brighter than their neighbors ·
cancels vanishing quietly · trades visible as the queue at the touch
getting shorter (there is no flash — if you see one, something regressed) ·
no caption at rest, and while engaged, captions on real moments only ·
provenance label correct for the mode, its dot held (not pulsing) while
degraded · cell lengths that do not change while the book is the same book
· **the frame HOLDING** — pick one row and stare at it: it must not
shift, creep, or shimmer between the camera's rare designed moves · nothing
moving you can't name the event for.

## 4. Mode ladder (when touching pipeline/sources/ui)

Kill the feed mid-session (stop the relay, or drop the network) and watch:
label flips to "simulated: seeded from the last real book" at or before the
texture changes, book does not jump, no spinner ever. Restore the feed; it
should hand back to live within ~30s. Check `prefers-reduced-motion` still
has designed motion, and Tab reaches every control.

## 5. Soak (mandatory for reconstruction/engine-external changes)

    SOAK=1 SOAK_MINUTES=20 npx vitest run test/soak/soak.test.ts

Pass mark in [reconstruction.md](reconstruction.md). Attach the resulting
`docs/perf/soak-*.json` to the change.

## 6. Commit discipline

Coherent steps; messages explain WHY (the repo's history narrates decisions —
read `git log` and match it). Never commit: `node_modules` (bit us once),
captures outside `test/fixtures`/`public/replay`, tuned-hot calibration
values, or a quietly relaxed budget. If a budget is missed, the README says so
in words.

## Real-device performance measurement

### Why the sandbox lies

This repo's build environment renders through SwiftShader (software GL) in
headless Chromium: frame times of 100ms+ there say nothing about real GPUs —
instanced quads that crawl in software raster are trivial for any phone GPU of
the last decade. Desktop DevTools throttling also does not model mobile GPU,
memory bandwidth, or thermals. **Numbers from emulation are not evidence and
must not be quoted against the budgets.**

### The budgets (design.md §8)

p99 ≤ 16.7ms over a ≥5-minute soak on a mid-range phone (Pixel 6a class /
iPhone SE class); zero >50ms long frames in steady state; 2,000 events/s with
zero dropped trade prints; ≤150KB gzip JS; <2s to first motion on 4G; <150MB
heap; no new frame buffer in steady state.

### How to measure

1. **On-device HUD**: open the deployed page with `?hud=1` on the real phone.
   It shows live p50/p95/p99 over the last 600 frames (`FRAME_TIME_WINDOW`) and the count over
   16.7ms, computed from rAF deltas — the exact numbers the budget names.
2. **Duration**: watch ≥5 minutes. Thermal throttling arrives after the first
   comfortable minute; a 30-second sample is a lie of omission. Record the
   percentiles at minute 1 and minute 5.
3. **Percentiles, not means**: jank lives at p95/p99. A 16.6ms mean with 80ms
   p99 stutters visibly.
4. **Ground truth below the browser** when needed: Android
   `adb shell dumpsys gfxinfo <package>` / Perfetto FrameTimeline; iOS Xcode
   Instruments (Core Animation). Long Animation Frames API
   (`PerformanceObserver({type:"long-animation-frame"})`) attributes >50ms
   main-thread stalls.
5. **Worker cost** is measurable anywhere Node runs:
   `npx vitest run test/perf/pack-bench.test.ts --reporter=default --disable-console-intercept`
   — packFrame on the real 8.7k-order fixture book (1.02ms at last record, the
   median of five runs on a cloud machine; >4ms fails the test). Without the two flags an agent sees only "1 passed".
6. **Bundle**: the budget is the sum of the JS, gzipped. `pnpm build` prints no
   gzip size for the worker (`main-*.js`): `for f in dist/assets/*.js; do gzip -c $f | wc -c; done`.
7. **Work not done**: `?hud=1` reports `packs/s` against the ~60 frames a
   second the renderer requests. An unchanged book costs nothing — no pack, no
   upload, and when presentation is also still, at most one draw a second
   (the ember's age still advances, by about a third of an 8-bit step a
   second). On `?mode=synthetic&seed=42` a working skip gives about 24; if
   it sits near 60 there, something is deriving a per-frame value into the
   packed frame and the skip has stopped working.

### Load synthesis

For burst behavior, force synthetic mode with a hot calibration:
`?mode=synthetic&seed=1` and temporarily raise `takersPerSec` in
`QUIET_BTCUSD`, or `TAKERS_PER_TAKER` (keep it below 1), both in
`src/sources/synthetic/market.ts` (do not commit the hot values). Every trade must still reach
the worker's detectors, tape and trade stats (they are never dropped, even
though nothing is drawn from them), the book must coalesce to one repaint
per frame, and the HUD must hold budget through the burst.

### Recording results

Write measured numbers (device, date, percentiles, duration) into the README's
performance section. A missed budget is stated there as missed — never quietly
relaxed. If real-device numbers don't exist yet for a change, say so; absence
of evidence is a recordable fact.
