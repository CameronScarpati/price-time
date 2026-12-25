/** The harness waits this long between two samples, before it fetches. */
export const SAMPLE_WAIT_SEC = 10;

/** Samples a healthy run may miss: a failed fetch or two, and the ends. */
const TOLERATED_LOSSES = 5;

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
  return { expected, enough: report.detail.length > expected - TOLERATED_LOSSES };
}
