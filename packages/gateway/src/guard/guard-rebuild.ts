import type { Database } from "bun:sqlite";
import { blake3 } from "@noble/hashes/blake3.js";
import { dbRun, dbTransaction } from "../db/write.ts";
import { codeUnitCompare } from "../util/code-unit-compare.ts";
import type { GuardKind } from "./extract.ts";
import {
  guardInputFromRow,
  STORED_ITEM_COLUMNS,
  type StoredItemRow,
  writeItemFingerprints,
} from "./fingerprints.ts";
import { type GuardContext, getGuardContext } from "./guard-context.ts";
import { GUARD_ALGO_VERSION } from "./guard-hash.ts";
import { noteGuardMetaWrite } from "./guard-meta-generation.ts";
import type { OwnDomains } from "./own-domains.ts";
import { noteGuardRebuildReleased } from "./stale-repair.ts";

const DEFAULT_BATCH = 500;
/**
 * Longest one batch transaction runs before it commits through the last item and yields. A request takes several
 * turns of the event loop, so it waits for several slices: at 250 ms that was 1.4 s, at 50 ms it is 0.3 s, and the
 * rebuild takes about a tenth longer (measured 2026-12-28).
 */
export const GUARD_REBUILD_SLICE_MS = 50;

export interface RebuildOptions {
  batchSize?: number | undefined;
  signal?: AbortSignal | undefined;
  onProgress?: (done: number, total: number) => void;
  /** Stop early (complete: false) once this many ms have passed; checked after every item. */
  budgetMs?: number | undefined;
  /** Commit and yield once a batch has run this long (default `GUARD_REBUILD_SLICE_MS`); checked after every item. */
  sliceMs?: number | undefined;
  /** Discard any cursor and walk every item again (an explicit `guard.rebuild`). */
  fresh?: boolean | undefined;
  /**
   * The live context, read before every batch (default `getGuardContext`; the starting context when it
   * returns none). A salt change stops the run; a reloaded own-domain set is used from the next batch.
   */
  liveContext?: (() => GuardContext | undefined) | undefined;
}

export interface RebuildResult {
  items: number;
  /** Customer items marked by THIS call only: a resumed rebuild does not count what an earlier run marked. */
  marked: number;
  /** False when the run stopped early (budget, cancel or a salt change); the cursor stays, so a later call resumes. */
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

/** Releases the flag, and makes again a stale repair that found it held (N-2). */
export function endGuardRebuild(): void {
  active = undefined;
  noteGuardRebuildReleased();
}

export function isGuardRebuildRunning(): boolean {
  return active !== undefined;
}

/** Aborts the run holding the flag, if any; it stops after its current item and can resume. */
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
  noteGuardMetaWrite();
  dbRun(db, "INSERT OR REPLACE INTO guard_meta (key, value) VALUES (?, ?)", [key, value]);
}

export function readGuardMeta(db: Database, key: string): string | null {
  const row = db.query("SELECT value FROM guard_meta WHERE key = ?").get(key) as {
    value: string;
  } | null;
  return row === null ? null : row.value;
}

/** Marked items and rows per kind, counted by the walk (no table scan). */
interface Counts {
  marked: number;
  email: number;
  phone: number;
  name: number;
  text: number;
}

const COUNT_KEYS = ["marked", "email", "phone", "name", "text"] as const;
const zeroCounts = (): Counts => ({ marked: 0, email: 0, phone: 0, name: 0, text: 0 });

function readCounts(db: Database, prefix: string): Counts {
  const out = zeroCounts();
  for (const k of COUNT_KEYS) {
    const n = Number(readGuardMeta(db, `${prefix}${k}`) ?? "0");
    out[k] = Number.isFinite(n) && n >= 0 ? n : 0;
  }
  return out;
}

function writeCounts(db: Database, prefix: string, c: Counts): void {
  for (const k of COUNT_KEYS) setMeta(db, `${prefix}${k}`, String(c[k]));
}

const RUN_KEYS = [
  "rebuild_in_progress",
  "rebuild_cursor",
  "rebuild_salt_id",
  "rebuild_algo_version",
  ...COUNT_KEYS.map((k) => `rebuild_count_${k}`),
];

/** Reads one `guard_meta` key. */
type MetaGet = (key: string) => string | null;
const metaFrom =
  (db: Database): MetaGet =>
  (key) =>
    readGuardMeta(db, key);

/** Every `guard_meta` key the freshness decision (`guardNeedsRebuildFrom`) reads. */
export const GUARD_FRESHNESS_KEYS: readonly string[] = [
  "stale",
  "rebuild_in_progress",
  "rebuild_cursor",
  "built_at",
  "salt_id",
  "algo_version",
];

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** True when the completed build (`built_at`) was made under this salt and this algorithm version. */
function builtUnder(get: MetaGet, saltId: string): boolean {
  return (
    get("built_at") !== null &&
    get("salt_id") === saltId &&
    get("algo_version") === String(GUARD_ALGO_VERSION)
  );
}

/**
 * Starts a rebuild, or resumes the one a stop or a crash left. Either way `rebuild_in_progress` is set
 * first, so an interrupted run is never read as current. A cursor made under another salt or algorithm
 * version is dropped, and so is any cursor while `stale` is set: a resumed walk never rewrites the items
 * behind its cursor, so it may not clear the mark, and a walk that cannot clear it would leave the guard
 * out of date after it completes (the runtime repair, or a boot, over an interrupted run). A full walk
 * clears it instead. The tables are wiped first only when the stored rows were made under another salt
 * or version (or never completed): rows that can never match again. Otherwise every item is rewritten in
 * place (each write replaces that item's rows), so there is never a window with no fingerprints.
 * `guard_common` is a sample the walk takes again, so a new run clears it.
 */
function beginOrResume(
  db: Database,
  ctx: GuardContext,
  fresh: boolean,
): { cursor: string; counts: Counts } {
  const saltId = guardSaltId(ctx.salt);
  const algo = String(GUARD_ALGO_VERSION);
  return dbTransaction(db, (): { cursor: string; counts: Counts } => {
    const cursor = readGuardMeta(db, "rebuild_cursor");
    const cursorOurs =
      readGuardMeta(db, "rebuild_salt_id") === saltId &&
      readGuardMeta(db, "rebuild_algo_version") === algo;
    const stale = readGuardMeta(db, "stale") === "1";
    if (cursor !== null && cursorOurs && !fresh && !stale) {
      return { cursor, counts: readCounts(db, "rebuild_count_") };
    }
    const wipe = !builtUnder(metaFrom(db), saltId) || (cursor !== null && !cursorOurs);
    // A full walk rewrites every item, so a `stale` mark from before it started is moot. One written
    // AFTER this point (a failed write behind the cursor) must survive it, hence the separate key.
    dbRun(db, "DELETE FROM guard_meta WHERE key = 'stale'");
    setMeta(db, "rebuild_in_progress", "1");
    if (wipe) dbRun(db, "DELETE FROM guard_fp");
    dbRun(db, "DELETE FROM guard_common");
    setMeta(db, "rebuild_cursor", "");
    setMeta(db, "rebuild_salt_id", saltId);
    setMeta(db, "rebuild_algo_version", algo);
    writeCounts(db, "rebuild_count_", zeroCounts());
    return { cursor: "", counts: zeroCounts() };
  });
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** Rows left by items that are gone from `item` in the id range (from, to]: the in-place walk drops them. */
function sweepOrphans(db: Database, from: string, to: string | null): void {
  if (to === null) {
    dbRun(
      db,
      "DELETE FROM guard_fp WHERE item_id > ? AND item_id NOT IN (SELECT id FROM item WHERE id > ?)",
      [from, from],
    );
    return;
  }
  dbRun(
    db,
    "DELETE FROM guard_fp WHERE item_id > ? AND item_id <= ? AND item_id NOT IN (SELECT id FROM item WHERE id > ? AND id <= ?)",
    [from, to, from, to],
  );
}

function positiveOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/**
 * Rebuilds every fingerprint from the stored items under the live context. Each batch commits with the
 * cursor and the running counts, and ends early once it has run `sliceMs` (committing through the last
 * item it wrote), so no single transaction holds the event loop for long; the run yields between batches.
 * Stops early (`complete: false`) on the budget, the signal or a salt change and resumes from the cursor on
 * the next call, including after a crash. Only the final transaction writes `built_at`, `salt_id`,
 * `algo_version` and the counts and clears the run's keys (never `stale`).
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
  const sliceMs = positiveOr(opts.sliceMs, GUARD_REBUILD_SLICE_MS);
  const live = opts.liveContext ?? getGuardContext;
  const startedAt = performance.now();
  const overBudget = (): boolean =>
    opts.budgetMs !== undefined && performance.now() - startedAt >= opts.budgetMs;
  const begun = beginOrResume(db, ctx, opts.fresh === true);
  let cursor = begun.cursor;
  const counts = begun.counts;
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
    const now = live() ?? ctx;
    // The salt changed under the run: stop; the next run sees a cursor of another salt and starts over.
    if (!sameBytes(now.salt, ctx.salt)) return { items, marked, complete: false };
    const sliceStart = performance.now();
    let stop = false;
    const exhausted = dbTransaction(db, (): boolean => {
      const rows = page.all(cursor, batchSize) as Array<StoredItemRow & { id: string }>;
      const from = cursor;
      for (const r of rows) {
        const w = writeItemFingerprints(db, now, r.id, guardInputFromRow(r));
        if (w.marked) {
          marked++;
          counts.marked++;
        }
        for (const k of ["email", "phone", "name", "text"] as const) counts[k] += w.kinds[k];
        items++;
        cursor = r.id;
        if (overBudget() || opts.signal?.aborted === true) {
          stop = true;
          break;
        }
        if (performance.now() - sliceStart >= sliceMs) break;
      }
      if (cursor !== from) {
        sweepOrphans(db, from, cursor);
        setMeta(db, "rebuild_cursor", cursor);
        writeCounts(db, "rebuild_count_", counts);
      }
      return rows.length === 0;
    });
    if (exhausted) break;
    opts.onProgress?.(items, total);
    if (stop || overBudget()) return { items, marked, complete: false };
    await yieldToEventLoop();
  }
  dbTransaction(db, () => {
    sweepOrphans(db, cursor, null);
    setMeta(db, "built_at", String(Date.now()));
    setMeta(db, "salt_id", guardSaltId(ctx.salt));
    setMeta(db, "algo_version", String(GUARD_ALGO_VERSION));
    writeCounts(db, "count_", counts);
    const marks = RUN_KEYS.map(() => "?").join(",");
    dbRun(db, `DELETE FROM guard_meta WHERE key IN (${marks})`, RUN_KEYS);
  });
  return { items, marked, complete: true };
}

/** Stale (a failed write), or a rebuild started and not finished (its flag or its cursor). */
function isOutOfDate(get: MetaGet): boolean {
  return (
    get("stale") === "1" || get("rebuild_in_progress") !== null || get("rebuild_cursor") !== null
  );
}

/** `guardNeedsRebuild` over meta values the caller already read (only `GUARD_FRESHNESS_KEYS` are asked for). */
export function guardNeedsRebuildFrom(get: MetaGet, saltId: string): boolean {
  if (isOutOfDate(get)) return true;
  return !builtUnder(get, saltId);
}

/**
 * True when the boot must rebuild: never built, out of date, or built under another salt or algorithm
 * version. Only the last two wipe the rows first (`beginOrResume`).
 */
export function guardNeedsRebuild(db: Database, salt: Uint8Array): boolean {
  return guardNeedsRebuildFrom(metaFrom(db), guardSaltId(salt));
}

export interface GuardStatus {
  builtAt: number | null;
  stale: boolean;
  /** As of the last completed rebuild (`builtAt`); item writes since then are not counted. */
  markedItems: number;
  /** As of the last completed rebuild, like `markedItems`. */
  fingerprints: Record<GuardKind, number>;
  ownDomains: string[];
  reveals: number;
}

/**
 * Counts only: nothing here is a customer value, a hash or an item id. Reads the counts the last rebuild
 * stored in `guard_meta`, so it never scans `guard_fp`.
 */
export function guardStatus(db: Database, own?: OwnDomains, now: number = Date.now()): GuardStatus {
  const builtRaw = readGuardMeta(db, "built_at");
  const built = builtRaw === null ? Number.NaN : Number(builtRaw);
  const c = readCounts(db, "count_");
  const reveals = db
    .query("SELECT COUNT(*) AS n FROM guard_reveal WHERE expires_at > ?")
    .get(now) as {
    n: number;
  };
  return {
    builtAt: Number.isFinite(built) ? built : null,
    stale: isOutOfDate(metaFrom(db)),
    markedItems: c.marked,
    fingerprints: { email: c.email, phone: c.phone, name: c.name, text: c.text },
    ownDomains: own === undefined ? [] : [...own.domains].sort(codeUnitCompare),
    reveals: reveals.n,
  };
}
