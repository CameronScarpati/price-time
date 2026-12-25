import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Engine } from "../../src/engine/engine";
import type { SeedCmd } from "../../src/engine/types";
import type { RawOrderMessage, RawSnapshot } from "../../src/sources/bitstamp/messages";
import { BTCUSD } from "../../src/sources/bitstamp/normalize";
import { parseCapture, type CaptureRecord } from "../../src/sources/replay/format";
import { ReplaySource, ordersLostBeforeStream } from "../../src/sources/replay/player";

/**
 * A capture whose snapshot is older than its first order message has a hole
 * at its head: whatever was cancelled between the two is in the snapshot,
 * and the recording holds no message that removes it. A live source would
 * fetch a fresher snapshot; a recording cannot. What a recording does have
 * is its own closing snapshot, and an order that no message names and the
 * venue no longer holds at the close left the venue's book where the
 * recording could not see it. Seeding it would rest it for the whole replay.
 */

function load(path: string): CaptureRecord[] {
  return parseCapture(
    gunzipSync(readFileSync(fileURLToPath(new URL(path, import.meta.url)))).toString("utf8"),
  );
}

function snapshot(micro: number, asks: number[]): RawSnapshot {
  return {
    timestamp: String(Math.floor(micro / 1e6)),
    microtimestamp: String(micro),
    bids: [["100.00", "1.00000000", "1"]],
    asks: asks.map((id) => [`${100 + id}.00`, "1.00000000", String(id)]),
  };
}

function deletion(id: number, micro: number, n: number): RawOrderMessage {
  return {
    event: "order_deleted",
    channel: "live_orders_btcusd",
    data: {
      id,
      id_str: String(id),
      order_type: 1,
      order_subtype: 5,
      datetime: String(Math.floor(micro / 1e6)),
      microtimestamp: String(micro),
      amount: 1,
      amount_str: "1.00000000",
      amount_traded: "0",
      amount_at_create: "1.00000000",
      price: 100 + id,
      price_str: `${100 + id}.00`,
      is_liquidation: false,
    },
    event_id: `e${n}`,
    pre_event_id: `e${n - 1}`,
    order_source: "orderbook",
  };
}

function seedOf(records: CaptureRecord[]): number[] {
  let seed: SeedCmd | null = null;
  new ReplaySource(records, BTCUSD, Infinity).start((event) => {
    if (event.type === "command" && event.cmd.kind === "seed") seed = event.cmd;
  });
  return (seed as SeedCmd | null)!.orders.map((o) => o.id);
}

const T = 1_786_402_450_097_000;

describe("replay seeding from a snapshot the recording does not cover", () => {
  // Order 5: named by no message, gone at the close. Order 6: named by no
  // message, still there at the close. Order 7: removed by a message.
  const uncovered: CaptureRecord[] = [
    { type: "meta", pair: "btcusd", startedAtMs: 0, plannedSeconds: 1 },
    { type: "msg", at: 1, data: deletion(900, T, 1) },
    { type: "snapshot", at: 2, data: snapshot(T - 700_681, [5, 6, 7]) },
    { type: "msg", at: 3, data: deletion(7, T + 5_000, 2) },
    { type: "closing_snapshot", at: 4, data: snapshot(T + 90_000, [6]) },
  ];

  it("leaves out an order no message names and the closing snapshot no longer holds", () => {
    expect([...ordersLostBeforeStream(uncovered)]).toEqual([5]);
    expect(seedOf(uncovered)).toEqual([1, 6, 7]);
  });

  it("seeds a covered snapshot whole", () => {
    const covered = uncovered.map((r) =>
      r.type === "snapshot" ? { ...r, data: snapshot(T + 1_000, [5, 6, 7]) } : r,
    );
    expect(ordersLostBeforeStream(covered).size).toBe(0);
    expect(seedOf(covered)).toEqual([1, 5, 6, 7]);
  });

  it("seeds the snapshot whole when the recording has no closing snapshot to ask", () => {
    const open = uncovered.filter((r) => r.type !== "closing_snapshot");
    expect(ordersLostBeforeStream(open).size).toBe(0);
    expect(seedOf(open)).toEqual([1, 5, 6, 7]);
  });
});

describe("recorded sessions", () => {
  function longestCrossing(records: CaptureRecord[]) {
    const engine = new Engine("external");
    let crossedSince: number | null = null;
    let longestMicro = 0;
    let crossedCommands = 0;
    let commands = 0;
    new ReplaySource(records, BTCUSD, Infinity).start((event) => {
      if (event.type !== "command") return;
      engine.apply(event.cmd);
      if (event.cmd.kind === "seed") return;
      commands++;
      const micro = "micro" in event.cmd ? event.cmd.micro : 0;
      const bid = engine.bestBid();
      const ask = engine.bestAsk();
      if (bid !== undefined && ask !== undefined && bid >= ask) {
        crossedCommands++;
        crossedSince ??= micro;
        longestMicro = Math.max(longestMicro, micro - crossedSince);
      } else {
        crossedSince = null;
      }
    });
    return { engine, commands, crossedCommands, longestMs: longestMicro / 1000 };
  }

  it("the bundled session never stays crossed past the venue millisecond it crossed in", () => {
    const records = load("../../public/replay/session.jsonl.gz");
    // Its snapshot is older than its first message: the case under test.
    expect(ordersLostBeforeStream(records).size).toBe(5);
    const run = longestCrossing(records);
    // A taker rests across the book for the length of its own matching
    // step, which the venue stamps with one time. Anything longer is an
    // order the venue no longer had.
    expect(run.longestMs).toBe(0);
    expect(run.crossedCommands / run.commands).toBeLessThan(0.1);
    const bid = run.engine.bestBid()!;
    const ask = run.engine.bestAsk()!;
    expect(bid).toBeLessThan(ask);
  });

  it("the 120s golden capture is covered, and is seeded whole", () => {
    const records = load("../fixtures/btcusd-120s.jsonl.gz");
    expect(ordersLostBeforeStream(records).size).toBe(0);
    expect(longestCrossing(records).longestMs).toBe(0);
  });
});
