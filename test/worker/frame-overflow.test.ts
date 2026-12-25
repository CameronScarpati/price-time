import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "../../src/engine/engine";
import { Side, type SeedOrder } from "../../src/engine/types";
import { packFrame } from "../../src/worker/packer";
import {
  FRAME_BYTES,
  FRAME_HEADER_FLOATS,
  FRAME_MAX_INSTANCES,
  FRAME_STRIDE,
  TICK_SPLIT,
} from "../../src/worker/protocol";
import { DEEP_BID, closeRig, openRig } from "../harness";

/** A frame that cannot hold every order gives up the far ones, not the touch. */

const BEST_ASK = 6_500_001;

afterEach(closeRig);

/** The ask ticks packed from a book of one-order levels. */
function packedAsks(bids: number, asksHeld = 1): number[] {
  const orders: SeedOrder[] = [];
  for (let i = 0; i < bids; i++) {
    orders.push({ id: i + 1, side: Side.Bid, tick: BEST_ASK - 1 - i, sats: 1_000_000, micro: 1 });
  }
  for (let i = 0; i < asksHeld; i++) {
    orders.push({ id: bids + 1 + i, side: Side.Ask, tick: BEST_ASK + i, sats: 1_000_000, micro: 1 });
  }
  const engine = new Engine("external");
  engine.apply({ kind: "seed", orders });
  const buffer = new ArrayBuffer(FRAME_BYTES);
  const { instances } = packFrame(engine, buffer, () => 0);
  const f32 = new Float32Array(buffer);
  const asks: number[] = [];
  for (let i = 0; i < instances; i++) {
    const at = FRAME_HEADER_FLOATS + i * FRAME_STRIDE;
    if (f32[at + 3] === Side.Ask) asks.push(f32[at + 6] * TICK_SPLIT + f32[at]);
  }
  return asks;
}

describe("a book larger than the frame", () => {
  it("control: the best ask is packed when the book just fits", () => {
    expect(packedAsks(FRAME_MAX_INSTANCES - 1)).toEqual([BEST_ASK]);
  });

  it("the best ask is packed when the bids alone would fill it", () => {
    expect(packedAsks(FRAME_MAX_INSTANCES + 232)).toContain(BEST_ASK);
  });

  it("keeps the nearest orders of both sides when each alone would fill it", () => {
    const asks = packedAsks(FRAME_MAX_INSTANCES + 1, FRAME_MAX_INSTANCES + 1);
    expect(asks).toHaveLength(FRAME_MAX_INSTANCES / 2);
    expect(asks[0]).toBe(BEST_ASK);
    expect(asks.at(-1)).toBe(BEST_ASK + FRAME_MAX_INSTANCES / 2 - 1);
  });

  it("the frame reports how many orders it left out", async () => {
    const rig = openRig();
    rig.pipeline.start("live", 1);
    await rig.run(1_000);
    expect(rig.frame().stats).toMatchObject({ orders: 20, ordersNotDrawn: 0 });
    rig.pipeline.stop();

    const full = openRig();
    for (let i = 0; i < FRAME_MAX_INSTANCES; i++) {
      full.venue.book.set(i + 1, { side: Side.Bid, tick: DEEP_BID - i, amount: "1.00000000" });
    }
    full.pipeline.start("live", 1);
    await full.run(1_000);
    expect(full.frame().stats).toMatchObject({ orders: FRAME_MAX_INSTANCES + 20, ordersNotDrawn: 20 });
    // The next frame is not packed again, and still says so.
    expect(full.frame().stats.ordersNotDrawn).toBe(20);
  });
});
