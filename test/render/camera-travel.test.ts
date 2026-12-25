import { describe, expect, it } from "vitest";
import { Camera } from "../../src/render/camera";

/**
 * A live book can walk dollars a second while the body of its book spans a
 * few dollars either side of the mid. A frame sized to the body alone lost
 * the market almost every second and moved almost every second. These pin
 * the two promises that replace it: the market stays on screen, and the
 * frame holds still while the market wanders inside the range it has
 * recently covered. And zoom-out reaches the whole book, however far out its
 * fishing orders rest.
 */

/** The renderer's bird's-eye profile and a desktop viewport. */
const BIRDS_EYE = { frac: 0.82, minPpt: 0.05, maxPpt: 8 };
const VIEW_H = 860;
/** About what the packer hints for live BTC/USD near $44,700. */
const HALF_SPAN = 223;
const LOW = 4_470_000;
const HIGH = 4_472_000;

/** Drive follow + update at 60fps for `ms`, the mid set by `midAt`. */
function drive(
  cam: Camera,
  fromMs: number,
  ms: number,
  midAt: (t: number) => number,
  each?: (t: number, mid: number) => void,
): number {
  let t = fromMs;
  const end = fromMs + ms;
  while (t < end) {
    t += 16;
    const mid = midAt(t);
    cam.follow(mid, HALF_SPAN, 1, VIEW_H, BIRDS_EYE, t);
    cam.update(16, t, false);
    each?.(t, mid);
  }
  return t;
}

/** The mid jumps between two prices $20 apart every 700ms: long enough that
 * each jump outlasts the half-second hold a blip is ignored for. */
const walking = (t: number): number => (Math.floor(t / 700) % 2 === 0 ? LOW : HIGH);

describe("camera framing of a market that walks", () => {
  it("keeps the market on screen and holds still while it walks", () => {
    const cam = new Camera();
    let t = drive(cam, 0, 10_000, walking); // learn the range
    let offScreen = 0;
    let moved = 0;
    let lastCenter = cam.centerTick;
    let lastPpt = cam.pxPerTick;
    t = drive(cam, t, 10_000, walking, (_, mid) => {
      if (Math.abs(mid - cam.centerTick) * cam.pxPerTick > VIEW_H / 2) offScreen++;
      if (cam.centerTick !== lastCenter || cam.pxPerTick !== lastPpt) moved++;
      lastCenter = cam.centerTick;
      lastPpt = cam.pxPerTick;
    });
    expect(offScreen).toBe(0);
    expect(moved).toBe(0);
    expect(cam.centerTick).toBe((LOW + HIGH) / 2);
  });

  it("closes back in on the body once the market settles", () => {
    const cam = new Camera();
    let t = drive(cam, 0, 10_000, walking);
    const wide = cam.pxPerTick;
    t = drive(cam, t, 32_000, () => LOW); // past the 30s memory
    const body = (VIEW_H * BIRDS_EYE.frac) / (HALF_SPAN * 2);
    expect(wide).toBeLessThan(body / 4);
    expect(Math.abs(cam.pxPerTick / body - 1)).toBeLessThan(0.01);
    expect(cam.centerTick).toBe(LOW);
  });

  it("forgets the range of a book it no longer shows", () => {
    const cam = new Camera();
    let t = drive(cam, 0, 10_000, walking);
    cam.forgetTravel();
    t = drive(cam, t, 2_000, () => LOW);
    const body = (VIEW_H * BIRDS_EYE.frac) / (HALF_SPAN * 2);
    expect(Math.abs(cam.pxPerTick / body - 1)).toBeLessThan(0.01);
  });
});

describe("camera zoom-out reach", () => {
  it("zooms out far enough to hold the whole book on screen", () => {
    const cam = new Camera();
    // A cent to past $21M: the extent a live BTC/USD book really rests over.
    const lo = 1;
    const hi = 2_100_000_000;
    cam.setBounds(lo, hi);
    let t = drive(cam, 0, 200, () => LOW);
    for (let i = 0; i < 20; i++) cam.wheelZoom(100_000);
    t = drive(cam, t, 3_000, () => LOW);
    const onScreen = (hi - lo) * cam.pxPerTick;
    expect(onScreen).toBeLessThanOrEqual(VIEW_H);
    expect(onScreen).toBeGreaterThan(VIEW_H * 0.7);
    // Still following, and the frame stands over the book rather than over
    // the mid: both ends of the extent are on screen.
    expect(cam.detached).toBe(false);
    const yOf = (tick: number): number => VIEW_H / 2 - (tick - cam.centerTick) * cam.pxPerTick;
    expect(yOf(hi)).toBeGreaterThanOrEqual(0);
    expect(yOf(lo)).toBeLessThanOrEqual(VIEW_H);
  });
});
