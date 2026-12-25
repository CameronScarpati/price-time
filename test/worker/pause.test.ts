import { afterEach, describe, expect, it } from "vitest";
import { Side } from "../../src/engine/types";
import {
  BEST_ASK,
  BEST_BID,
  DEEP_BID,
  closeRig,
  openRig,
  orderMessage,
  snapshotOf,
  type VenueOrder,
} from "../harness";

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

  it("the paused frame keeps its book, and resuming raises no error", async () => {
    expect(await outage(true, 3_500)).toEqual({ before: 20, held: 20, errors: 0 });
  });
});

describe("a source that changes behind a paused frame", () => {
  it("keeps the simulated book while live recovers, and hands over after resuming", async () => {
    const rig = openRig();
    rig.pipeline.start("auto", 1);
    await rig.run(1_000);
    rig.venue.goDown();
    await rig.runUntil(() => rig.mode === "synthetic", 10_000);
    rig.pipeline.pause();
    const held = rig.frame().stats.orders;
    rig.venue.comeBack();
    await rig.run(40_000);
    expect(rig.frame()).toMatchObject({ mode: "synthetic", stats: { orders: held } });
    rig.pipeline.resume();
    await rig.runUntil(() => rig.mode === "live" && !rig.frame().degraded, 40_000);
    expect(rig.frame().stats.orders).toBe(rig.venue.book.size);
  });

  it("plays what was buffered before the understudy takes over", async () => {
    const rig = openRig();
    rig.pipeline.start("auto", 1);
    await rig.run(2_000);
    rig.pipeline.pause();
    const id = rig.venue.create(Side.Bid, DEEP_BID + 100);
    await rig.run(20_000);
    rig.venue.goDown();
    await rig.run(5_000);
    rig.pipeline.resume();
    await rig.run(1_000);
    expect(rig.frame()).toMatchObject({ mode: "live", clock: { state: "behind" } });
    await rig.runUntil(() => rig.mode === "synthetic", 10_000);
    expect(rig.internals.engine.store.idToSlot.has(id)).toBe(true);
  });

  it("a replay paused while it loads starts where it was paused", async () => {
    const rig = openRig();
    const deep: VenueOrder = { side: Side.Bid, tick: DEEP_BID, amount: "1.00000000" };
    rig.venue.capture = [
      { type: "msg", at: 0, data: orderMessage("order_created", 1, deep, Date.now(), 1) },
      { type: "snapshot", at: 10, data: snapshotOf(new Map([[1, deep]]), Date.now() * 1000 + 10_321) },
      { type: "msg", at: 5_000, data: orderMessage("order_deleted", 1, deep, Date.now() + 5_000, 2) },
    ]
      .map((record) => JSON.stringify(record))
      .join("\n");
    rig.pipeline.start("replay", 1, "capture.jsonl");
    rig.pipeline.pause();
    await rig.idle(20_000);
    expect(rig.frame()).toMatchObject({ mode: "replay", clock: { state: "paused" } });
    rig.pipeline.resume();
    await rig.idle(1_000);
    expect(rig.frame()).toMatchObject({ mode: "replay", stats: { orders: 1 } });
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
    const { mode, degraded, clock } = rig.frame();
    const ids = (from: Iterable<number>) => [...from].sort((a, b) => a - b);
    return {
      mode,
      degraded,
      clock: clock.state,
      orders: ids(rig.internals.engine.store.idToSlot.keys()),
      venueOrders: ids(rig.venue.book.keys()),
    };
  }

  it("control: without a pause the book matches the venue after the tab returns", async () => {
    const seen = await hideAndShow(false);
    expect(seen).toMatchObject({ mode: "live", clock: "live", degraded: false });
    expect(seen.venueOrders).toHaveLength(21);
    expect(seen.orders).toEqual(seen.venueOrders);
  });

  it("the paused frame keeps its book when the tab returns", async () => {
    const rig = openRig();
    rig.pipeline.start("auto", 1);
    await rig.run(2_000);
    rig.pipeline.pause();
    rig.pipeline.setHidden(true);
    await rig.run(120_000);
    rig.pipeline.setHidden(false);
    await rig.run(1_000);
    expect(rig.frame()).toMatchObject({ clock: { state: "paused" }, stats: { orders: 20 } });
  });

  it("the book matches the venue three seconds after resuming", async () => {
    const seen = await hideAndShow(true);
    expect(seen).toMatchObject({ mode: "live", clock: "live", degraded: false });
    expect(seen.venueOrders).toHaveLength(21);
    expect(seen.orders).toEqual(seen.venueOrders);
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

  it("an order and a trade are aged from their arrival, not from the catch-up", async () => {
    const seen = await arriveThenWait(true);
    expect(seen).toMatchObject({
      orderAgeSec: expect.closeTo(seen.trueAgeSec, 0),
      tradeAgesSec: [expect.closeTo(seen.trueAgeSec, 0)],
    });
  });
});

describe("the market's own pace during a catch-up", () => {
  /** Thirty trades a minute in a market whose every message is played back
   * eight times as fast as it arrived. */
  async function paceSeen(paused: boolean) {
    const rig = openRig();
    rig.pipeline.start("live", 1);
    let step = 0;
    let maker = -1;
    let most = { tradesPerMin: 0, msgsPerSec: 0 };
    const trade = () => {
      if (step % 40 === 0) maker = rig.venue.create(Side.Bid, DEEP_BID + 200);
      if (step++ % 40 === 1) rig.venue.fill(maker);
      const { tradesPerMin, msgsPerSec } = rig.frame().stats;
      most = {
        tradesPerMin: Math.max(most.tradesPerMin, tradesPerMin),
        msgsPerSec: Math.max(most.msgsPerSec, msgsPerSec),
      };
    };
    await rig.run(2_000);
    if (paused) rig.pipeline.pause();
    await rig.run(120_000, trade);
    const held = rig.frame().stats;
    rig.pipeline.resume();
    await rig.run(20_000, trade);
    expect(rig.frame().clock.state).toBe("live");
    return { held, most };
  }

  it("is not multiplied by the speed of the playback", async () => {
    const plain = await paceSeen(false);
    const caughtUp = await paceSeen(true);
    expect(plain.most.tradesPerMin).toBeGreaterThanOrEqual(29);
    expect(caughtUp.most.tradesPerMin).toBeLessThanOrEqual(plain.most.tradesPerMin + 2);
    expect(caughtUp.most.msgsPerSec).toBeLessThanOrEqual(plain.most.msgsPerSec * 1.1);
    expect(caughtUp.held.msgsPerSec).toBeGreaterThan(plain.most.msgsPerSec / 4);
  });
});

describe("book checks during a pause", () => {
  /** The touch moves on a healthy feed; returns the divergence reseeds. */
  async function touchMoves(paused: boolean): Promise<number> {
    const rig = openRig();
    rig.pipeline.start("live", 1);
    await rig.run(2_000);
    if (paused) rig.pipeline.pause();
    for (const [id, o] of rig.venue.book) {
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
    expect({ guard: await touchMoves(false), watchdog: await crossedForOneMessage(false) }).toEqual({
      guard: 0,
      watchdog: 0,
    });
  });

  it("neither check reseeds while paused on a healthy feed", async () => {
    expect({ guard: await touchMoves(true), watchdog: await crossedForOneMessage(true) }).toEqual({
      guard: 0,
      watchdog: 0,
    });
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

  it("a busy market is not called quiet because it is paused", async () => {
    expect(await quietCaptions(true)).toEqual([]);
  });
});
