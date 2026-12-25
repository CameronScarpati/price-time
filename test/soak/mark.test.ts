import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { sampleCount, soakFailures, unknownRemoveRate } from "./mark";
import type { SoakReport } from "./mark";

const load = (run: string): SoakReport =>
  JSON.parse(
    readFileSync(new URL(`../../docs/perf/soak-${run}.json`, import.meta.url), "utf8"),
  ) as SoakReport;

const recorded = load("2026-12-24T1407");

function without(lost: (index: number, atSec: number) => boolean): SoakReport {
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

describe("the soak's pass mark", () => {
  it.each(["2026-08-08T1705", "2026-08-10T2211", "2026-12-14T2155", "2026-12-24T1347", "2026-12-24T1407"])(
    "passes the recorded run of %s",
    (run) => {
      expect(soakFailures(load(run))).toEqual([]);
    },
  );

  it("fails the two recorded runs that lost the market", () => {
    expect(soakFailures(load("2026-12-14T1650"))).toEqual([
      expect.stringContaining("match ratio 0.483"),
      expect.stringContaining("remove-unknown-order 50.8"),
    ]);
    expect(soakFailures(load("2026-12-14T2116"))).toEqual([expect.stringContaining("match ratio 0.49")]);
  });

  it.each([
    ["too few matches", { matchRatio: 0.979 }, "match ratio"],
    ["one gap", { stats: { messages: 1_525_177, gaps: 1 } }, "gaps 1"],
    ["lost samples", { detail: recorded.detail.slice(0, 348) }, "samples 348"],
    ["too many unknown removes", { anomalies: { "remove-unknown-order": 3_813 } }, "remove-unknown-order"],
    ["a feed that said nothing", { matchRatio: 0, detail: [] }, "match ratio"],
  ])("fails a run with %s", (_, change, line) => {
    expect(soakFailures({ ...recorded, ...change }).join("\n")).toContain(line);
  });

  it("allows what sits on the right side of each number", () => {
    const edge = { ...recorded, matchRatio: 0.98, anomalies: { "remove-unknown-order": 3_812 } };
    expect(unknownRemoveRate(edge)).toBeLessThan(25);
    expect(soakFailures(edge)).toEqual([]);
  });
});
