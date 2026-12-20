# Baywatch Receiver for Windows x64

The receiver uses Anomaly's Rune shell and notification crates. It runs in the
Windows notification area and saves files for an operator to open in gSender.
It has no machine connection.

## First use

1. Extract the ZIP to a permanent local folder, for example
   `%LOCALAPPDATA%\Baywatch Receiver`. Run `BaywatchReceiver.exe` once.
   Look for a blue target in the tray, including the hidden icons area.
   Start at sign-in is enabled on first launch. Toggle it in the tray menu.
2. On the laptop, sign in to https://forge.frc7790.com as a captain, mentor
   or coach. Open a saved project in Preview. Expand **AltMill → Delivery
   history**, select **Pair receiver** and copy just the code.
3. Within five minutes click the tray icon and select **Pair from clipboard**.
   The receiver stores its credential in Windows Credential Manager. Wait for
   **Online** in Preview. Pairing replaces the previous receiver for the team.
4. A team member can now choose **Send to CNC** in a saved project's Preview
   after preflight passes. Wait for **Delivered**. Use **Open incoming folder**
   in the tray and open the matching file manually in gSender. Check the
   program and setup at the machine. Delivery never opens or runs a program.

For example, the project Intake in Robot arrives as
`Documents\Baywatch CAM\Incoming\Robot\Intake-abcd1234.nc`. The eight-character
suffix identifies the delivery. Unfiled projects go directly into Incoming.
Windows-reserved characters become underscores. Use a local NTFS Documents
folder that supports hard links. A file conflict or failed write keeps the
job at the front of the queue. Check the tray status and resolve the error
to allow retries. Files already received remain on disk.

The receiver polls over outbound HTTPS every ten seconds. Windows can suppress
notifications. The tray and Preview show status independently. A receiver
appears offline after 45 seconds without contact. Up to 25 programs of up to
4 MiB each can wait offline. Queued programs retain their contents. Renaming
a folder in CAM updates the destination of pending programs.

## Folder renames in 0.2.0

Exit the old receiver, replace the executable in the same location and start
it again. Pairing is preserved. Select a folder in Team projects and click
the pencil beside the trash can. The paired receiver processes renames on
its next connection, including changes made while offline.

Only nonempty directories directly under Incoming containing exclusively
receiver-style files (names ending in a hyphen, eight hex digits and .nc)
are renamed. The receiver skips conflicts, links and names requiring Windows
character substitutions. Check Windows notifications for skipped renames
and resolve them manually. Renames never merge folders. Deleting a folder
in CAM does not delete laptop files.

To disconnect, select **Revoke access** in the same Preview panel.
Pending jobs remain for the next paired laptop. To remove the app, disable
**Start at sign-in**, choose **Exit**, and delete the extracted executable.
Remove the com.frc7790.BaywatchReceiver credential if still present.

## Build

Use stable Rust with the Windows x64 target. From this directory on Windows
run `cargo test --locked` and `cargo build --locked --release`. The executable
is `target/release/baywatch-receiver.exe`. On Linux with MinGW-w64 and the
Rust Windows GNU target, add `--target x86_64-pc-windows-gnu` to the build.
The executable is unsigned. No Rust installation is needed on the laptop.
