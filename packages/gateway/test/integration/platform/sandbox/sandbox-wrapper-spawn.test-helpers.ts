// The prerequisite check, the temp tree and policy, and the child processes of the real spawns
// through the `__nimbus-sandbox` role.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  SANDBOX_CWD_ENV,
  SANDBOX_POLICY_ENV,
  type SandboxPolicy,
} from "../../../../src/platform/sandbox/sandbox-policy.ts";
import {
  reportLauncherError,
  type WrapperRun,
} from "./sandbox-wrapper-spawn.diagnostics.test-helpers.ts";

export const GATEWAY_ENTRY = resolve(import.meta.dir, "../../../../src/index.ts");
export const REPO_ROOT = realpathSync(resolve(import.meta.dir, "../../../../../.."));

/**
 * On Windows the helper must exist for the spawn to be permitted at all (I15 fail-closed).
 * Same override precedence `helperPath()` (win32.ts) uses in production, so this test's own
 * readiness check and the child gateway process it spawns always agree on which binary is meant.
 */
const WIN_HELPER =
  process.env["NIMBUS_SANDBOX_HELPER_PATH"] ??
  resolve(import.meta.dir, "../../../../src-native/sandbox-helper-win32/nimbus-sandbox-helper.exe");
/**
 * Resolve `bwrap` the way the Linux runner does — through `PATH` — rather than at a fixed
 * `/usr/bin/bwrap`. The guard must answer the same question production asks ("can this spawn
 * find bwrap?"); a path check answers a narrower one, and on any distro that installs it
 * elsewhere (`/usr/local/bin` on a source build, Nix, a container image with a different prefix)
 * the two disagree — the guard would hard-fail CI on a machine where every case would have passed.
 */
function findBwrap(): string | null {
  const r = spawnSync("sh", ["-c", "command -v bwrap"], { encoding: "utf8" });
  const p = (r.stdout ?? "").trim();
  return r.status === 0 && p !== "" ? p : null;
}
export const IS_WIN = process.platform === "win32";

/**
 * `null` when this platform can actually run a real sandboxed spawn; otherwise the exact reason,
 * named precisely enough to act on (never a bare "precondition unmet").
 *
 * This distinction is the whole point of Fix 2 in `sandbox-wrapper-spawn.test.ts`: a missing
 * dependency must never be indistinguishable from "everything passed" in a CI summary — that
 * indistinguishability is exactly what let the original Windows defect survive a green three-OS
 * matrix.
 */
function missingPrerequisite(): string | null {
  if (IS_WIN) {
    return existsSync(WIN_HELPER) ? null : `Windows sandbox helper not found at ${WIN_HELPER}`;
  }
  if (process.platform === "linux") {
    return findBwrap() === null ? "bwrap not found on PATH" : null;
  }
  return null; // macOS: sandbox-exec ships by default, nothing to install.
}

export const MISSING = missingPrerequisite();
export const READY = MISSING === null;

/**
 * Sandbox-denied exit code used by every out-of-policy child script below.
 *
 * A bare uncaught exception is not good enough here: measured on Bun 1.3.14, a synchronous
 * uncaught exception does not reliably produce a non-zero exit code, so asserting merely
 * `status !== 0` after one can pass while testing nothing — in the one assertion that
 * distinguishes a sandbox test from a mere spawn test. Every "refused" child below instead uses
 * an explicit try/catch that exits with one of these two distinctive codes, and the test asserts
 * the exact denied code, not just non-zero — so "correctly denied" is distinguishable from "the
 * process died for some other reason".
 */
export const DENIED_CODE = 77;
export const UNEXPECTED_SUCCESS_CODE = 0;

/**
 * Directory containing the Linux/macOS sandboxed child binary (`process.execPath`, i.e. the Bun
 * binary itself — see `childProcess()` below). Not bound by any of `buildBwrapArgv`'s fixed
 * binds (`/usr`, `/etc`, `/lib`[64], `/dev`, tmpfs `/tmp`, cwd) on a GitHub-hosted runner, where
 * `oven-sh/setup-bun` installs Bun under `~/.bun` — outside all of them. Reachability has to come
 * from the policy itself, which is the mechanism this suite exists to exercise, so the policy
 * below grants read access to this directory explicitly rather than the test being made to pass
 * only inside a container image that happens to place Bun under `/usr/local/bin`.
 */
const childBinaryDir = dirname(process.execPath);

/**
 * The runtime's own home tree — `~/.bun`, one level above `~/.bun/bin`.
 *
 * Bun reads its global config and cache at startup (`bunfig.toml`, `install/cache`), not only the
 * binary out of `bin/`. Granting the binary's directory alone leaves those denied, and on macOS
 * the result is an abort with no stderr rather than a diagnosable error.
 *
 * Declared in the POLICY rather than baked into the SBPL profile on purpose: this is a statement
 * about what this particular child needs, which is exactly what a policy is for. The production
 * macOS child is a compiled binary with no such tree, so putting it in the profile would grant
 * every extension a path only this test's child uses.
 */
const childRuntimeHome = dirname(childBinaryDir);

/**
 * darwin ONLY. On Windows the helper writes an ACE per granted path, and `~/.bun` carries
 * `install/cache` — thousands of entries. Granting it there made every spawn hang until the test
 * timeout killed it (`status: null`, no output), turning a macOS fix into a Windows regression.
 * The Windows child is `powershell.exe` and needs nothing from the Bun tree anyway.
 */
const RUNTIME_HOME_GRANT = process.platform === "darwin" ? [childRuntimeHome] : [];

/** A fresh temp tree and the policy over it. Each calling file removes its own `root`. */
export function createWrapperTree() {
  // Real, unique temp root — never a subdirectory of the live Gateway data dir
  // (%LOCALAPPDATA%\Nimbus / %APPDATA%\Nimbus), which is read-only test-data territory. Removed in
  // afterAll by its own full path only (see the temp-dir leak audit, #972/#973).
  //
  // realpathSync'd immediately: on macOS, mkdtempSync(tmpdir()) returns a `/var/folders/...` path,
  // but the SBPL profile's `subpath` matching (darwin.ts) sees the kernel-resolved
  // `/private/var/folders/...` — `/var` is itself a symlink to `/private/var`. Granting the
  // unresolved path and then using it as both the SBPL subpath AND the child's actual cwd leaves
  // the two disagreeing, so the sandbox denies a spawn this policy is supposed to allow. Resolving
  // once here keeps every derived path (`work`, `outside`) consistent with what the kernel sees.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "nimbus-wrapper-spawn-")));
  const work = join(root, "work");
  const outside = join(root, "outside");
  mkdirSync(work, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "secret.txt"), "do-not-read-me");

  function policy(): SandboxPolicy {
    return {
      id: "com.nimbus.wrapper-test",
      permissions: {
        network: [],
        filesystem: { read: [work, childBinaryDir, ...RUNTIME_HOME_GRANT], write: [work] },
      },
    };
  }

  return { root, work, outside, policy };
}

export function runThroughWrapper(
  p: SandboxPolicy,
  cwd: string,
  argv: readonly string[],
): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [GATEWAY_ENTRY, "__nimbus-sandbox", ...argv], {
    encoding: "utf8",
    env: {
      ...process.env,
      [SANDBOX_POLICY_ENV]: JSON.stringify(p),
      [SANDBOX_CWD_ENV]: cwd,
      ...(IS_WIN ? { NIMBUS_SANDBOX_HELPER_PATH: WIN_HELPER } : {}),
    },
  });
  const run: WrapperRun = {
    argv,
    cwd,
    policy: p,
    status: r.status,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
  };
  reportLauncherError(run);
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

/**
 * Windows child bodies use only PowerShell LANGUAGE features and .NET statics — never a cmdlet.
 *
 * Measured, not stylistic. Inside the AppContainer on the `windows-2025` runner, PowerShell
 * starts and exits 0 but its command table is EMPTY: `Write-Output 'x'` fails with
 * `CommandNotFoundException`, so the child produced no stdout and the round-trip assertion saw
 * `""`. Command discovery has to read `$PSHOME`, which the container does not grant; type
 * resolution and operators do not, because they are served by already-loaded assemblies.
 *
 * The third case matters most. `refuses a path the policy does not grant` used
 * `Get-Content ... -ErrorAction Stop` inside a `try`, so a MISSING CMDLET threw and was caught by
 * the same `catch` a denied read would hit — the test exited `DENIED_CODE` and passed without the
 * sandbox denying anything. That is the one test which, by its own comment, makes this a sandbox
 * suite rather than a spawn suite, and on CI it was passing vacuously.
 * `[IO.File]::ReadAllBytes` throws on a real ACL denial and cannot be confused with a resolution
 * failure.
 *
 * Keep it that way: a cmdlet added here re-opens both holes at once.
 */
/**
 * A PowerShell single-quoted literal, with embedded apostrophes doubled.
 *
 * Reachable, not hypothetical: every path interpolated below is derived from `os.tmpdir()`, which
 * on Windows is `C:\Users\<user>\AppData\Local\Temp`. A user named `O'Connor` ends the literal
 * early and the script fails to parse — the child would then exit non-zero for a parse error while
 * the denial test asserts the DENIED code, so it would fail with a misleading reason on exactly
 * one developer's machine and nowhere else.
 *
 * Doubling is the escape PowerShell defines for a single-quoted string; there are no others to
 * handle, because a single-quoted literal interpolates nothing.
 */
export function psQuote(s: string): string {
  return s.replace(/'/g, "''");
}

export const PS_WRITE = (s: string): string => `[Console]::Out.Write('${s}')`;

/**
 * Separator for the argv round-trip: U+0001, which no argument under test contains.
 *
 * Both platforms emit the same joined form so ONE assertion covers both. It replaces
 * `$args | ConvertTo-Json -Compress` on Windows — another cmdlet, and one whose failure showed up
 * as a JSON parse error in the assertion rather than as anything about argv. A join preserves
 * quotes, spaces and trailing backslashes byte-for-byte, which is the property this pins.
 */
export const ARGV_SEP = String.fromCharCode(1);
export const PS_WRITE_ARGV = "[Console]::Out.Write(($args -join [char]1))";
export const JS_WRITE_ARGV =
  "process.stdout.write(process.argv.slice(2).join(String.fromCharCode(1)))";

/**
 * The child process the sandbox spawns, chosen per platform — this is the one place this file
 * deliberately departs from a uniform "spawn the same script everywhere" shape.
 *
 * On Linux/macOS the child is Bun running a small `.js` file. Faithful: a real extension's entry
 * point is `bun <script>`.
 *
 * On Windows the child is a plain Win32 binary (`powershell.exe -File <script>.ps1`) — NOT Bun.
 * Measured (see `src-native/sandbox-helper-win32/README.md`, "Consequence, measured rather than
 * assumed"): a `bun <script>` child cannot start under a cwd nested inside the user profile — it
 * fails at startup with `CouldntReadCurrentDirectory`. What exactly Bun does at startup to
 * trigger this is NOT fully pinned down — a `package.json` placed at the leaf does not stop the
 * failure, which is what the README's measurement disproves about the naive "walks upward to
 * `C:\Users`, whose DACL can't be rewritten" explanation. A plain Win32 console app has no such
 * startup requirement and runs fine through the identical helper invocation at the identical
 * path with identical grants — which is what attributes the failure to Bun's own startup, not to
 * the sandbox. Using `powershell.exe` here is also the faithful choice for what this test is
 * meant to stand in for: the production Windows child is the compiled
 * `nimbus-gateway.exe __nimbus-connector <id>`, which likewise has no script path and behaves
 * like this Win32 case — Bun-running-a-script is the unfaithful shape on Windows, not the other
 * way around.
 */
export function childProcess(dir: string, name: string, body: string): { argv: string[] } {
  if (IS_WIN) {
    const scriptPath = join(dir, `${name}.ps1`);
    writeFileSync(scriptPath, body);
    return {
      argv: [
        "powershell.exe",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        scriptPath,
      ],
    };
  }
  const scriptPath = join(dir, `${name}.js`);
  writeFileSync(scriptPath, body);
  return { argv: [process.execPath, scriptPath] };
}
