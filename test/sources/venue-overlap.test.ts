import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import { Engine } from "../../src/engine/engine";
import { NIL } from "../../src/engine/store";
import { Side } from "../../src/engine/types";
import { BitstampLiveSource } from "../../src/sources/bitstamp/live";
import type { RawSnapshot } from "../../src/sources/bitstamp/messages";
import { BTCUSD } from "../../src/sources/bitstamp/normalize";
import { ReplaySource } from "../../src/sources/replay/player";
import type { CaptureRecord } from "../../src/sources/replay/format";
import { formatDecimal } from "../../src/sources/bitstamp/decimal";
import { runVenue, snapshotAfter, type VenueStep } from "../venue";

/**
 * Seeding against a venue whose book is known at every step. The snapshot is
 * read at a random moment, and the socket runs a random distance behind or
 * ahead of the REST answer, so any part of the stream may already be in the
 * snapshot when it arrives. Whatever the cut, the book must end as the
 * venue's did.
 *
 * One thing the feed does not say is lost in a rare cut: stream stamps are
 * whole milliseconds, so what happened inside the snapshot's own millisecond
 * is applied again, and an order that moved to a new price in it can end a
 * place away in its queue (1 of 8,647 random cuts). Prices and sizes are
 * right in all of them, and so is every queue when the venue did nothing
 * else in that millisecond.
 */

interface Cut {
  seed: number;
  /** First step the socket delivers. */
  first: number;
  /** The step after which the venue read its book. */
  read: number;
  /** Steps delivered before the REST answer arrived. */
  before: number;
  /** Steps delivered in all: the stream has passed the snapshot by a little,
   * so an order the cut got wrong is still there to be seen. */
  end: number;
}

const cuts = fc
  .record({
    seed: fc.integer({ min: 1, max: 1_000_000 }),
    first: fc.integer({ min: 5, max: 30 }),
    wait: fc.integer({ min: 1, max: 40 }),
    skew: fc.integer({ min: -25, max: 25 }),
    after: fc.integer({ min: 0, max: 10 }),
  })
  .map(({ seed, first, wait, skew, after }): Cut => {
    const read = first + wait;
    const before = Math.max(first + 1, read + skew);
    return { seed, first, read, before, end: Math.max(before, read) + 1 + after };
  });

/** Best first and in queue order, in the venue's own terms. */
function bookOf(engine: Engine): Pick<RawSnapshot, "bids" | "asks"> {
  const rows = (side: Side): [string, string, string][] => {
    const book = engine.sideBook(side);
    const ticks = [...book.ticks].sort((a, b) => (side === Side.Bid ? b - a : a - b));
    return ticks.flatMap((tick) => {
      const out: [string, string, string][] = [];
      for (let s = book.levels.get(tick)!.head; s !== NIL; s = engine.store.next[s]) {
        out.push([
          formatDecimal(tick, 2),
          formatDecimal(engine.store.sats[s], 8),
          String(engine.store.id[s]),
        ]);
      }
      return out;
    });
  };
  return { bids: rows(Side.Bid), asks: rows(Side.Ask) };
}

const sorted = (book: Pick<RawSnapshot, "bids" | "asks">) => ({
  bids: book.bids.map((row) => row.join(" ")).sort(),
  asks: book.asks.map((row) => row.join(" ")).sort(),
});

function expectVenueBook(engine: Engine, steps: VenueStep[], cut: Cut): void {
  const { bids, asks } = steps[cut.end - 1].book;
  expect(sorted(bookOf(engine))).toEqual(sorted({ bids, asks }));
  const inSnapshotMs = steps.filter((step) => step.ms === steps[cut.read].ms).length;
  if (inSnapshotMs === 1) expect(bookOf(engine)).toEqual({ bids, asks });
}

/** A cut the source would seed from: the snapshot is in a later millisecond
 * than the first message the socket delivered. */
const covered = (steps: VenueStep[], cut: Cut): boolean => steps[cut.read].ms > steps[cut.first].ms;

function replayed(steps: VenueStep[], cut: Cut): Engine {
  const engine = new Engine("external");
  const records: CaptureRecord[] = [];
  steps.slice(0, cut.end).forEach((step, i) => {
    if (i === cut.before) records.push({ type: "snapshot", at: 0, data: snapshotAfter(steps, cut.read) });
    if (i >= cut.first) for (const data of step.messages) records.push({ type: "msg", at: 0, data });
  });
  const source = new ReplaySource(records, BTCUSD, Infinity);
  source.start((event) => {
    if (event.type === "command") engine.apply(event.cmd);
  });
  source.stop();
  return engine;
}

class FakeSocket {
  static last: FakeSocket;
  onopen: (() => void) | null = null;
  onmessage: ((m: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() {
    FakeSocket.last = this;
  }
  send(): void {}
  close(): void {}
}

async function live(steps: VenueStep[], cut: Cut): Promise<{ engine: Engine; gaps: number }> {
  const engine = new Engine("external");
  let answer: (r: unknown) => void = () => {};
  vi.stubGlobal("fetch", () => new Promise((resolve) => (answer = resolve)));
  const source = new BitstampLiveSource({ instrument: BTCUSD });
  source.start((event) => {
    if (event.type === "command") engine.apply(event.cmd);
  });
  const ws = FakeSocket.last;
  ws.onopen!();
  const deliver = (from: number, to: number) => {
    for (const step of steps.slice(from, to)) {
      for (const message of step.messages) ws.onmessage!({ data: JSON.stringify(message) });
    }
  };
  deliver(cut.first, cut.before);
  answer({ ok: true, json: async () => snapshotAfter(steps, cut.read) });
  for (let i = 0; i < 10; i++) await Promise.resolve();
  deliver(cut.before, cut.end);
  const { gaps } = source.stats;
  source.stop();
  return { engine, gaps };
}

beforeEach(() => void vi.stubGlobal("WebSocket", FakeSocket));
afterEach(() => void vi.unstubAllGlobals());

describe("a snapshot read at any point of the stream", () => {
  it("replayed, ends at the venue's own book and disputes no fill", () => {
    let seen = 0;
    fc.assert(
      fc.property(cuts, (cut) => {
        const steps = runVenue(cut.seed, cut.end);
        fc.pre(covered(steps, cut));
        const engine = replayed(steps, cut);
        expectVenueBook(engine, steps, cut);
        expect(engine.anomalies.get("traded-mismatch") ?? 0).toBe(0);
        seen++;
      }),
      { numRuns: 1_000, seed: 1 },
    );
    expect(seen).toBeGreaterThan(500);
  });

  it("live, ends at the venue's own book", async () => {
    await fc.assert(
      fc.asyncProperty(cuts, async (cut) => {
        const steps = runVenue(cut.seed, cut.end);
        fc.pre(covered(steps, cut));
        const { engine, gaps } = await live(steps, cut);
        expect(gaps).toBe(0);
        expectVenueBook(engine, steps, cut);
      }),
      { numRuns: 300, seed: 2 },
    );
  });

  it("is not undone by messages it already holds that arrive after it", async () => {
    // Ten steps of the stream are older than the snapshot and later than
    // the REST answer. Once they are in, the book is still the snapshot's.
    let late = 0;
    for (let seed = 1; seed <= 200; seed++) {
      const cut: Cut = { seed, first: 5, read: 40, before: 25, end: 35 };
      const steps = runVenue(seed, 41);
      if (steps[cut.end - 1].ms >= steps[cut.read].ms) continue;
      late++;
      const { bids, asks } = steps[cut.read].book;
      const held = sorted({ bids, asks });
      for (const engine of [replayed(steps, cut), (await live(steps, cut)).engine]) {
        // A removal is always applied, and can only name an order the
        // snapshot no longer holds.
        expect(sorted(bookOf(engine))).toEqual(held);
      }
    }
    expect(late).toBeGreaterThan(150);
  });
});
