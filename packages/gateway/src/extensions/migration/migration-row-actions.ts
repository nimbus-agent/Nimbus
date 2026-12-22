/**
 * The row-level moves around an accept: finding a row the owner may still answer, finishing one
 * whose extension is already installed and granted, and declining one.
 */

import type { Database } from "bun:sqlite";
import type { ExtensionRow } from "../../automation/extension-store.ts";
import type { ContinuityEntry } from "../continuity/continuity-table.ts";
import { MigrationError } from "./migration-error.ts";
import { declinedReason, displayNameOf, pauseLegacyService } from "./migration-reasons.ts";
import {
  finishMigration,
  finishMigrationAlreadyInstalled,
  getMigration,
  type MigrationRow,
} from "./migration-store.ts";

export function createMigrationRowActions(ctx: {
  readonly deps: { readonly now: () => number };
  readonly db: Database;
  /** Legacy service ids with a prepare or an accept in flight; shared with evaluation. */
  readonly busy: ReadonlySet<string>;
  readonly entryFor: (row: MigrationRow) => ContinuityEntry | undefined;
  readonly removeStage: (id: string) => void;
  readonly resumeInstalled: (legacyServiceId: string, row: ExtensionRow) => void;
}): {
  requirePending(id: string): MigrationRow;
  finishInstalledAccept(row: MigrationRow, installed: ExtensionRow): MigrationRow;
  decline(id: string): MigrationRow;
} {
  const { deps, db, busy, entryFor, removeStage, resumeInstalled } = ctx;

  const requirePending = (id: string): MigrationRow => {
    const row = getMigration(db, id);
    if (row === undefined) {
      throw new MigrationError("ERR_EXTENSION_MIGRATION_NOT_FOUND", `no migration "${id}"`);
    }
    if (row.state !== "awaiting_approval") {
      throw new MigrationError(
        "ERR_EXTENSION_MIGRATION_NOT_PENDING",
        `migration "${id}" is ${row.state}, not awaiting approval`,
      );
    }
    if (busy.has(row.legacyServiceId)) {
      throw new MigrationError(
        "ERR_EXTENSION_MIGRATION_BUSY",
        `migration "${id}" is already being prepared or answered`,
      );
    }
    return row;
  };

  /**
   * Accept for an extension that `checkInstalled` found installed, bound to this row's entry and
   * approved with the legacy credential: the owner already answered `extension.run` for exactly that
   * grant, so there is nothing left to ask. Writes no extension row, grant or key — it finishes the
   * row, drops the stage and resumes the legacy service (I46 bound (0): resuming is not granting).
   */
  const finishInstalledAccept = (row: MigrationRow, installed: ExtensionRow): MigrationRow => {
    // The row records what is INSTALLED (what the owner's grant covers), not what was staged.
    if (
      !finishMigrationAlreadyInstalled(
        db,
        row.id,
        { version: installed.version, treeDigest: installed.tree_digest },
        deps.now(),
      )
    ) {
      throw new MigrationError(
        "ERR_EXTENSION_MIGRATION_NOT_PENDING",
        `migration "${row.id}" changed while it was being accepted; nothing was changed`,
      );
    }
    removeStage(row.id);
    resumeInstalled(row.legacyServiceId, installed);
    const done = getMigration(db, row.id);
    if (done === undefined) throw new Error("the migration row disappeared");
    return done;
  };

  const decline = (id: string): MigrationRow => {
    const row = requirePending(id);
    // The store's guarded UPDATE is the arbiter: a row another writer already moved is not ours
    // to decline, so nothing else (stage, pause) changes and no success is reported.
    if (!finishMigration(db, row.id, "declined", null, deps.now())) {
      throw new MigrationError(
        "ERR_EXTENSION_MIGRATION_NOT_PENDING",
        `migration "${row.id}" changed while it was being declined; nothing was changed`,
      );
    }
    removeStage(row.id);
    const entry = entryFor(row);
    pauseLegacyService(
      db,
      row.legacyServiceId,
      declinedReason(entry === undefined ? row.legacyServiceId : displayNameOf(entry)),
      deps.now(),
    );
    const done = getMigration(db, row.id);
    if (done === undefined) throw new Error("the migration row disappeared");
    return done;
  };

  return { requirePending, finishInstalledAccept, decline };
}
