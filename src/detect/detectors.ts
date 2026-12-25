import type { EngineEvent, PriceTick, Sats, Side, Milliseconds } from "../engine/types";
import { Side as S } from "../engine/types";
import { formatDecimal } from "../sources/bitstamp/decimal";

/**
 * Phenomenon detectors (docs/design.md §11): small state machines over the
 * engine's event stream that notice the moments worth narrating — a sweep, a
 * refill, a cancel storm, a vacuum, a quiet market — and produce the captions
 * and the screen-reader narration. Detection is data; whether a caption shows
 * (only while the viewer is engaged) and how it fades is presentation and
 * lives with the UI (ui.ts, style.css).
 *
 * All time here is the market's, in wall-clock milliseconds: an event's is
 * when it arrived, and a glance's is the moment the frame shows. The two run
 * together except while a pause is caught up, when both lag the clock and
 * run faster than it, so a duration or a pace is still the market's own.
 * The one exception is the caption cooldown: it paces the reading, so it
 * runs on the viewer's clock, which the pipeline hands in beside the other.
 */

export interface BookGlance {
  midTick: PriceTick;
  spreadTicks: number;
  bidDepthNearSats: Sats;
  askDepthNearSats: Sats;
  lastTradeTick: PriceTick | null;
}

interface SweepState {
  aggressor: Side;
  ticks: Set<PriceTick>;
  sats: Sats;
  startedMs: Milliseconds;
  /** When its last trade so far arrived; the sweep ended there. */
  lastMs: Milliseconds;
  /** Near-side depth when the sweep ended; the refill detector's baseline. */
  depthAfter?: Sats;
}

/** Caption-grade quantity: a narrated sentence rounds ("2.78 BTC"), because
 * eight satoshi decimals mid-sentence read as machine output, not narration.
 * The tape keeps full precision; this helper is caption-only. */
const btc = (sats: Sats): string => {
  const v = sats / 1e8;
  const s = v >= 1 ? v.toFixed(2) : v >= 0.01 ? v.toFixed(3) : v.toFixed(5);
  return `${s.replace(/0+$/, "").replace(/\.$/, "")} BTC`;
};

/** How long the narration leads with a new caption. Longer than the 4s the
 * page leaves between two sentences, so each caption gets into one. */
const CAPTION_NARRATED_MS = 8_000;

/** How long the near book must have stood on both sides before one side
 * emptying counts as a vacuum. Long enough for a book assembling from
 * nothing to have formed: the synthetic understudy's median cold start holds
 * ~31 orders at 5s, ~43 at 10s and ~64 at steady state (measured, seeds
 * 1-30), and a 5s baseline still narrated a thin book's sides being swept
 * clean from 6s on. A live book arrives whole in its seed, so live only waits
 * this out after a (re)seed. */
const VACUUM_BASELINE_MS = 10_000;

/** How long withdrawals are counted before there is a usual pace to compare
 * with: three of the ten-second windows a storm is measured in. */
const CANCEL_BASELINE_MS = 30_000;

/** How fast the usual pace follows the current one: the time constant of its
 * average. By elapsed time, so the frame rate has no say in it. */
const CANCEL_PACE_TAU_MS = 16_700;

export class Detectors {
  private caption: { text: string; id: number } | null = null;
  private captionSeq = 0;
  private captionAtMs: Milliseconds = 0;
  /** When each kind of caption last spoke, on the viewer's clock. */
  private lastCaptionAt = new Map<string, Milliseconds>();
  private viewerMs: Milliseconds = 0;

  private sweep: SweepState | null = null;
  private watchingRefill: SweepState | null = null;

  private cancelTimes: number[] = [];
  /** The pace the storm is judged against, null until it has been measured. */
  private cancelBaselinePerSec: number | null = null;
  /** Cancels since the first look, while that measurement runs. */
  private cancelsWatched = 0;
  private cancelsWatchedSinceMs: Milliseconds | null = null;
  private cancelPaceAtMs: Milliseconds = 0;
  private msgTimes: number[] = [];
  private lastTradeTick: PriceTick | null = null;
  private quietSince: number | null = null;
  /** Since when the near book has stood on both sides — the vacuum's
   * baseline. A side that never stood cannot "just empty": at cold start the
   * book assembles from nothing and one side routinely fills first. Without
   * this, 7 of 30 synthetic seeds narrated a vacuum in their first half
   * second (measured: 90s fake-timer runs of the pipeline, seeds 1-30). */
  private twoSidedSinceMs: Milliseconds | null = null;

  /** Feed one batch of engine events that arrived at `nowMs`. */
  observe(events: readonly EngineEvent[], nowMs: Milliseconds, viewerMs: Milliseconds = nowMs): void {
    this.viewerMs = viewerMs;
    for (const event of events) {
      if (event.kind === "trade") {
        this.msgTimes.push(nowMs);
        this.lastTradeTick = event.tick;
        this.observeTrade(event.tick, event.sats, event.aggressor, nowMs);
      } else if (event.kind === "canceled") {
        this.msgTimes.push(nowMs);
        this.cancelTimes.push(nowMs);
        this.cancelsWatched++;
      } else if (event.kind === "rested" || event.kind === "resized" || event.kind === "taken") {
        this.msgTimes.push(nowMs);
      }
    }
  }

  private observeTrade(tick: PriceTick, sats: Sats, aggressor: Side, nowMs: Milliseconds): void {
    if (this.sweep !== null && (this.sweep.aggressor !== aggressor || nowMs - this.sweep.startedMs > 400)) {
      this.finishSweep();
    }
    if (this.sweep === null) {
      this.sweep = { aggressor, ticks: new Set(), sats: 0, startedMs: nowMs, lastMs: nowMs };
    }
    this.sweep.ticks.add(tick);
    this.sweep.sats += sats;
    this.sweep.lastMs = nowMs;
  }

  private finishSweep(): void {
    const s = this.sweep;
    this.sweep = null;
    // Three levels AND meaningful size: tiny orders tick through levels
    // constantly on a fine-tick book, and narrating those is noise.
    if (s === null || s.ticks.size < 3 || s.sats < 20_000_000) return;
    const ms = Math.max(s.lastMs - s.startedMs, 1);
    const verb = s.aggressor === S.Bid ? "buy" : "sell";
    this.say(
      "sweep",
      `a ${verb} just swept ${s.ticks.size} levels: ${btc(s.sats)} in ${ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`}`,
      8_000,
    );
    this.watchingRefill = s;
  }

  /** Called once per frame with the current book glance. */
  glance(book: BookGlance, nowMs: Milliseconds, viewerMs: Milliseconds = nowMs): void {
    this.viewerMs = viewerMs;
    if (this.sweep !== null && nowMs - this.sweep.startedMs > 400) this.finishSweep();

    // Refill: the near-book recovers to its pre-sweep neighborhood.
    const w = this.watchingRefill;
    if (w !== null) {
      const near = w.aggressor === S.Bid ? book.askDepthNearSats : book.bidDepthNearSats;
      const elapsed = nowMs - w.lastMs;
      if (w.depthAfter === undefined) {
        w.depthAfter = near;
      } else if (near >= w.depthAfter + w.sats * 0.7 && elapsed > 5_000) {
        this.say("refill", `the hole just refilled: ${(elapsed / 1000).toFixed(0)}s to heal`, 20_000);
        this.watchingRefill = null;
      } else if (elapsed > 120_000) {
        this.watchingRefill = null;
      }
    }

    // Cancel storm: pace of withdrawals against a slow baseline. "The usual
    // pace" is a claim about this market, so it has to be watched first: the
    // baseline opens at the mean of the first half minute and follows slowly
    // from there.
    this.cancelTimes = this.cancelTimes.filter((t) => nowMs - t < 10_000);
    const cancelsPerSec = this.cancelTimes.length / 10;
    if (this.cancelBaselinePerSec === null) {
      this.cancelsWatchedSinceMs ??= nowMs;
      const watchedMs = nowMs - this.cancelsWatchedSinceMs;
      if (watchedMs >= CANCEL_BASELINE_MS) {
        this.cancelBaselinePerSec = this.cancelsWatched / (watchedMs / 1000);
        this.cancelPaceAtMs = nowMs;
      }
    } else {
      const keep = Math.exp(-(nowMs - this.cancelPaceAtMs) / CANCEL_PACE_TAU_MS);
      this.cancelPaceAtMs = nowMs;
      const usual = this.cancelBaselinePerSec * keep + cancelsPerSec * (1 - keep);
      this.cancelBaselinePerSec = usual;
      if (cancelsPerSec > usual * 3 && this.cancelTimes.length > 120) {
        this.say(
          "cancel-storm",
          `${this.cancelTimes.length} quotes pulled in 10s: ${(cancelsPerSec / Math.max(usual, 0.1)).toFixed(0)}× the usual pace`,
          30_000,
        );
      }
    }

    // Vacuum: one side of the near book empties while the other stands —
    // an event, so it needs a two-sided book to empty FROM. The baseline
    // resets on entering the vacuum, so a book that stays lopsided is said
    // once, not every cooldown. Both sides zero means there is no two-sided
    // touch to measure, which is also what a side swept out entirely looks
    // like: that holds the baseline, so the frame the wiped side starts to
    // refill is the vacuum. A book that is really new resets it
    // (restart).
    const { bidDepthNearSats: bid, askDepthNearSats: ask } = book;
    const thin = Math.min(bid, ask);
    const thick = Math.max(bid, ask);
    if (thick > 0 && thin / thick < 0.1) {
      const stood = this.twoSidedSinceMs !== null && nowMs - this.twoSidedSinceMs >= VACUUM_BASELINE_MS;
      this.twoSidedSinceMs = null;
      if (stood && thick > 10_000_000) {
        const side = bid < ask ? "bid" : "offer";
        this.say("vacuum", `the ${side} side just emptied near the touch: a liquidity vacuum`, 30_000);
      }
    } else if (thick > 0) {
      this.twoSidedSinceMs ??= nowMs;
    }

    // Quiet: a market where single orders become events.
    this.msgTimes = this.msgTimes.filter((t) => nowMs - t < 10_000);
    if (this.msgTimes.length < 40) {
      this.quietSince ??= nowMs;
      if (nowMs - this.quietSince > 30_000) {
        this.say("quiet", "a quiet market: single orders are events now", 120_000);
      }
    } else {
      this.quietSince = null;
    }
  }

  /** The watch was broken: the book was replaced wholesale (a seed, including
   * every source's first), or the market stood still while nobody looked.
   * Nothing before that is a baseline for what comes after. */
  restart(): void {
    this.twoSidedSinceMs = null;
    this.sweep = null;
    this.watchingRefill = null;
    this.cancelTimes = [];
    this.cancelBaselinePerSec = null;
    this.cancelsWatched = 0;
    this.cancelsWatchedSinceMs = null;
    this.msgTimes = [];
    this.quietSince = null;
  }

  /** Another source took over: its market has no past here yet. The caption
   * cooldowns stay, since they are about the viewer. */
  sourceReplaced(): void {
    this.restart();
    this.lastTradeTick = null;
    this.caption = null;
  }

  private say(key: string, text: string, cooldownMs: Milliseconds): void {
    const last = this.lastCaptionAt.get(key);
    if (last !== undefined && this.viewerMs - last < cooldownMs) return;
    this.lastCaptionAt.set(key, this.viewerMs);
    this.caption = { text, id: ++this.captionSeq };
    this.captionAtMs = this.viewerMs;
  }

  /** The most recent caption (the UI decides whether and how long it shows). */
  currentCaption(): { text: string; id: number } | null {
    return this.caption;
  }

  /** One plain sentence describing the market right now — the ARIA live
   * region's content, and the design's forcing function: if this sentence
   * can't be said, the visual probably isn't saying it either. */
  narrate(book: BookGlance, priceDecimals: number): string {
    if (book.midTick === 0) return "waiting for the book";
    const dollars = (ticks: PriceTick): string => `$${formatDecimal(Math.round(ticks), priceDecimals)}`;
    const news =
      this.caption !== null && this.viewerMs - this.captionAtMs < CAPTION_NARRATED_MS
        ? `${this.caption.text}; `
        : "";
    const bid = book.bidDepthNearSats;
    const ask = book.askDepthNearSats;
    let lean = "evenly stacked";
    if (bid > ask * 2) lean = `bids stacked ${(bid / Math.max(ask, 1)).toFixed(0)} to 1`;
    else if (ask > bid * 2) lean = `offers stacked ${(ask / Math.max(bid, 1)).toFixed(0)} to 1`;
    const last = this.lastTradeTick !== null ? `, last trade ${dollars(this.lastTradeTick)}` : "";
    return `${news}spread ${dollars(book.spreadTicks)}, ${lean}${last}`;
  }
}
