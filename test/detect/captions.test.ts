import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { Detectors, type BookGlance } from "../../src/detect/detectors";
import { Side, type EngineEvent } from "../../src/engine/types";
import { closeRig, openRig } from "../harness";

/** Captions state facts about the market, so each number and each "usual"
 * in them has to be one. */

afterEach(closeRig);

const FRAME_MS = 16;

describe("cancel-storm caption", () => {
  const quiet: BookGlance = {
    midTick: 6_394_000, spreadTicks: 2,
    bidDepthNearSats: 100_000_000, askDepthNearSats: 100_000_000, lastTradeTick: null,
  };
  const cancel: EngineEvent = { kind: "canceled", id: 1, side: Side.Bid, tick: 1, sats: 1, aheadSats: 0, seq: 1 };

  /** Forty seconds of 10 cancels a second, then twenty at another pace. */
  function pulledAt(thenPerSec: number): string[] {
    const detectors = new Detectors();
    const storms = new Set<string>();
    for (let t = 0; t < 60_000; t += 10) {
      const everyMs = 1000 / (t < 40_000 ? 10 : thenPerSec);
      if (t % everyMs === 0) detectors.observe([cancel], t);
      if (t % 20 === 0) detectors.glance(quiet, t);
      const text = detectors.currentCaption()?.text;
      if (text?.includes("quotes pulled")) storms.add(text);
    }
    return [...storms];
  }

  it("says nothing of a pace that holds", () => {
    expect(pulledAt(10)).toEqual([]);
  });

  it("names a burst against the pace this market held before it", () => {
    const [storm] = pulledAt(100);
    expect(storm).toMatch(/^\d+ quotes pulled in 10s: 3× the usual pace$/);
  });

  /** The recorded session, a frame every 16 ms. */
  it("does not call the recorded session's ordinary flow a storm", async () => {
    const rig = openRig();
    rig.venue.capture = gunzipSync(
      readFileSync(fileURLToPath(new URL("../fixtures/btcusd-120s.jsonl.gz", import.meta.url))),
    ).toString("utf8");
    rig.pipeline.start("replay", 1, "capture.jsonl");
    const { detectors } = rig.pipeline as unknown as { detectors: { cancelTimes: number[] } };
    const storms = new Set<string>();
    let most = 0;
    for (let t = 0; t < 60_000; t += FRAME_MS) {
      await rig.idle(FRAME_MS);
      const text = rig.frame().caption?.text;
      if (text?.includes("quotes pulled")) storms.add(text);
      most = Math.max(most, detectors.cancelTimes.length);
    }
    expect(rig.mode).toBe("replay");
    // Busy enough that only the baseline keeps the caption back.
    expect(most).toBeGreaterThan(120);
    expect([...storms]).toEqual([]);
  });
});

describe("sweep caption", () => {
  const START_MS = 1_000;
  const SPAN_MS = 100;
  const book: BookGlance = {
    midTick: 6_394_000, spreadTicks: 2,
    bidDepthNearSats: 100_000_000, askDepthNearSats: 100_000_000, lastTradeTick: null,
  };
  const trade = (tick: number, aggressor: Side): EngineEvent => ({
    kind: "trade", makerId: tick, takerId: null, aggressor, tick,
    sats: 10_000_000, makerRemaining: 0, liquidation: false, seq: tick,
  });

  /** Three levels bought over 100 ms. The sweep ends at once if a sell
   * follows its last trade, and otherwise when its window runs out. */
  function sweep(sellFollows: boolean): string | undefined {
    const detectors = new Detectors();
    detectors.observe([trade(6_394_001, Side.Bid)], START_MS);
    detectors.observe([trade(6_394_002, Side.Bid)], START_MS + SPAN_MS / 2);
    detectors.observe([trade(6_394_003, Side.Bid)], START_MS + SPAN_MS);
    if (sellFollows) detectors.observe([trade(6_393_999, Side.Ask)], START_MS + SPAN_MS);
    for (let t = START_MS + SPAN_MS; t < START_MS + 1_000; t += FRAME_MS) detectors.glance(book, t);
    return detectors.currentCaption()?.text;
  }

  const CORRECT = "a buy just swept 3 levels: 0.3 BTC in 100ms";

  it("control: a sweep ended by the next trade reports its own span", () => {
    expect(sweep(true)).toBe(CORRECT);
  });

  // src/detect/detectors.ts:107: the duration runs to the moment the 400 ms window was closed, not to the sweep's last trade.
  it.fails("reports the span from the first trade to the last", () => {
    expect(sweep(false)).toBe(CORRECT);
  });
});
