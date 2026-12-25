import { describe, expect, it } from "vitest";
import { Engine } from "../../src/engine/engine";
import type { Command, EngineEvent } from "../../src/engine/types";
import { QUIET_BTCUSD, SyntheticMarket } from "../../src/sources/synthetic/market";

/** The simulated market driven straight into the internal matcher, in engine
 * time and from fixed seeds. */

const STEP_MICRO = 33_000;

function simulate(
  seed: number, seconds: number,
  observe: (cmd: Command, events: readonly EngineEvent[]) => void,
  opts: { excitationHeld?: boolean } = {},
): void {
  const engine = new Engine("internal");
  const market = new SyntheticMarket({ seed });
  const internals = market as unknown as { excitation: number };
  market.start((event) => {
    if (event.type !== "command") return;
    const events = engine.apply(event.cmd);
    const excitation = internals.excitation;
    market.feedback(events);
    if (opts.excitationHeld) internals.excitation = excitation;
    observe(event.cmd, events);
  });
  for (let t = STEP_MICRO; t < seconds * 1e6; t += STEP_MICRO) market.generate(t);
  market.stop();
}

describe("the simulated taker rate", () => {
  const SEEDS = [101, 102, 103, 104, 105, 106, 107, 108, 109, 110];
  const SECONDS = 600;
  const LIMIT = 2 * QUIET_BTCUSD.takersPerSec;

  function takersPerSec(opts: { excitationHeld?: boolean }): number {
    let takers = 0;
    for (const seed of SEEDS) {
      simulate(seed, SECONDS, (cmd) => {
        if (cmd.kind === "place" && (cmd.tif === "ioc" || cmd.tick === null)) takers++;
      }, opts);
    }
    return takers / (SEEDS.length * SECONDS);
  }

  it("control: without the lift from each trade it stays within twice the calibrated rate", () => {
    const rate = takersPerSec({ excitationHeld: true });
    expect(rate).toBeGreaterThan(QUIET_BTCUSD.takersPerSec / 2);
    expect(rate).toBeLessThan(LIMIT);
  });

  // src/sources/synthetic/market.ts:170: each trade lifts the taker rate by more than decays before the next one, so trading sustains itself far above its calibration.
  it.fails("stays within twice the calibrated rate over the long run", () => {
    expect(takersPerSec({})).toBeLessThan(LIMIT);
  });
});

describe("rejected post-only quotes", () => {
  /** Cancels the engine answered `unknown-order`, by what became of the order. */
  function unknownCancels() {
    const rejected = new Set<number>();
    const seen = { rejectedQuotes: 0, acceptedCancels: 0, ofRejected: 0, ofOthers: 0 };
    simulate(101, 600, (cmd, events) => {
      for (const event of events) {
        if (event.kind === "canceled") seen.acceptedCancels++;
        if (event.kind !== "rejected") continue;
        if (event.reason === "post-only-cross") {
          rejected.add(event.id);
          seen.rejectedQuotes++;
        } else if (cmd.kind === "cancel" && event.reason === "unknown-order") {
          if (rejected.has(event.id)) seen.ofRejected++;
          else seen.ofOthers++;
        }
      }
    });
    return seen;
  }

  it("control: quotes do get rejected, and an accepted order is always there to cancel", () => {
    const seen = unknownCancels();
    expect(seen.rejectedQuotes).toBeGreaterThan(0);
    expect(seen.acceptedCancels).toBeGreaterThan(0);
    expect(seen.ofOthers).toBe(0);
  });

  // src/sources/synthetic/market.ts:247: a placed quote is recorded as resting after the engine has already rejected it, so its maker later cancels an order that never existed.
  it.fails("a rejected quote is never cancelled later", () => {
    expect(unknownCancels().ofRejected).toBe(0);
  });
});
