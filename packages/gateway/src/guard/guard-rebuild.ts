import type { Database } from "bun:sqlite";
import { blake3 } from "@noble/hashes/blake3.js";
import { dbRun } from "../db/write.ts";
import type { GuardKind } from "./extract.ts";
import {
  guardInputFromRow,
  STORED_ITEM_COLUMNS,
  type StoredItemRow,
  writeItemFingerprints,
} from "./fingerprints.ts";
import type { GuardContext } from "./guard-context.ts";
import type { OwnDomains } from "./own-domains.ts";

const DEFAULT_BATCH = 500;

export interface RebuildOptions {
  batchSize?: number;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
}

export interface RebuildResult {
  items: number;
  marked: number;
}

/** Which salt the stored fingerprints were made under: the first 16 bytes of `blake3(salt)`, hex. Never the salt. */
export function guardSaltId(salt: Uint8Array): string {
  return Buffer.from(blake3(salt).slice(0, 16)).toString("hex");
}

function setMeta(db: Database, key: string, value: string): void {
  dbRun(db, "INSERT OR REPLACE INTO guard_meta (key, value) VALUES (?, ?)", [key, value]);
}

export function readGuardMeta(db: Database, key: string): string | null {
  const row = db.query("SELECT value FROM guard_meta WHERE key = ?").get(key) as {
    value: string;
  } | null;
  return row === null ? null : row.value;
}

/**
 * Rebuilds every fingerprint from the stored items, under the live context. One transaction: a failure
 * or a cancel leaves the previous rows exactly as they were. Synchronous, so nothing writes between
 * batches; `built_at` and `salt_id` are written with the rows, and a `stale` mark is cleared.
 */
export function rebuildGuardFingerprints(
  db: Database,
  ctx: GuardContext,
  opts: RebuildOptions = {},
): RebuildResult {
  const batchSize =
    opts.batchSize !== undefined && Number.isFinite(opts.batchSize) && opts.batchSize >= 1
      ? Math.floor(opts.batchSize)
      : DEFAULT_BATCH;
  return db.transaction((): RebuildResult => {
    const total = (db.query("SELECT COUNT(*) AS n FROM item").get() as { n: number }).n;
    dbRun(db, "DELETE FROM guard_fp");
    dbRun(db, "DELETE FROM guard_common");
    const page = db.query(
      `SELECT id, ${STORED_ITEM_COLUMNS} FROM item WHERE id > ? ORDER BY id LIMIT ?`,
    );
    let items = 0;
    let marked = 0;
    let cursor = "";
    for (;;) {
      if (opts.signal?.aborted === true) throw new Error("ERR_GUARD_REBUILD_CANCELLED");
      const rows = page.all(cursor, batchSize) as Array<StoredItemRow & { id: string }>;
      if (rows.length === 0) break;
      for (const r of rows) {
        if (writeItemFingerprints(db, ctx, r.id, guardInputFromRow(r))) marked++;
        items++;
      }
      const last = rows[rows.length - 1];
      cursor = last === undefined ? cursor : last.id;
      opts.onProgress?.(items, total);
    }
    setMeta(db, "built_at", String(Date.now()));
    setMeta(db, "salt_id", guardSaltId(ctx.salt));
    dbRun(db, "DELETE FROM guard_meta WHERE key = 'stale'");
    return { items, marked };
  })();
}

/** True when the boot must rebuild before serving: never built, marked stale, or built under another salt. */
export function guardNeedsRebuild(db: Database, salt: Uint8Array): boolean {
  if (readGuardMeta(db, "built_at") === null) return true;
  if (readGuardMeta(db, "stale") === "1") return true;
  return readGuardMeta(db, "salt_id") !== guardSaltId(salt);
}

export interface GuardStatus {
  builtAt: number | null;
  stale: boolean;
  markedItems: number;
  fingerprints: Record<GuardKind, number>;
  ownDomains: string[];
  reveals: number;
}

/** Counts only: nothing here is a customer value, a hash or an item id. */
export function guardStatus(db: Database, own?: OwnDomains, now: number = Date.now()): GuardStatus {
  const builtRaw = readGuardMeta(db, "built_at");
  const built = builtRaw === null ? Number.NaN : Number(builtRaw);
  const fingerprints: Record<GuardKind, number> = { email: 0, phone: 0, name: 0, text: 0 };
  const kinds = db.query("SELECT kind, COUNT(*) AS n FROM guard_fp GROUP BY kind").all() as Array<{
    kind: GuardKind;
    n: number;
  }>;
  for (const k of kinds) fingerprints[k.kind] = k.n;
  const marked = db.query("SELECT COUNT(DISTINCT item_id) AS n FROM guard_fp").get() as {
    n: number;
  };
  const reveals = db
    .query("SELECT COUNT(*) AS n FROM guard_reveal WHERE expires_at > ?")
    .get(now) as {
    n: number;
  };
  return {
    builtAt: Number.isFinite(built) ? built : null,
    stale: readGuardMeta(db, "stale") === "1",
    markedItems: marked.n,
    fingerprints,
    ownDomains: own === undefined ? [] : [...own.domains].sort(),
    reveals: reveals.n,
  };
}
