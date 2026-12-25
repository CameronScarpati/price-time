import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EngineEvent } from "../../src/engine/types";
import { closeRig, openRig } from "../harness";
import { Side } from "../../src/engine/types";

/** Book states coalesce to one a frame; trades never do. Whatever the bursts,
 * the frame gaps and the pauses, each one reaches all three readers. */

afterEach(closeRig);

const TAPE_ROWS = 24;

const step = fc.record({
  fills: fc.integer({ min: 0, max: 40 }),
  idleMs: fc.integer({ min: 0, max: 600 }),
  frame: fc.boolean(),
  pause: fc.boolean(),
});

describe("every trade", () => {
  it("reaches the detectors, the tape and the trade count", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 8 }), async (steps) => {
        const rig = openRig();
        try {
          rig.pipeline.start("live", 1);
          await rig.run(1_000);
          const { detectors } = rig.pipeline as unknown as {
            detectors: { observe: (events: readonly EngineEvent[], atMs: number) => void };
          };
          let observed = 0;
          const observe = detectors.observe.bind(detectors);
          vi.spyOn(detectors, "observe").mockImplementation((events, atMs) => {
            observed += events.filter((e) => e.kind === "trade").length;
            observe(events, atMs);
          });
          let filled = 0;
          let paused = false;
          for (const s of steps) {
            for (let i = 0; i < s.fills; i++) {
              // One order after another, each resting for a moment first.
              const id = rig.venue.create(Side.Bid, 8_999_000, "0.01000000");
              await rig.idle(2);
              rig.venue.fill(id);
              await rig.idle(1);
              filled++;
            }
            await rig.idle(s.idleMs);
            if (s.frame) rig.frame();
            if (s.pause !== paused) {
              if (s.pause) rig.pipeline.pause();
              else rig.pipeline.resume();
              paused = s.pause;
            }
          }
          if (paused) rig.pipeline.resume();
          await rig.idle(8_000);
          const meta = rig.frame();
          expect(observed).toBe(filled);
          expect(meta.stats.tradesPerMin).toBe(filled);
          expect(meta.tape).toHaveLength(Math.min(filled, TAPE_ROWS));
        } finally {
          closeRig();
        }
      }),
      { numRuns: 25 },
    );
  }, 60_000);
});
