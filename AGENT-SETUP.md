# Set up HeadlessMC player detection

Use these steps to set up player detection on an existing private Minecraft host. For a new dashboard, follow steps 1–4 under [Windows or native Linux setup](README.md#windows-or-native-linux-setup), then configure the [Microsoft account and client profile](README.md#optional-microsoft-account-and-headless-clients). The dashboard operator chooses the password and completes Microsoft device sign-in.

1. Confirm the approved local profile uses Minecraft 1.21.11, Fabric Loader 0.20.1, and Java 21. Install the pinned [official HMC-Specifics 3.0.1 Fabric client JAR](https://github.com/headlesshq/hmc-specifics/releases/expanded_assets/3.0.1). Locate that profile’s **game directory**, the folder containing `options.txt` and `mods`. It is under the dashboard data directory’s `headless-client/home/mc` tree. Verify that `clientProfiles` includes its exact HeadlessMC profile name and that `clientServer` points to the intended host. MineScript is needed only for the optional [Python hold presets](README.md#minescript-python-holds).
2. Stop the client from **Players**. Run the installer from the dashboard project directory and pass the absolute path to the profile's game directory. It checks the official HMC-Specifics JAR’s SHA-256 before copying the bundled client mod. Re-running it with an identical installed build returns `"updated":false`.

   ```text
   npm run install:client-mod -- "<absolute profile game directory>"
   ```

3. Start the client and confirm it joins the configured Minecraft host. Have an authorized test player walk within 32 blocks of the bot and then leave. On **Players → Client logs**, verify one row with the username and time range. While the player is visible the range ends in **now**. After departure the row ends at the last observation. A clean bot stop also finalizes open ranges. Open **Visitors** to verify the same player appears in the weekly summary and **Visit console**.
4. Verify that the dashboard data directory now contains `headless-client/player-detections.jsonl` with a matching username and UTC time range. Each line is a visit with `clientId`, `name`, `firstSeen`, and `lastSeen` fields. The file survives restarts. The dashboard removes entries older than seven days. Treat this file as private operational data and keep account files and credentials on the host.

If the dashboard can connect but shows no detections, confirm the test player is visible and within range of the **bot**. Check that the packaged client mod is in the approved profile and that the bot was restarted after installation.
