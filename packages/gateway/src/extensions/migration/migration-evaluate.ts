/**
 * The first half of the state machine: for each continuity entry, settle what is already installed
 * or staged, else fetch, verify and stage the package and leave it awaiting the owner. Nothing here
 * installs or grants.
 */

import type { Database } from "bun:sqlite";
import type { Logger } from "pino";
import { errorText } from "../../util/error-text.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import type { ContinuityEntry } from "../continuity/continuity-table.ts";
import type { ExtensionRunGrantEnv } from "../extension-run-grants.ts";
import type { ExtensionInstallApprover } from "../install-from-local.ts";
import { BUILTIN_REGISTRY_NAME, type BuiltinRegistryConfig } from "../registry/builtin-registry.ts";
import {
  fetchVerifiedRegistryPackage,
  type InstallFromRegistryDeps,
  type VerifiedRegistryPackage,
} from "../registry/install-from-registry.ts";
import { driftError, driftFrom } from "./migration-drift.ts";
import type { InstalledCheck } from "./migration-installed.ts";
import {
  awaitingApprovalReason,
  displayNameOf,
  failedReason,
  notOfficialText,
  pauseLegacyService,
  prepareFailureText,
  runtimeOffReason,
  staleGrantText,
} from "./migration-reasons.ts";
import type { createMigrationResume } from "./migration-resume.ts";
import { type StageCheck, TAMPERED } from "./migration-stage.ts";
import {
  finishMigration,
  getMigrationByLegacyService,
  type MigrationRow,
  recordMigrationAlreadyInstalled,
  recordMigrationFailed,
  recordMigrationPrepared,
  reopenDeclinedMigration,
} from "./migration-store.ts";

/** The engine's state and collaborators that evaluation works with. */
export interface MigrationEvaluatorContext {
  readonly deps: {
    readonly vault: NimbusVault;
    readonly env: ExtensionRunGrantEnv;
    readonly runtimeEnabled: boolean;
    readonly now: () => number;
    readonly logger?: Pick<Logger, "info" | "warn">;
  };
  readonly db: Database;
  readonly table: readonly ContinuityEntry[];
  readonly builtin: BuiltinRegistryConfig | null;
  readonly isBundled: (serviceId: string) => boolean;
  readonly newId: () => string;
  /** Legacy service ids with a prepare or an accept in flight; shared with accept. */
  readonly busy: Set<string>;
  readonly pathFree: (text: string) => string;
  readonly digestOrNull: (root: string) => string | null;
  readonly stageDirFor: (id: string) => string;
  readonly removeStage: (id: string) => void;
  readonly checkStage: (row: MigrationRow) => StageCheck;
  readonly checkInstalled: (entry: ContinuityEntry) => InstalledCheck;
  readonly resumeInstalled: ReturnType<typeof createMigrationResume>["resumeInstalled"];
  readonly installDeps: (
    reg: BuiltinRegistryConfig,
    approve: ExtensionInstallApprover,
  ) => InstallFromRegistryDeps;
}

/** `reopen` also re-prepares a declined row (`migrate retry`). */
export function createMigrationEvaluator(
  ctx: MigrationEvaluatorContext,
): (reopen: boolean) => Promise<void> {
  const { deps, db, table, builtin, isBundled, newId, busy, pathFree, digestOrNull } = ctx;
  const { stageDirFor, removeStage, checkStage, checkInstalled, resumeInstalled, installDeps } =
    ctx;

  /** Every credential the entry maps is non-blank in the Vault. The value is never kept. */
  const legacyConfigured = async (entry: ContinuityEntry): Promise<boolean> => {
    const keys = Object.values(entry.credentials);
    if (keys.length === 0) return false;
    for (const key of keys) {
      const v = await deps.vault.get(key); // NOSONAR S9382: sequential, a handful of keys
      if (v === null || v.trim() === "") return false;
    }
    return true;
  };

  /** `asIs`: the error is already the whole paused reason (no `migrate retry` suffix added). */
  const markFailed = (entry: ContinuityEntry, id: string, rawError: string, asIs = false): void => {
    const error = pathFree(rawError);
    removeStage(id);
    const written = recordMigrationFailed(
      db,
      {
        id,
        legacyServiceId: entry.legacyServiceId,
        extensionId: entry.extensionId,
        error,
      },
      deps.now(),
    );
    // Refused: the row reached a terminal state meanwhile (the owner declined). Never pause on its
    // behalf — that state's own reason stands.
    if (written) {
      pauseLegacyService(db, entry.legacyServiceId, asIs ? error : failedReason(error), deps.now());
    }
  };

  /**
   * Evaluate's answer for an extension that is already installed, before any fetch: installed,
   * bound and approved with the legacy credential finishes the row `approved` and resumes the
   * legacy service with no prompt (nothing is installed or granted here); stale or unbound fails
   * it with the way forward. Items are never touched. Returns false when nothing is installed.
   */
  const settleInstalled = (entry: ContinuityEntry, existing: MigrationRow | undefined): boolean => {
    const installed = checkInstalled(entry);
    if (installed.kind === "absent") return false;
    const id = existing?.id ?? newId();
    if (installed.kind === "approved") {
      removeStage(id);
      const written = recordMigrationAlreadyInstalled(
        db,
        {
          id,
          legacyServiceId: entry.legacyServiceId,
          extensionId: entry.extensionId,
          version: installed.row.version,
          treeDigest: installed.row.tree_digest,
        },
        deps.now(),
      );
      if (written) resumeInstalled(entry.legacyServiceId, installed.row);
      return true;
    }
    if (installed.kind === "stale") markFailed(entry, id, staleGrantText(entry), true);
    else markFailed(entry, id, notOfficialText(entry));
    return true;
  };

  const prepare = async (
    entry: ContinuityEntry,
    reg: BuiltinRegistryConfig,
    existing: MigrationRow | undefined,
  ): Promise<void> => {
    const id = existing?.id ?? newId();
    removeStage(id);
    // Prepare never installs: an approver that refuses makes that structural, not a convention.
    const refuse: ExtensionInstallApprover = () => Promise.resolve(false);
    let pkg: VerifiedRegistryPackage;
    try {
      pkg = await fetchVerifiedRegistryPackage(
        installDeps(reg, refuse),
        { id: entry.extensionId, registry: BUILTIN_REGISTRY_NAME },
        stageDirFor(id),
      );
    } catch (e) {
      markFailed(entry, id, prepareFailureText(entry, e));
      return;
    }
    const drift = driftFrom(
      entry,
      pkg.manifest,
      pkg.publisherKey,
      pkg.rootFingerprint,
      pkg.sourceRoot,
      deps.env,
    );
    const treeDigest = drift === null ? digestOrNull(pkg.sourceRoot) : null;
    if (drift !== null || treeDigest === null) {
      markFailed(
        entry,
        id,
        drift === null ? "the staged package could not be digested" : driftError(entry, drift),
      );
      return;
    }
    const written = recordMigrationPrepared(
      db,
      {
        id,
        legacyServiceId: entry.legacyServiceId,
        extensionId: entry.extensionId,
        version: pkg.version,
        treeDigest,
        stagePath: pkg.sourceRoot,
      },
      deps.now(),
    );
    if (!written) {
      // The row reached a terminal state while the package was fetched: nothing staged for it may
      // remain, and the legacy service is not paused on its behalf.
      removeStage(id);
      return;
    }
    pauseLegacyService(
      db,
      entry.legacyServiceId,
      awaitingApprovalReason(displayNameOf(entry), id),
      deps.now(),
    );
  };

  /**
   * For a row already awaiting approval of THIS entry's extension: `true` when nothing more is to
   * be done — its stage is intact (the prompt it waits on still holds), or the stage was tampered
   * with and the row is now failed with the legacy service paused. `false` means re-prepare.
   */
  const settleAwaitingStage = (
    entry: ContinuityEntry,
    existing: MigrationRow | undefined,
  ): boolean => {
    if (existing?.state !== "awaiting_approval" || existing.extensionId !== entry.extensionId) {
      return false;
    }
    const stage = checkStage(existing);
    if (stage.kind === "intact") return true;
    if (stage.kind === "tampered") {
      removeStage(existing.id);
      finishMigration(db, existing.id, "failed", TAMPERED, deps.now());
      pauseLegacyService(db, entry.legacyServiceId, failedReason(TAMPERED), deps.now());
      return true;
    }
    return false;
  };

  /**
   * `reopen` is `migrate retry`'s: it also re-prepares a DECLINED row (spec § 7.2 step 6, the
   * owner changing their mind). Boot evaluation never does, so a decline is never re-prompted.
   */
  const evaluateOne = async (
    entry: ContinuityEntry,
    reg: BuiltinRegistryConfig,
    reopen: boolean,
  ): Promise<void> => {
    if (isBundled(entry.legacyServiceId)) {
      deps.logger?.info(
        { legacyServiceId: entry.legacyServiceId, extensionId: entry.extensionId },
        "connector migration skipped: the bundled connector is still part of this gateway",
      );
      return;
    }
    const skips = (row: MigrationRow | undefined): boolean =>
      row?.state === "approved" || (row?.state === "declined" && !reopen);
    if (busy.has(entry.legacyServiceId)) return;
    if (skips(getMigrationByLegacyService(db, entry.legacyServiceId))) return;
    if (!(await legacyConfigured(entry))) return;
    if (busy.has(entry.legacyServiceId)) return;
    busy.add(entry.legacyServiceId);
    try {
      // Re-read under `busy`: a decline (or an accept) can land while the Vault read above awaits.
      const existing = getMigrationByLegacyService(db, entry.legacyServiceId);
      if (skips(existing)) return;
      if (!deps.runtimeEnabled) {
        // C12: an accept would always refuse, so fetching would only lead to a dead end. No fetch,
        // no row; a declined row stays declined until a retry with the runtime on.
        pauseLegacyService(
          db,
          entry.legacyServiceId,
          runtimeOffReason(displayNameOf(entry)),
          deps.now(),
        );
        return;
      }
      if (existing?.state === "declined" && !reopenDeclinedMigration(db, existing.id, deps.now())) {
        return;
      }
      if (settleInstalled(entry, existing)) return;
      if (settleAwaitingStage(entry, existing)) return;
      await prepare(entry, reg, existing);
    } finally {
      busy.delete(entry.legacyServiceId);
    }
  };

  const runEvaluate = async (reopen: boolean): Promise<void> => {
    if (builtin === null) return;
    for (const entry of table) {
      try {
        await evaluateOne(entry, builtin, reopen); // NOSONAR S9382: sequential by design, one fetch at a time
      } catch (e) {
        deps.logger?.warn(
          {
            legacyServiceId: entry.legacyServiceId,
            err: errorText(e),
          },
          "connector migration evaluation failed",
        );
      }
    }
  };

  return runEvaluate;
}
