import { describe, expect, it } from "vitest";
import { TopOfBookHistory } from "../../src/sources/bitstamp/asof";

const MS = 1_000;
const T = 1_786_402_450_097_000;
const top = (bidTick: number, askTick: number) => ({ bidTick, askTick });

describe("the local top of book at a past venue moment", () => {
  it("is the book after the last message at or before that moment", () => {
    const h = new TopOfBookHistory();
    h.record(T, top(100, 110));
    h.record(T + 500 * MS, top(101, 110));
    expect(h.asOf(T + 499 * MS + 999)).toEqual(top(100, 110));
    expect(h.asOf(T + 500 * MS + 300)).toEqual(top(101, 110));
    expect(h.asOf(T + 60_000 * MS)).toEqual(top(101, 110));
  });

  it("has nothing to say about a moment before its first entry", () => {
    const h = new TopOfBookHistory();
    expect(h.asOf(T)).toBeUndefined();
    h.record(T, top(100, 110));
    expect(h.asOf(T - MS)).toBeUndefined();
  });

  it("treats messages sharing a millisecond as one moment, ending in the last state", () => {
    const h = new TopOfBookHistory();
    h.record(T, top(100, 110));
    h.record(T, top(100, 108));
    expect(h.asOf(T)).toEqual(top(100, 108));
  });

  it("reports a one-sided book as no book, not as no evidence", () => {
    const h = new TopOfBookHistory();
    h.record(T, null);
    expect(h.asOf(T + MS)).toBeNull();
  });

  it("never files a late-replayed message before the newest stamp it has seen", () => {
    const h = new TopOfBookHistory();
    h.record(T + 100 * MS, top(100, 110));
    h.record(T, top(100, 109));
    expect(h.asOf(T + 50 * MS)).toBeUndefined();
    expect(h.asOf(T + 100 * MS)).toEqual(top(100, 109));
  });

  it("lets old entries go but keeps the one that still stands for a quiet stretch", () => {
    const h = new TopOfBookHistory();
    h.record(T, top(100, 110));
    h.record(T + 1_000 * MS, top(101, 110));
    h.record(T + 30_000 * MS, top(102, 110));
    // The first entry is past the horizon and superseded; the second is past
    // it too, and is still the book for the 29 seconds that followed it.
    expect(h.asOf(T + 500 * MS)).toBeUndefined();
    expect(h.asOf(T + 25_000 * MS)).toEqual(top(101, 110));
  });
});
