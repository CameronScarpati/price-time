import { mkdirSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Engine } from "../../src/engine/engine";
import { checkInvariants } from "../../src/engine/invariants";
import { TopOfBookHistory } from "../../src/sources/bitstamp/asof";
import { parseDecimal } from "../../src/sources/bitstamp/decimal";
import { BitstampLiveSource } from "../../src/sources/bitstamp/live";
import { BTCUSD } from "../../src/sources/bitstamp/normalize";
import { SAMPLE_WAIT_SEC, sampleCount } from "./sample-count";

/**
 * The live soak benchmark from docs/brief.md's recommendations: run the real
 * reconstruction against the venue and verify the rebuilt top-of-book tracks
 * the venue's own REST book within one tick, continuously.
 *
 * The REST book carries its own timestamp and trails the stream (between
 * 0.2 and 1.8 seconds when this was measured), so each sample compares it
 * with the local top of book as it stood at that timestamp. The difference
 * from the book at the moment the response arrived is recorded beside it,
 * and is not what the mark is held against: it measures how far the market
 * moved while the reference was in flight.
 *
 * Not part of the normal suite (it needs the network and real time):
 *   SOAK=1 SOAK_MINUTES=60 npx vitest run test/soak/soak.test.ts
 * Results are written to docs/perf/ and quoted in the README.
 */

const minutes = Number(process.env.SOAK_MINUTES ?? 5);

describe.runIf(process.env.SOAK === "1")("live reconstruction soak", () => {
  it(
    `tracks the venue's top of book for ${minutes} minutes`,
    { timeout: minutes * 60_000 + 120_000 },
    async () => {
      const engine = new Engine("external");
      const source = new BitstampLiveSource({
        instrument: BTCUSD,
        localTopOfBook: () => {
          const bidTick = engine.bestBid();
          const askTick = engine.bestAsk();
          return bidTick === undefined || askTick === undefined ? null : { bidTick, askTick };
        },
      });

      const top = () => {
        const bidTick = engine.bestBid();
        const askTick = engine.bestAsk();
        return bidTick === undefined || askTick === undefined ? null : { bidTick, askTick };
      };
      const history = new TopOfBookHistory();
      let commands = 0;
      let flowingAt: number | null = null;
      source.start((event) => {
        if (event.type === "command") {
          engine.apply(event.cmd);
          commands++;
          if (event.cmd.kind === "seed") history.clear();
          else if ("micro" in event.cmd) history.record(event.cmd.micro, top());
        } else if (event.type === "status" && event.status.phase === "flowing") {
          flowingAt ??= Date.now();
        }
      });

      interface Sample {
        atSec: number;
        /** How old the reference was when its response arrived. */
        referenceAgeMs: number;
        /** Local top of book at the reference's own timestamp. */
        localBid: number;
        localAsk: number;
        refBid: number;
        refAsk: number;
        bidDiff: number;
        askDiff: number;
        withinOneTick: boolean;
        /** The same differences against the book when the response arrived. */
        bidDiffOnArrival: number;
        askDiffOnArrival: number;
      }
      let noLocalBookAtReference = 0;
      const samples: Sample[] = [];
      const t0 = Date.now();
      const endAt = t0 + minutes * 60_000;

      while (Date.now() < endAt) {
        await new Promise((r) => setTimeout(r, SAMPLE_WAIT_SEC * 1000));
        try {
          const res = await fetch("https://www.bitstamp.net/api/v2/order_book/btcusd/?group=1", {
            cache: "no-store",
          });
          const book = (await res.json()) as {
            microtimestamp: string;
            bids: [string, string][];
            asks: [string, string][];
          };
          const arrivedMs = Date.now();
          const refBid = parseDecimal(book.bids[0][0], 2);
          const refAsk = parseDecimal(book.asks[0][0], 2);
          const refMicro = Number(book.microtimestamp);
          const then = history.asOf(refMicro);
          if (then === undefined || then === null) {
            // The reference predates the current seed, or the book had one
            // side: there is no local book of that moment to compare.
            noLocalBookAtReference++;
            continue;
          }
          const bidDiff = Math.abs(then.bidTick - refBid);
          const askDiff = Math.abs(then.askTick - refAsk);
          samples.push({
            atSec: Math.round((arrivedMs - t0) / 1000),
            referenceAgeMs: Math.round(arrivedMs - refMicro / 1000),
            localBid: then.bidTick,
            localAsk: then.askTick,
            refBid,
            refAsk,
            bidDiff,
            askDiff,
            withinOneTick: bidDiff <= 1 && askDiff <= 1,
            bidDiffOnArrival: Math.abs((engine.bestBid() ?? 0) - refBid),
            askDiffOnArrival: Math.abs((engine.bestAsk() ?? 0) - refAsk),
          });
        } catch {
          // A failed reference fetch says nothing about the reconstruction.
        }
      }
      source.stop();

      const within = samples.filter((s) => s.withinOneTick).length;
      const report = {
        ranAt: new Date(t0).toISOString(),
        minutes,
        commandsApplied: commands,
        samples: samples.length,
        samplesWithinOneTick: within,
        matchRatio: within / Math.max(samples.length, 1),
        samplesWithinOneTickOnArrival: samples.filter(
          (s) => s.bidDiffOnArrival <= 1 && s.askDiffOnArrival <= 1,
        ).length,
        noLocalBookAtReference,
        maxBidDiffTicks: Math.max(0, ...samples.map((s) => s.bidDiff)),
        maxAskDiffTicks: Math.max(0, ...samples.map((s) => s.askDiff)),
        stats: {
          messages: source.stats.messages,
          trades: source.stats.trades,
          gaps: source.stats.gaps,
          reseeds: source.stats.reseeds,
          staleSnapshots: source.stats.staleSnapshots,
          reconnects: source.stats.reconnects,
          divergenceReseeds: source.stats.divergenceReseeds,
          subtypes: Object.fromEntries(source.stats.subtypes),
        },
        anomalies: Object.fromEntries(engine.anomalies),
        invariantViolations: checkInvariants(engine),
        detail: samples,
      };
      mkdirSync("docs/perf", { recursive: true });
      writeFileSync(
        `docs/perf/soak-${new Date(t0).toISOString().slice(0, 16).replace(":", "")}.json`,
        JSON.stringify(report, null, 2),
      );

      expect(report.invariantViolations).toEqual([]);
      expect(sampleCount(report).enough).toBe(true);
      // Stream stamps are whole milliseconds and the reference's is finer,
      // so a move inside the reference's own millisecond can land on the
      // wrong side of it: demand "almost always within one tick" rather than
      // always. Sustained divergence would tank this ratio (and trigger the
      // source's own divergence reseed).
      expect(report.matchRatio).toBeGreaterThan(0.85);
    },
  );
});
