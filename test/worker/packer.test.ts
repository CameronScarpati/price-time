import { describe, expect, it } from "vitest";
import { Engine } from "../../src/engine/engine";
import { checkInvariants } from "../../src/engine/invariants";
import { Side, type SeedOrder } from "../../src/engine/types";
import { packFrame } from "../../src/worker/packer";
import {
  FRAME_BYTES,
  FRAME_HEADER_FLOATS,
  FRAME_MAX_INSTANCES,
  FRAME_STRIDE,
  TICK_SPLIT,
  Header,
} from "../../src/worker/protocol";

/**
 * Content tests for the frame packer. The perf suite proves packFrame is
 * fast; nothing previously asserted that a single packed byte was CORRECT —
 * a wrong stride offset, cum sum, or percentile index would render a
 * plausible-looking wrong book with every test green.
 *
 * Golden provenance: the book below is small enough that every header field
 * and instance record is computed by hand in the comments, from the layout
 * contract in protocol.ts and the iteration order documented in packer.ts.
 * All values are small integers or exactly representable in Float32, so the
 * pins are exact, not approximate.
 */

function seededEngine(orders: SeedOrder[]): Engine {
  const engine = new Engine("external");
  engine.apply({ kind: "seed", orders });
  return engine;
}

// Hand-built book (ticks are f32-exact: all < 2^24):
//   bids: 6503790 -> [100, 250] sats (queue order), 6503780 -> [500]
//   asks: 6503800 -> [300, 50], 6503820 -> [1000]
const BOOK: SeedOrder[] = [
  { id: 1, side: Side.Bid, tick: 6_503_790, sats: 100, micro: 10 },
  { id: 2, side: Side.Bid, tick: 6_503_790, sats: 250, micro: 11 },
  { id: 3, side: Side.Bid, tick: 6_503_780, sats: 500, micro: 12 },
  { id: 4, side: Side.Ask, tick: 6_503_800, sats: 300, micro: 13 },
  { id: 5, side: Side.Ask, tick: 6_503_820, sats: 1000, micro: 14 },
  { id: 6, side: Side.Ask, tick: 6_503_800, sats: 50, micro: 15 },
];

describe("packFrame content", () => {
  it("packs an unchanged book to identical bytes", () => {
    // The property the whole skip-the-work path rests on: nothing in a packed
    // frame is derived from "now", so a book that has not moved packs the
    // same twice. If this ever fails, the pipeline's revision check starts
    // handing the renderer a frame that is stale rather than merely unchanged.
    const engine = seededEngine(BOOK);
    const a = new ArrayBuffer(FRAME_BYTES);
    const b = new ArrayBuffer(FRAME_BYTES);
    const restedAt = (slot: number) => engine.store.id[slot] * 1.5;
    packFrame(engine, a, restedAt);
    packFrame(engine, b, restedAt);
    // Compared as raw bytes: a deep equality over a whole frame walks every
    // one of its bytes as a separate element and takes seconds.
    expect(Buffer.compare(new Uint8Array(b), new Uint8Array(a))).toBe(0);
  });

  it("packs every header field of the hand-built book exactly", () => {
    const engine = seededEngine(BOOK);
    const buffer = new ArrayBuffer(FRAME_BYTES);
    const result = packFrame(engine, buffer, () => 7);
    const f32 = new Float32Array(buffer);

    expect(result.instances).toBe(6);
    expect(result.droppedFarOrders).toBe(0);
    // Core sizes sorted: [50, 100, 250, 300, 500, 1000]; median index 6>>1=3.
    expect(result.coreMedianSats).toBe(300);

    expect(f32[Header.InstanceCount]).toBe(6);
    expect(f32[Header.BestBidTick]).toBe(6_503_790);
    expect(f32[Header.BestAskTick]).toBe(6_503_800);
    expect(f32[Header.MidTick]).toBe(6_503_795);
    expect(f32[Header.SpreadTicks]).toBe(10);
    // Near band = mid * 0.0015 ~ 9756 ticks: the whole book is inside it.
    expect(f32[Header.BidDepthNearSats]).toBe(850);
    expect(f32[Header.AskDepthNearSats]).toBe(1350);
    // spanHint (bird's eye): 4 occupied levels, so the body walk wants
    // ceil(4 * 0.75) = 3 of them — distances from mid in order are 5 (bid),
    // 5 (ask), 15 (bid) — reaching 15, plus 10% air = 16.5. That is under
    // the 24-tick floor, which is what a book this small should hit.
    expect(f32[Header.SpanHintTicks]).toBe(24);
    // Level totals in pack order: bids-from-touch [350, 500], asks [350, 1000];
    // sorted [350, 350, 500, 1000]; index min(floor(4*0.8), 3) = 3.
    expect(f32[Header.CoreLevelP80Sats]).toBe(1000);
    expect(f32[Header.LoTick]).toBe(6_503_780);
    expect(f32[Header.HiTick]).toBe(6_503_820);
  });

  it("packs each instance record in touch-outward queue order", () => {
    const engine = seededEngine(BOOK);
    const buffer = new ArrayBuffer(FRAME_BYTES);
    packFrame(engine, buffer, () => 7);
    const f32 = new Float32Array(buffer);

    // [tick, cumBefore, sats, side, restedAtSec, flags, tickHi] per instance.
    // Bids pack first from the touch outward, then asks; within a level,
    // queue order. tickHi is 0 anywhere near a real mid (below 2^24).
    const expected = [
      [6_503_790, 0, 100, Side.Bid, 7, 0, 0],
      [6_503_790, 100, 250, Side.Bid, 7, 0, 0],
      [6_503_780, 0, 500, Side.Bid, 7, 0, 0],
      [6_503_800, 0, 300, Side.Ask, 7, 0, 0],
      [6_503_800, 300, 50, Side.Ask, 7, 0, 0],
      [6_503_820, 0, 1000, Side.Ask, 7, 0, 0],
    ];
    const actual = expected.map((_, i) => {
      const at = FRAME_HEADER_FLOATS + i * FRAME_STRIDE;
      return Array.from(f32.slice(at, at + FRAME_STRIDE));
    });
    expect(actual).toEqual(expected);
  });

  it("carries a far price exactly, as float32 hi plus float32 lo", () => {
    // The bundled replay rests asks near $484M, where float32 is 4,096 ticks
    // coarse: a tick there alone would be drawn thousands of pixels from its
    // price, and the pan clamp would stop short of the farthest one.
    const farTick = 48_398_001_234;
    const oddTick = 2_100_000_001;
    const far = seededEngine([
      ...BOOK,
      { id: 7, side: Side.Ask, tick: farTick, sats: 1, micro: 16 },
      { id: 8, side: Side.Ask, tick: oddTick, sats: 1, micro: 17 },
    ]);
    const buffer = new ArrayBuffer(FRAME_BYTES);
    const { instances } = packFrame(far, buffer, () => 0);
    const f32 = new Float32Array(buffer);
    const ticks: number[] = [];
    for (let i = 0; i < instances; i++) {
      const at = FRAME_HEADER_FLOATS + i * FRAME_STRIDE;
      // Two whole numbers float32 holds exactly: tick mod 2^24 and the rest.
      expect(Number.isInteger(f32[at]) && f32[at] >= 0 && f32[at] < TICK_SPLIT).toBe(true);
      expect(Number.isInteger(f32[at + 6])).toBe(true);
      ticks.push(f32[at + 6] * TICK_SPLIT + f32[at]);
    }
    expect(ticks).toContain(farTick);
    expect(ticks).toContain(oddTick);
    expect(f32[Header.HiTick]).not.toBe(farTick);
    expect(f32[Header.HiTick] + f32[Header.HiTickLo]).toBe(farTick);
    expect(f32[Header.LoTick] + f32[Header.LoTickLo]).toBe(6_503_780);
  });

  it("zeroes the touch fields on an empty book", () => {
    const engine = new Engine("external");
    const buffer = new ArrayBuffer(FRAME_BYTES);
    const result = packFrame(engine, buffer, () => 0);
    const f32 = new Float32Array(buffer);
    expect(result.instances).toBe(0);
    // Empty-book fallbacks are part of the contract (renderer trusts them).
    expect(result.coreMedianSats).toBe(8_000_000);
    expect(f32[Header.InstanceCount]).toBe(0);
    expect(f32[Header.BestBidTick]).toBe(0);
    expect(f32[Header.BestAskTick]).toBe(0);
    expect(f32[Header.MidTick]).toBe(0);
    expect(f32[Header.SpreadTicks]).toBe(0);
    expect(f32[Header.CoreLevelP80Sats]).toBe(20_000_000);
    expect(f32[Header.LoTick]).toBe(0);
    expect(f32[Header.HiTick]).toBe(0);
  });

  it("bounds the bird's-eye span against a fishing order, and frames a small book whole", () => {
    // Real BTC/USD rests asks past $21M and bids at a cent, so the book's
    // extent is a useless framing target on its own — the header's own
    // LoTick/HiTick here span 2.15 BILLION ticks. The span must fall back
    // to the price bound instead of squashing the market into one line.
    const far = seededEngine([
      ...BOOK,
      { id: 7, side: Side.Ask, tick: 2_100_000_000, sats: 1, micro: 16 },
      { id: 8, side: Side.Bid, tick: 1, sats: 1, micro: 17 },
    ]);
    const buffer = new ArrayBuffer(FRAME_BYTES);
    packFrame(far, buffer, () => 0);
    const f32 = new Float32Array(buffer);
    // mid is unchanged at 6503795: the fishing orders are far outside the
    // touch. The percentile walk wants ceil(6 * 0.85) = 6 levels but runs
    // past the bound after 4, so the bound governs: max(mid*5e-5, 200).
    expect(f32[Header.MidTick]).toBe(6_503_795);
    expect(f32[Header.SpanHintTicks]).toBeCloseTo(6_503_795 * 5e-5, 3);
    // The extent still crosses whole, for the pan clamp — it is bounded for
    // FRAMING only, never trimmed as data.
    expect(f32[Header.LoTick]).toBe(1);
    expect(f32[Header.HiTick]).toBe(2_100_000_000);

    // A book with enough levels for the percentile itself to govern: six
    // ticks each side at 5,15,25,35,45,55 from mid. Twelve levels, so the
    // walk wants ceil(12 * 0.75) = 9 — distances in order are 5,5,15,15,
    // 25,25,35,35,45 — reaching 45, plus 10% air = 49.5. The 55s and one 45
    // are the far quarter, deliberately outside the frame.
    const bodied = seededEngine([
      { id: 1, side: Side.Bid, tick: 6_503_795 - 5, sats: 10, micro: 1 },
      { id: 2, side: Side.Ask, tick: 6_503_795 + 5, sats: 10, micro: 2 },
      { id: 3, side: Side.Bid, tick: 6_503_795 - 15, sats: 10, micro: 3 },
      { id: 4, side: Side.Ask, tick: 6_503_795 + 15, sats: 10, micro: 4 },
      { id: 5, side: Side.Bid, tick: 6_503_795 - 25, sats: 10, micro: 5 },
      { id: 6, side: Side.Ask, tick: 6_503_795 + 25, sats: 10, micro: 6 },
      { id: 7, side: Side.Bid, tick: 6_503_795 - 35, sats: 10, micro: 7 },
      { id: 8, side: Side.Ask, tick: 6_503_795 + 35, sats: 10, micro: 8 },
      { id: 9, side: Side.Bid, tick: 6_503_795 - 45, sats: 10, micro: 9 },
      { id: 10, side: Side.Ask, tick: 6_503_795 + 45, sats: 10, micro: 10 },
      { id: 11, side: Side.Bid, tick: 6_503_795 - 55, sats: 10, micro: 11 },
      { id: 12, side: Side.Ask, tick: 6_503_795 + 55, sats: 10, micro: 12 },
    ]);
    packFrame(bodied, buffer, () => 0);
    expect(f32[Header.SpanHintTicks]).toBe(49.5);

    // And the other direction: a book far smaller than the bound is framed
    // by its own extent, so a quiet market reads as a quiet market rather
    // than being zoomed up to fill the screen.
    const tight = seededEngine([
      { id: 1, side: Side.Bid, tick: 6_503_790, sats: 100, micro: 10 },
      { id: 2, side: Side.Ask, tick: 6_503_800, sats: 100, micro: 11 },
    ]);
    packFrame(tight, buffer, () => 0);
    expect(f32[Header.SpanHintTicks]).toBe(24); // floor; extentHalf = 5
  });

  it("drops only the far tail at the instance cap, and reports the drop", () => {
    // One bid at the touch plus FRAME_MAX_INSTANCES+1 asks ascending from
    // the touch: the two orders past the cap are the two FARTHEST asks.
    // This book also forces OrderStore.grow() (33k orders > 16384 capacity),
    // so the invariant sweep below doubles as a growth integrity check.
    const orders: SeedOrder[] = [{ id: 1, side: Side.Bid, tick: 999, sats: 5, micro: 1 }];
    for (let i = 0; i <= FRAME_MAX_INSTANCES; i++) {
      orders.push({ id: 1000 + i, side: Side.Ask, tick: 1000 + i, sats: 7, micro: 2 });
    }
    const engine = seededEngine(orders);
    expect(checkInvariants(engine)).toEqual([]);

    const buffer = new ArrayBuffer(FRAME_BYTES);
    const result = packFrame(engine, buffer, () => 0);
    const f32 = new Float32Array(buffer);

    expect(result.instances).toBe(FRAME_MAX_INSTANCES);
    expect(result.droppedFarOrders).toBe(2);
    expect(f32[Header.InstanceCount]).toBe(FRAME_MAX_INSTANCES);
    // The last packed instance is the last one INSIDE the cap: the bid plus
    // the first FRAME_MAX_INSTANCES-1 asks end at tick 1000 + (cap-2).
    const lastAt = FRAME_HEADER_FLOATS + (FRAME_MAX_INSTANCES - 1) * FRAME_STRIDE;
    expect(f32[lastAt]).toBe(1000 + FRAME_MAX_INSTANCES - 2);
    // The extent header still reports the true book, dropped tail included.
    expect(f32[Header.HiTick]).toBe(1000 + FRAME_MAX_INSTANCES);
  });

  // Expected to fail: the header stores whole ticks as Float32, which holds
  // only every second one past 2^24 ($167,772.16). The instances cross in two
  // halves and are exact there; the printed best bid and ask are not.
  it.fails("keeps the best bid and ask exact above 2^24 ticks", () => {
    const engine = seededEngine([
      { id: 1, side: Side.Bid, tick: 20_000_001, sats: 100, micro: 1 },
      { id: 2, side: Side.Ask, tick: 20_000_003, sats: 100, micro: 2 },
    ]);
    const buffer = new ArrayBuffer(FRAME_BYTES);
    packFrame(engine, buffer, () => 0);
    const f32 = new Float32Array(buffer);
    expect([f32[Header.BestBidTick], f32[Header.BestAskTick]]).toEqual([20_000_001, 20_000_003]);
  });
});
