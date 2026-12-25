import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { VS } from "../../src/render/gl/cells";
import {
  drawnRowSpan,
  hitTest,
  splitCenterForGpu,
  tickToY,
  type LayoutParams,
} from "../../src/render/layout";
import { TICK_SPLIT } from "../../src/worker/protocol";

/**
 * The inspector finds an order with layout.ts; the viewer sees it where the
 * vertex shader put it. This runs the shader's own text: the lines that place
 * a cell are plain arithmetic, valid JavaScript once their declarations are
 * respelled. Float64 here, so it says nothing about a GPU's rounding
 * (gpu-center.test.ts covers the float32 trip).
 */

interface Cell {
  y: number;
  yT: number;
  yB: number;
  xA: number;
  xB: number;
}

const FIRST = "int dHi = ";
const LAST = "float py = ";
const placing = VS.slice(VS.indexOf(FIRST), VS.indexOf(LAST))
  .replace(/\bconst float /g, "const ")
  .replace(/\b(?:float|int) (?=\w+ *[;=])/g, "let ")
  .replace(/^.*aCorner.*$/m, "");

const INPUTS =
  "uCenterTickHi uCenterTick uPxPerTick uCenterYPx uDpr uPxPerSat uMinCellPx uMaxCellPx uLayout uSeamX aTickHi aTick aSide aCumBefore aSats";

const shader = new Function(
  "u",
  `const { ${INPUTS.split(" ").join(", ")} } = u;
   const { floor, max, min, abs } = Math;
   const int = Math.trunc, float = Number;
   const clamp = (v, lo, hi) => min(max(v, lo), hi);
   ${placing}
   return { y, yT, yB, xA, xB };`,
) as (inputs: Record<string, number>) => Cell;

const MIN_CELL_PX = 2;
const MAX_CELL_PX = 700;

const view = fc.record({
  layout: fc.constantFrom(0 as const, 1 as const),
  side: fc.constantFrom(0 as const, 1 as const),
  dpr: fc.constantFrom(1, 1.5, 2, 3),
  pxPerTick: fc.double({ min: 0.01, max: 32, noNaN: true }),
  /** Past 2^24 on purpose: the far asks cross the split. */
  centerTick: fc.double({ min: 1_000_000, max: 40_000_000, noNaN: true }),
  rowsOff: fc.integer({ min: 0, max: 60 }),
  cumSats: fc.integer({ min: 0, max: 400_000_000 }),
  sats: fc.integer({ min: 1, max: 400_000_000 }),
});

function draw(
  v: typeof view extends fc.Arbitrary<infer T> ? T : never,
  tick = Math.round(v.centerTick) + (v.side === 0 ? -v.rowsOff : v.rowsOff),
): {
  p: LayoutParams;
  tick: number;
  cell: Cell;
} {
  const p: LayoutParams = {
    viewW: 1440,
    viewH: 860,
    centerTick: v.centerTick,
    pxPerTick: v.pxPerTick,
    pxPerSat: 1e-6,
    seamX: v.layout === 0 ? 720 : 11,
    layout: v.layout,
    dpr: v.dpr,
  };
  const c = splitCenterForGpu(v.centerTick, v.pxPerTick, p.viewH / 2);
  const tickHi = Math.floor(tick / TICK_SPLIT);
  const cell = shader({
    uCenterTickHi: c.hi,
    uCenterTick: c.lo,
    uPxPerTick: v.pxPerTick,
    uCenterYPx: c.yPx,
    uDpr: v.dpr,
    uPxPerSat: p.pxPerSat,
    uMinCellPx: MIN_CELL_PX,
    uMaxCellPx: MAX_CELL_PX,
    uLayout: v.layout,
    uSeamX: p.seamX,
    aTickHi: tickHi,
    aTick: tick - tickHi * TICK_SPLIT,
    aSide: v.side,
    aCumBefore: v.cumSats,
    aSats: v.sats,
  });
  return { p, tick, cell };
}

describe("the cell shader and layout.ts", () => {
  it("draw a row over the same pixels", () => {
    fc.assert(
      fc.property(view, (v) => {
        const { p, tick, cell } = draw(v);
        expect(cell.y).toBeCloseTo(tickToY(tick, p), 4);
        const span = drawnRowSpan(cell.y, p.pxPerTick, v.dpr);
        expect(cell.yT).toBeCloseTo(span.top, 6);
        expect(cell.yB).toBeCloseTo(span.bottom, 6);
      }),
      { numRuns: 500 },
    );
  });

  it("agree on a row far beyond what a 32-bit tick difference holds", () => {
    // The whole book on one screen: a centre at $242M, rows down to a cent.
    fc.assert(
      fc.property(
        view,
        fc.double({ min: 1e-9, max: 1e-6, noNaN: true }),
        fc.integer({ min: 1, max: 48_398_000_128 }),
        (v, pxPerTick, rowTick) => {
          const centerTick = 24_200_000_000;
          const { p, tick, cell } = draw({ ...v, centerTick, pxPerTick }, rowTick);
          expect(cell.y).toBeCloseTo(tickToY(tick, p), 4);
        },
      ),
      { numRuns: 500 },
    );
  });

  it("name the same order: a probe at the middle of a drawn cell asks for that cell", () => {
    fc.assert(
      fc.property(view, (v) => {
        const { p, tick, cell } = draw(v);
        const x = (cell.xA + cell.xB) / 2;
        const yMid = (cell.yT + cell.yB) / 2;
        fc.pre(yMid > 0 && yMid < 780);
        const probe = hitTest(x, yMid, p, tick, tick);
        expect(probe).not.toBeNull();
        expect(probe!.sides).toContain(v.side);
        expect(Math.abs(probe!.tickAt - tick)).toBeLessThanOrEqual(probe!.reachTicks);
        const slop = probe!.satsSlop;
        expect(probe!.cumSats).toBeGreaterThan(v.cumSats - slop);
        expect(probe!.cumSats).toBeLessThan(v.cumSats + v.sats + slop);
      }),
      { numRuns: 500 },
    );
  });
});
