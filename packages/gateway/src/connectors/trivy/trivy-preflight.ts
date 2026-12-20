// Phase 12 slice 3 (Task 3.1): when can the Trivy connector not run AT ALL? `Syncable.preflight()`
// asks this before the scheduler records anything, and a non-null reason pauses the service with
// it, so `nimbus connector status trivy` names what to fix. Every dependency is injected (the
// binary lookup, the sandbox, the clock), so the tests run no process and need no sandbox.
import { realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { NimbusTrivyToml } from "../../config/trivy-toml.ts";
import type { PlatformPaths } from "../../platform/paths.ts";
import type { SandboxRunner } from "../../platform/sandbox/sandbox-runner.ts";
import {
  recoverTrivyCache,
  trivyDatabaseState,
  trivyDatabaseValid,
} from "../lazy-mesh/trivy-cache.ts";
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

/**
 * True when `<cacheDir>/db` is not a usable database: no `metadata.json` that parses with a valid
 * `NextUpdate`, no `trivy.db`, or an entry the cache walk refuses. A database past its `NextUpdate`
 * is still usable (stale), so an offline connector keeps scanning on it.
 */
export function trivyDatabaseMissing(cacheDir: string): boolean {
  return !trivyDatabaseValid(cacheDir);
}

export interface TrivyPreflightDeps {
  /** Read per call, so a changed `[trivy]` section applies without a restart. */
  readonly config: () => NimbusTrivyToml;
  readonly cacheDir: string;
  readonly sandbox: Pick<SandboxRunner, "canConfine">;
  /** Test seam; production: {@link resolveTrivyBinary}. */
  readonly resolveBinary?: (configured: string | undefined) => string | undefined;
  /** Test seam (the per-OS binary read grant); production: `process.platform`. */
  readonly platform?: NodeJS.Platform;
}

/** Why a registered but switched-off Trivy refuses to run (`[trivy] enabled = false` without a restart). */
export const TRIVY_DISABLED_REASON = "Trivy is disabled ([trivy] enabled = false)";

/** Why the binary could not be found (shared with the runner). */
export function trivyNotInstalledReason(configured: string | undefined): string {
  return configured === undefined
    ? 'Trivy is not installed: no "trivy" on PATH; install it or set [trivy] binary to its absolute path'
    : `Trivy is not installed: [trivy] binary (${configured}) is not an executable file`;
}

/** Offline with no usable database (shared with the runner). */
export function trivyDatabaseMissingReason(cacheDir: string): string {
  return `Trivy's vulnerability database is missing; set [trivy] offline = false once, or place one in ${join(cacheDir, "db")}`;
}

/** A database the cache walk refuses (a link, a hard-linked or special file): never called missing. */
export function trivyDatabaseRefusedReason(cacheDir: string, why: string): string {
  return `Trivy's database at ${join(cacheDir, "db")} is refused: it ${why}`;
}

/** Why `<cacheDir>/db` cannot be scanned with (missing, or refused), or `null` when it is usable. */
export function trivyDatabaseReason(cacheDir: string): string | null {
  const s = trivyDatabaseState(cacheDir);
  if (s.state === "valid") return null;
  return s.state === "missing"
    ? trivyDatabaseMissingReason(cacheDir)
    : trivyDatabaseRefusedReason(cacheDir, s.why);
}

/** The scan shape cannot be confined (shared with the runner). */
export function trivyScanUnconfinableReason(why: string): string {
  return `the sandbox cannot confine Trivy on this machine: ${why}`;
}

/** The download shape cannot be confined while online. */
export function trivyDownloadUnconfinableReason(why: string): string {
  return `the sandbox cannot confine Trivy's database download (${why}); updates need a sandbox that can filter the network; set [trivy] offline = true and place a database`;
}

const HOLE = "\u0000";
const escapeRegExp = (s: string): string => s.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
const ANY_CHARS_PATTERN = String.raw`[\s\S]+`;
/** A whole-string matcher for one reason builder, its parameters standing for any non-empty text. */
const reasonTemplate = (built: string): RegExp => {
  const body = built.split(HOLE).map(escapeRegExp).join(ANY_CHARS_PATTERN);
  return new RegExp(`^${body}$`);
};

/**
 * Every reason {@link trivyPreflight} can return, as whole-string matchers built FROM the reason
 * builders themselves (so they cannot drift). Boot clears a Trivy pause only when its recorded reason
 * matches one exactly; an owner's `nimbus connector pause` records no reason and is never cleared.
 */
export const TRIVY_PREFLIGHT_REASONS: readonly RegExp[] = Object.freeze([
  reasonTemplate(TRIVY_DISABLED_REASON),
  reasonTemplate(trivyNotInstalledReason(undefined)),
  reasonTemplate(trivyNotInstalledReason(HOLE)),
  reasonTemplate(trivyScanUnconfinableReason(HOLE)),
  reasonTemplate(trivyDownloadUnconfinableReason(HOLE)),
  reasonTemplate(trivyDatabaseMissingReason(HOLE)),
  reasonTemplate(trivyDatabaseRefusedReason(HOLE, HOLE)),
]);

/** Whether `reason` is, in full, one {@link trivyPreflight} records when it pauses the connector. */
export function isTrivyPreflightReason(reason: string | null | undefined): boolean {
  if (reason === null || reason === undefined) return false;
  return TRIVY_PREFLIGHT_REASONS.some((r) => r.test(reason));
}

/** A reason Trivy cannot run right now, or `null`. In order: enabled, binary, scan policy, download policy, database. */
export function trivyPreflight(deps: TrivyPreflightDeps): string | null {
  const cfg = deps.config();
  if (!cfg.enabled) return TRIVY_DISABLED_REASON;
  const platform = deps.platform ?? process.platform;
  const binary = (deps.resolveBinary ?? ((c) => resolveTrivyBinary(c)))(cfg.binary);
  if (binary === undefined) return trivyNotInstalledReason(cfg.binary);
  const scan = deps.sandbox.canConfine(
    trivyScanPolicyForPreflight(binary, deps.cacheDir, platform),
  );
  if (scan !== null) return trivyScanUnconfinableReason(scan);
  if (!cfg.offline) {
    const download = deps.sandbox.canConfine(trivyDownloadPolicyForPreflight(binary, platform));
    return download === null ? null : trivyDownloadUnconfinableReason(download);
  }
  // T3: finish or undo a swap a crash interrupted before deciding the database is missing.
  recoverTrivyCache(deps.cacheDir);
  return trivyDatabaseReason(deps.cacheDir);
}
