#!/usr/bin/env node
/**
 * Record a live Bitstamp session to JSONL: a leading meta line, a group=2
 * snapshot taken after subscribing (mirroring the seeding procedure), every
 * raw message with its arrival time, and a closing group=2 snapshot for
 * end-state validation.
 *
 * The REST book can be served older than the first message the socket
 * delivered, and a capture seeded from such a snapshot holds orders that no
 * recorded message removes. So, as the live source does, the snapshot is
 * fetched again until it falls in a later millisecond than the first order
 * message received.
 *
 * Usage: node tools/capture.mjs [pair] [seconds] [outfile]
 */
const pair = process.argv[2] ?? "btcusd";
const seconds = Number(process.argv[3] ?? 120);
const outfile = process.argv[4] ?? `capture-${pair}-${Date.now()}.jsonl`;

import { createWriteStream } from "node:fs";

const out = createWriteStream(outfile);
const t0 = Date.now();
const write = (record) => out.write(JSON.stringify(record) + "\n");

const fetchSnapshot = async () => {
  const res = await fetch(`https://www.bitstamp.net/api/v2/order_book/${pair}/?group=2`, {
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`snapshot HTTP ${res.status}`);
  return res.json();
};

write({ type: "meta", pair, startedAtMs: t0, plannedSeconds: seconds });

let messages = 0;
/** Venue time of the first order message received, or null before any. */
let firstOrderMicro = null;
const ws = new WebSocket("wss://ws.bitstamp.net");
ws.onopen = async () => {
  for (const channel of [`live_orders_${pair}`, `live_trades_${pair}`]) {
    ws.send(JSON.stringify({ event: "bts:subscribe", data: { channel } }));
  }
  for (let attempt = 1; ; attempt++) {
    const snapshot = await fetchSnapshot();
    const covered =
      firstOrderMicro !== null &&
      Number(snapshot.microtimestamp) >= (Math.floor(firstOrderMicro / 1000) + 1) * 1000;
    if (covered) {
      write({ type: "snapshot", at: Date.now() - t0, data: snapshot });
      if (attempt > 1) console.log(`snapshot covered by the stream on attempt ${attempt}`);
      return;
    }
    if (attempt === 40) {
      console.error("no snapshot newer than the first order message after 40 attempts");
      process.exit(1);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
};
ws.onmessage = (m) => {
  messages++;
  const data = JSON.parse(m.data);
  if (firstOrderMicro === null && typeof data.event === "string" && data.event.startsWith("order_")) {
    firstOrderMicro = Number(data.data.microtimestamp);
  }
  write({ type: "msg", at: Date.now() - t0, data });
};
ws.onerror = (e) => console.error("ws error:", e.message ?? e);

setTimeout(async () => {
  ws.close();
  const closing = await fetchSnapshot();
  write({ type: "closing_snapshot", at: Date.now() - t0, data: closing });
  out.end(() => {
    console.log(`captured ${messages} messages over ${seconds}s → ${outfile}`);
    process.exit(0);
  });
}, seconds * 1000);
