/**
 * The migration state machine that moves an existing user of a bundled connector to its signed
 * extension (connector-unbundling spec § 7.2, § 7.3). One row per legacy service in
 * `connector_migration` (`migration-store.ts`):
 *
 *   (none | failed | awaiting_approval with its stage missing)
 *        --evaluate: fetch + verify + stage-->        awaiting_approval   (legacy service paused)
 *        --evaluate: fetch or verify fails-->         failed              (legacy service paused)
 *   awaiting_approval --evaluate: stage tampered-->   failed
 *   awaiting_approval --accept: one `extension.migrate` prompt, approved-->
 *        install + run grant (legacy Vault key) + sync registration + resume --> approved
 *   awaiting_approval --accept: any check after the prompt fails--> failed (install undone)
 *   awaiting_approval --decline-->                    declined            (items kept, still paused)
 *   (any but approved/declined) --evaluate or accept, extension already installed, no fetch, no prompt-->
 *        bound + current grant on the legacy credential --> approved (legacy service resumed)
 *        bound + missing/stale grant --> failed ("run `nimbus extension approve <id>`", items kept)
 *        not bound --> failed (not the official copy; inspect with `nimbus extension list`)
 *   `[extensions] runtime = false`: evaluate fetches nothing and writes no row; it pauses the legacy
 *        service with a reason naming the switch.
 *
 * `approved` and `declined` are terminal: evaluation never prepares either again. Prepare writes
 * only the staged tree and the row (plus the fetch's own anti-rollback and egress rows) — no
 * `extension` row, no Vault publisher key, no install audit row — so nothing the owner has not
 * agreed to shows up in `nimbus extension list`.
 *
 * Every dependency that decides WHETHER a migration happens is injected — the built-in registry
 * (`BUILTIN_REGISTRY`, baked in gateway PR 7), the continuity table (one production entry) and the
 * bundled-connector predicate. With the production defaults `evaluate()` acts on the one bound
 * legacy connector alone; tests drive a fixture entry whose legacy id is not bundled.
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { publisherKeyFingerprint } from "@nimbus-dev/registry-format";
import { listExtensions } from "../../automation/extension-store.ts";
import { BUNDLED_CONNECTORS } from "../../connectors/bundled-connector-registry.ts";
import { errorText } from "../../util/error-text.ts";
import { approveMigratedExtensionRun, type ExtensionRunGate } from "../approve-run.ts";
import { CONTINUITY_TABLE, type ContinuityEntry } from "../continuity/continuity-table.ts";
import { extensionSpawnPolicyForGrants } from "../extension-runtime.ts";
import { deriveExtensionServiceId } from "../extension-service-id.ts";
import type { ExtensionInstallApprover } from "../install-from-local.ts";
import { type ExtensionManifest, extensionEntryRelPath } from "../manifest.ts";
import { isStrictlyInside } from "../path-containment.ts";
import {
  BUILTIN_REGISTRY,
  BUILTIN_REGISTRY_NAME,
  type BuiltinRegistryConfig,
  builtinRegistryRow,
} from "../registry/builtin-registry.ts";
import {
  type InstallFromRegistryDeps,
  installVerifiedRegistryPackage,
  type VerifiedRegistryPackage,
} from "../registry/install-from-registry.ts";
import { computeExtensionTreeDigest } from "../tree-digest.ts";
import { publisherKeyDecision } from "../trust/publisher-key-decision.ts";
import {
  buildConsentPayload,
  type MigrationAcceptOrigin,
  type MigrationConsent,
  NOT_FROM_RENDERER,
} from "./migration-consent.ts";
import { driftError, driftFrom, resolveGrantsOrNull } from "./migration-drift.ts";
import { MigrationError } from "./migration-error.ts";
import { createMigrationEvaluator } from "./migration-evaluate.ts";
import { createMigrationInstallEffects } from "./migration-install-effects.ts";
import { createInstalledCheck } from "./migration-installed.ts";
import {
  failedReason,
  notOfficialText,
  pauseLegacyService,
  RETRY,
  staleGrantText,
} from "./migration-reasons.ts";
import { migrationRedactionRoots, redactMigrationPaths } from "./migration-redact.ts";
import { createMigrationResume } from "./migration-resume.ts";
import { createMigrationRowActions } from "./migration-row-actions.ts";
import { createMigrationStageArea, SAFE_ID, type StageCheck } from "./migration-stage.ts";
import {
  finishMigration,
  getMigration,
  listMigrations,
  type MigrationRow,
} from "./migration-store.ts";
import type { MigrationEngine, MigrationEngineBaseDeps } from "./migration-types.ts";

export type {
  MigrationAcceptOrigin,
  MigrationConsent,
  MigrationConsentPayload,
} from "./migration-consent.ts";
export { MigrationError, type MigrationErrorCode } from "./migration-error.ts";
export { awaitingApprovalReason, pauseLegacyService } from "./migration-reasons.ts";
export type { MigrationRow, MigrationState } from "./migration-store.ts";
export type { MigrationEngine } from "./migration-types.ts";

/** The I2 action type the one migration decision is asked under. */
export const EXTENSION_MIGRATE_ACTION_TYPE = "extension.migrate" as const;

/**
 * The one way to turn the owner's HITL gate into the migration consent: asks under
 * `extension.migrate` (I2 frozen set, never delegable — I20) and nothing else.
 */
export function migrationConsentViaGate(gate: ExtensionRunGate): MigrationConsent {
  return (payload) => gate({ type: EXTENSION_MIGRATE_ACTION_TYPE, payload: { ...payload } });
}

export interface MigrationEngineDeps extends MigrationEngineBaseDeps {
  /**
   * Test seam for the install step; production uses `installVerifiedRegistryPackage`. Never passed
   * in production: `platform/migration-boot.ts` builds the deps field by field, and an I44 source
   * pin confines the name to this file.
   */
  readonly installVerified?: typeof installVerifiedRegistryPackage;
  /**
   * Test seam for removing an undone install's tree; production uses `rmSync`. Same confinement as
   * `installVerified`.
   */
  readonly removeInstallTree?: (path: string) => void;
}

function digestOrNull(root: string): string | null {
  try {
    return computeExtensionTreeDigest(root);
  } catch {
    return null;
  }
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

// ---- the engine ----------------------------------------------------------------------------------

export function createMigrationEngine(deps: MigrationEngineDeps): MigrationEngine {
  const db = deps.db;
  const table = deps.continuityTable ?? CONTINUITY_TABLE;
  const builtin = deps.builtin === undefined ? BUILTIN_REGISTRY : deps.builtin;
  const isBundled =
    deps.isBundledConnector ?? ((id: string) => Object.hasOwn(BUNDLED_CONNECTORS, id));
  const newId = deps.newId ?? randomUUID;
  const install = deps.installVerified ?? installVerifiedRegistryPackage;
  const migrationsRoot = join(deps.dataDir, "migrations");
  /**
   * Every error text the engine stores or throws is path-free: it reaches the row, the health row's
   * paused reason (`nimbus doctor`, `connector.listStatus`, the desktop) and the refusal message.
   */
  const redactRoots = migrationRedactionRoots([deps.dataDir, deps.extensionsDir, migrationsRoot]);
  const pathFree = (text: string): string => redactMigrationPaths(text, redactRoots);
  /** Legacy service ids with a prepare or an accept in flight in THIS process. */
  const busy = new Set<string>();
  let evaluating: Promise<void> | null = null;
  let retrying: Promise<void> | null = null;

  const { stageDirFor, removeStage } = createMigrationStageArea(migrationsRoot, deps.logger);

  const checkStage = (row: MigrationRow): StageCheck => {
    const stagePath = row.stagePath;
    if (stagePath === null || !SAFE_ID.test(row.id)) return { kind: "missing" };
    if (!isStrictlyInside(stageDirFor(row.id), stagePath)) return { kind: "tampered" };
    if (!existsSync(stagePath)) return { kind: "missing" };
    const live = digestOrNull(stagePath);
    return live !== null && live === row.treeDigest
      ? { kind: "intact", root: stagePath }
      : { kind: "tampered" };
  };

  const entryFor = (row: MigrationRow): ContinuityEntry | undefined =>
    table.find(
      (e) => e.legacyServiceId === row.legacyServiceId && e.extensionId === row.extensionId,
    );

  const installDeps = (
    reg: BuiltinRegistryConfig,
    approve: ExtensionInstallApprover,
  ): InstallFromRegistryDeps => ({
    db,
    extensionsDir: deps.extensionsDir,
    vault: deps.vault,
    fetch: { ...deps.fetch, builtin: reg },
    approve,
  });

  const checkInstalled = createInstalledCheck({ db, table, digestOrNull });
  const { resumeOrPauseForConfinement, resumeInstalled } = createMigrationResume(deps);
  const runEvaluate = createMigrationEvaluator({
    deps,
    db,
    table,
    builtin,
    isBundled,
    newId,
    busy,
    pathFree,
    digestOrNull,
    stageDirFor,
    removeStage,
    checkStage,
    checkInstalled,
    resumeInstalled,
    installDeps,
  });
  const { requirePending, finishInstalledAccept, decline } = createMigrationRowActions({
    deps,
    db,
    busy,
    entryFor,
    removeStage,
    resumeInstalled,
  });

  /** Fails an accepted row: stage deleted, row `failed`, legacy service still paused, error thrown. */
  const failAccept = (row: MigrationRow, rawError: string, asIs = false): never => {
    const error = pathFree(rawError);
    removeStage(row.id);
    finishMigration(db, row.id, "failed", error, deps.now());
    pauseLegacyService(db, row.legacyServiceId, asIs ? error : failedReason(error), deps.now());
    throw new MigrationError("ERR_EXTENSION_MIGRATION_FAILED", error);
  };

  const removeTree =
    deps.removeInstallTree ?? ((p: string): void => rmSync(p, { recursive: true, force: true }));

  const {
    requireIntactStage,
    readStagedManifest,
    undoInstall,
    clearLeftoverInstall,
    registerUnderLegacyId,
  } = createMigrationInstallEffects({ deps, db, removeTree, checkStage, failAccept });

  /** What must hold before an accept does anything: a known entry, a registry, the runtime, no bundle. */
  const requireAcceptable = (
    row: MigrationRow,
  ): { entry: ContinuityEntry; reg: BuiltinRegistryConfig } => {
    const entry = entryFor(row);
    if (entry === undefined) {
      return failAccept(row, "this release no longer migrates this connector");
    }
    if (builtin === null) {
      throw new MigrationError(
        "ERR_EXTENSION_MIGRATION_NO_REGISTRY",
        "this gateway has no built-in official registry; nothing was changed",
      );
    }
    if (!deps.runtimeEnabled) {
      throw new MigrationError(
        "ERR_EXTENSION_MIGRATION_RUNTIME_DISABLED",
        "the extension runtime is off on this gateway (`[extensions] runtime = false`, or a demo gateway); nothing was changed",
      );
    }
    if (isBundled(row.legacyServiceId)) {
      throw new MigrationError(
        "ERR_EXTENSION_MIGRATION_BUNDLED",
        `${row.legacyServiceId} is still a built-in connector of this gateway; nothing was changed`,
      );
    }
    return { entry, reg: builtin };
  };

  /**
   * Installs the verified staged package with the migration approver and checks the installed tree
   * against the digest verified at prepare. Any failure fails the row (an install that landed but
   * differs is undone first).
   */
  const installStaged = async (
    row: MigrationRow,
    entry: ContinuityEntry,
    reg: BuiltinRegistryConfig,
    staged: { root: string; manifest: ExtensionManifest; rootFingerprint: string },
  ): Promise<Awaited<ReturnType<typeof installVerifiedRegistryPackage>>> => {
    const { root, manifest, rootFingerprint } = staged;
    const entryPath = resolve(root, extensionEntryRelPath(manifest));
    if (!isStrictlyInside(root, entryPath) || !existsSync(entryPath)) {
      return failAccept(row, "the staged package has no entry file");
    }
    const pkg: VerifiedRegistryPackage = {
      id: entry.extensionId,
      version: manifest.version,
      sourceRoot: root,
      manifest,
      publisherKey: entry.publisherKey,
      entryHash: sha256File(entryPath),
      // The migration's key decision ran in `refuseVaultKeyConflict`; it has no prompt to show it in.
      publisherChange: null,
      // Migration accepts with one prompt of its own (I46); it shows no per-version provenance.
      provenance: null,
      reg: builtinRegistryRow(db, reg),
      rootFingerprint,
    };
    // The owner's `extension.migrate` answer IS the install consent (spec § 7.2 step 4: one
    // approval covers install + run grant + credential grant). This approver exists only here,
    // after that answer was `true`; it is never exported and never built anywhere else.
    const approvedByMigrationConsent: ExtensionInstallApprover = () => Promise.resolve(true);
    let installed: Awaited<ReturnType<typeof installVerifiedRegistryPackage>>;
    try {
      // Installed-only (spec § 8.1): the consent named this one package, so no dependency is
      // fetched — one must already be installed, or this install is refused.
      installed = await install(installDeps(reg, approvedByMigrationConsent), pkg, "stable", {
        dependencies: "installed-only",
      });
    } catch (e) {
      return failAccept(row, `the extension could not be installed: ${errorText(e)}`);
    }
    const installedRow = listExtensions(db).find((r) => r.id === entry.extensionId);
    if (installedRow?.tree_digest !== row.treeDigest || installed.treeDigest !== row.treeDigest) {
      undoInstall(entry.extensionId, installed.installPath);
      return failAccept(
        row,
        "the installed files differ from the verified package (tree digest mismatch); the install was undone",
      );
    }
    return installed;
  };

  /** C11, with the fetch path's wording: a different key cached for the publisher fails the row. */
  const refuseVaultKeyConflict = async (
    row: MigrationRow,
    entry: ContinuityEntry,
    publisherId: string,
  ): Promise<void> => {
    const decision = await publisherKeyDecision(
      { db, vault: deps.vault },
      {
        publisherId,
        key: entry.publisherKey,
        source: { registry: BUILTIN_REGISTRY_NAME, rootFingerprint: entry.sourceRootFingerprint },
      },
    );
    if (!decision.ok) {
      failAccept(
        row,
        `the Vault already holds a different key for publisher "${publisherId}"; refusing to replace it`,
      );
    }
  };

  const acceptLocked = async (
    row: MigrationRow,
    consent: MigrationConsent,
    origin: MigrationAcceptOrigin,
  ): Promise<MigrationRow> => {
    const { entry, reg: builtinReg } = requireAcceptable(row);
    // Already installed (replaces ruling B9), before the stage is even looked at and before any
    // prompt: bound and approved with the legacy credential finishes the row with nothing installed
    // or granted here; stale or unbound fails it with the way forward, leaving the install alone.
    const already = checkInstalled(entry);
    if (already.kind === "approved") return finishInstalledAccept(row, already.row);
    if (already.kind === "stale") return failAccept(row, staleGrantText(entry), true);
    if (already.kind === "unbound") return failAccept(row, notOfficialText(entry));
    const root = requireIntactStage(row);
    const manifest = readStagedManifest(row, root);
    const rootFingerprint = publisherKeyFingerprint(builtinReg.rootKey);
    const drift = driftFrom(entry, manifest, entry.publisherKey, rootFingerprint, root, deps.env);
    if (drift !== null) return failAccept(row, driftError(entry, drift));
    const grants = resolveGrantsOrNull(manifest, root, deps.env);
    if (grants === null) return failAccept(row, driftError(entry, "permissions"));
    const confineRefusal = deps.sandbox.canConfine(
      extensionSpawnPolicyForGrants(
        deriveExtensionServiceId(entry.extensionId),
        grants,
        deps.env.runtimeReadPaths,
      ),
    );

    // C11: the fetch refused a publisher key that conflicts with the one the Vault caches, but the
    // Vault may have learned a different key for this publisher since prepare, and the install below
    // ends by writing the key. Refused before the prompt, with the fetch path's wording.
    const publisherId = manifest.publisher?.id ?? "";
    await refuseVaultKeyConflict(row, entry, publisherId);
    // An extension id installed since the check above (the owner's own install, during the Vault
    // read) is not ours to replace, and a later failure of this accept would undo THAT install, so
    // the undo below only ever removes what this accept made.
    if (listExtensions(db).some((r) => r.id === entry.extensionId)) {
      return failAccept(
        row,
        `${entry.extensionId} was installed while this migration was being accepted — run ${RETRY} to check it again`,
      );
    }
    clearLeftoverInstall(row, entry);
    const approved = await consent(
      buildConsentPayload(row, entry, manifest, deps.sandbox, confineRefusal, origin),
    );
    if (!approved) {
      throw new MigrationError(
        "ERR_EXTENSION_MIGRATION_NOT_APPROVED",
        `moving ${row.legacyServiceId} to ${entry.extensionId} was not approved; nothing was changed`,
      );
    }

    // The prompt may have been open for a while: what is installed must be what was verified, and
    // the Vault may have learned a different key for the publisher meanwhile (nothing installed yet).
    requireIntactStage(row);
    await refuseVaultKeyConflict(row, entry, publisherId);
    const installed = await installStaged(row, entry, builtinReg, {
      root,
      manifest,
      rootFingerprint,
    });
    try {
      await approveMigratedExtensionRun(
        {
          db,
          env: deps.env,
          runtimeEnabled: deps.runtimeEnabled,
          now: deps.now,
          continuityTable: table,
        },
        entry.extensionId,
      );
    } catch (e) {
      undoInstall(entry.extensionId, installed.installPath);
      return failAccept(row, `the run approval could not be recorded: ${errorText(e)}`);
    }
    // From here the extension is installed and granted. Any failure undoes both (the grant goes
    // with the extension row), unregisters whatever the registrar registered, fails the row and
    // leaves the legacy service paused — never a half-approved migration.
    try {
      registerUnderLegacyId(row, entry);
      resumeOrPauseForConfinement(row.legacyServiceId);
      if (!finishMigration(db, row.id, "approved", null, deps.now())) {
        throw new Error("the migration row changed while it was being approved");
      }
    } catch (e) {
      undoInstall(entry.extensionId, installed.installPath);
      try {
        deps.extensionSync.refresh(entry.extensionId); // the row is gone: this unregisters it
      } catch {
        // Best effort: the extension's row and grant are gone, so it can never sync or spawn.
      }
      return failAccept(row, `${errorText(e)}; the install was undone`);
    }
    removeStage(row.id);
    const done = getMigration(db, row.id);
    if (done === undefined) throw new Error("the migration row disappeared");
    return done;
  };

  return {
    evaluate() {
      if (evaluating !== null) return evaluating;
      evaluating = runEvaluate(false).finally(() => {
        evaluating = null;
      });
      return evaluating;
    },

    async retry() {
      // After any evaluation already in flight, so the two never prepare one entry at once.
      if (evaluating !== null) await evaluating;
      if (retrying !== null) return retrying;
      retrying = runEvaluate(true).finally(() => {
        retrying = null;
      });
      return retrying;
    },

    async accept(id, consent, origin) {
      const row = requirePending(id);
      busy.add(row.legacyServiceId);
      try {
        return await acceptLocked(row, consent, origin ?? NOT_FROM_RENDERER);
      } finally {
        busy.delete(row.legacyServiceId);
      }
    },

    decline,

    list() {
      return listMigrations(db);
    },
  };
}
