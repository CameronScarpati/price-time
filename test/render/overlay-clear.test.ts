import { describe, expect, it } from "vitest";
import { rightEdgeClear } from "../../src/render/overlay";

/** The tape panel at the right edge of a 1440px frame, as laid out on a
 * desktop: its left side at 1233, from y 490 to 820. */
const TAPE = { left: 1233, top: 490, bottom: 820 };

describe("right-edge words and the tape", () => {
  it("end short of the tape when their line runs behind it", () => {
    expect(rightEdgeClear(1440, 600, 8, 8, TAPE)).toBe(1225);
  });

  it("move for a line that grazes the tape's top or bottom edge", () => {
    expect(rightEdgeClear(1440, 484, 8, 8, TAPE)).toBe(1225);
    expect(rightEdgeClear(1440, 826, 8, 8, TAPE)).toBe(1225);
  });

  it("keep the frame's edge above and below the tape, and with no tape", () => {
    expect(rightEdgeClear(1440, 300, 8, 8, TAPE)).toBe(1432);
    expect(rightEdgeClear(1440, 830, 8, 8, TAPE)).toBe(1432);
    expect(rightEdgeClear(1440, 600, 8, 8, null)).toBe(1432);
  });
});
