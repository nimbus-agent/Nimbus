import type { Database } from "bun:sqlite";
import type { Logger } from "pino";
import { defaultRunGitConfigUserEmail } from "../agents/_lib/self-person.ts";
import { loadNimbusGuardFromConfigDir } from "../config/nimbus-toml.ts";
import { type GuardContext, rememberGuardOwnInputs, setGuardContext } from "./guard-context.ts";
import {
  endGuardRebuild,
  guardNeedsRebuild,
  rebuildGuardFingerprints,
  tryBeginGuardRebuild,
} from "./guard-rebuild.ts";
import { loadOwnDomains } from "./own-domains.ts";

/** How long the boot waits for a rebuild before it opens the IPC server and finishes in the background. */
export const GUARD_BOOT_REBUILD_BUDGET_MS = 20_000;

type BootLog = Pick<Logger, "info" | "error">;

/**
 * Sets the guard context once the salt and the index exist; call before anything can write an item.
 * When the fingerprints were never built, are stale, or were made under another salt, they are rebuilt
 * here for up to 20 s before the IPC server listens; a longer rebuild finishes in the background (still
 * "out of date" in `guard.status` until then) and resumes after a restart.
 */
export async function bootGuardContext(
  db: Database,
  configDir: string,
  salt: Uint8Array,
  sidecarStops: Array<() => void> = [],
  log?: Pick<Logger, "info" | "error">,
  tuning: { budgetMs?: number; batchSize?: number } = {},
): Promise<void> {
  const configured = loadNimbusGuardFromConfigDir(configDir).ownDomains;
  const git = (await defaultRunGitConfigUserEmail())?.trim();
  const gitEmail = git === undefined || git === "" ? null : git;
  rememberGuardOwnInputs(configured, gitEmail);
  const ctx = { salt, own: loadOwnDomains(db, configured, gitEmail) };
  setGuardContext(ctx);
  if (guardNeedsRebuild(db, salt) && tryBeginGuardRebuild()) {
    const stop = new AbortController();
    sidecarStops.push(() => stop.abort());
    let finished = false;
    try {
      const res = await runRebuild(
        db,
        ctx,
        { budgetMs: tuning.budgetMs ?? GUARD_BOOT_REBUILD_BUDGET_MS, batchSize: tuning.batchSize },
        log,
      );
      finished = res.complete;
    } catch (e) {
      logFailure(e, log);
      finished = true; // nothing to continue: the next boot resumes from the cursor
    }
    if (finished) {
      endGuardRebuild();
    } else {
      log?.info("guard: fingerprinting continues in the background");
      // Same single-flight flag as `guard.rebuild`: held until this finishes.
      void runRebuild(db, ctx, { signal: stop.signal, batchSize: tuning.batchSize }, log)
        .catch((e: unknown) => logFailure(e, log))
        .finally(endGuardRebuild);
    }
  }
  // Torn down with the other module-level state at gateway shutdown (`disposeSidecars`).
  sidecarStops.push(() => setGuardContext(undefined));
}

async function runRebuild(
  db: Database,
  ctx: GuardContext,
  opts: { budgetMs?: number; signal?: AbortSignal; batchSize?: number | undefined },
  log: BootLog | undefined,
): Promise<{ complete: boolean }> {
  const started = Date.now();
  const res = await rebuildGuardFingerprints(db, ctx, {
    ...opts,
    onProgress: (done, total) =>
      log?.info(`guard: fingerprinting ${String(done)}/${String(total)} items`),
  });
  if (res.complete) {
    log?.info(
      `guard: fingerprints rebuilt (${String(res.items)} items, ${String(res.marked)} customer) in ${String(Date.now() - started)} ms`,
    );
  }
  return res;
}

/** The rows stay stale (the rebuild set the mark first), so `guard.status` says out of date. */
function logFailure(e: unknown, log: BootLog | undefined): void {
  log?.error(`guard: fingerprint rebuild failed: ${e instanceof Error ? e.message : String(e)}`);
}
