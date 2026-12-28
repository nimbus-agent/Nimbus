/**
 * `nimbus deps audit-history`: the local entries whose `item` row is gone but whose `item_history` survives (Phase 12
 * slice 8 review). A dependency item's id is derivable: `filesystem:dep:<rootKey>:<manifestPath>:<packageName>:<kind>`,
 * where `rootKey` is the first 16 hex digits of the root path's SHA-256 (`filesystem-v2-sync.ts`). So the history of
 * a deleted entry is found by an id pattern, and its root by hashing the roots the index still knows of.
 *
 * Stated bound: the filesystem sync itself never deletes a dependency row (an entry removed from its manifest, or one
 * whose manifest was not read, stays as a row the sync stops refreshing; `deps-audit-local.ts` reports it as not seen
 * at its root's latest sync), and an owner erasure deletes the history with the rows. This recovers entries deleted by
 * any other path; each one ends "its index entry was deleted".
 */

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";

import type { DepsLocalDependency } from "./deps-audit-queries.ts";
import type { DepsCapped } from "./deps-queries.ts";
import { DEPS_TEXT_CAPS } from "./deps-types.ts";

/** Deleted entries read per run (one more is read, so an overflow is detected). */
export const DEPS_AUDIT_REMOVED_CAP = 200;
/** Roots hashed to name a deleted entry's root. */
const KNOWN_ROOTS_CAP = 2000;
const ID_PREFIX = "filesystem:dep:";

const cap = (s: string, n: number): string => (s.length > n ? s.slice(0, n) : s);

/** The sync's `rootKey`: a root path's SHA-256, first 16 hex digits. */
export function depsRootKey(root: string): string {
  return createHash("sha256").update(root).digest("hex").slice(0, 16);
}

/** `\`, `%` and `_` escaped for `LIKE … ESCAPE '\'`. */
function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

export interface ParsedDependencyId {
  readonly rootKey: string;
  readonly manifestPath: string;
  readonly packageName: string;
  readonly kind: string;
}

/** A dependency item id split into its parts, or null when it is not one (or names another package). */
export function parseDependencyId(id: string, pkg: string): ParsedDependencyId | null {
  if (!id.startsWith(ID_PREFIX)) return null;
  const rest = id.slice(ID_PREFIX.length);
  const rk = rest.indexOf(":");
  const kindAt = rest.lastIndexOf(":");
  const nameAt = rest.lastIndexOf(":", kindAt - 1);
  if (rk <= 0 || nameAt <= rk) return null;
  const packageName = rest.slice(nameAt + 1, kindAt);
  if (packageName.toLowerCase() !== pkg.trim().toLowerCase()) return null;
  return {
    rootKey: rest.slice(0, rk),
    manifestPath: rest.slice(rk + 1, nameAt),
    packageName,
    kind: rest.slice(kindAt + 1),
  };
}

const KNOWN_ROOTS_SQL = `SELECT DISTINCT json_extract(metadata, '$.repoRoot') AS root FROM item
  WHERE service = 'filesystem' AND type IN ('dependency', 'code_import') AND json_valid(metadata)
  LIMIT ?`;

/** Root key → root path, over the roots the index still names (dependency and import items, linked workspaces). */
function knownRoots(db: Database): Map<string, string> {
  const fromItems = db.query(KNOWN_ROOTS_SQL).all(KNOWN_ROOTS_CAP) as { root: unknown }[];
  const fromGraph = db
    .query(
      `SELECT external_id AS id FROM graph_entity
        WHERE type = 'workspace' AND external_id LIKE 'filesystem:%' LIMIT ?`,
    )
    .all(KNOWN_ROOTS_CAP) as { id: string }[];
  const roots = [
    ...fromItems.flatMap((r) => (typeof r.root === "string" ? [r.root] : [])),
    ...fromGraph.map((r) => r.id.slice("filesystem:".length)),
  ];
  return new Map(roots.map((root) => [depsRootKey(root), root]));
}

/**
 * Entries of `pkg` with `item_history` rows and no `item` row, by id. The root is the known root whose key matches,
 * else a placeholder naming the key (`version` and `syncedAt` are null: there is no current row).
 */
export function removedDependencies(db: Database, pkg: string): DepsCapped<DepsLocalDependency> {
  const pattern = `${ID_PREFIX}%:${escapeLike(pkg.trim())}:%`;
  const ids = db
    .query(
      String.raw`SELECT DISTINCT h.item_id AS id FROM item_history h
        WHERE h.service = 'filesystem' AND h.type = 'dependency' AND h.item_id LIKE ? ESCAPE '\'
          AND NOT EXISTS (SELECT 1 FROM item i WHERE i.id = h.item_id)
        ORDER BY h.item_id LIMIT ?`,
    )
    .all(pattern, DEPS_AUDIT_REMOVED_CAP + 1) as { id: string }[];
  const roots = ids.length === 0 ? new Map<string, string>() : knownRoots(db);
  const rows = ids.slice(0, DEPS_AUDIT_REMOVED_CAP).flatMap((r) => {
    const p = parseDependencyId(r.id, pkg);
    if (p === null) return [];
    const dep: DepsLocalDependency = {
      itemId: r.id,
      repoRoot: roots.get(p.rootKey) ?? `a local root no longer indexed (key ${p.rootKey})`,
      manifestPath: cap(p.manifestPath, DEPS_TEXT_CAPS.path),
      kind: cap(p.kind, 32),
      version: null,
      syncedAt: null,
      removed: true,
    };
    return [dep];
  });
  return { rows, truncated: ids.length > DEPS_AUDIT_REMOVED_CAP };
}
