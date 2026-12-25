import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reportVisibility, wireInput } from "../src/input";
import { Camera } from "../src/render/camera";

describe("telling the worker whether anyone can see the page", () => {
  const page = (hidden: boolean) => Object.assign(new EventTarget(), { hidden }) as unknown as Document;

  it("reports a page that was opened in a background tab", () => {
    const doc = page(true) as Document & { hidden: boolean };
    const said: boolean[] = [];
    reportVisibility(doc, (hidden) => said.push(hidden));
    expect(said).toEqual([true]);
    Object.assign(doc, { hidden: false });
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(said).toEqual([true, false]);
  });

  it("says nothing of a page that opened in view", () => {
    const said: boolean[] = [];
    reportVisibility(page(false), (hidden) => said.push(hidden));
    expect(said).toEqual([]);
  });
});

describe("the hand on the book", () => {
  let nowMs = 0;
  beforeEach(() => {
    nowMs = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => nowMs);
  });
  afterEach(() => vi.restoreAllMocks());

  /** An element inside the page's own panels, or the bare book. */
  const PANEL = { closest: (s: string) => (s === "button, .explainer" ? {} : null) };
  const BOOK = { closest: () => null };

  function open() {
    const handlers = new Map<string, ((e: unknown) => void)[]>();
    const win = {
      innerHeight: 800,
      addEventListener: (type: string, fn: (e: unknown) => void) =>
        void handlers.set(type, [...(handlers.get(type) ?? []), fn]),
    } as unknown as Window;
    const camera = new Camera();
    camera.follow(10_000, 30, 2, 800, { frac: 0.5, minPpt: 4.5, maxPpt: 32 });
    const calls: string[] = [];
    let explainer = false;
    const ui = {
      engage: () => {},
      explainerOpen: () => explainer,
      inspectAt: () => void calls.push("inspect"),
      closeInspector: () => void calls.push("close"),
    };
    const recenter = camera.recenter.bind(camera);
    camera.recenter = () => {
      calls.push("recenter");
      recenter();
    };
    wireInput(win, ui, camera);
    /** Dispatch an event; true when the page kept it from the browser. */
    const fire = (type: string, e: Record<string, unknown> = {}): boolean => {
      let prevented = false;
      for (const fn of handlers.get(type) ?? []) {
        fn({ target: BOOK, preventDefault: () => (prevented = true), ...e });
      }
      return prevented;
    };
    const pointer = (pointerType: "mouse" | "touch", pointerId: number) => ({
      down: (y = 400, more = {}) =>
        fire("pointerdown", { pointerType, pointerId, button: 0, clientX: 300, clientY: y, ...more }),
      move: (y: number, buttons = 1, more = {}) =>
        fire("pointermove", { pointerType, pointerId, buttons, clientX: 300, clientY: y, ...more }),
      up: (y = 400, more = {}) =>
        fire("pointerup", { pointerType, pointerId, button: 0, clientX: 300, clientY: y, ...more }),
    });
    return {
      camera,
      calls,
      fire,
      mouse: pointer("mouse", 1),
      finger: (id: number) => pointer("touch", id),
      setExplainer: (on: boolean) => void (explainer = on),
    };
  }

  it("still hovers and drags after a right click whose release never came", () => {
    const { mouse, calls, camera } = open();
    mouse.down(400, { button: 2 });
    mouse.move(410, 0);
    expect(calls).toEqual(["inspect"]);
    mouse.down();
    mouse.move(420);
    expect(camera.detached).toBe(true);
  });

  it("hovers again after a press whose release went missing", () => {
    const { mouse, calls } = open();
    mouse.down();
    mouse.move(410, 0);
    expect(calls).toEqual(["inspect"]);
  });

  it("does not take the end of a pinch for a tap, nor two pinches for a double tap", () => {
    const { finger, calls } = open();
    for (let i = 0; i < 2; i++) {
      finger(1).down(300);
      finger(2).down(500);
      finger(1).up(300);
      finger(2).up(500);
      nowMs += 100;
    }
    expect(calls).toEqual([]);
    finger(3).down();
    finger(3).up();
    expect(calls).toEqual(["inspect"]);
    nowMs += 100;
    finger(4).down();
    finger(4).up();
    expect(calls).toEqual(["inspect", "recenter", "close"]);
  });

  it("leaves presses on the page's own panels to the panels", () => {
    const { mouse, fire, calls, camera } = open();
    mouse.down(400, { target: PANEL });
    mouse.move(450, 1, { target: PANEL });
    mouse.up(450, { target: PANEL });
    fire("dblclick", { target: PANEL });
    expect(camera.detached).toBe(false);
    expect(calls).toEqual([]);
    fire("dblclick");
    expect(calls).toEqual(["recenter", "close"]);
  });

  it("keeps a pinch on the open explainer from the browser and from the book", () => {
    const { fire, camera, setExplainer } = open();
    setExplainer(true);
    expect(fire("wheel", { ctrlKey: true, deltaMode: 0, deltaY: 50 })).toBe(true);
    const touches = (gap: number) => ({
      touches: [
        { clientX: 0, clientY: 0 },
        { clientX: 0, clientY: gap },
      ],
    });
    fire("touchmove", touches(100));
    fire("touchmove", touches(200));
    expect(camera.scaleHeld).toBe(false);
    // One finger's worth of wheel is the panel's own scroll.
    expect(fire("wheel", { deltaMode: 0, deltaY: 50 })).toBe(false);
    setExplainer(false);
    fire("touchmove", touches(100));
    fire("touchmove", touches(200));
    expect(camera.scaleHeld).toBe(true);
  });

  it("closes the order box when the view moves under it", () => {
    const moves: ((t: ReturnType<typeof open>) => void)[] = [
      (t) => t.fire("wheel", { deltaMode: 0, deltaY: 50 }),
      (t) => t.fire("wheel", { ctrlKey: true, deltaMode: 0, deltaY: 50 }),
      (t) => t.fire("keydown", { key: "+" }),
      (t) => t.fire("keydown", { key: "ArrowUp" }),
      (t) => t.fire("keydown", { key: "PageDown" }),
      (t) => t.fire("keydown", { key: "Home" }),
      (t) => {
        t.mouse.down();
        t.mouse.move(420);
      },
    ];
    for (const move of moves) {
      const page = open();
      move(page);
      expect(page.calls).toContain("close");
    }
  });

  it("leaves Ctrl+0 to the browser", () => {
    const { fire, calls } = open();
    fire("keydown", { key: "0", ctrlKey: true });
    fire("keydown", { key: "0", metaKey: true });
    expect(calls).toEqual([]);
    fire("keydown", { key: "0" });
    expect(calls).toContain("recenter");
  });
});
