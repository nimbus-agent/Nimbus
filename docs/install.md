# Installing Nimbus (headless)

Nimbus ships a headless Gateway + CLI. Pick the channel that fits your platform.
All downloads are checksummed in `SHA256SUMS` and GPG-signed; verify with
`scripts/release/nimbus-verify.sh --version <ver>` (or `nimbus-verify.ps1`).

## Package managers (recommended — auto-updating)

| Platform | Command |
| --- | --- |
| macOS / Linux (Homebrew) | `brew install nimbus-agent/tap/nimbus` |
| Windows (Scoop) | `scoop bucket add nimbus https://github.com/nimbus-agent/scoop-bucket; scoop install nimbus` |
| Windows (winget) | `winget install NimbusAgent.Nimbus` |
| macOS / Linux (Nix) | `nix run github:nimbus-agent/Nimbus#nimbus -- --version` · `nix profile install github:nimbus-agent/Nimbus#nimbus` |

> **winget availability & trust:** the winget package tracks **stable releases only**
> and is published by an automated `wingetcreate` PR to
> [`microsoft/winget-pkgs`](https://github.com/microsoft/winget-pkgs) on each release, so
> a new version appears once Microsoft's PR review merges it (not instantly). The installer
> it delivers is the same per-user `.msi` as the direct download — currently **unsigned**, so
> Microsoft's PR review + SmartScreen reputation are the trust signals until code-signing
> lands (see the signing note at the bottom of this page).

On Linux the Homebrew formula also needs your distribution's `bubblewrap` package: the gateway looks for
`bwrap` at fixed paths, and Homebrew's own is not one of them. After `brew upgrade`, restart the gateway.

### Nix

The flake (`flake.nix`) packages the headless gateway and CLI from a published release: the tarball
named in `nix/release.json`, which the release bot updates on `main` after each stable release, once
it has checked the release's GPG-signed `SHA256SUMS` and built and run the flake with it. Systems:
`x86_64-linux` and `aarch64-darwin`.

- **Intel Macs are not covered.** Nix publishes no installer for `x86_64-darwin` from 2.36 on, so the
  flake cannot be tested there; use the `.pkg` or Homebrew below.

- **NixOS is not supported yet.** The binaries are Bun executables with their program appended, so they
  are installed unmodified (patching the ELF interpreter would damage them), and NixOS has no
  `/lib64/ld-linux-x86-64.so.2`. The gateway's Linux sandbox also expects the FHS layout (`/usr`,
  `/lib`). Use Nix on another Linux distribution, or the AppImage.
- On Linux, install your distribution's `bubblewrap` package, as for the Homebrew formula: the gateway
  uses `/usr/bin/bwrap`, never one from the Nix store. On Ubuntu 23.10 and later it also needs the
  AppArmor profile `nimbus doctor` describes.
- On Linux the flake brings `secret-tool` (nixpkgs' libsecret) for the Vault, but the keyring that
  answers it is your desktop's Secret Service (GNOME Keyring, KWallet). On a headless machine, start
  Nimbus inside a D-Bus session with an unlocked keyring, as `nimbus start` explains when there is none.
- Update with `nix profile upgrade nimbus`, then restart the gateway. From the release after v12.6.0,
  `nimbus update` on a store path says so; v12.6.0, the first release the flake carries, predates
  that message.
- `github:nimbus-agent/Nimbus#nimbus` follows `main`. A release tag's own tree still names the release
  before it (the bot's update lands after the tag), so `github:nimbus-agent/Nimbus/v<ver>#nimbus`
  installs the previous version.

## Native installers (double-click)

| Platform | Artifact | Scope |
| --- | --- | --- |
| Windows | `nimbus-headless-windows-x64.msi` | Per-user (`%LOCALAPPDATA%`), no admin |
| macOS (Apple Silicon) | `nimbus-headless-macos-arm64.pkg` | Per-user (`~/.local`), no sudo |
| macOS (Intel) | `nimbus-headless-macos-x64.pkg` | Per-user (`~/.local`), no sudo |
| Linux (RPM) | `nimbus-headless-<ver>-x86_64.rpm` | `sudo dnf install ./...rpm` |
| Linux (DEB) | `nimbus-headless_<ver>_amd64.deb` | `sudo apt install ./...deb` |

Native installers and package-manager builds disable the self-updater — the
installer/package owns updates. An `install.sh` or `install.ps1` install updates with `nimbus update`:
it verifies the new release's `SHA256SUMS` against its Ed25519 signature (`SHA256SUMS.sig`), checks
the release's install script against it, stops the gateway, runs the script, and starts the gateway
again (see [`cli/gateway.md`](./cli/gateway.md#nimbus-update)). Other direct copies can check
for a new version (`nimbus update --check`) but are refused an install with
`ERR_UPDATER_INSTALL_UNSUPPORTED`, and `nimbus update` prints what to do for that copy. See
[Direct downloads](#direct-downloads) for the AppImage and for a copy kept anywhere else.

The **desktop app** (experimental and unsigned, so your OS warns before
the first launch) is published with each release as `nimbus-desktop-windows-x64-setup.exe`,
`nimbus-desktop-macos-{arm64,x64}.dmg`, `nimbus-desktop-linux-x86_64.AppImage`,
`nimbus-desktop_<v>_amd64.deb` and `nimbus-desktop-<v>-x86_64.rpm`, checksummed in a GPG-signed
`SHA256SUMS-desktop`. How to get past SmartScreen and Gatekeeper:
<https://nimbus-agent.dev/user-guide/install/#desktop-app-experimental>. The sections below say what
installing it over a headless install does. Once it is installed, `nimbus desktop` opens it from a
terminal.

The desktop app is also in two package managers, stable releases only. Both are published after each
latest release, starting with the first release after v12.6.0. The winget package exists once
Microsoft merges its first submission; until then download the app from the release page above. Each winget version
becomes installable only once Microsoft's moderators merge its submission, the first one included:

| Platform | Command |
| --- | --- |
| macOS (Homebrew cask) | `brew install --cask nimbus-agent/tap/nimbus-desktop` |
| Windows (winget) | `winget install NimbusAgent.NimbusDesktop` |

- **Homebrew:** the cask refuses to install while the `nimbus` formula is installed, because the app
  includes the CLI. Run `brew uninstall nimbus` first. The app updates itself in `/Applications`;
  `brew upgrade` moves the cask only with `--greedy`. Uninstalling the cask removes
  `~/.local/bin/nimbus` and `~/.local/bin/nimbus-gateway` only where they point into `Nimbus.app`,
  and never your data. While the app is not notarized, the cask prints the Gatekeeper step.
- **winget:** each release's manifests go to `microsoft/winget-pkgs` as a pull request, so a version
  is installable once Microsoft's moderators merge it, and the first one not before. The setup exe
  is unsigned, like the headless MSI, so the same SmartScreen warning applies. Installing it over a
  headless install is the upgrade described under
  [Windows: moving to the desktop app](#windows-moving-to-the-desktop-app).

To remove: Windows uses Add/Remove Programs; macOS runs `uninstall-nimbus`;
RPM/DEB use `sudo dnf remove nimbus-headless` / `sudo apt remove nimbus-headless` (the desktop
package: `sudo dnf remove nimbus` / `sudo apt remove nimbus`).

### Windows: moving to the desktop app

The Nimbus desktop app bundles the gateway and the CLI. On Windows, installing it over a headless
install is an upgrade: the installer stops Nimbus, uninstalls the headless MSI (a winget install is
that same MSI) or deletes `install.ps1`'s files from `%LOCALAPPDATA%\Programs\Nimbus\bin`, and puts
the desktop's folder, `%LOCALAPPDATA%\Programs\Nimbus`, on your user PATH instead of `bin`. Your data
and configuration (`%LOCALAPPDATA%\Nimbus`, `%APPDATA%\Nimbus`) stay where they are. Open a new
terminal afterwards so `nimbus` is the desktop's copy. If the headless install is newer than the
desktop installer, the installer refuses and removes nothing; install a desktop version at least as
new. A scoop install is not removed, and the installer may not stop its gateway (it never
force-stops one it did not install), so run `nimbus stop` first. Its shims entry comes first on
your PATH, so run `scoop uninstall nimbus` if you want the desktop's `nimbus`.

The other direction is refused: while the desktop app is installed, the headless MSI and
`install.ps1` stop with "The Nimbus desktop app is installed and already includes the nimbus CLI"
and change nothing. Uninstall the desktop app first if you want a CLI-only install. Uninstalling the
desktop app stops it and the gateway, removes its PATH entry and keeps your data. macOS does not do
this yet; for Linux see [Linux: moving to the desktop package](#linux-moving-to-the-desktop-package).

While Nimbus carries out an approved infrastructure change (Terraform, CloudFormation or Kubernetes),
these installers do not end it: they name the change and stop, with nothing changed (the desktop's has
closed the app by then), and the desktop's uninstaller asks whether to go on. Run them again when the
change is done. The installed Nimbus decides this: a version from before this check is stopped all the
same, and the change ends with it.

On a machine locked down by Group Policy (an execution policy of AllSigned or RemoteSigned) or by
WDAC or AppLocker (Constrained Language Mode), the installer's PowerShell helper cannot run: the
install stops and shows the error, and the uninstaller asks
"Continue uninstalling anyway?". Yes uninstalls, though it may not have stopped Nimbus or removed the PATH entry
(run `nimbus stop` first); No, and every silent uninstall, keeps the app installed.

### macOS: moving to the desktop app

Download `nimbus-desktop-macos-arm64.dmg` (Apple silicon) or `nimbus-desktop-macos-x64.dmg`
(Intel) from the release; the first launch needs the Gatekeeper steps linked above. Drag `Nimbus.app` into your Applications folder with Finder
and open it from there. On its first launch from `/Applications` or `~/Applications` it replaces a
`.pkg` or `install.sh` install: it stops the running headless gateway, points
`~/.local/bin/nimbus` and `~/.local/bin/nimbus-gateway` at the app, removes the headless files and
the `.pkg` receipt, and adds `~/.local/bin` to your PATH if no shell file does yet. Your data and
configuration (`~/Library/Application Support/Nimbus`) stay where they are. Open a new Terminal
for `nimbus` to be the app's. The app cannot read the secrets the headless build saved in the
keychain, so sign in again to each connector and re-enter what `nimbus doctor` lists.

- **Run from the disk image or anywhere else**, the app asks you to move it (**Move Nimbus to
  Applications**). **Keep Running** works but sets up no `nimbus` command and no login item. Move
  it with Finder: a copy made with `cp` or `ditto` from a downloaded disk image can still run from
  a temporary location, and the app asks again.
- **A newer headless install is refused**: "A newer Nimbus (x) is installed. This app is y;
  install Nimbus x or newer instead." Nothing changes, and the app quits.
- **The headless installers refuse to go over the app**: "The Nimbus desktop app is installed and
  already includes the nimbus CLI. Uninstall the desktop app first if you want a CLI-only install."
  The `.pkg` shows Installer's generic failure; the reason is in `/var/log/install.log`.
- A `~/.local/bin/nimbus` that is not from a Nimbus installer is left alone, and so are links to a
  newer copy of the app. What the app did is in `~/Library/Logs/dev.nimbus.desktop/cli-link.log`.

To uninstall the app:

1. Turn **Start Nimbus at login** off in Settings → Startup (or remove Nimbus later in System
   Settings → General → Login Items).
2. Choose **Quit Nimbus** from the menu bar icon and wait for the app to exit; this also stops its
   gateway. Closing the window only hides it.
3. Drag `Nimbus.app` to the Trash.
4. Remove the two `nimbus` links, but only where they point into the app (a `nimbus` the app left
   alone is not one): `for f in ~/.local/bin/nimbus ~/.local/bin/nimbus-gateway; do case "$(readlink "$f")" in *.app/Contents/MacOS/*) rm "$f" ;; esac; done`

Optionally delete the lines from
`# >>> nimbus PATH >>>` to `# <<< nimbus PATH <<<` in `~/.zshrc` (and any bash startup file). Your
data stays.

### Linux: moving to the desktop package

Install from the [Nimbus apt or dnf repository](#linux-repositories-apt--yum), or download
`nimbus-desktop_<v>_amd64.deb` or `nimbus-desktop-<v>-x86_64.rpm` from the release. The desktop package
is named `nimbus`; it owns `/usr/local/bin/nimbus` and `/usr/local/bin/nimbus-gateway`, the same
paths as `nimbus-headless`, so only one of the two can be installed.

- **Debian / Ubuntu:** `sudo apt install nimbus` from the repository, or
  `sudo apt install ./nimbus-desktop_<v>_amd64.deb`, is the upgrade. apt asks before it
  removes `nimbus-headless`, then the package stops a running headless gateway (SIGTERM, then
  SIGKILL after 10 s) and puts the AppArmor profile for bubblewrap back, so sandboxing keeps
  working on Ubuntu 24.04.
- **Fedora / RHEL:** `sudo dnf swap nimbus-headless nimbus` from the repository, or
  `sudo dnf swap nimbus-headless ./nimbus-desktop-<v>-x86_64.rpm`, is the upgrade. A
  plain `sudo dnf install nimbus` is refused while `nimbus-headless` is
  installed (both packages own `/usr/local/bin/nimbus`), and nothing changes.

Your data and configuration (`~/.local/share/nimbus`, `~/.config/nimbus`) stay where they are. If
the installed `nimbus-headless` is newer than the desktop package, the install is refused with "A
newer Nimbus (x) is installed. This package is y; install Nimbus x or newer instead."; install a
desktop version at least as new. With apt nothing changes. With `dnf swap` the refusal stops the
desktop package, but dnf still removes `nimbus-headless`: your data stays, and
`sudo dnf install nimbus-headless` puts the CLI back. From the repository this can happen in the hour
or so after a release, while it still carries the previous desktop version: wait for the new one
before you swap. If you also ran `install.sh`, its
`~/.local/bin/nimbus` comes first on your PATH. Run `nimbus stop` first, then delete its files:
`rm ~/.local/bin/nimbus ~/.local/bin/nimbus-gateway ~/.local/bin/nimbus-sandbox-helper ~/.local/bin/vec0.so`.
On Fedora / RHEL, `sudo`'s `secure_path` leaves out `/usr/local/bin`, so `sudo nimbus` runs the
bare binary without its sidecar folder; do not run `nimbus` with sudo.

To uninstall: `sudo apt remove nimbus` or `sudo dnf remove nimbus`. It stops the app and the gateway
and keeps your data. The login entry the app created stays behind (a package may not touch your home
directory); remove it with `rm ~/.config/autostart/Nimbus.desktop`.

### Linux: moving to the desktop AppImage

Download `nimbus-desktop-linux-x86_64.AppImage` from the release and make it executable. Keep the
AppImage where you like and open it. Every
time it starts, it makes `~/.local/bin/nimbus` a small script that runs the AppImage's own CLI
(`<AppImage> --cli`), and it replaces an `install.sh` install: it stops the running headless
gateway, removes `install.sh`'s `nimbus-gateway`, `nimbus-sandbox-helper` and `vec0.so` from
`~/.local/bin`, and adds `~/.local/bin` to your PATH if no shell file does yet. Your data and
configuration (`~/.local/share/nimbus`, `~/.config/nimbus`) stay where they are. Open a new
terminal for `nimbus` to be the app's.

- `<AppImage> --cli <args>` runs the CLI directly, also over SSH with no display. The first run of
  each AppImage file copies the CLI and gateway into `~/.cache/nimbus/desktop-appimage` (and removes
  other copies more than an hour old that nothing runs from), so a gateway it starts keeps running after the command ends.
- **If you move the AppImage**, `nimbus` says where it last was; open the app once from its new
  place and `nimbus` follows it.
- **A newer `install.sh` CLI is refused**: "A newer Nimbus (x) is installed. This app is y; install
  Nimbus x or newer instead." Nothing changes, and the app quits.
- **`install.sh` refuses to go over the app**: "The Nimbus desktop app is installed and already
  includes the nimbus CLI. Uninstall the desktop app first if you want a CLI-only install."
- A `~/.local/bin/nimbus` or `nimbus-gateway` that is not from a Nimbus installer is left alone, and
  so is the script of a newer AppImage. What the app did is in
  `~/.local/share/dev.nimbus.desktop/logs/cli-link.log`. The `.deb` and `.rpm` packages do none of
  this; their `nimbus` is in `/usr/local/bin`.

To uninstall the AppImage: turn **Start Nimbus at login** off in Settings → Startup, choose **Quit
Nimbus** from the tray icon and wait for the app to exit, delete the `.AppImage`, then remove the
script only if it is the app's and the cached copies:
`grep -qxF '# nimbus-desktop-appimage-cli 1' ~/.local/bin/nimbus && rm ~/.local/bin/nimbus; rm -rf "${XDG_CACHE_HOME:-$HOME/.cache}/nimbus/desktop-appimage"`.
Optionally delete the `# >>> nimbus PATH >>>` block from your shell startup files. Your data stays.

## Linux repositories (apt / yum)

For auto-updating Linux installs, add the signed Nimbus repository. The repository
**metadata is GPG-signed** (the native apt/yum trust model), so `apt`/`dnf` verify it
cryptographically — a stronger trust path than the standalone `.deb`/`.rpm`. The channel
tracks **stable releases only**.

**Debian / Ubuntu (apt):**

```bash
curl -fsSL https://nimbus-agent.github.io/linux-repo/gpg.key -o /tmp/nimbus.key
# Verify the key fingerprint BEFORE trusting it — it must match the Nimbus
# release signing key (also used to sign every release's SHA256SUMS):
gpg --show-keys --with-fingerprint /tmp/nimbus.key
#   expected: 5A20 457C CD8B 53FF AA94  5240 886A DA6B 487C AB6E
gpg --dearmor < /tmp/nimbus.key \
  | sudo tee /usr/share/keyrings/nimbus-archive-keyring.gpg > /dev/null
echo "deb [signed-by=/usr/share/keyrings/nimbus-archive-keyring.gpg] https://nimbus-agent.github.io/linux-repo/apt stable main" \
  | sudo tee /etc/apt/sources.list.d/nimbus.list
sudo apt update && sudo apt install nimbus-headless
```

**Fedora / RHEL (dnf/yum):**

```bash
sudo curl -fsSL https://nimbus-agent.github.io/linux-repo/nimbus.repo \
  -o /etc/yum.repos.d/nimbus.repo
sudo dnf install nimbus-headless
```

`apt upgrade` / `dnf upgrade` then keep Nimbus current. (Uses the modern `signed-by`
keyring form — not the deprecated `apt-key add`.)

The same repositories carry the desktop app as the package `nimbus` (experimental, Phase 9): on
apt, `sudo apt install nimbus` replaces `nimbus-headless`; on dnf, `sudo dnf swap nimbus-headless
nimbus` (see [Linux: moving to the desktop package](#linux-moving-to-the-desktop-package)). The
desktop build finishes after the headless one, so for a while after each release the repositories
still carry the previous desktop version. Existing `nimbus-headless` installs stay headless:
`apt upgrade` and `dnf upgrade` never switch them.

Both channels are pruned on publish: apt carries the newest release, yum the newest
few, so `dnf downgrade nimbus-headless` reaches back only a release or two (the desktop `nimbus`
the same). Older
versions stay available on the [releases page](https://github.com/nimbus-agent/Nimbus/releases)
as direct `.deb`/`.rpm` downloads.

## Direct downloads

Every artifact — the native installers above, the raw `nimbus` / `nimbus-gateway`
binaries, the portable `.tar.gz` (macOS/Linux) and `.zip` (Windows) archives, the
Linux `.AppImage`, and the `SHA256SUMS` + GPG signature — is published on the
[releases page](https://github.com/nimbus-agent/Nimbus/releases). The portable
archives and raw binaries can check for updates (`nimbus update --check`). To update:

- **Installed with `install.sh` or `install.ps1`:** run `nimbus update`. It verifies and runs the new
  release's install script for you (a release published before this feature has no `SHA256SUMS.sig`;
  for one of those, run `nimbus stop` and re-run the script by hand).
- **An AppImage:** run `nimbus stop`, download the new `.AppImage` and use it in place of the old one.
  An AppImage runs from a copy of its binaries in `~/.cache/nimbus/appimage` (about 225 MB, see
  [`docs/sandbox.md`](./sandbox.md#linux)); delete an old version's directory there when you no longer need it.
- **A raw binary, or an archive unpacked and kept in its own directory:** `install.sh` always installs to
  `~/.local/bin`, so it would add a second copy and leave this one old. Run `nimbus stop` and replace every
  file there from the new archive.

On Linux, a raw `nimbus-gateway-linux-x64` has no `nimbus-sandbox-helper` beside it, so connectors that
declare a network reach the whole internet (a log warning and `nimbus doctor` `[warn]`). Copy
`bin/nimbus-sandbox-helper` from the Linux tarball beside that gateway, or use the tarball's `install.sh`,
which installs its own copy of everything to `~/.local/bin`.

## Universal fallback (scripted)

The read-it-yourself `install.sh` / `install.ps1` in each release archive install
per-user with no admin; re-running one from a newer release, after `nimbus stop`, is how they update. See
[`scripts/install/README.md`](../scripts/install/README.md).

### Linux without `sudo`

Prefer no `sudo`? Two options, neither of which resolves the dependencies for
you — the `.deb` above is the only path that does:

```bash
# x86-64 only; there is no published Linux arm64 build.
curl -fsSL https://github.com/nimbus-agent/Nimbus/releases/latest/download/install.sh | sh -s -- --yes
# then open a new shell:
nimbus --version
```

This installs to `~/.local/bin` and updates your shell `PATH`. It **warns** if
`bubblewrap` is missing rather than installing it — and the Gateway will not
start without it (`sudo apt install bubblewrap`). The
[AppImage](https://nimbus-agent.dev/user-guide/install/#appimage-linux-alternative)
is the other no-`sudo` route: a portable single file.

### Linux without a desktop

**Headless box** — server, container, SSH session or WSL? `libsecret` also needs
a D-Bus session and an unlocked keyring, which those machines usually lack. Run
`nimbus doctor`; it names which piece is missing. Or keep credentials in one
encrypted file and skip the keyring. Both recipes:
[Headless Linux](https://nimbus-agent.dev/user-guide/install/#headless-linux-no-desktop-session).

> **Signing status:** Windows/macOS installers are currently **unsigned** (no
> certificates yet). You may see a SmartScreen / Gatekeeper warning. Verify the
> download's checksum + GPG signature as your trust anchor until signing lands.
