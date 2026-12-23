#!/usr/bin/env bash
# First run on a Linux machine with no desktop session: no secret-tool, no session bus, no keyring.
# install-smoke.yml runs this as root in a clean ubuntu:24.04 container, because the runner itself is
# given a keyring for the other steps. Everything Nimbus runs as an unprivileged user.
#
# The fix is EXTRACTED from what `nimbus init` prints and executed as printed, so advice that does
# not work turns this red. Usage: headless-linux-smoke.sh <dir holding nimbus and nimbus-gateway>
set -euo pipefail

STAGE="${1:?usage: headless-linux-smoke.sh <stage dir>}"
export DEBIAN_FRONTEND=noninteractive
OUT=/tmp/headless-smoke
APP=/opt/nimbus

fail() {
  echo "::error::headless Linux: $1"
  [ -f "$OUT/last" ] && cat "$OUT/last"
  for f in /home/*/.local/share/nimbus/logs/gateway-*.log; do
    if [ -f "$f" ]; then
      echo "== $f =="
      tail -60 "$f"
    fi
  done
  exit 1
}

WHO=dev
# Runs a script as $WHO, in a login-less shell with nothing inherited. Output goes to $OUT/last.
as_dev() {
  local code=0
  runuser -u "$WHO" -- env -i "HOME=/home/$WHO" "PATH=$APP:/usr/local/bin:/usr/bin:/bin" \
    bash -c "cd ~/repo && $1" > "$OUT/last" 2>&1 < /dev/null || code=$?
  return "$code"
}

# Runs $1 as $WHO on a terminal. Then come pairs: a prompt to wait for, and what to type at it.
# The terminal is gone when the command ends, as with `ssh -t host nimbus start`; a gateway must
# outlive it. A new terminal has no width, which would put each letter of a prompt on its own line.
on_tty() {
  local cmd="$1" code=0 pid waited
  shift
  rm -f "$OUT/keys"
  mkfifo -m 666 "$OUT/keys"
  : > "$OUT/last"
  runuser -u "$WHO" -- env -i "HOME=/home/$WHO" "PATH=$APP:/usr/local/bin:/usr/bin:/bin" \
    TERM=xterm SHELL=/bin/bash script -qefc "stty cols 200 rows 50; cd ~/repo; $cmd" /dev/null \
    < "$OUT/keys" > "$OUT/last" 2>&1 &
  pid=$!
  exec 9> "$OUT/keys"
  while [ $# -gt 0 ]; do
    waited=0
    until grep -qF -- "$1" "$OUT/last"; do
      waited=$((waited + 1))
      [ "$waited" -lt 120 ] || fail "\`$cmd\` never asked: $1"
      sleep 0.5
    done
    sleep 0.5
    printf '%s\r' "$2" >&9
    shift 2
  done
  wait "$pid" || code=$?
  exec 9>&-
  return "$code"
}

expect_code() {
  local want="$1" code=0
  as_dev "$2" || code=$?
  [ "$code" = "$want" ] || fail "\`$2\` exited $code, expected $want"
}

shows() { grep -qF -- "$1" "$OUT/last" || fail "the output does not show: $1"; }
hides() { if grep -qE -- "$1" "$OUT/last"; then fail "the output shows: $1"; fi; }

apt-get update -qq
apt-get install -y -qq git ca-certificates bubblewrap > /dev/null
mkdir -p "$OUT" "$APP"
cp "$STAGE"/nimbus* "$STAGE"/vec0.so "$APP/"
chmod -R a+rX "$APP"
for u in dev sealed locked; do
  useradd --create-home "$u"
  runuser -u "$u" -- bash -c '
    mkdir ~/repo && cd ~/repo && git init -q
    echo "export function hello(): string { return \"hi\"; }" > hello.ts
    git add . && git -c user.name=dev -c user.email=dev@example.invalid commit -qm init'
done

echo "1. No secret-tool: init names the package and offers the demo."
expect_code 2 "nimbus init"
shows "Install libsecret-tools"
shows "nimbus vault use sealed-file"
shows "nimbus demo"
hides '^[[:space:]|]*at .*nimbus-gateway'

echo "2. The demo it offers works on this machine."
expect_code 0 "nimbus demo"
as_dev "nimbus demo reset" || fail "nimbus demo reset failed"

echo "3. Still no keyring at all: a sealed vault is enough, and it is the same one after a restart."
WHO=sealed
# shellcheck disable=SC2016
expect_code 0 '(umask 077; head -c 32 /dev/urandom | base64 > ~/nimbus.key)
  nimbus vault use sealed-file --key-file ~/nimbus.key'
shows "It starts empty"
expect_code 0 "nimbus init"
shows "Try it:"
hides "indexing did not complete"
as_dev "nimbus doctor" || true
shows "[ok] Vault: sealed file"
expect_code 0 'nimbus vault list | sort > ~/before && test -s ~/before && nimbus stop'
expect_code 0 'cp ~/nimbus.key ~/right.key && head -c 32 /dev/urandom | base64 > ~/nimbus.key'
expect_code 1 "nimbus start --no-wizard"
shows "The sealed vault did not open"
expect_code 0 "rm ~/nimbus.key"
expect_code 1 "nimbus start --no-wizard"
shows "the file does not exist"
expect_code 0 'mv ~/right.key ~/nimbus.key && nimbus start --no-wizard && nimbus vault list | sort > ~/after
  cmp ~/before ~/after && nimbus stop'

echo "4. The same with a passphrase: asked for in a terminal, refused without one, and changed."
WHO=locked
OLD="correct horse battery"
NEW=" another long phrase "
on_tty "nimbus vault use sealed-file --passphrase" "New vault passphrase" "$OLD" \
  "The same passphrase again" "$OLD" || fail "vault use --passphrase failed"
shows "It starts empty"
expect_code 1 "nimbus start --no-wizard"
shows "in a terminal to unlock it"
if on_tty "nimbus start --no-wizard" "Vault passphrase" "not the passphrase"; then
  fail "a wrong passphrase started the gateway"
fi
shows "The sealed vault did not open"
on_tty "nimbus start --no-wizard" "Vault passphrase" "$OLD" || fail "the passphrase did not start it"
# The text may be in no process's arguments or environment, and in no file of Nimbus's.
# The pattern comes from a file, or grep would find itself; the first search shows that one can match.
printf 'nimbus-gateway' > "$OUT/gateway"
printf '%s' "$OLD" > "$OUT/old"
grep -qazF -f "$OUT/gateway" /proc/[0-9]*/cmdline 2> /dev/null || fail "no gateway process to look at"
if grep -lazF -f "$OUT/old" /proc/[0-9]*/cmdline /proc/[0-9]*/environ 2> /dev/null; then
  fail "a process shows the passphrase"
fi
if grep -rlF -- "$OLD" /home/locked/.config /home/locked/.local 2> /dev/null; then
  fail "a file holds the passphrase"
fi
expect_code 0 'nimbus vault list | sort > ~/before && test -s ~/before'
if on_tty "nimbus vault change-key" "Current vault passphrase" "$OLD" \
  "New vault passphrase" "$NEW" "The same passphrase again" "$NEW"; then
  fail "the key changed under a running gateway"
fi
shows "nimbus stop"
expect_code 0 "nimbus stop"
on_tty "nimbus vault change-key" "Current vault passphrase" "$OLD" \
  "New vault passphrase" "$NEW" "The same passphrase again" "$NEW" || fail "change-key failed"
if on_tty "nimbus start --no-wizard" "Vault passphrase" "$OLD"; then
  fail "the old passphrase still starts the gateway"
fi
on_tty "nimbus start --no-wizard" "Vault passphrase" "$NEW" || fail "the new passphrase did not start it"
expect_code 0 'nimbus vault list | sort > ~/after && cmp ~/before ~/after && nimbus stop'
WHO=dev

echo "5. secret-tool but no session bus: init and start both show the whole fix."
apt-get install -y -qq libsecret-tools gnome-keyring dbus-daemon dbus-bin > /dev/null
for cmd in "nimbus start" "nimbus init"; do
  code=0
  as_dev "$cmd" || code=$?
  [ "$code" != 0 ] || fail "\`$cmd\` succeeded without a keyring"
  shows "there is no D-Bus session bus"
  shows "gnome-keyring-daemon --unlock"
  hides '^[[:space:]|]*at .*nimbus-gateway'
done
FIX="$(grep -m1 -E '^[[:space:]]*DBUS_SESSION_BUS_ADDRESS=' "$OUT/last" | sed 's/^[[:space:]]*//')"
[ -n "$FIX" ] || fail "init printed no command to run"
printf '%s\n' "$FIX" > "$OUT/fix.sh"
chmod a+rx "$OUT" "$OUT/fix.sh"

echo "6. The printed command, run as printed, makes init index the repository."
# shellcheck disable=SC2016 # expanded by the user's shell, not here
expect_code 0 '. /tmp/headless-smoke/fix.sh && echo "$DBUS_SESSION_BUS_ADDRESS" > ~/bus && nimbus init'
shows "Try it:"
hides "indexing did not complete"

echo "7. That shell is gone; the gateway it left behind can still reach the keyring."
# The bus address the GATEWAY holds, not one this script remembers: a dead bus there is the bug.
# shellcheck disable=SC2016
expect_code 0 'pid="$(grep -o "\"pid\": *[0-9]*" ~/.local/share/nimbus/gateway.json | grep -o "[0-9]*$")"
  bus="$(tr "\0" "\n" < "/proc/$pid/environ" | sed -n "s/^DBUS_SESSION_BUS_ADDRESS=//p")"
  test -n "$bus" && test "$bus" = "$(cat ~/bus)" && export DBUS_SESSION_BUS_ADDRESS="$bus"
  printf smoke-value | secret-tool store --label=nimbus-smoke service nimbus-smoke key probe
  test "$(secret-tool lookup service nimbus-smoke key probe)" = smoke-value
  nimbus doctor | grep -F "[ok] Vault:"
  test "${PIPESTATUS[1]}" = 0 && nimbus stop'
echo "Headless Linux first run: all steps passed."
