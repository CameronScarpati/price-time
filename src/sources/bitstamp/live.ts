import type { Command, Milliseconds, PriceTick, Micro, SeedOrder } from "../../engine/types";
import type { FlowSource, SourceEvent, SourceSink } from "../source";
import { isOrderMessage, isTradeMessage } from "./messages";
import type { RawMessage, RawOrderMessage, RawSnapshot } from "./messages";
import { normalizeOrderMessage, normalizeSnapshot, normalizeTradeMessage } from "./normalize";
import type { Instrument } from "./normalize";
import { parseDecimal } from "./decimal";
import { TopOfBookHistory, type TopOfBook } from "./asof";
import { firstOrderMicro, predatesSnapshot, snapshotCoversStream } from "./coverage";

export interface LiveSourceConfig {
  instrument: Instrument;
  wsUrl?: string;
  restBase?: string;
  /** Local top of book, for the divergence guard (defense in depth): null
   * while a side is empty, undefined while the local book is held at an
   * earlier moment than the stream and so says nothing about it. */
  localTopOfBook?: () => TopOfBook | null | undefined;
  divergenceIntervalMs?: Milliseconds;
  divergenceToleranceTicks?: number;
}

/** Live events buffered during seeding are capped; the snapshot that follows
 * subsumes anything this old, and idempotent apply makes trimming safe. */
const BUFFER_CAP = 100_000;
const SNAPSHOT_RETRY_MS = 2_000;
/** Wait before asking again for a snapshot the buffer does not cover yet. */
const SNAPSHOT_COVER_RETRY_MS = 300;
/** The stream can run behind the REST book. How long the guard waits for it
 * to reach the reference's moment, and how often it looks. A stream that
 * says nothing for that long has nothing left to say about the moment. */
const REFERENCE_WAIT_MS = 5_000;
const REFERENCE_LOOK_MS = 250;
/** An open socket that says nothing for this long is taken for dead. The
 * longest silence in the two recorded sessions, 64,630 messages over twelve
 * minutes, is 134 ms, so this is a silence no market explains. */
const SILENCE_LIMIT_MS = 10_000;
const SILENCE_CHECK_MS = 1_000;
const RECONNECT_BACKOFF_BASE_MS = 1_000;
const RECONNECT_BACKOFF_MAX_MS = 30_000;

/**
 * The live Bitstamp source (docs/design.md §5). Reconstruction discipline:
 *
 *  - Subscribe first, buffer everything, then fetch the group=2 snapshot and
 *    replay the buffer through the engine's idempotent external commands.
 *    A snapshot older than the first buffered order message is not used: it
 *    is fetched again until the buffer covers it (see coverage.ts).
 *  - Verify the event_id chain on every order message. Any broken link is a
 *    gap, and a gap means the book is thrown away and re-seeded. There is no
 *    code path that patches across a gap — that absence is deliberate.
 *  - Every 30s, compare the venue's aggregated REST book with the local top
 *    of book as it stood at that book's own timestamp (see asof.ts); two
 *    consecutive misses beyond tolerance count as divergence and force a
 *    re-seed. This is insurance against wrongness the chain can't see.
 */
export class BitstampLiveSource implements FlowSource {
  readonly kind = "live" as const;

  private readonly instrument: Instrument;
  private readonly wsUrl: string;
  private readonly restBase: string;
  private readonly localTopOfBook: LiveSourceConfig["localTopOfBook"];
  private readonly divergenceIntervalMs: Milliseconds;
  private readonly divergenceToleranceTicks: number;

  private sink: SourceSink | null = null;
  private ws: WebSocket | null = null;
  private phase: "idle" | "connecting" | "seeding" | "flowing" = "idle";
  /** Bumped on every reseed/reconnect; async completions from older attempts check it and abort. */
  private generation = 0;
  private buffer: SourceEvent[] = [];
  /** The stamp of the snapshot the book was seeded from. */
  private seedMicro: Micro = 0;
  private lastSnapshotAskMs: Milliseconds = -Infinity;
  private lastEventId: string | null = null;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private snapshotTimer: ReturnType<typeof setTimeout> | null = null;
  private divergenceTimer: ReturnType<typeof setInterval> | null = null;
  private silenceTimer: ReturnType<typeof setInterval> | null = null;
  private lastHeardMs: Milliseconds = 0;
  private divergenceStrikes = 0;
  /** The local top of book after each recent message, for the guard. */
  private readonly topHistory = new TopOfBookHistory();

  readonly stats = {
    messages: 0,
    trades: 0,
    gaps: 0,
    reseeds: 0,
    /** Snapshots fetched again because the buffer did not reach back to them. */
    staleSnapshots: 0,
    reconnects: 0,
    divergenceReseeds: 0,
    subtypes: new Map<number, number>(),
  };

  constructor(config: LiveSourceConfig) {
    this.instrument = config.instrument;
    this.wsUrl = config.wsUrl ?? "wss://ws.bitstamp.net";
    this.restBase = config.restBase ?? "https://www.bitstamp.net/api/v2";
    this.localTopOfBook = config.localTopOfBook;
    this.divergenceIntervalMs = config.divergenceIntervalMs ?? 30_000;
    this.divergenceToleranceTicks = config.divergenceToleranceTicks ?? 1;
  }

  start(sink: SourceSink): void {
    this.sink = sink;
    this.connect();
  }

  stop(): void {
    this.generation++;
    this.clearTimers();
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.onerror = null;
      this.ws.close();
      this.ws = null;
    }
    this.phase = "idle";
    this.sink = null;
  }

  /** Public so the pipeline can force a rebuild (e.g. after resuming a hidden tab). */
  reseed(reason: "gap" | "divergence" | "reconnect"): void {
    // Without a socket there is nothing to seed from; connecting seeds.
    if (this.phase === "idle" || this.phase === "connecting") return;
    this.stats.reseeds++;
    this.emit({ type: "status", status: { phase: "reseeding", reason } });
    // However often the stream breaks, the venue is asked for a whole book
    // no more often than after a failed fetch.
    const sinceMs = Date.now() - this.lastSnapshotAskMs;
    this.beginSeeding(Math.max(SNAPSHOT_RETRY_MS - sinceMs, 0));
  }

  private emit(event: SourceEvent): void {
    this.sink?.(event);
    // The sink applies a command before it returns, so the local top of
    // book read here is the book after this message.
    if (event.type === "command" && "micro" in event.cmd) this.recordTop(event.cmd.micro);
  }

  private recordTop(micro: Micro): void {
    const top = this.localTopOfBook?.();
    // Held back, this message did not reach the local book, and no earlier
    // entry stands for the moments since: the record starts over.
    if (top === undefined) this.topHistory.clear();
    else this.topHistory.record(micro, top);
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    if (this.snapshotTimer !== null) clearTimeout(this.snapshotTimer);
    if (this.divergenceTimer !== null) clearInterval(this.divergenceTimer);
    if (this.silenceTimer !== null) clearInterval(this.silenceTimer);
    this.silenceTimer = null;
    this.reconnectTimer = null;
    this.snapshotTimer = null;
    this.divergenceTimer = null;
  }

  // -------------------------------------------------------------------------
  // Connection lifecycle.
  // -------------------------------------------------------------------------

  private connect(): void {
    this.generation++;
    this.phase = "connecting";
    this.emit({ type: "status", status: { phase: "connecting" } });
    this.lastEventId = null;

    let ws: WebSocket;
    try {
      ws = new WebSocket(this.wsUrl);
    } catch (err) {
      this.scheduleReconnect(String(err));
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      for (const channel of [`live_orders_${this.instrument.pair}`, `live_trades_${this.instrument.pair}`]) {
        ws.send(JSON.stringify({ event: "bts:subscribe", data: { channel } }));
      }
      this.lastHeardMs = Date.now();
      this.silenceTimer = setInterval(() => this.checkSilence(), SILENCE_CHECK_MS);
      this.beginSeeding();
    };
    ws.onmessage = (m) => this.onMessage(String(m.data));
    ws.onclose = () => this.scheduleReconnect("socket closed");
    ws.onerror = () => {
      // onclose follows onerror; reconnect is scheduled there.
    };
  }

  /** Without this a frozen book would stand under the live label for as long
   * as the socket stayed open. */
  private checkSilence(): void {
    if (Date.now() - this.lastHeardMs > SILENCE_LIMIT_MS) this.scheduleReconnect("silent socket");
  }

  private scheduleReconnect(reason: string): void {
    // A snapshot still in flight was for the socket that just closed.
    const generation = ++this.generation;
    this.clearTimers();
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.onmessage = null;
      try {
        this.ws.close();
      } catch {
        /* already closing */
      }
      this.ws = null;
    }
    this.phase = "connecting";
    this.stats.reconnects++;
    const delay = Math.min(RECONNECT_BACKOFF_BASE_MS * 2 ** this.reconnectAttempts, RECONNECT_BACKOFF_MAX_MS);
    this.reconnectAttempts++;
    this.emit({ type: "status", status: { phase: "down", reason } });
    // The listener may have stopped this source on hearing it.
    if (generation !== this.generation) return;
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  // -------------------------------------------------------------------------
  // Seeding: buffer → snapshot → idempotent drain.
  // -------------------------------------------------------------------------

  private beginSeeding(waitMs: Milliseconds = 0): void {
    const generation = ++this.generation;
    if (this.snapshotTimer !== null) clearTimeout(this.snapshotTimer);
    this.snapshotTimer = null;
    this.phase = "seeding";
    this.buffer = [];
    this.divergenceStrikes = 0;
    this.topHistory.clear();
    this.emit({ type: "status", status: { phase: "seeding" } });
    if (waitMs === 0) void this.fetchSnapshotAndDrain(generation);
    else this.snapshotTimer = setTimeout(() => void this.fetchSnapshotAndDrain(generation), waitMs);
  }

  private async fetchSnapshotAndDrain(generation: number): Promise<void> {
    if (generation !== this.generation) return;
    this.lastSnapshotAskMs = Date.now();
    let snapMicro: Micro;
    let orders: SeedOrder[];
    try {
      const res = await fetch(`${this.restBase}/order_book/${this.instrument.pair}/?group=2`, {
        cache: "no-store",
      });
      if (!res.ok) throw new Error(`snapshot HTTP ${res.status}`);
      const snapshot = (await res.json()) as RawSnapshot;
      // A book that does not parse is no book: asked for again, like one
      // that did not arrive.
      snapMicro = Number(snapshot.microtimestamp);
      if (!Number.isFinite(snapMicro)) throw new Error("snapshot carries no timestamp");
      orders = normalizeSnapshot(snapshot, this.instrument);
    } catch {
      if (generation !== this.generation) return;
      this.snapshotTimer = setTimeout(() => void this.fetchSnapshotAndDrain(generation), SNAPSHOT_RETRY_MS);
      return;
    }
    if (generation !== this.generation) return;

    // The venue can serve a book older than the first message buffered here.
    // Whatever was cancelled in between is in that snapshot and in no message
    // we hold, so seeding from it would plant orders nothing can remove. The
    // buffer keeps filling while a fresher snapshot is fetched.
    if (!snapshotCoversStream(snapMicro, firstOrderMicro(this.buffer))) {
      this.stats.staleSnapshots++;
      this.snapshotTimer = setTimeout(
        () => void this.fetchSnapshotAndDrain(generation),
        SNAPSHOT_COVER_RETRY_MS,
      );
      return;
    }

    this.seedMicro = snapMicro;
    this.emit({ type: "command", cmd: { kind: "seed", orders } });
    this.recordTop(snapMicro);
    // Drain the buffer on top of the seed, without what the snapshot has
    // already superseded.
    const buffered = this.buffer;
    this.buffer = [];
    for (const event of buffered) {
      if (!predatesSnapshot(event, snapMicro)) this.emit(event);
    }

    this.phase = "flowing";
    this.reconnectAttempts = 0;
    this.emit({ type: "status", status: { phase: "flowing" } });
    this.startDivergenceGuard();
  }

  // -------------------------------------------------------------------------
  // Message handling.
  // -------------------------------------------------------------------------

  private onMessage(text: string): void {
    this.lastHeardMs = Date.now();
    let msg: RawMessage;
    try {
      msg = JSON.parse(text) as RawMessage;
    } catch {
      return; // Not JSON: nothing in this protocol is worth guessing about.
    }

    if (isOrderMessage(msg)) {
      this.stats.messages++;
      this.stats.subtypes.set(
        msg.data.order_subtype,
        (this.stats.subtypes.get(msg.data.order_subtype) ?? 0) + 1,
      );
      if (this.checkChain(msg)) return; // gap → reseeding already begun
      let cmd: Command;
      try {
        cmd = normalizeOrderMessage(msg, this.instrument);
      } catch {
        // The chain has moved past a change this book cannot take: a gap.
        this.breakChain();
        return;
      }
      this.route({ type: "command", cmd });
      return;
    }
    if (isTradeMessage(msg)) {
      this.stats.messages++;
      this.stats.trades++;
      this.route({ type: "print", print: normalizeTradeMessage(msg, this.instrument) });
      return;
    }
    if (msg.event === "bts:request_reconnect") {
      // The venue is asking us to move; treat as a clean reconnect.
      this.reconnectAttempts = 0;
      this.scheduleReconnect("venue requested reconnect");
    }
  }

  /** Returns true if a gap was detected (and a reseed started). */
  private checkChain(msg: RawOrderMessage): boolean {
    const linked = this.lastEventId === null || msg.pre_event_id === this.lastEventId;
    this.lastEventId = msg.event_id;
    if (linked) return false;
    this.breakChain();
    return true;
  }

  private breakChain(): void {
    this.stats.gaps++;
    this.reseed("gap");
  }

  private route(event: SourceEvent): void {
    if (this.phase === "seeding") {
      this.buffer.push(event);
      if (this.buffer.length > BUFFER_CAP) this.buffer.splice(0, BUFFER_CAP / 2);
      return;
    }
    // The socket can run later than the REST answer, so a message the
    // snapshot already holds can still arrive after the seed.
    if (this.phase === "flowing" && !predatesSnapshot(event, this.seedMicro)) this.emit(event);
  }

  // -------------------------------------------------------------------------
  // Divergence guard.
  // -------------------------------------------------------------------------

  private startDivergenceGuard(): void {
    if (this.divergenceTimer !== null) clearInterval(this.divergenceTimer);
    if (!this.localTopOfBook) return;
    this.divergenceTimer = setInterval(() => void this.checkDivergence(), this.divergenceIntervalMs);
  }

  private async checkDivergence(): Promise<void> {
    if (this.phase !== "flowing" || !this.localTopOfBook) return;
    const generation = this.generation;
    let reference: { bidTick: PriceTick; askTick: PriceTick };
    let referenceMicro: Micro;
    try {
      const res = await fetch(`${this.restBase}/order_book/${this.instrument.pair}/?group=1`, {
        cache: "no-store",
      });
      if (!res.ok) throw new Error(`reference HTTP ${res.status}`);
      const book = (await res.json()) as {
        microtimestamp?: string;
        bids: [string, string][];
        asks: [string, string][];
      };
      if (book.bids.length === 0 || book.asks.length === 0) return;
      referenceMicro = Number(book.microtimestamp);
      reference = {
        bidTick: parseDecimal(book.bids[0][0], this.instrument.priceDecimals),
        askTick: parseDecimal(book.asks[0][0], this.instrument.priceDecimals),
      };
    } catch {
      return; // A failed reference fetch is not evidence of divergence.
    }
    // The reference is the venue's book at its own timestamp. On a late
    // socket the stream has not reached that moment yet.
    for (let waited = 0; waited < REFERENCE_WAIT_MS; waited += REFERENCE_LOOK_MS) {
      if (generation !== this.generation) return;
      if (!Number.isFinite(referenceMicro) || this.topHistory.reaches(referenceMicro)) break;
      await new Promise((resolve) => setTimeout(resolve, REFERENCE_LOOK_MS));
    }
    if (generation !== this.generation || this.phase !== "flowing") return;

    // Compare it with the local book of that moment. A reference
    // older than anything held says nothing about this book. One that
    // carries no timestamp can only be compared with the book as it is.
    const local = Number.isFinite(referenceMicro)
      ? this.topHistory.asOf(referenceMicro)
      : this.localTopOfBook();
    if (local === null || local === undefined) return;
    const diverged =
      Math.abs(local.bidTick - reference.bidTick) > this.divergenceToleranceTicks ||
      Math.abs(local.askTick - reference.askTick) > this.divergenceToleranceTicks;

    if (!diverged) {
      this.divergenceStrikes = 0;
      return;
    }
    // Stream stamps are whole milliseconds and the reference's is finer, so
    // a move inside the reference's own millisecond can still fall on the
    // wrong side of it. A single miss is only a strike; two consecutive
    // misses 30s apart is a wrong book.
    if (++this.divergenceStrikes >= 2) {
      this.divergenceStrikes = 0;
      this.stats.divergenceReseeds++;
      this.reseed("divergence");
    }
  }
}
