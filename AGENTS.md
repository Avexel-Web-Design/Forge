# Baywatch CAM · FRC Team 7790

This repository is Baywatch CAM, a heavily modified fork of PenguinCAM.
Use Baywatch CAM for the app name. Preserve upstream license and attribution.

Read [BAYWATCH.md](BAYWATCH.md) for the team's workflow, machine assumptions,
safety notes, development commands and deployment. The README after its opening
note describes upstream PenguinCAM. Verify inherited features against this fork
before recommending them.

The live app is https://cam.frc7790.com. The Cloudflare Worker in cloud/index.mjs
handles Dashboard access and cloud routing. Running Flask alone omits Worker
services. Check both paths when changing features that cross that boundary.
