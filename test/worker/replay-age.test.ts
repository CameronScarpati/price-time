import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Engine } from "../../src/engine/engine";
import { Pipeline } from "../../src/worker/pipeline";

/**
 * A snapshot does not say when each of its orders began to rest; every seed
 * order carries the snapshot's own timestamp. Live, that moment is now, so
 * an age counted from it starts near zero. A recording's snapshot was taken
 * whenever the recording was made, and an age counted from that moment on
 * the wall clock reads as the age of the file: weeks of "waiting" for an
 * order the viewer has watched for seconds. In a replay the only waiting the
 * piece has witnessed starts when the seed is applied.
 */

let pipeline: Pipeline | null = null;
afterEach(() => {
  pipeline?.stop();
  pipeline = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("order age in a replayed capture", () => {
  it("counts a seeded order's wait from the seed, not from the recording's date", async () => {
    const jsonl = gunzipSync(readFileSync("test/fixtures/btcusd-120s.jsonl.gz"));
    vi.useFakeTimers();
    vi.stubGlobal("fetch", async () => new Response(jsonl));
    const p = new Pipeline();
    pipeline = p;
    p.start("replay", 1, "capture.jsonl");
    await vi.advanceTimersByTimeAsync(3_000);

    expect((p as unknown as { mode: string }).mode).toBe("replay");
    const engine = (p as unknown as { engine: Engine }).engine;
    // Any order still in the book that the seed put there: the lowest id is
    // the oldest order on the venue, so it came from the snapshot.
    let oldest = Infinity;
    for (const id of engine.store.idToSlot.keys()) oldest = Math.min(oldest, id);
    const seen = p.inspectById(oldest);
    expect(seen).not.toBeNull();
    expect(seen!.ageSec).toBeGreaterThanOrEqual(0);
    expect(seen!.ageSec).toBeLessThanOrEqual(3.1);
  });
});
