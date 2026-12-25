import { describe, expect, it } from "vitest";
import type { EngineEvent, Micro, Milliseconds, PriceTick, Sats, Seconds } from "../../src/engine/types";
import type { TapeRow, WorkerToMain } from "../../src/worker/protocol";

/** The compiler runs these: `pnpm typecheck` fails when a line marked as an
 * error stops being one. */

const tick: PriceTick = 6_500_000;
const sats: Sats = 100;
const ms: Milliseconds = 1_000;
const seconds: Seconds = 1;
const micro: Micro = 1_000_000;

describe("units", () => {
  it("one unit does not fit where another is wanted", () => {
    // @ts-expect-error a size is not a price
    const price: PriceTick = sats;
    // @ts-expect-error a price is not a size
    const size: Sats = tick;
    // @ts-expect-error milliseconds are not seconds
    const s: Seconds = ms;
    // @ts-expect-error seconds are not milliseconds
    const m: Milliseconds = seconds;
    // @ts-expect-error microseconds are not milliseconds
    const n: Milliseconds = micro;
    const converted: Seconds = ms / 1000;
    expect([price, size, s, m, n, converted]).toHaveLength(6);
  });
});

describe("the worker's messages", () => {
  /** The element type of every array reachable from T, frame bytes aside. */
  type ArraysIn<T> = T extends ArrayBuffer | number | string
    ? never
    : T extends readonly (infer E)[]
      ? E | ArraysIn<E>
      : T extends object
        ? { [K in keyof T]: ArraysIn<T[K]> }[keyof T]
        : never;
  type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

  it("carry one list, the tape, and no engine event", () => {
    const onlyTheTape: Same<ArraysIn<WorkerToMain>, TapeRow> = true;
    const noEvent: Same<Extract<ArraysIn<WorkerToMain>, EngineEvent>, never> = true;
    expect([onlyTheTape, noEvent]).toEqual([true, true]);
  });
});
