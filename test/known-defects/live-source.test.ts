import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "../../src/engine/engine";
import { Side } from "../../src/engine/types";
import { BTCUSD } from "../../src/sources/bitstamp/normalize";
import type { CaptureRecord } from "../../src/sources/replay/format";
import { ReplaySource } from "../../src/sources/replay/player";
import {
  BEST_BID, DEEP_BID, closeRig, openRig, orderMessage, snapshotOf, type VenueOrder,
} from "../harness";

/** The live source's connections and its seeding. */

afterEach(closeRig);

describe("sockets after live recovers", () => {
  /** The venue goes down, and comes back before or just after the first probe. */
  async function recover(firstProbeFails: boolean) {
    const rig = openRig();
    rig.pipeline.start("auto", 1);
    await rig.run(1_000);
    rig.venue.goDown();
    await rig.runUntil(() => rig.mode === "synthetic", 10_000);
    if (firstProbeFails) {
      const tried = rig.venue.sockets.length;
      await rig.runUntil(() => rig.venue.sockets.length > tried, 20_000);
      await rig.run(100);
    }
    rig.venue.comeBack();
    await rig.run(60_000);
    const seen = { mode: rig.mode, whenLive: rig.venue.openSockets, whenHidden: -1 };
    rig.pipeline.setHidden(true);
    seen.whenHidden = rig.venue.openSockets;
    return seen;
  }

  it("control: one socket when the first probe succeeds, none once hidden", async () => {
    expect(await recover(false)).toEqual({ mode: "live", whenLive: 1, whenHidden: 0 });
  });

  // src/sources/bitstamp/live.ts:181: a source stopped from inside its own "down" callback still schedules a reconnect, so a failed probe comes back as a second feed.
  it.fails("one socket when a probe failed first, none once hidden", async () => {
    expect(await recover(true)).toEqual({ mode: "live", whenLive: 1, whenHidden: 0 });
  });
});

describe("a snapshot that arrives after its socket closed", () => {
  async function seed(socketDies: boolean) {
    const rig = openRig();
    rig.venue.connections = "manual";
    rig.venue.snapshotDelayMs = 400;
    rig.pipeline.start("auto", 1);
    const socket = rig.venue.sockets[0];
    socket.onopen!();
    rig.venue.create(Side.Bid, DEEP_BID);
    await rig.idle(200);
    if (socketDies) socket.drop();
    let healthyMs = 0;
    let healthyWithoutSocketMs = 0;
    for (let t = 0; t < 900; t += 10) {
      await rig.idle(10);
      if (rig.frame().degraded) continue;
      healthyMs += 10;
      if (rig.venue.openSockets === 0) healthyWithoutSocketMs += 10;
    }
    return { healthyMs, healthyWithoutSocketMs };
  }

  it("control: with the socket still open the snapshot ends the degraded state", async () => {
    const seen = await seed(false);
    expect(seen.healthyMs).toBeGreaterThan(500);
    expect(seen.healthyWithoutSocketMs).toBe(0);
  });

  // src/sources/bitstamp/live.ts:212: a closed socket does not invalidate the snapshot request in flight, so its answer marks the source as flowing with nothing connected.
  it.fails("the frame stays degraded while no socket is open", async () => {
    expect((await seed(true)).healthyWithoutSocketMs).toBe(0);
  });
});

describe("an order created just after the snapshot was read", () => {
  /** Live: is the order in the seeded book, and did the chain see a gap? */
  async function live(afterMs: number) {
    const rig = openRig();
    rig.venue.snapshotTransitMs = 40;
    let id = -1;
    rig.venue.onSnapshotRead = () => {
      rig.venue.onSnapshotRead = null;
      const create = () => { id = rig.venue.create(Side.Bid, BEST_BID + 1); };
      if (afterMs === 0) create();
      else setTimeout(create, afterMs);
    };
    rig.pipeline.start("live", 1);
    await rig.idle(35);
    rig.venue.create(Side.Bid, DEEP_BID);
    await rig.idle(500);
    return {
      held: rig.internals.engine.store.idToSlot.has(id),
      flowing: !rig.frame().degraded,
      gaps: rig.internals.live!.stats.gaps,
    };
  }

  /** Replay: is the order in the seeded book? */
  function replayed(afterMs: number): boolean {
    const t0 = Date.UTC(2026, 0, 5, 15);
    const deep: VenueOrder = { side: Side.Bid, tick: DEEP_BID, amount: "1.00000000" };
    const book = new Map<number, VenueOrder>([
      [1, deep],
      [2, { side: Side.Ask, tick: BEST_BID + 2, amount: "1.00000000" }],
    ]);
    const records: CaptureRecord[] = [
      { type: "msg", at: 0, data: orderMessage("order_created", 1, deep, t0, 1) },
      {
        type: "msg", at: 11,
        data: orderMessage("order_created", 3, { ...deep, tick: BEST_BID + 1 }, t0 + 10 + afterMs, 2),
      },
      { type: "snapshot", at: 12, data: snapshotOf(book, (t0 + 10) * 1000 + 321) },
    ];
    const engine = new Engine("external");
    const source = new ReplaySource(records, BTCUSD, Infinity);
    source.start((event) => { if (event.type === "command") engine.apply(event.cmd); });
    source.stop();
    return engine.store.idToSlot.has(3);
  }

  it("control: an order created one millisecond later is held", async () => {
    expect({ live: await live(1), replayed: replayed(1) })
      .toEqual({ live: { held: true, flowing: true, gaps: 0 }, replayed: true });
  });

  // src/sources/bitstamp/live.ts:246 (also src/sources/replay/player.ts:165): a buffered message stamped in whole milliseconds compares as older than a finer snapshot stamp in the same millisecond and is dropped. That the venue cuts its message stamps down to the millisecond is an assumption, UNCHECKED.
  it.fails("an order created in the snapshot's own millisecond is held", async () => {
    expect({ live: await live(0), replayed: replayed(0) })
      .toEqual({ live: { held: true, flowing: true, gaps: 0 }, replayed: true });
  });
});
