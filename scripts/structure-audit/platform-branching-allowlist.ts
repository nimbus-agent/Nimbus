/**
 * Every source file that branches on the host platform, and which coverage
 * gate covers it.
 *
 * WHY THIS EXISTS: `_test-suite.yml` runs most coverage-threshold gates on
 * Linux only. That is safe exactly while the code those gates cover does not
 * branch on platform. Without this list, the day someone adds
 * `process.platform` to a Linux-only gate's code, coverage on Windows and
 * macOS quietly stops watching it and NOTHING fails.
 *
 * LIMITATION, stated so it is not rediscovered: `gate: "none"` means no
 * coverage-threshold gate covers this file today. Those entries record that the
 * file was classified, not that it is protected. Coverage is measured over
 * files loaded at runtime including transitive imports, which cannot be derived
 * statically from the gate's test paths — so this audit guarantees that new
 * platform-branching code is CLASSIFIED, and that the nine PAL gates stay
 * `pal: true`. It does not prove a `gate: "none"` file never becomes covered by
 * a `pal: false` gate.
 *
 * That limitation is not theoretical: `index/sqlite-vec-load.ts` was originally
 * filed `gate: "none"` and the whole-branch review found it reachable from BOTH
 * the Embedding and DB layer gates via static imports. Both were promoted to
 * `pal: true`. When adding an entry, follow the static imports before writing
 * "none".
 *
 * A file reachable from more than one gate lists the others in `coGates`. Rule 3
 * checks every declared gate identically, so demoting ANY of them is caught —
 * naming only one used to leave the rest resting on a comment.
 */

export interface PlatformFileEntry {
  /** Repo-relative path, forward slashes. */
  readonly file: string;
  /** Coverage-gate `name` from the _test-suite.yml matrix, or "none". */
  readonly gate: string;
  /**
   * Additional gates whose coverage ALSO loads this file.
   *
   * A file reachable from two gates used to name only one, so demoting the
   * unnamed gate to `pal: false` slipped past rule 3 — the audit stayed green
   * while a gate whose denominator still contained platform-branching code went
   * Linux-only. Every gate listed here is checked exactly like `gate`.
   */
  readonly coGates?: readonly string[];
  readonly why: string;
}

export const PLATFORM_BRANCHING_ALLOWLIST: readonly PlatformFileEntry[] = [
  // ── Covered by a PAL gate (must be pal: true in the matrix) ────────────────
  {
    file: "packages/gateway/src/vault/win32.ts",
    gate: "Vault",
    why: "DPAPI backend; branches on platform and is win32-named",
  },
  { file: "packages/gateway/src/vault/darwin.ts", gate: "Vault", why: "Keychain backend" },
  { file: "packages/gateway/src/vault/linux.ts", gate: "Vault", why: "libsecret backend" },
  {
    file: "packages/gateway/src/computer-use/cu-lanes/chromium-path.ts",
    gate: "none",
    why: "resolveChromiumPath() reads process.platform to pick a candidate list — where a Chromium-family browser is installed differs per OS, and Windows additionally needs the per-user %LOCALAPPDATA% install (the default without admin rights). No coverage-threshold gate names computer-use paths today, and the platform branch is deliberately confined to that one production binding: `chromiumCandidates(platform, env)` is PURE over its arguments, so `chromium-path.test.ts` exercises every platform's list — and both sides of every %PROGRAMFILES%/%LOCALAPPDATA% fallback — on every runner, rather than only the branch the host happens to take",
  },
  {
    file: "packages/gateway/src/computer-use/cu-lanes/terminal-shells.ts",
    gate: "none",
    why: "The terminal lane's SHELL REGISTRY reads process.platform twice, and both reads are irreducibly platform-specific: `DEFAULT_SHELL_ID` picks `cmd` on Windows and `sh` elsewhere, and `CMD_SHELL.detect()` resolves %SystemRoot%System32cmd.exe. No coverage-threshold gate names computer-use paths today (same as `chromium-path.ts` beside it). What limits the exposure is that the registry ENTRIES are not platform-branched — each shell's `argv()` and `envOverlay()` are constants, and `terminal-shells.test.ts` resolves BOTH ids by name on every runner, so `cmd`'s `/D` AutoRun suppression and `sh`'s history/rc-suppressing overlay are asserted on Linux and macOS too, not only where they happen to be the default. The genuinely per-OS half is `detect()`, which is an `existsSync` on a path the host either has or does not, and is covered end-to-end by `test/integration/computer-use/terminal-loopback.test.ts` on each OS leg",
  },
  {
    file: "packages/gateway/src/exec/exec-runtimes.ts",
    gate: "Sandbox",
    why: "ExecRuntime.requiredReadPaths: macOS alone needs the runtime HOME granted; Windows must NOT get it (~/.bun carries thousands of cache entries and the AppContainer helper writes one ACE per path, so granting it hangs every spawn)",
  },
  {
    file: "packages/gateway/src/platform/sandbox/win32.ts",
    gate: "Sandbox",
    why: "Windows job-object sandbox",
  },
  {
    file: "packages/gateway/src/platform/sandbox/win32-reap.ts",
    gate: "Sandbox",
    why: "boot-time AppContainer orphan reap, Windows-only (process.platform !== 'win32' short-circuit)",
  },
  {
    file: "packages/gateway/src/platform/sandbox/darwin.ts",
    gate: "Sandbox",
    why: "sandbox-exec profile",
  },
  {
    file: "packages/gateway/src/platform/sandbox/linux.ts",
    gate: "Sandbox",
    why: "bwrap + seccomp",
  },
  {
    file: "packages/gateway/src/updater/factory.ts",
    gate: "Updater",
    why: "selects the per-OS updater implementation",
  },
  {
    file: "packages/gateway/src/updater/platform-target.ts",
    gate: "Updater",
    why: "maps platform to a release asset target",
  },
  {
    file: "packages/gateway/src/extensions/install-from-local.ts",
    gate: "Extensions",
    why: "per-OS install paths and permissions",
  },
  {
    file: "packages/gateway/src/perf/bench-runner.ts",
    gate: "Perf",
    why: "per-OS timing and process handling",
  },
  { file: "packages/gateway/src/perf/bench-cli.ts", gate: "Perf", why: "per-OS bench invocation" },
  { file: "packages/cli/src/commands/bench.ts", gate: "Perf", why: "per-OS bench invocation" },
  {
    file: "packages/gateway/src/telemetry/collector.ts",
    gate: "Telemetry",
    why: "reports host platform",
  },
  {
    file: "packages/cli/src/commands/doctor-core.ts",
    gate: "Doctor",
    why: "hands the host platform to the `--fix-keyring` fixer and the bubblewrap probe",
  },
  {
    file: "packages/cli/src/commands/doctor-core/vault-probe.ts",
    gate: "Doctor",
    why: "the host platform decides whether the secret-tool probe runs",
  },
  {
    file: "packages/gateway/src/vault/factory.ts",
    gate: "Vault",
    why: "selects the per-OS vault backend",
  },
  {
    file: "packages/gateway/src/platform/sandbox/sandbox-runner.ts",
    gate: "Sandbox",
    why: "selects the per-OS sandbox implementation",
  },
  {
    file: "packages/gateway/src/platform/sqlite-runtime.ts",
    gate: "Embedding",
    coGates: ["DB layer", "Perf"],
    why: "installs a full SQLite on darwin so `loadExtension` (sqlite-vec) can work; branches on `process.platform` in its production deps binding only, so `installFullSqlite(deps)` is PURE over its arguments and every platform's branch is exercised on every runner (same shape as computer-use/cu-lanes/chromium-path.ts above). Reaches THREE gates through static imports: embedding/embedding-worker-db.ts (Embedding), db/query-guard-worker.ts + db/snapshot.ts (DB layer), and perf/perf-fixture.ts + perf/surfaces/* (Perf). All three are checked identically by rule 3, so demoting any of them is caught",
  },
  {
    file: "packages/gateway/src/index/sqlite-vec-load.ts",
    gate: "Embedding",
    coGates: ["DB layer"],
    why: "per-OS native extension filename; reaches BOTH the Embedding and the DB layer gates through static imports — embedding/lazy-scheduler.ts (plus create-routing-runtime.ts and embedding-worker-db.ts) and index/migrations/runner.ts each import it, so it lands in both gates' coverage denominators. Both are now ENFORCED: rule 3 checks `gate` and every `coGates` entry identically, so demoting EITHER is caught (this previously rested on a comment alone)",
  },

  // ── Not covered by any coverage-threshold gate ────────────────────────────
  {
    file: "packages/gateway/src/platform/index.ts",
    gate: "none",
    why: "PAL dispatch; no coverage-threshold gate targets src/platform",
  },
  {
    file: "packages/gateway/src/platform/host-activity.ts",
    gate: "none",
    why: "selects the per-OS HostActivity probe backend; no coverage-threshold gate targets src/platform (the Sandbox gate's test path is scoped to src/platform/sandbox specifically, one directory down)",
  },
  {
    file: "packages/gateway/src/platform/host-activity/win32.ts",
    gate: "none",
    why: "kernel32/user32 FFI power+idle probe; same gap as host-activity.ts beside it",
  },
  {
    file: "packages/gateway/src/platform/host-activity/darwin.ts",
    gate: "none",
    why: "pmset/ioreg power+idle probe; same gap as host-activity.ts beside it",
  },
  {
    file: "packages/gateway/src/platform/host-activity/linux.ts",
    gate: "none",
    why: "sysfs power_supply scan; same gap as host-activity.ts beside it",
  },
  {
    file: "packages/gateway/src/platform/gateway-log-file.ts",
    gate: "none",
    why: "per-OS log path",
  },
  {
    file: "packages/gateway/src/ipc/server/server.ts",
    gate: "none",
    why: "named pipe vs unix socket; the LAN gate's tests import lan-server.ts only, never this file",
  },
  {
    file: "packages/gateway/src/platform/win32.ts",
    gate: "none",
    why: "PAL implementation; no coverage-threshold gate targets src/platform",
  },
  { file: "packages/gateway/src/platform/darwin.ts", gate: "none", why: "PAL implementation" },
  {
    file: "packages/gateway/src/platform/owner-only-file.ts",
    gate: "none",
    why: "PAL: owner-only file create/verify per OS for the IPC proof key file; reached from ipc/proof/ (POSIX arm tested on Linux/macOS legs, Windows arm on the Windows leg)",
  },
  { file: "packages/gateway/src/platform/linux.ts", gate: "none", why: "PAL implementation" },
  {
    file: "packages/gateway/src/platform/assemble.ts",
    gate: "none",
    why: "picks the OS notification backend by process.platform (pre-S3 item E); no coverage-threshold gate targets src/platform, and no gate's tests import assemble.ts",
  },
  {
    file: "packages/gateway/src/platform/notifications/win32.ts",
    gate: "none",
    why: "Windows toast backend (powershell.exe WinRT); same gap as platform/win32.ts — no coverage-threshold gate targets src/platform",
  },
  {
    file: "packages/gateway/src/platform/notifications/darwin.ts",
    gate: "none",
    why: "macOS osascript toast backend; same gap as platform/darwin.ts",
  },
  {
    file: "packages/gateway/src/platform/notifications/linux.ts",
    gate: "none",
    why: "Linux notify-send/gdbus toast backend; same gap as platform/linux.ts",
  },
  {
    file: "packages/gateway/src/platform/browser.ts",
    gate: "none",
    why: "per-OS browser-open command",
  },
  {
    file: "packages/gateway/src/index/registered-roots-store.ts",
    gate: "none",
    why: "per-OS path normalisation",
  },
  {
    file: "packages/gateway/src/ipc/server/dispatchers/local-surface-rpcs.ts",
    gate: "none",
    why: "named pipe vs unix socket",
  },
  {
    file: "packages/gateway/src/ipc/server/dispatchers/platform-rpcs.ts",
    gate: "none",
    why: "named pipe vs unix socket",
  },
  { file: "packages/gateway/src/voice/tts.ts", gate: "none", why: "per-OS TTS backend" },
  {
    file: "packages/gateway/src/voice/wake-word.ts",
    gate: "none",
    why: "per-OS audio capture",
  },
  { file: "packages/cli/src/commands/config.ts", gate: "none", why: "per-OS config path display" },
  {
    file: "packages/cli/src/commands/extension/dispatch.ts",
    gate: "none",
    why: "per-OS extension paths",
  },
  {
    file: "packages/cli/src/commands/extension/keys.ts",
    gate: "none",
    why: "per-OS key file mode",
  },
  {
    file: "packages/cli/src/commands/scaffold.ts",
    gate: "none",
    why: "per-OS binary name/path rendering in the generated README",
  },
  { file: "packages/cli/src/commands/start.ts", gate: "none", why: "per-OS gateway launch" },
  {
    file: "packages/cli/src/lib/resolve-gateway-launch.ts",
    gate: "none",
    why: "per-OS executable resolution",
  },
  { file: "packages/cli/src/lib/spawn-gateway.ts", gate: "none", why: "per-OS spawn flags" },
  {
    file: "packages/cli/src/paths.ts",
    gate: "none",
    why: "per-OS socket path + config/data/extensions dir resolution; no coverage-threshold gate targets packages/cli/src directly",
  },
  {
    file: "packages/gateway/src/connectors/local-auth/local-auth-host.ts",
    gate: "none",
    why: "defaultLocalAuthHostDeps() exposes process.platform as an injected field (LocalAuthHostDeps.platform) so per-OS branching lives in each detector's own pure function under test, never here; no coverage-threshold gate targets src/connectors/local-auth today",
  },
];
