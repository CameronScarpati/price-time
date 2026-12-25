# Book reconstruction and resync

The procedures, with the failure behind each. The design is in
[design.md](design.md) §5.

The live book is rebuilt from a REST snapshot plus a WebSocket event stream.
Nothing here self-heals: a book that drifts stays wrong forever while looking
plausible. These procedures exist because each one closes a failure mode we
either hit during the build or the brief documents from real systems.

## The seeding procedure (order matters)

1. Open the socket, subscribe `live_orders_` + `live_trades_`, and **buffer**
   every normalized event from that moment.
2. Fetch `order_book/<pair>/?group=2`. Entries are `[price, amount, order_id]`;
   listing order within a price IS queue order (verified: ascending ids).
3. Check that the buffer covers the snapshot: its `microtimestamp` must fall in
   a later millisecond than the first buffered order message
   (`snapshotCoversStream`). The REST book can be served hundreds of
   milliseconds stale, and an order cancelled in that window would be seeded
   with no message left to remove it. If it is not covered, fetch again.
   Then apply the snapshot as one `seed` command.
4. Drain the buffer through the engine's idempotent external commands, with the
   timestamp rule below.
5. Only then report `flowing`.

A snapshot that cannot be read, or carries no usable timestamp, counts as one
that did not arrive: it is fetched again. However often reseeds are called for,
the venue is asked for a book at most every 2 s (`SNAPSHOT_RETRY_MS`).

## The timestamp rule (learned the hard way)

While draining, **drop `rest` and `reduce` commands whose `micro` is older than
the snapshot's `microtimestamp`; always apply `remove`**. Older means an
earlier millisecond (`predatesSnapshot`): a message in the snapshot's own
millisecond may have come after it, and is kept. If the socket lags the
snapshot — slow tab, congested path, proxy — the buffer holds creates for orders
the snapshot already saw die. Replaying them resurrects phantoms: stale quotes
inside the spread, a crossed book, zero gap alarms. We reproduced this through a
laggy relay; the fix is exact because event stamps and the snapshot stamp share
the venue's clock. Removes are always safe: an unknown id is ignored by design.

The rule does not end with the drain. A socket that lags further than the
buffer reaches delivers such messages after `flowing`, so the same test runs on
every message for as long as the seed stands.

`test/sources/venue-overlap.test.ts` cuts random venue histories at every point
and compares the reconstructed book with the venue's. One thing a snapshot
cannot tell remains: an order that moved price inside the snapshot's own
millisecond can take a wrong place in its queue (1 of 8,647 random cuts), with
its price and size right.

## Gap detection: discard, never patch

Every `live_orders` message carries `event_id`/`pre_event_id` and they chain:
each message's `pre_event_id` equals the previous message's `event_id`
(verified 709/709 live, and across every captured fixture). A broken link is a
gap; the response is `reseed("gap")` — throw the book away, snapshot again.
**There is no code path that patches across a gap. That absence is deliberate;
do not add one.** Any "small" patch produces the silently-wrong book class.

Same response to an order message that cannot be read, to
`bts:request_reconnect`, to socket loss and to a socket silent for 10 s (after
reconnect and resubscribe): full reseed. Reseeds are cheap (~1s); wrongness is not.

## The sustained-cross healer

A real venue book cannot REST crossed — internal crossings resolve in
milliseconds. If the reconstructed book stays crossed (best bid ≥ best ask)
for more than ~8 seconds in live mode, a phantom order survived somewhere and
the pipeline forces `reseed("divergence")` without waiting for the 30s guard.
Observed in the wild as a phantom bid ~80 ticks above the real market during
a fast move; the composition collapses while the book is wrong, so healing
fast matters visually as well as truthfully.

## Defense in depth: the divergence guard

Every 30s in `flowing`, fetch the aggregated book (`group=1`) and compare it,
within one tick, with the local BBO as it stood at that book's own timestamp
(`asof.ts`). The REST book trails the stream by up to a couple of seconds, so
comparing it with the book as it is now strikes a correct book in a moving
market. When the stream trails instead, the guard waits up to 5 s
(`REFERENCE_WAIT_MS`) for it to reach the book's timestamp. One miss is a strike (a move inside the reference's own millisecond
can fall on the wrong side of it); two consecutive strikes force
`reseed("divergence")`. Do not tighten
to one strike (false positives on every burst) or drop the guard (it is the
only detector for wrongness the chain cannot see).

## Anomaly classes — keep them separate

`rest-existing-order`, `reduce-unknown-order`, `remove-unknown-order` are
EXPECTED reconstruction-protocol artifacts (snapshot overlap, pre-subscribe
orders) and must stay out of the surfaced divergence number.
`consume-not-front`, `traded-mismatch`, `grew-in-place`, `side-changed` are
genuine venue/local disagreement. Blurring the classes poisons the metric the
provenance UI shows. The split lives in `EXPECTED_ANOMALIES` (engine/types.ts).

## Validation pass mark

After any change here, run the soak:

    SOAK=1 SOAK_MINUTES=20 npx vitest run test/soak/soak.test.ts

The run writes `docs/perf/soak-*.json` and fails unless it meets this mark. Its
numbers are set in one place, `SOAK_MARK` in `test/soak/mark.ts`:

- At least 0.98 of the samples have both bests within one tick of the venue.
  All of them is too much to ask: a move inside the reference's own millisecond
  can fall on the wrong side of it.
- Zero gaps in the event chain.
- Fewer than five samples short of what the run's own pace allows.
- `remove-unknown-order` under 25 per 10,000 messages. These are deletions of
  orders the book never held, and some are normal. The recorded runs that
  matched the venue reach 19.3; one that lost it reached 50.8.

Of the seven runs recorded before 2026-12-25, five meet it. The two that do not
(2026-12-14 at 16:50 and 21:16 UTC) matched on fewer than half their samples.
For release-grade confidence run 60 minutes (the brief's benchmark). The captured
fixture test (`test/sources/reconstruction.test.ts`) must also pass: it replays
9,101 real messages and checks the closing book against the venue's own
snapshot with >90% per-order queue identity.

## Replay must mirror live

`ReplaySource` applies the same buffer→seed→drain discipline (captures record
arrival order, and pre-snapshot messages appear before the snapshot line) and
the same timestamp rule. If you change the seeding procedure, change both: the
golden test (`test/sources/reconstruction.test.ts`) holds replay, and
`test/sources/live-seeding.test.ts` holds live. A replay has no chain check, no
divergence guard and no check for a lasting cross.

One difference is deliberate. A live source refetches a snapshot its buffer
does not cover; a recording cannot. So for a capture whose snapshot predates
its first order message, the replay seed leaves out the snapshot orders that
no message names and the closing snapshot no longer holds
(`ordersLostBeforeStream`). That is a choice about what to seed, made before
any book exists. It is not a patch to a running book.
