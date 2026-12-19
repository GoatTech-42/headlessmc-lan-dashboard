# HeadlessMC LAN dashboard

Use your browser to manage HeadlessMC players. The dashboard shows running clients and recent activity, and gives you controls, scripts, and a client-side radar. Point `clientServer` at the hostname, optionally with `:port`, or the IPv4 address and port of your Minecraft server. HeadlessMC handles Microsoft device sign-in and launches Minecraft. To open the server administration workspace, set `clientWorkspace: false`.

For an agent installing the client mod or verifying detection logs, follow [Agent setup](AGENT-SETUP.md).

## Easy setup

1. Install Node.js 24 LTS (`24.7.0` or newer in the 24.x line).
2. Run the setup helper in this folder:
   - **Windows:** double-click `setup.cmd`, or run `setup.cmd` in a terminal.
   - **Linux/macOS:** run `sh setup.sh`.
   - **Any platform:** run `node setup.mjs` or `npm run setup`.
3. The helper installs the pinned packages, copies `dashboard.config.example.json` to `dashboard.config.json` when missing, prompts you to choose a dashboard password on first run, and starts the dashboard at `http://127.0.0.1:8080`.
4. Sign in with the password you chose. For unattended first-run setup, supply it through `HEADLESS_DASHBOARD_INIT_PASSWORD`. To choose a LAN address, Minecraft server, client profiles, or runtime paths, edit `dashboard.config.json` and restart the dashboard.

Keep `dashboard.config.json` and `.dashboard-data/` private. Git ignores both.

For client radar, install `radar-mod/hmc-dashboard-radar-1.0.0.jar` alongside HMC-Specifics in the approved Fabric Minecraft 1.21.11 profile’s `mods` directory. It samples visible, loaded client entities up to 32 blocks away, displays at most 64, and supplies positions to the dashboard through the managed client’s console. Coordinates, categories and activity appear once the client joins a world. Hosts, game versions and loaders outside the pinned test profile need separate verification.

## Windows or native Linux setup

1. Install Node.js 24 LTS, at least `24.7.0`. Development used `24.16.0`. In this folder, run `npm ci --ignore-scripts --omit=optional`. The two JavaScript packages are pinned in the lockfile. Run `npm audit signatures` to verify their registry signatures.
2. Copy `dashboard.config.example.json` to `dashboard.config.json`. The initial dashboard and Minecraft bindings are loopback. Run `npm run init` from an interactive host terminal and choose a separate dashboard password. Use the same OS account for setup and service. Keep the data directory on NTFS on Windows or owner-only mode `0700` on Linux. Set `HEADLESS_DASHBOARD_DATA` or `HEADLESS_DASHBOARD_CONFIG` if you need different paths. Use a new empty data directory on first run.
3. Run `npm start` and visit `http://127.0.0.1:8080`. Sign in with the dashboard password. If you want to inspect the interface before adding a game, open `/?preview=1` for a sample world. Preview blocks dashboard mutations.
4. Stage trusted Java and game artifacts. For the proposed Minecraft `1.21.11` baseline, install exact Temurin `21.0.13.1+2`. If you select a compatible `26.1+` target, verify exact Temurin `25.0.5.1+2` with your loader. Verify the Java distribution using the publisher's digest/signature and run its `java -version` on the host. Put the **binary** path (`bin/java.exe` or `bin/java`) and its SHA-256 in `java`. The dashboard checks the executable bytes against that approved hash. Put each server artifact in a directory outside the writable dashboard data directory. [Temurin 21](https://github.com/adoptium/temurin21-binaries/releases/tag/jdk-21.0.13.1%2B2) · [Temurin 25](https://github.com/adoptium/temurin25-binaries/releases/tag/jdk-25.0.5.1%2B2)
5. Add each approved server build to `artifacts` in `dashboard.config.json`. Restart the dashboard, create a server, review and accept the EULA, then start it. Copy its address into **Direct Connection** in Minecraft Java Edition. Use matching client and server versions and the matching mods for a modded server. [Minecraft EULA](https://www.minecraft.net/en-us/eula)

PowerShell file hash command on Windows:

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath 'C:\MinecraftRuntime\paper.jar'
```

On Linux, use `sha256sum /path/to/artifact`. The local digest records the approved bytes. Prefer a publisher digest or signature for initial provenance.

### Server artifact entries

For Paper, vanilla, and Fabric, use an absolute `path` to the pinned runnable server jar and a lowercase SHA-256. `version` is the exact Minecraft release and `build` identifies the exact published Paper build, vanilla release, or Fabric loader/launcher pair. Replace the placeholders with the publisher's build and digest. Fabric's server launcher and Paper's bootstrap may fetch their dependencies on initial startup. [Paper downloads](https://docs.papermc.io/misc/downloads-service/) · [Vanilla server](https://www.minecraft.net/en-us/download/server) · [Fabric server](https://fabricmc.net/use/?page=server)

```json
{
  "type": "paper",
  "version": "1.21.11",
  "build": "REPLACE_WITH_EXACT_BUILD",
  "path": "C:\\MinecraftRuntime\\paper.jar",
  "sha256": "REPLACE_WITH_SHA256"
}
```

For NeoForge, point `path` at an isolated server directory built by the official NeoForge installer. Use the installed build for `build`. Set `argsFile` to the loader's `libraries/net/neoforged/neoforge/<build>/win_args.txt` on Windows or `unix_args.txt` on Linux. Add `files`, a JSON object mapping every regular file under staged `libraries/` to its digest using slash-separated relative paths. Stage only reviewed installer output and leave the source directory read-only to the dashboard account where possible. [NeoForge server setup](https://docs.neoforged.net/user/docs/server/)

### LAN and firewall

- Give the host a stable private IPv4 address. Set `bind` and `lanAddress` to it and set `lanCidr` to your actual subnet, for example `192.168.1.0/24`. Set `port` to `8443` and `tls` to `{"cert":"absolute-cert.pem","key":"absolute-key.pem"}` for optional HTTPS. The certificate must match the dashboard address and be trusted on each device. To use unencrypted HTTP on your LAN, set `allowLanHttp: true` and use `8080`. HTTP carries the dashboard password, session cookie, and commands without transport encryption.
- Allow inbound TCP `8443` for the HTTPS dashboard or `8080` for HTTP, and TCP `25565` for the first Java server. The dashboard assigns additional servers from `25566` through `25620`. Open only the assigned ports you use. Restrict all rules to the trusted local subnet and, on Windows, the Private profile. Router forwarding, UPnP, RCON, and Minecraft query are unnecessary. A phone QR code in Settings contains only the configured dashboard URL.
- Set an optional `maxRamMiB` ceiling if the host also runs memory-intensive apps. The dashboard applies its own reserve and accounts for concurrent managed Java servers. The RAM limit applies to the Java heap. Typical total process memory includes native overhead.

### Optional Microsoft account and headless clients

Download the official **native** `3.0.0-RC9` asset for your OS and CPU. Set `launcher` to `{"path":"absolute path to native launcher","sha256":"published lowercase SHA-256"}`. For Windows x64 the digest is `2fd8cbc407c70fc32c4737affbda7578806d83a82e27b1e35da5792aabc3dbb7`. Use **Account → Sign in with Microsoft**. Enter the displayed user code on Microsoft's linked page only when you started the request. Minecraft account passwords and tokens stay out of the web UI. [HeadlessMC RC9 assets](https://github.com/headlesshq/headlessmc/releases/tag/3.0.0-RC9)

Use `clientProfiles` to allowlist exact, locally configured HeadlessMC profile names. Profiles are local to the private HeadlessMC storage rooted under `headless-client/home` in the dashboard data directory. Each approved stock profile must explicitly select the verified Java major (`21` or `25`) and a pinned Minecraft/loader version. Set `clientServer` to the Minecraft server hostname or IPv4 address, optionally with a port (default `25565`), and set `playerName` to your usual player username for the account-sharing warning. This only controls where the outbound Minecraft client connects; the dashboard website and console stay bound to loopback unless you separately configure LAN access below. Add an allowlisted profile in **Clients** and start it. Account operations are serialized, with one running headless client per stored account. [HeadlessMC profile documentation](https://headlesshq.github.io/headlessmc/commands/#profiles)

RC9 startup and pre-launch refresh are explicit. The older automatic refresh property names are documented for HeadlessMC 2.10.0. The dashboard does not run a second in-client refresh mechanism. On POSIX hosts it can schedule a controlled process-group stop, refresh and restart when the RC9 store exposes verified expiry metadata. On Windows, renew a long-running client with **Stop**, then **Start**. Real Microsoft authorization and POSIX expiry rollover still require an on-host test. See the source register alongside this package for the pinned command evidence.

Treat server jars, mods, and plugins as executable code. The service identity has access to its own files. A plugin running under that identity shares its permissions. Stage trusted code and use a separate OS identity and deployment if you need to isolate gameplay code from account credentials. Imported HeadlessMC profiles should be reviewed for extra agents, JVM arguments, and alternate endpoints before allowlisting them.

### Optional manual client controller

Install official HMC-Specifics `3.0.1` for the **client’s** exact Minecraft release and loader, then verify the checksum from its release before enabling the controller. For Minecraft `1.21.11` on Fabric, the published asset is `hmc-specifics-1.21.11-3.0.1-fabric-release.jar`, SHA-256 `91f04a9dd247be13d3826592012842fcdfd86d44a30d05f07df8d7aa8f680d4a`. Follow that release’s setup for the client profile. [Official release assets](https://github.com/headlesshq/hmc-specifics/releases/expanded_assets/3.0.1)

Set `clientController` to an object with a `profiles` array of approved names already listed in `clientProfiles`. The selected Minecraft profile should use W/A/S/D and Space. For **Attack once** and **Use once**, additionally bind distinct unused keyboard keys in Minecraft’s Controls and enter the corresponding lowercase keys in `bindings`. For example:

```json
"clientController": {
  "profiles": ["demo-fabric"],
  "bindings": { "attack": "k", "use": "m" }
}
```

Restart the dashboard, start that profile, and open **Clients → Controller** when the installed client has confirmed its input commands. Press and hold the direction buttons, WASD, or arrows. Use Space for jump, **J** for Attack, and **K** for Use. The **Attack and use** selector defaults to **Tap** for one press. Select **Hold** to keep the configured Attack or Use key down while you hold its button or shortcut. Changing modes releases active Attack and Use inputs. The controller sends fixed HMC-Specifics stdin commands for direct user input. Minecraft still owns the game connection. Holds release on pointer or key release, loss of focus, sign-out or expiry, and a five-second native limit. A quick re-press of the same binding can end early if the preceding upstream release timer is still pending. Live input in Minecraft remains an on-host check. [Tagged native key command](https://raw.githubusercontent.com/headlesshq/hmc-specifics/3.0.1/hmc-specifics-api/src/main/java/me/earth/headlessmc/mc/commands/KeyCommand.java)

### Minecraft commands and chat

With a running client whose HMC-Specifics controller is connected, use the **Minecraft command or chat** box in **Clients**. Start with `/` to send a Minecraft command, such as `/list` or `/home`; any other text is sent as chat. The dashboard passes slash commands through HMC-Specifics' `/` handler and prefixes chat for its `msg` handler, so the HeadlessMC launcher console itself is not exposed. Input is limited to one 256-character line, one entry per second, and Minecraft requires the client to be in a world. Slash commands use Minecraft's normal chat-command path and chat uses its normal chat path rather than custom packets. Recent entries stay in the current tab for Arrow Up/Down recall. **Client logs** notes that a command or chat message was requested; chat text is not recorded, and command arguments are omitted from the log. Server permissions and Minecraft's own command rules still apply.

## Backups, operations, and recovery

Daily backups are enabled by `backupIntervalMinutes: 1440`. Set `0` to turn scheduling off. A running server must acknowledge a save flush before its world is copied. Restore only while stopped. The previous world is retained as a recovery copy. After three crashes in ten minutes, the supervisor stops automatic restarts and shows the relevant console excerpt. An interrupted Modrinth install may leave a recovery journal in `plugins` or `mods`. Inspect the listed files and hashes on the host before clearing the journal and starting the server.

The console sends Minecraft commands to the game's stdin. HeadlessMC login and client output stay outside that stream. Console search and recent command history are tab-local. Suggested commands are common Minecraft commands. Availability varies by loader and game version. If RSS or TPS is unavailable, the inspector shows an unavailable value. Use `Ctrl+K` or `Cmd+K` for the command palette.

Only one dashboard process may own the data directory. After a forced termination, a `dashboard.lock` file can remain. Check the PID in the file and the host's Java processes before removing the lock. If a server process marker signals a potentially orphaned Java process, resolve it on the host before attempting another launch. Store a separate copy of valuable worlds before deploying upgrades.

## Start on boot with systemd

Use a dedicated `hmc-dashboard` system user and group. Install the app under `/opt/headlessmc-dashboard`, the config at `/etc/headlessmc-dashboard.json`, and verified runtimes in a readable path outside `/home`. Update `ExecStart` if Node 24 is installed elsewhere. Install packages before enabling the service. Create `/var/lib/headlessmc-dashboard` owned by that user and mode `0700`, then run first-run setup as that user:

```sh
sudo -u hmc-dashboard env HEADLESS_DASHBOARD_DATA=/var/lib/headlessmc-dashboard /usr/bin/node /opt/headlessmc-dashboard/server.mjs init
sudo install -m 644 headlessmc-dashboard.service /etc/systemd/system/headlessmc-dashboard.service
sudo systemctl daemon-reload
sudo systemctl enable --now headlessmc-dashboard.service
```

## Docker Compose on a Linux host

The included Compose file uses host networking so the dashboard can bind and verify your actual private LAN address. The host firewall applies to the dashboard and Minecraft ports. Put Linux runtime artifacts and any TLS certificates under `./runtime` and use `/runtime/...` paths in the JSON. Create `./state` with mode `0700` and owner UID/GID `1000` for the image's `node` user. Use host UID/GID mapping appropriate for your Docker installation. Build and initialize:

```sh
docker compose build
docker compose run --rm --no-deps dashboard node server.mjs init
docker compose up -d
```

Mount server libraries read-only from `/runtime` and allow writes only to `/state` and `/tmp`. The Compose file targets Docker Engine on Linux. Docker Desktop networking and the systemd unit still need deployment smoke tests on the selected host.

## Checks

Run `npm test`. For the JVM fixture, set `DASHBOARD_TEST_JAVA_HOME` to a local JDK directory. The Windows account fixture needs the Windows .NET Framework C# compiler, when available. Browser checks used Chromium desktop and phone viewports and exercised commands and panels with the keyboard. First-run password setup and RC9's version, debug, and targeted help were checked on Windows. Real Minecraft loader smoke tests, a real Microsoft device sign-in/revocation, LAN access from a second physical device, and Linux service deployment remain host acceptance checks.

## Live connection recovery

If the client reaches the menu without joining, open **Clients → Controller** and select **Connect / reconnect**. This sends HMC-Specifics' native `connect` command to the hostname and port in `clientServer`. Reconnecting can interrupt an existing session. The server console confirms whether the player joined. Wait three seconds before retrying.

If the dashboard restarts while a headless client is running, or the launcher exits while Minecraft stays open, the dashboard recovers the running client from HeadlessMC's process markers under the private client data directory. Before adopting or stopping a process, it verifies the process command line against the managed Minecraft and HeadlessMC directories. The client then shows **Running · recovered** and **Stop client** remains available, but controls, commands, scripts and radar stay disconnected until **Stop client** closes the recovered process and **Start client** launches one managed session. Starting another client or refreshing the account is blocked while a recovered process is running. A stale marker for a dead or unrelated process is ignored.

For creative flight, double-tap **Jump** in the controller, then hold it to ascend. Minecraft must already allow flight. Flight was tested with native inputs on Paper 1.21.11 and GrimAC 2.3.75. See the accompanying compatibility report for results and limitations.

Open **Script mode** in the controller to build a sequence of up to 16 blocks. **Use once** taps Attack or Use. **Hold** presses an available control for the duration you enter. **Toggle** alternates press and release, with a five-second cap. **Wait** pauses the sequence. Holds and waits accept 100–5000 milliseconds. The sequence stops when you close or leave the controller. To enable Sneak, bind an unused keyboard key in Minecraft and add it to `clientController.bindings.sneak`. The controller’s Sneak shortcut is **C**.

Open **Scripts** to build sequences or run **Hold Attack + Use**. With the included Fabric mod, the preset sets the Minecraft Attack action down directly and sets Use down after 250 ms. The dashboard shows the state Minecraft reports. Both remain held until you turn the switch off or the managed client stops. You can return to the dashboard in another browser session to turn it off. Sequence blocks are saved as inert drafts in the current browser and run only when you select **Run once**.

For mining, use **Mining hold** to keep Attack held by itself. **Look down** aims the headless player's crosshair toward the ground. The aim status shows whether Minecraft sees a block, an entity, or no target, and whether the client is currently breaking a block. **Client logs** records connection requests, client lifecycle, hold changes and observed mining activity.

### MineScript Python holds

The optional MineScript backend runs both hold switches through `minescript/dashboard_controls.py`. For the pinned Minecraft 1.21.11 Fabric profile, use MineScript 5.1 and Fabric API 0.141.7. Copy the Python file into that profile's `minescript` folder, configure a working `python` interpreter in `config.txt`, and add `autorun[*]=\dashboard_controls`. In the host dashboard JSON set `mineScript` to an object mapping the approved profile name to its `game-directory/minescript` path relative to the dashboard's private Minecraft directory. The Python script starts in an idle state when the client joins. It accepts the two fixed hold modes and release. The manual controller and sequence blocks continue to use the existing controller integration. [MineScript configuration](https://minescript.net/docs)

Before launch, the dashboard disables the first-run accessibility setup screen in the managed MineScript profile. That screen blocks normal gameplay input even after the client joins a world. Give Attack and Use unique client bindings. For example, bind Attack to **K** and Use to **M** and match those keys in the dashboard configuration. Minecraft defaults **L** to Advancements, which opens a screen and interrupts mining if Use shares the key. To mine, equip the appropriate tool, aim at a reachable block, and turn on **Mining**. **Attack + Use** also holds right-click, so an item actively in use can interrupt mining. [Minecraft client input mappings](https://maven.fabricmc.net/docs/yarn-1.21.11%2Bbuild.4/net/minecraft/client/MinecraftClient.html)

### Player inventory

Install the bundled client mod on the pinned Fabric profile and restart the client. In **Inventory**, choose **Open inventory** to open Minecraft's own Survival or Adventure inventory. Opening it releases held controls and stops active scripts. Gameplay controls stay paused until you close the menu. The multiplayer host continues running.

Click a slot to pick up or place a stack, right-click to split or place one item, drag between slots, or Shift-click to quick move. Touch users can choose the action from the menu. Use the arrow keys to move focus inside a slot group, keys **1–9** to select the active hotbar slot, and **Esc** to close. Put down the cursor stack before closing. Minecraft applies its normal equip and crafting rules.

Player alerts show the Minecraft username and the span from first to last radar observation. An active span ends in **now**. Observations come from the selected client’s 32-block radar every two seconds, so arrival and departure times are approximate. **Players → Client logs** includes active and recent completed ranges. Completed encounters and active visit snapshots are saved to `headless-client/player-detections.jsonl` under the dashboard data directory. The dashboard reads entries from the last seven days at startup. An abrupt process exit can leave an active visit at its last saved observation, which is refreshed at least every 15 seconds while the client runs.

### Visitor console

Open **Visitors** in the workspace rail for a dedicated week-long console of players observed around the bot. **Visitors** groups each username seen in the last seven days with first and last observation times, visit count and whether it is nearby now. **Visit console** lists each visit with its client and time range; a visit still in progress ends in **now**. The log stores usernames, client identifiers, and observation timestamps. It omits positions, chat, and command arguments.

The dashboard saves visits to the private `headless-client/player-detections.jsonl` file and reloads completed visits within the retention window after a restart. Visits whose last observation is older than seven days are removed when the dashboard loads, observes players, serves the log, runs its one-minute cleanup and shuts down. Up to 20,000 visit rows are kept in memory.

## Legacy server console radar

Open **Servers → Inspector → Entity radar** for a dashboard-managed server. Enter the exact username of a connected player, or keep the signed-in HeadlessMC name, then select **Scan**. The north-up map shows loaded entities within 32 blocks in the player’s current dimension. Each scan returns up to 32 players and 32 other entities, nearest first in each group. The list includes altitude relative to the center. Scans are manual and use read-only commands on the managed server console.
