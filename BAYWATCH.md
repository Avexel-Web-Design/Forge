# Baywatch CAM · FRC 7790

Local simulation build based on MIT-licensed PenguinCAM 6b296a5. Keep the original license. The upstream README describes the public service. Use these instructions for the fork.

Run from this directory with Python and uv.

```sh
uv venv
uv pip install -r requirements.txt pytest
.venv/bin/python -m pytest -q tests
.venv/bin/gunicorn --bind 127.0.0.1:7790 frc_cam_gui_app:app
```

Open http://127.0.0.1:7790/app and upload baywatch-coupon.dxf twice. Set thickness to 0.25 inches. Leave at least a cutter diameter between parts. Check the preview and downloaded text for T2, T1, T3 and T2 in order. Empty groups are skipped. The preview tracks cutter size but omits the macro and tool-change time.

## Limits before machine use

Home is X−, Y+. Both Sienci endmills are single-flute. Students remove tabs by hand. The router has no programmed end-of-job parking position. Usable Z above the spoilboard and spindle power are unknown. gSender tool changing has not been set up.

**Simulation only. Downloads contain executable motion, spindle and tool-change commands.** Have a mentor verify the actual spindle, bit models, individual feeds, drill RPM, tool table, macro, travel, clamps, Z clearance and homing. Check gSender's [tool-change passthrough](https://resources.sienci.com/view/gs-tool-changing/) and controller receipt under supervision. Require simulation, controlled air testing and material coupons before production.

G54 XY is the lower-left of the combined part bounds. The cutter extends outside those bounds. Allow extra stock, work offset and fixture clearance. Z zero is the spoilboard. The draft specifies 0.008 inch overcut. Parking and automatic tab removal are off. The firmware macro owns length compensation. No G43 or G49 is sent.

The server loads baywatch.yaml at startup. Slotting depth is absolute inches per contour pass. Pockets use the inherited clearing strategy. Detail routing selects whole narrow or split pockets and smaller millable circles. It does not rest-machine tight corners in larger pockets. Only .201-inch circles within .0001 inch use the drill. Other circles below .150 inch are rejected. Material feeds are shared across tools until individually qualified.

## Classroom setup still required

Keep the server on loopback. Before hosting, require classroom authentication at the ingress for every route, including uploads and downloads. A local reverse proxy alone would expose anonymous uploads. Use a private repository independent of the public upstream.

A classroom admin must register a private OAuth app with a Part Studio Element Right Panel at /onshape/element-panel and redirect /onshape/oauth/callback. Supply documentId, workspaceId, elementId, versionId and microversionId through Onshape's supported context placeholders. Configure BASE_URL, ONSHAPE_CLIENT_ID, ONSHAPE_CLIENT_SECRET, FLASK_SECRET_KEY, EMBED_COOKIES=1 and BAYWATCH_ROSTER (comma-separated Onshape emails) on the host. Keep credentials out of Git.

Use only documents shared with the whole roster. Immutable version and microversion geometry is shared across the installation. Live workspaces without a fresh revision identifier bypass cache. The SQLite store under BAYWATCH_DATA (default ~/.local/share/baywatch-cam) contains CAD data. Protect it accordingly. The header shows this installation's successful API calls by calendar year on page load and warns at 80% of 2,500. It cannot see other classroom apps or the company's actual renewal date.
