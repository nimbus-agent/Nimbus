/**
 * The local-manifest reads of `nimbus deps audit-history` (Phase 12 slice 8, W9): the `filesystem:dependency` items
 * that declare the package, their `version` history (`item_history`, tracked since this release) and the repository
 * each local root tracks. The assembly takes them through {@link DepsAuditLocalReaders}, so it is testable over fakes;
 * this module is the real-SQLite implementation. Every JSON read guards `json_valid(metadata)`.
 *
 * Strings come back raw, length-capped ({@link DEPS_TEXT_CAPS}); the renderer hardens them.
 */

import type { Database } from "bun:sqlite";

import { repoUrnForRoot } from "../../ownership/ownership-store.ts";
import { removedDependencies } from "./deps-audit-removed.ts";
import type { DepsCapped } from "./deps-queries.ts";
import { DEPS_TEXT_CAPS } from "./deps-types.ts";

/** Dependency items read per run (one more is read, so an overflow is detected, never silent). */
export const DEPS_AUDIT_LOCAL_ITEM_CAP = 500;
/**
 * History rows read per run, over those items. Each item's rows are read newest first, so a cut drops an item's OLDEST
 * rows (or every row of the items read last), never its newest: the current end of a timeline is never cut off, and a
 * cut item's earliest kept version shows as arriving before the kept history.
 */
export const DEPS_AUDIT_LOCAL_HISTORY_CAP = 5000;
const CHUNK = 400;

/** One `package.json` entry that declares the package: as it stands now, or (`removed`) as its id names it. */
export interface DepsLocalDependency {
  readonly itemId: string;
  readonly repoRoot: string;
  /** Relative to the root, `/`-separated. */
  readonly manifestPath: string;
  /** `dependency`, `devDependency`, … as the manifest parser wrote it. */
  readonly kind: string;
  /** The declared version (usually a range), or null when the item carries none (or is gone). */
  readonly version: string | null;
  /** The last sync that wrote the row; null when the row is gone. */
  readonly syncedAt: number | null;
  /** True when the `item` row is gone and only its history is left. */
  readonly removed: boolean;
}

/** One `item_history` row of a dependency item: `__created`, `__deleted`, or a `version` change. */
export interface DepsLocalHistoryRow {
  readonly itemId: string;
  readonly key: string;
  readonly oldValue: string | null;
  readonly newValue: string | null;
  readonly observedAtMs: number;
}

export interface DepsAuditLocalReaders {
  /** `filesystem:dependency` items whose `packageName` equals `pkg` (case-folded), by id. */
  readonly localDependencies: (pkg: string) => DepsCapped<DepsLocalDependency>;
  /** Entries of `pkg` whose item row is gone but whose history is left (`deps-audit-removed.ts`). */
  readonly removedDependencies: (pkg: string) => DepsCapped<DepsLocalDependency>;
  /** Their history rows, per item in observation order (the newest kept when the read is capped). */
  readonly localHistory: (itemIds: readonly string[]) => DepsCapped<DepsLocalHistoryRow>;
  /**
   * The newest `synced_at` of any dependency row under the root: the last sync that wrote one. A sync that writes none
   * for the root does not move it (a stated bound: the filesystem sync keeps no per-root sync time).
   */
  readonly rootLastSyncedAt: (repoRoot: string) => number | null;
  /** The `<provider>:<id>` URN of the repository a local root tracks, or null when it is not linked. */
  readonly repoUrnForRoot: (repoRoot: string) => string | null;
}

const cap = (s: string, n: number): string => (s.length > n ? s.slice(0, n) : s);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

function parseObject(raw: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(raw);
    return typeof v === "object" && v !== null && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function toDependency(row: {
  readonly id: string;
  readonly metadata: string;
  readonly synced_at: number;
}): DepsLocalDependency | null {
  const meta = parseObject(row.metadata);
  if (meta === null) return null;
  // lane-census: scope=dependency service=filesystem
  const root = str(meta["repoRoot"]);
  // lane-census: scope=dependency service=filesystem
  const manifest = str(meta["manifestPath"]);
  if (root === null || manifest === null) return null;
  // lane-census: scope=dependency service=filesystem
  const version = str(meta["version"]);
  // lane-census: scope=dependency service=filesystem
  const kind = str(meta["kind"]);
  return {
    itemId: row.id,
    // Kept whole: `repoUrnForRoot` matches `filesystem:<root>` exactly. The renderer caps it for display.
    repoRoot: root,
    manifestPath: cap(manifest, DEPS_TEXT_CAPS.path),
    kind: cap(kind ?? "dependency", 32),
    version: version === null ? null : cap(version, DEPS_TEXT_CAPS.version),
    syncedAt: row.synced_at,
    removed: false,
  };
}

// lane-census: scope=dependency service=filesystem
const LOCAL_DEPENDENCIES_SQL = `SELECT id, metadata, synced_at FROM item
  WHERE service = 'filesystem' AND type = 'dependency' AND json_valid(metadata)
    AND LOWER(json_extract(metadata, '$.packageName')) = LOWER(?)
  ORDER BY id LIMIT ?`;

function localDependencies(db: Database, pkg: string): DepsCapped<DepsLocalDependency> {
  const rows = db.query(LOCAL_DEPENDENCIES_SQL).all(pkg.trim(), DEPS_AUDIT_LOCAL_ITEM_CAP + 1) as {
    id: string;
    metadata: string;
    synced_at: number;
  }[];
  // An unreadable row still counts toward the limit, so the overflow test is on rows read, not rows kept.
  return {
    rows: rows.slice(0, DEPS_AUDIT_LOCAL_ITEM_CAP).flatMap((r) => toDependency(r) ?? []),
    truncated: rows.length > DEPS_AUDIT_LOCAL_ITEM_CAP,
  };
}

type HistoryDbRow = {
  item_id: string;
  key: string;
  old_value: string | null;
  new_value: string | null;
  observed_at_ms: number;
};

function localHistory(
  db: Database,
  ids: readonly string[],
  historyCap: number,
): DepsCapped<DepsLocalHistoryRow> {
  const out: HistoryDbRow[] = [];
  for (let i = 0; i < ids.length && out.length <= historyCap; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    const limit = historyCap + 1 - out.length;
    // Reads no item metadata: `item_history` holds only the tracked `version` values, keyed by item id.
    const rows = db
      .query(
        `SELECT item_id, key, old_value, new_value, observed_at_ms FROM item_history
          WHERE service = 'filesystem' AND type = 'dependency'
            AND item_id IN (${chunk.map(() => "?").join(",")})
            AND key IN ('__created', '__deleted', 'version')
          ORDER BY item_id, observed_at_ms DESC, id DESC LIMIT ?`,
      )
      .all(...chunk, limit) as HistoryDbRow[];
    out.push(...rows);
  }
  // Newest first per item, so the cap drops the oldest rows; reversed, each item's rows are in observation order (the
  // items' own order does not matter: the caller groups by item id).
  return {
    rows: out
      .slice(0, historyCap)
      .reverse()
      .map((r) => ({
        itemId: r.item_id,
        key: r.key,
        oldValue: r.old_value === null ? null : cap(r.old_value, DEPS_TEXT_CAPS.version),
        newValue: r.new_value === null ? null : cap(r.new_value, DEPS_TEXT_CAPS.version),
        observedAtMs: r.observed_at_ms,
      })),
    truncated: out.length > historyCap,
  };
}

// lane-census: scope=dependency service=filesystem
const ROOT_LAST_SYNCED_SQL = `SELECT MAX(synced_at) AS at FROM item
  WHERE service = 'filesystem' AND type = 'dependency' AND json_valid(metadata)
    AND json_extract(metadata, '$.repoRoot') = ?`;

function memo<T>(read: (key: string) => T): (key: string) => T {
  const seen = new Map<string, T>();
  return (key) => {
    if (!seen.has(key)) seen.set(key, read(key));
    return seen.get(key) as T;
  };
}

/**
 * The real local readers over one database. Per-root lookups are memoised per run. `historyCap` is
 * {@link DEPS_AUDIT_LOCAL_HISTORY_CAP} unless a test lowers it.
 */
export function sqlDepsAuditLocalReaders(
  db: Database,
  historyCap: number = DEPS_AUDIT_LOCAL_HISTORY_CAP,
): DepsAuditLocalReaders {
  return {
    localDependencies: (pkg) => localDependencies(db, pkg),
    removedDependencies: (pkg) => removedDependencies(db, pkg),
    localHistory: (ids) => localHistory(db, ids, historyCap),
    rootLastSyncedAt: memo(
      (root) => (db.query(ROOT_LAST_SYNCED_SQL).get(root) as { at: number | null }).at,
    ),
    repoUrnForRoot: memo((root) => repoUrnForRoot(db, root)),
  };
}
