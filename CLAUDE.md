# price-time

A single-page visualization of a live matching engine: real order-by-order flow from Bitstamp's public
BTC/USD feed, reconstructed through a price-time-priority engine built here. `docs/brief.md` is the research,
`docs/design.md` the decisions and the feed's facts (§1), `docs/craft.md` what may move and how it looks.

## Commands

- `pnpm typecheck && pnpm lint && pnpm format:check && pnpm test && pnpm build`: the whole check. CI runs it.
- `pnpm dev`, with `?hud=1` (frame stats), `?mode=synthetic|replay|live`, `?seed=42` (fixes the synthetic seed).
- `SOAK=1 SOAK_MINUTES=60 npx vitest run test/soak/soak.test.ts`: live reconstruction benchmark; writes
  `docs/perf/soak-*.json`.
- `node tools/capture.mjs btcusd 600 out.jsonl`: record a real session (fixtures, replay assets).
- `node tools/screenshot.mjs <url> <prefix> <seconds>`: headless look (desktop, engaged, phone).
- In a sandbox whose browser has no egress: `node tools/dev-relay.mjs`, then open
  `?ws=ws://localhost:8975&rest=http://localhost:8975/api/v2`.

## Facts to know before you edit

- The worker owns truth, the main thread owns looking. If a feature needs market state the frame lacks,
  extend the frame in the worker; never derive it in render code.
- Interpolate presentation, never data. If it changes what a viewer would conclude about the market, it is
  data. Every pixel that moves is caused by an engine event.
- A broken `event_id` chain or a sustained divergence discards the book and re-seeds. There is no patch path,
  on purpose. In external mode the venue is right: count a disagreement as an anomaly, never correct it.
- The provenance line is always on screen and states the mode. It changes at or before the data does, never
  after.
- Anything new that can change what the frame shows calls `invalidateFrame()`; a missed call shows a stale
  book. Nothing packed is computed from "now".
- Instances and the shader have a CPU mirror in `src/render/layout.ts`: change both, or the inspector lies.
- Two bugs to expect if you forget them: `amount_traded` is per event (0 is a cancel or resize, above 0 a
  fill), and an `order_changed` with a new price and `amount_traded` 0 is a cancel and a re-add at the back of
  the new level. Above 0 that price is the taker's execution price, and the order stays where it rests.
- Left out by design (`docs/design.md` §4, §7, §8, §10, §15): stops, pegs, hidden orders, self-trade prevention, an
  aggregated (L2) fallback feed, a time-axis heatmap, looping replay, OffscreenCanvas, SharedArrayBuffer.
- Code uses the domain's words: maker/taker, aggressor, BBO, tick (1 cent), sats (1e-8 BTC), seq (the engine's
  sequence number, which defines time priority), uncrossed (bid < ask; violated only transiently in external
  mode). Prices and sizes are integers only: a venue decimal string goes through `parseDecimal`, never a float.
  Glossary: `docs/brief.md`.
