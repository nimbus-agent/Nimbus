/**
 * Folders that add nothing to the index, for `nimbus status` and `nimbus doctor`
 * (`filesystem.rootsStatus`). A gateway without the method is no error: nothing is said.
 */
import type { IPCClient } from "../ipc-client/index.ts";
import { stripControlChars } from "./strip-control-chars.ts";

type FolderRow = {
  readonly path: string;
  readonly state: string;
  readonly codeIndex: boolean;
  readonly fromConfig: boolean;
};

function asFolderRow(raw: unknown): FolderRow | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const row = raw as Record<string, unknown>;
  const { path, state } = row;
  if (typeof path !== "string" || typeof state !== "string") return undefined;
  return {
    path,
    state,
    codeIndex: row["codeIndex"] === true,
    fromConfig: row["fromConfig"] === true,
  };
}

function lineFor(row: FolderRow): string | undefined {
  const path = stripControlChars(row.path);
  if (row.state === "missing") return `Folder missing: ${path}`;
  if (row.state !== "nothing") return undefined;
  const hint =
    row.fromConfig && !row.codeIndex
      ? " Set code_index = true on its [[filesystem.roots]] block to index its code symbols."
      : "";
  return `Folder adds nothing to the index: ${path}.${hint} Finding files by name in it still works.`;
}

export type FolderNotice = {
  readonly line: string;
  /** The folder is not there at all, rather than there and adding nothing. */
  readonly missing: boolean;
};

export async function readFolderNotices(client: IPCClient): Promise<FolderNotice[]> {
  let raw: unknown;
  try {
    raw = await client.call<unknown>("filesystem.rootsStatus", {});
  } catch {
    return [];
  }
  const roots = (raw as { roots?: unknown } | null | undefined)?.roots;
  if (!Array.isArray(roots)) return [];
  const notices: FolderNotice[] = [];
  for (const entry of roots) {
    const row = asFolderRow(entry);
    if (row === undefined) continue;
    const line = lineFor(row);
    if (line !== undefined) notices.push({ line, missing: row.state === "missing" });
  }
  return notices;
}
