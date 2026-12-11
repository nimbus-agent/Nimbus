#!/usr/bin/env bash
# Phase 9 slice 3d: the helpers macos-upgrade-smoke.sh sources (split out to keep each file under
# 500 lines). Every helper acts on the real system: processes, the app, pkgutil receipts, the
# user's rc files. It refuses to run off a disposable GitHub Actions macOS runner, as the smoke does.
#
# Bash 3.2 compatible (macOS /bin/bash): no mapfile, no associative arrays, no ${x,,}.
# The path variables below are read by macos-upgrade-smoke.sh, which sources this file.
# shellcheck disable=SC2034
if [ "${GITHUB_ACTIONS:-}" != "true" ] || [ "${RUNNER_OS:-}" != "macOS" ]; then
  echo "macos-upgrade-smoke-lib.sh runs only on a disposable GitHub Actions macOS runner (GITHUB_ACTIONS=true and RUNNER_OS=macOS)" >&2
  exit 2
fi

# Every path under the user's home the smoke reads or writes (`<HOME>`, never `~`).
LOCAL_BIN="$HOME/.local/bin"
PKG_ROOT="$HOME/.local/nimbus"
HEADLESS_GATEWAY="$HOME/.local/nimbus/bin/nimbus-gateway"
LOGS_DIR="$HOME/Library/Logs"
# R-LOG: Tauri's app_log_dir() for dev.nimbus.desktop, expected; step 1 settles it.
LOG="$HOME/Library/Logs/dev.nimbus.desktop/cli-link.log"
LAUNCH_AGENTS="$HOME/Library/LaunchAgents"
# autostart::first_run writes this marker just before it registers the login item.
AUTOSTART_MARKER="$HOME/Library/Application Support/dev.nimbus.desktop/desktop-first-run"
SENTINEL="$HOME/Library/Application Support/Nimbus/smoke-sentinel"

INSTALLED_APP=/Applications/Nimbus.app
BUNDLE_GATEWAY="$INSTALLED_APP/Contents/MacOS/nimbus-gateway"
RECEIPT_ID=dev.nimbus.headless
APP_PID=""
LAUNCH_SHELL=""
CURRENT_STEP=""
LAUNCHES=0

ok() {
  echo "  ok: $*"
}

step() {
  echo
  CURRENT_STEP="step ${1%%:*}"
  echo "== $MODE step $*"
}

show() {
  echo "----- $1 -----"
  printf '%s\n' "$2"
  echo "----- end -----"
}

# Everything a failed step needs to be read from the job log: cli-link.log (or where it is not),
# and each launch's own output.
diagnostics() {
  if [ -f "$LOG" ]; then
    show "$LOG" "$(cat "$LOG")"
  else
    echo "$LOG does not exist. $LOGS_DIR holds:"
    find "$LOGS_DIR" -maxdepth 3 2>/dev/null | head -n 200 || true
  fi
  local i
  for i in $(seq 1 "$LAUNCHES"); do
    [ -f "$RUNNER_TEMP/app-$i.log" ] && show "app launch $i output" "$(tail -n 100 "$RUNNER_TEMP/app-$i.log")"
  done
  return 0
}

fail() {
  echo "::error::macos-upgrade-smoke ($MODE): $*"
  diagnostics
  exit 1
}

# Run a command that is expected to fail: its output in `out`, its own exit status in `rc`.
refused() {
  if out="$("$@" 2>&1 </dev/null)"; then
    rc=0
  else
    rc=$?
  fi
}

# `ps -axww -o pid=,comm=` as `<pid> <comm>` lines; -ww never truncates comm (the full exe path).
processes() {
  ps -axww -o pid=,comm= | awk '{ pid = $1; sub(/^[[:space:]]*[0-9]+[[:space:]]+/, ""); print pid " " $0 }'
}

# Pids whose comm is exactly <exe>.
pids_of_comm() {
  processes | awk -v exe="$1" '{ pid = $1; sub(/^[0-9]+ /, ""); if ($0 == exe) print pid }'
}

count_of_comm() {
  pids_of_comm "$1" | wc -l | tr -d ' '
}

# Pids of every nimbus-gateway, wherever it runs from.
gateway_pids() {
  processes | awk '{ pid = $1; sub(/^[0-9]+ /, ""); if ($0 ~ /\/nimbus-gateway$/) print pid }'
}

# Every process that is ours: a nimbus or nimbus-gateway exe, or anything inside a Nimbus.app.
nimbus_processes() {
  processes | awk '{ line = $0; sub(/^[0-9]+ /, ""); if ($0 ~ /\/nimbus(-gateway)?$/ || $0 ~ /\/Nimbus\.app\//) print line }'
}

# Wait up to <secs> for a process whose comm is <exe>.
wait_for_comm() {
  local _
  for _ in $(seq 1 "$2"); do
    [ -n "$(pids_of_comm "$1")" ] && return 0
    sleep 1
  done
  return 1
}

# Print how many processes have comm <exe> once that count holds across two 1-second polls (up to
# 15 s); fail if it settles at 0. wait_for_comm returns on the first match, and a second process
# may still be starting.
settled_count_of_comm() {
  local prev cur same=0 _
  prev="$(count_of_comm "$1")"
  for _ in $(seq 1 15); do
    sleep 1
    cur="$(count_of_comm "$1")"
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

# How many cli-link.log lines contain <text> (0 when there is no log yet).
log_count() {
  if [ -f "$LOG" ]; then
    grep -cF -- "$1" "$LOG" || true
  else
    echo 0
  fi
}

# cli-link.log has a line containing <text>. Unanchored: every line starts with a timestamp.
log_has() {
  [ -f "$LOG" ] && grep -qF -- "$1" "$LOG"
}

# Wait up to <secs> until cli-link.log holds at least [min_count] (default 1) lines containing
# <text>. On a timeout with no log at all, diagnostics lists the Logs folder (R-LOG).
wait_log() {
  local text="$1" secs="$2" min="${3:-1}" n _
  for _ in $(seq 1 "$secs"); do
    n="$(log_count "$text")"
    if [ "$n" -ge "$min" ]; then
      ok "cli-link.log has $n line(s) with: $text"
      grep -F -- "$text" "$LOG" | tail -n 1
      return 0
    fi
    sleep 1
  done
  fail "cli-link.log has fewer than $min line(s) with '$text' after ${secs}s"
}

# Starts the app's executable directly (never `open`), so it inherits this environment (R-SMOKE);
# LAUNCH_SHELL, when set, is the $SHELL it sees.
launch() {
  LAUNCHES=$((LAUNCHES + 1))
  SHELL="${LAUNCH_SHELL:-$SHELL}" "$1/Contents/MacOS/$EXE" >"$RUNNER_TEMP/app-$LAUNCHES.log" 2>&1 &
  APP_PID=$!
  ok "launched $1 (pid $APP_PID)"
}

# Wait up to <secs> for a READY gateway: `nimbus doctor` prints its Vector search line only from
# the running gateway's own report, which needs gateway.json (written once the gateway is ready).
# The deadline is wall time: each doctor call runs in the background and is killed when the
# deadline passes, so a slow or hung call cannot stretch the wait.
wait_gateway_ready() {
  local deadline=$((SECONDS + $1)) out="" pid tmp
  tmp="$(mktemp)"
  while [ "$SECONDS" -lt "$deadline" ]; do
    "$LOCAL_BIN/nimbus" doctor >"$tmp" 2>&1 </dev/null &
    pid=$!
    while kill -0 "$pid" 2>/dev/null && [ "$SECONDS" -lt "$deadline" ]; do sleep 1; done
    kill -KILL "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
    out="$(cat "$tmp")"
    if grep -qF "Vector search:" <<<"$out"; then
      rm -f "$tmp"
      return 0
    fi
    [ "$SECONDS" -lt "$deadline" ] && sleep 2
  done
  rm -f "$tmp"
  show "nimbus doctor" "$out"
  return 1
}

# The pid is gone, or only a zombie waiting for `wait` (kill -0 succeeds on a zombie).
pid_gone() {
  local stat
  stat="$(ps -o stat= -p "$1" 2>/dev/null || true)"
  case "$stat" in
    "" | Z*) return 0 ;;
    *) return 1 ;;
  esac
}

# Kills the launched app (a dialog may be open: it is never clicked) and reaps it.
kill_app() {
  local _
  [ -n "$APP_PID" ] || return 0
  kill "$APP_PID" 2>/dev/null || true
  for _ in $(seq 1 30); do
    pid_gone "$APP_PID" && break
    sleep 1
  done
  if ! pid_gone "$APP_PID"; then
    echo "  the app (pid $APP_PID) outlived SIGTERM by 30 s; sending SIGKILL"
    kill -9 "$APP_PID" 2>/dev/null || true
    sleep 2
    pid_gone "$APP_PID" || fail "the app (pid $APP_PID) is still running after SIGKILL"
  fi
  wait "$APP_PID" 2>/dev/null || true
  ok "the app (pid $APP_PID) has exited"
  APP_PID=""
}

# Kills the app, then stops the gateway its supervisor started (a killed app runs no exit hook).
quit_app() {
  local i sig stop_out=""
  kill_app
  for i in $(seq 1 60); do
    if [ -z "$(gateway_pids)" ]; then
      ok "no nimbus-gateway runs"
      return 0
    fi
    # Again every 10 s: a gateway that has not yet written gateway.json gives stop nothing to stop.
    if [ $((i % 10)) -eq 1 ]; then stop_out="$("$LOCAL_BIN/nimbus" stop 2>&1)" || true; fi
    # A gateway stop cannot reach (no gateway.json) is signalled, loudly, so the next step starts
    # clean: SIGTERM at 30 s, SIGKILL at 45 s.
    if [ "$i" -eq 30 ] || [ "$i" -eq 45 ]; then
      echo "::warning::macos-upgrade-smoke: nimbus stop left gateway(s) $(gateway_pids | tr '\n' ' ')running for ${i}s; signalling them"
      sig=TERM
      [ "$i" -eq 45 ] && sig=KILL
      # shellcheck disable=SC2046 # one pid per word
      kill -s "$sig" $(gateway_pids) 2>/dev/null || true
    fi
    sleep 1
  done
  show "nimbus stop" "$stop_out"
  fail "a nimbus-gateway still runs 60 s after nimbus stop: $(nimbus_processes | tr '\n' ' ')"
}

# R-RECEIPT: the receipt on the home volume, and on /. Captured first: `pkgutil | grep -q` could
# end in SIGPIPE, which pipefail reports as a failure.
receipt_on_home() {
  local out
  out="$(pkgutil --volume "$HOME" --pkgs 2>/dev/null || true)"
  grep -qxF "$RECEIPT_ID" <<<"$out"
}

receipt_on_root() {
  local out
  out="$(pkgutil --pkgs 2>/dev/null || true)"
  grep -qxF "$RECEIPT_ID" <<<"$out"
}

receipt_anywhere() {
  receipt_on_home || receipt_on_root
}

# The LaunchAgents plists added since step 0 whose name or text mentions Nimbus.
new_launch_agents_naming_nimbus() {
  local f name
  for f in "$LAUNCH_AGENTS"/*; do
    [ -e "$f" ] || continue
    name="$(basename "$f")"
    grep -qxF "$name" <<<"$AGENTS_BEFORE" && continue
    if grep -qi nimbus <<<"$name" || grep -qi nimbus "$f" 2>/dev/null; then echo "$f"; fi
  done
  return 0
}

# A failed check whose later steps still yield evidence: its failure is printed now and the run
# fails at its end (finish_deferred), never passes. Only check_path_blocks and check_doctor are
# deferred. The check runs in a subshell, so its `fail` exits only that; `fail` is an explicit
# exit, which an `if` condition does not suspend the way it suspends `set -e`.
DEFERRED=""
defer_check() {
  if ! ("$@"); then
    DEFERRED="$DEFERRED [$CURRENT_STEP: $*]"
  fi
}

finish_deferred() {
  [ -z "$DEFERRED" ] || fail "every other check passed, but these deferred checks failed:$DEFERRED"
}

# Controller ruling (F6, after run 48108016791): the expected PATH-block files are derived from
# the shell the writer saw, with the app's own rule (cli_link_rc.rs rc_targets): `.zshrc` first when
# $SHELL is unset, empty or ends in /zsh; then each of .zshrc, .bash_profile, .bashrc that existed;
# `.profile` when that is empty. The check: one block in every marked file, and the marked files
# are exactly the expected ones (so no zsh file for a bash shell, and the reverse).

# `<name>:<marker count>` for each rc file that exists.
rc_markers() {
  local f rc n seen=""
  for f in .zshrc .zprofile .bash_profile .bashrc .profile; do
    rc="$HOME/$f"
    [ -f "$rc" ] || continue
    n="$(grep -cxF "# >>> nimbus PATH >>>" "$rc" || true)"
    seen="$seen $f:$n"
  done
  printf '%s' "${seen:- (none)}"
}

# The rc_targets candidates that exist now, as words.
existing_rc_files() {
  local entry out=""
  for entry in $(rc_markers); do
    case "${entry%%:*}" in
      .zshrc | .bash_profile | .bashrc) out="$out ${entry%%:*}" ;;
    esac
  done
  printf '%s' "${out# }"
}

# rc_targets(<existing words>, <shell>), as words.
expected_rc_targets() {
  local shell="$1" existing=" $2 " out="" name
  case "$shell" in
    "" | */zsh) out=" .zshrc" ;;
  esac
  for name in .zshrc .bash_profile .bashrc; do
    case "$existing" in
      *" $name "*) case "$out " in *" $name "*) ;; *) out="$out $name" ;; esac ;;
    esac
  done
  [ -n "$out" ] || out=" .profile"
  printf '%s' "${out# }"
}

# Words, one per line, sorted, joined by spaces.
sorted_words() {
  # shellcheck disable=SC2086 # split into words on purpose
  printf '%s\n' $1 | sort | tr '\n' ' '
}

# check_path_blocks <shell the writer saw> <rc candidates that existed before the write>
check_path_blocks() {
  local entry f n seen marked="" expected
  seen="$(rc_markers)"
  for entry in $seen; do
    f="${entry%%:*}"
    n="${entry#*:}"
    [ "$n" = "(none)" ] && continue
    [ "$n" -eq 0 ] && continue
    [ "$n" -eq 1 ] || fail "$f holds $n nimbus PATH blocks, not 1 (rc files:$seen)"
    marked="$marked $f"
  done
  expected="$(expected_rc_targets "$1" "$2")"
  [ "$(sorted_words "$marked")" = "$(sorted_words "$expected")" ] ||
    fail "for SHELL=${1:-<unset>} the PATH block belongs in exactly: $expected; it is in:${marked:- nothing} (rc files:$seen)"
  ok "for SHELL=${1:-<unset>} the PATH block is once in each of: $expected (rc files:$seen)"
}

# Removes every nimbus PATH block from the rc files, keeping each file (step 4's zsh launch).
strip_path_blocks() {
  local f rc
  for f in .zshrc .zprofile .bash_profile .bashrc .profile; do
    rc="$HOME/$f"
    [ -f "$rc" ] || continue
    awk '$0 == "# >>> nimbus PATH >>>" { skip = 1; next } skip && $0 == "# <<< nimbus PATH <<<" { skip = 0; next } !skip { print }' "$rc" >"$rc.smoke-tmp"
    cat "$rc.smoke-tmp" >"$rc"
    rm -f "$rc.smoke-tmp"
  done
  ok "removed the nimbus PATH blocks (rc files:$(rc_markers))"
}

# Why a gateway is not answering: the processes, `nimbus status`, the data dir and the newest logs
# (the CLI's and the gateway's, in <data dir>/logs), and a sample of each bundled gateway.
gateway_diagnostics() {
  local data_dir logs pid ps_out f
  data_dir="$(dirname "$SENTINEL")"
  logs="$data_dir/logs"
  ps_out="$(ps -axww -o pid,ppid,etime,stat,command)"
  show "Nimbus processes" "$(grep -i nimbus <<<"$ps_out" || true)"
  show "nimbus status" "$("$LOCAL_BIN/nimbus" status 2>&1 </dev/null || true)"
  show "$data_dir" "$(ls -la "$data_dir" 2>&1 || true)"
  show "$logs" "$(ls -lat "$logs" 2>&1 || true)"
  for f in "$logs"/*; do
    [ -f "$f" ] || continue
    show "$f (last 80 lines)" "$(tail -n 80 "$f" 2>&1 || true)"
  done
  for pid in $(pids_of_comm "$BUNDLE_GATEWAY"); do
    show "sample of the bundled gateway (pid $pid)" "$(sample "$pid" 2 2>&1 | head -n 120 || true)"
  done
  return 0
}

# Each link is a symlink to <bundle>/Contents/MacOS/<name>.
assert_links_into() {
  local name target
  for name in nimbus nimbus-gateway; do
    [ -L "$LOCAL_BIN/$name" ] || fail "$LOCAL_BIN/$name is not a symlink ($1)"
    target="$(readlink "$LOCAL_BIN/$name")"
    [ "$target" = "$INSTALLED_APP/Contents/MacOS/$name" ] || fail "$LOCAL_BIN/$name points to $target ($1)"
  done
  ok "both links point into $INSTALLED_APP/Contents/MacOS ($1)"
}

app_cli_sum() {
  shasum -a 256 "$INSTALLED_APP/Contents/MacOS/nimbus" | awk '{ print $1 }'
}

# Unmounts the disk image, once more with -force after 5 s (review M17).
detach_dmg() {
  if hdiutil detach "$1" >/dev/null 2>&1; then
    ok "detached $1"
    return 0
  fi
  sleep 5
  hdiutil detach -force "$1" >/dev/null || fail "cannot detach $1"
  ok "detached $1 (forced)"
}

# The core x.y.z of a semver, as numbers sort -n can compare.
version_core() {
  printf '%s' "${1%%-*}"
}

# <a> is newer than <b> by the core x.y.z (pre-release suffixes ignored, as supervisor's
# compare_versions does).
core_newer() {
  local a b top
  a="$(version_core "$1")"
  b="$(version_core "$2")"
  [ "$a" != "$b" ] || return 1
  top="$(printf '%s\n%s\n' "$a" "$b" | sort -t. -k1,1n -k2,2n -k3,3n | tail -n 1)"
  [ "$top" = "$a" ]
}

# As ci.yml does: a fresh unlocked default keychain, so a gateway never waits on a locked login
# keychain's GUI prompt.
prepare_keychain() {
  local line existing=()
  while IFS= read -r line; do
    line="${line//\"/}"
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line%"${line##*[![:space:]]}"}"
    [ -n "$line" ] && existing+=("$line")
  done < <(security list-keychains -d user)
  security create-keychain -p "" nimbus-smoke.keychain
  security list-keychains -d user -s nimbus-smoke.keychain ${existing[@]+"${existing[@]}"}
  security default-keychain -s nimbus-smoke.keychain
  security unlock-keychain -p "" nimbus-smoke.keychain
  security set-keychain-settings -lut 7200 nimbus-smoke.keychain
  ok "an unlocked default keychain is ready"
}
