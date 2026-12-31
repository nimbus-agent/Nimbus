#!/usr/bin/env bash
# Phase 9 slice 3d: proves, on a disposable GitHub Actions macOS runner, that the desktop app's
# first launch takes over a headless install (the .pkg, then the install.sh layout), refuses a
# newer one, and that the headless installers refuse to go over the app.
#
# NEVER run this on a developer machine. It installs real .pkgs into the user's home, mounts a disk
# image, copies the app into /Applications, starts gateways and lets the app stop them.
# It refuses to start unless GITHUB_ACTIONS=true and RUNNER_OS=macOS.
#
#   macos-upgrade-smoke.sh fake-pkg --staged-dir <binaries dir> --triple <t> --version 99.0.0 --out <dir>
#   macos-upgrade-smoke.sh run --app <bundle/macos/Nimbus.app> --dmg <bundle/dmg/x.dmg> --headless-pkg <pkg> --headless-tar <tar.gz> --headless-version <H> --fake-newer-pkg <pkg> --version <V> --cli-version <X>
#
# V is the app's version (tauri.conf.json), X the version of the CLI staged into it, H the release
# the headless assets came from (without the v). `fake-pkg` builds a real headless .pkg at
# --version from the staged sidecars with THIS ref's package-macos-installer.sh, so it carries
# the slice-3d preinstall (the "newer headless" of steps 5 and 6).
#
# The app is launched directly (`<bundle>/Contents/MacOS/<CFBundleExecutable> &`, never `open`)
# and killed between steps. A dialog it shows is never clicked: every decision is logged to
# cli-link.log first, and the smoke asserts the log and the file system (R-SMOKE).
#
# Steps (each asserts, printing ::error:: and exiting 1 on failure):
#   0. preconditions;  1. from the disk image: no links, no login item, the move dialog;
#   2. over the .pkg: its gateway stopped, links into /Applications/Nimbus.app, payload and receipt
#      gone, one PATH block, the CLI, channel and bundled SQLite work;  3. the same app again:
#      nothing changes, and a SIGKILLed gateway is restarted by the supervisor (slice 6);  4. over the install.sh layout: relinked, the extras gone;
#   5. install.sh and the .pkg refuse to go over the app;  6. a newer headless: the app refuses.
if [ "${GITHUB_ACTIONS:-}" != "true" ] || [ "${RUNNER_OS:-}" != "macOS" ]; then
  echo "macos-upgrade-smoke.sh runs only on a disposable GitHub Actions macOS runner (GITHUB_ACTIONS=true and RUNNER_OS=macOS)" >&2
  exit 2
fi

set -euo pipefail

usage() {
  echo "macos-upgrade-smoke: $*" >&2
  echo "usage: macos-upgrade-smoke.sh fake-pkg|run [options] (see the header)" >&2
  exit 2
}

MODE="${1:-}"
[ "$#" -gt 0 ] && shift
APP="" DMG="" HEADLESS_PKG="" HEADLESS_TAR="" H="" FAKE_NEWER_PKG="" V="" X=""
STAGED_DIR="" TRIPLE="" OUT=""
while [ "$#" -gt 0 ]; do
  [ "$#" -ge 2 ] || usage "$1 needs a value"
  case "$1" in
    --app) APP="$2" ;;
    --dmg) DMG="$2" ;;
    --headless-pkg) HEADLESS_PKG="$2" ;;
    --headless-tar) HEADLESS_TAR="$2" ;;
    --headless-version) H="$2" ;;
    --fake-newer-pkg) FAKE_NEWER_PKG="$2" ;;
    --version) V="$2" ;;
    --cli-version) X="$2" ;;
    --staged-dir) STAGED_DIR="$2" ;;
    --triple) TRIPLE="$2" ;;
    --out) OUT="$2" ;;
    *) usage "unknown option $1" ;;
  esac
  shift 2
done

SEMVER='^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=scripts/desktop/macos-upgrade-smoke-lib.sh
. "$REPO_ROOT/scripts/desktop/macos-upgrade-smoke-lib.sh"

# ---------------------------------------------------------------------------------------------
# fake-pkg: a real headless .pkg at --version, built from the staged sidecars.
# ---------------------------------------------------------------------------------------------
fake_pkg() {
  [ -d "$STAGED_DIR" ] || usage "--staged-dir '$STAGED_DIR' is not a directory"
  [ -n "$TRIPLE" ] || usage "--triple is required"
  [[ "$V" =~ $SEMVER ]] || usage "--version '$V' is not a semver"
  [ -n "$OUT" ] || usage "--out is required"
  local bin
  bin="$(mktemp -d)"
  cp -- "$STAGED_DIR/nimbus-$TRIPLE" "$bin/nimbus"
  cp -- "$STAGED_DIR/nimbus-gateway-$TRIPLE" "$bin/nimbus-gateway"
  cp -- "$STAGED_DIR/vec0.dylib" "$bin/vec0.dylib"
  cp -- "$STAGED_DIR/libsqlite3.dylib" "$bin/libsqlite3.dylib"
  chmod 0755 "$bin/nimbus" "$bin/nimbus-gateway"
  mkdir -p -- "$OUT"
  bash "$REPO_ROOT/scripts/package-macos-installer.sh" --bin-dir "$bin" --version "$V" \
    --out "$OUT/nimbus-headless-fake-$V.pkg"
  rm -rf -- "$bin"
  ls -la -- "$OUT"
}

if [ "$MODE" = "fake-pkg" ]; then
  fake_pkg
  exit 0
fi
[ "$MODE" = "run" ] || usage "mode must be fake-pkg or run, not '$MODE'"

[ -d "$APP" ] || usage "--app '$APP' is not a directory"
for pair in "--dmg:$DMG" "--headless-pkg:$HEADLESS_PKG" "--headless-tar:$HEADLESS_TAR" "--fake-newer-pkg:$FAKE_NEWER_PKG"; do
  [ -f "${pair#*:}" ] || usage "${pair%%:*} '${pair#*:}' is not a file"
done
abs() {
  (cd "$(dirname -- "$1")" && printf '%s/%s' "$(pwd -P)" "$(basename -- "$1")")
}
APP="$(abs "$APP")"
DMG="$(abs "$DMG")"
HEADLESS_PKG="$(abs "$HEADLESS_PKG")"
HEADLESS_TAR="$(abs "$HEADLESS_TAR")"
FAKE_NEWER_PKG="$(abs "$FAKE_NEWER_PKG")"
EXE="$(defaults read "$APP/Contents/Info" CFBundleExecutable)" || fail "cannot read $APP's CFBundleExecutable"
PARKED_APP="$RUNNER_TEMP/Nimbus.app"
FAKE_VERSION=99.0.0
# An owner-entered key no connector reads, so doctor's remedy for it is `nimbus vault set <key>`.
SEEDED_KEY=http_api.deployment_token
REVERSE_REFUSAL="The Nimbus desktop app is installed and already includes the nimbus CLI. Uninstall the desktop app first if you want a CLI-only install."
# setup-nimbus-ci exports the build tree's libsqlite3.dylib for the whole job. A user has no such
# variable, so step 2's doctor line must be satisfied by the bundle's own Frameworks copy.
unset NIMBUS_SQLITE_PATH
trap 'if [ -n "$APP_PID" ]; then kill -9 "$APP_PID" 2>/dev/null || true; fi' EXIT

# R-REALPATH: doctor's Vector search line is the running gateway's own report, so it needs the
# supervisor's gateway READY (gateway.json is written only then), not just its process. Asked
# for up to 120 s; when it never answers, gateway_diagnostics says why (run 48108016791 saw a
# bundled gateway process but no gateway.json for 120 s).
check_doctor() {
  local out="" _
  for _ in $(seq 1 60); do
    out="$("$LOCAL_BIN/nimbus" doctor 2>&1 </dev/null)" || true
    grep -qF "Vector search:" <<<"$out" && break
    sleep 2
  done
  show "nimbus doctor" "$out"
  if ! grep -qF "[ok] Vector search: sqlite-vec loaded" <<<"$out"; then
    gateway_diagnostics
    fail "nimbus doctor did not load sqlite-vec"
  fi
  grep -qF "Nimbus.app/Contents/Frameworks/libsqlite3.dylib" <<<"$out" || fail "nimbus doctor did not use the bundle's libsqlite3.dylib (R-REALPATH)"
  ok "R-REALPATH: the bundled gateway loads the bundle's SQLite and sqlite-vec"
  # R-VAULT: macOS gives a keychain item only to the build that stored it (cdhash partition, until
  # Developer ID signing). A tag's own .pkg (release-desktop.yml) carries the very gateway the app
  # bundles, so the item stays readable and doctor must not report it.
  if [ "$SAME_GATEWAY_BUILD" = yes ]; then
    grep -qF "[fail] Vault:" <<<"$out" && fail "nimbus doctor reported the secret unreadable, but the app bundles the headless build's own gateway (R-VAULT)"
    # No Vault line alone would also pass for a key the takeover lost: the boot sweep probes only
    # the listed keys. So the key must still be listed (names only, never a value).
    local keys
    keys="$("$LOCAL_BIN/nimbus" vault list "$SEEDED_KEY" 2>&1 </dev/null)" || true
    grep -qxF "$SEEDED_KEY" <<<"$keys" || { show "nimbus vault list $SEEDED_KEY" "$keys"; fail "the bundled gateway no longer lists $SEEDED_KEY (R-VAULT)"; }
    ok "R-VAULT: the app bundles the headless build's gateway (one cdhash); $SEEDED_KEY is still listed and the boot sweep found it readable"
    return 0
  fi
  # A PR's app is a different build: macOS refuses it the item. It must still start (the doctor
  # line above is its answer) and name the key to re-enter, never print or lose it silently.
  grep -qF "[fail] Vault:" <<<"$out" || fail "nimbus doctor did not report the headless build's unreadable secret (R-VAULT)"
  grep -qF "nimbus vault set $SEEDED_KEY" <<<"$out" || fail "nimbus doctor did not name $SEEDED_KEY to re-enter (R-VAULT)"
  ok "R-VAULT: the bundled gateway started over the headless build's keychain items and names $SEEDED_KEY"
}

# ---------------------------------------------------------------------------------------------
step "0: preconditions"
[[ "$V" =~ $SEMVER ]] || fail "--version '$V' is not a semver"
[[ "$X" =~ $SEMVER ]] || fail "--cli-version '$X' is not a semver"
[[ "$H" =~ $SEMVER ]] || fail "--headless-version '$H' is not a semver"
if core_newer "$H" "$V"; then
  fail "the headless package ($H) is newer than the desktop app ($V), so the upgrade path would not be tested"
fi
ok "headless $H is not newer than the app $V (CLI $X, executable $EXE)"
[ -e "$LOCAL_BIN/nimbus" ] || [ -L "$LOCAL_BIN/nimbus" ] && fail "$LOCAL_BIN/nimbus already exists"
receipt_anywhere && fail "a $RECEIPT_ID receipt already exists"
[ -z "$(nimbus_processes)" ] || fail "a Nimbus process already runs: $(nimbus_processes | tr '\n' ' ')"
[ -e "$INSTALLED_APP" ] && fail "$INSTALLED_APP already exists"
[ -e "$PARKED_APP" ] && fail "$PARKED_APP already exists"
[ -e "$AUTOSTART_MARKER" ] && fail "$AUTOSTART_MARKER already exists"
ok "no headless install, no receipt, no Nimbus process, no installed app"
AGENTS_BEFORE="$(ls -1 "$LAUNCH_AGENTS" 2>/dev/null || true)"
show "$LAUNCH_AGENTS before" "$AGENTS_BEFORE"
echo "  rc files before (name:PATH markers): $(rc_markers); SHELL=${SHELL:-<unset>}"
RC_EXISTING_0="$(existing_rc_files)"
prepare_keychain

# ---------------------------------------------------------------------------------------------
step "1: launch from the disk image"
mount_out="$(hdiutil attach -nobrowse -readonly "$DMG")" || fail "hdiutil attach failed"
MOUNT="$(printf '%s\n' "$mount_out" | awk -F'\t' '$NF ~ /^\/Volumes\// { m = $NF } END { print m }')"
MOUNT="${MOUNT%"${MOUNT##*[![:space:]]}"}"
[ -d "$MOUNT/Nimbus.app" ] || { show "hdiutil attach" "$mount_out"; fail "no Nimbus.app at the mount point '$MOUNT'"; }
ok "mounted at $MOUNT"
launch "$MOUNT/Nimbus.app"
wait_log "cli-link: not installed (disk-image)" 90
ok "R-LOG: cli-link.log is $LOG"
# The Q1 dialog is open now and is never clicked; the outcome (and the login item) waits on it.
sleep 5
[ -e "$LOCAL_BIN/nimbus" ] || [ -L "$LOCAL_BIN/nimbus" ] && fail "$LOCAL_BIN/nimbus exists after a launch from the disk image"
[ -e "$AUTOSTART_MARKER" ] && fail "the login item was set up for a launch from the disk image ($AUTOSTART_MARKER)"
agents="$(new_launch_agents_naming_nimbus)"
[ -z "$agents" ] || fail "a LaunchAgent naming Nimbus appeared: $agents"
[ -z "$(gateway_pids)" ] || fail "a gateway started behind the move dialog: $(nimbus_processes | tr '\n' ' ')"
ok "no link, no login item, no gateway while the move dialog is open"
kill_app
detach_dmg "$MOUNT"

# ---------------------------------------------------------------------------------------------
step "2: launch over the headless .pkg"
# Before the app is in /Applications: a tag's own .pkg (release-desktop.yml) carries the slice-3d
# preinstall, which refuses to install over the app.
out="$(installer -pkg "$HEADLESS_PKG" -target CurrentUserHomeDirectory 2>&1)" || { show "installer" "$out"; fail "installing $HEADLESS_PKG failed"; }
ok "installed $HEADLESS_PKG"
on_home=no on_root=no
receipt_on_home && on_home=yes
receipt_on_root && on_root=yes
echo "::notice::R-RECEIPT: after installer -target CurrentUserHomeDirectory, $RECEIPT_ID is on the home volume: $on_home; on /: $on_root"
receipt_anywhere || fail "pkgutil lists no $RECEIPT_ID receipt on either volume after the install"
grep -qF "NIMBUS_DISTRIBUTION_CHANNEL=pkg" "$LOCAL_BIN/nimbus" || fail "$LOCAL_BIN/nimbus is not the .pkg's wrapper"
mkdir -p "$(dirname "$SENTINEL")"
echo "macos-upgrade-smoke" >"$SENTINEL"
ok "wrote the data sentinel"
ditto "$APP" "$INSTALLED_APP"
ok "copied the app to $INSTALLED_APP"
cdhash_of() { codesign -dvvv "$1" 2>&1 | sed -n 's/^CDHash=//p' | head -n 1; }
headless_cdhash="$(cdhash_of "$HEADLESS_GATEWAY")"
bundle_cdhash="$(cdhash_of "$BUNDLE_GATEWAY")"
[ -n "$headless_cdhash" ] && [ -n "$bundle_cdhash" ] || fail "cannot read the gateways' cdhashes (headless '$headless_cdhash', bundle '$bundle_cdhash')"
SAME_GATEWAY_BUILD=no
[ "$headless_cdhash" = "$bundle_cdhash" ] && SAME_GATEWAY_BUILD=yes
echo "::notice::R-VAULT: headless gateway cdhash $headless_cdhash, bundled $bundle_cdhash (same build: $SAME_GATEWAY_BUILD)"
out="$("$LOCAL_BIN/nimbus" start --no-wizard 2>&1)" || { show "nimbus start" "$out"; fail "the headless nimbus start failed"; }
wait_for_comm "$HEADLESS_GATEWAY" 60 || { show "nimbus start" "$out"; show "processes" "$(nimbus_processes)"; fail "no process has comm $HEADLESS_GATEWAY after nimbus start"; }
HEADLESS_N="$(settled_count_of_comm "$HEADLESS_GATEWAY")" || fail "the count of $HEADLESS_GATEWAY processes did not settle"
ok "the headless gateway runs ($HEADLESS_N process(es))"
# R-VAULT: an owner secret the headless build stores. `vault.set` is HITL-gated (I2); the scripted
# consent file answers that one prompt, as install-smoke.yml does. The value goes in on stdin.
printf '%s\n' '{"approved":true,"note":"macos-upgrade-smoke"}' >"$RUNNER_TEMP/consent.jsonl"
out="$(printf '%s\n' "macos-upgrade-smoke-not-a-secret" | NIMBUS_SCRIPT_CONSENT_SOURCE="$RUNNER_TEMP/consent.jsonl" "$LOCAL_BIN/nimbus" vault set "$SEEDED_KEY" 2>&1)" || { show "nimbus vault set" "$out"; fail "the headless build could not store $SEEDED_KEY"; }
ok "the headless build stored $SEEDED_KEY"
launch "$INSTALLED_APP"
wait_log "cli-link: linked" 120
wait_log "cli-link: receipt dev.nimbus.headless " 60
echo "::notice::R-RECEIPT: $(grep -F "cli-link: receipt dev.nimbus.headless " "$LOG" | tail -n 1)"
wait_for_comm "$BUNDLE_GATEWAY" 120 || { show "processes" "$(nimbus_processes)"; fail "the supervisor started no $BUNDLE_GATEWAY within 120 s"; }
ok "the supervisor runs the bundled gateway"
assert_links_into "after the first launch over the .pkg"
[ ! -e "$PKG_ROOT" ] || fail "$PKG_ROOT is still there: $(find "$PKG_ROOT" | tr '\n' ' ')"
[ ! -e "$LOCAL_BIN/uninstall-nimbus" ] || fail "$LOCAL_BIN/uninstall-nimbus is still there"
ok "the .pkg payload and its uninstaller are gone"
receipt_anywhere && fail "the $RECEIPT_ID receipt is still listed (home: $(receipt_on_home && echo yes || echo no))"
ok "the receipt is on neither volume"
log_has "cli-link: Stopped $HEADLESS_N running Nimbus process(es) from $HEADLESS_GATEWAY." || fail "cli-link.log does not say it stopped the $HEADLESS_N headless gateway process(es)"
[ -z "$(pids_of_comm "$HEADLESS_GATEWAY")" ] || fail "the headless gateway still runs"
ok "the headless gateway was stopped"
# The blocks here are the .pkg postinstall's (run by `installer` from this shell); the app adds
# none, because an rc file already holds the marker (R-PATH).
defer_check check_path_blocks "${SHELL:-}" "$RC_EXISTING_0"
[ "$(log_count "PATH block added")" = "0" ] || fail "the app added a PATH block although an rc file already held one"
[ -f "$SENTINEL" ] || fail "the data sentinel is gone"
ok "the data sentinel survived"
out="$(NIMBUS_QUIET=1 "$LOCAL_BIN/nimbus" --version 2>&1)" || { show "nimbus --version" "$out"; fail "nimbus --version failed"; }
grep -qxF "$X" <<<"$out" || { show "nimbus --version" "$out"; fail "nimbus --version is not the staged CLI's $X"; }
ok "nimbus --version is $X"
# Only the desktop channel names a "latest:" version here without asking a gateway; --check installs
# nothing. The update itself is scripts/desktop/update-e2e.sh's.
out="$("$LOCAL_BIN/nimbus" update --check 2>&1 </dev/null)" || true
grep -qF "current: $X" <<<"$out" && grep -q "^latest: " <<<"$out" || { show "nimbus update --check" "$out"; fail "nimbus update --check does not name both versions"; }
ok "nimbus update reads the desktop channel"
defer_check check_doctor
[ -e "$AUTOSTART_MARKER" ] || fail "the installed app did not set up its login item ($AUTOSTART_MARKER)"
ok "the installed app set up its login item: $(new_launch_agents_naming_nimbus | tr '\n' ' ')"
quit_app

# ---------------------------------------------------------------------------------------------
step "3: launch the same app again"
ino_nimbus="$(stat -f %i "$LOCAL_BIN/nimbus")"
ino_gateway="$(stat -f %i "$LOCAL_BIN/nimbus-gateway")"
stopped_before="$(log_count "Stopped ")"
up_before="$(log_count "cli-link: up to date")"
launch "$INSTALLED_APP"
wait_log "cli-link: up to date" 90 $((up_before + 1))
wait_for_comm "$BUNDLE_GATEWAY" 120 || fail "the supervisor started no $BUNDLE_GATEWAY within 120 s"
[ "$(stat -f %i "$LOCAL_BIN/nimbus")" = "$ino_nimbus" ] || fail "$LOCAL_BIN/nimbus was replaced"
[ "$(stat -f %i "$LOCAL_BIN/nimbus-gateway")" = "$ino_gateway" ] || fail "$LOCAL_BIN/nimbus-gateway was replaced"
[ "$(log_count "Stopped ")" = "$stopped_before" ] || fail "the relaunch stopped a process"
ok "the links are the same files, and nothing was stopped"
# Crash restart (Phase 9 slice 6): a hard-killed gateway is started again by the supervisor. The
# kill waits for a READY gateway, then 12 s more for the app's bridge to reach it (its longest
# reconnect delay is 10 s, gateway_bridge.rs): a gateway killed while the supervisor is still
# starting or connecting to it tests the start retry or the connect timeout instead.
wait_gateway_ready 120 || { gateway_diagnostics; fail "the bundled gateway never became ready"; }
settled_count_of_comm "$BUNDLE_GATEWAY" >/dev/null || fail "the count of $BUNDLE_GATEWAY processes did not settle"
sleep 12
killed="$(pids_of_comm "$BUNDLE_GATEWAY" | paste -sd ' ' -)"
[ -n "$killed" ] || { show "processes" "$(nimbus_processes)"; fail "no $BUNDLE_GATEWAY runs to kill"; }
# shellcheck disable=SC2086 # one pid per word
kill -KILL $killed || fail "kill -KILL $killed failed"
ok "killed the bundled gateway (pid(s) $killed) with SIGKILL"
restarted=""
for _ in $(seq 1 120); do
  restarted="$(pids_of_comm "$BUNDLE_GATEWAY" | grep -vxF -f <(tr ' ' '\n' <<<"$killed") | paste -sd ' ' - || true)"
  [ -n "$restarted" ] && break
  sleep 1
done
[ -n "$restarted" ] || { show "processes" "$(nimbus_processes)"; fail "the supervisor started no new $BUNDLE_GATEWAY within 120 s of the kill"; }
wait_gateway_ready 120 || { gateway_diagnostics; fail "the restarted gateway (pid(s) $restarted) never became ready"; }
! pid_gone "$APP_PID" || fail "the app (pid $APP_PID) exited after its gateway was killed"
ok "the supervisor restarted the gateway (pid(s) $restarted) and it answers; the app still runs"
quit_app

# ---------------------------------------------------------------------------------------------
step "4: launch over the install.sh layout"
rm -f "$LOCAL_BIN/nimbus" "$LOCAL_BIN/nimbus-gateway"
# The branch install.sh refuses while the app is in /Applications (R-REVERSE).
mv "$INSTALLED_APP" "$PARKED_APP"
TAR_DIR="$(mktemp -d)"
tar -xzf "$HEADLESS_TAR" -C "$TAR_DIR"
cp "$REPO_ROOT/scripts/install/unix/install.sh" "$TAR_DIR/install.sh"
out="$(cd "$TAR_DIR" && sh install.sh --yes 2>&1 </dev/null)" || { show "install.sh" "$out"; fail "install.sh --yes failed"; }
if [ -L "$LOCAL_BIN/nimbus" ] || [ ! -f "$LOCAL_BIN/nimbus" ]; then
  fail "$LOCAL_BIN/nimbus is not a regular file after install.sh"
fi
[ -f "$LOCAL_BIN/vec0.dylib" ] || fail "install.sh put no vec0.dylib in $LOCAL_BIN"
ok "install.sh installed its binaries and sidecars into $LOCAL_BIN"
mv "$PARKED_APP" "$INSTALLED_APP"
# The app's own PATH write, for a zsh user (the runner's shell is bash): with no block in any rc
# file, a launch that links writes one to rc_targets(existing, /bin/zsh), .zshrc first.
strip_path_blocks
rc_before="$(existing_rc_files)"
LAUNCH_SHELL=/bin/zsh
launch "$INSTALLED_APP"
LAUNCH_SHELL=""
wait_log "cli-link: linked" 120 2
wait_for_comm "$BUNDLE_GATEWAY" 120 || fail "the supervisor started no $BUNDLE_GATEWAY within 120 s"
assert_links_into "after the launch over install.sh"
[ ! -e "$LOCAL_BIN/vec0.dylib" ] || fail "$LOCAL_BIN/vec0.dylib is still there"
[ ! -e "$LOCAL_BIN/libsqlite3.dylib" ] || fail "$LOCAL_BIN/libsqlite3.dylib is still there"
ok "install.sh's sidecars are gone"
log_has "cli-link: PATH block added to ${LOCAL_BIN%/.local/bin}/.zshrc" || fail "the app did not log a PATH block added to .zshrc for SHELL=/bin/zsh"
defer_check check_path_blocks /bin/zsh "$rc_before"
quit_app

# ---------------------------------------------------------------------------------------------
step "5: the headless installers refuse to go over the app"
sum_before="$(app_cli_sum)"
link_before="$(readlink "$LOCAL_BIN/nimbus") $(readlink "$LOCAL_BIN/nimbus-gateway")"
refused sh "$TAR_DIR/install.sh" --yes
show "install.sh over the app (exit $rc)" "$out"
[ "$rc" -ne 0 ] || fail "install.sh over the app exited 0"
grep -qF "$REVERSE_REFUSAL" <<<"$out" || fail "install.sh did not print the reverse refusal"
ok "install.sh refuses (exit $rc)"
lines_before="$(wc -l </var/log/install.log | tr -d ' ')"
# The branch-built .pkg: the release .pkg in step 2 may predate the preinstall (review C3).
refused installer -pkg "$FAKE_NEWER_PKG" -target CurrentUserHomeDirectory
show "installer over the app (exit $rc)" "$out"
[ "$rc" -ne 0 ] || fail "the .pkg installed over the app (exit 0): R-REVERSE's preinstall did not refuse"
sleep 2
install_log="$(tail -n +"$((lines_before + 1))" /var/log/install.log)"
grep -qF "$REVERSE_REFUSAL" <<<"$install_log" || { show "install.log" "$install_log"; fail "install.log has no reverse refusal"; }
grep -qF "Found: $LOCAL_BIN/nimbus" <<<"$install_log" || { show "install.log" "$install_log"; fail "the preinstall did not find the link under the user's HOME"; }
ok "the .pkg refuses (exit $rc); its preinstall found $LOCAL_BIN/nimbus"
[ "$(readlink "$LOCAL_BIN/nimbus") $(readlink "$LOCAL_BIN/nimbus-gateway")" = "$link_before" ] || fail "the links changed"
[ "$(app_cli_sum)" = "$sum_before" ] || fail "$INSTALLED_APP/Contents/MacOS/nimbus changed"
receipt_anywhere && fail "the refused .pkg left a $RECEIPT_ID receipt"
ok "the links, the bundle's CLI and the receipts are unchanged"

# ---------------------------------------------------------------------------------------------
step "6: a newer headless install"
rm -f "$LOCAL_BIN/nimbus" "$LOCAL_BIN/nimbus-gateway"
mv "$INSTALLED_APP" "$PARKED_APP"
out="$(installer -pkg "$FAKE_NEWER_PKG" -target CurrentUserHomeDirectory 2>&1)" || { show "installer" "$out"; fail "installing $FAKE_NEWER_PKG without the app failed"; }
receipt_anywhere || fail "no $RECEIPT_ID receipt after installing $FAKE_VERSION"
mv "$PARKED_APP" "$INSTALLED_APP"
ok "headless $FAKE_VERSION is installed, and the app is back"
launch "$INSTALLED_APP"
wait_log "cli-link: refused: A newer Nimbus (99.0.0) is installed. This app is $V;" 90
sleep 5
grep -qF "NIMBUS_DISTRIBUTION_CHANNEL=pkg" "$LOCAL_BIN/nimbus" || fail "$LOCAL_BIN/nimbus is no longer the .pkg's wrapper"
receipt_anywhere || fail "the $RECEIPT_ID receipt is gone"
[ -z "$(pids_of_comm "$BUNDLE_GATEWAY")" ] || fail "the app started its gateway after refusing"
ok "nothing changed: the wrapper and the receipt stay, and no bundled gateway runs"
kill_app

echo
finish_deferred
echo "macos-upgrade-smoke: every step passed"
