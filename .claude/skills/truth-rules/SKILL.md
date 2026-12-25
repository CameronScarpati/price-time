---
name: truth-rules
description: Use when adding or changing anything visual (motion, easing, an effect, a transition, a caption), before writing it. Says what the piece may show without asserting something the market did not do.
---

# Truth rules

Interpolate presentation (where the camera stands, how a cell ramps in), never data (prices, sizes, orderings,
existence). If a viewer would conclude something else about the market, it is data. Worked examples, allowed and
forbidden: `docs/craft.md` §1.

Before adding a visual element:

1. Name the engine event that causes it. No event, no movement. If the book already shows that event by
   changing, prefer nothing.
2. Split its parameters into data (position, magnitude, count) and presentation (duration, easing, when it
   starts), and write the split in a comment.
3. Give it a `prefers-reduced-motion` form: the same designed moves, cut instead of eased. Not an off switch.
4. Never carry meaning in red/green alone. Side is position plus blue/amber.
5. If a viewer could mistake it for something the market did not do, or you are unsure, it is data: put it in
   the worker or leave it out.

Allowed by truth, and removed by the owner's decision (2026-09-23 for the last two): a flash on a trade (the
owner does not want a light going off), an order drawn brighter as it arrives, a caption while nobody is engaged.
The length scale is taken once per book, and again for a new layout or a new width in the phone layout
(2026-09-23, as relayed).

Removing motion is always safe. Adding it needs the argument.
