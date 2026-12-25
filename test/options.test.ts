import { describe, expect, it } from "vitest";
import { readOptions } from "../src/options";

const published = { hostname: "example.org", development: false, nowMs: 1_234 };

describe("what the page's address may ask for", () => {
  it("takes the three modes, and automatic for anything else", () => {
    for (const mode of ["live", "synthetic", "replay"]) {
      expect(readOptions(`?mode=${mode}`, published).mode).toBe(mode);
    }
    for (const search of ["", "?mode=", "?mode=Live", "?mode=toString", "?mode=auto"]) {
      expect(readOptions(search, published).mode).toBe("auto");
    }
  });

  it("falls back to the clock for a seed that is no number", () => {
    expect(readOptions("?seed=42", published).seed).toBe(42);
    expect(readOptions("?seed=0", published).seed).toBe(0);
    for (const search of ["", "?seed=", "?seed=abc", "?seed=NaN", "?seed=Infinity", "?seed=%20"]) {
      expect(readOptions(search, published).seed).toBe(1_234);
    }
  });

  it("reads other data addresses in development and on this machine only", () => {
    const search = "?ws=ws://evil.example&rest=https://evil.example/api&replay=https://evil.example/x";
    const asked = {
      wsUrl: "ws://evil.example",
      restBase: "https://evil.example/api",
      replayUrl: "https://evil.example/x",
    };
    const plain = { mode: "auto", seed: 1_234, hud: false };
    expect(readOptions(search, published)).toEqual(plain);
    expect(readOptions(search, { ...published, hostname: "localhost.example.org" })).toEqual(plain);
    expect(readOptions(search, { ...published, development: true })).toEqual({ ...plain, ...asked });
    for (const hostname of ["localhost", "127.0.0.1", "[::1]"]) {
      expect(readOptions(search, { ...published, hostname })).toEqual({ ...plain, ...asked });
    }
  });
});
