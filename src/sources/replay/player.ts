import type { FlowSource, SourceEvent, SourceSink } from "../source";
import { snapshotCoversStream } from "../bitstamp/coverage";
import { isOrderMessage, isTradeMessage } from "../bitstamp/messages";
import type { RawSnapshot } from "../bitstamp/messages";
import { normalizeOrderMessage, normalizeSnapshot, normalizeTradeMessage } from "../bitstamp/normalize";
import type { Instrument } from "../bitstamp/normalize";
import type { CaptureRecord } from "./format";

/**
 * Replays a recorded session through the same normalization the live source
 * uses, preserving the recording's authority (venue events stay venue
 * events) and its real timing, scaled by `speed`. When the capture ends the
 * source reports down — the pipeline hands off to synthetic rather than
 * looping, because a loop is a lie about a market that never repeats.
 */
/**
 * Snapshot orders that a recording cannot account for. Empty for a capture
 * whose snapshot its stream covers, which is every capture the tool records
 * now.
 *
 * An older capture can hold a snapshot that predates its first order
 * message (see ../bitstamp/coverage.ts). A live source fetches again; a
 * recording has only what it recorded. It does hold two more venue facts,
 * though: an unbroken chain of messages, and a closing snapshot. A snapshot
 * order that no message in the chain names, and that the closing snapshot no
 * longer lists, left the venue's book somewhere the recording did not see.
 * Seeded, it would rest for the whole replay with nothing to remove it,
 * and the ones near the touch hold the book crossed for minutes.
 *
 * So such orders are left out of the seed. This is a decision about what to
 * seed, taken from the venue's own records before any book exists. It is
 * not a patch to a running book: nothing is removed mid-stream, and an
 * order any message names is seeded and left to the stream. One limit is
 * real: an order cancelled between the last message and the closing
 * snapshot looks the same from here, and is left out as well.
 */
export function ordersLostBeforeStream(records: readonly CaptureRecord[]): Set<number> {
  const lost = new Set<number>();
  let snapshot: RawSnapshot | null = null;
  let closing: RawSnapshot | null = null;
  let firstMicro: number | null = null;
  const named = new Set<number>();
  for (const record of records) {
    if (record.type === "snapshot") snapshot ??= record.data;
    else if (record.type === "closing_snapshot") closing = record.data;
    else if (record.type === "msg" && isOrderMessage(record.data)) {
      firstMicro ??= Number(record.data.data.microtimestamp);
      named.add(record.data.data.id);
    }
  }
  if (snapshot === null || closing === null) return lost;
  if (snapshotCoversStream(Number(snapshot.microtimestamp), firstMicro)) return lost;
  const atClose = new Set<number>();
  for (const [, , id] of closing.bids) atClose.add(Number(id));
  for (const [, , id] of closing.asks) atClose.add(Number(id));
  for (const side of [snapshot.bids, snapshot.asks]) {
    for (const [, , idText] of side) {
      const id = Number(idText);
      if (!named.has(id) && !atClose.has(id)) lost.add(id);
    }
  }
  return lost;
}

export class ReplaySource implements FlowSource {
  readonly kind = "replay" as const;

  private readonly records: CaptureRecord[];
  private readonly instrument: Instrument;
  private sink: SourceSink | null = null;
  private index = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Capture-time ms already consumed up to `index`. */
  private consumedMs = 0;
  private speed: number;
  /** Events recorded before the snapshot line. A capture interleaves them in
   * arrival order, but the seeding procedure is buffer → seed → drain: a
   * deletion received while the snapshot was in flight must be applied AFTER
   * the seed, or the deleted order survives as a phantom inside the spread
   * (caught by the golden test against a real capture). */
  private preSeedBuffer: SourceEvent[] = [];
  private seeded = false;
  /** Snapshot orders the recording cannot account for; not seeded. */
  private lost: Set<number> = new Set();

  constructor(records: CaptureRecord[], instrument: Instrument, speed = 1) {
    this.records = records;
    this.instrument = instrument;
    this.speed = speed;
  }

  start(sink: SourceSink): void {
    this.sink = sink;
    this.index = 0;
    this.consumedMs = 0;
    this.preSeedBuffer = [];
    this.seeded = false;
    this.lost = ordersLostBeforeStream(this.records);
    sink({ type: "status", status: { phase: "seeding" } });
    this.pump();
  }

  stop(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.sink = null;
  }

  setSpeed(speed: number): void {
    this.speed = speed;
  }

  /** Pause holds the playback cursor; capture time simply stops advancing. */
  pause(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.paused = true;
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.pump();
  }

  private paused = false;

  /** Emit all records due at or before capture-time `consumedMs`, then sleep
   * until the next one. Instant (speed = Infinity) drains synchronously. */
  private pump(): void {
    this.timer = null;
    const sink = this.sink;
    if (sink === null || this.paused) return;

    while (this.index < this.records.length) {
      const record = this.records[this.index];
      const due = "at" in record ? record.at : 0;
      if (Number.isFinite(this.speed) && due > this.consumedMs) {
        const waitMs = (due - this.consumedMs) / this.speed;
        this.timer = setTimeout(() => {
          this.consumedMs = due;
          this.pump();
        }, waitMs);
        return;
      }
      this.consumedMs = due;
      this.index++;
      const event = this.toEvent(record);
      if (event !== null) {
        if (!this.seeded && record.type === "msg") {
          this.preSeedBuffer.push(event);
        } else {
          sink(event);
        }
      }
      if (record.type === "snapshot") {
        this.seeded = true;
        // Same drain discipline as the live source: state-bearing events
        // older than the snapshot moment would resurrect dead orders.
        const snapMicro = Number(record.data.microtimestamp);
        for (const buffered of this.preSeedBuffer) {
          if (
            buffered.type === "command" &&
            (buffered.cmd.kind === "rest" || buffered.cmd.kind === "reduce") &&
            buffered.cmd.micro < snapMicro
          ) {
            continue;
          }
          sink(buffered);
        }
        this.preSeedBuffer = [];
        sink({ type: "status", status: { phase: "flowing" } });
      }
    }
    sink({ type: "status", status: { phase: "down", reason: "capture ended" } });
  }

  private toEvent(record: CaptureRecord): SourceEvent | null {
    switch (record.type) {
      case "snapshot": {
        const orders = normalizeSnapshot(record.data, this.instrument);
        return {
          type: "command",
          cmd: {
            kind: "seed",
            orders: this.lost.size === 0 ? orders : orders.filter((o) => !this.lost.has(o.id)),
          },
        };
      }
      case "msg":
        if (isOrderMessage(record.data)) {
          return { type: "command", cmd: normalizeOrderMessage(record.data, this.instrument) };
        }
        if (isTradeMessage(record.data)) {
          return { type: "print", print: normalizeTradeMessage(record.data, this.instrument) };
        }
        return null;
      case "meta":
      case "closing_snapshot":
        return null;
    }
  }
}
