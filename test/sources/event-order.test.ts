import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseCapture } from "../../src/sources/replay/format";

/**
 * The order in which Bitstamp's order stream tells the story of one match,
 * as recorded. For every trade print whose two fill reports are in the
 * capture:
 *
 *   1. order_created announces the incoming order (the taker);
 *   2. the taker's own report of the fill follows;
 *   3. the maker's report of the same fill follows that.
 *
 * So an aggressor is always announced before it trades, whether or not any
 * of it is left to rest afterwards, and the taker's report of a fill reaches
 * the engine before the maker's. The engine's fill attribution leans on
 * both. The print itself travels on another channel and can land anywhere
 * around these three, so it is not part of the order pinned here.
 */

interface Row {
  index: number;
  event: string;
  id: number;
  traded: string;
  micro: string;
}

function load(path: string) {
  return parseCapture(
    gunzipSync(readFileSync(fileURLToPath(new URL(path, import.meta.url)))).toString("utf8"),
  );
}

const captures = [
  { name: "the bundled replay session", path: "../../public/replay/session.jsonl.gz", atLeast: 200 },
  { name: "the 120s golden capture", path: "../fixtures/btcusd-120s.jsonl.gz", atLeast: 40 },
];

describe("the order of one match on the venue's order stream", () => {
  for (const capture of captures) {
    it(`${capture.name}: created, then the taker's report, then the maker's`, () => {
      const byId = new Map<number, Row[]>();
      const prints: { buy: number; sell: number; buyAggressor: boolean; amount: string; micro: string }[] =
        [];
      let index = 0;
      for (const record of load(capture.path)) {
        if (record.type !== "msg") continue;
        index++;
        const m = record.data as unknown as { event: string; data: Record<string, unknown> };
        if (m.event === "trade") {
          prints.push({
            buy: Number(m.data.buy_order_id),
            sell: Number(m.data.sell_order_id),
            buyAggressor: m.data.type === 0,
            amount: String(m.data.amount_str),
            micro: String(m.data.microtimestamp),
          });
        } else if (m.event.startsWith("order_")) {
          const id = Number(m.data.id);
          const rows = byId.get(id) ?? [];
          rows.push({
            index,
            event: m.event,
            id,
            traded: String(m.data.amount_traded),
            micro: String(m.data.microtimestamp),
          });
          byId.set(id, rows);
        }
      }

      const used = new Set<Row>();
      const report = (id: number, amount: string, micro: string): Row | undefined => {
        const row = (byId.get(id) ?? []).find(
          (r) => r.event !== "order_created" && r.traded === amount && r.micro === micro && !used.has(r),
        );
        if (row !== undefined) used.add(row);
        return row;
      };

      let joined = 0;
      let outOfOrder = 0;
      let unannounced = 0;
      for (const p of prints) {
        const buy = report(p.buy, p.amount, p.micro);
        const sell = report(p.sell, p.amount, p.micro);
        if (buy === undefined || sell === undefined) continue; // a fill at the capture's edge
        joined++;
        const takerId = p.buyAggressor ? p.buy : p.sell;
        const taker = p.buyAggressor ? buy : sell;
        const maker = p.buyAggressor ? sell : buy;
        const created = (byId.get(takerId) ?? []).find((r) => r.event === "order_created");
        if (created === undefined) unannounced++;
        else if (!(created.index < taker.index && taker.index < maker.index)) outOfOrder++;
      }

      expect(joined).toBeGreaterThanOrEqual(capture.atLeast);
      expect({ unannounced, outOfOrder }).toEqual({ unannounced: 0, outOfOrder: 0 });
    });
  }
});
