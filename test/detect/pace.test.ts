import { describe, expect, it } from "vitest";
import { Detectors, type BookGlance } from "../../src/detect/detectors";
import { Side, type EngineEvent } from "../../src/engine/types";

/** The two clocks of the captions: the market's for what is measured, the
 * viewer's for how often a caption may speak. */

const book: BookGlance = {
  midTick: 6_394_000,
  spreadTicks: 2,
  bidDepthNearSats: 100_000_000,
  askDepthNearSats: 100_000_000,
  lastTradeTick: null,
};

const cancel = (seq: number): EngineEvent =>
  ({
    kind: "canceled",
    id: seq,
    side: Side.Bid,
    tick: 6_393_000,
    sats: 1_000,
    seq,
  }) as unknown as EngineEvent;

const sweep = (seq: number): EngineEvent[] =>
  [0, 1, 2].map(
    (i) =>
      ({
        kind: "trade",
        makerId: seq * 10 + i,
        takerId: null,
        aggressor: Side.Bid,
        tick: 6_394_001 + i,
        sats: 10_000_000,
        makerRemaining: 0,
        seq: seq * 10 + i,
      }) as unknown as EngineEvent,
  );

/** Captions of a sweep each second of market time, over eighty seconds. */
function sweepCaptions(speed: number): number {
  const d = new Detectors();
  let captions = 0;
  let last: number | undefined;
  for (let t = 0; t < 80_000; t += 100) {
    if (t % 1_000 === 0) d.observe(sweep(t / 1_000), t, t / speed);
    d.glance(book, t, t / speed);
    const id = d.currentCaption()?.id;
    if (id !== last) captions++;
    last = id;
  }
  return captions;
}

/** When a pace that rises from 10 to 100 cancels a second is first a storm. */
function stormAtMs(framesPerSec: number): number {
  const d = new Detectors();
  let seq = 0;
  let due = 0;
  let glanceAt = 0;
  for (let t = 0; t < 120_000; t += 5) {
    due += ((t < 60_000 ? 10 : 100) * 5) / 1_000;
    for (; due >= 1; due--) d.observe([cancel(seq++)], t);
    if (t < glanceAt) continue;
    glanceAt += 1_000 / framesPerSec;
    d.glance(book, t);
    if (d.currentCaption()?.text.includes("usual pace")) return t;
  }
  return Infinity;
}

describe("the caption cooldown", () => {
  it("counts the viewer's seconds, so a catch-up does not flick through captions", () => {
    const inOrder = sweepCaptions(1);
    expect(inOrder).toBeGreaterThanOrEqual(8);
    // Eighty market seconds pass in ten of the viewer's.
    expect(sweepCaptions(8)).toBeLessThanOrEqual(3);
  });
});

describe("the usual pace of withdrawals", () => {
  it("does not depend on the frame rate", () => {
    const at60 = stormAtMs(60);
    expect(at60).toBeLessThan(75_000);
    expect(Math.abs(stormAtMs(30) - at60)).toBeLessThan(200);
    expect(Math.abs(stormAtMs(10) - at60)).toBeLessThan(200);
  });
});
