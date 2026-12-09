#!/usr/bin/env bash
# Phase 9 slice 3c: proves, on a disposable GitHub Actions Linux runner, that the desktop .deb/.rpm
# upgrades a `nimbus-headless` install, refuses a newer one, and that removing it cleans up.
#
# NEVER run this on a developer machine. It installs and removes the real headless and desktop
# packages, starts gateways, and the package scripts it triggers signal Nimbus processes as root.
# It refuses to start unless GITHUB_ACTIONS=true and RUNNER_OS=Linux.
#
#   linux-upgrade-smoke.sh fake-headless --staged-dir <binaries dir> --triple <t> --version 99.0.0 --out <dir>
#   linux-upgrade-smoke.sh deb --desktop <deb> --headless <deb> --fake-newer <deb> --version <V> --cli-version <X>
#   linux-upgrade-smoke.sh rpm --desktop <rpm> --headless <rpm> --fake-newer <rpm> --version <V> --cli-version <X>
#
# V is the desktop package's version (tauri.conf.json), X the version of the CLI staged into it.
# `fake-headless` builds a real `nimbus-headless` deb and rpm at --version from the staged desktop
# sidecars (the "newer headless" of step 6). `deb` runs on the runner itself (AppArmor and the
# userns restriction live in the host kernel); `rpm` runs inside `docker run fedora:42` and skips
# the gateway and sandbox steps (no D-Bus, keyring or user namespaces there).
#
# Steps (each asserts, printing ::error:: and exiting 1 on failure):
#   0. preconditions;  1. install headless, write a data sentinel;  2. (deb) start its gateway;
#   3. install the desktop package: headless is gone, the wrappers, channel and sandbox are the
#      desktop's, the headless gateway was stopped, data survives;  4. (deb) start the desktop
#      gateway, then reinstall the same version: nothing is stopped, the same gateway still runs;
#   5. remove the package: wrappers gone, (deb) step 4's gateway stopped, data survives;
#   6. a newer headless is installed: the desktop package is refused, nothing changes.
#
# rpm (owner ruling 2026-12-08): the desktop rpm declares no relation to nimbus-headless, so in
# step 3 a plain `dnf install` is refused by rpm's file-conflict check (both own the
# /usr/local/bin wrappers) and `dnf swap nimbus-headless <rpm>` is the upgrade. Step 6 asserts the
# plain install is refused, then records (without asserting) what an explicit swap does to the
# newer headless once the desktop %pre refuses: dnf5 runs the erase anyway (a stated bound).
if [ "${GITHUB_ACTIONS:-}" != "true" ] || [ "${RUNNER_OS:-}" != "Linux" ]; then
  echo "linux-upgrade-smoke.sh runs only on a disposable GitHub Actions Linux runner (GITHUB_ACTIONS=true and RUNNER_OS=Linux)" >&2
  exit 2
fi

set -euo pipefail

usage() {
  echo "linux-upgrade-smoke: $*" >&2
  echo "usage: linux-upgrade-smoke.sh fake-headless|deb|rpm [options] (see the header)" >&2
  exit 2
}

fail() {
  echo "::error::linux-upgrade-smoke ($MODE): $*"
  exit 1
}

ok() {
  echo "  ok: $*"
}

step() {
  echo
  echo "== $MODE step $*"
}

MODE="${1:-}"
[ "$#" -gt 0 ] && shift
DESKTOP="" HEADLESS="" FAKE_NEWER="" V="" X="" STAGED_DIR="" TRIPLE="" OUT=""
while [ "$#" -gt 0 ]; do
  [ "$#" -ge 2 ] || usage "$1 needs a value"
  case "$1" in
    --desktop) DESKTOP="$2" ;;
    --headless) HEADLESS="$2" ;;
    --fake-newer) FAKE_NEWER="$2" ;;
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

# ---------------------------------------------------------------------------------------------
# fake-headless: a real nimbus-headless deb + rpm at --version, built from the staged sidecars.
# ---------------------------------------------------------------------------------------------
fake_headless() {
  [ -d "$STAGED_DIR" ] || usage "--staged-dir '$STAGED_DIR' is not a directory"
  [ -n "$TRIPLE" ] || usage "--triple is required"
  [[ "$V" =~ $SEMVER ]] || usage "--version '$V' is not a semver"
  [ -n "$OUT" ] || usage "--out is required"
  local staged bundle
  staged="$(realpath -e -- "$STAGED_DIR")"
  bundle="$(mktemp -d)"
  cp -- "$staged/nimbus-$TRIPLE" "$bundle/nimbus"
  cp -- "$staged/nimbus-gateway-$TRIPLE" "$bundle/nimbus-gateway"
  cp -- "$staged/vec0.so" "$bundle/vec0.so"
  chmod 0755 "$bundle/nimbus" "$bundle/nimbus-gateway"
  mkdir -p -- "$OUT"
  bun "$REPO_ROOT/scripts/package-linux-installers.ts" --bundle "$bundle" --version "$V" \
    --skip-appimage --rpm --sandbox-helper "$staged/nimbus-sandbox-helper-$TRIPLE" \
    --out "$(realpath -e -- "$OUT")"
  rm -rf -- "$bundle"
  ls -la -- "$OUT"
}

if [ "$MODE" = "fake-headless" ]; then
  fake_headless
  exit 0
fi
[ "$MODE" = "deb" ] || [ "$MODE" = "rpm" ] || usage "mode must be fake-headless, deb or rpm, not '$MODE'"

for pair in "--desktop:$DESKTOP" "--headless:$HEADLESS" "--fake-newer:$FAKE_NEWER"; do
  [ -f "${pair#*:}" ] || usage "${pair%%:*} '${pair#*:}' is not a file"
done
# `apt-get install` reads a bare file name without a `/` as a package name.
DESKTOP="$(realpath -e -- "$DESKTOP")"
HEADLESS="$(realpath -e -- "$HEADLESS")"
FAKE_NEWER="$(realpath -e -- "$FAKE_NEWER")"

# `sudo` resets the environment, so the non-interactive settings ride in through `env`.
# NEEDRESTART_MODE=a: needrestart's post-install prompt would otherwise wait on stdin forever.
export DEBIAN_FRONTEND=noninteractive
export NEEDRESTART_MODE=a
SUDO=""
if [ "$(id -u)" -ne 0 ]; then
  SUDO="sudo env DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a"
fi

WRAPPER=/usr/local/bin/nimbus
GATEWAY_WRAPPER=/usr/local/bin/nimbus-gateway
RESOURCE_DIR=/usr/lib/Nimbus
CHANNEL_MARKER="$RESOURCE_DIR/nimbus-channel"
DESKTOP_APP=/usr/bin/nimbus-desktop
DESKTOP_GATEWAY=/usr/bin/nimbus-gateway
HEADLESS_GATEWAY=/usr/lib/nimbus/bin/nimbus-gateway
PROFILE=/etc/apparmor.d/nimbus-bwrap
SENTINEL="$HOME/.local/share/nimbus/smoke-sentinel"
FAKE_VERSION=99.0.0

# Exactly installed: never a prefix match, so nimbus-headless never satisfies a check for nimbus.
pkg_installed() {
  local out
  if [ "$MODE" = "deb" ]; then
    out="$(dpkg-query -W -f='${db:Status-Status}' "$1" 2>/dev/null)" || return 1
    [ "$out" = "installed" ]
  else
    out="$(rpm -q --qf '%{NAME}' "$1" 2>/dev/null)" || return 1
    [ "$out" = "$1" ]
  fi
}

pkg_version() {
  if [ "$MODE" = "deb" ]; then
    dpkg-query -W -f='${Version}' "$1" 2>/dev/null || true
  else
    rpm -q --qf '%{VERSION}' "$1" 2>/dev/null || true
  fi
}

# The package that owns <path> is exactly <package>.
owner_is() {
  local path="$1" pkg="$2" out
  if [ "$MODE" = "deb" ]; then
    out="$(dpkg -S "$path" 2>/dev/null)" || return 1
    case "$pkg" in
      nimbus) grep -q '^nimbus: ' <<<"$out" ;;
      nimbus-headless) grep -q '^nimbus-headless: ' <<<"$out" ;;
      *) return 1 ;;
    esac
  else
    out="$(rpm -qf --qf '%{NAME}\n' "$path" 2>/dev/null)" || return 1
    [ "$out" = "$pkg" ]
  fi
}

# <pid> runs <exe>, or <exe> deleted (as apt leaves a replaced binary).
pid_runs_exe() {
  local target
  target="$(readlink "/proc/$1/exe" 2>/dev/null)" || return 1
  [ "$target" = "$2" ] || [ "$target" = "$2 (deleted)" ]
}

# Pids running <exe> (see pid_runs_exe).
pids_of_exe() {
  local link pid
  for link in /proc/[0-9]*/exe; do
    pid="${link#/proc/}"
    pid="${pid%/exe}"
    if pid_runs_exe "$pid" "$1"; then echo "$pid"; fi
  done
  return 0
}

# How many processes run <exe>.
count_of_exe() {
  pids_of_exe "$1" | wc -l | tr -d ' '
}

# Wait up to 30 s for a process running <exe>.
wait_for_exe() {
  local _
  for _ in $(seq 1 30); do
    [ -n "$(pids_of_exe "$1")" ] && return 0
    sleep 1
  done
  return 1
}

# Print how many processes run <exe> once that count holds across two 1-second polls (up to 15 s);
# fail if it settles at 0. wait_for_exe returns on the first match, and a second process may still
# be starting.
settled_count_of_exe() {
  local prev cur same=0 _
  prev="$(count_of_exe "$1")"
  for _ in $(seq 1 15); do
    sleep 1
    cur="$(count_of_exe "$1")"
    if [ "$cur" = "$prev" ]; then same=$((same + 1)); else same=0; fi
    if [ "$same" -ge 2 ]; then
      [ "$cur" -gt 0 ] || return 1
      echo "$cur"
      return 0
    fi
    prev="$cur"
  done
  return 1
}

show() {
  echo "----- $1 -----"
  printf '%s\n' "$2"
  echo "----- end -----"
}

version_gt() {
  [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | tail -n 1)" = "$1" ]
}

# Run a command that is expected to fail: its output in `out`, its own exit status in `rc`.
refused() {
  if out="$("$@" 2>&1 </dev/null)"; then
    rc=0
  else
    rc=$?
  fi
}

# nimbus-headless <version> is still installed and owns the wrapper, and nimbus is not installed.
assert_headless_intact() {
  pkg_installed nimbus-headless || fail "nimbus-headless is no longer installed ($1)"
  [ "$(pkg_version nimbus-headless)" = "$2" ] || fail "nimbus-headless is no longer $2 ($1)"
  owner_is "$WRAPPER" nimbus-headless || fail "$WRAPPER is no longer owned by nimbus-headless ($1)"
  pkg_installed nimbus && fail "nimbus is installed ($1)"
  ok "nimbus-headless $2 is installed and owns $WRAPPER, and nimbus is not installed ($1)"
}

# ---------------------------------------------------------------------------------------------
step "0: preconditions"
[[ "$V" =~ $SEMVER ]] || fail "--version '$V' is not a semver"
[[ "$X" =~ $SEMVER ]] || fail "--cli-version '$X' is not a semver"
if [ "$MODE" = "deb" ]; then
  h="$(dpkg-deb -f "$HEADLESS" Version)" || fail "cannot read the headless package's version"
  REFUSAL_V="$V"
  if dpkg --compare-versions "$h" gt "$V"; then
    fail "the headless package ($h) is newer than the desktop package ($V), so the upgrade path would not be tested"
  fi
else
  h="$(rpm -qp --qf '%{VERSION}' "$HEADLESS" 2>/dev/null)" || fail "cannot read the headless package's version"
  # rpmVersion (scripts/release/rpm-spec.ts): a prerelease `-` becomes `~`.
  rpmV="${V//-/\~}"
  REFUSAL_V="$rpmV"
  if version_gt "$h" "$rpmV"; then
    fail "the headless package ($h) is newer than the desktop package ($V), so the upgrade path would not be tested"
  fi
fi
ok "headless package $h is not newer than desktop $V"
pkg_installed nimbus && fail "nimbus is already installed"
pkg_installed nimbus-headless && fail "nimbus-headless is already installed"
ok "neither nimbus nor nimbus-headless is installed"

# ---------------------------------------------------------------------------------------------
step "1: install the headless package"
if [ "$MODE" = "deb" ]; then
  $SUDO apt-get install -y "$HEADLESS" </dev/null
else
  $SUDO dnf install -y "$HEADLESS" </dev/null
fi
pkg_installed nimbus-headless || fail "nimbus-headless is not installed after installing it"
ok "nimbus-headless is installed"
out="$(NIMBUS_QUIET=1 "$WRAPPER" --version 2>&1)" || { show "nimbus --version" "$out"; fail "$WRAPPER --version failed"; }
grep -qE "$SEMVER" <<<"$out" || { show "nimbus --version" "$out"; fail "$WRAPPER --version printed no semver"; }
ok "$WRAPPER --version printed a semver"
HAD_PROFILE=false
if [ -e "$PROFILE" ]; then HAD_PROFILE=true; fi
echo "  the headless install left the AppArmor profile: HAD_PROFILE=$HAD_PROFILE"
mkdir -p "$(dirname "$SENTINEL")"
echo "linux-upgrade-smoke" >"$SENTINEL"
ok "wrote the data sentinel"

# ---------------------------------------------------------------------------------------------
if [ "$MODE" = "deb" ]; then
  step "2: start the headless gateway"
  out="$("$WRAPPER" start --no-wizard 2>&1)" || { show "nimbus start" "$out"; fail "the headless nimbus start failed"; }
  wait_for_exe "$HEADLESS_GATEWAY" || { show "nimbus start" "$out"; fail "no process runs $HEADLESS_GATEWAY after nimbus start"; }
  HEADLESS_N="$(settled_count_of_exe "$HEADLESS_GATEWAY")" || fail "the count of $HEADLESS_GATEWAY processes did not settle"
  ok "the headless gateway runs ($HEADLESS_N process(es): $(pids_of_exe "$HEADLESS_GATEWAY" | tr '\n' ' '))"
fi

# ---------------------------------------------------------------------------------------------
step "3: install the desktop package over it"
if [ "$MODE" = "deb" ]; then
  out="$($SUDO apt-get install -y "$DESKTOP" 2>&1 </dev/null)" || { show "install" "$out"; fail "installing the desktop package failed"; }
else
  # No Obsoletes (owner ruling 2026-12-08): rpm's file-conflict check refuses a plain install
  # before the transaction changes anything.
  # shellcheck disable=SC2086 # $SUDO is empty or a command, split on purpose
  refused $SUDO dnf install -y "$DESKTOP"
  show "plain install over headless (exit $rc)" "$out"
  [ "$rc" -ne 0 ] || fail "a plain install of the desktop rpm over headless exited 0"
  grep -qF "conflicts with file from package" <<<"$out" || fail "the plain install was not refused by a file conflict"
  ok "a plain install is refused by the file conflict (exit $rc)"
  assert_headless_intact "after the refused plain install" "$h"
  out="$($SUDO dnf swap -y nimbus-headless "$DESKTOP" 2>&1 </dev/null)" || { show "swap" "$out"; fail "swapping nimbus-headless for the desktop rpm failed"; }
  ok "swapping nimbus-headless for the desktop rpm succeeded"
fi
show "install" "$out"
install_out="$out"
pkg_installed nimbus-headless && fail "nimbus-headless is still installed after the desktop install"
ok "nimbus-headless is gone"
pkg_installed nimbus || fail "nimbus is not installed after the desktop install"
ok "nimbus is installed"
for f in "$WRAPPER" "$GATEWAY_WRAPPER"; do
  owner_is "$f" nimbus || fail "$f is not owned by the nimbus package"
  [ -x "$f" ] || fail "$f is not executable"
  ok "$f is nimbus's and executable"
done
# -ef, not =: Fedora 42 merges sbin into bin, so PATH may name it /usr/local/sbin/nimbus.
[ "$(command -v nimbus)" -ef "$WRAPPER" ] || fail "nimbus on PATH is $(command -v nimbus), not $WRAPPER"
out="$(NIMBUS_QUIET=1 nimbus --version 2>&1)" || { show "nimbus --version" "$out"; fail "nimbus --version failed"; }
grep -qxF "$X" <<<"$out" || { show "nimbus --version" "$out"; fail "nimbus --version is not the staged CLI's $X"; }
ok "nimbus --version is $X"
want_channel=apt
want_hint="Installed via apt"
if [ "$MODE" = "rpm" ]; then
  want_channel=yum
  want_hint="Installed via dnf/yum"
fi
channel="$(cat "$CHANNEL_MARKER" 2>/dev/null || true)"
[ "$channel" = "$want_channel" ] || fail "$CHANNEL_MARKER is '$channel', not '$want_channel'"
ok "$CHANNEL_MARKER is $want_channel"
out="$(NIMBUS_QUIET=1 nimbus update 2>&1)" || true
grep -qF "$want_hint" <<<"$out" || { show "nimbus update" "$out"; fail "nimbus update did not say '$want_hint'"; }
ok "nimbus update reads the channel through the wrapper: $want_hint"
[ -f "$SENTINEL" ] || fail "the data sentinel is gone after the desktop install"
ok "the data sentinel survived"
if [ "$MODE" = "deb" ]; then
  # apt runs dpkg on a pty (Dpkg::Use-Pty), so maintainer-script lines end in \r\n: the
  # whole-line matches below drop the \r first.
  left="$(pids_of_exe "$HEADLESS_GATEWAY")"
  [ -z "$left" ] || fail "the headless gateway still runs after the desktop install (pids $left)"
  grep -qxF "Stopped $HEADLESS_N running Nimbus process(es) from $HEADLESS_GATEWAY." <<<"${install_out//$'\r'/}" || fail "the desktop install did not report stopping the $HEADLESS_N headless gateway process(es)"
  ok "the headless gateway was stopped"
  out="$(nimbus doctor 2>&1)" || true
  grep -qF "[ok] Sandbox: the network forwarder can start here." <<<"$out" || { show "nimbus doctor" "$out"; fail "nimbus doctor could not start the network forwarder after the upgrade"; }
  ok "nimbus doctor starts the network forwarder"
  if [ "$HAD_PROFILE" = "true" ]; then
    [ -e "$PROFILE" ] || fail "$PROFILE is gone after the desktop install"
    ok "$PROFILE is back"
  fi
fi

# ---------------------------------------------------------------------------------------------
step "4: reinstall the same desktop package"
if [ "$MODE" = "deb" ]; then
  # A running desktop gateway across the reinstall: prerm/postrm `upgrade` must not stop it.
  out="$(nimbus start --no-wizard 2>&1)" || { show "nimbus start" "$out"; fail "the desktop nimbus start failed"; }
  wait_for_exe "$DESKTOP_GATEWAY" || { show "nimbus start" "$out"; fail "no process runs $DESKTOP_GATEWAY after nimbus start"; }
  GATEWAY_N="$(settled_count_of_exe "$DESKTOP_GATEWAY")" || fail "the count of $DESKTOP_GATEWAY processes did not settle"
  GATEWAY_PIDS="$(pids_of_exe "$DESKTOP_GATEWAY")"
  ok "nimbus start runs the desktop gateway ($GATEWAY_N process(es): $(tr '\n' ' ' <<<"$GATEWAY_PIDS"))"
  out="$($SUDO apt-get install --reinstall -y "$DESKTOP" 2>&1 </dev/null)" || { show "reinstall" "$out"; fail "reinstalling the desktop package failed"; }
else
  # No gateway in the container (no D-Bus or keyring), so nothing here can show a stop.
  out="$($SUDO dnf reinstall -y "$DESKTOP" 2>&1 </dev/null)" || { show "reinstall" "$out"; fail "reinstalling the desktop package failed"; }
fi
show "reinstall" "$out"
pkg_installed nimbus || fail "nimbus is not installed after the reinstall"
ok "nimbus is still installed"
if [ "$MODE" = "deb" ]; then
  if grep -qF 'Stopped ' <<<"$out"; then fail "the reinstall stopped a Nimbus process"; fi
  ok "the reinstall stopped nothing"
  for pid in $GATEWAY_PIDS; do
    pid_runs_exe "$pid" "$DESKTOP_GATEWAY" || fail "gateway pid $pid no longer runs $DESKTOP_GATEWAY after the reinstall"
  done
  ok "the same desktop gateway process(es) still run after the reinstall"
else
  # Recorded, not proven: %preun/%postun's $1 gating is pinned by linux-packaging.test.ts only.
  echo "  recorded (rpm): no Nimbus process runs in the container, so the reinstall's stop path is not exercised"
fi
# Not a proof that an upgrade keeps the profile: the postinst reinstalls it on every configure, so
# a postrm `upgrade` that deleted it would be undone here. linux-packaging.test.ts's case-arm
# tests pin that postrm `upgrade` leaves it.
if [ "$HAD_PROFILE" = "true" ]; then
  [ -e "$PROFILE" ] || fail "$PROFILE is gone after the reinstall"
  ok "$PROFILE is present after the reinstall"
fi

# ---------------------------------------------------------------------------------------------
step "5: remove the desktop package"
if [ "$MODE" = "deb" ]; then
  # Step 4's gateway, still running from the replaced (deleted) binary.
  out="$($SUDO apt-get remove -y nimbus 2>&1 </dev/null)" || { show "remove" "$out"; fail "removing nimbus failed"; }
else
  out="$($SUDO dnf remove -y nimbus 2>&1 </dev/null)" || { show "remove" "$out"; fail "removing nimbus failed"; }
fi
show "remove" "$out"
for p in "$WRAPPER" "$GATEWAY_WRAPPER" "$DESKTOP_APP" "$RESOURCE_DIR"; do
  [ ! -e "$p" ] || fail "$p is still there after removing nimbus"
done
ok "the wrappers, the app and $RESOURCE_DIR are gone"
[ -f "$SENTINEL" ] || fail "the data sentinel is gone after removing nimbus"
ok "the data sentinel survived"
if [ "$MODE" = "deb" ]; then
  left="$(pids_of_exe "$DESKTOP_GATEWAY")"
  [ -z "$left" ] || fail "the desktop gateway still runs after removing nimbus (pids $left)"
  grep -qxF "Stopped $GATEWAY_N running Nimbus process(es) from $DESKTOP_GATEWAY." <<<"${out//$'\r'/}" || fail "removing nimbus did not report stopping the $GATEWAY_N desktop gateway process(es)"
  ok "the desktop gateway was stopped"
  if [ "$HAD_PROFILE" = "true" ]; then
    [ ! -e "$PROFILE" ] || fail "$PROFILE is still there after removing nimbus"
    ok "$PROFILE was removed"
  fi
fi

# ---------------------------------------------------------------------------------------------
step "6: a newer headless install refuses the desktop package"
if [ "$MODE" = "deb" ]; then
  $SUDO apt-get install -y "$FAKE_NEWER" </dev/null
else
  $SUDO dnf install -y "$FAKE_NEWER" </dev/null
fi
[ "$(pkg_version nimbus-headless)" = "$FAKE_VERSION" ] || fail "nimbus-headless $FAKE_VERSION did not install"
ok "nimbus-headless $FAKE_VERSION is installed"
if [ "$MODE" = "deb" ]; then
  # The versioned Conflicts/Replaces do not reach 99.0.0, so the desktop preinst refuses.
  # shellcheck disable=SC2086 # $SUDO is empty or a command, split on purpose
  refused $SUDO apt-get install -y "$DESKTOP"
  show "refused install (exit $rc)" "$out"
  [ "$rc" -ne 0 ] || fail "the desktop install over a newer headless exited 0"
  ok "the desktop install exited $rc"
  grep -qF "A newer Nimbus (99.0.0) is installed. This package is ${REFUSAL_V};" <<<"$out" || fail "the refusal did not print the newer-headless message"
  ok "the refusal names both versions"
  assert_headless_intact "after the refused install" "$FAKE_VERSION"
else
  # A plain install never reaches the scriptlets: the file conflict refuses it first.
  # shellcheck disable=SC2086 # $SUDO is empty or a command, split on purpose
  refused $SUDO dnf install -y "$DESKTOP"
  show "refused plain install (exit $rc)" "$out"
  [ "$rc" -ne 0 ] || fail "a plain install of the desktop rpm over a newer headless exited 0"
  grep -qF "conflicts with file from package" <<<"$out" || fail "the plain install was not refused by a file conflict"
  ok "a plain install is refused by the file conflict (exit $rc)"
  assert_headless_intact "after the refused plain install" "$FAKE_VERSION"
  # An explicit swap reaches the desktop %pre, which must refuse. What dnf5 then does with the
  # erase half of the swap is recorded, not asserted: a stated bound (owner ruling 2026-12-08).
  # shellcheck disable=SC2086 # $SUDO is empty or a command, split on purpose
  refused $SUDO dnf swap -y nimbus-headless "$DESKTOP"
  show "refused swap (exit $rc)" "$out"
  [ "$rc" -ne 0 ] || fail "swapping an older desktop rpm over a newer headless exited 0"
  grep -qF "A newer Nimbus (99.0.0) is installed. This package is ${REFUSAL_V};" <<<"$out" || fail "the swap's %pre refusal did not print the newer-headless message"
  ok "the desktop %pre refuses the swap with both versions (exit $rc)"
  pkg_installed nimbus && fail "nimbus is installed after the refused swap"
  if pkg_installed nimbus-headless && [ "$(pkg_version nimbus-headless)" = "$FAKE_VERSION" ]; then
    echo "::notice::linux-upgrade-smoke (rpm): after the refused swap, nimbus-headless $FAKE_VERSION is still installed"
  else
    echo "::notice::linux-upgrade-smoke (rpm): after the refused swap, dnf erased nimbus-headless $FAKE_VERSION anyway (stated bound)"
  fi
fi

echo
echo "linux-upgrade-smoke ($MODE): every step passed"
