import { describe, expect, it } from "vitest";
import type { LayoutParams } from "../../src/render/layout";
import { Overlay } from "../../src/render/overlay";

/** The words the overlay writes, with where and how. */
function written(p: Partial<LayoutParams>, bestBid: number, bestAsk: number) {
  const out: { text: string; x: number; y: number; align: string }[] = [];
  const ctx = {
    textAlign: "",
    ...Object.fromEntries(
      ["setTransform", "clearRect", "beginPath", "moveTo", "lineTo", "stroke", "strokeText"].map((name) => [
        name,
        () => {},
      ]),
    ),
    fillText(text: string, x: number, y: number) {
      out.push({ text, x, y, align: ctx.textAlign });
    },
  };
  const overlay = new Overlay({ getContext: () => ctx } as unknown as HTMLCanvasElement);
  overlay.resize(1440, 860, 1);
  const view: LayoutParams = {
    viewW: 1440,
    viewH: 860,
    centerTick: 10_000,
    pxPerTick: 1,
    pxPerSat: 1,
    seamX: 720,
    layout: 0,
    dpr: 1,
    ...p,
  };
  overlay.draw(view, bestBid, bestAsk, 2, 1);
  return out.find((w) => w.text.includes("spread"));
}

describe("the mid and spread readout", () => {
  it("stands in the gap only when the gap between the drawn rows holds it", () => {
    // At 1 px a tick a row is drawn two pixels tall, so nineteen ticks leave
    // seventeen pixels: one short of the text.
    expect(written({}, 9_990, 10_009)).toMatchObject({ align: "right" });
    expect(written({}, 9_990, 10_010)).toMatchObject({ align: "center", x: 720 });
  });

  it("stays out of the controls at the top and the provenance line at the bottom", () => {
    const at = (y: number) => written({ centerTick: 10_000 + (y - 430) }, 9_990, 10_010);
    expect(at(60)).toMatchObject({ y: 60 });
    expect(at(50)).toBeUndefined();
    expect(at(820)).toMatchObject({ y: 820 });
    expect(at(832)).toBeUndefined();
  });
});
