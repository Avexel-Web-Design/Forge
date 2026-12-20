# Forge first-cut checklist · Team 7790

**Status — physical testing pending.** Use this checklist with a trained mentor at the AltMill MK2 4×4 (SLB-EXT, grblHAL, 2.2 kW spindle, gSender). Save a dated copy for each test. An unchecked item in sections 1–4 means stop before cutting. A passing software test or enabled Download button does not authorize machine use.

**First test goal** — one shallow blind pocket in scrap plywood with the manually loaded .25″ single-flute endmill. No drilling, through cuts, released parts or tool changes. The RapidChange Solo can wait. Keep ATC verification off.

## 1. Confirm the machine and work area

- [ ] Record operator, supervising mentor, date, machine, gSender version and controller firmware below. Review the school shop procedure and Sienci’s [AltMill safety guidance](https://resources.sienci.com/view/am-safety/) and [MK2 final checks](https://resources.sienci.com/view/am-mk2-final-checks/).
- [ ] Wear eye and hearing protection, secure hair and loose clothing, set up appropriate dust collection and clear bystanders. Keep the emergency stop accessible. Agree on who stops the machine. Never leave it running unattended.
- [ ] Follow Sienci’s procedure to verify emergency stop, limit switches, homing (X−, Y+), axis direction, travel and soft limits. Confirm the controller’s actual travel with any installed accessories. Resolve alarms before continuing.
- [ ] With the machine secured against unexpected startup, check the cutter model, diameter, flute count, cutting length, stickout, collet fit and retention. Verify the cutter supports the planned entry. Inspect the spoilboard, dust shoe, clamps, hoses, setter and Solo for interference.
- [ ] Independently verify spindle and VFD control, direction, actual RPM, spin-up time and stop response using the manufacturer’s procedure. Forge emits a spindle start and a two-second dwell. If the spindle cannot reach the selected RPM in time, stop and resolve it before running.

## 2. Enter measured values in Forge

A captain, mentor or coach opens **Settings** via the gear. Changes affect the entire team. Record the previous values before editing.

- [ ] Enter measured usable X and Y travel. The 49″ defaults are assumptions. Measure usable Z above the wasteboard with this tool installed and enter it for the .25″ bit. Leave unmeasured tools at zero. Never copy the 5.5″ input ceiling or automated test values.
- [ ] Match the tool number to the actual bit. Default slots are T1 .125″ endmill, T2 .25″ endmill and T3 .201″ drill. Confirm the max pass depth and wasteboard allowance. The draft .008″ allowance applies to through cuts only.
- [ ] Under **Feeds and speeds → Plywood**, verify RPM, cut, ramp and plunge rates against the actual cutter and spindle specifications. Rates are inches/minute. Check the [profile](../baywatch.yaml) for approach and positioning feeds, entry geometry and pass limits. Inspect actual passes in the file because pocket clearing can differ from contour stepdown.
- [ ] Only after mentor review, mark the selected combination **Reviewed for testing**, save and reopen Settings to verify. Leave untested combinations unchecked. Regenerate Preview after changes and discard stale downloads.

## 3. Prove one simple project

- [ ] Create a named project and import [baywatch-coupon.dxf](../baywatch-coupon.dxf) once. Verify the 5″ × 3″ outline and .500″, .180″ and .201″ circles. Do not run the inherited PenguinCAM self-test file.
- [ ] Measure actual stock thickness and dimensions. Secure flat stock against movement. In Layout, enter the actual sheet size, place the part clear of edges and fixtures, and choose a repeatable G54 XY origin. Record it. Z0 is the wasteboard surface.
- [ ] Clear all operations. Set **only the .500″ circle** to Pocket, choose the .25″ endmill and enter a mentor-approved blind depth smaller than the measured thickness. Leave every other region at None. Auto assign would add unwanted operations.
- [ ] Confirm Preview shows **Single tool** and the intended bit. Run playback from start to finish with Material and Toolpath visible. Check retracts, entry, pocket, finish and all margins. Compare the physical stock position and fixtures with the complete sweep, including holder clearance. Forge cannot see the actual machine or clamps.
- [ ] Resolve every block. Open the exact downloaded or delivered file in gSender. Confirm the filename, units (G20), absolute positioning (G90), XY plane (G17), feed/minute (G94), G54, RPM, feeds, arc direction and incremental I/J centers. Verify helical motion support, safe first and last moves, spindle stop (M5) and program end (M30). Expect no M6, machine-coordinate park or unexpected offsets.
- [ ] Check commanded Z values in the file and gSender independently. **Preview can report zero as the minimum for a blind cut** because its range includes the initial zero. The lowest commanded Z must equal measured thickness minus pocket depth and stay above zero. Stop if the actual moves disagree.

**Worked software example only.** With .250″ stock, .050″ blind depth, a 7″ × 5″ sheet, part lower left at (1, 1) and origin at stock lower left, the pocket center is X2 Y2. The default profile generated a pocket floor at Z+.200″ and retract at Z+.750″. These example dimensions are for checking coordinates, not approved machine settings.

## 4. Air test, then get approval

- [ ] With a mentor, follow the shop’s approved dry-run procedure. Verify the spindle cannot start and prove clearance above the work and fixtures for the entire motion while remaining within upper Z travel. Do not rely on a preview, a paused spindle or an arbitrary Z shift.
- [ ] Run the air test under supervision. Observe axis direction, first move, complete XY envelope, retracts and final position. Stop on unexpected motion, approach to a limit, alarm or unclear behavior.
- [ ] Restore and independently verify the actual cutting setup after the test. Recheck homing as required, G54 XY, wasteboard Z0, current tool length and offsets, clamps, file and overrides. Check that no temporary dry-run offsets remain. Repeat the checks if the setup or file changes.
- [ ] Mentor authorizes this specific coupon. Record initials before starting. Keep the stop control within reach.

## 5. Evaluate the first cut

- [ ] Stop for movement, chatter, rubbing, smoke, unusual heat, chip buildup, lost position or unexpected spindle behavior. Follow the shop stop procedure. Wait for all motion to stop and secure the machine before reaching in.
- [ ] Measure pocket diameter, center and depth against the plan. Inspect finish, cutter, workholding and wasteboard. Record deviations and corrective action. Repeat with one change at a time before approving repeat use.

| Test record | Actual value |
|---|---|
| Date, operator, mentor and pre-cut initials | |
| Forge project, revision and exact NC filename | |
| gSender and firmware versions | |
| Tool model, slot, diameter, stickout and usable Z | |
| Measured travel, stock size, thickness and G54 location | |
| RPM, cut/ramp/plunge IPM and pass depth | |
| Expected vs measured diameter, center, depth and acceptance tolerance | |
| Air test result, cut result, issues and next action | |

## Later qualification — separate from the first pocket

- [ ] Test contours, tabs, through depth, remaining stock and wasteboard penetration on scrap before cutting released parts. Validate spacing and tool order on multiple parts. Check every assigned hole because nearest-bit selection can change its diameter. Confirm center-cutting capability before straight plunges.
- [ ] Qualify the .125″ mill, .201″ drill, polycarbonate, SRPP and 6061 aluminum individually with suitable workholding, chip control and tooling. A plywood test does not qualify other combinations.
- [ ] Before multi-tool work, identify the exact [RapidChange Solo](https://rapidchangeatc.com/) kit and setter, obtain its AltMill-specific instructions and confirm installation, wiring, reach and calibration. Establish whether gSender or the controller owns the cycle. Verify tool-length measurement, operator exchange pauses, safe return, fault handling and offset restoration under supervision.
- [ ] Check [gSender tool changing](https://resources.sienci.com/view/gs-tool-changing/). Its default Ignore setting skips M6. Verify the installed strategy handles Forge’s M6 T commands exactly once, including the first tool and repeated tools. Test the approved change cycle separately before checking the ATC box. Forge does not simulate macro travel. Then air-test a multi-tool coupon before cutting.
