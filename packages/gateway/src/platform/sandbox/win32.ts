import { type ChildProcess, execFile, spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { win32 as win32Path } from "node:path";
import { sidecarSearchDirs } from "../sidecar-dirs.ts";
import { canonicalPath, canonicalPolicyPaths } from "./canonical-path.ts";
import { consoleStreamsHandedDown, type IsConsole } from "./console-streams.ts";
import type { SandboxPolicy } from "./sandbox-policy.ts";
import type { SandboxRunner, SandboxSpawnOptions } from "./sandbox-runner.ts";
import { buildHelperArgv } from "./win32-argv.ts";
import { attachGrantReleaseIf, type HelperRun, releaseGrantsFor } from "./win32-release.ts";

export { profileNameFor } from "./win32-argv.ts";

const HELPER_EXE = "nimbus-sandbox-helper.exe";

/**
 * A set `NIMBUS_SANDBOX_HELPER_PATH` is returned verbatim (never falls through; `probeHelper`
 * fails closed when it is missing). Otherwise the first sidecar directory holding the helper,
 * else the beside-the-exe default, so "not found at" still names a path.
 */
export function helperPath(
  execPath: string = process.execPath,
  env: Readonly<Record<string, string | undefined>> = process.env,
  exists: (p: string) => boolean = existsSync,
): string {
  const override = env["NIMBUS_SANDBOX_HELPER_PATH"];
  // An empty value is deliberately still a SET override (fail-closed): never fall through on it.
  if (override !== undefined) return override;
  const dirs = sidecarSearchDirs(execPath, env, "win32", win32Path);
  const hit = dirs.map((d) => win32Path.join(d, HELPER_EXE)).find((p) => exists(p));
  return hit ?? win32Path.join(win32Path.dirname(execPath), HELPER_EXE);
}

interface HelperState {
  available: boolean;
  reason: string | null;
}

function probeHelper(path: string): HelperState {
  if (!existsSync(path)) {
    return { available: false, reason: `nimbus-sandbox-helper.exe not found at ${path}` };
  }
  try {
    const r = spawnSync(path, ["--check-caps"], { encoding: "utf8", windowsHide: true });
    if (r.status === 0 && r.stdout.trim() === "OK") return { available: true, reason: null };
    const stderr = (r.stderr ?? "").trim();
    return {
      available: false,
      reason: `nimbus-sandbox-helper.exe cannot create an AppContainer profile: ${
        stderr === "" ? "<no stderr>" : stderr
      }`,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { available: false, reason: `nimbus-sandbox-helper.exe probe failed: ${msg}` };
  }
}

/**
 * The slice of node's `execFile` that `helperRunner` uses. Injectable so the exit-code-to-promise
 * mapping is testable without spawning a process — spawning one from inside a `bun test --parallel`
 * worker is what hung the macOS CI leg (see `win32-release.test.ts`).
 */
export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: { windowsHide: boolean },
  callback: (error: Error | null) => void,
) => unknown;

/** Run the helper asynchronously, hidden, rejecting on a non-zero exit. */
export function helperRunner(path: string, execFileImpl: ExecFileLike = execFile): HelperRun {
  return (argv) =>
    new Promise<void>((resolve, reject) => {
      execFileImpl(path, argv, { windowsHide: true }, (err) =>
        err === null ? resolve() : reject(err),
      );
    });
}

export function createWin32SandboxRunner(
  deps: { /** Tests only. Production asks the OS. */ isConsole?: IsConsole } = {},
): SandboxRunner {
  const path = helperPath();
  const helper = probeHelper(path);

  return {
    platform: "win32",
    spawn(cmd: string, args: string[], opts: SandboxSpawnOptions): ChildProcess {
      // I15 fail-closed: no helper means no enforceable confinement, so refuse rather than
      // spawn unconfined. This is the same posture the pre-implementation stub had; what
      // changes is that it is now conditional on a measured fact rather than permanent.
      if (!helper.available) {
        throw new Error(
          `refusing to spawn unsandboxed on Windows: ${helper.reason ?? "helper unavailable"}`,
        );
      }
      // Canonicalise before BOTH the grant and the spawn, and to the SAME value — an ACL applied
      // to one spelling of a directory while the child runs in another is the failure this
      // prevents. See canonical-path.ts for the 8.3 short-name case that made it real.
      // A console handed to the helper keeps the child on it, where it can stop every process on
      // that console and read and write it (see console-streams.ts). Refused here, the one place
      // every launch of a sandboxed child passes, and before any grant is made.
      const consoles = consoleStreamsHandedDown(opts.stdio, deps.isConsole);
      if (consoles.length > 0) {
        throw new Error(
          `refusing to hand this process's console to a sandboxed child (${consoles.join(", ")}): pass a pipe and copy it`,
        );
      }
      const cwd = canonicalPath(opts.cwd);
      const policy = canonicalPolicyPaths(opts.policy);
      const argv = [...buildHelperArgv(policy, { cwd }), cmd, ...args];
      // Hides the console Windows allocates for this child of the console-less Gateway.
      // Purely about window visibility: it is not part of the AppContainer confinement and
      // does not alter the helper argv, the ACL grant, or the stdio the helper forwards.
      const child = spawn(path, argv, { env: opts.env, cwd, stdio: opts.stdio, windowsHide: true });
      // The SAME canonicalised cwd and policy the grant used: releasing a different spelling of a
      // directory would leave the real ACE in place. See win32-release.ts for why this is driven
      // from here rather than from inside the helper.
      attachGrantReleaseIf(opts.releaseGrantsOnExit, child, () =>
        releaseGrantsFor(helperRunner(path), policy, { cwd }),
      );
      return child;
    },
    isFullyActive(): boolean {
      return helper.available;
    },
    // No helper means `spawn` above refuses, whatever the policy declares.
    networkRefused: () => !helper.available,
    // Nothing is missing when the helper is present, but `internetClient` cannot name a host.
    networkScope: () => "all_or_nothing",
    degradedReason(): string | null {
      if (!helper.available) return helper.reason;
      // Per-host network filtering would need a WFP callout driver with kernel-mode signing.
      // Documented and accepted; see docs/sandbox.md#platform-asymmetry.
      return "Windows: per-host network filtering is all-or-nothing (AppContainer internetClient); see docs/sandbox.md#platform-asymmetry";
    },
    canConfine(): string | null {
      // Unlike Linux, the helper here IS the confinement: it creates the AppContainer profile and
      // applies the ACLs. Without it `spawn` refuses outright (I15), so no policy is enforceable.
      if (!helper.available) return helper.reason;
      // A multi-host policy cannot be honoured exactly — AppContainer's `internetClient` is
      // all-or-nothing — but that is the documented, accepted platform asymmetry rather than a
      // missing component, and `degradedReason()` already reports it. It does not make the policy
      // unenforceable, so it is not reported here. A no-network policy is exact either way.
      return null;
    },
  };
}

export function capabilitiesForPolicy(policy: SandboxPolicy): string[] {
  return policy.permissions.network.length > 0 ? ["internetClient"] : [];
}
