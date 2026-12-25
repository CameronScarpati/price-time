# price-time

**[Watch it live → price-time.netlify.app](https://price-time.netlify.app)**
&nbsp;·&nbsp; [![ci](https://github.com/CameronScarpati/price-time/actions/workflows/ci.yml/badge.svg)](https://github.com/CameronScarpati/price-time/actions/workflows/ci.yml)

**A live matching engine, made visible.** Open the page and you are watching a
real financial market breathe: every rectangle is one actual resting order on
Bitstamp's BTC/USD order book. Buyers in blue press up from below, sellers in
amber press down from above, and between them a living gap, the spread, widens
and knits back together dozens of times a minute. Nothing on screen is
decoration. Every mark is caused by a real order arriving, waiting, cancelling,
or filling, reconstructed order-by-order and run through a matching engine
built for this piece.

A piece by **Cameron Scarpati**: a view of the beauty living inside the order
book.

![Live mode: hovering the best offer reveals a real 0.17 BTC order at
$84,349.99, fourth of five in its queue behind 0.00128135 BTC, two seconds
old](docs/images/live-inspector.png)
*Live mode. The inspector is reading a real order: 0.17 BTC offered at
$84,349.99, fourth of five in its queue with 0.00128135 BTC ahead of it,
waiting two seconds.*

## The queue, made visible

Most market visualizations show you an aggregate: "400 shares at this price."
That number is a sum that has already destroyed the most human thing in the
market, **the queue**. At every price, orders wait in line, first come first
served. Whoever is at the front trades first; everyone behind waits, and
mostly waits in vain, because on a real book about 99.7% of orders are
cancelled, not filled. The line itself (who is ahead of whom, how long they
have waited, who gets paid) is where the market's texture lives, and it is
invisible in almost every public feed.

This piece runs on the rare exception: Bitstamp publishes a public,
order-by-order event stream (every individual create, change, and delete, with
ids). Those events are rebuilt into a full book by a deterministic price-time
matching engine, the same kind of single-sequencer state machine a real venue
runs, and the rendering draws each order as its own cell, in its true queue
position, with its age as brightness. A new order holds its full color for
about a minute; old ones dim to embers. Zoom out and the cell separators fall
below a pixel, queues optically melt into solid depth: you watch
order-by-order data aggregate into the "market depth" picture everyone else
starts from.

Things worth waiting for: a **sweep** (one aggressive order eating through
several price levels, queue after queue emptying up the book, and the price
simply *is* somewhere else afterward); the **refill**, as makers pour quotes
back into the hole; **cancel storms**, when the flicker doubles because the
quoting machines all change their minds at once; and on quiet nights, a
market so thin that a single arriving order is an event. The piece notices
these moments and, whenever its controls are showing, narrates them in one
quiet line.

![Simulated mode with a fixed seed: the synthetic market with its controls
showing, the mid and spread in the gap, price rules and the tape
visible](docs/images/simulated-engaged.png)
*The engaged chrome: mid and spread in the gap, price rules, the tape of
recent trades. This shot is from simulated mode (the label at the bottom
always tells you), where synthetic agents drive the same engine.*

## Is it real?

Yes, with one honest caveat, disclosed on the page itself. The order flow is
Bitstamp's public feed; the book, queues, fills and cancels you see are
reconstructed from it through a local engine and verified continuously against
the venue's own published book. On 2026-08-08, a 20-minute audit of that
day's code matched the venue's top-of-book **exactly, zero ticks of
difference, on all 118 samples** across 115,790 applied events with zero
sequence gaps. On 2026-08-10, a 60-minute audit of that day's code matched
within one tick on 340 of 346 samples (98.3%), with zero gaps and a single
divergence that the watchdog caught and healed by rebuilding the book, which
is the designed response, since a wrong book is thrown away, never patched
(raw reports for these and the runs below in `docs/perf/`). At rare margins a
local match can differ from the venue's internal one; the piece never claims
to *be* Bitstamp's engine, only Bitstamp's flow through an honest one.

Three ten-minute runs on 2026-12-14 are there too. The first two matched
within one tick on only 29 of 60 and 29 of 59 samples, and the watchdog
rebuilt the book four times and twice. Both compared the venue's published
book with the local one at the moment the response arrived, as the August
audits had, by which time the market could have moved. Both also predate the
last of the fixes to market-order handling, and the reports do not separate
the two effects. The third run came after those fixes and compared the books
at the published book's own timestamp, 0.2 to 1.7 seconds before arrival: 60
of 60 samples matched, with no rebuilds. Compared on arrival, the same run
matched 37 of 60. It is a ten-minute result, shorter than either August
audit, so two longer runs were made on 2026-12-24 from a hosted Linux machine
(on-arrival timing depends on the network path): the 20-minute run matched
within one tick on 119 of 119 samples at the published book's own timestamp
and 80 of 119 on arrival, with no rebuilds and zero gaps, and the 60-minute
run matched on 352 of 354 at that timestamp, the two misses being 25 and 491
ticks on the ask, and 113 of 354 on arrival, with no rebuilds and zero gaps.
Two 20-minute runs on 2026-12-25, after further repairs, each matched the
venue exactly on 119 of 119 samples at that timestamp (95 and 86 on arrival),
again with no rebuilds and zero gaps.
A run passes with at least 98% of its samples within one tick, no gaps,
fewer than five samples lost and few enough deletions of orders the book
never held (the mark and its reasons are in `docs/reconstruction.md`). Each
sample costs a ten-second wait and the fetch after it, about 10.2 seconds in
that hour, so 354 is the full count.

When the feed drops (venues go down, tabs go offline) the piece never shows
a spinner. Synthetic traders seeded from the last real book and calibrated to
its recent texture keep the market breathing, and the label at the bottom
changes to say so *before* the first simulated pixel appears. There are three
modes, always labeled: **live**, **replay** (a recorded real session, bundled,
played only at `?mode=replay`), and **simulated**.

![The phone composition: price on the long axis, spread at thumb height](docs/images/phone-spine.png)
*The phone gets its own composition, price down the long axis, the spread gap
at the center of the screen, not a shrunken desktop.*

## Running it

```
pnpm install
pnpm dev
pnpm test
pnpm build
```

`pnpm dev` serves the piece at http://localhost:5173. `pnpm test` runs the
engine invariants, the reconstruction golden tests, and the determinism
suite. `pnpm build` writes a static site to `dist/` that deploys to any
static host.

Useful URL parameters: `?hud=1` (frame-time HUD) · `?mode=synthetic&seed=42`
(deterministic simulation) · `?mode=replay` (bundled recorded session).
Keyboard: space pauses (live events buffer and catch up ×8, labeled), `?`
opens the explainer. Hover or tap any order for its queue position and age.

## How it is built

TypeScript, zero runtime dependencies. A Web Worker owns all truth: the
WebSocket, the snapshot-plus-delta reconstruction (with exact gap detection
over Bitstamp's event-id chain, and a discard-and-reseed rule: wrong books are
thrown away, never patched), the matching engine, and the phenomenon
detectors. The main thread owns all looking: a WebGL2 instanced renderer and a
camera that holds still between designed moves. Market state crosses between them
once per frame as a transferred binary buffer. The engine itself is a pure
deterministic state machine tested with generative property tests: never a
crossed book, exact FIFO priority, per-order quantity conservation, cancels
final, byte-identical replays. `docs/design.md` holds every decision and its
reasoning; `docs/brief.md` is the research it stands on.

Performance, honestly: the worker packs the full ~8,700-order live book in
1.02ms (the median of five runs from 0.88 to 1.25ms, 2026-12-25, Node 22 on a
4-core 2.3GHz Xeon cloud machine);
shipped JS is about 32KB gzipped against a 150KB budget; book state
coalesces to one repaint per frame while trade events are never dropped. Frame
buffers are reused, but the worker still allocates while filling one: about
12KB a frame on the simulated market and about 0.55MB on the full live book.
The stated frame budget (p99 ≤ 16.7ms over a five-minute soak) is written for
mid-range phones and **has not yet been measured on real phone hardware**. Nor
have the budgets for time to first motion, JS heap, 10,000 cells at 60fps and
2,000 events a second.
This repo was built in an environment with software-rendered GL only, whose
frame numbers would be meaningless to quote. The HUD (`?hud=1`) exists so
that measurement is one tap away on a real device.

## Honest limitations

- Bitstamp is effectively the only keyless public order-by-order feed, so live
  mode has a single upstream; that is why the synthetic understudy is
  load-bearing and built to the same event interface.
- The venue snapshot does not carry order creation times, so ages are known
  only from arrival onward; a freshly seeded book starts its clocks at zero.
- Stops, icebergs-as-certainty, pegs, and hidden orders are not shown: the
  public feed cannot express them. What you see is the displayed book, which
  is itself not the whole market; the explainer says so.
- Screenshots above show the market that existed when they were taken; a thin
  Sunday and a violent Tuesday look nothing alike. That is the point.

## Credits

Built by Cameron Scarpati. Market data: [Bitstamp](https://www.bitstamp.net)
(BTC/USD public WebSocket and REST feeds), attributed on the page and consumed
directly by your browser: no relay, no key, nothing stored. Code is
[MIT-licensed](LICENSE); the market data remains Bitstamp's, under
[their terms](https://www.bitstamp.net/api/).
