import type { Database } from "bun:sqlite";
import type { Logger } from "pino";
import { defaultRunGitConfigUserEmail } from "../agents/_lib/self-person.ts";
import { loadNimbusGuardFromConfigDir } from "../config/nimbus-toml.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { markGuardStale } from "./fingerprints.ts";
import {
  type GuardContext,
  getGuardContext,
  rememberGuardOwnInputs,
  setGuardContext,
} from "./guard-context.ts";
import {
  abortActiveGuardRebuild,
  endGuardRebuild,
  guardNeedsRebuild,
  rebuildGuardFingerprints,
  tryBeginGuardRebuild,
} from "./guard-rebuild.ts";
import { ensureGuardSalt } from "./guard-salt.ts";
import { bindGuardMailDb } from "./mail-escalation.ts";
import { loadOwnDomains } from "./own-domains.ts";
import { setGuardStaleRepair } from "./stale-repair.ts";

/** How long the boot waits for a rebuild before it opens the IPC server and finishes in the background. */
export const GUARD_BOOT_REBUILD_BUDGET_MS = 20_000;

type BootLog = Pick<Logger, "info" | "error">;

/**
 * The boot's one entry: resolves the fingerprint salt from the Vault (`ensureGuardSalt`), then
 * `bootGuardContext`. Call it only AFTER the index is open, so a newer index is refused before the
 * guard writes anything, the Vault included. A failed salt write throws and stops boot (fail-closed,
 * like `ensureChannelSalt`); no context is set then.
 */
export async function bootGuard(
  db: Database,
  vault: NimbusVault,
  configDir: string,
  sidecarStops: Array<() => void>,
  log?: BootLog,
): Promise<Uint8Array> {
  const salt = await ensureGuardSalt(vault);
  await bootGuardContext(db, configDir, salt, sidecarStops, log);
  return salt;
}

/**
 * Sets the guard context once the salt and the index exist; call before anything can write an item.
 * When the fingerprints were never built, are out of date, or were made under another salt or algorithm
 * version, they are rebuilt here for up to 20 s (checked after every item) before the IPC server listens;
 * a longer rebuild finishes in the background (still "out of date" in `guard.status` until then) and
 * resumes after a restart.
 */
export async function bootGuardContext(
  db: Database,
  configDir: string,
  salt: Uint8Array,
  sidecarStops: Array<() => void> = [],
  log?: Pick<Logger, "info" | "error">,
  tuning: {
    budgetMs?: number;
    batchSize?: number;
    sliceMs?: number;
    /** The owner's `git config user.email`; tests inject it instead of running git. */
    readGitEmail?: () => Promise<string | null>;
  } = {},
): Promise<void> {
  const configured = loadNimbusGuardFromConfigDir(configDir).ownDomains;
  const git = (await (tuning.readGitEmail ?? defaultRunGitConfigUserEmail)())?.trim();
  const gitEmail = git === undefined || git === "" ? null : git;
  rememberGuardOwnInputs(configured, gitEmail);
  const ctx = { salt, own: loadOwnDomains(db, configured, gitEmail) };
  bindGuardMailDb(db);
  setGuardContext(ctx);
  // A stale mark at runtime starts a background rebuild (M-11); none starts after shutdown.
  setGuardStaleRepair(() => repairInBackground(db, ctx, tuning, log));
  // The second aborts whichever rebuild holds the flag (this boot's, a repair's or a later `guard.rebuild`) at shutdown.
  sidecarStops.push(
    () => setGuardStaleRepair(undefined),
    () => abortActiveGuardRebuild(),
  );
  const stop = guardNeedsRebuild(db, salt) ? tryBeginGuardRebuild() : undefined;
  if (stop !== undefined) {
    let finished = false;
    try {
      const res = await runRebuild(
        db,
        ctx,
        {
          budgetMs: tuning.budgetMs ?? GUARD_BOOT_REBUILD_BUDGET_MS,
          batchSize: tuning.batchSize,
          sliceMs: tuning.sliceMs,
          signal: stop.signal,
        },
        log,
      );
      finished = res.complete;
    } catch (e) {
      logFailure(db, e, log);
      finished = true; // nothing to continue: the next boot resumes from the cursor
    }
    if (finished) {
      endGuardRebuild();
    } else {
      log?.info("guard: fingerprinting continues in the background");
      // Same single-flight flag as `guard.rebuild`: held until this finishes.
      void runRebuild(
        db,
        ctx,
        { signal: stop.signal, batchSize: tuning.batchSize, sliceMs: tuning.sliceMs },
        log,
      )
        .catch((e: unknown) => logFailure(db, e, log))
        .finally(endGuardRebuild);
    }
  }
  // The context is deliberately NOT cleared at shutdown: `sidecarStops` runs before the sync scheduler
  // stops, and an item a sync still writes then must be fingerprinted, not left without rows.
}

/**
 * The runtime repair: the same single-flight background rebuild as the boot's, with the live context. Does
 * nothing and returns false when a rebuild already holds the flag; the request is then made again when that
 * rebuild releases it (`stale-repair.ts`).
 */
function repairInBackground(
  db: Database,
  bootCtx: GuardContext,
  tuning: { batchSize?: number; sliceMs?: number },
  log: BootLog | undefined,
): boolean {
  const stop = tryBeginGuardRebuild();
  if (stop === undefined) return false;
  log?.info("guard: fingerprints were marked stale; rebuilding in the background");
  void runRebuild(
    db,
    getGuardContext() ?? bootCtx,
    { signal: stop.signal, batchSize: tuning.batchSize, sliceMs: tuning.sliceMs },
    log,
  )
    .catch((e: unknown) => logFailure(db, e, log))
    .finally(endGuardRebuild);
  return true;
}

async function runRebuild(
  db: Database,
  ctx: GuardContext,
  opts: {
    budgetMs?: number;
    signal?: AbortSignal;
    batchSize?: number | undefined;
    sliceMs?: number | undefined;
  },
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
      `guard: fingerprints rebuilt (${String(res.items)} items walked in this run, ${String(res.marked)} marked as customer items in this run) in ${String(Date.now() - started)} ms`,
    );
  }
  return res;
}

/**
 * Marks the fingerprints stale, then logs. A failure inside a batch leaves the in-progress flag, but one in
 * the rebuild's first transaction rolls that flag back with it, which would leave rows made under another
 * salt or version reading as current; the stale mark, written outside that transaction, keeps them out of
 * date until a later rebuild completes. `markGuardStale` never throws (an index refusing every write stays
 * a stated bound).
 */
function logFailure(db: Database, e: unknown, log: BootLog | undefined): void {
  markGuardStale(db);
  log?.error(`guard: fingerprint rebuild failed: ${e instanceof Error ? e.message : String(e)}`);
}
