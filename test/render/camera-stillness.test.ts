import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Camera } from "../../src/render/camera";

/**
 * Whatever a hand and a market did, once both stop the camera arrives and
 * then writes nothing. An ease that only approaches its end never passes:
 * the frames after the settling time have to be equal, bit for bit.
 */

const PROFILE = { frac: 0.5, minPpt: 4.5, maxPpt: 32 };
const FRAME_MS = 16;
const SETTLE_MS = 5_000;
const VIEW_H = 800;

const book = fc.record({
  mid: fc.integer({ min: 9_000, max: 11_000 }),
  halfSpan: fc.integer({ min: 5, max: 400 }),
  spread: fc.integer({ min: 1, max: 40 }),
});

const act = fc.oneof(
  fc.record({ kind: fc.constant("book" as const), book }),
  fc.record({ kind: fc.constant("pan" as const), by: fc.double({ min: -80, max: 80, noNaN: true }) }),
  fc.record({ kind: fc.constant("fling" as const), by: fc.double({ min: -2, max: 2, noNaN: true }) }),
  fc.record({ kind: fc.constant("nudge" as const), by: fc.integer({ min: -60, max: 60 }) }),
  fc.record({ kind: fc.constant("wheel" as const), by: fc.integer({ min: -900, max: 900 }) }),
  fc.record({ kind: fc.constant("recenter" as const) }),
);

describe("camera stillness", () => {
  it("every move is over within five seconds, and then nothing is written", () => {
    fc.assert(
      fc.property(
        book,
        fc.array(fc.record({ act, frames: fc.integer({ min: 0, max: 50 }) }), { maxLength: 12 }),
        fc.boolean(),
        (opening, steps, reduced) => {
          const cam = new Camera();
          cam.setBounds(8_000, 12_000);
          let now = 1_000;
          let current = opening;
          const frame = (): void => {
            now += FRAME_MS;
            cam.follow(current.mid, current.halfSpan, current.spread, VIEW_H, PROFILE, now);
            cam.update(FRAME_MS, now, reduced);
          };
          frame();
          for (const step of steps) {
            const a = step.act;
            if (a.kind === "book") current = a.book;
            else if (a.kind === "pan") cam.panTicks(a.by);
            else if (a.kind === "fling") cam.fling(a.by);
            else if (a.kind === "nudge") cam.nudge(a.by);
            else if (a.kind === "wheel") cam.wheelZoom(a.by);
            else cam.recenter();
            for (let i = 0; i < step.frames; i++) frame();
          }
          for (let ms = 0; ms < SETTLE_MS; ms += FRAME_MS) frame();
          const rest = { center: cam.centerTick, scale: cam.pxPerTick };
          for (let i = 0; i < 120; i++) {
            frame();
            expect({ center: cam.centerTick, scale: cam.pxPerTick }).toEqual(rest);
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});
