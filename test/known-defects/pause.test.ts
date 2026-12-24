import { afterEach, describe, expect, it } from "vitest";
import { Side } from "../../src/engine/types";
import { BEST_ASK, BEST_BID, DEEP_BID, closeRig, openRig } from "./harness";

/** Pausing stops the looking, never the market: the paused frame holds, and
 * what the venue did meanwhile is applied afterwards as it happened. */

afterEach(closeRig);

async function outage(paused: boolean, outageMs: number) {
  const rig = openRig();
  rig.pipeline.start("auto", 3);
  await rig.run(2_000);
  const before = rig.frame().stats.orders;
  if (paused) rig.pipeline.pause();
  await rig.run(3_000);
  rig.venue.goDown();
  await rig.run(outageMs);
  const held = rig.frame().stats.orders;
  rig.pipeline.resume();
  const errors = await rig.run(2_000);
  return { before, held, errors: errors.length };
}

describe("pause while the feed goes down", () => {
  it("control: a pause with an outage inside the grace period holds the book", async () => {
    expect(await outage(true, 1_000)).toEqual({ before: 20, held: 20, errors: 0 });
  });

  it("control: the same outage without a pause raises no error", async () => {
    const seen = await outage(false, 3_500);
    expect(seen.before).toBe(20);
    expect(seen.held).toBeGreaterThan(0);
    expect(seen.errors).toBe(0);
  });

  // src/worker/pipeline.ts:329 (also 148, 192, 335): the watchdog ignores the pause, so the understudy replaces the held book and the buffered live commands then throw in its internal engine.
  it.fails("the paused frame keeps its book, and resuming raises no error", async () => {
    expect(await outage(true, 3_500)).toEqual({ before: 20, held: 20, errors: 0 });
  });
});

describe("pause, then a hidden tab", () => {
  async function hideAndShow(paused: boolean) {
    const rig = openRig();
    rig.pipeline.start("auto", 1);
    await rig.run(2_000);
    if (paused) rig.pipeline.pause();
    rig.venue.create(Side.Bid, DEEP_BID + 100);
    await rig.run(200);
    rig.pipeline.setHidden(true);
    await rig.run(120_000);
    rig.pipeline.setHidden(false);
    await rig.run(500);
    rig.pipeline.resume();
    await rig.run(3_000);
    const { mode, degraded, stats } = rig.frame();
    return { mode, degraded, orders: stats.orders, venueOrders: rig.venue.book.size };
  }

  it("control: without a pause the book matches the venue after the tab returns", async () => {
    expect(await hideAndShow(false)).toEqual({ mode: "live", degraded: false, orders: 21, venueOrders: 21 });
  });

  // src/worker/pipeline.ts:565: the reconnect after a hidden tab queues its seed behind messages from before the hide, so a frame labelled live shows an almost empty book.
  it.fails("the book matches the venue three seconds after resuming", async () => {
    expect(await hideAndShow(true)).toEqual({ mode: "live", degraded: false, orders: 21, venueOrders: 21 });
  });
});

describe("events that arrive during a pause", () => {
  /** One order arrives and another fills; both are looked at a minute later. */
  async function arriveThenWait(paused: boolean) {
    const rig = openRig();
    rig.pipeline.start("live", 1);
    await rig.run(2_000);
    const maker = rig.venue.create(Side.Bid, DEEP_BID + 50);
    await rig.run(100);
    if (paused) rig.pipeline.pause();
    await rig.run(500);
    const arrivedMs = Date.now();
    const id = rig.venue.create(Side.Bid, DEEP_BID + 100);
    rig.venue.fill(maker);
    await rig.run(60_000);
    rig.pipeline.resume();
    await rig.runUntil(() => rig.frame().clock.state === "live", 20_000);
    const nowMs = Date.now();
    return {
      trueAgeSec: (nowMs - arrivedMs) / 1000,
      orderAgeSec: rig.pipeline.inspectById(id)?.ageSec,
      tradeAgesSec: rig.frame().tape.map((row) => (nowMs - row.atMs) / 1000),
    };
  }

  it("control: without a pause an order and a trade are aged from their arrival", async () => {
    const seen = await arriveThenWait(false);
    expect(seen.trueAgeSec).toBeGreaterThanOrEqual(60);
    expect(seen).toMatchObject({
      orderAgeSec: expect.closeTo(seen.trueAgeSec, 0),
      tradeAgesSec: [expect.closeTo(seen.trueAgeSec, 0)],
    });
  });

  // src/worker/pipeline.ts:329 (also 256): catch-up stamps each buffered event with the moment it is applied, so an order that waited a minute reads as seconds old.
  it.fails("an order and a trade are aged from their arrival, not from the catch-up", async () => {
    const seen = await arriveThenWait(true);
    expect(seen).toMatchObject({
      orderAgeSec: expect.closeTo(seen.trueAgeSec, 0),
      tradeAgesSec: [expect.closeTo(seen.trueAgeSec, 0)],
    });
  });
});

describe("book checks during a pause", () => {
  /** The touch moves on a healthy feed; returns the divergence reseeds. */
  async function touchMoves(paused: boolean): Promise<number> {
    const rig = openRig();
    rig.pipeline.start("live", 1);
    await rig.run(2_000);
    if (paused) rig.pipeline.pause();
    for (const [id, o] of [...rig.venue.book]) {
      if (o.side === Side.Bid && o.tick > BEST_BID - 5) rig.venue.cancel(id);
    }
    await rig.run(130_000);
    return rig.internals.live!.stats.divergenceReseeds;
  }

  /** The book is crossed for one message, at the pause; returns all reseeds. */
  async function crossedForOneMessage(paused: boolean): Promise<number> {
    const rig = openRig();
    rig.pipeline.start("live", 1);
    await rig.run(2_000);
    const taker = rig.venue.create(Side.Bid, BEST_ASK);
    if (paused) rig.pipeline.pause();
    rig.venue.cancel(taker);
    await rig.run(30_000);
    return rig.internals.live!.stats.reseeds;
  }

  it("control: without a pause neither check reseeds a correct book", async () => {
    expect({ guard: await touchMoves(false), watchdog: await crossedForOneMessage(false) })
      .toEqual({ guard: 0, watchdog: 0 });
  });

  // src/worker/pipeline.ts:138 (also 306): the divergence guard and the crossed-book watchdog judge the frozen book against a market that moved on, and reseed a correct one.
  it.fails("neither check reseeds while paused on a healthy feed", async () => {
    expect({ guard: await touchMoves(true), watchdog: await crossedForOneMessage(true) })
      .toEqual({ guard: 0, watchdog: 0 });
  });
});

describe("captions during a pause", () => {
  async function quietCaptions(paused: boolean): Promise<string[]> {
    const rig = openRig();
    rig.pipeline.start("live", 1);
    const said = new Set<string>();
    const look = () => {
      const text = rig.frame().caption?.text;
      if (text?.includes("quiet market")) said.add(text);
    };
    await rig.run(12_000, look);
    if (paused) rig.pipeline.pause();
    await rig.run(50_000, look);
    return [...said];
  }

  it("control: the same busy market is not called quiet without a pause", async () => {
    expect(await quietCaptions(false)).toEqual([]);
  });

  // src/worker/pipeline.ts:460: frames keep feeding the detectors while messages are held back, so a paused busy market is called quiet.
  it.fails("a busy market is not called quiet because it is paused", async () => {
    expect(await quietCaptions(true)).toEqual([]);
  });
});
