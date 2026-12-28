/** A migration's own staging directory under `<dataDir>/migrations/<migration id>/`. */

import { rmSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "pino";
import { errorText } from "../../util/error-text.ts";

export type StageCheck =
  | { readonly kind: "intact"; readonly root: string }
  | { readonly kind: "missing" }
  | { readonly kind: "tampered" };

export const TAMPERED =
  "the staged package changed after it was verified (tree digest mismatch); it was deleted";

export const MISSING = "the staged package is missing";

// ---- staging -------------------------------------------------------------------------------------

export const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function createMigrationStageArea(
  migrationsRoot: string,
  logger: Pick<Logger, "warn"> | undefined,
): { stageDirFor(id: string): string; removeStage(id: string): void } {
  const stageDirFor = (id: string): string => {
    if (!SAFE_ID.test(id)) throw new Error("migration id is not a safe path segment");
    return join(migrationsRoot, id);
  };

  /** Removes a migration's own staging directory — derived from its id, never a stored path. */
  const removeStage = (id: string): void => {
    try {
      rmSync(stageDirFor(id), { recursive: true, force: true });
    } catch (e) {
      logger?.warn(
        { migrationId: id, err: errorText(e) },
        "migration staging directory could not be removed",
      );
    }
  };

  return { stageDirFor, removeStage };
}
