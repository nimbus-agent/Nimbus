#!/usr/bin/env bash
# Proves `nimbus update` in a desktop install end to end, on a disposable GitHub Actions runner: an
# app built from this ref with an old version number installs the latest PUBLISHED release when the
# terminal asks for it, first with the app closed, then with it open.
#
#   update-e2e.sh --artifact <setup.exe | Nimbus.app | Nimbus.AppImage> --old <x.y.z> --new <x.y.z>
#
# NEVER run this on a developer machine: it installs and removes Nimbus and deletes its data. It
# refuses to start unless GITHUB_ACTIONS=true.
set -euo pipefail

if [ "${GITHUB_ACTIONS:-}" != "true" ]; then
  echo "update-e2e.sh refuses to run: it needs a disposable GitHub Actions runner (GITHUB_ACTIONS=true), because it installs Nimbus and deletes its data." >&2
  exit 2
fi

ARTIFACT="" OLD="" NEW=""
while [ "$#" -ge 2 ]; do
  case "$1" in
    --artifact) ARTIFACT="$2" ;;
    --old) OLD="$2" ;;
    --new) NEW="$2" ;;
    *) echo "update-e2e: unknown option $1" >&2; exit 2 ;;
  esac
  shift 2
done
[ -e "$ARTIFACT" ] || { echo "update-e2e: --artifact '$ARTIFACT' does not exist" >&2; exit 2; }
[ -n "$OLD" ] && [ -n "$NEW" ] || { echo "update-e2e: --old and --new are required" >&2; exit 2; }
# setup-nimbus-ci exports the build tree's SQLite for the whole job; a user has no such variable.
unset NIMBUS_SQLITE_PATH
export NIMBUS_QUIET=1

ok() { echo "  ok: $1"; }
fail() {
  echo "::error::update-e2e: $1"
  diagnostics || true
  exit 1
}

case "${RUNNER_OS:-}" in
  Windows)
    APP_DIR="$(cygpath -u "$LOCALAPPDATA")/Programs/Nimbus"
    DATA_DIRS=("$(cygpath -u "$LOCALAPPDATA")/Nimbus" "$(cygpath -u "$APPDATA")/Nimbus")
    nimbus() { "$APP_DIR/nimbus.exe" "$@"; }
    app_runs() { tasklist //FI "IMAGENAME eq nimbus-desktop.exe" | grep -qi nimbus-desktop; }
    install_old() { MSYS_NO_PATHCONV=1 "$ARTIFACT" /S; }
    start_app() { powershell -NoProfile -Command "Start-Process -FilePath '$(cygpath -w "$APP_DIR/nimbus-desktop.exe")' -ArgumentList '--hidden'"; }
    # What the installer writes after its files. Asking the command itself would be in its way: a
    # nimbus.exe that runs cannot be replaced, and the installer then waits for an answer.
    installed_is() { reg query 'HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\Nimbus' //v DisplayVersion 2>/dev/null | tr -d '\r' | grep -qE "[[:space:]]${1//./\\.}\$"; }
    kill_all() { for n in nimbus-desktop nimbus-gateway nimbus; do taskkill //F //T //IM "$n.exe" >/dev/null 2>&1 || true; done; }
    remove_app() {
      MSYS_NO_PATHCONV=1 "$APP_DIR/uninstall.exe" /S
      # The uninstaller hands over to a copy of itself and returns at once.
      for _ in $(seq 1 60); do [ -e "$APP_DIR/nimbus.exe" ] || return 0; sleep 1; done
      fail "the uninstaller left nimbus.exe"
    }
    ;;
  macOS)
    APP=/Applications/Nimbus.app
    DATA_DIRS=("$HOME/Library/Application Support/Nimbus")
    nimbus() { "$APP/Contents/MacOS/nimbus" "$@"; }
    installed_is() { cli_is "$1"; }
    app_runs() { pgrep -f "^$APP/Contents/MacOS/nimbus-desktop" >/dev/null; }
    install_old() { ditto "$ARTIFACT" "$APP"; }
    start_app() { open -g -a "$APP" --args --hidden; }
    kill_all() { pkill -9 -f "^$APP/Contents/MacOS/" || true; }
    remove_app() { rm -rf "$APP"; }
    ;;
  Linux)
    APP="$HOME/Nimbus.AppImage"
    DATA_DIRS=("${XDG_DATA_HOME:-$HOME/.local/share}/nimbus" "${XDG_CONFIG_HOME:-$HOME/.config}/nimbus")
    nimbus() { "$APP" --cli "$@"; }
    installed_is() { cli_is "$1"; }
    app_runs() { pgrep -x nimbus-desktop >/dev/null; }
    install_old() { install -m 0755 "$ARTIFACT" "$APP"; }
    start_app() { (setsid "$APP" --hidden >/dev/null 2>&1 &); }
    kill_all() { pkill -9 -x nimbus-desktop || true; pkill -9 -f nimbus-gateway || true; }
    remove_app() { rm -f "$APP"; }
    ;;
  *) echo "update-e2e: unknown RUNNER_OS '${RUNNER_OS:-}'" >&2; exit 2 ;;
esac

diagnostics() {
  echo "== processes"
  if [ "$RUNNER_OS" = Windows ]; then tasklist | grep -i nimbus; else pgrep -fl -i nimbus; fi || true
  local d f
  for d in "${DATA_DIRS[@]}"; do
    [ -d "$d" ] || continue
    echo "== $d"
    find "$d" -maxdepth 3 -type f | head -60
    while IFS= read -r f; do echo "== $f"; tail -n 60 "$f"; done < <(find "$d" -maxdepth 3 -type f -name '*.log')
    find "$d" -maxdepth 3 -name 'update-*.json' -exec cat {} +
  done
  [ "$RUNNER_OS" != Windows ] || tail -n 60 "$(cygpath -u "$TEMP")/nimbus-desktop-install.log" || true
}

cli_version() { nimbus --version 2>/dev/null | tr -d '\r' || true; }
gateway_version() { nimbus status --json 2>/dev/null </dev/null | jq -r '.version // empty' 2>/dev/null | tr -d '\r' || true; }

# wait_for <what> <seconds> <command…>
wait_for() {
  local what="$1" limit="$2" end
  shift 2
  end=$((SECONDS + limit))
  until "$@"; do
    [ "$SECONDS" -lt "$end" ] || fail "$what: not within $limit s"
    sleep 2
  done
  ok "$what"
}
cli_is() { [ "$(cli_version)" = "$1" ]; }
gateway_is() { [ "$(gateway_version)" = "$1" ]; }
gateway_answers() { [ -n "$(gateway_version)" ]; }

run_update() {
  local code=0
  nimbus update --check </dev/null || code=$?
  [ "$code" = 1 ] || fail "nimbus update --check exited $code with $NEW published, not 1"
  ok "--check exits 1: a newer release exists"
  code=0
  nimbus update --yes </dev/null || code=$?
  [ "$code" = 0 ] || fail "nimbus update --yes exited $code"
  ok "nimbus update --yes exited 0"
  wait_for "$NEW is installed" 240 installed_is "$NEW"
  wait_for "the app runs again" 120 app_runs
  cli_is "$NEW" || fail "the command is '$(cli_version)', not $NEW"
  wait_for "the running gateway is $NEW" 180 gateway_is "$NEW"
}

echo "== the app is closed"
install_old
cli_is "$OLD" || fail "the installed command is '$(cli_version)', not $OLD"
app_runs && fail "the app runs before the update"
run_update

echo "== the app is open"
kill_all
remove_app
rm -rf "${DATA_DIRS[@]}"
install_old
cli_is "$OLD" || fail "the reinstalled command is '$(cli_version)', not $OLD"
start_app
wait_for "the old app's gateway answers" 180 gateway_answers
gateway_is "$NEW" && fail "the old app runs the new gateway already, so the update would prove nothing"
run_update
kill_all
echo "update-e2e: passed"
