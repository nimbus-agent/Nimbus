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
  batchSize?: number | undefined;
  signal?: AbortSignal | undefined;
  onProgress?: (done: number, total: number) => void;
  /** Stop early (complete: false) once this many ms have passed; checked after each batch. */
  budgetMs?: number | undefined;
  /** Discard any cursor and start over (an explicit `guard.rebuild`: re-mark under the current context). */
  fresh?: boolean | undefined;
}

export interface RebuildResult {
  items: number;
  /** Customer items marked by THIS call only: a resumed rebuild does not count what an earlier run marked. */
  marked: number;
  /** False when the run stopped early (budget or cancel); the cursor stays, so a later call resumes. */
  complete: boolean;
}

let active: AbortController | undefined;

/**
 * The one rebuild at a time per process (boot background run and `guard.rebuild` share it). Returns the
 * controller that aborts whichever run holds the flag (shutdown, `guard.rebuildCancel`), or undefined
 * when one is already running.
 */
export function tryBeginGuardRebuild(): AbortController | undefined {
  if (active !== undefined) return undefined;
  active = new AbortController();
  return active;
}

export function endGuardRebuild(): void {
  active = undefined;
}

export function isGuardRebuildRunning(): boolean {
  return active !== undefined;
}

/** Aborts the run holding the flag, if any; it stops at its next batch and can resume. */
export function abortActiveGuardRebuild(): boolean {
  if (active === undefined) return false;
  active.abort();
  return true;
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

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Starts a rebuild, or resumes the one a stop or a crash left. Either way `stale` is set first, so an
 * interrupted run is never read as current. A cursor built under another salt is dropped and the run
 * starts fresh. Dropping it is safe: an item written by the normal path while a rebuild is under way is
 * already fingerprinted under the live context, and the fresh walk rewrites every item anyway.
 */
function beginOrResume(db: Database, ctx: GuardContext, fresh: boolean): string {
  const saltId = guardSaltId(ctx.salt);
  return db.transaction((): string => {
    if (fresh || readGuardMeta(db, "rebuild_salt_id") !== saltId) {
      dbRun(db, "DELETE FROM guard_meta WHERE key = 'rebuild_cursor'");
    }
    const cursor = readGuardMeta(db, "rebuild_cursor");
    if (cursor !== null) return cursor;
    // A full rebuild rewrites every item, so a `stale` mark from before it started is moot. One written
    // AFTER this point (a failed write behind the cursor) must survive it, hence the separate key.
    dbRun(db, "DELETE FROM guard_meta WHERE key = 'stale'");
    setMeta(db, "rebuild_in_progress", "1");
    dbRun(db, "DELETE FROM guard_fp");
    dbRun(db, "DELETE FROM guard_common");
    setMeta(db, "rebuild_cursor", "");
    setMeta(db, "rebuild_salt_id", saltId);
    return "";
  })();
}

/**
 * Rebuilds every fingerprint from the stored items under the live context, in batches that each commit
 * with the cursor, yielding to the event loop between them. Stops early (`complete: false`) on the
 * budget or the signal and resumes from the cursor on the next call, including after a crash. Only the
 * final transaction writes `built_at` and `salt_id` and clears `rebuild_in_progress` and the cursor (never `stale`).
 */
export async function rebuildGuardFingerprints(
  db: Database,
  ctx: GuardContext,
  opts: RebuildOptions = {},
): Promise<RebuildResult> {
  const batchSize =
    opts.batchSize !== undefined && Number.isFinite(opts.batchSize) && opts.batchSize >= 1
      ? Math.floor(opts.batchSize)
      : DEFAULT_BATCH;
  const startedAt = performance.now();
  let cursor = beginOrResume(db, ctx, opts.fresh === true);
  const total = (
    db.query("SELECT COUNT(*) AS n FROM item WHERE id > ?").get(cursor) as { n: number }
  ).n;
  const page = db.query(
    `SELECT id, ${STORED_ITEM_COLUMNS} FROM item WHERE id > ? ORDER BY id LIMIT ?`,
  );
  let items = 0;
  let marked = 0;
  for (;;) {
    if (opts.signal?.aborted === true) return { items, marked, complete: false };
    const batch = db.transaction((): number => {
      const rows = page.all(cursor, batchSize) as Array<StoredItemRow & { id: string }>;
      for (const r of rows) {
        if (writeItemFingerprints(db, ctx, r.id, guardInputFromRow(r))) marked++;
        items++;
      }
      const last = rows[rows.length - 1];
      if (last !== undefined) {
        cursor = last.id;
        setMeta(db, "rebuild_cursor", cursor);
      }
      return rows.length;
    })();
    if (batch === 0) break;
    opts.onProgress?.(items, total);
    if (opts.budgetMs !== undefined && performance.now() - startedAt >= opts.budgetMs) {
      return { items, marked, complete: false };
    }
    await yieldToEventLoop();
  }
  db.transaction(() => {
    setMeta(db, "built_at", String(Date.now()));
    setMeta(db, "salt_id", guardSaltId(ctx.salt));
    dbRun(
      db,
      "DELETE FROM guard_meta WHERE key IN ('rebuild_in_progress', 'rebuild_cursor', 'rebuild_salt_id')",
    );
  })();
  return { items, marked, complete: true };
}

/** Stale (a failed write), or a rebuild started and not finished (its flag or its cursor). */
function isOutOfDate(db: Database): boolean {
  return (
    readGuardMeta(db, "stale") === "1" ||
    readGuardMeta(db, "rebuild_in_progress") !== null ||
    readGuardMeta(db, "rebuild_cursor") !== null
  );
}

/** True when the boot must rebuild before serving: never built, marked stale, or built under another salt. */
export function guardNeedsRebuild(db: Database, salt: Uint8Array): boolean {
  if (readGuardMeta(db, "built_at") === null) return true;
  if (isOutOfDate(db)) return true;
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
    stale: isOutOfDate(db),
    markedItems: marked.n,
    fingerprints,
    ownDomains: own === undefined ? [] : [...own.domains].sort(),
    reveals: reveals.n,
  };
}
