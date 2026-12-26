import { Engine } from "../engine/engine";
import { NIL } from "../engine/store";
import {
  Side,
  type EngineEvent,
  type MatchAuthority,
  type SeedOrder,
  type Milliseconds,
  type PriceTick,
  type Sats,
} from "../engine/types";
import { Detectors, type BookGlance } from "../detect/detectors";
import { BitstampLiveSource } from "../sources/bitstamp/live";
import { BTCUSD } from "../sources/bitstamp/normalize";
import { loadCapture } from "../sources/replay/format";
import { ReplaySource } from "../sources/replay/player";
import { QUIET_BTCUSD, SyntheticMarket, type SyntheticCalibration } from "../sources/synthetic/market";
import type { SourceEvent, SourceKind } from "../sources/source";
import { packFrame } from "./packer";
import { Header, type ClockInfo, type FrameMeta, type InspectionResult, type TapeRow } from "./protocol";

const TAPE_LENGTH = 24;
/** One step of the simulation's engine time, and the pump's interval. */
const SYNTH_STEP_MS = 33;
/** What the market's texture is taken for until it has been measured. */
const SPREAD_PRIOR_TICKS = 2;
const VOL_PRIOR = 1.2;
const CATCH_UP_SPEED = 8;
/** How long live may stay non-flowing before the synthetic understudy steps in. */
const LIVE_GRACE_MS = 2_500;
/** From one look for live to the next while the understudy runs. */
const PROBE_INTERVAL_MS = 10_000;
/** How long one look may take. */
const PROBE_LIMIT_MS = 15_000;
/** The cell shader's arrival ramp: alpha rises over an order's first 120ms
 * of age (cells.ts). */
const ARRIVAL_RAMP_MS = 120;

/**
 * The worker's core: one engine, one active source, one truth (docs/design.md
 * §2 and §10). The pipeline folds source events into the engine, collects
 * the tape and detector output, manages the degradation ladder
 * (live → synthetic seeded from the last good book), and owns the playback
 * clock that makes pause honest (live events buffer, then catch up, labeled).
 */
export class Pipeline {
  private engine = new Engine("external");
  private mode: SourceKind = "live";
  private live: BitstampLiveSource | null = null;
  private synthetic: SyntheticMarket | null = null;
  private replay: ReplaySource | null = null;
  private configMode: "auto" | SourceKind = "auto";
  private seed = 1;
  private wsUrl: string | undefined;
  private restBase: string | undefined;

  private readonly detectors = new Detectors();

  private tape: TapeRow[] = [];
  private transition: { from: SourceKind; to: SourceKind } | null = null;
  private degraded = true;

  /** Wall time each order rested locally, for age display. Keyed by slot via
   * the store's arrays would be stale across engines; id keying survives. */
  private restedAtMs = new Map<number, number>();
  /** Age epoch. Instances carry `restedAtSec` relative to this, and the frame
   * carries `nowSec` relative to it, so the renderer can compute age without
   * anything in the buffer changing between market events. Relative, because
   * epoch-milliseconds do not survive Float32: 1.77e12 rounds to the nearest
   * 128k there, where seconds-since-session-start keeps microsecond
   * resolution for a day. Re-based before precision could ever bite. */
  private ageEpochMs = Date.now();
  /** When the current book was last seeded. Orders stamped at or before it
   * came with the seed rather than arriving. */
  private seedAtMs = -Infinity;
  /** Which book state the packed frame describes. Bumped by every engine
   * event, so an unchanged book packs to identical bytes and can be skipped.
   * Starts at 1: a fresh, zeroed buffer reads 0 and must always look stale. */
  private bookRevision = 1;
  private lastCoreMedianSats = 8_000_000;
  private lastOrdersNotDrawn = 0;
  /** Pack timestamps over the last second — the HUD's evidence that skipping
   * is actually happening on real hardware, where it can be believed. */
  private packTimes: number[] = [];

  private paused = false;
  private pauseQueue: { event: SourceEvent; atMs: Milliseconds }[] = [];
  private catchUpCursorMs = 0;
  /** The moment the frame was showing when it was paused. */
  private pausedAtMs = 0;
  /** Since when the page has been paused or hidden, null while it is
   * watched. */
  private awaySinceMs: Milliseconds | null = null;

  /** Synthetic engine-time cursor (µs) and its wall anchor. */
  private synthCursorMicro = 0;
  /** Elapsed time not yet handed to the simulation, less than one step. */
  private synthOwedMs: Milliseconds = 0;
  private lastPumpMs = 0;

  private liveDownSinceMs: Milliseconds | null = null;
  private hidden = false;
  private syntheticSeededFromLive = false;
  private crossedSinceMs: Milliseconds | null = null;

  // Live-texture calibration for the synthetic understudy.
  private createTimes: number[] = [];
  private tradeTimes: number[] = [];
  private sizeSamples: number[] = [];
  private spreadEma = SPREAD_PRIOR_TICKS;
  private lastMid = 0;
  private volEma = VOL_PRIOR;
  /** When the current source last began to flow. */
  private flowingSinceMs: Milliseconds | null = null;
  /** When it stopped flowing, null while it flows. */
  private flowEndedMs: Milliseconds | null = null;
  private lastVolSampleMs = 0;

  private msgWindow: number[] = [];

  private pumpTimer: ReturnType<typeof setInterval> | null = null;

  start(
    configMode: "auto" | SourceKind,
    seed: number,
    replayUrl?: string,
    wsUrl?: string,
    restBase?: string,
  ): void {
    this.configMode = configMode;
    this.seed = seed;
    this.wsUrl = wsUrl;
    this.restBase = restBase;
    this.lastPumpMs = Date.now();
    this.pumpTimer = setInterval(() => this.pump(), SYNTH_STEP_MS);

    if (configMode === "replay" && replayUrl !== undefined) {
      void this.startReplay(replayUrl);
      return;
    }
    if (configMode === "synthetic") {
      this.startSynthetic([]);
      return;
    }
    this.startLive();
  }

  stop(): void {
    if (this.pumpTimer !== null) clearInterval(this.pumpTimer);
    this.stopProbing();
    this.live?.stop();
    this.synthetic?.stop();
    this.replay?.stop();
  }

  // -------------------------------------------------------------------------
  // Sources and the degradation ladder.
  // -------------------------------------------------------------------------

  /** Whether the frame shows an earlier moment than the stream has reached:
   * paused, or still catching up. The book is then not the venue's present
   * one, so nothing may judge it against the present or replace it. */
  private get holding(): boolean {
    return this.paused || this.pauseQueue.length > 0;
  }

  /** The moment of the market the frame shows: now, except while holding. */
  private shownMs(nowMs: Milliseconds): Milliseconds {
    if (this.paused) return this.pausedAtMs;
    return this.pauseQueue.length > 0 ? Math.min(this.catchUpCursorMs, nowMs) : nowMs;
  }

  /** A new engine for a new source. What is still buffered was addressed to
   * the old engine and dies with it. */
  private replaceEngine(authority: MatchAuthority): void {
    this.engine = new Engine(authority);
    this.pauseQueue = [];
    this.invalidateFrame();
  }

  /** Another source takes over. What the last one printed, counted and said
   * described its own market and must not stand under the new label. */
  private enterMode(to: SourceKind): void {
    if (to !== this.mode) {
      this.tape = [];
      this.createTimes = [];
      this.tradeTimes = [];
      this.sizeSamples = [];
      this.msgWindow = [];
      this.spreadEma = SPREAD_PRIOR_TICKS;
      this.volEma = VOL_PRIOR;
      this.lastMid = 0;
      this.flowingSinceMs = null;
      this.flowEndedMs = null;
      this.detectors.sourceReplaced();
    }
    this.mode = to;
  }

  private startLive(): void {
    // A live book stands until live's next seed replaces it: on a held frame
    // that seed joins the buffer, and after a hidden tab the old book is what
    // the understudy continues from if the venue does not answer.
    if (this.mode !== "live") this.replaceEngine("external");
    this.enterMode("live");
    this.live = this.liveSource();
    this.liveDownSinceMs = Date.now();
    this.live.start((event) => this.onSourceEvent("live", event));
  }

  private liveSource(): BitstampLiveSource {
    return new BitstampLiveSource({
      instrument: BTCUSD,
      ...(this.wsUrl !== undefined ? { wsUrl: this.wsUrl } : {}),
      ...(this.restBase !== undefined ? { restBase: this.restBase } : {}),
      localTopOfBook: () => {
        if (this.mode !== "live" || this.holding) return undefined;
        const bidTick = this.engine.bestBid();
        const askTick = this.engine.bestAsk();
        return bidTick === undefined || askTick === undefined ? null : { bidTick, askTick };
      },
    });
  }

  private startSynthetic(seedBook: SeedOrder[]): void {
    const from = this.mode;
    // Taken first: it describes the source that is leaving.
    const calibration = this.calibration();
    this.enterMode("synthetic");
    this.syntheticSeededFromLive = seedBook.length > 0;
    this.replaceEngine("internal");
    this.synthCursorMicro = 0;
    this.synthOwedMs = 0;
    this.synthetic = new SyntheticMarket({
      seed: this.seed,
      calibration,
      seedBook: sanitizeSeed(seedBook),
    });
    this.synthetic.start((event) => this.onSourceEvent("synthetic", event));
    this.degraded = false;
    if (from !== "synthetic") this.transition = { from, to: "synthetic" };
  }

  private async startReplay(url: string): Promise<void> {
    // The label comes before the data does.
    this.enterMode("replay");
    try {
      const records = await loadCapture(url);
      this.replaceEngine("external");
      this.restedAtMs.clear();
      this.replay = new ReplaySource(records, BTCUSD);
      if (this.paused || this.hidden) this.replay.pause();
      this.replay.start((event) => this.onSourceEvent("replay", event));
    } catch {
      // No capture reachable: the understudy carries the piece alone.
      this.startSynthetic([]);
    }
  }

  private onSourceEvent(from: SourceKind, event: SourceEvent): void {
    if (from !== this.mode) {
      // A stale source still winding down after a mode switch.
      return;
    }
    if (event.type === "status") {
      this.onStatus(from, event);
      return;
    }
    if (this.holding) {
      this.pauseQueue.push({ event, atMs: Date.now() });
      return;
    }
    this.applyEvent(event, Date.now());
  }

  private onStatus(from: SourceKind, event: Extract<SourceEvent, { type: "status" }>): void {
    const phase = event.status.phase;
    if (phase === "flowing") {
      this.flowingSinceMs = Date.now();
      this.flowEndedMs = null;
    } else {
      this.flowEndedMs ??= Date.now();
    }
    if (from === "live") {
      if (phase === "flowing") {
        this.liveDownSinceMs = null;
        this.degraded = false;
      } else {
        this.liveDownSinceMs ??= Date.now();
        this.degraded = true;
      }
    }
    if (from === "replay" && phase === "down") {
      // The capture ended. Loop nothing: hand off to the understudy seeded
      // from the capture's final state, labeled as the simulation it is.
      this.replay?.stop();
      this.replay = null;
      this.startSynthetic(this.exportBook());
    }
    if (from === "replay" && phase === "flowing") this.degraded = false;
  }

  /** `atMs` is when the event arrived here, which for a buffered one is
   * earlier than now: an order has waited since then, not since playback. */
  private applyEvent(event: SourceEvent, atMs: Milliseconds): void {
    if (event.type === "command") {
      // Unconditional, and deliberately so: "a command reached the engine"
      // is a rule one can check by reading this line, where "an event came
      // back" would need every command's semantics audited to be sure the
      // book really cannot have moved. A no-op command costs one skipped
      // skip; a missed invalidation would show a stale book, which is the
      // one thing this project does not do.
      this.invalidateFrame();
      const events = this.engine.apply(event.cmd);
      this.afterEngineEvents(events, atMs);
      if (this.mode === "synthetic") this.synthetic?.feedback(events);
      if (event.cmd.kind === "seed") {
        // A fresh book: ages restart from what the venue reported, and the
        // detectors' baselines restart with it. A seed order carries the
        // snapshot's timestamp, which is the venue's clock and, in a
        // recording, as old as the recording. The only waiting this page has
        // witnessed starts when the seed arrives. The understudy's seed is
        // the book already on screen, so its orders go on waiting.
        this.detectors.restart();
        const carried = this.mode === "synthetic" ? this.restedAtMs : null;
        this.restedAtMs = new Map();
        this.seedAtMs = atMs;
        for (const o of event.cmd.orders) this.restedAtMs.set(o.id, carried?.get(o.id) ?? atMs);
      }
    }
    // Trade prints (live_trades) are counted by the source and are not a
    // second visual truth; state and animation both flow from the engine.
  }

  private afterEngineEvents(events: EngineEvent[], atMs: Milliseconds): void {
    for (const event of events) {
      switch (event.kind) {
        case "rested":
          this.restedAtMs.set(event.id, atMs);
          this.createTimes.push(atMs);
          this.sizeSamples.push(event.sats);
          if (this.sizeSamples.length > 256) this.sizeSamples.shift();
          break;
        case "trade": {
          this.tape.push({ tick: event.tick, sats: event.sats, aggressor: event.aggressor, atMs });
          if (this.tape.length > TAPE_LENGTH) this.tape.shift();
          this.tradeTimes.push(atMs);
          if (event.makerRemaining === 0) this.restedAtMs.delete(event.makerId);
          break;
        }
        case "canceled": {
          this.restedAtMs.delete(event.id);
          break;
        }
        case "taken":
          // The taker's side of a venue fill. The maker's trade is the print.
          if (event.remaining === 0) this.restedAtMs.delete(event.id);
          break;
        default:
          break;
      }
    }
    this.msgWindow.push(atMs);
    this.detectors.observe(events, atMs, Date.now());
  }

  // -------------------------------------------------------------------------
  // The pump: synthetic time, catch-up drain, mode watchdog.
  // -------------------------------------------------------------------------

  private pump(): void {
    const nowMs = Date.now();
    const dtMs = Math.min(nowMs - this.lastPumpMs, 250);
    this.lastPumpMs = nowMs;
    if (this.hidden) return;

    // A real venue book cannot REST crossed — crossings resolve in
    // milliseconds inside the matching engine. Our external book crossing
    // for seconds means the reconstruction is wrong (a phantom order
    // survived somewhere), and wrong books are discarded, never patched.
    // This heals in ~8s what the 30s-cadence divergence guard would take up
    // to a minute to catch. A held book is not judged: what would uncross it
    // may be waiting in the buffer.
    if (this.mode === "live" && !this.holding) {
      const bid = this.engine.bestBid();
      const ask = this.engine.bestAsk();
      if (bid !== undefined && ask !== undefined && bid >= ask) {
        this.crossedSinceMs ??= nowMs;
        if (nowMs - this.crossedSinceMs > 8_000) {
          this.crossedSinceMs = null;
          this.live?.reseed("divergence");
        }
      } else {
        this.crossedSinceMs = null;
      }
    } else {
      this.crossedSinceMs = null;
    }

    if (this.mode === "synthetic" && !this.paused && this.synthetic !== null) {
      // Fixed steps of engine time: where the cuts fall is part of what a
      // seed determines, and timers never fire evenly.
      this.synthOwedMs += dtMs;
      for (; this.synthOwedMs >= SYNTH_STEP_MS; this.synthOwedMs -= SYNTH_STEP_MS) {
        this.synthCursorMicro += SYNTH_STEP_MS * 1000;
        this.synthetic.generate(this.synthCursorMicro);
      }
    }

    // Catch-up: drain the pause buffer at a labeled multiple of real time.
    if (!this.paused && this.pauseQueue.length > 0) {
      this.catchUpCursorMs += dtMs * CATCH_UP_SPEED;
      // A seed is the first word after a break in the stream. Nothing was
      // received between it and the message before it, so there is nothing
      // to play back and no reason to wait the break out.
      const { event, atMs } = this.pauseQueue[0];
      if (event.type === "command" && event.cmd.kind === "seed") {
        this.catchUpCursorMs = Math.max(this.catchUpCursorMs, atMs);
      }
      // Taken off in one piece: a shift() per event moves the whole buffer
      // each time, and after a long pause that is slower than the playback.
      let due = 0;
      while (due < this.pauseQueue.length && this.pauseQueue[due].atMs <= this.catchUpCursorMs) due++;
      for (const held of this.pauseQueue.splice(0, due)) this.applyEvent(held.event, held.atMs);
    }

    // Watchdog: live has been away too long — the understudy steps in,
    // continuing from the last good book so nothing on screen jumps. That
    // book is only reached once everything buffered has been played.
    if (
      this.configMode === "auto" &&
      this.mode === "live" &&
      !this.holding &&
      this.liveDownSinceMs !== null &&
      nowMs - this.liveDownSinceMs > LIVE_GRACE_MS
    ) {
      const book = this.exportBook();
      this.live?.stop();
      this.live = null;
      this.startSynthetic(book);
      this.retryLiveSoon();
    }

    this.updateVol(nowMs);
  }

  /** The understudy's one errand: the next look for live, or the look that is
   * under way. */
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private probe: { source: BitstampLiveSource; giveUp: ReturnType<typeof setTimeout> } | null = null;

  private stopProbing(): void {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.probe !== null) {
      clearTimeout(this.probe.giveUp);
      this.probe.source.stop();
    }
    this.probe = null;
  }

  private retryLiveSoon(): void {
    this.stopProbing();
    this.retryTimer = setTimeout(() => this.probeLive(), PROBE_INTERVAL_MS);
  }

  /** Probe quietly: a fresh live source, whose events are kept until it
   * flows. The moment it does, it becomes the stage's own source, so what it
   * took to seed it is not spent twice. */
  private probeLive(): void {
    this.stopProbing();
    if (this.configMode !== "auto" || this.mode !== "synthetic" || this.hidden) return;
    // A paused frame keeps its book, so there is nothing to look for yet.
    if (this.paused) return this.retryLiveSoon();
    const source = this.liveSource();
    const held: { event: SourceEvent; atMs: Milliseconds }[] = [];
    // If the probe neither flows nor dies in time, give up this round.
    this.probe = { source, giveUp: setTimeout(() => this.retryLiveSoon(), PROBE_LIMIT_MS) };
    source.start((event) => {
      if (this.live === source) return this.onSourceEvent("live", event);
      if (event.type !== "status") {
        held.push({ event, atMs: Date.now() });
        return;
      }
      const phase = event.status.phase;
      // The pause may have come while this probe was still seeding.
      if (phase === "down" || (phase === "flowing" && this.paused)) {
        this.retryLiveSoon();
      } else if (phase === "flowing") {
        // Hand the stage back to the real market.
        clearTimeout(this.probe?.giveUp);
        this.probe = null;
        this.synthetic?.stop();
        this.synthetic = null;
        this.transition = { from: "synthetic", to: "live" };
        this.replaceEngine("external");
        this.enterMode("live");
        this.live = source;
        for (const { event: earlier, atMs } of held) this.applyEvent(earlier, atMs);
        this.onSourceEvent("live", event);
      }
    });
  }

  private updateVol(nowMs: Milliseconds): void {
    if (nowMs - this.lastVolSampleMs < 1000) return;
    // Keep the calibration windows bounded — these grow at message rate and
    // the piece is built for long looks.
    const cutoff = Math.min(this.shownMs(nowMs), this.flowEndedMs ?? Infinity) - 60_000;
    this.createTimes = this.createTimes.filter((t) => t > cutoff);
    this.tradeTimes = this.tradeTimes.filter((t) => t > cutoff);
    const bid = this.engine.bestBid();
    const ask = this.engine.bestAsk();
    if (bid === undefined || ask === undefined) return;
    const mid = (bid + ask) / 2;
    if (this.lastMid !== 0) {
      const dtSec = (nowMs - this.lastVolSampleMs) / 1000;
      this.volEma = this.volEma * 0.95 + (Math.abs(mid - this.lastMid) / Math.sqrt(dtSec)) * 0.05;
    }
    this.spreadEma = this.spreadEma * 0.9 + (ask - bid) * 0.1;
    this.lastMid = mid;
    this.lastVolSampleMs = nowMs;
  }

  private calibration(): SyntheticCalibration {
    // Counted over the time the source has flowed, a minute at most. What
    // came with the seed did not arrive in that time.
    const endMs = this.flowEndedMs ?? Date.now();
    const fromMs = Math.max(this.flowingSinceMs ?? endMs, endMs - 60_000);
    const seconds = Math.max((endMs - fromMs) / 1000, 1);
    const inWindow = (times: number[]) => times.filter((t) => t > fromMs).length / seconds;
    const creates = inWindow(this.createTimes);
    const trades = inWindow(this.tradeTimes);
    if (creates < 1) return QUIET_BTCUSD;
    const median = this.sizeQuantile(0.5);
    // Scaled well below the live message rate: live spreads its churn across
    // thousands of mostly-offscreen levels, while the understudy quotes
    // inside the frame — a 1:1 rate reads frantic where live reads alive.
    return {
      makerWakesPerSec: Math.min(Math.max(creates * 0.25, 3), 14),
      noisePerSec: Math.min(Math.max(creates * 0.15, 2), 8),
      takersPerSec: Math.min(Math.max(trades * 0.8, 0.05), 0.6),
      sizeMedianSats: Math.max(median, 10_000),
      halfSpreadTicks: Math.max(1, Math.round(this.spreadEma / 2)),
      volTicksPerRootSec: Math.max(0.3, Math.min(this.volEma, 6)),
    };
  }

  // -------------------------------------------------------------------------
  // Frames, control, inspection.
  // -------------------------------------------------------------------------

  fillFrame(buffer: ArrayBuffer): FrameMeta {
    const nowMs = Date.now();
    const shownMs = this.shownMs(nowMs);
    // Keep the epoch young enough that Float32 still resolves the 120ms
    // arrival ramp. A day in gives ~10ms of resolution; re-basing shifts
    // every instance's stamp, so it counts as a book change.
    if (nowMs - this.ageEpochMs > 86_400_000) {
      this.ageEpochMs = nowMs;
      this.invalidateFrame();
    }
    // An age is the one the order had at the moment the frame shows.
    const nowSec = (shownMs - this.ageEpochMs) / 1000;

    // The buffer carries the book state it was packed from. If that is still
    // the live one, its bytes are still correct — nothing in them is derived
    // from "now" — so the whole pack is skipped and the buffer goes back
    // untouched. The renderer reads the same stamp and skips its upload.
    const f32 = new Float32Array(buffer);
    if (f32[Header.BookRevision] !== this.bookRevision) {
      const packed = packFrame(this.engine, buffer, (slot) => {
        const at = this.restedAtMs.get(this.engine.store.id[slot]);
        if (at === undefined) return nowSec;
        return packedRestedAtSec(at, this.ageEpochMs, this.seedAtMs);
      });
      this.lastCoreMedianSats = packed.coreMedianSats;
      this.lastOrdersNotDrawn = packed.droppedFarOrders;
      f32[Header.BookRevision] = this.bookRevision;
      this.packTimes.push(nowMs);
    }

    const glance = this.glance();
    // A paused frame shows the detectors nothing: with the messages held
    // back, a busy market would look like one that had gone quiet. Neither
    // does a degraded one, whose messages are not arriving.
    if (!this.paused && !this.degraded) this.detectors.glance(glance, shownMs, nowMs);

    this.msgWindow = this.msgWindow.filter((t) => shownMs - t < 5_000);
    const meta: FrameMeta = {
      mode: this.mode,
      seededFromLive: this.syntheticSeededFromLive,
      degraded: this.degraded,
      clock: this.clock(nowMs),
      nowSec,
      tape: [...this.tape],
      caption: this.detectors.currentCaption(),
      narration: this.detectors.narrate(glance, BTCUSD.priceDecimals),
      stats: {
        msgsPerSec: this.msgWindow.length / 5,
        tradesPerMin: this.tradeTimes.filter((t) => shownMs - t < 60_000).length,
        orders: this.engine.store.size,
        ordersNotDrawn: this.lastOrdersNotDrawn,
        anomalies: this.engine.unexpectedAnomalyCount(),
        coreMedianSats: this.lastCoreMedianSats,
      },
      transition: this.transition,
      packsPerSec: this.packRate(nowMs),
    };
    this.transition = null;
    return meta;
  }

  /** Mark the packed frame stale. Wrapped well inside Float32's exact-integer
   * range, and only two buffers are ever in flight, so a stamp cannot survive
   * a wrap and come back looking current. */
  private invalidateFrame(): void {
    this.bookRevision = (this.bookRevision % 8_388_607) + 1;
  }

  private packRate(nowMs: Milliseconds): number {
    this.packTimes = this.packTimes.filter((t) => nowMs - t < 1000);
    return this.packTimes.length;
  }

  private glance(): BookGlance {
    const bid = this.engine.bestBid();
    const ask = this.engine.bestAsk();
    let bidNear = 0;
    let askNear = 0;
    if (bid !== undefined && ask !== undefined) {
      const mid = (bid + ask) / 2;
      const band = mid * 0.0015;
      for (const tick of this.engine.bids.ticks) {
        if (tick >= mid - band) bidNear += this.engine.bids.levels.get(tick)!.totalSats;
      }
      for (const tick of this.engine.asks.ticks) {
        if (tick <= mid + band) askNear += this.engine.asks.levels.get(tick)!.totalSats;
      }
    }
    return {
      midTick: bid !== undefined && ask !== undefined ? (bid + ask) / 2 : 0,
      spreadTicks: bid !== undefined && ask !== undefined ? ask - bid : 0,
      bidDepthNearSats: bidNear,
      askDepthNearSats: askNear,
      lastTradeTick: this.tape.length > 0 ? this.tape[this.tape.length - 1].tick : null,
    };
  }

  private sizeQuantile(q: number): number {
    if (this.sizeSamples.length === 0) return 8_000_000;
    const sorted = [...this.sizeSamples].sort((a, b) => a - b);
    return sorted[Math.min(Math.floor(q * sorted.length), sorted.length - 1)];
  }

  private clock(nowMs: Milliseconds): ClockInfo {
    if (this.paused) {
      const oldest = this.pauseQueue[0];
      return { state: "paused", behindMs: oldest === undefined ? 0 : nowMs - oldest.atMs, speed: 0 };
    }
    if (this.pauseQueue.length > 0) {
      return { state: "behind", behindMs: nowMs - this.pauseQueue[0].atMs, speed: CATCH_UP_SPEED };
    }
    return { state: "live", behindMs: 0, speed: 1 };
  }

  pause(): void {
    if (this.paused) return;
    this.pausedAtMs = this.shownMs(Date.now());
    this.paused = true;
    this.leave();
    if (this.mode === "replay") this.replay?.pause();
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.comeBack();
    this.catchUpCursorMs = this.pauseQueue.length > 0 ? this.pauseQueue[0].atMs : 0;
    if (this.mode === "replay") this.replay?.resume();
  }

  private leave(): void {
    this.awaySinceMs ??= Date.now();
  }

  /**
   * Watched again. Live went on meanwhile, so its orders kept waiting. A
   * recording and the understudy stood still, so the time away happened to
   * none of their orders: every moment they hold moves forward by it.
   */
  private comeBack(): void {
    if (this.paused || this.hidden || this.awaySinceMs === null) return;
    const sinceMs = this.awaySinceMs;
    const awayMs = Date.now() - sinceMs;
    this.awaySinceMs = null;
    if (this.mode === "live") return;
    const later = (t: Milliseconds): Milliseconds => (t <= sinceMs ? t + awayMs : Date.now());
    for (const [id, at] of this.restedAtMs) this.restedAtMs.set(id, later(at));
    this.seedAtMs = later(this.seedAtMs);
    this.tape = this.tape.map((row) => ({ ...row, atMs: later(row.atMs) }));
    this.pauseQueue = this.pauseQueue.map((held) => ({ ...held, atMs: later(held.atMs) }));
    this.tradeTimes = this.tradeTimes.map(later);
    this.createTimes = this.createTimes.map(later);
    this.msgWindow = this.msgWindow.map(later);
    this.detectors.restart();
    this.invalidateFrame();
  }

  setHidden(hidden: boolean): void {
    this.hidden = hidden;
    if (hidden) {
      this.leave();
      // A hidden tab must not stream (battery, data): drop the socket; the
      // synthetic understudy is not started either — nothing is watching.
      if (this.mode === "live") {
        this.live?.stop();
        this.live = null;
        this.flowEndedMs ??= Date.now();
        this.degraded = true;
      }
      this.stopProbing();
      if (this.mode === "replay") this.replay?.pause();
    } else {
      this.comeBack();
      if (this.mode === "live" && this.live === null && this.configMode !== "synthetic") {
        this.startLive();
      }
      if (this.mode === "synthetic" && this.configMode === "auto") this.retryLiveSoon();
      if (this.mode === "replay" && !this.paused) this.replay?.resume();
    }
  }

  /**
   * The order drawn nearest the pointer: rows are searched outward from
   * `tickAt`, the fractional tick under the pointer, nearest first and no
   * farther than `reachTicks` and only inside `tickMin..tickMax` (the rows
   * with a visible pixel), and in a row the order whose queue span holds
   * `cumSats` wins; past the back of the queue, within `satsSlop`, the last
   * order does (the renderer draws the shortest cells longer than their size,
   * so the visible end of a queue can sit a pixel or two past its total).
   */
  inspect(
    sides: readonly Side[],
    tickAt: number,
    reachTicks: number,
    cumSats: Sats,
    satsSlop: Sats,
    tickMin = 1,
    tickMax = Infinity,
  ): InspectionResult | null {
    // Only occupied levels are visited, outward from the pointer in each
    // side's sorted ticks: zoomed out to the whole book the reach is millions
    // of ticks, nearly all of them empty.
    const walks = sides.map((side) => {
      const book = this.engine.sideBook(side);
      const at = book.searchTick(tickAt);
      return {
        side,
        ticks: book.ticks,
        up: Math.max(at, book.searchTick(tickMin)),
        down: Math.min(at, book.searchTick(tickMax + 1)) - 1,
      };
    });
    for (;;) {
      // At equal distance the higher price goes first, then the earlier side.
      let at: { walk: (typeof walks)[number]; tick: PriceTick; far: number; upward: boolean } | undefined;
      for (const walk of walks) {
        for (const upward of [true, false]) {
          const tick = walk.ticks[upward ? walk.up : walk.down];
          if (tick === undefined || tick < tickMin || tick > tickMax) continue;
          const far = Math.abs(tick - tickAt);
          if (far > reachTicks) continue;
          if (at === undefined || far < at.far || (far === at.far && tick > at.tick)) {
            at = { walk, tick, far, upward };
          }
        }
      }
      if (at === undefined) return null;
      const found = this.inspectLevel(at.walk.side, at.tick, cumSats, satsSlop);
      if (found !== null) return found;
      if (at.upward) at.walk.up++;
      else at.walk.down--;
    }
  }

  private inspectLevel(side: Side, tick: PriceTick, cumSats: Sats, satsSlop: Sats): InspectionResult | null {
    const level = this.engine.sideBook(side).levels.get(tick);
    if (level === undefined || cumSats > level.totalSats + satsSlop) return null;
    const store = this.engine.store;
    let cum = 0;
    let position = 0;
    for (let slot = level.head; slot !== NIL; slot = store.next[slot]) {
      const sats = store.sats[slot];
      position++;
      if (cumSats < cum + sats || store.next[slot] === NIL) {
        const id = store.id[slot];
        const at = this.restedAtMs.get(id);
        return {
          id,
          side,
          tick,
          sats,
          aheadSats: cum,
          queuePosition: position,
          queueLength: level.count,
          ageSec: at === undefined ? 0 : (this.shownMs(Date.now()) - at) / 1000,
          liquidation: (store.flags[slot] & 1) !== 0,
        };
      }
      cum += sats;
    }
    return null;
  }

  /** Re-locate a previously inspected order by id. Null once it has filled,
   * cancelled, or been swept away in a reseed — the caller closes the box
   * rather than keep describing an order that is no longer in the book. */
  inspectById(id: number): InspectionResult | null {
    const store = this.engine.store;
    const slot = store.idToSlot.get(id);
    if (slot === undefined) return null;
    const side = store.side[slot] as Side;
    const tick = store.tick[slot];
    const level = this.engine.sideBook(side).levels.get(tick);
    if (level === undefined) return null;
    let cum = 0;
    let position = 0;
    for (let s = level.head; s !== NIL; s = store.next[s]) {
      position++;
      if (s === slot) {
        const at = this.restedAtMs.get(id);
        return {
          id,
          side,
          tick,
          sats: store.sats[slot],
          aheadSats: cum,
          queuePosition: position,
          queueLength: level.count,
          ageSec: at === undefined ? 0 : (this.shownMs(Date.now()) - at) / 1000,
          liquidation: (store.flags[slot] & 1) !== 0,
        };
      }
      cum += store.sats[s];
    }
    return null;
  }

  /** The current book as seed orders (queue order preserved), for handoff. */
  private exportBook(): SeedOrder[] {
    const orders: SeedOrder[] = [];
    for (const side of [Side.Bid, Side.Ask] as Side[]) {
      const book = this.engine.sideBook(side);
      for (const tick of book.ticks) {
        const level = book.levels.get(tick)!;
        for (let slot = level.head; slot !== NIL; slot = this.engine.store.next[slot]) {
          orders.push({
            id: this.engine.store.id[slot],
            side,
            tick,
            sats: this.engine.store.sats[slot],
            micro: this.engine.store.micro[slot],
          });
        }
      }
    }
    return orders;
  }
}

/**
 * An order's rest time as the cell shader reads it, in seconds from the age
 * epoch. A seeded order did not arrive at the seed: the book was already
 * there, and a snapshot stamps every order with the one snapshot time. So it
 * is packed one arrival ramp earlier, which keeps a reseed from fading the
 * whole field in from 30% as if every order had just landed. This is the
 * shader's copy only; the inspector reads the unshifted time, and 120ms
 * changes nothing else the shader does with age (the ember starts at 60s).
 *
 * Floored well before Float32 gets coarse. Anything this old is fully
 * embered in the shader, so the clamp changes no pixel — and it must be a
 * CONSTANT floor, not one relative to now, or an ancient order would
 * re-write itself on every frame and defeat the whole point.
 */
export function packedRestedAtSec(atMs: Milliseconds, epochMs: Milliseconds, seedAtMs: Milliseconds): number {
  const shown = atMs <= seedAtMs ? atMs - ARRIVAL_RAMP_MS : atMs;
  return Math.max((shown - epochMs) / 1000, -1_000_000);
}

/**
 * A live book can be transiently crossed (venue truth we absorbed); the
 * internal matcher must not START crossed, so a handoff seed drops crossing
 * orders, newest first — the stalest picture of the far side is likelier to
 * be the wrong one, and dropped simulation seed is disclosed simulation.
 */
export function sanitizeSeed(orders: SeedOrder[]): SeedOrder[] {
  const kept = [...orders];
  for (;;) {
    let bestBid: SeedOrder | null = null;
    let bestAsk: SeedOrder | null = null;
    for (const o of kept) {
      if (o.side === Side.Bid) {
        if (bestBid === null || o.tick > bestBid.tick) bestBid = o;
      } else if (bestAsk === null || o.tick < bestAsk.tick) {
        bestAsk = o;
      }
    }
    if (bestBid === null || bestAsk === null || bestBid.tick < bestAsk.tick) return kept;
    const crossing = kept.filter((o) =>
      o.side === Side.Bid ? o.tick >= bestAsk!.tick : o.tick <= bestBid!.tick,
    );
    let drop = crossing[0];
    for (const o of crossing)
      if (o.micro > drop.micro || (o.micro === drop.micro && o.id > drop.id)) drop = o;
    kept.splice(kept.indexOf(drop), 1);
  }
}
