import { afterEach, describe, expect, it, vi } from "vitest";
import { checkInvariants } from "../../src/engine/invariants";
import type { Command } from "../../src/engine/types";
import type { SourceEvent } from "../../src/sources/source";
import { closeRig, openRig } from "../harness";

/** A seed fixes the simulation: the same market whenever the page is opened
 * and however unevenly its timers fire. */

afterEach(closeRig);

/** Every command of the first minute, with the pump firing every `gapsMs`. */
function commands(startMs: number, gapsMs: number[]): Command[] {
  const rig = openRig();
  vi.setSystemTime(startMs);
  const seen: Command[] = [];
  const pipeline = rig.pipeline as unknown as {
    applyEvent(event: SourceEvent, atMs: number): void;
    pump(): void;
  };
  const apply = pipeline.applyEvent.bind(rig.pipeline);
  pipeline.applyEvent = (event, atMs) => {
    if (event.type === "command") seen.push(event.cmd);
    apply(event, atMs);
  };
  rig.pipeline.start("synthetic", 42);
  let elapsed = 0;
  for (let i = 0; elapsed < 60_000; i++) {
    const gap = Math.min(gapsMs[i % gapsMs.length], 60_000 - elapsed);
    elapsed += gap;
    vi.setSystemTime(startMs + elapsed);
    pipeline.pump();
  }
  expect(checkInvariants(rig.internals.engine)).toEqual([]);
  return seen;
}

describe("the simulation behind a seed", () => {
  it("does not depend on when it starts or how evenly timers fire", () => {
    const even = commands(Date.UTC(2026, 0, 5), [33]);
    expect(even.length).toBeGreaterThan(500);
    expect(commands(Date.UTC(2026, 0, 5), [33, 41, 34, 120, 33, 250])).toEqual(even);
    expect(commands(Date.UTC(2027, 6, 9, 3, 1, 7, 13), [16, 50])).toEqual(even);
  });
});
