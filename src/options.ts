import type { SourceKind } from "./sources/source";

export interface PageOptions {
  mode: "auto" | SourceKind;
  seed: number;
  hud: boolean;
  /** Other places to take data from. Only for development: anywhere else a
   * link could show a made-up market under the live label. */
  replayUrl?: string;
  wsUrl?: string;
  restBase?: string;
}

const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

/** What the page's address asks for. Anything it does not understand is the
 * default: live, falling back by itself, from a seed off the clock. */
export function readOptions(
  search: string,
  page: { hostname: string; development: boolean; nowMs: number },
): PageOptions {
  const params = new URLSearchParams(search);
  const mode = params.get("mode");
  const seedText = params.get("seed")?.trim() ?? "";
  const seed = Number(seedText);
  const trusted = page.development || LOCAL_HOSTS.includes(page.hostname);
  const replayUrl = trusted ? params.get("replay") : null;
  const wsUrl = trusted ? params.get("ws") : null;
  const restBase = trusted ? params.get("rest") : null;
  return {
    mode: mode === "live" || mode === "synthetic" || mode === "replay" ? mode : "auto",
    seed: seedText !== "" && Number.isFinite(seed) ? seed : page.nowMs % 2 ** 31,
    hud: params.get("hud") === "1",
    ...(replayUrl !== null ? { replayUrl } : {}),
    ...(wsUrl !== null ? { wsUrl } : {}),
    ...(restBase !== null ? { restBase } : {}),
  };
}
