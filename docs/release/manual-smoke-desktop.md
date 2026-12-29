# Manual Smoke Checklist — Tauri Desktop UI

Run this end-to-end on **every supported platform** against the desktop files a stable `vX.Y.Z` release published. v12.5.0 was the first to publish them, but slice 5 (§3.1's profile switch, §3.8's import, §4, and the window fix §1.4 and §2.3 check) shipped after it: the full pass needs the release after v12.5.0, with v12.5.0 or later as N for the update rows. The pass is Phase 9's acceptance for the desktop app; it never gates the headless binaries of the same release (owner ruling 2026-12-06: the desktop publishes separately).

This consolidates the three Tauri-only per-workstream checklists (WS5-A app shell + onboarding, WS5-B dashboard + tray + HITL, WS5-C / WS5-D settings panels). It was extracted from [`docs/release/manual-smoke-headless.md`](./manual-smoke-headless.md) when the desktop release vehicle was moved out of `v0.1.0` and into Phase 9 (Desktop Distribution) — see [`docs/roadmap.md` § Phase 9](../roadmap/phase-09-desktop-distribution.md#phase-9--desktop-distribution).

## Release vehicle

There is no separate desktop tag (the `desktop-v*` tag was retired 2026-12-06). The desktop app carries the same version as the gateway and CLI and ships with each `vX.Y.Z` release: `.github/workflows/release-desktop.yml` builds it on the four release targets after the Release workflow, separately, so a failing desktop leg never blocks the headless release. When every leg passes, its `publish-desktop` job attaches the `nimbus-desktop-*` files, `SHA256SUMS-desktop` (and `.asc`) and `desktop-latest.json` to the release (Phase 9 slice 4b-1); a prerelease tag (one with a `-`) publishes nothing. Publishing does not wait for this checklist: it runs against the published files, and what it finds is fixed on `main` and checked again on the next release. Until the app is signed, the release notes label it experimental.

CI already runs parts of this on disposable runners for every release (and on PRs that touch them): the install-over-headless flows (`scripts/desktop/windows-upgrade-smoke.ps1`, `linux-upgrade-smoke.sh`, `macos-upgrade-smoke.sh`) and, on macOS, a gateway killed with SIGKILL being restarted by the app (Phase 9 slice 6). The rows below check what CI cannot: dialogs, Gatekeeper and SmartScreen, the tray, real logins and real data.

## Test environment

| Platform | Terminal / Shell | Release files |
|---|---|---|
| Windows 11 | Windows Terminal (PowerShell 7) | `nimbus-desktop-windows-x64-setup.exe` |
| macOS 13+ Apple Silicon | Terminal.app, iTerm2 | `nimbus-desktop-macos-arm64.dmg` |
| macOS 13+ Intel | Terminal.app, iTerm2 | `nimbus-desktop-macos-x64.dmg` |
| Ubuntu 24.04+ | gnome-terminal | `nimbus-desktop_<v>_amd64.deb`, `nimbus-desktop-linux-x86_64.AppImage` |
| Fedora (current release) | gnome-terminal | `nimbus-desktop-<v>-x86_64.rpm` (the rpm rows of §1.5d, §3.5b and §3.5c only) |

Each platform runs every section that applies to it; a section for another OS (§1.5c–§1.5f, §1.7) is N/A. Record observations inline. Mark blocked items 🚧 with a tracking-issue link; mark passed-with-caveat items ⚠ and describe inline.

## Preconditions

- The release's desktop files, downloaded from the release page, each checked against its line in `SHA256SUMS-desktop` (§3.5b checks the signature).
- A clean OS user account (no prior `nimbus.toml`, no prior data dir) — at least one platform should run the **fresh install** path.
- For the install-over-headless sections, each headless channel installed with data in turn: Windows MSI and `install.ps1`, macOS `.pkg` and `install.sh`, Linux `nimbus-headless` deb and rpm and `install.sh`.
- At least two connectors authenticated (e.g. filesystem + GitHub). One should be in a deliberately broken state to exercise degraded-health UI.
- A valid Nimbus backup `.tar.gz` from a previous export available for the import test.
- For the update and rollback sections (§3.6–§3.6b): releases N and N+1, the app installed at N.

A development build (`cd packages/ui && bunx tauri build`, or `bunx tauri dev`) is useful to try a row early, but it is not the pass.

---

## 1. App shell + onboarding (WS5-A)

### 1.1 First-run onboarding (fresh install)

- [ ] App opens to `/onboarding/welcome` when no `onboarding_completed` meta exists.
- [ ] It still does after the gateway has run for some minutes with no connector set up (its connector rows then all read `not_configured`).
- [ ] Welcome page renders heading + Continue / Skip.
- [ ] **Skip** → navigates to `/`; relaunch does **not** show onboarding again.
- [ ] **Continue** → navigates to `/onboarding/connect` showing 6 connector cards (Google Drive, GitHub, Slack, Linear, Notion, Gmail).
- [ ] Clicking a card toggles selection highlight + checkmark.
- [ ] **Authenticate** is disabled with no selection; with ≥ 1 selected it shows "Authenticating…" per card.
- [ ] A connector that completes OAuth flips to "Connected"; once any connector connects, app navigates to `/onboarding/syncing`.
- [ ] Syncing page shows live item-count incrementing every ~5 s.
- [ ] Syncing page counts only the connectors that are set up as syncing (one after the first connector, not about 100).
- [ ] **Open Dashboard** navigates to `/`.

### 1.2 Returning-user routing

- [ ] Relaunch with existing data → routes directly to `/`.
- [ ] Relaunch after Skip (meta set, zero items) → routes to `/`.

### 1.3 System tray

- [ ] Tray icon appears on launch.
- [ ] The tray menu reads, top to bottom: the status line (greyed, e.g. "Gateway running (v…)"); **Update to Nimbus N…** only when an update is known (§3.6); **Open Dashboard**, **Approvals** (with a count when proposals wait) and **Quick Query**; the **Connectors** submenu; **Settings**; **Quit Nimbus**, with separators between the groups.
- [ ] **Open Dashboard** focuses the main window; **Approvals** opens it on Approvals; **Settings** opens it on Settings; **Quick Query** opens the popup (§1.4).
- [ ] **Quit Nimbus** exits the app and the tray icon disappears (the rest of the lifecycle is §1.5b).
- [ ] Icon style matches OS conventions (monochrome template on macOS).

### 1.4 Quick Query (global hotkey)

- [ ] `Ctrl+Shift+N` (Windows/Linux) or `Cmd+Shift+N` (macOS) opens the popup.
- [ ] Popup is frameless, ≈ 560×220, floats above other windows; its taskbar/Alt+Tab title is "Nimbus — Quick Query" (it was "Tauri App" until the 2026-12-12 fixes).
- [ ] Input auto-focused on open.
- [ ] Typing a prompt + Enter streams tokens into the response area.
- [ ] Model label appears bottom-right after stream completes.
- [ ] The answer stays on screen after it finished; one longer than the popup scrolls.
- [ ] `Esc` closes the popup immediately; clicking outside closes after 150 ms debounce. Up to 12.24.0 `Esc` did nothing: the page had no permission to close its window.
- [ ] `Esc` while the answer is still arriving closes the popup and stops the model (with Ollama, its processor use drops).
- [ ] With no model to reach, the popup says why, in the error colour, instead of staying empty.
- [ ] Stopping the gateway while an answer is arriving (`nimbus stop`) → the popup says that the connection was lost.
- [ ] A question whose answer needs an approval → the approval window opens over the popup and the popup stays open; after the decision the popup has the focus again and shows the rest of the answer. Up to 12.24.0 the popup closed as soon as the approval window opened.
- [ ] Pressing the hotkey while the popup is open **focuses** the existing popup (no second instance).
- [ ] The popup shows its page (the prompt box), never a blank window. Until Phase 9 slice 5c-2 the window, opened at `index.html#/quick`, matched no route; the fix is unit-tested only, so this row is its first check in a real app.

### 1.5 Gateway-offline + hotkey-conflict banners

- [ ] With the app running, `nimbus stop` in a terminal: the status banner shows the gateway restarting and clears once the app has started it again (the app owns the gateway; **Quit Nimbus** in the tray is the way to stop it).
- [ ] The app never starts anything from `PATH` (only the bundled CLI, by absolute path). Crashes and the failed state after three failures are §1.5g.
- [ ] Start an older gateway by hand, then launch the app: the app stops it and starts the bundled one (once per owner cycle). Start a newer one: it is left running and the banner says so; stop that newer gateway and the banner shows the failed state with **Start Gateway** (the app does not start its older gateway on its own); **Quit Nimbus** while the newer one runs leaves it running.
- [ ] When the global hotkey can't be registered (manual: bind `Ctrl+Shift+N` in another app first), the main window shows the conflict banner with the hotkey as this system writes it; **Dismiss** hides it for the session. Up to 12.24.0 it never appeared: the shell announced the failure before the page was there to hear it.

### 1.5b Tray, window lifecycle and start-at-login (Phase 9 slice 2)

- [ ] The tray status line is the first menu item; **Open Dashboard** opens the window; on Windows a left click opens it too (on Linux GNOME/AppIndicator a left click opens the menu).
- [ ] Closing the window hides it; the app and the gateway keep running.
- [ ] Launching a second instance focuses the first (macOS: relaunching the app shows the window).
- [ ] **Quit Nimbus** stops the gateway, then exits.
- [ ] **Quit Nimbus** while an approved Terraform apply runs (one that takes minutes, for example with a `time_sleep` resource): the app closes, `nimbus status` still answers and the apply finishes; the app, opened again, uses that gateway.
- [ ] macOS: Cmd+Q, and a logout, stop the gateway (a bounded 5 s `nimbus stop`) before the app exits. Windows: a sign-out or shutdown runs the same stop within the time Windows allows; otherwise the gateway ends with the session. Linux: a logout may leave the gateway running if logind keeps user processes (`KillUserProcesses=no`), a stated bound.
- [ ] A release build's first run turns start-at-login on and the Welcome page says so; **Settings → Startup** turns it off and on (the toggle is locked while saving). After a login the app starts hidden in the tray (`--hidden`) with the gateway running. Windows: turn it off, then uninstall and reinstall (or run a newer installer by hand, which uninstalls first): start-at-login is on again (a stated bound; only the self-updater's `/UPDATE` run keeps "off").
- [ ] Newer index (Phase 9 slice 3a): **Quit Nimbus** first (with the app running, a stopped gateway is restarted on the default data dir, so a copy elsewhere is never read). Back up the default data dir (Windows `%LOCALAPPDATA%\Nimbus\data`, macOS `~/Library/Application Support/Nimbus`, Linux `~/.local/share/nimbus` or `$XDG_DATA_HOME/nimbus`), then put a `nimbus.db` (and its `nimbus.db-wal`, if present) whose `PRAGMA user_version` is above this build's schema there. Before relaunching, record `PRAGMA user_version` and `PRAGMA journal_mode` over a **read-only** connection only (`sqlite3 "file:nimbus.db?mode=ro" "PRAGMA user_version; PRAGMA journal_mode;"`): a writable connection can checkpoint and delete an orphan `-wal` when it closes. Then, immediately before launch, record the data fingerprint: whether `nimbus.db-wal` exists, and the hash of `nimbus.db` (and `nimbus.db-wal`, if present) via `Get-FileHash -Algorithm SHA256` on Windows or `shasum -a 256` on macOS/Linux. The fingerprint comes after the query because even a read-only query can leave an empty `-wal` behind. After the refused launch, take the fingerprint first (WAL presence and hashes) and compare it before running any query; only then read the PRAGMAs, read-only again. Relaunch: the banner shows `ERR_INDEX_SCHEMA_NEWER: the Nimbus index uses schema V…, but this Nimbus supports up to V…` and the index gets no schema, data or journal-mode change: after the refused launch (Nimbus quit), `user_version`, `journal_mode` and the file hashes all equal what you recorded. Then **Quit Nimbus**, restore the backup and relaunch.

### 1.5c Windows: installing over a headless install (Phase 9 slice 3b)

CI runs the same flow on a disposable runner (`scripts/desktop/windows-upgrade-smoke.ps1`); these rows check it on a real machine, through the interactive installer as well as `/S`. Note your data before each row (for example `nimbus status` and a search you know the answer to).

- [ ] **MSI to desktop.** With the headless `nimbus-headless-windows-x64.msi` installed and its gateway running, run the desktop installer: the gateway is stopped, the MSI is gone from Add/Remove Programs, `%LOCALAPPDATA%\Programs\Nimbus\bin` holds no Nimbus files, the user PATH holds `%LOCALAPPDATA%\Programs\Nimbus` and not `...\bin`, `NIMBUS_DISTRIBUTION_CHANNEL` is no longer set for the user, and in a new terminal `nimbus --version` is the desktop's version and your data is all there.
- [ ] **`install.ps1` to desktop.** The same with an `install.ps1` install (no MSI): its four files are deleted from `bin\` (and `bin\` too if that left it empty), and the rest as above.
- [ ] **A newer headless install is refused.** With a headless install newer than the desktop installer, run the installer interactively: it shows "A newer Nimbus (x) is installed. This installer is y; install Nimbus x or newer instead." and stops. Run it with `/S`: it exits non-zero (3) with no window. Either way nothing is removed (Tauri's WebView2 check has already run and `%LOCALAPPDATA%\Programs\Nimbus` may have been created; `%TEMP%\nimbus-desktop-install.log` records the refusal as `plan: Refuse:<x>`).
- [ ] **The headless installers refuse to go over the desktop app.** With the desktop app installed, the MSI and `install.ps1` both refuse with "The Nimbus desktop app is installed and already includes the nimbus CLI. ..." and change nothing.
- [ ] **The installer stops the gateway cleanly.** With the gateway running, run the desktop installer (with `/S` too): `%TEMP%\nimbus-desktop-install.log` shows `nimbus.exe stop (pid N) exited 0` and no `force-stopping nimbus-gateway`. (Until the 2026-12-12 fixes `nimbus stop` failed there with `ENOTCONN: socket is not connected, open` and the gateway was force-killed after 20 s.)
- [ ] **A running infrastructure change is not cut off.** While an approved Terraform apply runs, run the desktop installer: it stops with "An approved change is running: Terraform apply, started …", the gateway's pid is the same and no file was replaced (the app itself was closed). The uninstaller shows the same reason and asks "Continue uninstalling anyway?". Once the apply is done, both work.
- [ ] **Reinstall and uninstall.** Run the same desktop installer again: the user PATH still holds exactly one `%LOCALAPPDATA%\Programs\Nimbus` entry. Uninstall from Add/Remove Programs: the app and the gateway are stopped, that PATH entry is gone, and `%LOCALAPPDATA%\Nimbus` and `%APPDATA%\Nimbus` are untouched.

### 1.5d Linux: installing over a headless package (Phase 9 slice 3c)

CI runs the same flow on a disposable runner (`scripts/desktop/linux-upgrade-smoke.sh`: the deb on ubuntu-24.04, the rpm in a `fedora:42` container with no gateway or sandbox steps); these rows check it on real machines. Note your data before each row (for example `nimbus status` and a search you know the answer to). The desktop package is named `nimbus`; the headless one is `nimbus-headless`.

- [ ] **deb over headless (Ubuntu 24.04).** With `nimbus-headless` installed from the `.deb` and its gateway running (`nimbus start`), run `sudo apt install ./nimbus-desktop_<v>_amd64.deb`: apt asks to remove `nimbus-headless`, then prints `Stopped <n> running Nimbus process(es) from /usr/lib/nimbus/bin/nimbus-gateway.` Afterwards `dpkg -S /usr/local/bin/nimbus` names `nimbus`, `/etc/apparmor.d/nimbus-bwrap` exists, `nimbus doctor` prints `[ok] Sandbox: the network forwarder can start here.`, `nimbus --version` is the desktop's version, `nimbus update` says `Installed via apt`, `nimbus start` runs `/usr/bin/nimbus-gateway`, and your data is all there.
- [ ] **rpm over headless (Fedora).** With `nimbus-headless` installed from the `.rpm`, a plain `sudo dnf install ./nimbus-desktop-<v>-x86_64.rpm` is refused (`file /usr/local/bin/nimbus from install of nimbus-… conflicts with file from package nimbus-headless-…`) and nothing changes. `sudo dnf swap nimbus-headless ./nimbus-desktop-<v>-x86_64.rpm` then replaces it in one transaction: `rpm -qf /usr/local/bin/nimbus` names `nimbus`, `nimbus update` says `Installed via dnf/yum`, and your data is all there.
- [ ] **A newer headless is refused (deb).** With a `nimbus-headless` newer than the desktop package installed, `sudo apt install ./nimbus-desktop_<v>_amd64.deb` fails with "A newer Nimbus (x) is installed. This package is y; install Nimbus x or newer instead.": `nimbus-headless` is still installed at its version, still owns `/usr/local/bin/nimbus`, and `nimbus` is not installed.
- [ ] **A newer headless is refused (rpm).** With a newer `nimbus-headless` installed, a plain `sudo dnf install ./nimbus-desktop-<v>-x86_64.rpm` is refused by the same file conflict and nothing changes. An explicit `sudo dnf swap nimbus-headless ./nimbus-desktop-<v>-x86_64.rpm` prints the same refusal from the package's `%pre` and fails, but dnf5 still removes `nimbus-headless` (a stated bound): the data stays, and reinstalling the headless package puts the CLI back: `sudo dnf install ./nimbus-headless-<v>-x86_64.rpm` from the local file (or `sudo dnf install nimbus-headless` with the repository set up as in `docs/install.md`).
- [ ] **Reinstall and uninstall.** `sudo apt install --reinstall ./nimbus-desktop_<v>_amd64.deb` (or `sudo dnf reinstall ./nimbus-desktop-<v>-x86_64.rpm`) stops nothing: a running desktop gateway keeps running, and on Ubuntu `/etc/apparmor.d/nimbus-bwrap` is still there. `sudo apt remove nimbus` (or `sudo dnf remove nimbus`) stops the app and the gateway, removes both `/usr/local/bin` wrappers and (on Ubuntu) the AppArmor profile, and leaves `~/.local/share/nimbus`, `~/.config/nimbus` and the login entry `~/.config/autostart/Nimbus.desktop`; `rm ~/.config/autostart/Nimbus.desktop` removes that.

### 1.5e macOS: first launch over a headless install (Phase 9 slice 3d)

CI runs the same flow on disposable runners (`scripts/desktop/macos-upgrade-smoke.sh` on `macos-15-intel` and `macos-15`), launching the app from a shell and asserting `~/Library/Logs/dev.nimbus.desktop/cli-link.log` and the files, never a dialog; these rows check the dialogs and Gatekeeper on real Macs. Run every row on Apple silicon and on Intel. Note your data before each row (for example `nimbus status` and a search you know the answer to).

- [ ] **From the disk image.** Open the `.dmg` and run Nimbus from it: the **Move Nimbus to Applications** dialog says Nimbus is running from the disk image, with **Quit Nimbus** (the default) and **Keep Running**. Quit Nimbus quits; Keep Running starts the gateway, and `~/.local/bin` gains no link and Login Items no Nimbus.
- [ ] **A downloaded (quarantined) disk image.** Download the `.dmg` with a browser, drag the app to Applications with Finder, open it, approve it in System Settings → Privacy & Security → Open Anyway. The links are made; in a NEW Terminal `nimbus --version` prints the app's version. Record whether Gatekeeper blocks `nimbus` or `nimbus doctor`'s `Vector search` line (if so, `xattr -dr com.apple.quarantine /Applications/Nimbus.app` and check that the install page names this step).
- [ ] **Over the `.pkg`, gateway running.** With the headless `.pkg` installed and `nimbus start` run, open the app from Applications: no dialog; `ls -l ~/.local/bin/nimbus ~/.local/bin/nimbus-gateway` shows links into `/Applications/Nimbus.app/Contents/MacOS`, `~/.local/nimbus` and `uninstall-nimbus` are gone, `pkgutil --pkgs | grep dev.nimbus.headless` prints nothing, the log says `Stopped 1 running Nimbus process(es) from …`, `nimbus update` reads the desktop channel, and your data is all there. Connectors ask you to sign in again (`nimbus doctor` lists them).
- [ ] **Over `install.sh`.** The same, from an `install.sh` install: the links replace its binaries and `~/.local/bin/vec0.dylib` and `libsqlite3.dylib` are gone.
- [ ] **A fresh user with no `.zshrc`.** On a user with zsh and no rc file, the takeover creates `~/.zshrc` with the `# >>> nimbus PATH >>>` block, and `nimbus` works in a new Terminal.
- [ ] **A newer headless is refused.** With a headless install newer than the app, opening the app shows "A newer Nimbus (x) is installed. This app is y; install Nimbus x or newer instead.", then quits; the headless files, its receipt and its running gateway are untouched.
- [ ] **The headless installers refuse.** With the app installed, `install.sh` exits 1 with "The Nimbus desktop app is installed and already includes the nimbus CLI. …", and the `.pkg` fails in Installer (the message is in `/var/log/install.log`); the links are unchanged.
- [ ] **Two copies.** With the installed app linked, open an older copy left in Downloads: it asks to be moved and the links stay on the installed app. Open an older copy from `~/Applications`: the log says `left the links to the newer …`.
- [ ] **Removal.** Turn Start Nimbus at login off (Settings → Startup), choose **Quit Nimbus** in the menu bar and check that no `nimbus-gateway` runs (`pgrep -fl nimbus-gateway`), drag the app to the Trash, run `docs/install.md`'s link-removal loop (with a foreign `~/.local/bin/nimbus` present, it stays), delete the PATH block: `nimbus` is gone in a new Terminal, and `~/Library/Application Support/Nimbus` is still there.

### 1.5f Linux: the AppImage's CLI and `~/.local/bin` (Phase 9 slice 3e)

- [ ] **`--cli` without a display.** Over SSH (no `DISPLAY`), `./nimbus-desktop-linux-x86_64.AppImage --cli --version` prints the version and no app starts. `ls ~/.cache/nimbus/desktop-appimage/*/` lists `nimbus`, `nimbus-gateway`, `nimbus-sandbox-helper`, `vec0.so` and `nimbus-channel`.
- [ ] **A gateway outlives the command.** `./nimbus-desktop-linux-x86_64.AppImage --cli start`, then `nimbus-gateway`'s `/proc/<pid>/exe` is under `~/.cache/nimbus/desktop-appimage/`, and `--cli status` still reaches it a minute later. `--cli stop` stops it.
- [ ] **Over `install.sh`, gateway running.** With an older `install.sh` install and `nimbus start` run, open the AppImage: no dialog; the headless gateway has stopped; `~/.local/bin/nimbus` is the wrapper (`sed -n 2p ~/.local/bin/nimbus` prints `# nimbus-desktop-appimage-cli 1`); `nimbus-gateway`, `nimbus-sandbox-helper` and `vec0.so` are gone from `~/.local/bin`; `linux-postinstall.sh` stays; `nimbus status` in a new terminal reaches the app's gateway; `~/.local/share/dev.nimbus.desktop/logs/cli-link.log` records each step.
- [ ] **Sandboxing still works** after the takeover on Ubuntu 24.04 with the AppArmor profile from `linux-postinstall.sh`: a sandboxed connector syncs.
- [ ] **A newer `install.sh` CLI is refused.** Opening the AppImage shows "A newer Nimbus (x) is installed. This app is y; install Nimbus x or newer instead.", then quits; `~/.local/bin` is unchanged.
- [ ] **The AppImage moves.** Move the AppImage: `nimbus status` exits 127 and says where the app was. Open the app from its new place: `nimbus` works again, and an update in place (a newer AppImage at the same path) rewrites the wrapper's version.
- [ ] **`install.sh` refuses.** With the wrapper in place, `install.sh` exits 1 with "The Nimbus desktop app is installed and already includes the nimbus CLI. …" and the wrapper is unchanged.
- [ ] **The packages do nothing here.** From the `.deb` or `.rpm`, the app's launch writes nothing to `~/.local/bin` (and `cli-link.log` gets no line).
- [ ] **Removal.** Turn Start Nimbus at login off, **Quit Nimbus** from the tray, delete the AppImage, run the two commands from `docs/install.md` (Linux: moving to the desktop AppImage): the wrapper and the cache are gone and the data in `~/.local/share/nimbus` stays.

### 1.5g Crash restart (Phase 9 slice 6)

The app restarts a gateway that stops on its own after 1 s, then 5 s; the third stop without 60 s of running in between leaves it stopped (`supervisor.rs`). CI kills the gateway once on macOS (`macos-upgrade-smoke.sh` step 3); these rows check the rest. Kill the gateway hard with Windows `taskkill /F /IM nimbus-gateway.exe`, or macOS/Linux `pkill -KILL -x nimbus-gateway`.

- [ ] **One crash.** With the app running its gateway, kill the gateway: the banner shows "Starting Nimbus…" and the tray status line "Gateway starting…"; within about 10 s a new `nimbus-gateway` runs, the banner clears and the status line is "Gateway running (v…)" again. `nimbus status` in a terminal reaches it and your data is all there.
- [ ] **Three crashes.** Let the gateway run for more than 60 s first (or click **Start Gateway**), so a kill from the row above no longer counts. Then kill it three times, each within 60 s of the restart before it: the banner shows "Nimbus could not start its gateway.", the log path and "The gateway stopped repeatedly.", with **Start Gateway**; the tray status line reads "Gateway stopped — open Nimbus for details" and the icon is red; nothing starts on its own. While it is stopped the Dashboard keeps its last values with the stale chip, and the Data panel's buttons are disabled (§3.7). **Start Gateway** starts it again. The app's own log (`Nimbus.log` in the app's log folder; on Windows `%LOCALAPPDATA%\dev.nimbus.desktop\logs`) has a warning for each crash (`gateway failure N of 3 (it exited unexpectedly); restarting`) and an error for the third (`giving up until Start Gateway`).
- [ ] **The count resets after 60 s.** **Start Gateway** resets the count by itself, so check this without it: kill the gateway twice within 60 s, let it run for more than 60 s, then kill it a third time: it restarts instead of stopping.
- [ ] **The app crashes, not the gateway.** Kill the app hard (Windows `taskkill /F /IM nimbus-desktop.exe`; macOS/Linux `pkill -KILL -x nimbus-desktop`): the gateway keeps running (only a normal exit runs the bounded `nimbus stop`). Open the app again: it uses that gateway, and no second `nimbus-gateway` starts.

### 1.6 IPC method allowlist

- [ ] DevTools console: `window.__TAURI_INTERNALS__.invoke("rpc_call", { method: "admin.reset", params: {} })` (or any unlisted method) → rejected with `ERR_METHOD_NOT_ALLOWED`; no Rust panic. (The renderer has no `window.__nimbus`; the 2026-12-12 Windows pass found the old line unrunnable.)

### 1.7 macOS window chrome

- [ ] Main window uses transparent title bar with hidden title text.
- [ ] App does **not** appear in the Dock (accessory mode active).
- [ ] App appears in Cmd+Tab only when a window is visible.

---

## 2. Dashboard, tray health, HITL popup (WS5-B)

### 2.1 Dashboard

- [ ] Main window opens to Dashboard within 2 s.
- [ ] Metric strip shows non-zero values (items, embeddings, p95, size).
- [ ] Connector tiles show the connector's name ("Google Drive", not `google_drive`), a health dot and the last-sync time, in the order of the names. An installed extension also shows its id (`ext_…`), and a connector you added yourself shows its id.
- [ ] With no connector set up, "No connectors configured. Open onboarding." shows above the tiles; it goes away once one is set up.
- [ ] Hovering a degraded tile shows `degradationReason` in a tooltip.
- [ ] Audit feed lists recent entries newest-first.
- [ ] Switching away for 1 minute → no network activity (verify in DevTools Network tab); return → immediate refetch.
- [ ] While the gateway is down (during a restart, or stopped after three crashes, §1.5g), the Dashboard keeps its last-known values with a "stale" chip; it refetches once the gateway is back. (`nimbus stop` alone is followed by a restart within seconds, §1.5.)

### 2.2 Aggregate-health tray

- [ ] Force a connector to `degraded` (revoke a credential) → tray icon turns amber within 30 s.
- [ ] Force a connector to `unauthenticated` → tray icon turns red.
- [ ] The page header's pill names the same reason: `N connectors need attention` (red) or `N connectors degraded` (amber), never "unavailable".
- [ ] Hover the tray icon: the tooltip names the reason (`Nimbus — N connectors need attention`, `… degraded`, `… approvals pending`, or plain `Nimbus`). With connectors already red, stop the gateway (§1.5g three crashes): the tooltip reads `Nimbus — gateway stopped`.
- [ ] Tray menu shows a "Connectors ▸" submenu populated from `set_connectors_menu`, each line like "● Google Drive — healthy": only the connectors you set up (no `not_configured` ones, and a disabled one only while it needs attention, so the menu's red entries match the tooltip's count), those needing attention first, at most 15, then **All connectors…**, which opens Settings → Connectors. (The 2026-12-12 Windows pass found all ~120 known connectors listed.)
- [ ] Clicking a connector in the submenu opens Dashboard and flashes the matching tile for 1.5 s.

### 2.3 HITL popup

- [ ] A consent-gated action whose approval reaches the app → popup opens within 1 s. Record the trigger used. `nimbus ask "create a file called test.md"` raises none (`ask` has no file tool: the 2026-12-12 Windows pass), and a CLI command that is gated answers its own prompt in the terminal. To check the popup's page alone, quit the app and start it with `NIMBUS_BENCH=1` and `--bench-hitl-popup`: the shell opens the popup over one synthetic request that never reaches the gateway.
- [ ] Popup window is frameless, 480×360, always-on-top, **not** in the taskbar.
- [ ] Popup shows prompt + structured preview + Approve / Reject — its page alone, never a blank window and never the whole app. Until Phase 9 slice 5c-2 the window, opened at `index.html#/hitl-popup`, matched no route; until the 2026-12-12 fixes the first connect routed it (and Quick Query) to the dashboard, sidebar and all.
- [ ] Approve → Gateway proceeds; audit row appears in Dashboard feed within 10 s; popup closes.
- [ ] Trigger two consent requests rapidly → popup shows "+1 more pending"; after the first approve, the second becomes head.
- [ ] Reject → action aborts; audit row shows `rejected`.
- [ ] Close popup (X) without responding → the tray tooltip reads "Nimbus (1 pending)" and the sidebar's **HITL** entry shows the badge; its page says "1 pending action." with **Open popup**, which reopens the popup on the same request.
- [ ] Trigger a `file.delete` consent request → Approve does **not** receive initial focus (deny-list).

### 2.4 Workflows page

- [ ] **New workflow** with one prompt step saves; `nimbus workflow list --json` shows `[{"run": "..."}]`, and **Run** runs it.
- [ ] Save a workflow with the CLI that has a label, `continueOnError` and a query step. Open it in the app and save without a change: `nimbus workflow list --json` shows the same steps.
- [ ] A step that cannot be saved (an empty prompt, broken JSON) shows which step and why; the stored workflow is unchanged.
- [ ] **New workflow** with the name of an existing one is refused, and the existing one is unchanged.
- [ ] Edit a scheduled workflow: the dialog names the schedule, and after Save `nimbus schedule list` still shows it.
- [ ] A run that fails shows the workflow's name and the reason on the page.

---

## 3. Settings panels (WS5-C / WS5-D)

### 3.1 Profiles panel

- [ ] Lists all profiles, the **default** (`nimbus.toml`) first; active profile is highlighted. From a named profile, **Switch** on the default row goes back to it (no Delete there).
- [ ] Create a new profile → appears in list immediately.
- [ ] Switch to new profile → UI reflects the switch; the page header's profile pill names the new active profile.
- [ ] **The switch is applied by the app (Phase 9 slice 5b).** With the app running its own gateway and no approval pending, switching shows "Restarting the gateway with profile …", the gateway stops and starts again (tray and Settings → Gateway show it), and the notice changes to say the profile is in use. Every open window (main, Quick Query) gets the notice once; none reloads.
- [ ] **Never over a pending approval.** Leave an approval open (for example `nimbus extension install <dir>` without answering), then switch: the notice says the gateway restarts once the pending approvals are answered, and nothing restarts. Answer the approval: the restart follows.
- [ ] **Not a gateway the app does not run.** With a gateway started by the CLI (`nimbus start`), switching from the app restarts nothing and the notice gives the manual restart (`nimbus stop && nimbus start`). A switch made from the CLI (`nimbus profile switch <name>`) tells the running gateway, so the app shows the same notices and restarts its own gateway; the CLI says it told the gateway.
- [ ] Typed-name confirmation required before deleting.
- [ ] Delete profile → removed from list; active profile unchanged if different.

### 3.2 Telemetry panel

- [ ] Shows current status (enabled / disabled).
- [ ] Toggle off → status reflects change; no further data is sent.
- [ ] Toggle back on → counter cards and payload sample appear; the cards show whole milliseconds (one decimal under 10 ms), the payload sample the exact values.
- [ ] Expanding the payload sample shows redacted-safe keys only.

### 3.3 Connectors panel

- [ ] Loads and lists the connectors by name; hovering a name shows the id that `nimbus connector` commands take.
- [ ] Edit sync interval → values below 60 s rejected inline; valid values save.
- [ ] Toggle depth selector → change saves; reflected after re-open.
- [ ] Toggle enable/disable → connector pauses or resumes syncing.
- [ ] `connector.configChanged` notification updates the row without page reload.
- [ ] Dashboard "Go to Connectors" deep-link highlights the matching tile.

### 3.4 Model panel

- [ ] Shows router decisions for each task type. With Ollama stopped, a task whose route is Ollama shows it struck through with "Not reachable; using <the route that answers>" (the 2026-12-12 Windows pass read `ollama/… prefer-local` for every task while Gemini answered).
- [ ] Per-task default picker updates the router decision.
- [ ] Installed models list renders with correct provider badges, each model once.
- [ ] "Load" puts an Ollama model into memory and "Unload" takes it out (compare with `ollama ps`). A model a question just loaded shows "Unload" when the page opens. A llama.cpp model shows "Loading and unloading is not possible from here".
- [ ] Pull dialog opens; provider radio is filtered by `llm.getStatus`.
- [ ] Cancel pull aborts cleanly; no stale progress bar remains.
- [ ] Re-opening Model panel during an in-flight pull re-attaches to the progress bar.

### 3.5 Audit panel

- [ ] Loads summary (counts by outcome and by service).
- [ ] **Verify chain** runs and reports success on an unmodified audit log.
- [ ] **Export CSV** opens a save dialog; resulting file has the 7-column header `id,timestamp,service,actor,action,outcome,rowHash`.
- [ ] **Export JSON** produces valid JSON: each row has `id`, `tsIso`, `service`, `actor`, `action`, `outcome` and `rowHash` (no `prevHash`; **Verify** checks the chain).

### 3.5b Installing from the release (Phase 9 slice 4b-1)

- [ ] The latest stable release lists every `nimbus-desktop-*` file, `SHA256SUMS-desktop`(`.asc`) and `desktop-latest.json`; `gpg --verify SHA256SUMS-desktop.asc SHA256SUMS-desktop` passes and each downloaded file's hash matches its line.
- [ ] The release notes end with the "Desktop app (experimental)" section, once.
- [ ] Windows: `nimbus-desktop-windows-x64-setup.exe` shows SmartScreen's "Windows protected your PC"; **More info → Run anyway** installs it.
- [ ] macOS (both arches): from the downloaded `.dmg`, drag to Applications and open: note which dialog appears ("cannot verify" with **Open Anyway** in Privacy & Security, or "damaged"), and that the install page's step for it works.
- [ ] Linux: the AppImage runs after `chmod +x`; `sudo apt install ./nimbus-desktop_<v>_amd64.deb` and `sudo dnf install ./nimbus-desktop-<v>-x86_64.rpm` install the package named `nimbus`.
- [ ] `curl -fsSL https://github.com/nimbus-agent/Nimbus/releases/latest/download/desktop-latest.json` names the latest version and four platforms whose URLs download.

### 3.5c The apt and dnf repositories (Phase 9 slice 4b-2)

Once the release's `publish-linux-repo.yml` run dispatched by `publish-desktop` is green, with the repository set up as in `docs/install.md` § Linux repositories:

- [ ] Ubuntu 24.04, `nimbus-headless` installed from the repository: `apt-cache policy nimbus nimbus-headless` shows this release for both; `sudo apt upgrade` keeps `nimbus-headless` and does not install `nimbus`.
- [ ] `sudo apt install nimbus` removes `nimbus-headless` after asking and installs the desktop package; `nimbus --version` prints this release and sandboxing still works (`nimbus doctor`).
- [ ] Fedora: `sudo dnf upgrade` keeps `nimbus-headless`; `sudo dnf swap nimbus-headless nimbus` installs the desktop package; `dnf list --showduplicates nimbus` lists at most the retention count.
- [ ] A fresh machine: `sudo apt install nimbus` / `sudo dnf install nimbus` installs the desktop package with no headless one.

### 3.6 Updates panel (Phase 9 slice 4a)

Needs a release N with the app installed and a release N+1 whose `desktop-latest.json` is published (slice 4b).

- [ ] Opening the panel shows the current version and makes no network request (offline: the panel still opens).
- [ ] **Check for updates** shows "Nimbus N+1 is available" with its notes, and **Install N+1 and restart**.
- [ ] Within a minute of a login launch the tray shows **Update to Nimbus N+1…**; it opens Settings → Updates.
- [ ] **Install** shows the download progress, then "Installing the update; Nimbus will restart…"; the gateway stops (`nimbus status` in a terminal), the app restarts on N+1, and the gateway comes back at N+1 (`nimbus --version`, `diag.getVersion`). Data, connectors and Vault entries are unchanged.
- [ ] Windows: the passive NSIS installer shows progress and relaunches the app; start-at-login keeps the owner's setting; a launch from login stays hidden.
- [ ] macOS (installed in Applications): no Gatekeeper prompt after the update (`xattr -l /Applications/Nimbus.app` lists no `com.apple.quarantine`). From the disk image the panel says to move Nimbus to Applications and offers no check.
- [ ] Linux AppImage: the file is replaced in place, the app restarts, and `nimbus` (the `~/.local/bin` wrapper) runs N+1. From the `.deb`/`.rpm`: the panel names `sudo apt upgrade` / `sudo dnf upgrade` and offers no check.
- [ ] Only one app instance runs after the restart (single-instance), on every OS.
- [ ] A failed install (for instance, cut the network during the download) leaves N running, and the panel shows "The update to N+1 did not install: …".
- [ ] `<dataDir>/update-state.json` names `previousVersion` N and `targetVersion` N+1 after the update.

### 3.6a Rolling back (Phase 9 slice 4c-2b)

Needs releases N and N+1 (Windows: N at least 12.5.0) with the app updated from N to N+1 through §3.6, ideally across a schema migration.

- [ ] Settings → Updates shows **Roll back to N…** once the gateway is running; while it starts, or with a newer gateway, it says why not.
- [ ] **Roll back** downloads N ("Downloading Nimbus N…"); nothing changes on disk; the panel then names what happens to the index and offers **Roll back to N and restart** and **Cancel**.
- [ ] Confirm: the gateway stops, `<dataDir>/rollback-N+1-<ms>/` holds the N+1 `nimbus.db` (and its `-wal` if any), the app restarts on N, the gateway starts at N with the restored index (`nimbus status`), and the panel says "Rolled back from N+1 to N" with the folder name. No Roll back is offered any more.
- [ ] Without a migration in N+1: nothing is moved, the index is unchanged.
- [ ] Windows: the passive installer runs N's installer without a "newer Nimbus is installed" box; `%TEMP%\nimbus-desktop-install.log` shows `rollback=True refused=False`. Running N's installer by hand (double-click, or `/S`) over N+1 is still refused.
- [ ] A failed rollback (cut the network after the download, or delete the recorded backup before confirming) leaves N+1 running with its index, and the panel says "The rollback to N did not happen: …".
- [ ] macOS / AppImage: the app in place is N after the restart; `.deb`/`.rpm`: the panel names `sudo apt install nimbus=<version>` / `sudo dnf downgrade nimbus` and offers no rollback.

### 3.6b The rollback offered when the update fails (Phase 9 slice 4c-3)

Needs N and N+1 as in §3.6a, with the app updated to N+1 and its gateway made to fail (for example, rename the bundled `nimbus-gateway` sidecar, or make the data folder's `nimbus.db` unreadable to the user) before the app restarts.

- [ ] After the second failed start the main window opens on Settings → Updates (also when the app started hidden at login), saying Nimbus N+1's gateway failed to start twice since the update, with **Roll back to N…**. It opens once per run: Start Gateway and two more failures do not open it again.
- [ ] Confirming rolls back as in §3.6a, and N starts its gateway.
- [ ] Repair the gateway instead: once it has run 60 s, `update-state.json` holds `verified` for N+1; break it again and restart: the window does not open, and while it is failing the panel says rolling back is not possible because the gateway is not running.

### 3.7 Data panel — Export

- [ ] Renders three cards: Back up, Restore, Delete.
- [ ] While the gateway is down (stopped after three crashes, §1.5g, so it stays down), all three buttons are disabled with a stale chip.
- [ ] "Last export" shows "Never" on a fresh install, or a formatted timestamp after export.
- [ ] Index size and item count populate from preflight.
- [ ] **Export backup…** opens the ExportWizard.
- [ ] Passphrase gate: short / weak passwords keep **Next** disabled; "reasonably-strong-example-phrase!" enables it.
- [ ] Mismatched confirm keeps **Next** disabled.
- [ ] Save dialog defaults to `nimbus-backup-YYYY-MM-DD.tar.gz`.
- [ ] **Save** in that dialog starts the export ("Creating backup…"), and the file appears where you chose. (On 12.7.3 and earlier, Save did nothing: the capability lacked `fs:allow-exists`.)
- [ ] Choosing an existing file shows the overwrite sub-step; **Cancel** returns to destination; **Overwrite** proceeds; export progress bar animates.
- [ ] On first export: seed step shows mnemonic + warning; **Done** is gated on the checkbox.
- [ ] **Copy** copies the seed to clipboard; a 30 s countdown appears; seed is cleared from clipboard after 30 s.
- [ ] Closing the wizard mid-countdown clears the clipboard immediately.
- [ ] On re-export: seed step shows reminder card only, no mnemonic, **Done** enabled immediately.
- [ ] After export completes, "Last export" timestamp updates on the card.

### 3.8 Data panel — Import

- [ ] **Restore backup…** opens the ImportWizard.
- [ ] **Choose file…** opens the system's file dialog (from the app's Rust side, Phase 9 slice 5a) filtered to `.tar.gz` ("Nimbus backup"); cancelling it leaves the wizard on the file step; after a pick the next step shows only the file's name (`File: <name>`), never a path.
- [ ] Passphrase auth: valid passphrase enables **Next**.
- [ ] Recovery-seed auth: filling all 24 words enables **Next**.
- [ ] Typed confirmation "replace my data" gates the **Replace my data** button.
- [ ] Wrong confirmation text keeps the button disabled.
- [ ] Successful import shows "Restore complete" and a reload countdown; after 3 s the window reloads automatically.
- [ ] If `oauthEntriesFlagged > 0`, the count is shown with re-auth instructions.
- [ ] `-32002` (decryption failed) shows passphrase-specific error + **Retry**.
- [ ] `-32002` with recovery seed shows seed-specific error copy.
- [ ] `-32010` archive_newer shows "newer Nimbus" copy + **Go to Updates** deep link.
- [ ] `-32010` archive_older_unsupported shows "older, unsupported" copy; no **Go to Updates**.

### 3.9 Data panel — Delete service data

- [ ] **Delete service…** opens the DeleteServiceDialog.
- [ ] Service dropdown lists only the connectors set up (not the ~120 known ones; fixed 2026-12-12).
- [ ] Selecting a service fetches preflight counts (items, embeddings, vault keys).
- [ ] Typed service-name confirmation gates **Delete** (case-sensitive).
- [ ] Wrong name keeps **Delete** disabled.
- [ ] **Delete** sends `data.delete` with `dryRun: false`, which raises a `data.delete` approval popup.
- [ ] Take longer than 30 s to approve: the dialog keeps waiting, and after **Approve** shows the success step (until the 2026-12-12 fixes it said `ERR_TIMEOUT` at 30 s while the delete still ran).
- [ ] For `blame` or `filesystem` the preview also says "Deletes N blame lines (rebuilt on the next sync)", and the success step "Deleted 0 items and N blame lines from blame" (the count was missing until after 12.7.3).
- [ ] Success step shows the deleted item count and **Close**.
- [ ] For `blame` (or `filesystem`), `nimbus data delete --service blame --dry-run` prints `Blame lines to delete: N`, and after the delete `SELECT COUNT(*) FROM git_blame_line` is 0 until the next sync.
- [ ] After closing, the preflight data on the Export card refreshes.

### 3.10 Concurrency guard

- [ ] While Export is running, Import and Delete buttons are disabled.
- [ ] While Import is running, Export and Delete buttons are disabled.
- [ ] Dropping the Gateway connection while a flow is running triggers `markDisconnected`.

---

## 4. CLI and bench (Phase 9 slices 5c-1, 5c-2)

- [ ] `nimbus desktop` in a new terminal opens the installed app; run again while it is open, it brings the running one forward (no second instance). With no app installed (for example a headless-only machine), it exits 1 with `No Nimbus desktop app is installed. Download it from https://github.com/nimbus-agent/Nimbus/releases (the nimbus-desktop-* assets).` and installs nothing. Through the AppImage's `~/.local/bin/nimbus` wrapper (§1.5f) it opens that AppImage.
- [ ] On one machine per OS, with no Nimbus app running (**Quit Nimbus** first), set `NIMBUS_BENCH_DESKTOP_APP` to the installed app's executable (Windows `%LOCALAPPDATA%\Programs\Nimbus\nimbus-desktop.exe`, macOS `/Applications/Nimbus.app/Contents/MacOS/nimbus-desktop`, Linux `/usr/bin/nimbus-desktop`) and, from the root of a Nimbus source checkout (`bun install` done), run `bun packages/cli/src/index.ts bench --surface S3 --runs 1` and `bun packages/cli/src/index.ts bench --surface S5 --runs 1`: each reports five samples (no `skipped`; without `--runs 1` the default five runs give 25). Record the numbers inline; they gate nothing (both surfaces are `trend`). The released `nimbus bench` carries no bench runner and says so (exit 1). When no gateway ran before the bench, the bench stops the one the app started ("Stopping the gateway the desktop app started during the bench."); a gateway already running is left alone. Check with `nimbus status` (the 2026-12-12 Windows pass found one left running).

---

## Results matrix

Fill this in as each platform completes. Legend: ✅ passed · 🚧 blocked (link issue) · ⚠ passed with caveat (describe inline) · N/A not for this platform.

| Platform | 1. App shell (1.1–1.5b, 1.5g, 1.6, 1.7) | Over headless (1.5c–1.5f) | 2. Dashboard + HITL | 3. Settings (3.1–3.5, 3.7–3.10) | Release install + repos (3.5b, 3.5c) | Update + rollback (3.6–3.6b) | 4. CLI + bench |
|---|---|---|---|---|---|---|---|
| Windows 11 | | 1.5c: | | | | | |
| macOS Apple Silicon | | 1.5e: | | | | | |
| macOS Intel | | 1.5e: | | | | | |
| Ubuntu 24.04 | | 1.5d deb: · 1.5f: | | | | | |
| Fedora | N/A | 1.5d rpm: | N/A | N/A | rpm rows: | N/A | N/A |

*Phase 9 close (2026-12-13):* Windows 11 was run by hand on v12.6.0, v12.7.2 and v12.7.4 (results in [`docs/roadmap.md` § Phase 9](../roadmap/phase-09-desktop-distribution.md#phase-9--desktop-distribution), the smoke-pass row); not run there: §1.1 on a clean user, §3.8, the §1.5b sign-out, and §3.6b's confirm on the release carrying the 2026-12-13 rollback fix. macOS and Ubuntu count as covered by the CI smokes (owner ruling 2026-12-11). The matrix stays for the next pass.

§1.7 is macOS only. A platform is **done** when every cell in its row is ✅, ⚠ (with the caveat documented) or N/A. A 🚧 is a desktop defect: link the issue, do not flip it.

## Release gate

The matrix all ✅/⚠/N/A for one stable release's desktop files is Phase 9's acceptance for the smoke pass ([`docs/roadmap.md` § Phase 9](../roadmap/phase-09-desktop-distribution.md#phase-9--desktop-distribution)). It does not hold up a release: `publish-desktop` publishes the desktop files as soon as every build leg passes. A 🚧 is fixed on `main` and checked again on the next release, whose notes say what changed.

If a regression is found after a release, do **not** delete or move the tag (release tags are immutable): fix it on `main` and cut the next `vX.Y.Z`, with a release note describing the rollback path.
