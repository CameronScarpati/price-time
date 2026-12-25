import { afterEach, describe, expect, it } from "vitest";
import { Side } from "../../src/engine/types";
import { closeRig, DEEP_BID, openRig, type Rig } from "../harness";

/** What the clock does to ages, captions and connections while the page is
 * paused, hidden or catching up. */

afterEach(closeRig);

/** The simulation in its second minute, after an outage the venue has left. */
async function simulated(): Promise<Rig> {
  const rig = openRig();
  rig.pipeline.start("auto", 1);
  await rig.run(1_000);
  rig.venue.goDown();
  await rig.runUntil(() => rig.mode === "synthetic", 10_000);
  await rig.idle(20_000);
  return rig;
}

const ages = (rig: Rig): Map<number, number> => {
  const seen = new Map<number, number>();
  for (const id of rig.internals.engine.store.idToSlot.keys()) {
    seen.set(id, rig.pipeline.inspectById(id)!.ageSec);
  }
  return seen;
};

/** The largest change of any order that is in both looks. */
const mostAged = (before: Map<number, number>, after: Map<number, number>): number =>
  Math.max(...[...after].filter(([id]) => before.has(id)).map(([id, age]) => age - before.get(id)!));

describe("ages during a catch-up", () => {
  it("are the ages the orders had at the moment the frame shows", async () => {
    const rig = openRig();
    rig.pipeline.start("live", 1);
    await rig.run(2_000);
    // Each deep order of this flow lives four seconds.
    const held: number[] = [];
    let oldest = 0;
    let frameOldest = 0;
    const step = () => {
      held.push(rig.venue.create(Side.Bid, DEEP_BID + 300));
      if (held.length > 80) rig.venue.cancel(held.shift()!);
      const { nowSec, clock } = rig.frame();
      if (clock.state !== "behind") return;
      for (const id of held) {
        const seen = rig.pipeline.inspectById(id);
        if (seen === null) continue;
        oldest = Math.max(oldest, seen.ageSec);
        frameOldest = Math.max(frameOldest, nowSec - rig.packedRestedAtSec(id)!);
      }
    };
    rig.pipeline.pause();
    await rig.run(120_000, step);
    rig.pipeline.resume();
    await rig.run(20_000, step);
    expect(rig.frame().clock.state).toBe("live");
    expect(oldest).toBeGreaterThan(0);
    expect(oldest).toBeLessThan(4.6);
    expect(frameOldest).toBeLessThan(4.6);
  });
});

describe("ages while a market stands still", () => {
  it("do not run on in a paused simulation", async () => {
    const rig = await simulated();
    const before = ages(rig);
    const tape = rig.frame().tape.map((row) => Date.now() - row.atMs);
    rig.pipeline.pause();
    await rig.idle(60_000);
    expect(mostAged(before, ages(rig))).toBeLessThan(0.1);
    rig.pipeline.resume();
    expect(mostAged(before, ages(rig))).toBeLessThan(0.1);
    expect(rig.frame().tape.map((row) => Date.now() - row.atMs)).toEqual(tape);
  });

  it("do not run on in a hidden simulation, nor in one paused and hidden", async () => {
    const rig = await simulated();
    const before = ages(rig);
    rig.pipeline.setHidden(true);
    await rig.idle(60_000);
    rig.pipeline.pause();
    await rig.idle(1_000);
    rig.pipeline.setHidden(false);
    await rig.idle(60_000);
    rig.pipeline.resume();
    expect(mostAged(before, ages(rig))).toBeLessThan(0.1);
  });

  it("control: a live order goes on waiting through a pause", async () => {
    const rig = openRig();
    rig.pipeline.start("live", 1);
    await rig.run(2_000);
    const id = rig.venue.create(Side.Bid, DEEP_BID + 100);
    await rig.run(100);
    rig.pipeline.pause();
    await rig.run(60_000);
    rig.pipeline.resume();
    await rig.runUntil(() => rig.frame().clock.state === "live", 20_000);
    expect(rig.pipeline.inspectById(id)!.ageSec).toBeGreaterThan(60);
  });
});

describe("looking for live from a paused simulation", () => {
  it("opens no connection until it is resumed", async () => {
    const rig = await simulated();
    rig.pipeline.pause();
    rig.venue.comeBack();
    await rig.idle(1_000);
    const before = rig.venue.sockets.length;
    await rig.idle(600_000);
    expect(rig.venue.sockets.length - before).toBe(0);
    rig.pipeline.resume();
    await rig.runUntil(() => rig.mode === "live" && !rig.frame().degraded, 30_000);
  });
});

describe("captions after time nobody watched", () => {
  it("a simulation shown again is not called quiet in its first seconds", async () => {
    const rig = openRig();
    rig.pipeline.start("synthetic", 1);
    for (let i = 0; i < 5; i++) {
      await rig.idle(100);
      rig.frame();
    }
    rig.pipeline.setHidden(true);
    await rig.idle(60_000);
    rig.pipeline.setHidden(false);
    const said = new Set<string>();
    for (let i = 0; i < 50; i++) {
      await rig.idle(100);
      const text = rig.frame().caption?.text;
      if (text !== undefined) said.add(text);
    }
    expect([...said].filter((text) => /quiet|usual pace/.test(text))).toEqual([]);
  });

  it("a market that comes back after a dead feed is not called a storm", async () => {
    const rig = openRig();
    rig.pipeline.start("live", 1);
    const said = new Set<string>();
    const look = (n: number) => () => {
      for (let i = 0; i < n; i++) rig.venue.cancel(rig.venue.create(Side.Bid, DEEP_BID + 300));
      const text = rig.frame().caption?.text;
      if (text !== undefined) said.add(text);
    };
    await rig.run(60_000, look(1));
    expect([...said]).toEqual([]);
    rig.venue.goDown();
    for (let i = 0; i < 1_200; i++) {
      await rig.idle(100);
      rig.frame();
    }
    rig.venue.comeBack();
    await rig.run(60_000, look(1));
    expect([...said].filter((text) => /quiet|usual pace/.test(text))).toEqual([]);
  });
});
