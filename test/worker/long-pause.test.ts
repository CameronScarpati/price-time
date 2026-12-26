import { afterEach, describe, expect, it } from "vitest";
import { Side } from "../../src/engine/types";
import type { SourceEvent } from "../../src/sources/source";
import { closeRig, DEEP_BID, openRig } from "../harness";

afterEach(closeRig);

describe("the catch-up after a long pause", () => {
  // 760,000 messages are half an hour of a busy day, 420 a second.
  it("costs what it plays, not what is still waiting", async () => {
    const HELD = 760_000;
    const rig = openRig();
    rig.pipeline.start("live", 1);
    await rig.run(2_000);
    rig.pipeline.pause();
    const pipeline = rig.pipeline as unknown as { pauseQueue: { event: SourceEvent; atMs: number }[] };
    const pausedMs = Date.now();
    for (let i = 0; i < HELD; i++) {
      const event: SourceEvent = {
        type: "command",
        cmd: { kind: "rest", id: 5_000_000, side: Side.Bid, tick: DEEP_BID, sats: 1e7, micro: i },
      };
      pipeline.pauseQueue.push({ event, atMs: pausedMs + i / 0.42 });
    }
    rig.pipeline.resume();
    const before = process.cpuUsage();
    expect(await rig.idle(1_000)).toEqual([]);
    const cpuMs = process.cpuUsage(before).user / 1_000;
    // Eight seconds of the market in one, 420 messages in each.
    expect(HELD - pipeline.pauseQueue.length).toBeGreaterThan(3_000);
    // A second of playback must fit into a second.
    expect(cpuMs).toBeLessThan(500);
  });
});
