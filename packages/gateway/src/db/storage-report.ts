import type { Database } from "bun:sqlite";
import { readdirSync, statfsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

/** What the index takes on the disk, for `nimbus status`. */
export interface StorageReport {
  /** Bytes inside the database that hold nothing: `nimbus db compact` gives them back. */
  readonly emptyBytes: number;
  /** Free bytes on the database's disk, or `null` when they cannot be measured. */
  readonly diskFreeBytes: number | null;
  /** Databases that a restore put aside. Nimbus never deletes them. */
  readonly putAside: { readonly count: number; readonly bytes: number };
}

function diskFree(dir: string): number | null {
  try {
    const { bavail, bsize } = statfsSync(dir);
    return bavail * bsize;
  } catch {
    return null;
  }
}

function putAsideIn(dir: string): StorageReport["putAside"] {
  let count = 0;
  let bytes = 0;
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((name) => name.startsWith("nimbus-pre-restore-"));
  } catch {
    /* no backups folder yet */
  }
  for (const name of names) {
    try {
      bytes += statSync(join(dir, name)).size;
      // Its -wal, -shm and -journal belong to one database.
      if (name.endsWith(".db")) count += 1;
    } catch {
      /* deleted meanwhile */
    }
  }
  return { count, bytes };
}

export function collectStorage(db: Database): StorageReport {
  const row = db
    .query(
      "SELECT freelist_count * page_size AS b FROM pragma_freelist_count(), pragma_page_size()",
    )
    .get() as { b: number } | null;
  const emptyBytes = row?.b ?? 0;
  const inMemory = db.filename === "" || db.filename === ":memory:";
  if (inMemory) return { emptyBytes, diskFreeBytes: null, putAside: { count: 0, bytes: 0 } };
  const dataDir = dirname(db.filename);
  return {
    emptyBytes,
    diskFreeBytes: diskFree(dataDir),
    putAside: putAsideIn(join(dataDir, "backups")),
  };
}
