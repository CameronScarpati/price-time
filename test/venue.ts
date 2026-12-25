import { Prng } from "../src/sources/synthetic/prng";
import type { RawOrderMessage, RawSnapshot } from "../src/sources/bitstamp/messages";

/**
 * A small venue that matches for real and says so the way Bitstamp does:
 * every order is announced at its own limit, each fill is reported by the
 * maker and by the taker, all in the millisecond the taker arrived in, and
 * several orders can share a millisecond. Its book after each step is known,
 * so a reconstruction can be compared with the venue itself.
 */

interface Resting {
  id: number;
  side: 0 | 1;
  tick: number;
  sats: number;
}

export interface VenueStep {
  /** Venue time of the step, whole milliseconds. */
  ms: number;
  messages: RawOrderMessage[];
  /** The venue's book after the step, best first, in queue order. */
  book: RawSnapshot;
}

const amount = (sats: number): string => (sats / 1e8).toFixed(8);
const price = (tick: number): string => (tick / 100).toFixed(2);
const MID = 6_395_000;

export function runVenue(seed: number, steps: number, startMs = 1_786_402_450_000): VenueStep[] {
  const prng = new Prng(seed);
  /** Queue order: a re-added order goes to the end. */
  let resting: Resting[] = [];
  let nextId = 1_000;
  let link = 0;
  let ms = startMs;
  const out: VenueStep[] = [];

  const queue = (side: 0 | 1): Resting[] =>
    resting.filter((o) => o.side === side).sort((a, b) => (side === 0 ? b.tick - a.tick : a.tick - b.tick));

  for (let i = 0; i < steps; i++) {
    if (prng.chance(0.4)) ms += prng.int(1, 40);
    const messages: RawOrderMessage[] = [];
    const say = (event: RawOrderMessage["event"], o: Resting, tick: number, traded: number): void => {
      messages.push({
        event,
        channel: "live_orders_btcusd",
        data: {
          id: o.id,
          id_str: String(o.id),
          order_type: o.side,
          order_subtype: 0,
          datetime: String(Math.floor(ms / 1000)),
          microtimestamp: String(ms * 1000),
          amount: o.sats / 1e8,
          amount_str: amount(o.sats),
          amount_traded: amount(traded),
          amount_at_create: amount(o.sats),
          price: tick / 100,
          price_str: price(tick),
          is_liquidation: false,
        },
        event_id: `v${++link}`,
        pre_event_id: `v${link - 1}`,
        order_source: "orderbook",
      });
    };

    const any = resting.length > 0 ? resting[prng.int(0, resting.length - 1)] : undefined;
    if (any !== undefined && prng.chance(0.3)) {
      resting = resting.filter((o) => o !== any);
      say("order_deleted", any, any.tick, 0);
    } else if (any !== undefined && any.sats > 2 && prng.chance(0.1)) {
      any.sats = Math.floor(any.sats / 2);
      say("order_changed", any, any.tick, 0);
    } else if (any !== undefined && prng.chance(0.08)) {
      // A new price that trades with nothing: away from the touch, and to
      // the back of the queue it joins.
      any.tick += (any.side === 0 ? -1 : 1) * prng.int(1, 3);
      resting = [...resting.filter((o) => o !== any), any];
      say("order_changed", any, any.tick, 0);
    } else {
      // An order arrives. One in three is priced through the touch.
      const side = prng.int(0, 1) as 0 | 1;
      const away = prng.chance(0.33) ? -prng.int(1, 5) : prng.int(1, 5);
      const order: Resting = {
        id: nextId++,
        side,
        tick: side === 0 ? MID - away : MID + away,
        sats: prng.int(1, 9) * 1_000_000,
      };
      say("order_created", order, order.tick, 0);
      for (const maker of queue(side === 0 ? 1 : 0)) {
        if (order.sats === 0 || (side === 0 ? maker.tick > order.tick : maker.tick < order.tick)) break;
        const fill = Math.min(maker.sats, order.sats);
        maker.sats -= fill;
        order.sats -= fill;
        say(maker.sats === 0 ? "order_deleted" : "order_changed", maker, maker.tick, fill);
        say(order.sats === 0 ? "order_deleted" : "order_changed", order, maker.tick, fill);
      }
      resting = resting.filter((o) => o.sats > 0);
      if (order.sats > 0) resting.push(order);
    }

    const rows = (side: 0 | 1): [string, string, string][] =>
      queue(side).map((o) => [price(o.tick), amount(o.sats), String(o.id)]);
    out.push({ ms, messages, book: { timestamp: "", microtimestamp: "", bids: rows(0), asks: rows(1) } });
  }
  return out;
}

/** The book after step `at`, stamped somewhere inside that step's own
 * millisecond, as a REST answer is. */
export function snapshotAfter(steps: readonly VenueStep[], at: number, fraction = 321): RawSnapshot {
  const { ms, book } = steps[at];
  return { ...book, timestamp: String(Math.floor(ms / 1000)), microtimestamp: String(ms * 1000 + fraction) };
}
