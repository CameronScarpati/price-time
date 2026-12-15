import { describe, expect, it } from "vitest";
import { Detectors, type BookGlance } from "../../src/detect/detectors";
import { Side, type EngineEvent } from "../../src/engine/types";

/**
 * The quiet-market caption counts venue messages over ten seconds. A
 * taker's own fill report is a venue message like any other, and a market
 * whose only activity is one order filling through the book is not quiet.
 */

const book: BookGlance = {
  midTick: 6_394_000,
  spreadTicks: 2,
  bidDepthNearSats: 100_000_000,
  askDepthNearSats: 100_000_000,
  lastTradeTick: null,
};

function run(d: Detectors, events: (seq: number) => EngineEvent[]): boolean {
  let quiet = false;
  let seq = 0;
  for (let t = 0; t < 45_000; t += 16) {
    // Five messages a second: fifty in any ten-second window.
    if (t % 200 < 16) d.observe(events(seq++), t);
    d.glance(book, t);
    if (d.currentCaption()?.text.includes("quiet")) quiet = true;
  }
  return quiet;
}

describe("quiet-market detector", () => {
  it("counts a taker's fill reports as messages", () => {
    const quiet = run(new Detectors(), (seq) => [
      { kind: "taken", id: 7, side: Side.Bid, tick: 6_394_001, sats: 1_000, remaining: 5_000, seq },
    ]);
    expect(quiet).toBe(false);
  });

  it("still calls a market with no messages quiet", () => {
    expect(run(new Detectors(), () => [])).toBe(true);
  });
});
