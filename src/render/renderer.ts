import type { Milliseconds } from "../engine/types";
import {
  FRAME_BYTES,
  FRAME_HEADER_FLOATS,
  FRAME_STRIDE,
  Header,
  type FrameMeta,
  type MainToWorker,
  type WorkerToMain,
} from "../worker/protocol";
import { Camera } from "./camera";
import { CellPipeline } from "./gl/cells";
import { PostPipeline } from "./gl/post";
import { BAND_PX, snapCenterToDeviceGrid, type LayoutParams } from "./layout";
import { Overlay, type KeepOut } from "./overlay";

/**
 * The main-thread renderer: draws the worker's latest frame, owns the two
 * presentation clocks left (the camera's framing and the mode-transition
 * dip), and nothing else — it cannot invent a price, a size, or an
 * ordering, because everything it draws comes out of the transferred frame.
 */

/** Frame-time history the HUD reports over — ~10s at 60fps. */
const FRAME_TIME_WINDOW = 600;

/** The one framing profile, both layouts. See the camera's follow(). maxPpt
 * is a ceiling on how CLOSE the camera may ever stand, so a four-level book
 * cannot become a close-up of four bricks. Which limit binds depends on the
 * book. On the synthetic understudy the body-of-the-book span is narrow and
 * the ceiling binds (8 px/tick, rows ~7px). On a live book the span hint is
 * set by the price bound (packer.ts), about 320 ticks either side, and the
 * camera stands near 1.1 px/tick with rows at their 2 px floor (measured
 * 2026-09-23 on the recorded fixture and the bundled replay). */
const BIRDS_EYE = { frac: 0.82, minPpt: 0.05, maxPpt: 8 } as const;

/** Resting orders a two-sided book must hold before its length scale is
 * taken. The scale's statistic (median top-level order, or p80 level depth
 * on the spine) is noise on a handful of orders, and that matters only for
 * the understudy assembling from nothing — a venue snapshot or a seeded
 * handoff arrives whole, thousands of orders in one frame, and commits on
 * its first frame. Measured over synthetic seeds 1-60 against each book's
 * own 20-90s median: committing at 24 orders lands within half-to-double
 * (the band where lengths still read right relative to each other) in 59 of
 * 60 seeds for the median and 58 of 60 for p80, ~3s after boot (max 8s);
 * at 8 orders it misses in 7 and 25 of 60. The steady book's own statistic
 * wanders about that far, so waiting longer buys little. */
const LENGTH_SCALE_MIN_ORDERS = 24;

/**
 * The length scale (px per sat): committed ONCE per book, as a cut, then
 * held exactly. A scale is a lens on real sizes, so it may move — but every
 * move re-lengthens every cell in the field, and one that followed a noisy
 * median re-committed two or three times a minute at rest (measured: x0.41
 * to x1.55, plus three moves while the book assembled). Cell lengths only
 * have to be right RELATIVE to each other, which any committed scale gives.
 *
 * A new book is the only reason to look again: a mode switch, or a degraded
 * source (reseeding, reconnecting, a hidden tab), which always ends in a
 * fresh book; so does a viewport the old scale no longer fits (the spine
 * scales by width, the seam by order size). There is no eased move to cut
 * in reduced motion — both modes are the same single cut.
 */
export class LengthScale {
  private committed = false;
  private degraded = false;
  private layout = -1;
  private viewW = -1;

  constructor(public pxPerSat: number) {}

  /** Once per worker frame, with its metadata. */
  frame(meta: Pick<FrameMeta, "transition" | "degraded">): void {
    this.degraded = meta.degraded;
    if (meta.transition !== null || meta.degraded) this.committed = false;
  }

  /** Every drawn frame: the ideal scale for the book and viewport on screen.
   * Taken on the first frame the book has assembled; ignored after that. */
  offer(target: number, orders: number, twoSided: boolean, layout: 0 | 1, viewW: number): void {
    // Only the spine (layout 1) scales by width; a seam window dragged wider
    // keeps its book's scale.
    if (layout !== this.layout || (layout === 1 && viewW !== this.viewW)) this.committed = false;
    this.layout = layout;
    this.viewW = viewW;
    if (this.committed || this.degraded || !twoSided || orders < LENGTH_SCALE_MIN_ORDERS) return;
    this.pxPerSat = target;
    this.committed = true;
  }
}

interface HeldFrame {
  buffer: ArrayBuffer;
  f32: Float32Array;
  meta: FrameMeta;
  consumed: boolean;
}

export interface RendererDelegate {
  /** Called once per worker frame with fresh metadata (UI updates from here). */
  onMeta(meta: FrameMeta): void;
  /** Current chrome opacity, 0 at rest → 1 engaged. */
  chromeAlpha(): number;
  /** The tape panel's box in CSS px, or null while it is not laid out: the
   * overlay keeps its right-edge words clear of it. */
  tapeBox(): KeepOut | null;
  reducedMotion(): boolean;
  /** Something ended the piece: say so on the page. */
  fatal(message: string): void;
}

export class Renderer {
  private readonly gl: WebGL2RenderingContext;
  private readonly cells: CellPipeline;
  private readonly postFx: PostPipeline;
  private readonly overlay: Overlay;
  readonly camera = new Camera();

  private latest: HeldFrame | null = null;
  /** Which book state the GPU's instance buffer already holds. */
  private uploadedRevision = -1;
  private spare: ArrayBuffer | null = null;
  private requestInFlight = false;

  private readonly lengthScale = new LengthScale(42 / 8_000_000);
  private transitionStartMs = 0;
  private dpr = 1;

  private lastFrameMs = 0;
  /** Frame-time ring for the HUD and the recorded budget numbers. */
  readonly frameTimesMs: Milliseconds[] = [];
  private frameTimeAt = 0;
  private lastRevision = -1;
  private bookChangedAtMs = 0;
  private lastDrawMs = 0;

  layoutParams: LayoutParams;
  bestBid = 0;
  bestAsk = 0;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    overlayCanvas: HTMLCanvasElement,
    private readonly worker: Worker,
    private readonly delegate: RendererDelegate,
  ) {
    const gl = canvas.getContext("webgl2", {
      antialias: false,
      alpha: false,
      powerPreference: "high-performance",
    });
    if (gl === null) throw new Error("WebGL2 unavailable");
    this.gl = gl;
    // The browser may take the context away (a driver reset, too many tabs).
    // Every buffer and program goes with it, and the field with them.
    canvas.addEventListener("webglcontextlost", (e) => {
      e.preventDefault();
      delegate.fatal("the browser dropped this page's graphics; reload to bring the book back");
    });
    this.cells = new CellPipeline(gl);
    this.postFx = new PostPipeline(gl);
    this.overlay = new Overlay(overlayCanvas);
    this.layoutParams = {
      viewW: 0,
      viewH: 0,
      centerTick: 0,
      pxPerTick: 8,
      pxPerSat: this.lengthScale.pxPerSat,
      seamX: 0,
      layout: 0,
    };

    worker.addEventListener("message", (e: MessageEvent<WorkerToMain>) => {
      if (e.data.type !== "frame") return;
      this.requestInFlight = false;
      if (this.latest !== null) this.spare = this.latest.buffer;
      this.latest = {
        buffer: e.data.buffer,
        f32: new Float32Array(e.data.buffer),
        meta: e.data.meta,
        consumed: false,
      };
    });
    this.spare = new ArrayBuffer(FRAME_BYTES);
    this.latest = null;
    // Prime the pump with a second buffer so one can always be in flight.
    this.post({ type: "frame", buffer: new ArrayBuffer(FRAME_BYTES) }, []);
    this.requestInFlight = true;
  }

  private post(msg: MainToWorker, transfer: Transferable[]): void {
    if (msg.type === "frame") transfer = [msg.buffer];
    this.worker.postMessage(msg, transfer);
  }

  resize(cssW: number, cssH: number, dpr: number): void {
    this.dpr = dpr;
    this.canvas.width = Math.round(cssW * dpr);
    this.canvas.height = Math.round(cssH * dpr);
    this.gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    this.overlay.resize(cssW, cssH, dpr);
    this.layoutParams.viewW = cssW;
    this.layoutParams.viewH = cssH;
    this.layoutParams.dpr = dpr;
  }

  /** One animation frame: request the next state, draw the current one. */
  tick(nowMs: Milliseconds): void {
    const dtMs = this.lastFrameMs === 0 ? 16.7 : nowMs - this.lastFrameMs;
    this.lastFrameMs = nowMs;
    // Ring, not push/shift: Array#shift moves every element, and this runs on
    // every frame of a piece that is otherwise doing almost nothing.
    this.frameTimesMs[this.frameTimeAt] = dtMs;
    this.frameTimeAt = (this.frameTimeAt + 1) % FRAME_TIME_WINDOW;

    if (!this.requestInFlight && this.spare !== null) {
      const buffer = this.spare;
      this.spare = null;
      this.requestInFlight = true;
      this.post({ type: "frame", buffer }, [buffer]);
    }

    const frame = this.latest;
    const reduced = this.delegate.reducedMotion();
    if (frame === null) {
      this.drawBackdrop();
      return;
    }
    if (!frame.consumed) {
      frame.consumed = true;
      this.consumeMeta(frame.meta, nowMs);
    }

    const f32 = frame.f32;
    this.bestBid = f32[Header.BestBidTick] + f32[Header.BestBidTickLo];
    this.bestAsk = f32[Header.BestAskTick] + f32[Header.BestAskTickLo];
    // From the exact bests: float32 holds a half tick only below $83,886.
    const mid = this.bestBid !== 0 && this.bestAsk !== 0 ? (this.bestBid + this.bestAsk) / 2 : 0;
    const cssW = this.layoutParams.viewW;
    const cssH = this.layoutParams.viewH;

    const p = this.layoutParams;
    p.layout = cssW / cssH < 0.8 ? 1 : 0;
    // The spine lifts the composition to the portrait optical center — the
    // provenance and safe area occupy the bottom. Lockstep: layout.ts reads
    // this and cells.ts receives it as uCenterYPx.
    p.centerYFrac = p.layout === 1 ? 0.44 : 0.5;
    // One standpoint, always: the bird's eye the worker sized (packer.ts).
    // The bimodal dense/skeletal framing that used to live here is gone —
    // it re-chose how close to stand every time occupancy crossed a
    // threshold, and a standpoint that re-chooses itself is what made the
    // piece feel like it was chasing the market instead of showing it.
    // maxPpt is the whole point: it is a ceiling on how CLOSE the camera may
    // ever stand, so a thin book is a wide frame with space in it, never a
    // close-up of three bricks. minPpt is left far below any real fit so
    // legibility can never argue the frame narrower than the book.
    const spreadTicks = f32[Header.SpreadTicks];
    this.camera.follow(mid, f32[Header.SpanHintTicks], spreadTicks, cssH, BIRDS_EYE, nowMs);
    this.camera.setBounds(
      f32[Header.LoTick] + f32[Header.LoTickLo],
      f32[Header.HiTick] + f32[Header.HiTickLo],
    );
    this.camera.update(dtMs, nowMs, reduced);

    // Length scale (scale is presentation — a lens on real sizes). Desktop:
    // the median top-level ORDER reads ~26px — queue segments are the star.
    // Spine (phone): width is scarce, so scale by LEVEL depth instead — a
    // typical top row spans ~62% of the screen; scaling by order size there
    // left every row huddled at the left edge. Taken once per book, then
    // held: see LengthScale.
    let targetPxPerSat: number;
    if (p.layout === 1) {
      const p80Level = Math.max(f32[Header.CoreLevelP80Sats], 200_000);
      targetPxPerSat = (cssW * 0.62) / p80Level;
    } else {
      const coreMedian = Math.max(frame.meta.stats.coreMedianSats, 50_000);
      targetPxPerSat = 26 / coreMedian;
    }
    this.lengthScale.offer(targetPxPerSat, f32[Header.InstanceCount], mid !== 0, p.layout, cssW);

    // The camera's own centre stays continuous (the deadband and the glide
    // math need it); what gets DRAWN stands on the device grid, so a pan
    // slides the field in whole pixels instead of smearing every row's edges
    // across them. See snapCenterToDeviceGrid.
    p.centerTick = snapCenterToDeviceGrid(this.camera.centerTick, this.camera.pxPerTick, this.dpr);
    p.pxPerTick = this.camera.pxPerTick;
    p.pxPerSat = this.lengthScale.pxPerSat;
    p.seamX = p.layout === 0 ? cssW * 0.5 : 10;

    let dim = 0;
    if (this.transitionStartMs > 0) {
      const t = (nowMs - this.transitionStartMs) / 600;
      if (t >= 1) this.transitionStartMs = 0;
      else dim = Math.sin(Math.PI * Math.min(t, 1));
    }

    // Is this frame's picture the one already on screen? Every number that
    // reaches a shader is compared; nothing is inferred. A canvas that is not
    // drawn to keeps showing its last presented frame, so skipping here shows
    // the same pixels rather than a stale approximation of them.
    const revision = f32[Header.BookRevision];
    if (revision !== this.lastRevision) {
      this.lastRevision = revision;
      this.bookChangedAtMs = nowMs;
    }
    const alpha = this.delegate.chromeAlpha();
    const same = this.sameAsDrawn(
      revision,
      f32[Header.InstanceCount],
      p.centerTick,
      p.pxPerTick,
      p.pxPerSat,
      p.seamX,
      p.layout,
      p.centerYFrac ?? 0.5,
      p.viewW,
      p.viewH,
      this.dpr,
      dim,
      reduced ? 1 : 0,
      alpha,
    );
    // The one thing NOT in that list is the clock, which advances every
    // frame: age drives brightness, so a skipped frame is a frame whose
    // colours are a little stale. Two guards keep that invisible. The
    // arrival ramp is the fastest age effect at 120ms, and it only runs on
    // orders that just arrived — which is a book change — so a book that has
    // been still for longer than the ramp has none in flight. Past that, the
    // only age effect left is the ember, which travels base → ember over
    // 540s: at most 0.6 of a channel, so ~0.3 of an 8-bit step per second.
    // A second of staleness is below what the display can show.
    const rampQuiet = nowMs - this.bookChangedAtMs > 130;
    const ageFresh = nowMs - this.lastDrawMs < 1000;
    if (same && rampQuiet && ageFresh) return;
    this.lastDrawMs = nowMs;

    const fresh = this.uploadedRevision !== revision;
    this.uploadedRevision = revision;
    this.drawBackdrop();
    this.cells.draw(
      f32,
      f32[Header.InstanceCount],
      {
        viewW: cssW,
        viewH: cssH,
        centerTick: p.centerTick,
        pxPerTick: p.pxPerTick,
        pxPerSat: p.pxPerSat,
        seamX: p.seamX,
        layout: p.layout,
        minCellPx: 1.5,
        maxCellPx: cssW * 1.25,
        dim,
        reduced,
        centerYPx: cssH * (p.centerYFrac ?? 0.5),
        dpr: this.dpr,
        nowSec: frame.meta.nowSec,
        bandTopPx: BAND_PX[p.layout].top,
        bandBottomPx: BAND_PX[p.layout].bottom,
      },
      fresh,
    );

    this.overlay.draw(p, this.bestBid, this.bestAsk, 2, this.delegate.chromeAlpha(), this.delegate.tapeBox());
  }

  /** One opaque backdrop draw replaces clear + room + vignette: room gradient
   * and vignette are the same static radial math, and on a 3x 120Hz phone
   * every saved fullscreen pass is real battery. (No phosphor, no
   * persistence — the field is crisp by hard rule; see visual-craft.) */
  private drawBackdrop(): void {
    const isSpine = this.layoutParams.viewW / this.layoutParams.viewH < 0.8;
    this.postFx.backdrop(
      this.layoutParams.viewW,
      this.layoutParams.viewH,
      isSpine ? 0.28 : 0.3,
      isSpine ? 0.85 : 1,
      isSpine ? 1.2 : 1,
    );
  }

  /** Every value that reaches a shader, against the last frame actually
   * drawn. Kept as a flat number list so the comparison allocates nothing on
   * a path that runs sixty times a second. */
  private readonly drawn: number[] = [];
  private sameAsDrawn(...values: number[]): boolean {
    const drawn = this.drawn;
    let same = drawn.length === values.length;
    for (let i = 0; i < values.length; i++) {
      if (drawn[i] !== values[i]) same = false;
      drawn[i] = values[i];
    }
    return same;
  }

  /** A new worker frame's metadata: the UI's cue, and the mode-transition
   * dip's start. Discrete events no longer spawn anything to draw — a trade
   * is visible as the bar it consumed getting shorter, and a cancel as the
   * cell going; both are the book itself changing, not an effect over it. */
  private consumeMeta(meta: FrameMeta, nowMs: Milliseconds): void {
    if (meta.transition !== null) this.transitionStartMs = nowMs;
    this.lengthScale.frame(meta);
    // Where the old book's mid travelled says nothing about the new one.
    if (meta.transition !== null || meta.degraded) this.camera.forgetTravel();
    this.delegate.onMeta(meta);
  }

  /** Dev hook: the latest frame's header and a sample of instances. */
  debugFrame(): { header: number[]; sample: number[][] } | null {
    const f = this.latest;
    if (f === null) return null;
    const header = [...f.f32.subarray(0, FRAME_HEADER_FLOATS)];
    const count = f.f32[Header.InstanceCount];
    const sample: number[][] = [];
    for (let i = 0; i < Math.min(count, 8); i++) {
      const base = FRAME_HEADER_FLOATS + i * FRAME_STRIDE;
      sample.push([...f.f32.subarray(base, base + FRAME_STRIDE)]);
    }
    return { header, sample };
  }

  /** p50/p95/p99 over the recent window — the HUD and the recorded numbers. */
  frameStats(): { p50: number; p95: number; p99: number; over16_7: number } {
    const sorted = [...this.frameTimesMs].sort((a, b) => a - b);
    const at = (q: number) => sorted[Math.min(Math.floor(q * sorted.length), sorted.length - 1)] ?? 0;
    return {
      p50: at(0.5),
      p95: at(0.95),
      p99: at(0.99),
      over16_7: this.frameTimesMs.filter((t) => t > 16.7).length,
    };
  }
}
