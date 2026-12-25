import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Engine } from "../../src/engine/engine";
import { BitstampLiveSource } from "../../src/sources/bitstamp/live";
import { BTCUSD } from "../../src/sources/bitstamp/normalize";

/**
 * The divergence guard compares the local top of book with the venue's REST
 * book. That book is not the venue's book at the moment it arrives: it
 * carries its own timestamp, and live it was between 0.2 and 1.8 seconds
 * old. In a moving market the top of book has changed since, so a local book
 * that is exactly right disagrees with the reference most of the time, and
 * two such disagreements throw a correct book away.
 *
 * The comparison is only meaningful at one moment: the reference's own. The
 * guard therefore holds the local top of book as it stood after each recent
 * message, and compares the reference with the one that stood at the
 * reference's timestamp. A reference from before anything it holds is no
 * evidence either way.
 */

class FakeSocket {
  static last: FakeSocket | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((m: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.last = this;
  }
  send(): void {}
  close(): void {}
}

/** Time passes on a socket that still has something to say. */
async function pass(ws: FakeSocket, ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 1_000) {
    ws.onmessage?.({ data: '{"event":"bts:heartbeat"}' });
    await vi.advanceTimersByTimeAsync(Math.min(left, 1_000));
  }
}

const T0 = 1_786_402_450_097_000;
const SEC = 1_000_000;
let n = 0;

function created(id: number, micro: number, price: string): string {
  n++;
  return JSON.stringify({
    event: "order_created",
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
      price: Number(price),
      price_str: price,
      is_liquidation: false,
    },
    event_id: `e${n}`,
    pre_event_id: `e${n - 1}`,
    order_source: "orderbook",
  });
}

const snapshot = {
  timestamp: String(Math.floor(T0 / 1e6)),
  microtimestamp: String(T0 + 100_000),
  bids: [["63900.00", "1.00000000", "1"]],
  asks: [["63950.00", "0.50000000", "2"]],
};

function reference(micro: number, ask: string) {
  return {
    timestamp: String(Math.floor(micro / 1e6)),
    microtimestamp: String(micro),
    bids: [["63900.00", "1.00000000"]],
    asks: [[ask, "0.50000000"]],
  };
}

describe("the divergence guard compares at the reference's own moment", () => {
  let references: object[];
  let engine: Engine;
  let source: BitstampLiveSource;
  let ws: FakeSocket;

  beforeEach(async () => {
    vi.useFakeTimers();
    n = 0;
    references = [];
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("fetch", async (url: string) => {
      const body = url.includes("group=2") ? snapshot : references.shift();
      return { ok: body !== undefined, status: body === undefined ? 503 : 200, json: async () => body };
    });
    engine = new Engine("external");
    source = new BitstampLiveSource({
      instrument: BTCUSD,
      localTopOfBook: () => {
        const bidTick = engine.bestBid();
        const askTick = engine.bestAsk();
        return bidTick === undefined || askTick === undefined ? null : { bidTick, askTick };
      },
    });
    source.start((event) => {
      if (event.type === "command") engine.apply(event.cmd);
    });
    ws = FakeSocket.last!;
    ws.onopen!();
    ws.onmessage!({ data: created(500, T0, "64000.00") });
    await vi.advanceTimersByTimeAsync(0);
    expect(engine.bestAsk()).toBe(6395000);
  });

  afterEach(() => {
    source.stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("a correct book is kept when each reference predates the latest move", async () => {
    // The ask improves just before each check; each reference is a second
    // older than that and still shows the ask as it stood then.
    await pass(ws, 29_000);
    ws.onmessage!({ data: created(600, T0 + 29 * SEC, "63940.00") });
    references.push(reference(T0 + 28 * SEC, "63950.00"));
    await pass(ws, 30_000);
    ws.onmessage!({ data: created(601, T0 + 59 * SEC, "63930.00") });
    references.push(reference(T0 + 58 * SEC, "63940.00"));
    await pass(ws, 2_000);

    expect(source.stats.divergenceReseeds).toBe(0);
    expect(engine.bestAsk()).toBe(6393000);
  });

  it("a book that disagrees with the reference at its own moment is still thrown away", async () => {
    await pass(ws, 29_000);
    ws.onmessage!({ data: created(600, T0 + 29 * SEC, "63940.00") });
    // The venue's book a second after that message shows an ask the local
    // book does not have, twice running.
    references.push(reference(T0 + 30 * SEC, "63935.00"));
    await pass(ws, 30_000);
    references.push(reference(T0 + 60 * SEC, "63935.00"));
    await pass(ws, 6_000);

    expect(source.stats.divergenceReseeds).toBe(1);
  });

  it("a late stream is waited for before it is judged", async () => {
    // The ask improves at each check, and the message that says so arrives a
    // second and a half after the reference that already shows it.
    for (const [i, ask] of ["63940.00", "63930.00"].entries()) {
      references.push(reference(T0 + (30 * i + 30) * SEC, ask));
      await pass(ws, i === 0 ? 30_000 : 28_500);
      await pass(ws, 1_500);
      ws.onmessage!({ data: created(600 + i, T0 + (30 * i + 30) * SEC, ask) });
    }
    await pass(ws, 6_000);
    expect(references).toHaveLength(0);
    expect(source.stats.divergenceReseeds).toBe(0);
  });

  it("a reference from before the seed is no evidence, in either direction", async () => {
    await pass(ws, 29_000);
    references.push(reference(T0 - 5 * SEC, "63000.00"));
    await pass(ws, 30_000);
    references.push(reference(T0 - 5 * SEC, "63000.00"));
    await pass(ws, 2_000);

    expect(source.stats.divergenceReseeds).toBe(0);
  });
});
