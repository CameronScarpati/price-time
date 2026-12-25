import { reportVisibility, wireInput } from "./input";
import { Renderer } from "./render/renderer";
import { Ui } from "./ui/ui";
import type { MainToWorker } from "./worker/protocol";
import { readOptions } from "./options";

/**
 * Boot: a worker for the truth, a renderer for the looking, a UI for the
 * words. URL parameters for the modes that need asking for:
 *   ?mode=live|synthetic|replay   (default: auto — live, degrading honestly)
 *   ?seed=42                      (synthetic determinism)
 *   ?hud=1                        (frame-time HUD)
 */
function boot(): void {
  const root = document.getElementById("app")!;
  const options = readOptions(location.search, {
    hostname: location.hostname,
    development: import.meta.env.DEV,
    nowMs: Date.now(),
  });

  const glCanvas = document.createElement("canvas");
  glCanvas.className = "layer";
  const overlayCanvas = document.createElement("canvas");
  overlayCanvas.className = "layer";
  root.append(glCanvas, overlayCanvas);

  const worker = new Worker(new URL("./worker/main.ts", import.meta.url), { type: "module" });

  let renderer: Renderer;
  const ui = new Ui(root, worker, () => renderer, options.hud);
  try {
    renderer = new Renderer(glCanvas, overlayCanvas, worker, ui);
  } catch {
    ui.fatal("this piece needs WebGL2; a browser from the last few years will have it");
    return;
  }

  const { mode, seed, wsUrl, restBase } = options;
  const replayUrl = options.replayUrl ?? new URL("replay/session.jsonl.gz", document.baseURI).href;
  worker.postMessage({
    type: "init",
    mode,
    seed,
    replayUrl,
    ...(wsUrl !== undefined ? { wsUrl } : {}),
    ...(restBase !== undefined ? { restBase } : {}),
  } satisfies MainToWorker);

  const resize = (): void => {
    // Full device resolution up to 3× — capping at 2 made every 3× phone
    // screen visibly soft. visualViewport tracks iOS URL-bar collapse, which
    // plain innerHeight misses.
    const dpr = Math.min(devicePixelRatio, 3);
    const w = window.visualViewport?.width ?? innerWidth;
    const h = window.visualViewport?.height ?? innerHeight;
    renderer.resize(Math.round(w), Math.round(h), dpr);
  };
  resize();
  addEventListener("resize", resize);
  window.visualViewport?.addEventListener("resize", resize);

  reportVisibility(document, (hidden) => {
    worker.postMessage({ type: "hidden", hidden } satisfies MainToWorker);
  });

  const input = wireInput(window, ui, renderer.camera);

  // Render at ≤60fps even on 120Hz ProMotion displays: this content is a
  // mostly-still field with discrete events, and halving the fill-rate bill
  // on a 3x-resolution phone buys battery and thermal headroom that matter
  // more than 120Hz smoothness ever could here.
  let lastRenderMs = 0;
  const frame = (t: number): void => {
    if (t - lastRenderMs >= 15.5) {
      const dt = lastRenderMs === 0 ? 16.7 : Math.min(t - lastRenderMs, 50);
      lastRenderMs = t;
      input.travel(t, dt);
      renderer.tick(t);
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);

  // Dev hook for headless inspection (tools/screenshot.mjs and friends).
  (window as unknown as { __pt: unknown }).__pt = {
    camera: renderer.camera,
    layout: () => renderer.layoutParams,
    stats: () => renderer.frameStats(),
    book: () => ({ bestBid: renderer.bestBid, bestAsk: renderer.bestAsk }),
    frame: () => renderer.debugFrame(),
  };
}

boot();
