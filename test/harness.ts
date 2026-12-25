import { vi } from "vitest";
import type { Engine } from "../src/engine/engine";
import { Side } from "../src/engine/types";
import type { BitstampLiveSource } from "../src/sources/bitstamp/live";
import type { SourceKind } from "../src/sources/source";
import { Pipeline, packedRestedAtSec } from "../src/worker/pipeline";
import { FRAME_BYTES, type FrameMeta } from "../src/worker/protocol";

/**
 * A whole pipeline against a fake venue on a fake clock. The venue keeps its
 * own book, serves it as REST snapshots, and streams every change to each
 * open socket as a chained order message, so a test can compare what a frame
 * shows with what the venue holds. No real network and no real time.
 */

/** Best bid and ask of the venue's opening book, in ticks. */
export const BEST_BID = 9_000_000;
export const BEST_ASK = 9_000_002;
/** Far enough from the touch that no simulated trade reaches it. */
export const DEEP_BID = 8_990_000;

const LEVELS_PER_SIDE = 10;
const STEP_MS = 50;
const CONNECT_MS = 30;

export interface VenueOrder {
  side: Side;
  tick: number;
  amount: string;
}

type OrderEvent = "order_created" | "order_deleted";

const price = (tick: number): string => (tick / 100).toFixed(2);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class FakeSocket {
  onopen: (() => void) | null = null;
  onmessage: ((m: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;

  send(): void {}

  /** Closed by this side. */
  close(): void {
    this.closed = true;
  }

  /** Closed by the venue or the network. */
  drop(): void {
    this.closed = true;
    this.onclose?.();
  }
}

export class FakeVenue {
  /** What a new socket meets: it opens, it is refused, or the test decides. */
  connections: "accept" | "refuse" | "manual" = "accept";
  /** Whether open sockets hear what the venue does. */
  silent = false;
  /** Whether requests for an order book are answered. */
  serving = true;
  /** How far the venue's clock is behind this machine's. */
  clockBehindMs = 0;
  /** From the snapshot request to the moment the venue reads its book. */
  snapshotDelayMs = 60;
  /** From that moment to the arrival of the response. */
  snapshotTransitMs = 0;
  /** Called at the moment the venue has read its book for a snapshot. */
  onSnapshotRead: (() => void) | null = null;
  /** Body served for any request that is not an order book. */
  capture = "";
  captureDelayMs = 0;

  readonly sockets: FakeSocket[] = [];
  readonly book = new Map<number, VenueOrder>();
  private chain = 0;
  private nextId = 1_000_000;

  constructor() {
    for (let i = 0; i < LEVELS_PER_SIDE; i++) {
      this.book.set(this.nextId++, { side: Side.Bid, tick: BEST_BID - i, amount: "1.00000000" });
      this.book.set(this.nextId++, { side: Side.Ask, tick: BEST_ASK + i, amount: "1.00000000" });
    }
  }

  get openSockets(): number {
    return this.sockets.filter((s) => !s.closed).length;
  }

  create(side: Side, tick: number, amount = "0.10000000"): number {
    const id = this.nextId++;
    const order = { side, tick, amount };
    this.book.set(id, order);
    this.send("order_created", id, order, "0");
    return id;
  }

  cancel(id: number): void {
    this.remove(id, false);
  }

  /** The order fills out completely. */
  fill(id: number): void {
    this.remove(id, true);
  }

  private remove(id: number, filled: boolean): void {
    const order = this.book.get(id)!;
    this.book.delete(id);
    this.send("order_deleted", id, order, filled ? order.amount : "0");
  }

  private send(event: OrderEvent, id: number, order: VenueOrder, traded: string): void {
    const data = JSON.stringify(
      orderMessage(event, id, order, Date.now() - this.clockBehindMs, ++this.chain, traded),
    );
    if (this.silent) return;
    for (const socket of this.sockets) if (!socket.closed) socket.onmessage?.({ data });
  }

  /** Drop every connection and refuse new ones. */
  goDown(): void {
    this.connections = "refuse";
    for (const socket of this.sockets) if (!socket.closed) socket.drop();
  }

  comeBack(): void {
    this.connections = "accept";
  }

  connect(socket: FakeSocket): void {
    this.sockets.push(socket);
    if (this.connections === "manual") return;
    setTimeout(() => {
      if (socket.closed) return;
      if (this.connections === "accept") socket.onopen?.();
      else socket.drop();
    }, CONNECT_MS);
  }

  async fetch(url: string): Promise<Response> {
    if (!url.includes("/order_book/")) {
      if (this.captureDelayMs > 0) await sleep(this.captureDelayMs);
      return new Response(this.capture);
    }
    await sleep(this.snapshotDelayMs);
    if (!this.serving) return new Response("", { status: 503 });
    // The snapshot's stamp is finer than a message's whole millisecond.
    const body = JSON.stringify(snapshotOf(this.book, (Date.now() - this.clockBehindMs) * 1000 + 321));
    this.onSnapshotRead?.();
    if (this.snapshotTransitMs > 0) await sleep(this.snapshotTransitMs);
    return new Response(body);
  }
}

export function orderMessage(
  event: OrderEvent,
  id: number,
  order: VenueOrder,
  atMs: number,
  link: number,
  traded = "0",
) {
  return {
    event,
    channel: "live_orders_btcusd",
    data: {
      id,
      id_str: String(id),
      order_type: order.side,
      order_subtype: 0,
      datetime: String(Math.floor(atMs / 1000)),
      microtimestamp: String(atMs * 1000),
      amount: Number(order.amount),
      amount_str: order.amount,
      amount_traded: traded,
      amount_at_create: order.amount,
      price: order.tick / 100,
      price_str: price(order.tick),
      is_liquidation: false,
    },
    event_id: `v${link}`,
    pre_event_id: `v${link - 1}`,
    order_source: "orderbook",
  };
}

export function snapshotOf(book: ReadonlyMap<number, VenueOrder>, micro: number) {
  const rows = (side: Side): [string, string, string][] =>
    [...book]
      .filter(([, o]) => o.side === side)
      .sort(([, a], [, b]) => (side === Side.Bid ? b.tick - a.tick : a.tick - b.tick))
      .map(([id, o]) => [price(o.tick), o.amount, String(id)]);
  return {
    timestamp: String(Math.floor(micro / 1e6)),
    microtimestamp: String(micro),
    bids: rows(Side.Bid),
    asks: rows(Side.Ask),
  };
}

interface PipelineInternals {
  mode: SourceKind;
  engine: Engine;
  live: BitstampLiveSource | null;
  restedAtMs: Map<number, number>;
  ageEpochMs: number;
  seedAtMs: number;
}

export class Rig {
  readonly venue = new FakeVenue();
  readonly pipeline = new Pipeline();
  private readonly buffer = new ArrayBuffer(FRAME_BYTES);

  constructor() {
    const venue = this.venue;
    vi.stubGlobal(
      "WebSocket",
      class extends FakeSocket {
        constructor() {
          super();
          venue.connect(this);
        }
      },
    );
    vi.stubGlobal("fetch", (url: string) => venue.fetch(url));
  }

  /** The pipeline's private state, for what no frame reports. */
  get internals(): PipelineInternals {
    return this.pipeline as unknown as PipelineInternals;
  }

  get mode(): SourceKind {
    return this.internals.mode;
  }

  /** The rest time the cell shader reads for an order. */
  packedRestedAtSec(id: number): number | undefined {
    const { restedAtMs, ageEpochMs, seedAtMs } = this.internals;
    const at = restedAtMs.get(id);
    return at === undefined ? undefined : packedRestedAtSec(at, ageEpochMs, seedAtMs);
  }

  frame(): FrameMeta {
    return this.pipeline.fillFrame(this.buffer);
  }

  /** Advance the clock with no order flow. Returns every error a timer threw. */
  async idle(ms: number): Promise<string[]> {
    const errors: string[] = [];
    const end = Date.now() + ms;
    while (Date.now() < end) {
      try {
        await vi.advanceTimersByTimeAsync(end - Date.now());
      } catch (error) {
        errors.push(String(error));
      }
    }
    return errors;
  }

  /** Advance the clock while the venue trades on: 40 messages a second, one
   * deep order placed and pulled per step, so its book ends as it began. */
  async run(ms: number, eachStep?: () => void): Promise<string[]> {
    const errors: string[] = [];
    for (let t = 0; t < ms; t += STEP_MS) {
      this.venue.cancel(this.venue.create(Side.Bid, DEEP_BID));
      errors.push(...(await this.idle(STEP_MS)));
      eachStep?.();
    }
    return errors;
  }

  /** Run until `done`, or throw after `limitMs`. */
  async runUntil(done: () => boolean, limitMs: number): Promise<void> {
    for (let t = 0; t < limitMs; t += STEP_MS) {
      if (done()) return;
      await this.run(STEP_MS);
    }
    throw new Error(`the awaited state was not reached in ${limitMs} ms`);
  }
}

let current: Rig | null = null;

/** A fresh venue and an unstarted pipeline; replaces any earlier one. */
export function openRig(): Rig {
  closeRig();
  vi.useFakeTimers();
  vi.setSystemTime(Date.UTC(2026, 0, 5, 15));
  current = new Rig();
  return current;
}

export function closeRig(): void {
  current?.pipeline.stop();
  current = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
}
