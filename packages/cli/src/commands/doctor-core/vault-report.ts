/** What `nimbus doctor` says about the Vault: each probed state's verdict and remedy, and the line it prints. */

const LINUX_SECRET_TOOL_HINT =
  "secret-tool not found. Install libsecret-tools (Debian/Ubuntu) or libsecret (Fedora/Arch) to use the OS vault on Linux.";

export type DoctorVaultState =
  | "not-applicable"
  | "ok"
  | "not-installed"
  | "no-session-bus"
  | "no-secret-service"
  | "no-collection"
  | "locked"
  | "unverified";

export interface DoctorVaultStatus {
  readonly state: DoctorVaultState;
  readonly exit: number;
  readonly detail: string;
}

export const SECRETS_NAME = "org.freedesktop.secrets";

// ---------------------------------------------------------------------------
// Per-state remedies (issue #1168, Controller Ruling 16)
//
// The 55-trials-0-failures result belongs to the POLLING-AUGMENTED sequence
// inside doctor-fix-keyring.ts's buildFixScript() — the one that polls
// ownership of org.freedesktop.secrets before touching Secret Service.
// DBUS_SESSION_WRAPPER / SESSION_REQUIRED_HINT below is the PLAIN,
// non-polling sequence handed to users across four states, and per Task 8's
// own record it still loses the D-Bus name-ownership race roughly
// 1-in-40-to-50 on a from-scratch box (no login.keyring yet) — the race is
// closed only where the poll runs. Running `nimbus doctor --fix-keyring`
// first removes that residual risk for the from-scratch case, since it
// creates the keyring deterministically. Nothing here claims the plain
// wrapper is broken — Ruling 16 confirmed it genuinely works, no
// gcr-prompter escalation, no "cannot open display" — only that it carries
// this specific, measured residual risk before a keyring exists.
//
// Each failing state has a different cause, so each gets only the remedy
// that actually addresses it:
//   - not-installed: `--fix-keyring` does not apply — secret-tool itself is
//     missing, so nothing in the fixer can run either.
//   - no-session-bus: `--fix-keyring` does not apply — it spawns its own
//     ephemeral D-Bus session via dbus-run-session, but that session does
//     not persist for the next `nimbus start`, so it cannot fix an ambient
//     "no session bus" condition.
//   - no-collection: exactly what `--fix-keyring` fixes (deterministically,
//     closing the D-Bus name-ownership race and enforcing 0700/0600).
//   - locked: a locked collection implies keyring material already exists on
//     disk — `existingKeyringPath` (doctor-fix-keyring.ts) refuses on an
//     exact `login.keyring`, another `*.keyring` file, or a `default`-alias
//     pointer, not just `login.keyring` by name, so `--fix-keyring` refuses
//     this state every time. The session wrapper is the only route.
//   - no-secret-service: applicability genuinely DEPENDS on on-disk state
//     this probe cannot see — the state is derived purely from a live D-Bus
//     name-ownership query (stateFromDiagnostic() in vault-probe.ts), which says nothing
//     about what is on disk. If no Secret Service provider is installed at
//     all, `--fix-keyring` cannot help either — its own precheck names
//     gnome-keyring-daemon and reports it missing. If a provider is
//     installed but has never created a collection, `--fix-keyring` would
//     apply — but even then it only prepares on-disk state inside its own
//     ephemeral session; it does not start a provider on the CURRENT
//     session, so the wrapper is still the unconditional next step either
//     way. The printed hint stays wrapper-only: recommending `--fix-keyring`
//     here would frequently be wrong (refuses whenever keyring material
//     already exists) without ever being sufficient by itself.
//   - Every state that needs the wrapper is also told it is not a one-time
//     fix: a fresh D-Bus session that skips its own --unlock fails every
//     `nimbus start`, even after `--fix-keyring` has run once.
// ---------------------------------------------------------------------------

const DBUS_SESSION_WRAPPER =
  "dbus-run-session -- bash -c 'echo \"\" | gnome-keyring-daemon --unlock --components=secrets; nimbus start'";

const SESSION_REQUIRED_HINT =
  `Nimbus needs a D-Bus session with an unlocked keyring for every \`nimbus start\` on headless ` +
  `Linux — not only the first time: ${DBUS_SESSION_WRAPPER}`;

const FIX_KEYRING_HINT =
  "Run: nimbus doctor --fix-keyring — it creates and unlocks a fresh default keyring collection " +
  "deterministically (closing a rare D-Bus name-ownership race) and verifies it with a live " +
  "secret-tool round-trip.";

export const VAULT_REPORT: Readonly<Record<DoctorVaultState, { mark: string; text: string }>> = {
  "not-applicable": { mark: "[ok]", text: "OS-native store — no Linux Secret Service check." },
  ok: { mark: "[ok]", text: "Secret Service reachable with an unlocked default keyring." },
  "not-installed": { mark: "[fail]", text: LINUX_SECRET_TOOL_HINT },
  "no-session-bus": {
    mark: "[fail]",
    text: `secret-tool is installed but there is no D-Bus session bus, so the OS keyring is unreachable and every Vault operation fails. ${SESSION_REQUIRED_HINT}`,
  },
  "no-secret-service": {
    mark: "[fail]",
    text: `a D-Bus session bus is present but no Secret Service provider owns ${SECRETS_NAME} — install and run gnome-keyring, KWallet, or KeePassXC with Secret Service enabled inside that session. ${SESSION_REQUIRED_HINT}`,
  },
  "no-collection": {
    mark: "[fail]",
    text: `a Secret Service provider is running over D-Bus but exposes no default keyring collection, so every Vault write fails. ${FIX_KEYRING_HINT}`,
  },
  locked: {
    mark: "[fail]",
    text: `the default Secret Service keyring collection is locked over D-Bus, so every Vault write fails. nimbus doctor --fix-keyring will not help here — it refuses to touch an existing keyring. ${SESSION_REQUIRED_HINT}`,
  },
  unverified: {
    mark: "[warn]",
    text: `a Secret Service provider answered but its keyring state could not be verified — install busctl (systemd) or dbus-send (dbus) for a complete check. ${SESSION_REQUIRED_HINT}`,
  },
};

export const VAULT_EXIT_BY_MARK: Readonly<Record<string, number>> = {
  "[ok]": 0,
  "[warn]": 1,
  "[fail]": 2,
};

/**
 * `(detail)` when the probe never ran (not-applicable carries the OS name), `[detail]` when a
 * non-ok state has something to say, and nothing at all when the vault is simply healthy.
 */
function vaultLineSuffix(status: DoctorVaultStatus): string {
  if (status.state === "not-applicable") {
    return ` (${status.detail})`;
  }
  if (status.detail.length > 0 && status.state !== "ok") {
    return ` [${status.detail}]`;
  }
  return "";
}

export function formatDoctorVaultLine(status: DoctorVaultStatus): string {
  const report = VAULT_REPORT[status.state];
  return `${report.mark} Vault: ${report.text}${vaultLineSuffix(status)}`;
}
