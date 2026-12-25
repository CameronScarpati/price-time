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

/** One source hands the stage to another: what belonged to the old one must
 * not be shown as the new one's, and nothing streams for nobody. */

afterEach(closeRig);

describe("the tape across a handoff", () => {
  async function understudyThenLive() {
    const rig = openRig();
    rig.pipeline.start("auto", 1);
    await rig.run(1_000);
    rig.venue.goDown();
    await rig.runUntil(() => rig.frame().tape.length >= 3, 300_000);
    const simulated = rig.frame();
    rig.venue.comeBack();
    await rig.runUntil(() => rig.mode === "live" && !rig.frame().degraded, 60_000);
    return { rig, simulated, live: rig.frame() };
  }

  it("control: the understudy trades, and live flows again after it", async () => {
    const { rig, simulated, live } = await understudyThenLive();
    expect(simulated.mode).toBe("synthetic");
    expect(simulated.narration).toContain("last trade");
    expect(live.mode).toBe("live");
    expect(live.stats.orders).toBe(rig.venue.book.size);
  });

  it("control: live without an outage shows its own trades and no others", async () => {
    const rig = openRig();
    rig.pipeline.start("auto", 1);
    await rig.run(1_000);
    expect(rig.frame()).toMatchObject({ tape: [], stats: { tradesPerMin: 0 } });
    expect(rig.frame().narration).not.toContain("last trade");
    const maker = rig.venue.create(Side.Bid, DEEP_BID);
    await rig.run(100);
    rig.venue.fill(maker);
    expect(rig.frame()).toMatchObject({ tape: [{ tick: DEEP_BID }], stats: { tradesPerMin: 1 } });
    expect(rig.frame().narration).toContain("last trade");
  });

  it("live shows no simulated trade after the understudy", async () => {
    const { live } = await understudyThenLive();
    expect({
      tapeRows: live.tape.length,
      tradesPerMin: live.stats.tradesPerMin,
      narratesATrade: live.narration.includes("last trade"),
    }).toEqual({ tapeRows: 0, tradesPerMin: 0, narratesATrade: false });
  });
});

describe("the tape of a market that went away", () => {
  it("does not stand under the simulated label", async () => {
    const rig = openRig();
    rig.pipeline.start("auto", 1);
    await rig.run(1_000);
    const maker = rig.venue.create(Side.Bid, DEEP_BID);
    await rig.run(100);
    rig.venue.fill(maker);
    const live = rig.frame();
    expect(live).toMatchObject({ mode: "live", tape: [{ tick: DEEP_BID }] });
    rig.venue.goDown();
    await rig.runUntil(() => rig.mode === "synthetic", 10_000);
    expect(rig.frame().tape.filter((row) => row.tick === DEEP_BID)).toEqual([]);
    expect(rig.frame().caption).toBeNull();
  });
});

describe("the caption of a market that went away", () => {
  it("does not stand under the simulated label", async () => {
    const rig = openRig();
    rig.pipeline.start("auto", 1);
    await rig.run(1_000);
    // Three levels swept at once, 0.3 BTC in all.
    const makers = [1, 2, 3].map((i) => rig.venue.create(Side.Bid, DEEP_BID + i));
    await rig.run(100);
    for (const id of makers) rig.venue.fill(id);
    await rig.run(1_000, () => rig.frame());
    expect(rig.frame().caption?.text).toMatch(/swept 3 levels/);
    rig.venue.goDown();
    await rig.runUntil(() => rig.mode === "synthetic", 10_000);
    const { caption, narration } = rig.frame();
    expect(caption).toBeNull();
    expect(narration).not.toMatch(/swept/);
  });
});

describe("order age across the end of a replay", () => {
  const ORDER = 5_000_001;

  /** Watch one deep order for ten seconds of a recording made months ago. */
  async function watchFor10s(recordingMs: number) {
    const rig = openRig();
    const recordedMs = Date.now() - 100 * 86_400_000;
    const deep: VenueOrder = { side: Side.Bid, tick: DEEP_BID, amount: "1.00000000" };
    const book = new Map<number, VenueOrder>([
      [ORDER, deep],
      [ORDER + 1, { side: Side.Bid, tick: BEST_BID, amount: "1.00000000" }],
      [ORDER + 2, { side: Side.Ask, tick: BEST_ASK, amount: "1.00000000" }],
    ]);
    rig.venue.capture = [
      { type: "msg", at: 0, data: orderMessage("order_created", ORDER, deep, recordedMs, 1) },
      { type: "snapshot", at: 10, data: snapshotOf(book, recordedMs * 1000 + 10_321) },
      {
        type: "msg",
        at: recordingMs,
        data: orderMessage(
          "order_created",
          ORDER + 3,
          { ...deep, tick: DEEP_BID - 1 },
          recordedMs + recordingMs,
          2,
        ),
      },
    ]
      .map((record) => JSON.stringify(record))
      .join("\n");
    rig.pipeline.start("replay", 1, "capture.jsonl");
    await rig.idle(10_000);
    return { mode: rig.mode, ageSec: rig.pipeline.inspectById(ORDER)?.ageSec };
  }

  it("control: an order's age runs on while the replay does", async () => {
    expect(await watchFor10s(60_000)).toEqual({ mode: "replay", ageSec: expect.closeTo(10, 0) });
  });

  it("a carried-over order's age continues from what it was", async () => {
    expect(await watchFor10s(5_000)).toEqual({ mode: "synthetic", ageSec: expect.closeTo(10, 0) });
  });
});

describe("a hidden tab", () => {
  /** The most sockets open at any step of 30 s after the tab was (or was not) hidden. */
  async function mostOpenSockets(opts: { outage: boolean; hide: boolean }) {
    const rig = openRig();
    rig.pipeline.start("auto", 1);
    await rig.run(1_000);
    if (opts.outage) rig.venue.goDown();
    await rig.run(4_000);
    const modeBefore = rig.mode;
    if (opts.hide) rig.pipeline.setHidden(true);
    rig.venue.comeBack();
    let most = 0;
    await rig.run(30_000, () => {
      most = Math.max(most, rig.venue.openSockets);
    });
    return { modeBefore, most };
  }

  it("control: a tab hidden while live holds no socket", async () => {
    expect(await mostOpenSockets({ outage: false, hide: true })).toEqual({ modeBefore: "live", most: 0 });
  });

  it("control: a visible tab does reconnect from the understudy", async () => {
    expect(await mostOpenSockets({ outage: true, hide: false })).toEqual({
      modeBefore: "synthetic",
      most: 1,
    });
  });

  it("a tab hidden while the understudy runs holds no socket", async () => {
    expect(await mostOpenSockets({ outage: true, hide: true })).toEqual({ modeBefore: "synthetic", most: 0 });
  });

  it("looks for live again once it is shown", async () => {
    const rig = openRig();
    rig.pipeline.start("auto", 1);
    await rig.run(1_000);
    rig.venue.goDown();
    await rig.runUntil(() => rig.mode === "synthetic", 10_000);
    rig.pipeline.setHidden(true);
    rig.venue.comeBack();
    await rig.run(60_000);
    expect(rig.mode).toBe("synthetic");
    rig.pipeline.setHidden(false);
    await rig.runUntil(() => rig.mode === "live" && !rig.frame().degraded, 15_000);
  });
});

describe("probing for live", () => {
  it("gives each look its own time", async () => {
    const rig = openRig();
    rig.pipeline.start("auto", 1);
    await rig.run(1_000);
    rig.venue.goDown();
    await rig.runUntil(() => rig.mode === "synthetic", 10_000);
    const tried = rig.venue.sockets.length;
    await rig.runUntil(() => rig.venue.sockets.length > tried, 20_000);
    await rig.run(1_000);
    // The first look was refused. The second finds a venue so slow that the
    // first one's time runs out while it is still being answered.
    rig.venue.comeBack();
    rig.venue.snapshotDelayMs = 7_000;
    await rig.runUntil(() => rig.mode === "live" && !rig.frame().degraded, 60_000);
    expect(rig.venue.sockets.length).toBe(tried + 2);
  });

  it("stops looking the moment the tab is hidden", async () => {
    const rig = openRig();
    rig.pipeline.start("auto", 1);
    await rig.run(1_000);
    rig.venue.goDown();
    await rig.runUntil(() => rig.mode === "synthetic", 10_000);
    rig.venue.comeBack();
    rig.venue.snapshotDelayMs = 7_000;
    await rig.runUntil(() => rig.venue.openSockets === 1, 20_000);
    rig.pipeline.setHidden(true);
    expect(rig.venue.openSockets).toBe(0);
    await rig.run(60_000);
    expect(rig.mode).toBe("synthetic");
    expect(rig.venue.openSockets).toBe(0);
  });

  it("holds at most one connection at a time, however slowly one answers", async () => {
    const rig = openRig();
    rig.pipeline.start("auto", 1);
    await rig.run(1_000);
    rig.venue.goDown();
    await rig.runUntil(() => rig.mode === "synthetic", 10_000);
    // One probe is refused at once, and the next connects without an answer.
    const tried = rig.venue.sockets.length;
    await rig.runUntil(() => rig.venue.sockets.length > tried, 20_000);
    await rig.run(100);
    rig.venue.connections = "manual";
    let most = 0;
    await rig.run(120_000, () => {
      most = Math.max(most, rig.venue.openSockets);
    });
    expect(most).toBe(1);
  });
});
