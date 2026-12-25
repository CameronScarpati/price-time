import type { PriceTick, Micro } from "../../engine/types";
/**
 * The local top of book as it stood after each recent stream message, so it
 * can be compared with a REST book at that book's own moment.
 *
 * The venue's REST book is not its book at the moment the response arrives.
 * It carries a timestamp, and live that was between 0.2 and 1.8 seconds
 * behind the stream. Comparing it with the local book as it is now compares
 * two different moments, and in a moving market those differ even when the
 * local book is exactly right.
 *
 * This holds facts already computed (the top of book after a message) and
 * hands one back unchanged. Nothing is interpolated between entries: the
 * book at a moment is the book after the last message at or before it.
 */
export interface TopOfBook {
  bidTick: PriceTick;
  askTick: PriceTick;
}

interface Entry {
  micro: Micro;
  top: TopOfBook | null;
}

/** How far back the record reaches behind the newest message, in venue time. */
const HORIZON_MICRO = 10_000_000;

export class TopOfBookHistory {
  private entries: Entry[] = [];

  clear(): void {
    this.entries = [];
  }

  /** The top of book after the message stamped `micro` was applied. */
  record(micro: Micro, top: TopOfBook | null): void {
    const last = this.entries[this.entries.length - 1];
    // A drain can replay a deletion stamped before the seed it lands on.
    // The state it leaves is the state from the newest stamp seen onward.
    const at = last === undefined ? micro : Math.max(micro, last.micro);
    // Stream stamps are whole milliseconds, so messages sharing one are one
    // moment here, and the state after the last of them stands for it.
    if (last !== undefined && Math.floor(last.micro / 1000) === Math.floor(at / 1000)) {
      last.micro = at;
      last.top = top;
    } else {
      this.entries.push({ micro: at, top });
    }
    // Keep one entry at or beyond the horizon: in a quiet market it is still
    // the book for every moment since.
    const horizon = at - HORIZON_MICRO;
    let drop = 0;
    while (drop + 1 < this.entries.length && this.entries[drop + 1].micro <= horizon) drop++;
    if (drop > 0) this.entries.splice(0, drop);
  }

  /** Whether a message stamped at or after `micro` has been recorded. */
  reaches(micro: Micro): boolean {
    const last = this.entries[this.entries.length - 1];
    return last !== undefined && last.micro >= micro;
  }

  /**
   * The top of book at venue time `micro`. `undefined` when the record does
   * not reach back that far, which is no evidence about the book at all;
   * `null` when the book had only one side then.
   */
  asOf(micro: Micro): TopOfBook | null | undefined {
    const ms = Math.floor(micro / 1000);
    for (let i = this.entries.length - 1; i >= 0; i--) {
      if (Math.floor(this.entries[i].micro / 1000) <= ms) return this.entries[i].top;
    }
    return undefined;
  }
}
