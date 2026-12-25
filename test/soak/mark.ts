import type { AnomalyKind } from "../../src/engine/types";

/**
 * The soak's pass mark, the only place its numbers are set. The live soak
 * asserts it (soak.test.ts) and docs/reconstruction.md gives the reasons.
 */
export const SOAK_MARK = {
  /** Least share of samples within one tick of the venue, both sides. */
  matchRatio: 0.98,
  /** Breaks in the venue's event chain. */
  gaps: 0,
  /** A run must be fewer than this many samples short of its own pace:
   * room for a failed fetch or two, and the ends. */
  lostSamples: 5,
  /** `remove-unknown-order` per 10,000 messages must stay under this. The
   * recorded runs that matched the venue reach 19.3. */
  unknownRemovesPer10k: 25,
} as const;

/** The harness waits this long between two samples, before it fetches. */
export const SAMPLE_WAIT_SEC = 10;

/**
 * Whether a soak lost samples. Each sample costs the wait and then a REST
 * fetch, so a run takes fewer than one per wait, by an amount that depends on
 * how quickly the venue answered. The expected count therefore comes from the
 * run's own interval between samples.
 *
 * A gap well over the usual one is a lost sample and must not lengthen the
 * interval it is judged by. "Usual" is held to at most one and a half waits,
 * so a run that lost every second sample cannot pass off the double gap as
 * its pace.
 */
export function sampleCount(report: { minutes: number; detail: readonly { atSec: number }[] }): {
  expected: number;
  enough: boolean;
} {
  const longest = 1.5 * SAMPLE_WAIT_SEC;
  let previous = 0;
  const healthy: number[] = [];
  for (const { atSec } of report.detail) {
    const gap = atSec - previous;
    previous = atSec;
    if (gap <= longest) healthy.push(gap);
  }
  const intervalSec =
    healthy.length === 0 ? longest : healthy.reduce((sum, gap) => sum + gap, 0) / healthy.length;
  const expected = (report.minutes * 60) / intervalSec;
  return { expected, enough: report.detail.length > expected - SOAK_MARK.lostSamples };
}

export interface SoakReport {
  minutes: number;
  matchRatio: number;
  stats: { messages: number; gaps: number };
  anomalies: Partial<Record<AnomalyKind, number>>;
  detail: readonly { atSec: number }[];
}

/** `remove-unknown-order` per 10,000 messages. */
export function unknownRemoveRate(report: SoakReport): number {
  const count = report.anomalies["remove-unknown-order"] ?? 0;
  return (count * 10_000) / Math.max(report.stats.messages, 1);
}

/** What a run misses of the mark, one line each. Empty is a pass. */
export function soakFailures(report: SoakReport): string[] {
  const failures: string[] = [];
  if (report.matchRatio < SOAK_MARK.matchRatio)
    failures.push(`match ratio ${report.matchRatio.toFixed(3)}, at least ${SOAK_MARK.matchRatio} asked`);
  if (report.stats.gaps > SOAK_MARK.gaps) failures.push(`gaps ${report.stats.gaps}, none allowed`);
  const { expected, enough } = sampleCount(report);
  if (!enough) failures.push(`samples ${report.detail.length} of ${expected.toFixed(0)}`);
  const rate = unknownRemoveRate(report);
  if (rate >= SOAK_MARK.unknownRemovesPer10k)
    failures.push(
      `remove-unknown-order ${rate.toFixed(1)} per 10,000 messages, under ${SOAK_MARK.unknownRemovesPer10k} asked`,
    );
  return failures;
}
