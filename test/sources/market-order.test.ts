import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Engine } from "../../src/engine/engine";
import { NIL } from "../../src/engine/store";
import { Side, type EngineEvent } from "../../src/engine/types";
import { parseDecimal } from "../../src/sources/bitstamp/decimal";
import { isOrderMessage, type RawOrderMessage } from "../../src/sources/bitstamp/messages";
import { BTCUSD, normalizeOrderMessage } from "../../src/sources/bitstamp/normalize";
import { parseCapture } from "../../src/sources/replay/format";
import { ReplaySource } from "../../src/sources/replay/player";

/**
 * A market order on Bitstamp's order stream, as recorded in the bundled
 * session (order 2038036540133378, a buy):
 *
 *   order_created  price 999999999.00    amount 0           traded 0
 *   order_changed  price 63939.00        amount 3.50071525  traded 0.13758000
 *   ...sixteen more reports, each at the price of that fill...
 *   order_changed  price 63944.99        amount 0           traded 0.95649522
 *   order_deleted  price 63941.91523761  amount 0           traded 0
 *
 * all inside one venue millisecond. It never rests: the announcement carries
 * a placeholder price and nothing to rest, the reports are the taker's side
 * of fills the makers print, and the deletion (at the order's average fill
 * price) only says the step is over. None of that is a disagreement with the
 * local book, a resting order, or a cancel.
 */

const MICRO = "1786402489338000";
const MARKET_ID = 2038036540133378;

function message(
  event: RawOrderMessage["event"],
  price: string,
  amount: string,
  traded: string,
  id = MARKET_ID,
  orderType: 0 | 1 = 0,
): RawOrderMessage {
  return {
    event,
    channel: "live_orders_btcusd",
    data: {
      id,
      id_str: String(id),
      order_type: orderType,
      order_subtype: 1,
      datetime: "1786402489",
      microtimestamp: MICRO,
      amount: Number(amount),
      amount_str: amount,
      amount_traded: traded,
      amount_at_create: "3.63829525",
      price: Number(price),
      price_str: price,
      is_liquidation: false,
    },
    event_id: "b",
    pre_event_id: "a",
    order_source: "orderbook",
  };
}

function seededEngine(): Engine {
  const engine = new Engine("external");
  engine.apply({
    kind: "seed",
    orders: [
      { id: 1, side: Side.Bid, tick: 6393800, sats: 100_000_000, micro: 1 },
      { id: 2, side: Side.Ask, tick: 6393900, sats: 13_758_000, micro: 1 },
      { id: 3, side: Side.Ask, tick: 6394499, sats: 95_649_522, micro: 1 },
    ],
  });
  return engine;
}

const kinds = (events: EngineEvent[]) => events.map((e) => (e.kind === "anomaly" ? e.anomaly : e.kind));

describe("a venue market order through the external engine", () => {
  it("its announcement is an arrival with nothing to rest, and no anomaly", () => {
    const engine = seededEngine();
    const events = engine.apply(
      normalizeOrderMessage(message("order_created", "999999999.00", "0", "0"), BTCUSD),
    );
    expect(kinds(events)).toEqual([]);
    expect(engine.unexpectedAnomalyCount()).toBe(0);
    expect(engine.store.slotOf(MARKET_ID)).toBe(NIL);
  });

  it("its fill reports take from the taker without resting it anywhere", () => {
    const engine = seededEngine();
    engine.apply(normalizeOrderMessage(message("order_created", "999999999.00", "0", "0"), BTCUSD));
    const first = engine.apply(
      normalizeOrderMessage(message("order_changed", "63939.00", "3.50071525", "0.13758000"), BTCUSD),
    );
    expect(first).toMatchObject([
      {
        kind: "taken",
        id: MARKET_ID,
        side: Side.Bid,
        tick: 6393900,
        sats: 13_758_000,
        remaining: 350_071_525,
      },
    ]);
    // Nothing was adopted into the book: the best bid is still the seeded one.
    expect(engine.store.slotOf(MARKET_ID)).toBe(NIL);
    expect(engine.bestBid()).toBe(6393800);
    expect(engine.anomalies.size).toBe(0);

    // The maker's own report of the same fill is the print.
    const maker = engine.apply(
      normalizeOrderMessage(message("order_deleted", "63939.00", "0", "0.13758000", 2, 1), BTCUSD),
    );
    expect(maker).toMatchObject([
      { kind: "trade", makerId: 2, aggressor: Side.Bid, tick: 6393900, sats: 13_758_000 },
    ]);
  });

  it("its deletion ends the step: not a cancel, not an unknown order", () => {
    const engine = seededEngine();
    const all: EngineEvent[] = [];
    for (const m of [
      message("order_created", "999999999.00", "0", "0"),
      message("order_changed", "63939.00", "3.50071525", "0.13758000"),
      message("order_changed", "63944.99", "0", "0.95649522"),
      message("order_deleted", "63941.91523761", "0", "0"),
    ]) {
      all.push(...engine.apply(normalizeOrderMessage(m, BTCUSD)));
    }
    expect(kinds(all)).toEqual(["taken", "taken"]);
    expect(engine.anomalies.size).toBe(0);
  });

  it("a market order announced with its size rests at the placeholder for its step only", () => {
    // The other recorded form (order 2082605050929152, subtype 2): the
    // announcement carries the size, and the deletion carries the last fill
    // at that fill's price. It reads like a limit order whose limit is the
    // placeholder, and the taker's-report rule already covers it.
    const id = 2082605050929152;
    const engine = seededEngine();
    const all: EngineEvent[] = [];
    for (const m of [
      message("order_created", "999999999.00", "0.57560000", "0", id),
      message("order_changed", "63939.00", "0.43802000", "0.13758000", id),
      message("order_deleted", "63944.99", "0", "0.43802000", id),
    ]) {
      all.push(...engine.apply(normalizeOrderMessage(m, BTCUSD)));
    }
    expect(kinds(all)).toEqual(["rested", "taken", "taken"]);
    expect(engine.anomalies.size).toBe(0);
    expect(engine.store.slotOf(id)).toBe(NIL);
    expect(engine.bestBid()).toBe(6393800);
  });

  describe("a market sell, announced with its size at price 0.00", () => {
    const SELL = 2082607786283009;
    const sell = (event: RawOrderMessage["event"], price: string, amount: string, traded: string) =>
      message(event, price, amount, traded, SELL, 1);

    it("its announcement is an arrival that cannot rest, and no anomaly", () => {
      const engine = seededEngine();
      const events = engine.apply(
        normalizeOrderMessage(sell("order_created", "0.00", "1.10042093", "0"), BTCUSD),
      );
      expect(kinds(events)).toEqual([]);
      expect(engine.anomalies.size).toBe(0);
      expect(engine.store.slotOf(SELL)).toBe(NIL);
    });

    it("its reports take from the taker and never put an ask at the bid", () => {
      const engine = seededEngine();
      const all: EngineEvent[] = [];
      for (const m of [
        sell("order_created", "0.00", "1.10042093", "0"),
        sell("order_changed", "63938.00", "0.60042093", "0.50000000"),
      ]) {
        all.push(...engine.apply(normalizeOrderMessage(m, BTCUSD)));
      }
      expect(all).toMatchObject([
        { kind: "taken", id: SELL, side: Side.Ask, tick: 6393800, sats: 50_000_000, remaining: 60_042_093 },
      ]);
      expect(engine.store.slotOf(SELL)).toBe(NIL);
      expect(engine.bestAsk()).toBe(6393900);
      expect(engine.anomalies.size).toBe(0);
    });

    it("a deletion that carries the last fill ends the step as a fill", () => {
      const engine = seededEngine();
      const all: EngineEvent[] = [];
      for (const m of [
        sell("order_created", "0.00", "1.10042093", "0"),
        sell("order_changed", "63938.00", "0.60042093", "0.50000000"),
        sell("order_deleted", "63938.00", "0", "0.60042093"),
      ]) {
        all.push(...engine.apply(normalizeOrderMessage(m, BTCUSD)));
      }
      expect(all).toMatchObject([
        { kind: "taken", sats: 50_000_000, remaining: 60_042_093 },
        { kind: "taken", id: SELL, side: Side.Ask, sats: 60_042_093, remaining: 0 },
      ]);
      expect(engine.anomalies.size).toBe(0);
    });

    it("filled by one maker, it is announced and deleted with no report between", () => {
      const engine = seededEngine();
      const all: EngineEvent[] = [];
      for (const m of [
        sell("order_created", "0.00", "0.25000000", "0"),
        sell("order_deleted", "63938.00", "0", "0.25000000"),
      ]) {
        all.push(...engine.apply(normalizeOrderMessage(m, BTCUSD)));
      }
      expect(all).toMatchObject([
        { kind: "taken", id: SELL, side: Side.Ask, sats: 25_000_000, remaining: 0 },
      ]);
      expect(engine.anomalies.size).toBe(0);
    });

    it("a price of 0.00 on a buy is still a value the book cannot hold", () => {
      const engine = seededEngine();
      const events = engine.apply(
        normalizeOrderMessage(message("order_created", "0.00", "1.00000000", "0", 77), BTCUSD),
      );
      expect(kinds(events)).toEqual(["invalid-external-value"]);
    });
  });

  it("a remainder the venue drops with the deletion is unfilled, not canceled", () => {
    const engine = seededEngine();
    const all: EngineEvent[] = [];
    for (const m of [
      message("order_created", "999999999.00", "0", "0"),
      message("order_changed", "63939.00", "3.50071525", "0.13758000"),
      message("order_deleted", "63939.00", "0", "0"),
    ]) {
      all.push(...engine.apply(normalizeOrderMessage(m, BTCUSD)));
    }
    expect(kinds(all)).toEqual(["taken", "unfilled"]);
    expect(all[1]).toMatchObject({ kind: "unfilled", id: MARKET_ID, side: Side.Bid, sats: 350_071_525 });
    expect(engine.anomalies.size).toBe(0);
  });

  it("the next arrival ends a market order's step", () => {
    const engine = seededEngine();
    engine.apply(normalizeOrderMessage(message("order_created", "999999999.00", "0", "0"), BTCUSD));
    engine.apply({
      kind: "rest",
      id: 9,
      side: Side.Bid,
      tick: 6393700,
      sats: 1_000,
      micro: Number(MICRO) + 1000,
    });
    // A report for the old id is now a report about an order we do not hold.
    const late = engine.apply(
      normalizeOrderMessage(message("order_changed", "63939.00", "3.50071525", "0.13758000"), BTCUSD),
    );
    expect(kinds(late)).toContain("reduce-unknown-order");
  });

  it("an announcement with a quantity that is not a quantity is still counted", () => {
    const engine = seededEngine();
    const events = engine.apply({
      kind: "rest",
      id: 9,
      side: Side.Bid,
      tick: 6393700,
      sats: -5,
      micro: 5,
    });
    expect(kinds(events)).toEqual(["invalid-external-value"]);
  });

  it("the bundled session's market order raises nothing and never rests", () => {
    const records = parseCapture(
      gunzipSync(
        readFileSync(fileURLToPath(new URL("../../public/replay/session.jsonl.gz", import.meta.url))),
      ).toString("utf8"),
    );
    const engine = new Engine("external");
    const forMarketOrder: EngineEvent[] = [];
    new ReplaySource(records, BTCUSD, Infinity).start((event) => {
      if (event.type !== "command") return;
      const events = engine.apply(event.cmd);
      if ("id" in event.cmd && event.cmd.id === MARKET_ID) forMarketOrder.push(...events);
    });
    expect(engine.anomalies.get("invalid-external-value") ?? 0).toBe(0);
    expect(engine.anomalies.get("reduce-unknown-order") ?? 0).toBe(0);
    expect(engine.unexpectedAnomalyCount()).toBe(0);
    // Eighteen fill reports, and nothing else: no rest, no cancel, no anomaly.
    expect(kinds(forMarketOrder)).toEqual(Array.from({ length: 18 }).fill("taken"));
    const taken = forMarketOrder.reduce((sum, e) => sum + (e.kind === "taken" ? e.sats : 0), 0);
    // The sum of amount_traded over the venue's eighteen reports.
    expect(taken).toBe(363_812_937);
  });

  it("the off-grid price on its deletion is its volume-weighted average fill price", () => {
    const records = parseCapture(
      gunzipSync(
        readFileSync(fileURLToPath(new URL("../../public/replay/session.jsonl.gz", import.meta.url))),
      ).toString("utf8"),
    );
    let notional = 0n;
    let traded = 0n;
    let deletionPrice = "";
    for (const record of records) {
      if (record.type !== "msg" || !isOrderMessage(record.data)) continue;
      const d = record.data.data;
      if (d.id !== MARKET_ID) continue;
      if (record.data.event === "order_changed") {
        const sats = BigInt(parseDecimal(d.amount_traded, BTCUSD.amountDecimals));
        notional += sats * BigInt(parseDecimal(d.price_str, BTCUSD.priceDecimals));
        traded += sats;
      } else if (record.data.event === "order_deleted") {
        deletionPrice = d.price_str;
        expect(d.amount_traded).toBe("0");
      }
    }
    expect(deletionPrice).toBe("63941.91523761");
    // Cents times 1e8, truncated to the venue's eight decimals of a dollar.
    const averageE8 = (notional * 1_000_000n) / traded;
    expect(averageE8).toBe(6_394_191_523_761n);
  });
});
