# Forge · FRC 7790

Start with the [Forge first-cut checklist and test record](docs/FIRST_CUT.md) before machine use.

Local simulation build based on MIT-licensed PenguinCAM 6b296a5. Keep the original license. The upstream README describes the public service. Use these instructions for the fork.

Run from this directory with Python and uv.

```sh
uv venv
uv pip install -r requirements.txt pytest
.venv/bin/python -m pytest -q tests
.venv/bin/gunicorn --bind 127.0.0.1:7790 frc_cam_gui_app:app
```

Open http://127.0.0.1:7790/?local=1 and upload baywatch-coupon.dxf twice. Set thickness to 0.25 inches. Leave at least a cutter diameter between parts. On Toolpaths, choose Auto assign for each copy. With the default tool numbers, check the preview for T3 then T2. The coupon’s .18-inch circle receives a .201-inch bore with these defaults. Empty groups are skipped. The preview tracks cutter size but omits the macro and tool-change time.

## Layout

Stock starts fitted to the parts. With nothing selected, the toolbar shows stock width and height; edit either to fix the sheet dimensions. Select a part on the canvas or from the list to show its position, which sets the lower-left of a part’s rotated bounding box relative to the lower-left of the sheet. Shift-click to position multiple parts together. Drag a part or selection near the middle of a fixed sheet to snap horizontally, vertically, or both. Dashed guides show which axes are centered. The in/mm button at the right end of the toolbar converts the displayed dimensions.

Click the origin marker to select it, then drag the G54 XY zero or type its X and Y offsets from the sheet’s lower-left corner. Snap targets include stock corners, edge midpoints, part vertices, circle centers and the corners of each part’s outline box, which helps with rounded or irregular parts. Toggle Snap off or hold Alt for free placement. An origin snapped to a part follows that feature as the part moves or rotates. The outline box stays upright, so an origin on its lower-left corner stays at the lower left when the part turns. When stock and part points coincide, the part takes priority. A typed or freely placed origin stays at its sheet coordinates. Removing the anchored part leaves the origin at its last sheet coordinates. Reset restores the lower-left origin. Check the offset in Preview and the program header. Moving the origin can produce negative work coordinates.

## Planning cuts

Every region starts on None. Pick a part, then select a region in the drawing or list. Hole plunges one tool-sized bore at the area centroid regardless of the DXF diameter. The drill goes to full depth in one plunge unless the hole is deeper than Max peck in Settings. Endmills peck at the material's peck depth, or at Max peck if that is lower. Circular Hole cuts use the nearest tool diameter, with ties going to the smaller bit. Noncircular regions default to the .201-inch drill. Confirm the endmill supports straight plunges before machine testing. Pocket and Contour remember the last endmill selected in this browser. The drill is available only for Hole. Pocket clears the inside. Contour follows an inside edge or the outside profile. Depth is measured down from the top of the stock in your Setup units. Through uses the shared wasteboard penetration. Blind cuts stop above the wasteboard and omit tabs. Auto assign resets the selected part to through cuts for every feature. Ctrl-click or Shift-click regions in the drawing or sidebar to add or remove individual regions. Edit a selected row to apply changes to the selection. Click empty drawing space to deselect. Select all groups the current part’s assigned holes, contours or pockets. Changing a tool, operation or depth applies to that group immediately. Choose Done to return to individual regions.

The gear opens Machine settings. Dashboard captains, coaches and mentors can save changes. Other members have read-only access. The hosted site stores one versioned settings record in the team Durable Object. Local simulation uses a separate SQLite database. Each generation reads the latest record. Regenerate existing programs after a settings change. The three tool types and diameters are fixed. Tool numbers, maximum contour pass depths, the drill's Max peck and wasteboard penetration are editable. The material preset can further limit each pass.

## Flat-sheet downloads

CAM automatically chooses single-tool output when all assigned operations across
the sheet use one bit. The program names the tool to load manually and omits M6.
It still starts the spindle and moves the machine. Jobs using multiple tools
emit M6 T before the first cut and at each change. The RapidChange ATC and
gSender passthrough are verified. Make sure the controller's current tool
matches the spindle before starting.

In Settings, enter measured XY travel and usable Z above the wasteboard for
each installed tool. A zero Z value limits downloads to simulation drafts. Recheck
the limits when tool length, workholding or the spoilboard changes. The numeric
input ranges are software bounds, not ratings for the spindle or cutter.

Review RPM, plunge feed and endmill cutting and ramp feeds for each material
and tool before marking it reviewed for testing. The initial values are the
draft material presets. Positioning and approach feeds still use the machine
profile. Changing team settings invalidates existing flat-sheet download links.

Unmeasured tool heights or unreviewed material presets allow a simulation
draft download only. These files contain executable G-code. Do not run them.
Send to CNC requires verification. Motion violations block both downloads and
delivery. Pair and revoke the receiver under Machine settings.

Preview checks generated moves including the cutter radius, arc extrema, Z
travel and wasteboard depth. Extra margins are relative to the stock edges.
Verify that the actual sheet placement leaves that space inside usable travel.
The software cannot sense machine position, fixtures, tool stickout, controller
offsets or movements inside tool-change macros. These checks cover the flat-sheet
job workflow only.

## Limits before machine use

Home is X−, Y+. Both Sienci endmills are single-flute. Students remove tabs by hand. The router has no programmed end-of-job parking position. The spindle is 2.2 kW. Usable Z above the spoilboard is unknown. The RapidChange ATC and gSender tool changing are verified. Feeds and speeds are untested.

**Simulation only. Downloads contain executable motion, spindle and tool-change commands.** Have a mentor verify the actual spindle, bit models, individual feeds, drill RPM, travel, clamps, Z clearance and homing. Require simulation, controlled air testing and material coupons before production.

G54 XY defaults to the lower-left of the stock. Set the controller’s work zero to match the selected point. Thickness and sheet dimensions share the same display units. Layout checks the part outlines against the sheet. The cutter extends outside those bounds. Allow extra stock, work offset and fixture clearance. Z zero is the spoilboard. The draft specifies 0.008 inch overcut. Parking and automatic tab removal are off. The firmware macro owns length compensation. No G43 or G49 is sent.

2.5D mode imports one Onshape part with every face parallel to the selected face. Its regions default to From CAD, which steps each region down to the floor heights recognized in Onshape, shallow to deep, then cuts any through area with the chosen operation. Ledges below the top face are cleared before the outline is cut. Through and Depth still override a region. Faces at mid-height that face downward, such as undercuts, are not supported.

The server loads baywatch.yaml at startup. Settings sets the maximum depth per contour pass and per pocket level for each material and endmill, in absolute inches. Pockets clear each level with the inherited strategy. Detail routing selects whole narrow or split pockets and smaller millable circles. It does not rest-machine tight corners in larger pockets. Contour runs the cutter outside the outline and inside every other region by default. Inside or Outside flips the side, and the cut direction follows so it stays climb milling. Contour tabs are Auto (evenly spaced), None, or placed by hand: select one contour, choose Place tabs, then click the region to add a tab at the nearest point of its line, or click a tab to remove it. Manual tabs move with the part when it is rotated or flipped, and the ramp-in starts in the widest gap between them. A contour ramps from each pass straight into the next without lifting out of the cut, then finishes with one full lap at depth. The cutter only rises over tabs. Auto assign uses Hole for interior circles up to .25 inch and Pocket for larger circles. Milling a circular region requires at least 1.2 times the selected tool diameter. Settings stores material feeds separately for each tool.

## Cloudflare website

Open https://forge.frc7790.com and sign in through Dashboard. Return to forge.frc7790.com after signing in. Keep the development server on loopback. The Worker handles the exact /forge-login route on dash.frc7790.com and both site hostnames. Old cam.frc7790.com links redirect to Forge. Existing Windows receivers can still poll the old device endpoint. Keep the baywatch-cam Worker and storage bindings so existing team data stays available. It uses the LearnFRC account and D1 binding from the dashboard project. Avoid the older database with the same name in Avexel.

The login page checks the existing Dashboard cookie, rejects kiosk sessions and hands off an encrypted 60-second ticket by form POST. Forge gets an eight-hour cookie. Membership and Dashboard session expiry are checked on every request. Only approved members can reach the Python container. The Onshape panel does not rely on cookies, which Brave and other browsers withhold inside Onshape. It opens a first-party sign-in window at /session/panel, which goes through Dashboard and hands the panel an 8-hour token that it sends with each request. Page assets under /static are served without sign-in. Onshape authorization also runs in its own window. Its tokens are kept per Dashboard account in the Budget Durable Object, so they survive container restarts and deploys.

Run `npm ci` and `npm test`. Verify the account, Workers plan, Containers availability and both routes before publishing. Provision independent random Worker secrets CAM_LOGIN_KEY, CAM_ORIGIN_KEY and FLASK_SECRET_KEY (each at least 32 random bytes encoded as hex). Use the Cloudflare dashboard or pass a protected JSON file outside the project to `cf deploy --secrets-file`. Run `cf auth whoami` and verify frc@harborps.org. The Worker is connected to the repository for deployment. Confirm guest denial, approved sign-in, a DXF download and logout before inviting students. The Python origin must stay private. A container restart invalidates temporary download links.

## Onshape registration

Register **Forge** as a private classroom app. Configure read-only document and identity permissions, then assign it to the team. Use an Element Right Panel extension for Part Studios.

- OAuth redirect: `https://forge.frc7790.com/onshape/oauth/callback`
- Panel URL: `https://forge.frc7790.com/onshape/element-panel?documentId={$documentId}&workspaceId={$workspaceId}&elementId={$elementId}&versionId={$versionId}&microversionId={$microversionId}`

Set ONSHAPE_CLIENT_ID and ONSHAPE_CLIENT_SECRET as Worker secrets and restart the container. Never put credentials in Git. The dashboard controls website access. Onshape authorization is separate and needed only to import a face.

Use only documents shared with the entire team. Version and microversion geometry is shared across the installation. Live workspaces without a fresh revision identifier bypass cache. The hosted cache and call count live in a separate Durable Object. Local data stays under BAYWATCH_DATA (default ~/.local/share/baywatch-cam). The header shows successful calls by calendar year on page load and warns at 80% of 2,500. It cannot see other classroom apps or the actual company renewal date.

## Team projects

The Worker routes authenticated requests under `/api/projects` to the team's
`PROJECTS` SQLite Durable Object. Preserve that binding, class and object name
when updating the Worker. This is separate from the Dashboard database.

The project library is the upload site's home page. A named project saves after
a short pause in editing. Wait for Saved before closing the tab. Projects flushes
pending edits before returning to the library. Opening a project loads its saved
DXFs and geometry without calling Onshape. G-code is generated afresh.

Each revision stores the project settings, geometry, placement and operations.
DXFs are stored separately by SHA-256 and shared across revisions. Restoring
creates another revision. Stale edits can be saved as a copy. Deletion hides a
project and its history, retaining its records and files in storage. Deleting a
folder normally moves its projects out of the folder; the confirmation can also
delete them, limited to projects the member could delete individually.

For local development, Flask alone has no Worker storage. The local editor can
run without saving. With Flask on port 7790, run `node tests/library.mjs` and
`npm run test:pages` to exercise the project API against temporary SQLite.

## AltMill file delivery

See [Baywatch Receiver](receiver/README.md) for Windows setup, pairing and
build instructions. Send to CNC uses the same checked program as Download.
The Worker retrieves it directly from the private Flask origin. The team
Projects Durable Object stores the queue and the latest 100 delivery receipts.
No new binding is needed. Only the exact device endpoint accepts a receiver
credential without Dashboard login. Pairing and revocation require team staff.

Run the Worker tests with Node 26 and `npm test`. With the Python environment
active and Chromium installed, run `bash tests/cnc.sh` to test a real generated
program against temporary machine settings and SQLite on loopback port 7791.
Set CHROMIUM to the browser executable if it is outside /usr/bin/chromium.
The fixture settings are for automated tests only.
