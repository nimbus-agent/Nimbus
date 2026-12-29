/** Whether each configured folder added anything to the index, from the counts stored by each pass. */
import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";

import { filesystemFoundCounts } from "../connectors/filesystem-v2-sync.ts";
import {
  type CountMaps,
  decodeFolderPassCursor,
  type NumberMap,
  sumCounts,
} from "../connectors/folder-counts.ts";
import { loadSchedulerState } from "../sync/scheduler-store.ts";
import { rootKey } from "../util/root-key.ts";
import { type ConfiguredSearchRoot, loadConfiguredSearchRoots } from "./search-roots.ts";

export type FolderState =
  | "missing"
  /** Every pass that reads this folder ran and found nothing. */
  | "nothing"
  | "found"
  /** A pass that reads this folder has not run yet. */
  | "not_scanned";

export type FolderStatus = {
  readonly path: string;
  readonly state: FolderState;
  readonly codeIndex: boolean;
  readonly fromConfig: boolean;
  /** What each pass found, by name. Empty until a pass has run. */
  readonly found: Readonly<Record<string, number>>;
};

function cursorOf(db: Database, serviceId: string): string | null {
  return loadSchedulerState(db, serviceId)?.cursor ?? null;
}

/** The found counts of each syncable's cursor: the folder passes, then the config-only ones. */
function storedCounts(db: Database): { all: CountMaps; configOnly: CountMaps[] } {
  return {
    all: filesystemFoundCounts(cursorOf(db, "filesystem")),
    configOnly: ["openapi", "obsidian"].map((id) => decodeFolderPassCursor(cursorOf(db, id)).found),
  };
}

function folderStatus(
  root: ConfiguredSearchRoot,
  stored: ReturnType<typeof storedCounts>,
): FolderStatus {
  const base = { path: root.path, codeIndex: root.codeIndex, fromConfig: root.fromConfig };
  if (!existsSync(root.path)) return { ...base, state: "missing", found: {} };
  const key = rootKey(root.path);
  // `nimbus index add` registers a folder for history and blame only.
  const passes = root.fromConfig ? [stored.all, ...stored.configOnly] : [stored.all];
  const reported = passes.map((p) => p[key]).filter((c): c is NumberMap => c !== undefined);
  const found: NumberMap = Object.assign({}, ...reported);
  if (sumCounts(found) > 0) return { ...base, state: "found", found };
  const state = reported.length === passes.length ? "nothing" : "not_scanned";
  return { ...base, state, found };
}

export function filesystemRootsStatus(db: Database, configDir: string): FolderStatus[] {
  const stored = storedCounts(db);
  return loadConfiguredSearchRoots(configDir).map((root) => folderStatus(root, stored));
}
