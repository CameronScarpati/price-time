---
name: engine-invariants
description: Use when changing src/engine/ (matching, order types, the store, book structure, command semantics). Says what the tests cannot tell you, such as who has authority, which odd semantics are right, and how to extend the property suite.
---

# Engine invariants

`checkInvariants` runs after every command of the property tests and holds the invariants themselves. What it
means, and why each odd rule is right: `docs/design.md` §4.

- `internal` authority (synthetic): the matcher decides and the book never crosses. A seed that would cross
  throws, so handoff seeds go through `sanitizeSeed`.
- `external` authority (live, replay): the venue decides. A transient cross is truth. A disagreement is applied
  and counted, never corrected.
- Commands check their authority and throw on a mix. Do not weaken that to "absorb": a mixed stream is a
  pipeline bug.
- `replace` loses priority and may execute. A venue price change goes to the back of the new level. `remove`
  with `tradedSats > 0` books the local remainder as the fill. `unfilled` exists so that conservation is
  observable; it is not unused.
- A new command or order type: extend the generators so that the property tests reach it, add examples that pin
  its semantics, and send any consumption through `consumeSlot`, the one path that live and synthetic share.
- No dependence on Map iteration order. A change that needs a clock belongs in the pipeline, and the time
  enters as a command field.
