import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { sampleCount } from "./sample-count";

type Report = Parameters<typeof sampleCount>[0];

const recorded = JSON.parse(
  readFileSync(new URL("../../docs/perf/soak-2026-12-24T1407.json", import.meta.url), "utf8"),
) as Report;

function without(lost: (index: number, atSec: number) => boolean): Report {
  return { ...recorded, detail: recorded.detail.filter((s, i) => !lost(i, s.atSec)) };
}

describe("the soak's sample count", () => {
  it("accepts the recorded hour of 354 samples, which lost none", () => {
    expect(recorded.detail.length).toBe(354);
    const { expected, enough } = sampleCount(recorded);
    expect(Math.abs(expected - 354)).toBeLessThan(1);
    expect(enough).toBe(true);
  });

  it.each([
    ["a two-minute outage", without((_, atSec) => atSec > 1000 && atSec <= 1120)],
    ["a run that stopped sampling early", without((_, atSec) => atSec > 3000)],
    ["a run that began sampling late", without((_, atSec) => atSec < 600)],
    ["one sample in twenty", without((i) => i % 20 === 7)],
    ["every second sample", without((i) => i % 2 === 1)],
    ["every sample", without(() => true)],
  ])("refuses %s lost", (_, report) => {
    expect(sampleCount(report).enough).toBe(false);
  });
});
