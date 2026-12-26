/**
 * What each folder pass FOUND, kept with that syncable's cursor so a restart keeps it and a cleared
 * cursor clears it. Sync results count only changes, so an unchanged folder reports 0 there.
 */
import { createHash } from "node:crypto";

import { asRecord } from "./unknown-record.ts";

/** Names (a root key, or a file below a root) to numbers. */
export type NumberMap = Record<string, number>;

/** `rootKey` to its numbers: the passes it found things with, or one number per file. */
export type CountMaps = Record<string, NumberMap>;

/** The key a configured root has in every folder cursor. */
export function rootKey(root: string): string {
  return createHash("sha256").update(root).digest("hex").slice(0, 16);
}

/** Numbers only, and finite: a corrupt entry must be found again rather than trusted. */
export function decodeCountMaps(raw: unknown): CountMaps {
  const out: CountMaps = {};
  for (const [key, entries] of Object.entries(asRecord(raw) ?? {})) {
    const record = asRecord(entries);
    if (record === undefined) continue;
    const perKey: NumberMap = {};
    for (const [name, value] of Object.entries(record)) {
      if (typeof value === "number" && Number.isFinite(value)) perKey[name] = value;
    }
    out[key] = perKey;
  }
  return out;
}

export function sumCounts(counts: NumberMap): number {
  let total = 0;
  for (const value of Object.values(counts)) total += value;
  return total;
}

/** The cursor of the Obsidian and API description passes. */
export type FolderPassCursor = {
  /** The newest modification time indexed. */
  readonly tip: number;
  /** `rootKey` → what the last pass found. */
  readonly found: CountMaps;
  /** `rootKey` → one count per spec file; the API description pass only. */
  readonly files: CountMaps;
};

/** No cursor, or one that cannot be read, walks from the beginning. */
export function decodeFolderPassCursor(cursor: string | null): FolderPassCursor {
  let parsed: unknown;
  try {
    parsed = cursor === null ? undefined : JSON.parse(cursor);
  } catch {
    parsed = undefined;
  }
  const record = asRecord(parsed) ?? {};
  const tip = record["tip"];
  return {
    tip: typeof tip === "number" ? tip : 0,
    found: decodeCountMaps(record["found"]),
    files: decodeCountMaps(record["files"]),
  };
}

export function encodeFolderPassCursor(state: FolderPassCursor): string {
  return JSON.stringify(state);
}
