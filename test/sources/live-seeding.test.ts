import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SeedCmd } from "../../src/engine/types";
import { BitstampLiveSource } from "../../src/sources/bitstamp/live";
import { BTCUSD } from "../../src/sources/bitstamp/normalize";
import { snapshotCoversStream } from "../../src/sources/bitstamp/coverage";
import type { SourceEvent } from "../../src/sources/source";

/**
 * The seeding procedure only works when the buffered stream reaches back to
 * the snapshot's moment. The REST book can be served hundreds of
 * milliseconds old, older than the first message the socket delivered, and
 * an order cancelled inside that window is then in the seed with nothing
 * left in the stream to remove it.
 */

class FakeSocket {
  static last: FakeSocket | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((m: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  constructor(readonly url: string) {
    FakeSocket.last = this;
  }
  send(text: string): void {
    this.sent.push(text);
  }
  close(): void {}
}

/** Time passes on a socket that still has something to say. */
async function pass(ws: FakeSocket, ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 1_000) {
    ws.onmessage?.({ data: '{"event":"bts:heartbeat"}' });
    await vi.advanceTimersByTimeAsync(Math.min(left, 1_000));
  }
}

const FIRST_MESSAGE_MICRO = 1_786_402_450_097_000;

function orderMessage(event: string, id: number, micro: number, n: number): string {
  return JSON.stringify({
    event,
    channel: "live_orders_btcusd",
    data: {
      id,
      id_str: String(id),
      order_type: 1,
      order_subtype: 5,
      datetime: String(Math.floor(micro / 1e6)),
      microtimestamp: String(micro),
      amount: 0.1,
      amount_str: "0.10000000",
      amount_traded: "0",
      amount_at_create: "0.10000000",
      price: 63950,
      price_str: "63950.00",
      is_liquidation: false,
    },
    event_id: `e${n}`,
    pre_event_id: `e${n - 1}`,
    order_source: "orderbook",
  });
}

function snapshot(micro: number, askIds: number[]) {
  return {
    timestamp: String(Math.floor(micro / 1e6)),
    microtimestamp: String(micro),
    bids: [["63900.00", "1.00000000", "1"]],
    asks: askIds.map((id) => ["63947.27", "0.50000000", String(id)]),
  };
}

describe("live seeding: the snapshot must be covered by the buffered stream", () => {
  let fetched: number;
  let queue: object[];

  beforeEach(() => {
    vi.useFakeTimers();
    fetched = 0;
    queue = [];
    FakeSocket.last = null;
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("fetch", async () => {
      fetched++;
      const body = queue.length > 1 ? queue.shift()! : queue[0];
      return { ok: true, status: 200, json: async () => body };
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** A source seeded from a good snapshot, flowing. */
  async function flowing() {
    queue.push(snapshot(FIRST_MESSAGE_MICRO + 250_000, [78]));
    const events: SourceEvent[] = [];
    const source = new BitstampLiveSource({ instrument: BTCUSD });
    source.start((e) => events.push(e));
    const ws = FakeSocket.last!;
    ws.onopen!();
    ws.onmessage!({ data: orderMessage("order_created", 500, FIRST_MESSAGE_MICRO, 1) });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(events.at(-1)).toEqual({ type: "status", status: { phase: "flowing" } });
    return { source, ws, events, seeds: () => events.filter(isSeed).length };
  }

  const isSeed = (e: SourceEvent) => e.type === "command" && e.cmd.kind === "seed";

  it("fetches again when a snapshot holds an amount that does not parse", async () => {
    const bad = snapshot(FIRST_MESSAGE_MICRO + 250_000, [78]);
    bad.asks[0][1] = "0.500000001";
    queue.push(bad, snapshot(FIRST_MESSAGE_MICRO + 250_000, [78]));
    const source = new BitstampLiveSource({ instrument: BTCUSD });
    source.start(() => {});
    const ws = FakeSocket.last!;
    ws.onopen!();
    ws.onmessage!({ data: orderMessage("order_created", 500, FIRST_MESSAGE_MICRO, 1) });
    await vi.advanceTimersByTimeAsync(10_000);
    source.stop();
    expect(fetched).toBe(2);
  });

  it("asks for a snapshot that stays malformed no faster than for one that fails", async () => {
    const bad = snapshot(FIRST_MESSAGE_MICRO + 250_000, [78]);
    bad.microtimestamp = "soon";
    queue.push(bad);
    const source = new BitstampLiveSource({ instrument: BTCUSD });
    source.start(() => {});
    const ws = FakeSocket.last!;
    ws.onopen!();
    ws.onmessage!({ data: orderMessage("order_created", 500, FIRST_MESSAGE_MICRO, 1) });
    await pass(ws, 59_000);
    source.stop();
    expect(fetched).toBe(30);
  });

  it("a broken chain discards the book and seeds again, once", async () => {
    const { source, ws, events, seeds } = await flowing();
    ws.onmessage!({ data: orderMessage("order_created", 501, FIRST_MESSAGE_MICRO + 300_000, 2) });
    expect(source.stats.gaps).toBe(0);
    // Message 3 never arrives.
    const before = events.length;
    ws.onmessage!({ data: orderMessage("order_created", 503, FIRST_MESSAGE_MICRO + 310_000, 4) });
    expect(events.slice(before)).toEqual([
      { type: "status", status: { phase: "reseeding", reason: "gap" } },
      { type: "status", status: { phase: "seeding" } },
    ]);
    ws.onmessage!({ data: orderMessage("order_created", 504, FIRST_MESSAGE_MICRO + 320_000, 5) });
    queue = [snapshot(FIRST_MESSAGE_MICRO + 400_000, [78])];
    await vi.advanceTimersByTimeAsync(5_000);
    expect({ gaps: source.stats.gaps, reseeds: source.stats.reseeds, seeds: seeds() }).toEqual({
      gaps: 1,
      reseeds: 1,
      seeds: 2,
    });
    source.stop();
  });

  it("an order message that does not parse is a gap", async () => {
    const { source, ws, seeds } = await flowing();
    const message = orderMessage("order_created", 501, FIRST_MESSAGE_MICRO + 300_000, 2);
    ws.onmessage!({ data: message.replaceAll("0.10000000", "0.100000001") });
    expect(source.stats.gaps).toBe(1);
    ws.onmessage!({ data: orderMessage("order_created", 502, FIRST_MESSAGE_MICRO + 320_000, 3) });
    queue = [snapshot(FIRST_MESSAGE_MICRO + 400_000, [78])];
    await vi.advanceTimersByTimeAsync(5_000);
    expect({ gaps: source.stats.gaps, seeds: seeds() }).toEqual({ gaps: 1, seeds: 2 });
    source.stop();
  });

  it("a stream of messages that do not parse does not ask for a book each time", async () => {
    const { source, ws } = await flowing();
    const before = fetched;
    for (let i = 0; i < 200; i++) {
      const message = orderMessage(
        "order_created",
        501 + i,
        FIRST_MESSAGE_MICRO + 300_000 + i * 1_000,
        2 + i,
      );
      ws.onmessage!({ data: message.replaceAll("0.10000000", "0.100000001") });
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(fetched - before).toBeLessThanOrEqual(11);
    source.stop();
  });

  it("asks for nothing while no socket is open, whatever calls for a reseed", async () => {
    const { source, ws } = await flowing();
    ws.onclose!();
    const before = fetched;
    const reseeds = source.stats.reseeds;
    source.reseed("divergence");
    await vi.advanceTimersByTimeAsync(60_000);
    expect({ asked: fetched - before, reseeds: source.stats.reseeds - reseeds }).toEqual({
      asked: 0,
      reseeds: 0,
    });
    source.stop();
  });

  it("a reseed replaces the retry that was waiting", async () => {
    const source = new BitstampLiveSource({ instrument: BTCUSD });
    // Nothing is buffered, so every answer is refused and asked for again.
    queue.push(snapshot(FIRST_MESSAGE_MICRO, [78]));
    source.start(() => {});
    FakeSocket.last!.onopen!();
    await vi.advanceTimersByTimeAsync(3_000);
    const alone = fetched;
    for (let i = 0; i < 5; i++) source.reseed("gap");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fetched - alone).toBeLessThanOrEqual(alone);
    source.stop();
  });

  it("refetches a snapshot that is older than the first buffered order message", async () => {
    // Order 77 was cancelled between the stale snapshot's moment and the
    // first message the socket delivered: no message will ever name it.
    queue.push(snapshot(FIRST_MESSAGE_MICRO - 700_681, [77, 78]));
    queue.push(snapshot(FIRST_MESSAGE_MICRO + 250_000, [78]));

    const events: SourceEvent[] = [];
    const source = new BitstampLiveSource({ instrument: BTCUSD });
    source.start((e) => events.push(e));
    const ws = FakeSocket.last!;
    ws.onopen!();
    ws.onmessage!({ data: orderMessage("order_created", 500, FIRST_MESSAGE_MICRO, 1) });
    ws.onmessage!({ data: orderMessage("order_created", 501, FIRST_MESSAGE_MICRO + 300_000, 2) });

    await vi.advanceTimersByTimeAsync(5_000);

    const seeds = events
      .filter((e) => e.type === "command" && e.cmd.kind === "seed")
      .map((e) => (e as { cmd: SeedCmd }).cmd);
    expect(seeds).toHaveLength(1);
    expect(seeds[0].orders.map((o) => o.id)).toEqual([1, 78]);
    expect(fetched).toBe(2);
    expect(source.stats.staleSnapshots).toBe(1);
    // The message older than the covering snapshot is dropped by the drain
    // rule; the one after it is applied on top of the seed.
    const rested = events
      .filter((e) => e.type === "command" && e.cmd.kind === "rest")
      .map((e) => (e as { cmd: { id: number } }).cmd.id);
    expect(rested).toEqual([501]);
    expect(events.at(-1)).toEqual({ type: "status", status: { phase: "flowing" } });
    source.stop();
  });

  it("seeds at once from a snapshot the buffer already covers", async () => {
    queue.push(snapshot(FIRST_MESSAGE_MICRO + 380_000, [78]));
    const events: SourceEvent[] = [];
    const source = new BitstampLiveSource({ instrument: BTCUSD });
    source.start((e) => events.push(e));
    const ws = FakeSocket.last!;
    ws.onopen!();
    ws.onmessage!({ data: orderMessage("order_created", 500, FIRST_MESSAGE_MICRO, 1) });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetched).toBe(1);
    expect(source.stats.staleSnapshots).toBe(0);
    expect(events.some((e) => e.type === "command" && e.cmd.kind === "seed")).toBe(true);
    source.stop();
  });

  it("does not seed while nothing has been buffered: an empty buffer proves no coverage", async () => {
    queue.push(snapshot(FIRST_MESSAGE_MICRO, [78]));
    const events: SourceEvent[] = [];
    const source = new BitstampLiveSource({ instrument: BTCUSD });
    source.start((e) => events.push(e));
    FakeSocket.last!.onopen!();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(events.some((e) => e.type === "command" && e.cmd.kind === "seed")).toBe(false);
    source.stop();
  });
});

describe("snapshotCoversStream", () => {
  it("needs the snapshot to fall in a later millisecond than the first buffered message", () => {
    // Stream stamps are whole milliseconds, so messages sharing the first
    // buffered message's millisecond may have gone by before the buffer began.
    expect(snapshotCoversStream(1_000_500, 999_000)).toBe(true);
    expect(snapshotCoversStream(1_000_000, 999_000)).toBe(true);
    expect(snapshotCoversStream(999_999, 999_000)).toBe(false);
    expect(snapshotCoversStream(999_000, 999_000)).toBe(false);
    expect(snapshotCoversStream(500_000, 999_000)).toBe(false);
    expect(snapshotCoversStream(1_000_500, null)).toBe(false);
  });
});
