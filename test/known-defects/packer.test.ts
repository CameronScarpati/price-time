import { describe, expect, it } from "vitest";
import { Engine } from "../../src/engine/engine";
import { Side, type SeedOrder } from "../../src/engine/types";
import { packFrame } from "../../src/worker/packer";
import {
  FRAME_BYTES, FRAME_HEADER_FLOATS, FRAME_MAX_INSTANCES, FRAME_STRIDE, TICK_SPLIT,
} from "../../src/worker/protocol";

/** A frame that cannot hold every order gives up the far ones, not the touch. */

const BEST_ASK = 6_500_001;

/** The ask ticks packed from a book of `bids` one-order levels and one ask. */
function packedAsks(bids: number): number[] {
  const orders: SeedOrder[] = [];
  for (let i = 0; i < bids; i++) {
    orders.push({ id: i + 1, side: Side.Bid, tick: BEST_ASK - 1 - i, sats: 1_000_000, micro: 1 });
  }
  orders.push({ id: bids + 1, side: Side.Ask, tick: BEST_ASK, sats: 1_000_000, micro: 1 });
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

  // src/worker/packer.ts:48 (also 69): bids are packed first and to the last one, so far bids use up the buffer and no ask is drawn.
  it.fails("the best ask is packed when the bids alone would fill it", () => {
    expect(packedAsks(FRAME_MAX_INSTANCES + 232)).toContain(BEST_ASK);
  });
});
