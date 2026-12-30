import type { ChildProcess } from "node:child_process";
import { isAbsolute, resolve as resolvePath } from "node:path";
import type { PreflightCommandConfig } from "../config/nimbus-toml.ts";
import { extensionProcessEnv } from "../extensions/spawn-env.ts";
import {
  createSandboxRunner,
  type SandboxPolicy,
  type SandboxRunner,
} from "../platform/sandbox/index.ts";

export interface PreflightRunParams {
  readonly ref: string;
  readonly changedSurface: readonly string[];
}
export interface PreflightRunResult {
  readonly passed: boolean;
  readonly summary: string;
  readonly durationMs: number;
}
export interface PreflightRunnerDeps {
  /** DI seam — defaults to the real per-OS sandbox runner. */
  readonly createRunner?: () => Promise<SandboxRunner>;
  readonly now?: () => number;
}

/**
 * The folder the command runs in. It is OWNER-controlled local config (never caller-supplied), so this
 * is a foot-gun guard, not a caller boundary: an absolute path, so that the sandbox policy grants a
 * concrete root, never the gateway process's incidental cwd or a surprising relative path.
 */
export function preflightFolder(cfg: PreflightCommandConfig): string {
  return isAbsolute(cfg.cwd) ? cfg.cwd : resolvePath(cfg.cwd);
}

/** Minimal policy that grants the sandbox ONLY the configured cwd (no network, no other roots). */
function preflightPolicy(cwd: string): SandboxPolicy {
  return {
    id: "nimbus.preflight",
    permissions: { network: [], filesystem: { read: [cwd], write: [cwd] } },
  };
}

function awaitExit(
  child: ChildProcess,
  timeoutMs: number,
): Promise<{ code: number | null; timedOut: boolean }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      resolve({ code: null, timedOut: true });
    }, timeoutMs);
    timer.unref?.();
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, timedOut: false });
    });
    child.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

/**
 * I24 data plane: run the LOCALLY-configured command in the per-OS sandbox with the validated
 * params as env vars (never shell-interpolated, never as paths). Hard timeout kills the process.
 */
export async function runPreflightCommand(
  cfg: PreflightCommandConfig,
  params: PreflightRunParams,
  deps: PreflightRunnerDeps = {},
): Promise<PreflightRunResult> {
  const now = deps.now ?? Date.now;
  const start = now();
  const elapsed = () => now() - start;
  try {
    const runner = await (deps.createRunner ?? createSandboxRunner)();
    const cwd = preflightFolder(cfg);
    // The I1 baseline (PATH, SystemRoot, a temporary folder) and nothing secret. Without SystemRoot
    // Windows starts no program at all, and every check would read as failed.
    const env = extensionProcessEnv({
      NIMBUS_PREFLIGHT_REF: params.ref,
      NIMBUS_PREFLIGHT_SURFACE: params.changedSurface.join(","),
    });
    const child = runner.spawn(cfg.command, [...cfg.args], {
      policy: preflightPolicy(cwd),
      env,
      cwd,
      stdio: "ignore",
    });
    const { code, timedOut } = await awaitExit(child, cfg.timeoutSeconds * 1000);
    if (timedOut) {
      return {
        passed: false,
        summary: `timed out after ${cfg.timeoutSeconds}s`,
        durationMs: elapsed(),
      };
    }
    // No exit code: something killed the command (out of memory, a crash). It proved nothing.
    if (code === null) {
      return { passed: false, summary: "stopped before it finished", durationMs: elapsed() };
    }
    return {
      passed: code === 0,
      summary: code === 0 ? "passed" : `failed (exit ${code})`,
      durationMs: elapsed(),
    };
  } catch {
    return { passed: false, summary: "preflight could not run", durationMs: elapsed() };
  }
}
