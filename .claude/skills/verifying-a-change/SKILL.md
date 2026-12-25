---
name: verifying-a-change
description: Use before calling any change here done. Covers the checks that tests cannot make, which are watching the piece, the mode ladder, and when the soak is mandatory.
---

# Verifying a change

Passing checks are the floor. Run in this order; the checklists are in `docs/verifying.md`.

1. The command line in CLAUDE.md. A flaky test is a bug (the code is deterministic): never retry until green.
2. After an engine, worker, render or ui change, watch it for a full minute, desktop and narrow
   (`tools/screenshot.mjs` gives rest, engaged and phone), with `?hud=1`. `?mode=synthetic&seed=42` gives a fixed
   run for before and after. Pick one row and stare at it: it must not shift, creep or shimmer between the
   camera's rare designed moves, and nothing may move whose event you cannot name. After any motion change also
   check reduced motion: `page.emulateMedia({ reducedMotion: "reduce" })` or the OS toggle.
3. After a pipeline, source or ui change, kill the feed mid-session: the label turns to "simulated" at or before
   the texture changes, the book does not jump, no spinner ever. Restore it: back to live within about 30 s.
   Check `prefers-reduced-motion`, and that Tab reaches every control.
4. After a reconstruction or external-engine change, the soak is mandatory. Attach its `docs/perf/soak-*.json`.

Commit in coherent steps whose messages say why. Never commit captures outside `test/fixtures` and
`public/replay`, tuned-hot calibration values, or a quietly relaxed budget.
