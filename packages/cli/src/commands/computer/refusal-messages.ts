/** What each gateway refusal code of a computer-use session means to the owner. */

/**
 * Actionable, honest messages per `refused` code.
 *
 * Every code here has a real remedy and names it. That is worth stating because it was NOT true
 * before the raw-CDP driver landed: `ERR_CU_NO_BROWSER` used to be unfixable — the driver did not
 * exist, so no browser install or config change could make a session succeed, and this map said so
 * rather than suggesting a remedy that was not available. It now means what it says.
 *
 * The ORDER a real user meets these matters more than any single message: with the shipped defaults
 * (`enabled = false`, `allowed_lanes = []`) they hit `ERR_CU_DISABLED` first, then
 * `ERR_CU_LANE_NOT_ALLOWED`, then — only past both — a launch-policy or browser-presence refusal.
 *
 * `ERR_CU_SANDBOX_DEGRADED` was REMOVED rather than left in place: the browser lane no longer
 * asserts `SandboxRunner.canConfine` (it does not spawn through the PAL — see invariant I35), so
 * the gate cannot emit that code, and a message for an unreachable code is documentation drift.
 * A later lane that does spawn through the PAL should add it back with its own wording.
 *
 * Exported only so a test can hold EVERY entry to a distinct message, derived from this table
 * rather than from a copy of its keys that a newly added code would silently fall outside of.
 */
export const REFUSAL_MESSAGES: Readonly<Record<string, string>> = {
  ERR_CU_NO_BROWSER:
    "nimbus: no Chrome, Chromium or Edge was found. Install a Chromium-family browser, or set " +
    "NIMBUS_CHROMIUM_PATH to an absolute path to one (it must exist; a relative path is refused).",
  ERR_CU_UNSAFE_LAUNCH:
    "nimbus: refusing to launch an under-confined browser. Most often [computer_use] " +
    "browser_profile_dir is empty or relative — it must be an absolute path, because Chromium " +
    "with no --user-data-dir runs against your real browser profile.",
  ERR_CU_DISABLED:
    "nimbus: computer-use is disabled. Set [computer_use] enabled = true in nimbus.toml to use " +
    "this command.",
  ERR_CU_POLICY_DISABLED: "nimbus: computer-use is disabled by organization policy.",
  ERR_CU_LANE_NOT_ALLOWED:
    'nimbus: the browser lane is not allowed. Add "browser" to [computer_use] allowed_lanes in ' +
    "nimbus.toml.",
  ERR_CU_BAD_ORIGIN:
    "nimbus: the gateway rejected an origin this command believed it had already normalised — " +
    "please report this as a bug.",
  ERR_CU_BAD_BOUNDS: "nimbus: the requested action count or time limit was invalid.",
  ERR_CU_LAUNCH_FAILED:
    "nimbus: the browser failed to launch after the owner approved the session.",
  ERR_CU_NO_SHELL:
    "nimbus: no usable shell was found for the terminal lane. On Windows that means cmd.exe was " +
    String.raw`not found under %SystemRoot%\System32; elsewhere, /usr/bin/sh or /bin/sh.`,
  ERR_CU_UNKNOWN_SHELL:
    "nimbus: --shell named an id this build does not register. Supported ids: sh (POSIX), cmd " +
    "(Windows). Omit --shell to use the platform default.",
  // Restored with this lane. It was DELETED when the browser lane dropped its placeholder
  // `canConfine` assertion, with a note saying a later lane that does spawn through the PAL should
  // add it back with its own wording. This is that lane, and this is that wording.
  ERR_CU_SANDBOX_DEGRADED:
    "nimbus: refusing to open a terminal session that cannot be confined. On Linux install " +
    "bubblewrap (bwrap); on Windows ensure nimbus-sandbox-helper.exe sits beside the nimbus " +
    "binary. The terminal lane spawns a real shell and will not do so unsandboxed.",
  ERR_CU_TERMINAL_NETWORK_UNSUPPORTED:
    "nimbus: the terminal lane has no network access, by design — it cannot be granted.",
  ERR_CU_TERMINAL_RELATIVE_CWD:
    "nimbus: --cwd must be an absolute path (the gateway refuses to resolve a relative one " +
    "against its own working directory, which is not yours).",
};

export function describeRefusal(code: string): string {
  return REFUSAL_MESSAGES[code] ?? `nimbus: refused (${code})`;
}
