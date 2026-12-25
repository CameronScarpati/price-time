import { describe, expect, it } from "vitest";
import { snapCenterToDeviceGrid, splitCenterForGpu, tickToY, yToTick } from "../../src/render/layout";
import { TICK_SPLIT } from "../../src/worker/protocol";

/**
 * The standpoint must survive the trip into a float32 uniform. At BTC's
 * price float32 spacing is half a tick (a whole tick past 2^23), so the
 * snapped float64 centre used to arrive on the GPU rounded, and pans moved
 * in 4px jumps with held frames between. These run the vertex shader's
 * `y = (uCenterTick - aTick) * uPxPerTick + uCenterYPx` with every operand
 * and every intermediate rounded through Math.fround — an emulation guard
 * for the CPU side of the split, not a proof about any particular GPU.
 */

const f = Math.fround;

/** cells.ts's y, as the shader computes it from the uniforms the split sends. */
function shaderY(tick: number, centerTick: number, ppt: number, centerYPx: number): number {
  const c = splitCenterForGpu(centerTick, ppt, centerYPx);
  return f(f(f(f(c.tick) - f(tick)) * f(ppt)) + f(c.yPx));
}

/** The same, uploading the centre unsplit — what shipped before. */
function unsplitShaderY(tick: number, centerTick: number, ppt: number, centerYPx: number): number {
  return f(f(f(f(centerTick) - f(tick)) * f(ppt)) + f(centerYPx));
}

const VIEW_H = 860;
const CASES = [
  { base: 6_500_000, ppt: 8, dpr: 2 },
  { base: 6_500_000, ppt: 7.368861259017553, dpr: 3 },
  { base: 10_000_000, ppt: 8, dpr: 2 },
  { base: 10_000_000, ppt: 1.0834, dpr: 3 },
];

/** A slow drag: 300 frames of sub-pixel steps, each drawn from the snapped
 * standpoint the renderer hands the shader. */
function* pan(base: number, ppt: number, dpr: number): Generator<number> {
  for (let i = 0; i < 300; i++) {
    yield snapCenterToDeviceGrid(base + 0.3 + i * (0.3 / ppt), ppt, dpr);
  }
}

const params = (centerTick: number, ppt: number) => ({
  viewW: 1440,
  viewH: VIEW_H,
  centerTick,
  pxPerTick: ppt,
  pxPerSat: 1,
  seamX: 720,
  layout: 0 as const,
});

describe("float32 standpoint split", () => {
  it("sends a whole tick that float32 holds exactly, and a remainder under half a tick", () => {
    for (const { base, ppt, dpr } of CASES) {
      for (const center of pan(base, ppt, dpr)) {
        const c = splitCenterForGpu(center, ppt, VIEW_H / 2);
        expect(f(c.tick)).toBe(c.tick);
        expect(Math.abs(c.yPx - VIEW_H / 2)).toBeLessThanOrEqual(0.5 * ppt + 1e-9);
      }
    }
  });

  it("draws every row within 1e-3 px of the float64 layout across a sub-pixel pan", () => {
    for (const { base, ppt, dpr } of CASES) {
      let worstSplit = 0;
      let worstUnsplit = 0;
      for (const center of pan(base, ppt, dpr)) {
        const p = params(center, ppt);
        for (let k = -40; k <= 40; k++) {
          const tick = base + k;
          const want = tickToY(tick, p);
          worstSplit = Math.max(worstSplit, Math.abs(shaderY(tick, center, ppt, VIEW_H / 2) - want));
          worstUnsplit = Math.max(
            worstUnsplit,
            Math.abs(unsplitShaderY(tick, center, ppt, VIEW_H / 2) - want),
          );
        }
      }
      expect(worstSplit).toBeLessThan(1e-3);
      // The guard has teeth: the unsplit upload is off by whole pixels here.
      expect(worstUnsplit).toBeGreaterThan(0.5);
    }
  });

  it("keeps every row's device-pixel phase constant as the field pans", () => {
    for (const { base, ppt, dpr } of CASES) {
      const rows = [0, 1, 5, 13, 37].map((k) => base - k);
      let first: number[] | null = null;
      for (const center of pan(base, ppt, dpr)) {
        const phases = rows.map((tick) => {
          const y = shaderY(tick, center, ppt, VIEW_H / 2) * dpr;
          return y - Math.floor(y);
        });
        first ??= phases;
        phases.forEach((v, i) => {
          // Circular distance: a phase of 0.9999 and one of 0.0001 agree.
          const d = Math.abs(v - first![i]);
          expect(Math.min(d, 1 - d)).toBeLessThan(1e-3);
        });
      }
    }
  });

  it("agrees with float64 hit-testing: the drawn row resolves to its own tick", () => {
    for (const { base, ppt, dpr } of CASES) {
      for (const center of pan(base, ppt, dpr)) {
        const p = params(center, ppt);
        for (let k = -20; k <= 20; k++) {
          const tick = base + k;
          expect(yToTick(shaderY(tick, center, ppt, VIEW_H / 2), p)).toBe(tick);
        }
      }
    }
  });
});

describe("integer tick split at far prices", () => {
  /** cells.ts's y: the halves arrive as float32, int() them and subtract as
   * 32-bit integers; a difference those cannot hold is added in float32. Then
   * one float32 multiply and add. shader-agrees.test.ts holds the shader's own
   * text to the same formula. */
  function splitShaderY(tick: number, centerTick: number, ppt: number, centerYPx: number): number {
    const c = splitCenterForGpu(centerTick, ppt, centerYPx);
    const aHi = f(Math.floor(tick / TICK_SPLIT));
    const aLo = f(tick - aHi * TICK_SPLIT);
    const dHi = Math.trunc(f(c.hi)) - Math.trunc(aHi);
    const dLo = Math.trunc(f(c.lo)) - Math.trunc(aLo);
    const dTick = Math.abs(dHi) <= 64 ? (dHi * TICK_SPLIT + dLo) | 0 : f(f(dHi * TICK_SPLIT) + dLo);
    return f(f(f(dTick) * f(ppt)) + f(c.yPx));
  }

  it("sends a centre as two whole float32 halves of the whole tick", () => {
    for (const center of [
      6_393_899.4, 16_777_217.3, 100_000_065.6, 2_100_000_000.2, 48_398_000_128.7, -3.4,
    ]) {
      const c = splitCenterForGpu(center, 1.1, VIEW_H / 2);
      expect(f(c.hi)).toBe(c.hi);
      expect(f(c.lo)).toBe(c.lo);
      expect(Number.isInteger(c.hi) && Number.isInteger(c.lo)).toBe(true);
      expect(c.lo >= 0 && c.lo < TICK_SPLIT).toBe(true);
      expect(c.hi * TICK_SPLIT + c.lo).toBe(c.tick);
    }
  });

  it("places a row billions of ticks away within a hundredth of a pixel", () => {
    // The whole book on one screen: a cent, seen from the middle of it.
    const center = 24_200_000_000;
    const ppt = (0.8 * VIEW_H) / 48_400_000_000;
    for (const tick of [1, 6_500_000, 9_000_000_000, 48_398_000_128]) {
      const want = tickToY(tick, params(center, ppt));
      expect(Math.abs(splitShaderY(tick, center, ppt, VIEW_H / 2) - want)).toBeLessThan(0.01);
    }
  });

  it("draws rows within 1e-3 px of the float64 layout out to the farthest ask", () => {
    for (const base of [16_777_216, 33_554_431, 100_000_000, 2_100_000_000, 48_398_000_128]) {
      for (const ppt of [1.1029, 8, 64]) {
        let worstSplit = 0;
        let worstOld = 0;
        for (const center of pan(base, ppt, 2)) {
          const p = params(center, ppt);
          for (let k = -40; k <= 40; k++) {
            const tick = base + k;
            const want = tickToY(tick, p);
            worstSplit = Math.max(worstSplit, Math.abs(splitShaderY(tick, center, ppt, VIEW_H / 2) - want));
            worstOld = Math.max(worstOld, Math.abs(shaderY(tick, center, ppt, VIEW_H / 2) - want));
          }
        }
        expect(worstSplit).toBeLessThan(1e-3);
        // The single-float path this replaces is whole ticks off out here.
        if (base >= 100_000_000) expect(worstOld).toBeGreaterThan(ppt);
      }
    }
  });
});
