---
name: visual-craft
description: Use when designing or tuning any motion, color, timing or composition. The piece is still, wide and sharp, so adding motion is what needs defending, not removing it.
---

# Visual craft

The owner's standing instruction, which beats every timing value: *"this piece should be still, wide, and sharp.
Motion is not the medium anymore. When in doubt, remove animation rather than tune it."* Rules not listed here
(composition, camera, colour, reduced motion, judging), reasons and constants are in `docs/craft.md` §2. Read it
before any visual change.

- Owner-verified on hardware, never: whole-field persistence or afterglow, lingering event smears, a glow behind
  the field. And no event flash of any kind: not softened, not gated, not brief.
- What moves is a closed list: the arrival ramp (alpha only), the camera's designed move, the viewer's own motion,
  the mode cross-fade, chrome fades (opacity only). A sixth needs the owner's word.
- Decided 2026-09-23: no arrival flare, captions only while the viewer is engaged, length scale held once
  committed. None of the three comes back without the owner's word.
- Do not retune the row floor `MIN_ROW_PX` without the owner ("make the lines a little thicker", 2026-09-24;
  3px rows were "too thin for sure").
- Nothing on the render path eases asymptotically: a finite curve that lands on its target, or an exact hold.
  Deadband first, move once, then hold. What moves across the device grid moves in whole device pixels.
- Both bests stay in the frame once a wider spread has held half a second; row thickness yields. A pan detaches
  the camera until the viewer recenters. Row heights and all four cell edges are whole device pixels.
- At rest nearly every frame writes nothing; lowering that share is a regression. Detectors and narration always run.
- Side is position plus hue. No third hue without a domain meaning and an explainer entry. No white as an event.
- Empty space is the market being thin. Leave it. Wordless at rest, but for the provenance line.
- Render at full devicePixelRatio up to 3x, feather in device pixels (softness on a 3x phone, owner-verified).
- Seam (desktop) and spine (phone) are the same cells: change both or neither.
- Would you notice if this animation were deleted? If barely, delete it.
