import type { Milliseconds } from "./engine/types";
import type { Camera } from "./render/camera";
import { HIT_SLOP_PX } from "./render/layout";

/** Tell the worker when the page is hidden and shown. A page opened in a
 * background tab is hidden before anything changes, so that is said at once. */
export function reportVisibility(doc: Document, report: (hidden: boolean) => void): void {
  doc.addEventListener("visibilitychange", () => report(doc.hidden));
  if (doc.hidden) report(true);
}

/** What the gestures need of the page's words and panels. */
export interface InputUi {
  engage(): void;
  explainerOpen(): boolean;
  inspectAt(clientX: number, clientY: number, slopPx?: number): void;
  closeInspector(): void;
}

/** What the page puts over the book: a press there is not a press on it. */
const onPanel = (e: Event): boolean =>
  (e.target as Partial<Element> | null)?.closest?.("button, .explainer") != null;

/**
 * The hand on the book: drag or wheel pans price, Ctrl+wheel/pinch/+/- zooms,
 * hover/tap inspects, double-click or double-tap snaps back to the market,
 * arrows travel (held = accelerate), PageUp/Down leap a screen, Home returns.
 * `travel` advances a held arrow and is called once per frame.
 */
export function wireInput(
  win: Window,
  ui: InputUi,
  camera: Camera,
): { travel(nowMs: Milliseconds, dtMs: Milliseconds): void } {
  const viewH = (): number => win.visualViewport?.height ?? win.innerHeight;

  let dragging = false;
  // True once the drag passed the tap slop — from then on EVERY move pans.
  // (The old per-move 2px threshold quantized slow drags into a staircase.)
  let dragActive = false;
  let primaryPointer = -1;
  /** The pointers pressed on the book. */
  const pressed = new Set<number>();
  /** A second finger joined: the gesture is a pinch until every finger is
   * up, and lifting them is no tap. */
  let pinched = false;
  let lastY = 0;
  let pinchDist = 0;
  let lastTapMs = -Infinity;
  // Flick velocity: an exponentially-smoothed px/ms estimate from the last
  // few moves, released into the camera as momentum on pointerup.
  let velPxPerMs = 0;
  let lastMoveMs = 0;
  win.addEventListener("pointerdown", (e) => {
    // A right click opens the browser's menu, which can swallow its release.
    if (e.button !== 0 || onPanel(e)) return;
    pressed.add(e.pointerId);
    if (pressed.size === 1) {
      dragging = true;
      dragActive = false;
      pinched = false;
      primaryPointer = e.pointerId;
      lastY = e.clientY;
      velPxPerMs = 0;
      lastMoveMs = performance.now();
    } else {
      // Second finger down: this is a pinch now, not a pan — a two-finger
      // gesture whose pointermoves also panned made pinching judder.
      dragging = false;
      dragActive = false;
      pinched = true;
    }
  });
  const releasePointer = (e: PointerEvent): void => {
    if (!pressed.delete(e.pointerId) || e.pointerId !== primaryPointer) return;
    if (dragging && dragActive && camera.detached) {
      // Stale velocity (finger held still before lifting) means no flick —
      // release at zero so the glide degrades to a snap onto the row grid.
      const fresh = performance.now() - lastMoveMs < 80 && Math.abs(velPxPerMs) > 0.08;
      camera.fling(fresh ? velPxPerMs / camera.pxPerTick : 0);
    }
    dragging = false;
  };
  win.addEventListener("pointercancel", releasePointer);
  win.addEventListener("pointerup", (e) => {
    if (!pressed.has(e.pointerId)) return;
    const wasDrag = dragActive;
    releasePointer(e);
    dragActive = false;
    // A drag's release is not a tap: no inspector, no double-tap recenter.
    if (wasDrag || pinched || e.pointerId !== primaryPointer) return;
    if (e.pointerType === "touch") {
      const now = performance.now();
      if (now - lastTapMs < 300) {
        recenter();
        lastTapMs = -Infinity;
        return;
      }
      lastTapMs = now;
    }
    ui.inspectAt(e.clientX, e.clientY, e.pointerType === "touch" ? HIT_SLOP_PX.touch : HIT_SLOP_PX.mouse);
  });
  win.addEventListener("dblclick", (e) => {
    if (!onPanel(e)) recenter();
  });
  win.addEventListener("pointermove", (e) => {
    // A mouse moving with nothing held down was released out of our sight.
    if (e.pointerType === "mouse" && e.buttons === 0) pressed.delete(e.pointerId);
    if (dragging && e.pointerId === primaryPointer && e.buttons > 0) {
      const dy = e.clientY - lastY;
      if (!dragActive && Math.abs(dy) <= 3) return; // still could be a tap
      if (!dragActive) ui.closeInspector();
      dragActive = true;
      if (dy !== 0) {
        camera.panTicks(dy / camera.pxPerTick);
        const now = performance.now();
        const dt = Math.max(now - lastMoveMs, 1);
        velPxPerMs = velPxPerMs * 0.6 + (dy / dt) * 0.4;
        lastMoveMs = now;
      }
      lastY = e.clientY;
    } else if (e.pointerType === "mouse" && e.buttons === 0) {
      ui.inspectAt(e.clientX, e.clientY);
    }
  });

  const recenter = (): void => {
    camera.recenter();
    ui.closeInspector();
  };
  const zoom = (deltaPx: number): void => {
    camera.wheelZoom(deltaPx);
    ui.closeInspector();
  };
  const leap = (dPx: number): void => {
    camera.nudge(-dPx / camera.pxPerTick);
    ui.closeInspector();
  };

  // The wheel travels the price axis, the way it scrolls a page: a mouse has
  // no other way to move without holding a button down. Ctrl+wheel zooms,
  // and so does a trackpad pinch, which browsers report as a wheel with
  // ctrlKey set; that one must not reach the browser, or it zooms the page.
  win.addEventListener(
    "wheel",
    (e) => {
      const zooms = e.ctrlKey || e.metaKey;
      if (zooms) e.preventDefault();
      if (ui.explainerOpen()) return; // the panel scrolls; the book holds
      const px = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * viewH() : e.deltaY;
      if (zooms) zoom(px);
      else if (px !== 0) leap(px);
    },
    { passive: false },
  );
  win.addEventListener(
    "touchmove",
    (e) => {
      if (e.touches.length !== 2 || ui.explainerOpen()) return;
      const [a, b] = [e.touches[0], e.touches[1]];
      const d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      if (pinchDist > 0) {
        camera.pinchZoom(d / pinchDist);
        ui.closeInspector();
      }
      pinchDist = d;
    },
    { passive: true },
  );
  win.addEventListener("touchend", () => {
    pinchDist = 0;
  });

  // Held-key travel: a tapped arrow nudges a few rows; a HELD arrow
  // accelerates from a stroll to a sprint (integrated per-frame below), and
  // its release lands on the grid exactly like a flick. Down moves the
  // viewport down the book (toward deep bids), PageUp/Down leap a screen,
  // Home (or 0) returns to the market.
  let keyDir = 0;
  let keyHeldSince = 0;
  let keyVelPxPerMs = 0;
  win.addEventListener("keydown", (e) => {
    if (ui.explainerOpen()) return; // the panel scrolls; travel keys yield
    const chord = e.ctrlKey || e.metaKey;
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      const dir = e.key === "ArrowDown" ? 1 : -1;
      if (!e.repeat || keyDir !== dir) {
        keyDir = dir;
        keyHeldSince = performance.now();
        keyVelPxPerMs = 0;
      }
      ui.closeInspector();
      ui.engage();
    } else if (e.key === "PageUp" || e.key === "PageDown") {
      e.preventDefault();
      leap((e.key === "PageDown" ? 1 : -1) * viewH() * 0.85);
      ui.engage();
    } else if ((e.key === "+" || e.key === "=" || e.key === "-") && !chord) {
      // Ctrl/Cmd with these, and with 0, is the browser's own page zoom:
      // leave it be.
      e.preventDefault();
      zoom(e.key === "-" ? 160 : -160);
      ui.engage();
    } else if (e.key === "Home" || (e.key === "0" && !chord)) {
      recenter();
      ui.engage();
    }
  });
  win.addEventListener("keyup", (e) => {
    const dir = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    if (dir !== 0 && dir === keyDir) {
      camera.fling((-keyDir * keyVelPxPerMs) / camera.pxPerTick);
      keyDir = 0;
    }
  });
  win.addEventListener("blur", () => {
    keyDir = 0; // a keyup lost to focus change must not scroll forever
  });

  return {
    travel(nowMs, dtMs) {
      if (keyDir === 0) return;
      // Ramp from a stroll (0.6 screens/s) to a sprint (4 screens/s) over
      // ~1.6s of hold — tap to nudge, hold to speed through the book.
      const r = Math.min((nowMs - keyHeldSince) / 1600, 1);
      const smooth = r * r * (3 - 2 * r);
      keyVelPxPerMs = (viewH() * (0.6 + 3.4 * smooth)) / 1000;
      camera.panTicks((-keyDir * keyVelPxPerMs * dtMs) / camera.pxPerTick);
    },
  };
}
