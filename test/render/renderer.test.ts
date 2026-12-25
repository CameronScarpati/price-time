import { describe, expect, it, vi } from "vitest";
import { Renderer, type RendererDelegate } from "../../src/render/renderer";

/** Any GL call answers something truthy; nothing here looks at pixels. */
const gl = new Proxy({} as Record<string, unknown>, {
  get: (_target, name) => (/^[A-Z_0-9]+$/.test(String(name)) ? 1 : () => ({})),
});

describe("a graphics context the browser takes away", () => {
  it("is said on the page rather than left as an empty field", () => {
    const canvas = Object.assign(new EventTarget(), { getContext: () => gl });
    const overlay = { getContext: () => ({}) };
    const worker = Object.assign(new EventTarget(), { postMessage: () => {} });
    const fatal = vi.fn<(message: string) => void>();
    new Renderer(
      canvas as unknown as HTMLCanvasElement,
      overlay as unknown as HTMLCanvasElement,
      worker as unknown as Worker,
      { fatal } as unknown as RendererDelegate,
    );
    const lost = new Event("webglcontextlost", { cancelable: true });
    canvas.dispatchEvent(lost);
    expect(lost.defaultPrevented).toBe(true);
    expect(fatal).toHaveBeenCalledOnce();
    expect(fatal.mock.calls[0]![0]).toMatch(/reload/);
  });
});
