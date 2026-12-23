/**
 * The one command that gives a Linux machine with no desktop session a working keyring: a bus that
 * outlives the command, and an unlocked default collection on it. Never `dbus-run-session -- ...
 * nimbus start`: that bus ends when `nimbus start` returns, and the gateway it leaves behind cannot
 * reach the keyring.
 *
 * A copy of `HEADLESS_KEYRING_COMMAND` in the gateway's `platform/linux.ts`, because the CLI never
 * imports gateway code; `scripts/ci/headless-keyring-command.test.ts` holds the two equal.
 */
export const HEADLESS_KEYRING_COMMAND = String.raw`DBUS_SESSION_BUS_ADDRESS="$(dbus-daemon --session --fork --print-address)" && export DBUS_SESSION_BUS_ADDRESS && printf '\n' | gnome-keyring-daemon --unlock --components=secrets && sleep 1`;
