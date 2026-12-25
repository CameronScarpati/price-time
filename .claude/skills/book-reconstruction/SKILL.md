---
name: book-reconstruction
description: Use when changing src/sources/bitstamp/ or src/sources/replay/ (seeding, the event chain, gaps, divergence, reconnecting). Every failure here gives a book that looks correct and is wrong.
---

# Book reconstruction

Each procedure with the failure behind it: `docs/reconstruction.md`. Read the section you are changing.

- Order: subscribe and buffer, fetch the `group=2` snapshot, check that the buffer covers it
  (`snapshotCoversStream`, else fetch again), seed, drain, then report `flowing`.
- While draining, drop `rest` and `reduce` older than the snapshot; always apply `remove`.
- A gap, a reconnect request, a lost socket or a sustained divergence means a full reseed. Never add a path that
  patches across a gap: its absence is deliberate.
- The divergence guard compares the venue's book with ours at the reference's own timestamp, and reseeds after
  two consecutive misses. One strike would fire on every burst; without the guard nothing sees wrongness that
  the chain cannot.
- A live book crossed for more than about 8 seconds is reseeded without waiting for the guard.
- Keep expected anomalies (`EXPECTED_ANOMALIES`) out of the surfaced divergence number.
- `ReplaySource` shares the buffer, the seed, the drain and the timestamp rule: change the seeding procedure in
  both. It has no chain check, no guard and no 8-second check. Its one deliberate seeding difference is
  `ordersLostBeforeStream`.

After a change, run the soak and commit its report:

    SOAK=1 SOAK_MINUTES=20 npx vitest run test/soak/soak.test.ts

Its pass mark is set in `test/soak/mark.ts` and explained in `docs/reconstruction.md`; 60 minutes for
release-grade confidence.
