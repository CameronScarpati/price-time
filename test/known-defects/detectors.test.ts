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

describe("cancel-storm caption on ordinary flow", () => {
  /** The recording averages about 377 deletions per ten seconds. */
  const RECORDED_CANCELS_PER_SEC = 37.7;

  /** The first ten seconds of the recorded session, a frame every 16 ms. */
  async function firstSeconds(baselinePerSec?: number) {
    const rig = openRig();
    rig.venue.capture = gunzipSync(
      readFileSync(fileURLToPath(new URL("../fixtures/btcusd-120s.jsonl.gz", import.meta.url))),
    ).toString("utf8");
    const detectors = (rig.pipeline as unknown as {
      detectors: { cancelBaselinePerSec: number; cancelTimes: number[] };
    }).detectors;
    if (baselinePerSec !== undefined) detectors.cancelBaselinePerSec = baselinePerSec;
    rig.pipeline.start("replay", 1, "capture.jsonl");
    const storms = new Set<string>();
    for (let t = 0; t < 10_000; t += FRAME_MS) {
      await rig.idle(FRAME_MS);
      const text = rig.frame().caption?.text;
      if (text?.includes("quotes pulled")) storms.add(text);
    }
    return { mode: rig.mode, storms: [...storms], cancels: detectors.cancelTimes.length };
  }

  it("control: judged against the recording's own pace, its start is no storm", async () => {
    const seen = await firstSeconds(RECORDED_CANCELS_PER_SEC);
    expect(seen.mode).toBe("replay");
    expect(seen.cancels).toBeGreaterThan(120);
    expect(seen.storms).toEqual([]);
  });

  // src/detect/detectors.ts:63: the usual pace starts at a fixed 4 cancels a second and adapts slowly, so ordinary flow is called a storm seconds after it starts.
  it.fails("the first seconds of the recorded session are not called a storm", async () => {
    expect((await firstSeconds()).storms).toEqual([]);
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
