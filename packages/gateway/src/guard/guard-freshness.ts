import type { Database } from "bun:sqlite";
import { guardMetaGeneration } from "./guard-meta-generation.ts";
import { GUARD_FRESHNESS_KEYS, guardNeedsRebuildFrom, guardSaltId } from "./guard-rebuild.ts";

/**
 * Backstop for a `guard_meta` change no in-process writer announced (none exists today): a cached answer
 * is never older than this.
 */
export const GUARD_FRESHNESS_TTL_MS = 1000;

interface Cached {
  generation: number;
  saltId: string;
  at: number;
  outOfDate: boolean;
}

const cache = new WeakMap<Database, Cached>();

const META_SQL = `SELECT key, value FROM guard_meta WHERE key IN (${GUARD_FRESHNESS_KEYS.map(() => "?").join(",")})`;

/**
 * True while the fingerprints cannot be trusted to be complete: stale, a rebuild running or interrupted,
 * never built, or built under another salt or algorithm version (`guardNeedsRebuild`). Reads `guard_meta` in
 * one statement, then answers from a per-database cache until a meta write (`noteGuardMetaWrite`), a salt
 * change, or `GUARD_FRESHNESS_TTL_MS`.
 */
export function guardIsOutOfDate(db: Database, salt: Uint8Array): boolean {
  const saltId = guardSaltId(salt);
  const generation = guardMetaGeneration();
  const now = performance.now();
  const hit = cache.get(db);
  if (
    hit !== undefined &&
    hit.generation === generation &&
    hit.saltId === saltId &&
    now - hit.at < GUARD_FRESHNESS_TTL_MS
  ) {
    return hit.outOfDate;
  }
  const rows = db.query(META_SQL).all(...GUARD_FRESHNESS_KEYS) as { key: string; value: string }[];
  const meta = new Map(rows.map((r) => [r.key, r.value]));
  const outOfDate = guardNeedsRebuildFrom((key) => meta.get(key) ?? null, saltId);
  cache.set(db, { generation, saltId, at: now, outOfDate });
  return outOfDate;
}
