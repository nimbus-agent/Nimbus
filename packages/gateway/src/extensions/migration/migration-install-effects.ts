/**
 * What an accept does to the machine around the install itself: reading the staged package,
 * clearing an earlier attempt's files, undoing an install, and checking that the extension's sync
 * took over the legacy id.
 */

import type { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import type { Logger } from "pino";
import { deleteExtensionById } from "../../automation/extension-store.ts";
import { errorText } from "../../util/error-text.ts";
import type { ContinuityEntry } from "../continuity/continuity-table.ts";
import { clearDeps } from "../dependency-store.ts";
import { deriveExtensionServiceId } from "../extension-service-id.ts";
import { extensionInstallDirectory } from "../install-from-local.ts";
import {
  type ExtensionManifest,
  parseExtensionManifestJson,
  resolveExtensionManifestPath,
} from "../manifest.ts";
import { MISSING, type StageCheck, TAMPERED } from "./migration-stage.ts";
import type { MigrationRow } from "./migration-store.ts";

export function createMigrationInstallEffects(ctx: {
  readonly deps: {
    readonly extensionsDir: string;
    readonly extensionSync: { refresh(extensionId: string): void };
    readonly scheduler: {
      syncableFor(serviceId: string): object | undefined;
    };
    readonly logger?: Pick<Logger, "warn">;
  };
  readonly db: Database;
  readonly removeTree: (path: string) => void;
  readonly checkStage: (row: MigrationRow) => StageCheck;
  /** Fails the accepted row and throws. */
  readonly failAccept: (row: MigrationRow, error: string) => never;
}): {
  requireIntactStage(row: MigrationRow): string;
  readStagedManifest(row: MigrationRow, root: string): ExtensionManifest;
  undoInstall(extensionId: string, installPath: string): void;
  clearLeftoverInstall(row: MigrationRow, entry: ContinuityEntry): void;
  registerUnderLegacyId(row: MigrationRow, entry: ContinuityEntry): void;
} {
  const { deps, db, removeTree, checkStage, failAccept } = ctx;

  const requireIntactStage = (row: MigrationRow): string => {
    const stage = checkStage(row);
    if (stage.kind === "intact") return stage.root;
    return failAccept(row, stage.kind === "missing" ? MISSING : TAMPERED);
  };

  const readStagedManifest = (row: MigrationRow, root: string): ExtensionManifest => {
    const p = resolveExtensionManifestPath(root);
    if (p === undefined) return failAccept(row, "the staged package has no manifest");
    try {
      return parseExtensionManifestJson(readFileSync(p, "utf8"));
    } catch (e) {
      return failAccept(row, `the staged manifest could not be read: ${errorText(e)}`);
    }
  };

  const undoInstall = (extensionId: string, installPath: string): void => {
    // The same undo `installVerifiedRegistryPackage` performs on an entry-hash mismatch. The rows
    // go first: with no extension row (and so no grant) the leftover files can never run, sync or
    // be listed.
    clearDeps(db, extensionId);
    deleteExtensionById(db, extensionId);
    // Best effort: on Windows a file still held open (an antivirus scan, an indexer) makes this throw
    // EBUSY/EPERM. That must not skip what the caller does next — unregistering the syncable and
    // failing the row — or the migration would stay `awaiting_approval` with its sync registered.
    try {
      removeTree(installPath);
    } catch (e) {
      // The local log names the path (it never leaves the machine), so the owner can find it.
      deps.logger?.warn(
        { extensionId, installPath, err: errorText(e) },
        "an undone migration install could not be removed from disk; it has no row and cannot run",
      );
    }
  };

  /**
   * A previous accept's undo could not remove its files (M1: the rows go first, so they can never
   * run). Left there, the next install would refuse on its destination. The caller has already
   * refused an installed id, so there is no extension row for the id: the directory is that leftover
   * and nothing else can use it, so it is removed here — before the
   * prompt, so the owner is never asked a question that cannot succeed. If it still cannot be
   * removed, the row fails with a message that names the extension and what to do, never the path.
   */
  const clearLeftoverInstall = (row: MigrationRow, entry: ContinuityEntry): void => {
    const dir = extensionInstallDirectory(deps.extensionsDir, entry.extensionId);
    if (!existsSync(dir)) return;
    try {
      removeTree(dir);
    } catch (e) {
      deps.logger?.warn(
        {
          extensionId: entry.extensionId,
          installPath: dir,
          err: errorText(e),
        },
        "a leftover migration install could not be removed",
      );
    }
    if (!existsSync(dir)) return;
    failAccept(
      row,
      `files from an earlier attempt to install ${entry.extensionId} are still in the Nimbus extensions directory and could not be removed (another program may have them open) — close it or restart the computer, delete the "${entry.extensionId}" folder in the extensions directory if it is still there, then run \`nimbus connector migrate retry\``,
    );
  };

  /**
   * Spec § 7.2 step 5: the extension must write into the EXISTING legacy namespace, so items are
   * updated in place and never duplicated. The registrar binds through its own continuity table;
   * this checks the outcome rather than trusting that both tables agree: nothing may hold the
   * legacy id before the refresh, the refresh must register a syncable under it, and none under the
   * extension's own `ext_` id. Throws otherwise.
   */
  const registerUnderLegacyId = (row: MigrationRow, entry: ContinuityEntry): void => {
    const codeServerId = deriveExtensionServiceId(entry.extensionId);
    if (deps.scheduler.syncableFor(row.legacyServiceId) !== undefined) {
      throw new Error(
        `another syncable already uses ${row.legacyServiceId}, so the extension could not take over its sync`,
      );
    }
    deps.extensionSync.refresh(entry.extensionId);
    if (deps.scheduler.syncableFor(codeServerId) !== undefined) {
      throw new Error(
        `the extension's sync registered under its own id ${codeServerId} instead of ${row.legacyServiceId}, which would duplicate your items`,
      );
    }
    if (deps.scheduler.syncableFor(row.legacyServiceId) === undefined) {
      throw new Error(`the extension's sync was not registered under ${row.legacyServiceId}`);
    }
  };

  return {
    requireIntactStage,
    readStagedManifest,
    undoInstall,
    clearLeftoverInstall,
    registerUnderLegacyId,
  };
}
