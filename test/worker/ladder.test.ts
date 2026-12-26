import { afterEach, describe, expect, it } from "vitest";
import { Side } from "../../src/engine/types";
import type { SyntheticCalibration } from "../../src/sources/synthetic/market";
import {
  BEST_ASK,
  BEST_BID,
  closeRig,
  DEEP_BID,
  openRig,
  orderMessage,
  snapshotOf,
  type Rig,
  type VenueOrder,
} from "../harness";

/** Climbing down from live to the understudy and back up again, when the
 * venue is slow, silent, or gone while nobody looks. */

afterEach(closeRig);

const calibration = (rig: Rig): SyntheticCalibration =>
  (rig.pipeline as unknown as { calibration(): SyntheticCalibration }).calibration();

describe("a venue whose order book is slow", () => {
  it("is handed the stage once, and keeps it", async () => {
    const rig = openRig();
    rig.venue.snapshotDelayMs = 4_000;
    rig.pipeline.start("auto", 1);
    let live = 0;
    let handBacks = 0;
    let emptyAfterStart = 0;
    let steps = 0;
    await rig.run(120_000, () => {
      const frame = rig.frame();
      steps++;
      if (frame.mode === "live" && !frame.degraded) live++;
      if (frame.transition?.to === "live") handBacks++;
      if (steps > 100 && frame.stats.orders === 0) emptyAfterStart++;
    });
    expect({ handBacks, emptyAfterStart }).toEqual({ handBacks: 1, emptyAfterStart: 0 });
    expect(live / steps).toBeGreaterThan(0.8);
    expect(rig.frame().stats.orders).toBe(rig.venue.book.size);
    expect(rig.venue.openSockets).toBe(1);
    // The adopted source goes on as the stage's own.
    rig.venue.create(Side.Bid, DEEP_BID + 100);
    expect(rig.frame().stats.orders).toBe(rig.venue.book.size);
    rig.pipeline.setHidden(true);
    expect(rig.venue.openSockets).toBe(0);
  });
});

describe("a socket that stays open and says nothing", () => {
  it("does not leave a frozen book under the live label", async () => {
    const rig = openRig();
    rig.pipeline.start("live", 1);
    await rig.run(5_000);
    expect(rig.frame().degraded).toBe(false);
    rig.venue.silent = true;
    rig.venue.serving = false;
    await rig.run(9_000);
    expect(rig.frame().degraded).toBe(false);
    await rig.run(3_000);
    expect(rig.frame().degraded).toBe(true);
    rig.venue.silent = false;
    rig.venue.serving = true;
    await rig.runUntil(() => !rig.frame().degraded, 60_000);
  });

  it("gives way to the understudy where that is allowed", async () => {
    const rig = openRig();
    rig.pipeline.start("auto", 1);
    await rig.run(5_000);
    rig.venue.silent = true;
    await rig.runUntil(() => rig.mode === "synthetic", 20_000);
  });
});

describe("a recording that is still loading", () => {
  function recording(rig: Rig): void {
    const deep: VenueOrder = { side: Side.Bid, tick: DEEP_BID, amount: "1.00000000" };
    const at = (ms: number) => Date.now() + ms;
    rig.venue.captureDelayMs = 5_000;
    rig.venue.capture = [
      { type: "msg", at: 0, data: orderMessage("order_created", 1, deep, at(0), 1) },
      { type: "snapshot", at: 10, data: snapshotOf(new Map([[1, deep]]), at(10) * 1000 + 321) },
      { type: "msg", at: 20_000, data: orderMessage("order_created", 2, deep, at(20_000), 2) },
      { type: "msg", at: 60_000, data: orderMessage("order_created", 3, deep, at(60_000), 3) },
    ]
      .map((record) => JSON.stringify(record))
      .join("\n");
  }

  it("already stands under its own label, and no live source starts behind it", async () => {
    const rig = openRig();
    recording(rig);
    rig.pipeline.start("replay", 1, "capture.jsonl");
    expect(rig.frame().mode).toBe("replay");
    rig.pipeline.setHidden(true);
    await rig.idle(1_000);
    rig.pipeline.setHidden(false);
    await rig.idle(10_000);
    expect(rig.frame()).toMatchObject({ mode: "replay", stats: { orders: 1 } });
    expect(rig.venue.sockets).toHaveLength(0);
  });

  it("does not play while the tab is hidden", async () => {
    const rig = openRig();
    recording(rig);
    rig.pipeline.start("replay", 1, "capture.jsonl");
    rig.pipeline.setHidden(true);
    await rig.idle(40_000);
    expect(rig.frame().stats.orders).toBe(0);
    rig.pipeline.setHidden(false);
    await rig.idle(1_000);
    expect(rig.frame().stats.orders).toBe(1);
  });
});

describe("a tab shown again after the venue went down", () => {
  it("goes on from the last live book", async () => {
    const rig = openRig();
    rig.pipeline.start("auto", 1);
    await rig.run(5_000);
    rig.pipeline.setHidden(true);
    rig.venue.goDown();
    await rig.idle(60_000);
    rig.pipeline.setHidden(false);
    expect(rig.frame()).toMatchObject({ mode: "live", degraded: true, stats: { orders: 20 } });
    await rig.runUntil(() => rig.mode === "synthetic", 10_000);
    expect(rig.frame().seededFromLive).toBe(true);
    const mid = (rig.internals.engine.bestBid()! + rig.internals.engine.bestAsk()!) / 2;
    expect(Math.abs(mid - (BEST_BID + BEST_ASK) / 2)).toBeLessThan(50);
  });
});

describe("the texture handed to the understudy", () => {
  it("counts arrivals over the time live has flowed", async () => {
    const rig = openRig();
    rig.pipeline.start("live", 1);
    // Twenty orders arrive each second, 0.25 of which the makers take on.
    await rig.run(10_000);
    const early = calibration(rig).makerWakesPerSec;
    expect(early).toBeGreaterThan(4);
    await rig.run(90_000);
    expect(Math.abs(calibration(rig).makerWakesPerSec - early)).toBeLessThan(0.6);
  });

  it("does not count the time the tab was hidden", async () => {
    const rig = openRig();
    rig.pipeline.start("auto", 1);
    await rig.run(30_000);
    const watched = calibration(rig).makerWakesPerSec;
    rig.pipeline.setHidden(true);
    rig.venue.goDown();
    await rig.run(120_000);
    rig.pipeline.setHidden(false);
    await rig.runUntil(() => rig.mode === "synthetic", 10_000);
    const { synthetic } = rig.pipeline as unknown as { synthetic: { cal: SyntheticCalibration } };
    expect(Math.abs(synthetic.cal.makerWakesPerSec - watched)).toBeLessThan(0.6);
  });

  it("is the live market's own, not the quiet preset", async () => {
    const rig = openRig();
    rig.pipeline.start("auto", 1);
    await rig.run(20_000);
    rig.venue.goDown();
    await rig.runUntil(() => rig.mode === "synthetic", 10_000);
    const { synthetic } = rig.pipeline as unknown as { synthetic: { cal: SyntheticCalibration } };
    // Every order this venue lists is 0.1 BTC, twenty of them a second.
    expect(synthetic.cal).toMatchObject({ sizeMedianSats: 10_000_000 });
    expect(synthetic.cal.makerWakesPerSec).toBeGreaterThan(4);
  });

  it("is not carried over from one source to the next", async () => {
    const rig = openRig();
    rig.pipeline.start("auto", 1);
    await rig.run(2_000);
    // A wide, jumping live market.
    const moved: number[] = [];
    await rig.run(30_000, () => {
      if (moved.length > 0) rig.venue.cancel(moved.pop()!);
      else moved.push(rig.venue.create(Side.Bid, BEST_BID + 1));
    });
    rig.venue.goDown();
    await rig.runUntil(() => rig.mode === "synthetic", 10_000);
    const internals = rig.pipeline as unknown as { spreadEma: number; volEma: number; lastMid: number };
    internals.volEma = 99;
    internals.spreadEma = 99;
    rig.venue.comeBack();
    await rig.runUntil(() => rig.mode === "live", 40_000);
    expect(internals.volEma).toBeLessThan(5);
    expect(internals.spreadEma).toBeLessThan(5);
  });
});

describe("a device clock that runs ahead of the venue's", () => {
  it("does not add its error to the age of a seeded order", async () => {
    const rig = openRig();
    rig.venue.clockBehindMs = 90_000;
    rig.pipeline.start("live", 1);
    await rig.run(3_000);
    const [seeded] = rig.venue.book.keys();
    const age = rig.pipeline.inspectById(seeded)!.ageSec;
    expect(age).toBeGreaterThan(2);
    expect(age).toBeLessThan(3.1);
  });
});
