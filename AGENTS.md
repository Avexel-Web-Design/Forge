# Forge · FRC Team 7790

This repository is Forge, a heavily modified fork of PenguinCAM.
Use Forge for the app name. Preserve upstream license and attribution.

Read [BAYWATCH.md](BAYWATCH.md) for the team's workflow, machine assumptions,
safety notes, development commands and deployment. The README after its opening
note describes upstream PenguinCAM. Verify inherited features against this fork
before recommending them.

The live app is https://forge.frc7790.com. The Cloudflare Worker in cloud/index.mjs
handles Dashboard access and cloud routing. Running Flask alone omits Worker
services. Check both paths when changing features that cross that boundary.

## G-code hygiene

Controllers misread some comments, so all G-code must be pure ASCII with no
nested parentheses and no `[` or `]` inside a comment. Watch interpolated
values in f-strings. `gcode_hygiene.py` enforces this in three layers:

1. Every program is assembled by `finalize_gcode()`, which repairs bad lines.
   Any new place that builds a program must use it, not `'\n'.join(...)`.
2. `make test` sets strict mode, so `finalize_gcode()` raises instead.
   Keep the `-t .` flag in the Makefile so `tests/__init__.py` loads.
3. `tests/test_gcode_hygiene.py` lints comment literals in the sources.
   Add new G-code-emitting modules to its `GCODE_SOURCES`.

Run `make test` after code changes and `npm run test:pages` for wizard UI changes.
