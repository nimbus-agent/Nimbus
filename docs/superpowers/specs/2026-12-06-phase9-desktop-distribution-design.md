# Phase 9 — Desktop Distribution: design

Date: 2026-12-06. Branch: `dev/asafgolombek/phase9-desktop-distribution`. This spec lives on the
branch only and is deleted before the implementation PR lands (durable content moves to
`docs/architecture.md`, `docs/roadmap.md`, `docs/CHANGELOG.md`, the install docs).

## Intent

Reach people who do not use a terminal (owner ruling 2026-11-30, `docs/roadmap.md` § Phase 9). The
Tauri desktop UI was built in Phase 4; it never shipped, and as it stands it could not serve that
audience anyway: `shell_start_gateway` (`packages/ui/src-tauri/src/gateway_bridge.rs:1139`) runs
`nimbus start` from `PATH`, so a user who installed only the desktop app gets a window with nothing
to connect to.

Phase 9 makes **one download the whole product**: the desktop app with the gateway and the CLI
inside it, running from login in the tray, upgrading an existing CLI install in place, and
updating itself.

## Owner decisions (2026-12-06, this brainstorm)

1. **Signing comes last.** Every slice ships unsigned builds first; OS code signing (Apple
   notarization, Windows signing) is the final slice.
2. **The desktop installer bundles the gateway and the CLI.** Nothing else needs installing.
3. **Lifecycle B: tray from login.** First run turns start-at-login on (a setting turns it off);
   at login the app starts hidden in the tray and runs the gateway; closing the window hides it;
   **Quit Nimbus** in the tray stops the app and the gateway.
4. **Installing over an existing CLI install behaves like an upgrade.** Data, config, Vault entries,
   connectors and extensions carry over; the old CLI is replaced, not shadowed.
5. **Scope of the carried rows.** In: the native file picker for `data.import` (S4-F6, with the
   S4-F5/S7-F7 path validation) and the profile-switch broadcast (S4-F8); the perf surfaces S3/S5;
   the `nimbus desktop` shim. Out: *HITL diff view + edit-before-approve* moves to Phase 14; *track
   the gateway as a release-please component* is replaced by the single-version rule below.
6. **Approach 1: the desktop shell owns the OS integration** (supervision, start-at-login,
   self-update) through Tauri's maintained plugins; the gateway changes little.
7. **Unsigned desktop builds go out publicly right away, labelled experimental**, with written
   steps for getting past Gatekeeper and SmartScreen, until the signing slice lands.
8. **Rollback restores the pre-migration backup** when the update migrated the index; whatever was
   written to the index since the update is lost, and the rollback screen says so before the owner
   confirms.
9. **Desktop publishes separately from the headless release.** A failing desktop leg never blocks
   or kills a gateway/CLI release; the desktop job attaches afterwards and can be re-run.

## Goals

- G1. One installer per OS that needs nothing pre-installed: Windows NSIS `-setup.exe` (per-user),
  macOS `.dmg` (one per arch: x86_64 and aarch64), Linux `.AppImage`, `.deb`, `.rpm`.
- G2. The app supervises one gateway: starts it, restarts it after a crash, stops it on Quit.
- G3. Start-at-login on all three OSes, on by default after first run, owner-toggleable.
- G4. Installing over a headless install is an upgrade on every channel (table below).
- G5. The app updates itself, gateway and CLI included, from signed update artifacts; a bad update
  can be rolled back to the previous release.
- G6. Desktop artifacts ship in the normal `vX.Y.Z` release with the gateway's version number.
- G7. The carried rows in decision 5.
- G8. Last: OS code signing so Gatekeeper and SmartScreen do not block a first launch.

## Non-goals

- Start-at-login or a tray for terminal-only (headless) installs. They keep today's behaviour.
- A system service (launchd daemon, Windows service, systemd system unit).
- The Stretch channel rows (Homebrew, winget for the desktop app, Chocolatey, Snap, Flatpak, AUR,
  MacPorts, Nix). They stay Stretch.
- HITL diff view and edit-before-approve (moved to Phase 14).
- A universal macOS binary. Two per-arch `.dmg`s, matching the headless matrix.

## Anti-goals (fail even if it "works")

- Two gateways for one user on one machine, or a desktop app and a CLI of different versions
  driving the same data directory.
- Any install, upgrade or uninstall that loses the user's index, config, Vault entries or extensions.
- A desktop install that needs a terminal for any step of normal use, including first start,
  updates and quitting.
- An update applied without a verified signature. (Tauri's updater cannot run unsigned; this holds
  even before OS code signing.)
- The app spawning anything found on `PATH`. Today's capability allows `nimbus start` from `PATH`
  (`capabilities/default.json`); that is a PATH-hijack seam and goes away.

## Constraints

- Non-negotiables 1–7 (CLAUDE.md), especially platform equality: every behaviour lands on Windows,
  macOS and Linux in the same slice, or the slice states the bound.
- I7 (renderer allowlist), I8 (CSP), I45 (loopback Host), I62 (key-file proof — the bundled CLI and
  the app's bridge both perform it; nothing here changes it).
- PAL: gateway-side OS logic stays under `packages/gateway/src/platform/`. Shell-side OS logic
  lives in the Tauri crate (`packages/ui/src-tauri/`), which is a separate process and not
  business logic.
- New files under 500 lines; `audit:file-size`, `audit:cross-platform`, `audit:workflow-lint`
  (every new job gets `timeout-minutes`).
- CI: the existing release matrix runners — `ubuntu-24.04`, `macos-15-intel`, `macos-15`,
  `windows-2025` (`release.yml` `build-gateway`; the roadmap's `macos-13`/`macos-14` are retired).

## How things work today (what the design builds on)

- **Headless binaries:** `bun build --compile` produces `nimbus` and `nimbus-gateway`; beside them
  ship vec0 (`.dll`/`.dylib`/`.so`, `scripts/copy-vec0-sidecar.ts`), `libsqlite3.dylib` on macOS,
  and `nimbus-sandbox-helper` (Windows: `build:sandbox-helper:win32`; Linux: static `make` in
  `publish-release`). Connectors are not separate files: the gateway exe re-runs itself with role
  sentinels (`platform/runtime-layout.ts`).
- **Sibling lookup:** vec0 from `dirname(process.execPath)` (`index/sqlite-vec-load.ts`);
  macOS libsqlite (`platform/sqlite-runtime.ts`); sandbox helper via `NIMBUS_SANDBOX_HELPER_PATH`
  or beside the exe (Windows `platform/sandbox/win32.ts`; Linux also `/usr/lib/nimbus/bin`,
  `linux-forwarder.ts`). The CLI finds the gateway via `NIMBUS_GATEWAY_EXECUTABLE`, then a sibling
  binary (`cli/src/lib/resolve-gateway-launch.ts`).
- **Headless install locations:**

  | Channel | Where | Notes |
  |---|---|---|
  | Windows MSI (WiX, per-user) | `%LOCALAPPDATA%\Programs\Nimbus\bin` | adds the folder to user PATH; registry marker makes the gateway updater stand down |
  | Windows `install.ps1` | same folder | `.new`/`.old` atomic swap |
  | macOS `.pkg` (`dev.nimbus.headless`) | `~/.local/bin` | per-arch |
  | macOS/Linux `install.sh` | `~/.local/bin` | |
  | Linux `.deb`/`.rpm` (`nimbus-headless`) | `/usr/lib/nimbus/bin` + `/usr/local/bin` wrappers | wrappers set `NIMBUS_DISTRIBUTION_CHANNEL`, `NIMBUS_UPDATER_DISABLE=1`; apt/dnf repos via `publish-linux-repo.yml` |
  | Linux AppImage | user's choice | |

  Data: Windows `%LOCALAPPDATA%\Nimbus\` + `%APPDATA%\Nimbus\`; Linux `~/.local/share/nimbus/` +
  `~/.config/nimbus/`; macOS per `install.mdx`.
- **Single instance:** `<dataDir>/gateway.json` `{pid, socketPath, logPath?}`; `nimbus start` reuses
  a live gateway, treats a dead socket as stale (`cli/src/commands/start.ts`); a live Unix socket is
  refused with `EADDRINUSE` (`ipc/server/socket-listeners.ts`).
- **Notifications already work:** `platform/notifications/{win32,darwin,linux}.ts` via
  `createNotificationsRuntime` (`platform/assemble.ts`); HITL raises an urgent toast. Only
  autostart is a stub (`createStubAutostart`).
- **Tray exists:** `tray.rs` — Open Dashboard, Quick Query, Connectors submenu, Settings, Quit;
  normal/amber/red icon states and a pending-count tooltip; click events ignored.
- **Gateway updater:** manifest `latest.json` (sha256 + Ed25519 per platform), verification works,
  but production passes no `invokeInstaller` (`updater/factory.ts:92`), so `nimbus update` refuses
  with `ERR_UPDATER_INSTALL_UNSUPPORTED`. "Rolled back" there means "nothing installed".
- **Schema downgrade is not refused:** `runIndexedSchemaMigrations` returns silently when
  `user_version >= target` (`index/migrations/runner.ts:1044`). Older code opens newer data.
- **Versions:** release-please tracks one root component (`v12.3.0`); `tauri.conf.json`,
  `src-tauri/Cargo.toml`, `packages/ui/package.json`, `packages/gateway/package.json`,
  `packages/cli/package.json` all still say `0.1.0`.
- **Release:** `release.yml` triggers on `v*` tags; no Tauri job. `bunx tauri build` runs only in
  `ci.yml` E2E jobs.

## Approaches considered

1. **The desktop shell owns the OS integration (chosen).** The Tauri process is the login item and
   the supervisor; Tauri plugins provide autostart, single-instance and update; Windows uses a
   per-user NSIS installer. Trade-offs: terminal-only users gain nothing; Tauri's updater has no
   rollback, so we add one (below); the gateway updater remains for headless installs, so there
   are two updaters, each owning one channel.
2. **The gateway owns it.** Real autostart in the gateway PAL, and the gateway's Ed25519 updater
   gains per-OS `invokeInstaller`s that swap the whole bundle. One updater with rollback and
   headless benefits too, but we would own the riskiest per-OS code (replacing a running `.app` or
   NSIS install), which Tauri already maintains.
3. **Split** (shell supervises + autostart; gateway updates). Pays the per-OS cost of both.

Notifications are not part of the choice: the gateway already delivers them on every OS.

## Design

### D1. Bundle layout

- `bundle.externalBin`: `binaries/nimbus-gateway` and `binaries/nimbus` (Tauri's
  `<name>-<target-triple>` naming), plus on Windows/Linux `binaries/nimbus-sandbox-helper`.
- **Native libraries sit beside `nimbus-gateway`** (vec0 on every OS; `libsqlite3.dylib` on
  macOS), so the existing `dirname(process.execPath)` lookups work unchanged however the gateway is
  started — by the app or from a terminal — on Windows and Linux. **macOS is the exception:**
  `externalBin` lands in `Contents/MacOS/`, but non-executable files and dylibs there break code
  signing and notarization (D8), so the dylibs go in `Contents/Frameworks/`
  (`bundle.macOS.frameworks`) and the `nimbus-channel` marker in `Contents/Resources/`
  (`bundle.resources`). The gateway and CLI gain a macOS fallback: when
  `dirname(process.execPath)` ends in `.app/Contents/MacOS`, look in `../Frameworks` for the
  dylibs and `../Resources` for the marker. Where Tauri cannot place a file
  beside the sidecar, **the gateway gains `NIMBUS_SIDECAR_DIR`** as a fallback directory, with this
  precedence for the sandbox helper: explicit `NIMBUS_SANDBOX_HELPER_PATH` (fail-closed when set, as
  today) → `NIMBUS_SIDECAR_DIR` → `dirname(process.execPath)` → `/usr/lib/nimbus/bin` (Linux); and
  for vec0/libsqlite: `NIMBUS_SIDECAR_DIR` → `dirname(process.execPath)`. The supervisor and the
  Linux wrapper set it; terminal launches on Windows/macOS do not need it because the files are
  siblings.
- **Bundle targets are explicit per OS** (`tauri.conf.json` `targets: "all"` today would also build
  a WiX MSI on Windows): `nsis` on Windows, `app`+`dmg` on macOS, `appimage`+`deb`+`rpm` on Linux.
  The crate's package name (`Cargo.toml` `name = "app"` today) and the Linux package name become
  `nimbus-desktop`.
- A build script stages these files per target triple from the same build steps `release.yml`
  already runs (`build-gateway`, `build-cli`, `copy-vec0-sidecar.ts`, the sandbox-helper builds),
  so the desktop bundle and the headless archives contain byte-identical binaries.
- **The channel is a sibling marker file, not an env var.** The build writes `nimbus-channel`
  beside `nimbus`/`nimbus-gateway` (on macOS in `Contents/Resources/`, above) containing `desktop` (NSIS, `.app`, AppImage) or `apt`/`yum`
  (desktop `.deb`/`.rpm`, which update through the package manager — D5). The CLI and the gateway
  read it when `NIMBUS_DISTRIBUTION_CHANNEL` is unset, so a terminal `nimbus update` on Windows or
  macOS knows it is a desktop install with no wrapper. The NSIS pre-install hook deletes a stale
  per-user `NIMBUS_DISTRIBUTION_CHANNEL=msi` left by the headless MSI. `updater/factory.ts` treats
  `desktop` like a package-manager channel.
- **The Linux sandbox helper is built in `build-gateway`.** Today only the Windows helper is a
  `build-gateway` artifact; the Linux one is built inside `publish-release`
  (`make -C packages/gateway/src-native/sandbox-helper` + the static-link check). That step moves to
  `build-gateway`'s Linux leg and the binary joins its uploaded artifact, consumed by both
  `publish-release` and the desktop build, so the binaries stay byte-identical.

### D2. Supervisor

- The Tauri process, on start, resolves its bundled `nimbus` and runs `nimbus start` with
  `NIMBUS_GATEWAY_EXECUTABLE` pointing at the bundled gateway (reuses `start.ts`'s reuse/stale
  logic and readiness check rather than re-implementing it).
- It watches the bridge's existing `gateway://connection-state`. On an unexpected disconnect it
  re-runs `nimbus start`, with backoff, and after repeated failures shows a tray state (red) and a
  window banner with the log path from `gateway.json`. It never restarts in a tight loop.
- **Quit Nimbus** runs `nimbus stop` (bundled) and then exits. Closing the main window hides it.
- The supervisor passes `--no-wizard` to `nimbus start` (no first-run CLI hints from a GUI
  launch). On Windows every supervisor spawn uses `CREATE_NO_WINDOW` so login and Quit flash no
  console.
- **Version check on connect.** `nimbus start` reuses any reachable gateway without checking its
  version (`start.ts`), so after connecting the supervisor calls `diag.getVersion` (already
  allowlisted): an older gateway is stopped and the bundled one started; a newer one is left
  running and the window shows the downgrade-refusal banner.
- **All gateway spawning happens in Rust with fixed argument lists.** `shell_start_gateway` and
  every `shell:*` permission in `capabilities/default.json` are removed — a capability authorizes
  the webview, so even a sidecar-only shell grant would let a compromised renderer run `nimbus`
  around I7. If nothing else in the renderer uses `tauri-plugin-shell`, the plugin is removed. The
  offline banner's "start gateway" button calls a Rust command that asks the supervisor to start.
- **Window behaviour.** `main` is declared `"visible": false` and `setup()` shows it unless the
  launch carried `--hidden`, so a login launch never flashes a window. A `CloseRequested` handler
  hides `main` instead of exiting. The tray's existing Quit (which exits directly today) becomes
  **Quit Nimbus**: stop the gateway, then exit.
- `tauri-plugin-single-instance`: a second launch (from the Start menu, Dock, or autostart racing a
  manual start) focuses the existing window instead of starting a second tray.
- If a gateway of a **different version** is already running (an old headless one not stopped by
  an installer, e.g. after a `.dmg` drag-install), the supervisor stops it and starts the bundled
  one — unless the running one is **newer**, in which case it refuses (D4 downgrade rule) and says
  so in the window.

### D3. Start-at-login and the tray

- `tauri-plugin-autostart` with `--hidden`; macOS uses the LaunchAgent launcher. A launch with
  `--hidden` creates no visible window.
- First run (onboarding) enables it and shows the setting; Settings gains a *Start Nimbus at login*
  toggle. Its state is the plugin's `isEnabled()`, not a stored preference, so it cannot drift.
- The gateway's `PlatformServices.autostart` stub stays a stub (non-goal for headless). Builder:
  if anything in the gateway reports autostart state to the UI, it must not contradict the shell.
- Tray additions: a status line (gateway running / starting / stopped with version), and
  **Quit Nimbus** replacing *Quit*. A left click on the tray icon opens the dashboard (today
  ignored) on Windows; macOS keeps the menu-on-click convention; on Linux, GNOME/AppIndicator opens
  the menu on left click and emits no click event, so *Open Dashboard* stays the first menu item and
  the smoke doc records the limitation.

### D4. Upgrade over an existing headless install

| Channel found | What the desktop install does |
|---|---|
| Windows MSI | NSIS pre-install hook stops a running gateway (`nimbus stop`, then process wait/kill), finds the installed headless MSI's ProductCode dynamically (by its UpgradeCode, or the `HKCU\…\Uninstall\*` entries — never a hardcoded GUID), uninstalls it per-user (`msiexec /x`, no admin), clears a stale `NIMBUS_DISTRIBUTION_CHANNEL=msi`, then installs. The user PATH entry for `%LOCALAPPDATA%\Programs\Nimbus\bin` is re-pointed at the desktop's CLI location (or the desktop installs its CLI there). |
| Windows `install.ps1` | Same stop; the hook removes the script-installed binaries from `…\Programs\Nimbus\bin`, and the PATH entry is re-pointed as above. |
| macOS `.pkg` / `install.sh` (`~/.local/bin`) | A `.dmg` cannot run install steps, so the app does it on first launch. If it is running from `/Volumes/…` or an App Translocation path, it first asks the user to move `Nimbus.app` to `/Applications` (or `~/Applications`) and does no linking until then. Then: stop the old gateway, replace `~/.local/bin/nimbus` (and `nimbus-gateway`) with symlinks into the app bundle, forget the `dev.nimbus.headless` receipt (`pkgutil --forget`, no admin for a user-domain receipt; builder verifies). |
| Linux `.deb`/`.rpm` (`nimbus-headless`) | The `nimbus-desktop` package declares `Replaces`/`Conflicts`/`Provides: nimbus-headless` (and the rpm equivalents) and owns `/usr/local/bin/nimbus` and `/usr/local/bin/nimbus-gateway`; the package manager treats it as an upgrade. It carries **everything the headless package's install scripts do**: `Depends`/`Requires: bubblewrap`, and the same `bwrapApparmorInstallShell`/`bwrapApparmorRemoveShell` `postinst`/`postrm` (`scripts/package-linux-installers.ts`). Because `nimbus-headless`'s `postrm remove` deletes the bubblewrap AppArmor profile during the replacement, `nimbus-desktop`'s `postinst` must (re)install it after — the smoke pass checks sandboxing works after an apt upgrade on Ubuntu 24.04. Published to the same apt/dnf repos as headless (D6). |
| Linux tarball / AppImage (`~/.local/bin`) | First launch offers to link `~/.local/bin/nimbus` (see the AppImage CLI rule below). |

- **`nimbus` on PATH for a clean install (my call, from the builder check).** Windows: the NSIS
  installer adds its CLI directory to the user PATH (no admin), as the MSI does today. macOS: first
  launch links `~/.local/bin/nimbus` into the bundle and, if `~/.local/bin` is not on PATH, adds the
  same sentinel-marked profile block `install.sh` already writes (reuse its code). Linux `.deb`/`.rpm`:
  a wrapper at `/usr/local/bin/nimbus` (the path `nimbus-headless` owns, so `Replaces` transfers the
  file) that sets `NIMBUS_SIDECAR_DIR` and execs the sidecar where Tauri placed it; its channel
  comes from the `nimbus-channel` marker (`apt`/`yum`, D1), so `nimbus update` and the app agree
  that updates come from the package manager. **AppImage:** `main()` intercepts `--cli` as its very
  first step, before Tauri, GTK or single-instance initialise (so it works over SSH with no
  `DISPLAY` and is never forwarded to the running GUI). It then extracts the CLI, gateway and
  sidecars into a build-id-keyed user cache directory — the scheme the headless AppImage already
  uses (`package-linux-installers.ts`) — and execs the CLI from there, so a backgrounded gateway
  never runs from the `/tmp/.mount_*` FUSE mount. First launch writes `~/.local/bin/nimbus` as a
  wrapper running `<AppImage path> --cli "$@"`; if the AppImage moves, the wrapper says so. The same
  profile-block rule applies.
- **Windows install directory.** The NSIS per-user default must not resolve to
  `%LOCALAPPDATA%\Nimbus`, which is the gateway's **data** directory. Install to
  `%LOCALAPPDATA%\Programs\Nimbus` (override via the NSIS template/hook if Tauri's default differs;
  builder verifies the default).
- **Data never moves.** Every channel uses the same data and config directories; the new gateway
  runs its normal migrations on first start.
- **Downgrade is refused, in two places.** (a) The gateway gains a refusal when the index's
  `user_version` is newer than its code's target — a new typed error with a message naming both
  versions. It is the **first** operation of `runIndexedSchemaMigrations`, before
  `MIGRATIONS_LEDGER_SQL` and `backfillMigrationsLedger` (which today run before the version is
  read, `runner.ts:1041–1044`), and the builder audits `LocalIndex.ensureSchema`'s callers for any
  earlier DDL or writing PRAGMA on boot. This is a correctness fix that also protects headless users.
  (b) Before replacing anything, the installer hook (Windows) or first-launch step (macOS, Linux
  links) compares versions and stops with a message if the installed one is newer. Linux packages
  get this from the package manager's version ordering.
- **Uninstall** removes the app, its CLI links/PATH entry and its login item; data stays (as the
  headless uninstall does today). Builder: the NSIS pre-uninstall hook runs `nimbus stop` first.

### D5. Self-update

- `tauri-plugin-updater` with a static manifest **`desktop-latest.json`** published as an asset of
  each `vX.Y.Z` release, and the stable endpoint
  `https://github.com/nimbus-agent/Nimbus/releases/latest/download/desktop-latest.json`.
  Updatable artifacts: Windows NSIS `-setup.exe`, macOS `.app.tar.gz` per arch, Linux `.AppImage`.
  **`.deb`/`.rpm` desktop installs update through apt/dnf** (Tauri's updater cannot update them);
  the app detects that channel and shows "updates come from your package manager".
- Windows `installMode: "passive"`.
- **Stopping the gateway around an update (my call, from the builder check).** The app runs the
  bundled `nimbus stop` and waits for the gateway to exit before handing over to the updater; on
  Windows the NSIS pre-install hook also runs it (an update is an NSIS install, so locked sidecar
  exes are covered whichever way the installer was started). After the update the app restarts
  and its supervisor starts the new gateway. AppImage: the app stops the gateway before the
  updater replaces the file, so nothing runs from the old mount.
- **Update signing key.** Tauri's updater requires its own key pair (`tauri signer generate`); the
  public key is pinned in `tauri.conf.json`, the private key is a CI secret in the release
  environment. It is separate from the Ed25519 key behind the gateway's `latest.json` and from OS
  code signing, and it is needed from the first desktop release (before decision 1's signing slice).
  Losing it strands every install, so the owner keeps an offline backup.
- **Rollback (NSIS, `.app`, AppImage; `.deb`/`.rpm` roll back through the package manager).**
  - **The target comes from the user's own machine, never from a manifest.** Before applying an
    update the app records the version it is leaving (validated `^\d+\.\d+\.\d+$`) in a small
    local file beside `gateway.json`; rollback may only go to that version, from that tag's pinned
    GitHub release URL (`…/releases/download/v<prev>/desktop-latest.json`), through a
    `version_comparator` that accepts exactly that older version. A tampered or newer manifest
    cannot pick the target, and a user who skipped releases rolls back to what they actually ran.
  - **On first start of a new version** the gateway records in the same file whether the migration
    runner ran and the path of its backup (`index/migrations/runner.ts` `MigrationBackupOptions`;
    gzipped `.db.gz`).
  - **Offered** (a) automatically when the newly installed gateway fails its readiness check twice
    after an update, and (b) from Settings → Updates. A failed signature check installs nothing
    (Tauri default).
  - **Order, so a failure part-way never strands the user (decision 8):** (1) download and verify
    the previous release's artifact first, touching no data; (2) show the confirmation, naming the
    backup's time and saying index changes since then are lost (Vault entries live in the OS
    keychain and are untouched); (3) stop the gateway; (4) decompress the backup to a temp file
    beside the DB, delete `<db>-wal` and `<db>-shm` (a newer WAL replayed onto the older DB
    corrupts it), and swap the DB file in atomically; (5) run the installer. If no migration ran,
    step 4 is skipped (the gateway is always stopped before the installer runs). If the backup is missing, rollback is refused with that reason rather
    than leaving an older gateway facing newer data.
- **The gateway updater in a desktop install.** `updater/factory.ts` treats channel `desktop` (read
  from the `nimbus-channel` marker, D1) like a package-manager channel (no gateway updater). `nimbus update` in a desktop install prints that
  updates come through the Nimbus app and asks the running app to check now: the gateway emits a
  `updater.desktopCheckRequested` notification the shell subscribes to. If the app is not running,
  the message says to open it. Builder: the existing `updater.*` renderer consumers
  (`UpdaterRestartChrome.tsx`) are re-pointed at the shell's updater in a desktop build.

### D6. Versioning and release

- release-please `extra-files` gains `packages/ui/src-tauri/tauri.conf.json`,
  `packages/ui/src-tauri/Cargo.toml` (and `Cargo.lock`'s package entry if required),
  `packages/ui/package.json`, `packages/gateway/package.json`, `packages/cli/package.json`. All
  carry the root version; a test asserts they agree (extending `audit:release-please` or a sibling).
- **Separate workflow (decision 9).** The desktop build is **not** a job in `release.yml`: a
  failing job there would mark the Release run failed, and `publish-linux-repo.yml` publishes only
  on `workflow_run.conclusion == 'success'`, so a desktop failure would block the headless apt/dnf
  publish. Instead a new `release-desktop.yml` runs on `workflow_run` of Release (success only) and
  on `workflow_dispatch` with a tag input (the re-run path). Its `build-desktop` matrix on the four
  existing runners downloads the Release run's `build-gateway`/`build-cli` artifacts (no rebuild;
  `workflow_dispatch` falls back to the release's attached binaries), stages sidecars (D1), runs
  `tauri build` with updater artifacts on, GPG-signs the Linux outputs with `sign-linux-gpg.sh`, and
  passes Windows/macOS outputs through the existing no-op signing seams (`sign-windows.ps1`,
  `sign-macos.sh`) so the signing slice only fills them in. Its `publish-desktop` job attaches the
  artifacts and `SHA256SUMS-desktop` (+ GPG signature) to the existing release, then uploads
  `desktop-latest.json` **last, and only when every desktop leg succeeded**, so the updater never
  points at a missing artifact; skipped for prerelease tags, like `update-manifest`. A release whose
  desktop legs failed has no desktop assets until the re-run; the previous `desktop-latest.json`
  stays the update target.
- **`publish-linux-repo.yml` stays the only publisher of the apt/dnf repos.** It rebuilds the repo
  site from scratch each run, so a second publisher would overwrite it or be overwritten. It keeps
  `nimbus-headless` required and includes `nimbus-desktop` `.deb`/`.rpm` (verified against
  `SHA256SUMS-desktop`) whenever the release carries them. It is **not** chained by `workflow_run`
  on `release-desktop.yml`: that run executes on the default branch, so its `head_branch` is `main`,
  never the tag, and the existing tag guard would skip it. Instead, after attaching the desktop
  assets of a stable tag, `publish-desktop` dispatches it with
  `gh workflow run publish-linux-repo.yml -f tag_name=<tag>` (its existing manual input; a
  `workflow_dispatch` sent with `GITHUB_TOKEN` does start a run, so the job only needs
  `actions: write`). Its existing concurrency group serialises this with the Release-triggered run.
  `release-desktop.yml` itself resolves its tag from the Release run's `head_branch` (a tag push)
  or its own `workflow_dispatch` input.
- The `desktop-v*` tag in the roadmap's acceptance criteria is retired; the criteria are rewritten
  against `vX.Y.Z`.
- `ci.yml` keeps its E2E `tauri build`; a PR-time check builds the bundle layout on one OS so a
  broken sidecar staging script fails before release (builder picks the cheapest job to host it).

### D7. Carried rows

- **S4-F6 native file picker.** `data.import` takes its path from a Rust-side dialog command that
  returns a token, not a renderer-supplied path string; the renderer can no longer name an
  arbitrary file. **`data.import` leaves `ALLOWED_METHODS`** (and `NO_TIMEOUT_METHODS`), so
  `rpc_call` cannot forward raw params; a dedicated Rust command resolves the token to the path and
  calls the gateway itself. The allowlist count tests, `audit:status-drift`'s `ALLOWED_METHODS` list
  and the `nimbus-tauri-allowlist` docs move with it (I7). With it, S4-F5/S7-F7 path validation for the `extension.install` handler
  (`ipc/automation-rpc/extension-install.ts`; not renderer-reachable since its allowlist removal).
  Builder reads the B1 findings in `docs/roadmap.md` § Phase 4 → Security audit follow-ups.
- **S4-F8 global broadcast.** Wire `GLOBAL_BROADCAST_METHODS` (today dead code) through a
  window-registry broadcast so `profile.switched` reaches every window, and delete the ad-hoc
  `app.emit` path.
- **Perf S3/S5.** Under `NIMBUS_BENCH=1` the renderer reports dashboard first paint and HITL popup
  paint (Paint Timing) to Rust, which prints `[desktop] first-paint` / `[desktop] hitl-popup-paint`
  markers to stdout; the two bench drivers spawn the built app and use `watchForMarker` like
  `bench-tui-first-paint.ts`. Re-check their `gateClass`.
- **`nimbus desktop`.** Opens the installed app (via the OS: `open -b dev.nimbus.desktop`, the
  Start-menu/app path on Windows, the `.desktop` entry on Linux); exits non-zero with a clear
  message when no desktop app is installed.

### D8. Signing (last slice)

- macOS: Developer ID signing of the `.app` and every sidecar (hardened runtime, entitlements the
  Bun binaries need, e.g. JIT), `notarytool` submit, `stapler staple` on the `.dmg`.
- Windows: sign the NSIS installer, the app exe and every sidecar exe through `sign-windows.ps1`.
  **The certificate route is undecided and needs current primary sources**: whether an EV
  certificate still grants immediate SmartScreen reputation, and whether Azure Trusted/Artifact
  Signing is open to the owner (eligibility outside US/Canada, price). The slice starts with that
  check and an owner decision.
- The headless MSI/pkg seams get signed by the same steps.

## Slices (proposed order; the plan may split further)

1. **Bundle** — D1 (including moving the Linux sandbox-helper build into `build-gateway`) + D6
   version sync + `release-desktop.yml`'s `build-desktop` producing unsigned artifacts as workflow
   artifacts (not yet attached to releases).
2. **Supervisor and tray** — D2, D3.
3. **Upgrade and downgrade** — D4, including the gateway's newer-schema refusal.
4. **Update and public release** — D5, then attach desktop artifacts to releases and the Linux
   repos (D6). From this slice the desktop app is public and **experimental** (decision 7): the
   release notes, the README's install section and `install.mdx` label it so and give the
   get-past-the-warning steps per OS (macOS: Privacy & Security → *Open Anyway*, or
   `xattr -dr com.apple.quarantine`; Windows: SmartScreen *More info → Run anyway*). Builder:
   confirm unsigned arm64 sidecars are at least ad-hoc signed, since Apple silicon will not run an
   unsigned binary at all, and that the updater's `.app.tar.gz` replacement does not re-quarantine.
   Slice 7 removes the experimental label.
5. **Carried rows** — D7 (independent; may run in parallel with 2–4).
6. **Smoke** — `docs/release/manual-smoke-desktop.md` gains sections for install-over-headless per
   channel, start-at-login, tray lifecycle, crash restart, update and rollback; the pass is run on
   Windows, both macOS arches and Ubuntu 24.04.
7. **Signing** — D8.

## Acceptance (replaces the roadmap's Phase 9 criteria)

- A `vX.Y.Z` release carries `Nimbus_<v>_x64-setup.exe`, `.dmg` (x86_64, aarch64), `.AppImage`,
  `.deb`, `.rpm`, the updater artifacts and `desktop-latest.json`; Linux outputs GPG-signed.
- On a clean machine of each OS, installing the desktop app alone gives a working gateway and a
  working `nimbus` in a new terminal.
- On a machine with each headless channel installed and data present, installing the desktop app
  keeps the data and leaves exactly one `nimbus` on PATH, of the desktop's version.
- An older desktop installer over newer data refuses with a message and changes nothing.
- After login, the tray is present and the gateway is running without a window; Quit stops both.
- An update from release N to N+1 round-trips, and rollback to N works both when N+1 migrated the
  index (the backup is restored, the loss was shown before confirming) and when it did not.
- A deliberately failed desktop leg leaves the headless release published and
  `desktop-latest.json` unchanged; re-running the desktop job completes the release.
- `manual-smoke-desktop.md` ✅/⚠ on every row on all four targets.
- After slice 7: no Gatekeeper or SmartScreen block on a first launch.

## Left to the builder

The exact NSIS hook code; the AppImage CLI link mechanism; how `previous` is discovered for
rollback; the PR-time bundle check's host job; macOS entitlements for the Bun binaries; whether the
staged sidecar layout needs `NIMBUS_SIDECAR_DIR` on every OS; the Settings UI for the autostart toggle
and rollback.
