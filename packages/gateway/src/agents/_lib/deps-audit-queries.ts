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
import type { DepsCapped } from "./deps-queries.ts";
import { DEPS_TEXT_CAPS } from "./deps-types.ts";

/** Dependency items read per run (one more is read, so an overflow is detected, never silent). */
export const DEPS_AUDIT_LOCAL_ITEM_CAP = 500;
/** History rows read per run, over those items. */
export const DEPS_AUDIT_LOCAL_HISTORY_CAP = 5000;
const CHUNK = 400;

/** One `package.json` entry that declares the package, as it stands now. */
export interface DepsLocalDependency {
  readonly itemId: string;
  readonly repoRoot: string;
  /** Relative to the root, `/`-separated. */
  readonly manifestPath: string;
  /** `dependency`, `devDependency`, … as the manifest parser wrote it. */
  readonly kind: string;
  /** The declared version (usually a range), or null when the item carries none. */
  readonly version: string | null;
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
  /** Their history rows, per item in observation order. */
  readonly localHistory: (itemIds: readonly string[]) => DepsCapped<DepsLocalHistoryRow>;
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

// lane-census: scope=dependency service=filesystem
function toDependency(row: {
  readonly id: string;
  readonly metadata: string;
}): DepsLocalDependency | null {
  const meta = parseObject(row.metadata);
  const root = meta === null ? null : str(meta["repoRoot"]);
  const manifest = meta === null ? null : str(meta["manifestPath"]);
  if (meta === null || root === null || manifest === null) return null;
  const version = str(meta["version"]);
  return {
    itemId: row.id,
    // Kept whole: `repoUrnForRoot` matches `filesystem:<root>` exactly. The renderer caps it for display.
    repoRoot: root,
    manifestPath: cap(manifest, DEPS_TEXT_CAPS.path),
    kind: cap(str(meta["kind"]) ?? "dependency", 32),
    version: version === null ? null : cap(version, DEPS_TEXT_CAPS.version),
  };
}

// lane-census: scope=dependency service=filesystem
const LOCAL_DEPENDENCIES_SQL = `SELECT id, metadata FROM item
  WHERE service = 'filesystem' AND type = 'dependency' AND json_valid(metadata)
    AND LOWER(json_extract(metadata, '$.packageName')) = LOWER(?)
  ORDER BY id LIMIT ?`;

function localDependencies(db: Database, pkg: string): DepsCapped<DepsLocalDependency> {
  const rows = db.query(LOCAL_DEPENDENCIES_SQL).all(pkg.trim(), DEPS_AUDIT_LOCAL_ITEM_CAP + 1) as {
    id: string;
    metadata: string;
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

function localHistory(db: Database, ids: readonly string[]): DepsCapped<DepsLocalHistoryRow> {
  const out: HistoryDbRow[] = [];
  for (let i = 0; i < ids.length && out.length <= DEPS_AUDIT_LOCAL_HISTORY_CAP; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    const limit = DEPS_AUDIT_LOCAL_HISTORY_CAP + 1 - out.length;
    const rows = db
      .query(
        `SELECT item_id, key, old_value, new_value, observed_at_ms FROM item_history
          WHERE service = 'filesystem' AND type = 'dependency'
            AND item_id IN (${chunk.map(() => "?").join(",")})
            AND key IN ('__created', '__deleted', 'version')
          ORDER BY item_id, observed_at_ms, id LIMIT ?`,
      )
      .all(...chunk, limit) as HistoryDbRow[];
    out.push(...rows);
  }
  return {
    rows: out.slice(0, DEPS_AUDIT_LOCAL_HISTORY_CAP).map((r) => ({
      itemId: r.item_id,
      key: r.key,
      oldValue: r.old_value === null ? null : cap(r.old_value, DEPS_TEXT_CAPS.version),
      newValue: r.new_value === null ? null : cap(r.new_value, DEPS_TEXT_CAPS.version),
      observedAtMs: r.observed_at_ms,
    })),
    truncated: out.length > DEPS_AUDIT_LOCAL_HISTORY_CAP,
  };
}

/** The real local readers over one database. Root → repository lookups are memoised per run. */
export function sqlDepsAuditLocalReaders(db: Database): DepsAuditLocalReaders {
  const urns = new Map<string, string | null>();
  return {
    localDependencies: (pkg) => localDependencies(db, pkg),
    localHistory: (ids) => localHistory(db, ids),
    repoUrnForRoot: (root) => {
      if (!urns.has(root)) urns.set(root, repoUrnForRoot(db, root));
      return urns.get(root) ?? null;
    },
  };
}
