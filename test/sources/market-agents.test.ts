import { describe, expect, it } from "vitest";
import { Engine } from "../../src/engine/engine";
import type { Command, EngineEvent } from "../../src/engine/types";
import { QUIET_BTCUSD, SyntheticMarket } from "../../src/sources/synthetic/market";

/** The simulated market driven straight into the internal matcher, in engine
 * time and from fixed seeds. */

const STEP_MICRO = 33_000;

function simulate(
  seed: number,
  seconds: number,
  observe: (cmd: Command, events: readonly EngineEvent[]) => void,
  opts: { excitationHeld?: boolean; takersPerSec?: number } = {},
): void {
  const engine = new Engine("internal");
  const market = new SyntheticMarket({
    seed,
    calibration: { ...QUIET_BTCUSD, takersPerSec: opts.takersPerSec ?? QUIET_BTCUSD.takersPerSec },
  });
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
  const SEEDS = Array.from({ length: 10 }, (_, i) => 101 + i);

  /** How many times the calibrated rate takers arrive at over the long run. */
  function lift(opts: { excitationHeld?: boolean; takersPerSec: number }): number {
    // About the same number of arrivals at every rate.
    const seconds = Math.round(130 / opts.takersPerSec);
    let takers = 0;
    for (const seed of SEEDS) {
      simulate(
        seed,
        seconds,
        (cmd) => {
          if (cmd.kind === "place" && (cmd.tif === "ioc" || cmd.tick === null)) takers++;
        },
        opts,
      );
    }
    return takers / (SEEDS.length * seconds * opts.takersPerSec);
  }

  /** The calibration's lowest, the quiet preset's, and its highest. */
  const RATES = [0.05, QUIET_BTCUSD.takersPerSec, 0.6];

  it.each(RATES)(
    "control: at %d a second, without the lift from each trade, it is near it",
    (takersPerSec) => {
      const seen = lift({ excitationHeld: true, takersPerSec });
      expect(seen).toBeGreaterThan(0.8);
      expect(seen).toBeLessThan(1.4);
    },
  );

  // One taker brings 0.3 more, which bring 0.3 of theirs: 1.43 times.
  it.each(RATES)("at %d a second, trading brings the same share of further trading", (takersPerSec) => {
    const seen = lift({ takersPerSec });
    expect(seen).toBeGreaterThan(1.25);
    expect(seen).toBeLessThan(1.8);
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

  it("a rejected quote is never cancelled later", () => {
    expect(unknownCancels().ofRejected).toBe(0);
  });
});
