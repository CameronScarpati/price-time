import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Engine } from "../../src/engine/engine";
import { NIL } from "../../src/engine/store";
import { Side, type EngineEvent } from "../../src/engine/types";
import type { RawOrderMessage } from "../../src/sources/bitstamp/messages";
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
      id, id_str: String(id), order_type: orderType, order_subtype: 1,
      datetime: "1786402489", microtimestamp: MICRO,
      amount: Number(amount), amount_str: amount, amount_traded: traded,
      amount_at_create: "3.63829525", price: Number(price), price_str: price,
      is_liquidation: false,
    },
    event_id: "b", pre_event_id: "a", order_source: "orderbook",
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

  it("an announcement with a quantity that is not a quantity is still counted", () => {
    const engine = seededEngine();
    const events = engine.apply({
      kind: "rest", id: 9, side: Side.Bid, tick: 6393700, sats: -5, micro: 5,
    });
    expect(kinds(events)).toEqual(["invalid-external-value"]);
  });
});
