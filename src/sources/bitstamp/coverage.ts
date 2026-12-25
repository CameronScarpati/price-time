import type { Micro } from "../../engine/types";
import type { SourceEvent } from "../source";

/**
 * Seeding applies a REST snapshot and then the stream on top of it, which is
 * only sound when the stream held in hand reaches back to the snapshot's
 * moment. The venue can serve a book hundreds of milliseconds old (the
 * bundled replay session's snapshot is 701 ms older than the first message
 * its socket delivered). An order cancelled inside that window is in the
 * snapshot, and the message that removed it was never received, so it would
 * stand in the local book as a phantom until the next reseed.
 *
 * Stream stamps are whole milliseconds while the snapshot's is finer, and
 * messages sharing the first buffered message's millisecond may have gone by
 * before buffering began. So the snapshot is covered only when it falls in a
 * later millisecond than the first buffered order message. With nothing
 * buffered there is no evidence either way, and that is not coverage.
 */
export function snapshotCoversStream(snapMicro: Micro, firstStreamMicro: Micro | null): boolean {
  if (firstStreamMicro === null) return false;
  return snapMicro >= (Math.floor(firstStreamMicro / 1000) + 1) * 1000;
}

/** Venue time of the first order message in a buffered run, or null when it
 * holds none. Trade prints carry no state and prove nothing about coverage. */
export function firstOrderMicro(buffered: readonly SourceEvent[]): number | null {
  for (const event of buffered) {
    if (event.type === "command" && event.cmd.kind !== "seed" && "micro" in event.cmd) {
      return event.cmd.micro;
    }
  }
  return null;
}

/**
 * Whether a buffered message must be left out of the drain because the
 * snapshot is newer. The buffer can hold rests and reduces from before the
 * snapshot for orders the snapshot already saw die, and applying one would
 * resurrect a dead order that then crosses the book. A removal is always
 * safe: an id the book does not hold is ignored.
 *
 * Older means an earlier millisecond. A message stamped in the snapshot's
 * own millisecond may have come after it, and dropping an order created then
 * would lose it for good, while applying one the snapshot already includes
 * ends at the same book: the commands are idempotent, and a removal in that same
 * millisecond is in the buffer behind it.
 */
export function predatesSnapshot(event: SourceEvent, snapMicro: Micro): boolean {
  return (
    event.type === "command" &&
    (event.cmd.kind === "rest" || event.cmd.kind === "reduce") &&
    Math.floor(event.cmd.micro / 1000) < Math.floor(snapMicro / 1000)
  );
}
