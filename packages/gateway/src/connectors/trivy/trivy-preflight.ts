// Phase 12 slice 3 (Task 3.1): when can the Trivy connector not run AT ALL? `Syncable.preflight()`
// asks this before the scheduler records anything, and a non-null reason pauses the service with
// it, so `nimbus connector status trivy` names what to fix. Every dependency is injected (the
// binary lookup, the sandbox, the clock), so the tests run no process and need no sandbox.
import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { NimbusTrivyToml } from "../../config/trivy-toml.ts";
import type { PlatformPaths } from "../../platform/paths.ts";
import type { SandboxRunner } from "../../platform/sandbox/sandbox-runner.ts";
import {
  trivyDownloadPolicyForPreflight,
  trivyScanPolicyForPreflight,
} from "../lazy-mesh/trivy-policy.ts";

/** The gateway-owned database cache: a sibling of the sandbox directory, never under `dataDir`. */
export function trivyCachePath(paths: Pick<PlatformPaths, "sandboxDir">): string {
  return join(dirname(paths.sandboxDir), "trivy-cache");
}

/**
 * The binary to run, realpath-resolved, or `undefined`. A configured path is used as given (no PATH
 * fallback: a wrong `[trivy] binary` fails closed); with none, `trivy` on `PATH`.
 */
export function resolveTrivyBinary(
  configured: string | undefined,
  which: (name: string) => string | null = (n) => Bun.which(n),
): string | undefined {
  const candidate = configured ?? which("trivy");
  if (candidate === null) return undefined;
  try {
    const real = realpathSync(candidate);
    return statSync(real).isFile() ? real : undefined;
  } catch {
    return undefined;
  }
}

function nextUpdateOf(metadataPath: string): number | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(metadataPath, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const next = (parsed as Record<string, unknown>)["NextUpdate"];
    if (typeof next !== "string") return undefined;
    const ms = Date.parse(next);
    return Number.isFinite(ms) ? ms : undefined;
  } catch {
    return undefined;
  }
}

/**
 * True when `<cacheDir>/db` is not a usable database: no `metadata.json` that parses with a valid
 * `NextUpdate`, or no `trivy.db`. A database past its `NextUpdate` is still usable (stale), so an
 * offline connector keeps scanning on it.
 */
export function trivyDatabaseMissing(cacheDir: string): boolean {
  const dir = join(cacheDir, "db");
  if (nextUpdateOf(join(dir, "metadata.json")) === undefined) return true;
  try {
    return !statSync(join(dir, "trivy.db")).isFile();
  } catch {
    return true;
  }
}

export interface TrivyPreflightDeps {
  /** Read per call, so a changed `[trivy]` section applies without a restart. */
  readonly config: () => NimbusTrivyToml;
  readonly cacheDir: string;
  readonly sandbox: Pick<SandboxRunner, "canConfine">;
  /** Test seam; production: {@link resolveTrivyBinary}. */
  readonly resolveBinary?: (configured: string | undefined) => string | undefined;
}

/** Why a registered but switched-off Trivy refuses to run (`[trivy] enabled = false` without a restart). */
export const TRIVY_DISABLED_REASON = "Trivy is disabled ([trivy] enabled = false)";

/** A reason Trivy cannot run right now, or `null`. In order: enabled, binary, scan policy, download policy, database. */
export function trivyPreflight(deps: TrivyPreflightDeps): string | null {
  const cfg = deps.config();
  if (!cfg.enabled) return TRIVY_DISABLED_REASON;
  const binary = (deps.resolveBinary ?? ((c) => resolveTrivyBinary(c)))(cfg.binary);
  if (binary === undefined) {
    return cfg.binary === undefined
      ? 'Trivy is not installed: no "trivy" on PATH; install it or set [trivy] binary to its absolute path'
      : `Trivy is not installed: [trivy] binary (${cfg.binary}) is not an executable file`;
  }
  const scan = deps.sandbox.canConfine(trivyScanPolicyForPreflight(binary, deps.cacheDir));
  if (scan !== null) return `the sandbox cannot confine Trivy on this machine: ${scan}`;
  if (!cfg.offline) {
    const download = deps.sandbox.canConfine(trivyDownloadPolicyForPreflight(binary));
    if (download !== null) {
      return `the sandbox cannot confine Trivy's database download (${download}); updates need a sandbox that can filter the network; set [trivy] offline = true and place a database`;
    }
    return null;
  }
  if (trivyDatabaseMissing(deps.cacheDir)) {
    return `Trivy's vulnerability database is missing; set [trivy] offline = false once, or place one in ${join(deps.cacheDir, "db")}`;
  }
  return null;
}
